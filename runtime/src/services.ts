import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Backing services an app can ask for. The build declares them in `factory.json` in its root:
 *
 *   { "services": ["postgres"] }
 *
 * The runtime provides them everywhere the build runs, always as DATABASE_URL:
 *   - sandbox (Dev, the baseline replay, QA): an empty, offline database per command
 *   - UAT / prod: a database per app and environment, whose data survives redeployments
 * An app never gets the factory's own database.
 */

export const SERVICES_FILE = "factory.json";
const KNOWN_SERVICES = ["postgres"] as const;
export type ServiceName = (typeof KNOWN_SERVICES)[number];

/** Same image as the factory's own Postgres, so it is already on the host. */
export const POSTGRES_IMAGE = "pgvector/pgvector:pg16";

const DB_NAME = "app";
export const SANDBOX_DATABASE_URL = `postgresql://app:app@127.0.0.1:5432/${DB_NAME}`;

/** Services the build in `dir` declares. Throws a message for the author when the file is wrong. */
export function readServices(dir: string): ServiceName[] {
  const file = path.join(dir, SERVICES_FILE);
  if (!fs.existsSync(file)) return [];
  let raw: unknown;
  try {
    raw = (JSON.parse(fs.readFileSync(file, "utf-8")) as { services?: unknown } | null)?.services ?? [];
  } catch {
    throw new Error(`${SERVICES_FILE} is not valid JSON`);
  }
  const unknown = Array.isArray(raw) ? raw.filter((s) => !KNOWN_SERVICES.includes(s as ServiceName)) : [raw];
  if (unknown.length > 0) {
    throw new Error(
      `${SERVICES_FILE}: unsupported services ${JSON.stringify(unknown)}. Use {"services": [...]} with: ${KNOWN_SERVICES.join(", ")}`
    );
  }
  return [...new Set(raw as ServiceName[])];
}

// --- Sandbox: one throwaway database per command -----------------------------------------------

/** Safety net for a crashed worker: the container ends by itself after this long. */
const SANDBOX_DB_MAX_SECONDS = 1200;
const SANDBOX_DB_START_MS = 60_000;

/**
 * The database runs without a network. The sandbox joins its network namespace, so the two share
 * only the loopback interface: the app reaches 127.0.0.1:5432 and still has no way out.
 */
export function sandboxPostgresArgs(containerName: string): string[] {
  return [
    "run",
    "-d",
    "--rm",
    "--name",
    containerName,
    "--network=none",
    "--security-opt=no-new-privileges",
    "--cap-drop=ALL",
    ...["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID"].map((c) => `--cap-add=${c}`),
    "--pids-limit=512",
    "--memory=768m",
    "--cpus=1",
    "--tmpfs=/var/lib/postgresql/data",
    "-e",
    "POSTGRES_USER=app",
    "-e",
    "POSTGRES_PASSWORD=app",
    "-e",
    `POSTGRES_DB=${DB_NAME}`,
    "--entrypoint",
    "timeout",
    POSTGRES_IMAGE,
    String(SANDBOX_DB_MAX_SECONDS),
    "docker-entrypoint.sh",
    "postgres",
    // Nothing here has to survive a crash; QA runs many copies of the app at the same time.
    ...["fsync=off", "synchronous_commit=off", "full_page_writes=off", "max_connections=300"].flatMap((o) => ["-c", o]),
  ];
}

function docker(args: string[], timeout: number): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile("docker", args, { timeout }, (err, stdout, stderr) =>
      resolve({ ok: !err, output: `${stdout}\n${stderr}`.trim() })
    );
  });
}

/** Start a sandbox database and wait until it accepts connections. */
export async function startSandboxPostgres(containerName: string): Promise<{ stop: () => Promise<void> }> {
  const stop = async () => {
    await docker(["rm", "-f", "-v", containerName], 30_000);
  };
  // The first use may have to download the image
  const started = await docker(sandboxPostgresArgs(containerName), 10 * 60_000);
  if (!started.ok) {
    await stop();
    throw new Error(`Could not start the sandbox database: ${started.output.slice(-800)}`);
  }
  const deadline = Date.now() + SANDBOX_DB_START_MS;
  // Over TCP on purpose: during initialisation Postgres already answers on its unix socket
  while (!(await docker(["exec", containerName, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "app"], 10_000)).ok) {
    if (Date.now() > deadline) {
      const { output } = await docker(["logs", "--tail", "20", containerName], 10_000);
      await stop();
      throw new Error(`The sandbox database did not start: ${output.slice(-800)}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return { stop };
}

// --- Deployments -----------------------------------------------------------------------------

/**
 * Credentials of a deployed app's own database, created once and reused: Postgres only reads the
 * password when it initialises the volume. The file must be outside the image's build context.
 */
export function ensureDatabaseEnvFile(file: string): void {
  if (fs.existsSync(file)) return;
  const password = crypto.randomBytes(24).toString("hex");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    [
      "POSTGRES_USER=app",
      `POSTGRES_PASSWORD=${password}`,
      `POSTGRES_DB=${DB_NAME}`,
      `DATABASE_URL=postgresql://app:${password}@db:5432/${DB_NAME}`,
      "",
    ].join("\n"),
    { encoding: "utf-8", mode: 0o600 }
  );
}

/** docker-compose.yml for a deployed app. `envFile` is relative to that file. */
export function composeFor(p: { port: number; services: ServiceName[]; envFile: string }): string {
  const db = p.services.includes("postgres");
  return [
    "services:",
    "  app:",
    "    build: .",
    "    ports:",
    `      - "${p.port}:${p.port}"`,
    "    environment:",
    `      - PORT=${p.port}`,
    ...(db
      ? ["    env_file:", `      - ${p.envFile}`, "    depends_on:", "      db:", "        condition: service_healthy"]
      : []),
    "    restart: unless-stopped",
    ...(db
      ? [
          "  db:", // no published port: only the app can reach it
          `    image: ${POSTGRES_IMAGE}`,
          "    env_file:",
          `      - ${p.envFile}`,
          "    volumes:",
          "      - dbdata:/var/lib/postgresql/data",
          "    healthcheck:",
          '      test: ["CMD", "pg_isready", "-q", "-h", "127.0.0.1", "-U", "app"]',
          "      interval: 2s",
          "      timeout: 5s",
          "      retries: 60",
          "    restart: unless-stopped",
          "volumes:",
          "  dbdata:",
        ]
      : []),
    "",
  ].join("\n");
}

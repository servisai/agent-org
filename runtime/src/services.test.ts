import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { removeStaleFiles, waitUntilAnswering, writeStack } from "./deploy.js";
import { buildDockerArgs } from "./sandbox.js";
import { composeFor, ensureDatabaseEnvFile, readServices, sandboxPostgresArgs } from "./services.js";
import { deployabilityProblems } from "./workspaces.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "agentorg-svc-"));
let seq = 0;
function dirWith(files: Record<string, string>): string {
  const dir = path.join(TMP, String(++seq));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}
const PKG = JSON.stringify({ scripts: { start: "node server.js" } });

test("readServices: reads the declaration and explains mistakes", () => {
  assert.deepEqual(readServices(dirWith({ "a.js": "" })), []);
  assert.deepEqual(readServices(dirWith({ "factory.json": "{}" })), []);
  assert.deepEqual(readServices(dirWith({ "factory.json": '{"services":["postgres","postgres"]}' })), ["postgres"]);
  assert.throws(() => readServices(dirWith({ "factory.json": "{" })), /not valid JSON/);
  assert.throws(() => readServices(dirWith({ "factory.json": '{"services":["mysql"]}' })), /unsupported services \["mysql"\]/);
  assert.throws(() => readServices(dirWith({ "factory.json": '{"services":"postgres"}' })), /unsupported services/);
});

test("deployabilityProblems: the declared database must match the code", () => {
  const uses = "connect(process.env.DATABASE_URL)";
  const declared = '{"services":["postgres"]}';
  assert.deepEqual(deployabilityProblems(dirWith({ "package.json": PKG, "server.js": uses, "factory.json": declared })), []);
  assert.deepEqual(deployabilityProblems(dirWith({ "package.json": PKG, "server.js": "", "README.md": "DATABASE_URL" })), []);
  assert.match(deployabilityProblems(dirWith({ "package.json": PKG, "server.js": uses })).join(), /no database is declared/);
  assert.match(deployabilityProblems(dirWith({ "package.json": PKG, "server.js": "", "factory.json": declared })).join(), /no code connects/);
  assert.match(deployabilityProblems(dirWith({ "package.json": PKG, "factory.json": "{" })).join(), /not valid JSON/);
});

test("sandbox: the database is offline, and the app shares only its loopback", () => {
  const db = sandboxPostgresArgs("c1-db");
  assert.ok(db.includes("--network=none") && db.includes("--cap-drop=ALL"));
  const p = { containerName: "c1", networkMode: "none" as const, workspaceDir: "/w", image: "node:22-alpine", command: "x" };
  const withDb = buildDockerArgs({ ...p, databaseContainer: "c1-db" });
  assert.ok(withDb.includes("--network=container:c1-db"));
  assert.ok(withDb.some((a) => a.startsWith("DATABASE_URL=postgresql://")));
  assert.ok(!buildDockerArgs(p).some((a) => a.includes("DATABASE_URL")));
});

test("composeFor: a database only when declared, private to the app, with a lasting volume", () => {
  const plain = YAML.parse(composeFor({ port: 4100, services: [], envFile: "../uat.env" }));
  assert.deepEqual(Object.keys(plain.services), ["app"]);
  assert.deepEqual(plain.services.app.environment, ["PORT=4100"]); // never the factory's own DATABASE_URL
  const full = YAML.parse(composeFor({ port: 4100, services: ["postgres"], envFile: "../uat.env" }));
  assert.equal(full.services.app.depends_on.db.condition, "service_healthy");
  assert.equal(full.services.db.ports, undefined);
  assert.deepEqual(full.services.db.volumes, ["dbdata:/var/lib/postgresql/data"]);
  assert.ok("dbdata" in full.volumes);
});

test("writeStack: replaces a Compose file that came with the build", () => {
  const dir = path.join(dirWith({ "uat/factory.json": '{"services":["postgres"]}' }), "uat");
  fs.writeFileSync(path.join(dir, "docker-compose.yml"), 'services:\n  db:\n    ports: ["5432:5432"]\n');
  writeStack({ deployDir: dir, env: "uat", port: 4105 });
  const stack = YAML.parse(fs.readFileSync(path.join(dir, "docker-compose.yml"), "utf-8"));
  assert.equal(stack.services.db.ports, undefined);
  assert.deepEqual(stack.services.app.ports, ["4105:4105"]);
  assert.ok(fs.existsSync(path.join(dir, "..", "uat.env")));
});

test("deployabilityProblems: a Compose file alone cannot be deployed", () => {
  assert.match(deployabilityProblems(dirWith({ "docker-compose.yml": "services: {}" })).join(), /cannot be deployed/);
});

test("ensureDatabaseEnvFile: a redeployment keeps the password, other apps get their own", () => {
  const a = path.join(TMP, "a", "uat.env");
  const b = path.join(TMP, "b", "uat.env");
  ensureDatabaseEnvFile(a);
  const first = fs.readFileSync(a, "utf-8");
  ensureDatabaseEnvFile(a);
  ensureDatabaseEnvFile(b);
  assert.equal(fs.readFileSync(a, "utf-8"), first);
  assert.notEqual(fs.readFileSync(b, "utf-8"), first);
  assert.equal(fs.statSync(a).mode & 0o077, 0);
});

test("removeStaleFiles: drops files the new build no longer has, and nothing else", () => {
  const source = dirWith({ "migrations/001.sql": "", "migrations/002_old.sql": "" });
  const target = dirWith({ "migrations/001.sql": "", "migrations/002_old.sql": "", Dockerfile: "generated" });
  const list = path.join(TMP, "uat.files.json");
  removeStaleFiles(source, target, list);
  fs.renameSync(path.join(source, "migrations/002_old.sql"), path.join(source, "migrations/002_new.sql"));
  removeStaleFiles(source, target, list);
  assert.deepEqual(fs.readdirSync(path.join(target, "migrations")), ["001.sql"]);
  assert.ok(fs.existsSync(path.join(target, "Dockerfile")));
});

test("waitUntilAnswering: an app that never answers fails the deployment", async () => {
  await assert.rejects(
    waitUntilAnswering({ port: 1, projectName: "uat-none", deployDir: TMP, timeoutMs: 50 }),
    /does not answer on port 1/
  );
});

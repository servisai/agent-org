import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";
import { choosePort, pickDeploySource } from "./deploy.js";
import { gitRemoteEnv, runRemoteGit } from "./gitRemote.js";
import { followUpJobId } from "./jobIds.js";
import { redactSecrets } from "./redact.js";

const TOKEN = "ghp_FAKETOKENFORTESTS123";
const BASIC = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");

test("pickDeploySource: ships the build QA passed, never a guess between several", () => {
  const devTaskIds = ["beta", "alpha"]; // newest first
  assert.equal(pickDeploySource({ releaseSourceTaskId: "alpha", requested: "beta", devTaskIds }).taskId, "alpha");
  assert.equal(pickDeploySource({ requested: "alpha", devTaskIds }).taskId, "alpha");
  assert.match(pickDeploySource({ requested: "invented", devTaskIds }).error ?? "", /beta, alpha/);
  assert.match(pickDeploySource({ devTaskIds }).error ?? "", /2 Development builds/);
  assert.equal(pickDeploySource({ requested: "invented", devTaskIds: ["alpha"] }).taskId, "alpha");
});

test("choosePort: apps get different ports, and an environment keeps its own", async () => {
  const environments = [
    { app_name: "alpha", env: "uat" as const, mode: "greenfield" as const, url: "http://10.0.0.5:4100" },
  ];
  const base = { environments, reserved: new Map<string, number>(), preferred: 4100, isFree: async () => true };
  assert.equal(await choosePort({ ...base, appName: "alpha", env: "uat" }), 4100);
  assert.equal(await choosePort({ ...base, appName: "alpha", env: "prod" }), 4101);
  assert.equal(await choosePort({ ...base, appName: "beta", env: "uat" }), 4101);
  assert.equal(await choosePort({ ...base, appName: "beta", env: "uat", reserved: new Map([["uat-gamma", 4101]]) }), 4102);
});

test("choosePort: skips a port another program is listening on", async () => {
  const other = net.createServer();
  const busy = await new Promise<number>((r) => other.listen(0, "0.0.0.0", () => r((other.address() as net.AddressInfo).port)));
  try {
    const port = await choosePort({ appName: "a", env: "uat", preferred: busy, environments: [], reserved: new Map() });
    assert.notEqual(port, busy);
  } finally {
    other.close();
  }
});

test("a failed remote git command never exposes the token", async () => {
  const dir = path.join(os.tmpdir(), `agentorg-none-${process.pid}`);
  for (const repoUrl of ["https://127.0.0.1:1/o/r.git", `https://user:${TOKEN}@127.0.0.1:1/o/r.git`]) {
    await assert.rejects(runRemoteGit(["clone", repoUrl, dir], { repoUrl, timeout: 20_000, token: TOKEN }), (err: Error) => {
      const all = `${err.message}\n${JSON.stringify(err)}\n${err.stack}`;
      assert.match(err.message, /clone/);
      assert.ok(!all.includes(TOKEN) && !all.includes(BASIC));
      return true;
    });
  }
});

test("gitRemoteEnv: git really sends the token, and only for https remotes", async () => {
  let auth: string | undefined;
  const server = http.createServer((req, res) => {
    auth = req.headers.authorization;
    res.writeHead(404).end();
  });
  const port = await new Promise<number>((r) => server.listen(0, "127.0.0.1", () => r((server.address() as net.AddressInfo).port)));
  const env = { ...gitRemoteEnv("https://example.com/o/r.git", TOKEN), no_proxy: "*", NO_PROXY: "*" };
  await promisify(execFile)("git", ["ls-remote", `http://127.0.0.1:${port}/o/r.git`], { env }).catch(() => {});
  server.close();
  assert.equal(auth, `Basic ${BASIC}`);
  assert.ok(!Object.values(gitRemoteEnv("git@example.com:o/r.git", TOKEN)).some((v) => v?.includes(BASIC)));
});

test("redactSecrets", () => {
  const out = redactSecrets(`Authorization: Basic ${BASIC} for https://u:p@host/x with ${TOKEN}`, [TOKEN]);
  assert.equal(out, "Authorization: Basic [redacted] for https://[redacted]@host/x with [redacted]");
  assert.equal(redactSecrets("Basic auth failed", [""]), "Basic auth failed");
});

test("followUpJobId: same parent job = same id (no double enqueue), a later run = a new id", () => {
  assert.equal(followUpJobId("coding-retry", "1.2", "7"), followUpJobId("coding-retry", "1.2", "7"));
  assert.notEqual(followUpJobId("coding-retry", "1.2", "7"), followUpJobId("coding-retry", "1.2", "8"));
  assert.ok(!followUpJobId("coding-retry", "1.2", "a:b").includes(":")); // BullMQ rejects ':'
});

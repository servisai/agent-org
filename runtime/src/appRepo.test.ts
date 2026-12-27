import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { describeSave, recordQaPass, RepoConfig, saveAppVersion, saveQaPassedVersion } from "./appRepo.js";
import { hashTree, workspaceDirFor } from "./workspaces.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "agentorg-repo-test-"));
process.env.WORKSPACES_DIR = path.join(TMP, "workspaces");
const deploymentsDir = path.join(TMP, "deployments");
const TOKEN = "ghp_FAKETOKENFORTESTS1234567890abcdefghij";

/** A GitHub stand-in: the API over http, the repositories as bare repositories on disk. */
const repos = new Map<string, { private: boolean; owner: string }>();
const requests: string[] = [];
let createStatus = 201;
const bare = (name: string) => path.join(TMP, "remote", `${name}.git`);
const describe = (name: string) => ({
  html_url: `https://github.test/${repos.get(name)!.owner}/${name}`,
  clone_url: bare(name),
  default_branch: "main",
  private: repos.get(name)!.private,
  owner: { login: repos.get(name)!.owner },
});
function makeRepo(name: string, opts = { private: true, owner: "Acme" }) {
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare(name)]);
  repos.set(name, opts);
}
const server = http.createServer(async (req, res) => {
  requests.push(`${req.method} ${req.url}`);
  const send = (status: number, body: unknown) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { message: "Bad credentials" });
  const m = req.url!.match(/^\/repos\/\w+\/(.+)$/);
  if (m) return repos.has(m[1]) ? send(200, describe(m[1])) : send(404, { message: "Not Found" });
  if (req.url === "/users/acme") return send(200, { type: "Organization" });
  if (req.url === "/users/someone") return send(200, { type: "User" });
  if (req.url === "/user") return send(200, { login: "bot" });
  if (req.url === "/orgs/acme/repos") {
    if (createStatus !== 201) return send(createStatus, { message: `Resource not accessible with ${TOKEN}` });
    let body = "";
    for await (const chunk of req) body += chunk;
    const { name, private: isPrivate } = JSON.parse(body) as { name: string; private: boolean };
    makeRepo(name, { private: isPrivate, owner: "Acme" });
    return send(201, describe(name));
  }
  send(404, { message: "Not Found" });
});

let config: RepoConfig;
before(async () => {
  fs.mkdirSync(path.join(TMP, "remote"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  config = { provider: "github", owner: "acme", token: TOKEN, apiUrl: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, targetRepoUrl: "" };
});
after(() => {
  server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

let count = 0;
function build(files: Record<string, string>): string {
  const dir = path.join(TMP, `build-${count++}`);
  write(dir, files);
  return dir;
}
function write(dir: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
}
const git = (name: string, ...args: string[]) => execFileSync("git", [`--git-dir=${bare(name)}`, ...args], { encoding: "utf-8" }).trim();
const files = (name: string, ref = "main") => git(name, "ls-tree", "-r", "--name-only", ref).split("\n");
const save = (appName: string, dir: string, subject = "A version") =>
  saveAppVersion({ appName, version: { dir, subject, devTaskId: "1.2" }, config, deploymentsDir });

test("a new app gets a private repo; each version is one commit that mirrors the build", async () => {
  const first = await save("shop", build({ "server.js": "1", "old.js": "x", "node_modules/a/index.js": "x", ".factory/verify.json": "{}" }), "Build the shop");
  assert.equal(first?.status, "saved", first?.note);
  assert.equal(repos.get("shop")?.private, true);
  assert.deepEqual(files("shop"), ["old.js", "server.js"]);

  const v2 = build({ "server.js": "2" });
  const second = await save("shop", v2, "Change the shop");
  assert.deepEqual(files("shop"), ["server.js"]); // a removed file disappears
  assert.equal(git("shop", "log", "--format=%s"), "Change the shop\nBuild the shop");
  assert.equal(second?.commitUrl, `https://github.test/Acme/shop/commit/${git("shop", "rev-parse", "main")}`);

  assert.equal((await save("shop", v2))?.status, "unchanged"); // a repeated job adds nothing
  assert.equal(git("shop", "rev-list", "--count", "main"), "2");
});

test("changes people made in the repo are kept: the next version goes to its own branch", async () => {
  await save("edited", build({ "a.js": "1", "b.js": "1" }));
  const clone = path.join(TMP, "clone");
  execFileSync("git", ["clone", "-q", bare("edited"), clone]);
  write(clone, { "a.js": "human" });
  execFileSync("git", ["-c", "user.name=h", "-c", "user.email=h@h", "commit", "-qam", "human change"], { cwd: clone });
  execFileSync("git", ["push", "-q", "origin", "main"], { cwd: clone });

  const v2 = build({ "a.js": "1", "b.js": "2" });
  const r = await save("edited", v2);
  assert.equal(r?.status, "branched", r?.note);
  assert.equal(git("edited", "show", "main:a.js"), "human");
  assert.match(describeSave(r!), /for you to merge/);
  assert.equal((await save("edited", v2))?.commitUrl, r?.commitUrl);
  // The branch holds only the factory's own change, so merging it keeps both
  assert.equal(git("edited", "diff", "--name-only", `main...${r!.branch}`), "b.js");
});

test("a repo with other code, a public empty repo and one that moved away are left alone", async () => {
  makeRepo("theirs");
  const clone = path.join(TMP, "theirs");
  execFileSync("git", ["clone", "-q", bare("theirs"), clone], { stdio: "ignore" });
  write(clone, { "x.txt": "theirs" });
  execFileSync("git", ["add", "."], { cwd: clone });
  execFileSync("git", ["-c", "user.name=h", "-c", "user.email=h@h", "commit", "-qm", "x"], { cwd: clone });
  execFileSync("git", ["push", "-q", "origin", "HEAD:main"], { cwd: clone });
  makeRepo("open", { private: false, owner: "Acme" });
  makeRepo("moved", { private: true, owner: "elsewhere" });
  const dir = build({ "a.js": "1" });
  assert.match((await save("theirs", dir))?.note ?? "", /already holds other code/);
  assert.deepEqual(files("theirs"), ["x.txt"]);
  assert.match((await save("open", dir))?.note ?? "", /public repository/);
  assert.match((await save("moved", dir))?.note ?? "", /another account, `elsewhere`/);
  for (const name of ["open", "moved"]) assert.equal(git(name, "for-each-ref"), "");
});

test("credentials stay out: such files are left out, and a secret in the code stops the save", async () => {
  const r = await save("tidy", build({ "a.js": "1", ".env": "X=1", ".env.example": "X=", "certs/site.key": "k", ".github/workflows/ci.yml": "on: push" }));
  assert.deepEqual(files("tidy"), [".env.example", "a.js"]);
  assert.match(describeSave(r!), /Left out: `\.env`, `\.github\/workflows\/ci\.yml`, `certs\/site\.key`/);

  write(path.join(deploymentsDir, "leaky"), { "uat.env": "POSTGRES_USER=app\nPOSTGRES_PASSWORD=0123456789abcdef01234567\n" });
  for (const secret of ["0123456789abcdef01234567", TOKEN, `AKIA${"A".repeat(16)}`]) {
    const refused = await save("leaky", build({ "db.js": `connect("${secret}")` }));
    assert.equal(refused?.status, "failed");
    assert.match(refused?.note ?? "", /`db\.js` contains/);
    assert.ok(!describeSave(refused!).includes(secret));
  }
  assert.ok(!repos.has("leaky")); // nothing was created for it

  await save("subject", build({ "a.js": "1" }), `Use ${TOKEN}`);
  assert.equal(git("subject", "log", "--format=%s"), "New version of subject");
});

test("an app deployed before it had a repo: its deployed version becomes the first commit", async () => {
  write(path.join(deploymentsDir, "kanban"), {
    "uat.env": "POSTGRES_PASSWORD=fedcba9876543210fedcba98\n",
    "uat/server.js": "old",
    "uat/docker-compose.yml": "# Generated by agent-org\nservices:\n",
  });
  const r = await saveAppVersion({ appName: "kanban", config, deploymentsDir });
  assert.equal(r?.status, "saved", r?.note);
  assert.deepEqual(files("kanban"), ["server.js"]);
  assert.equal((await saveAppVersion({ appName: "kanban", config, deploymentsDir }))?.status, "unchanged");

  // The same happens by itself when a change to such an app passes QA first
  write(path.join(deploymentsDir, "older", "uat"), { "server.js": "old" });
  await save("older", build({ "server.js": "new" }), "Change");
  assert.equal(git("older", "log", "--format=%s"), "Change\nVersion deployed before this repository existed");
});

test("not configured: says what to set, contacts nobody, and has no default owner", async () => {
  const before = requests.length;
  const dir = build({ "a.js": "1" });
  const version = { dir, subject: "x" };
  const noOwner = await saveAppVersion({ appName: "a", version, config: { ...config, owner: "" } });
  assert.equal(noOwner?.status, "not_configured");
  assert.match(describeSave(noOwner!), /set GIT_ORG .* in \.env and restart/);
  assert.match((await saveAppVersion({ appName: "a", version, config: { ...config, owner: "", token: "" } }))?.note ?? "", /GIT_ORG.* and GIT_TOKEN/);
  assert.match((await saveAppVersion({ appName: "a", version, config: { ...config, provider: "gitlab" } }))?.note ?? "", /GIT_PROVIDER=github/);
  assert.equal(await saveAppVersion({ appName: "a", version, config: { ...config, targetRepoUrl: "https://x/y.git" } }), null);
  assert.equal(requests.length, before);
});

test("GitHub refusals are explained without the token, and never go to a personal account instead", async () => {
  createStatus = 403;
  const refused = await save("denied", build({ "a.js": "1" }));
  createStatus = 201;
  assert.match(refused?.note ?? "", /may not create repositories in `acme`/);
  assert.ok(!describeSave(refused!).includes(TOKEN));
  const other = await saveAppVersion({ appName: "b", version: { dir: build({ "a.js": "1" }), subject: "x" }, config: { ...config, owner: "someone" } });
  assert.match(other?.note ?? "", /personal account and GIT_TOKEN belongs to a different one/);
  assert.ok(!requests.includes("POST /user/repos"));
});

test("saveQaPassedVersion: only the exact content that passed QA is saved", async () => {
  assert.equal(await saveQaPassedVersion("9.9", { config, deploymentsDir }), null);
  const dir = workspaceDirFor("development", "9.1");
  write(dir, { "a.js": "tested" });
  recordQaPass("9.1", { appName: "gated", treeHash: hashTree(dir), subject: "Gated" });
  assert.equal((await saveQaPassedVersion("9.1", { config, deploymentsDir }))?.status, "saved");
  assert.deepEqual(files("gated"), ["a.js"]);
  write(dir, { "a.js": "changed later" });
  assert.match((await saveQaPassedVersion("9.1", { config, deploymentsDir }))?.note ?? "", /changed since it passed QA/);
});

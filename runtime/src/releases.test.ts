import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { addHumanMessage, ensureChecklist, loadFullSpec, saveApp, saveSpec, UPGRADE_CHECK } from "./acceptance.js";
import type { DeployGateRow, HandoffGateRow } from "./db.js";
import {
  appNameForBuild,
  assertUsableBase,
  assignApps,
  currentRelease,
  deployConflict,
  HandoffItem,
  oneAtATime,
  pmThreadContext,
  Release,
  releasesFrom,
  undeliveredHandoff,
} from "./releases.js";
import { changedMigrations, hashTree, startFromBuild, workspaceDirFor, writeVerification } from "./workspaces.js";

process.env.WORKSPACES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "agentorg-rel-"));

const put = (dir: string, rel: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
};

const gate = (id: number, payload: Record<string, unknown>, over: Partial<DeployGateRow> = {}): DeployGateRow => ({
  id,
  task_id: "pm1",
  action_category: "deploy_uat",
  payload,
  decided_at: new Date(id * 1000),
  has_retry: false,
  ...over,
});
const release = (sourceTaskId: string, over: Partial<Release> = {}): Release => ({
  gateId: 1,
  appName: "kanban",
  env: "uat",
  sourceTaskId,
  threadId: "pm1",
  at: 1,
  ...over,
});
const ticket = (over: Partial<HandoffItem> = {}): HandoffItem => ({ department: "development", title: "T", prompt: "P", ...over });

test("releases: recorded deployments count, and so do successful ones from before they were recorded", () => {
  const spec = (sourceTaskId: string, appName = "kanban") => ({ spec: { appName, env: "uat", sourceTaskId } });
  const env = [{ app_name: "kanban", env: "uat" as const }];
  const list = releasesFrom(
    [
      gate(1, spec("d1"), { has_retry: true }), // failed before the record existed
      gate(2, spec("d1")), // the deployment that worked
      gate(3, spec("dx", "never-ran")), // approved but no environment
      gate(4, { ...spec("d2"), tracked: true }), // approved now, still running or failed
    ],
    env
  );
  assert.deepEqual(list.map((r) => r.gateId), [2]);
  const later = releasesFrom([gate(2, spec("d1")), gate(4, { ...spec("d2"), tracked: true, deployedAt: new Date(9e6).toISOString() })], env);
  assert.equal(currentRelease(later, "kanban")?.sourceTaskId, "d2");
});

test("app names: decided once, kept by every version, never shared by two apps", () => {
  assert.equal(appNameForBuild("n1", "Build a Kanban board, with a very long title", []), "build-a-kanban-board-with-a-very");
  assert.equal(appNameForBuild("n1", "something else", []), "build-a-kanban-board-with-a-very");
  assert.equal(appNameForBuild("n2", "Build a Kanban board, with a very long title", []), "build-a-kanban-board-with-a-very-2");
  // Deployed before names were stored, and its thread summary has been overwritten since
  assert.equal(appNameForBuild("n3", "add labels", [release("n3", { appName: "implement-postgresql-backed-kanb" })]), "implement-postgresql-backed-kanb");
  saveApp("n4", { appName: "implement-postgresql-backed-kanb", baseTaskId: "n3" });
  assert.equal(appNameForBuild("n4", "Add labels", []), "implement-postgresql-backed-kanb");
});

test("deploy guard: refuses to replace a version the build does not contain, allows updates and going back", () => {
  saveApp("v2a", { appName: "kanban", baseTaskId: "v1" });
  saveApp("v2b", { appName: "kanban", baseTaskId: "v1" });
  saveApp("v3", { appName: "kanban", baseTaskId: "v2a" });
  const spec = { appName: "kanban", env: "uat" as const };
  assert.equal(deployConflict(spec, "v2a", [release("v1")]), null);
  assert.equal(deployConflict(spec, "v3", [release("v1")]), null);
  assert.equal(deployConflict(spec, "v1", [release("v3")]), null);
  assert.match(String(deployConflict(spec, "v2b", [release("v2a")])), /updated after this change was started/);
  assert.match(String(deployConflict(spec, "other", [release("v1")])), /name of another app/);
  assert.equal(deployConflict({ appName: "kanban", env: "prod" }, "v2b", [release("v2a")]), null);
});

test("tickets: a change goes to the thread's app, several for one app are merged, an unclear one is refused", () => {
  assert.equal(assignApps([ticket()], []).items[0].changeOf, undefined);
  assert.equal(assignApps([ticket({ changeOf: "forged" })], []).items[0].changeOf, undefined);
  assert.equal(assignApps([ticket({ app: "new" })], ["kanban"]).items[0].changeOf, undefined);
  const merged = assignApps([ticket(), ticket({ title: "T2", prompt: "P2" }), ticket({ department: "finance" })], ["kanban"]).items;
  assert.equal(merged.length, 2);
  assert.equal(merged[0].changeOf, "kanban");
  assert.match(merged[0].prompt, /P\n\n## T2\nP2/);
  assert.match(String(assignApps([ticket()], ["a", "b"]).error), /several deployed apps/);
  assert.equal(assignApps([ticket({ app: "b" })], ["a", "b"]).items[0].changeOf, "b");
});

test("PM context: the deployed specification and a change that is not deployed yet", () => {
  saveSpec("p1", "REQ-1 boards");
  saveSpec("p2", "REQ-2 labels");
  saveApp("p2", { appName: "kanban", baseTaskId: "p1" });
  const handoff = (id: number, status: HandoffGateRow["status"], payload = {}): HandoffGateRow => ({ id, status, payload: { spec: `spec ${id}`, ...payload } });
  const live = [release("p1", { gateId: 5 })];
  assert.equal(undeliveredHandoff([handoff(1, "approved")], live), null); // from before dispatches were recorded
  assert.equal(undeliveredHandoff([handoff(6, "approved", { dispatched: ["p2"] })], live)?.id, 6);
  assert.equal(undeliveredHandoff([handoff(6, "approved", { dispatched: ["p2"] })], [release("p2")]), null);

  const urls = new Map([["kanban", "http://x:4101"]]);
  const text = pmThreadContext({ threadId: "pm1", releases: live, handoffGates: [handoff(6, "pending")], urls });
  assert.match(text, /App `kanban` \(http:\/\/x:4101\)\nREQ-1 boards/);
  assert.match(text, /NOT DEPLOYED YET[\s\S]*not approved yet[\s\S]*spec 6/);
  assert.equal(pmThreadContext({ threadId: "pm2", releases: live, handoffGates: [], urls }), "");
});

test("a change starts from a copy of the deployed build, and released migrations stay as they are", () => {
  const base = workspaceDirFor("development", "b1");
  put(base, "server.js", "v1");
  put(base, "migrations/001_init.sql", "CREATE TABLE a();");
  put(base, "node_modules/pg/index.js", "pg");
  writeVerification(base, { command: "npm test", image: "", workdir: "", testsExecuted: 1, treeHash: hashTree(base), ranAt: "", devTaskId: "b1" });
  assertUsableBase("b1");

  const dir = workspaceDirFor("development", "b2");
  fs.mkdirSync(dir, { recursive: true });
  startFromBuild("b1", dir);
  assert.equal(hashTree(dir), hashTree(base));
  assert.ok(fs.existsSync(path.join(dir, "node_modules/pg/index.js")));
  assert.ok(!fs.existsSync(path.join(dir, ".factory")));
  put(dir, "server.js", "v2");
  startFromBuild("b1", dir); // a retry keeps the work
  assert.equal(fs.readFileSync(path.join(dir, "server.js"), "utf-8"), "v2");

  put(dir, "migrations/002_labels.sql", "ALTER TABLE a ADD b int;");
  assert.deepEqual(changedMigrations(base, dir), []);
  put(dir, "migrations/001_init.sql", "CREATE TABLE a(b int);");
  assert.deepEqual(changedMigrations(base, dir), ["migrations/001_init.sql"]);

  put(base, "server.js", "edited later");
  assert.throws(() => assertUsableBase("b1"), /changed after it was verified/);
});

test("checks of a change: old ones keep their ids, replaced ones go, new ids are never reused", async () => {
  const replies = (list: unknown[]) => {
    const prompts: string[] = [];
    return { prompts, ask: async (p: string) => (prompts.push(p), JSON.stringify(list.shift() ?? {})) };
  };
  saveSpec("c1", "REQ-1 cards");
  await ensureChecklist({
    devTaskId: "c1",
    spec: loadFullSpec("c1")!,
    ask: replies([{ checks: [{ req: "REQ-1", text: "shows cards" }, { req: "REQ-1", text: "has two fields" }] }]).ask,
  });

  saveSpec("c2", "REQ-2 labels");
  saveApp("c2", { appName: "kanban", baseTaskId: "c1" });
  addHumanMessage("c2", "At most 5 labels");
  const full = loadFullSpec("c2")!;
  assert.match(full, /REQ-2 labels[\s\S]*At most 5 labels[\s\S]*before this change[\s\S]*REQ-1 cards/);

  const r2 = replies([
    { checks: [{ req: "REQ-2", text: "has three fields" }], retired: ["AC-2", "AC-3", "AC-99"], decisions: ["d"] },
    { missing: [{ req: "REQ-2", text: "sixth label refused" }], retired: [] },
  ]);
  const second = await ensureChecklist({ devTaskId: "c2", spec: full, upgrade: true, ask: r2.ask });
  assert.deepEqual(second.checks.map((c) => [c.id, c.carried === true]), [["AC-1", true], ["AC-3", false], ["AC-4", false], ["AC-5", false]]);
  assert.equal(second.checks[3].text, UPGRADE_CHECK);
  assert.deepEqual(second.retired?.map((c) => c.id), ["AC-2"]);
  assert.match(r2.prompts[0], /AC-2.*has two fields/);
  assert.ok(!r2.prompts[0].includes("REQ-1 cards")); // the split sees only the change
  assert.equal(await ensureChecklist({ devTaskId: "c2", spec: full, ask: r2.ask }).then((l) => l.checks.length), 4); // stored
  assert.equal(r2.prompts.length, 2);

  // An unusable split still tests everything old, plus the change as a whole
  saveSpec("c3", "REQ-3 colours");
  saveApp("c3", { appName: "kanban", baseTaskId: "c2" });
  const third = await ensureChecklist({ devTaskId: "c3", spec: loadFullSpec("c3")!, upgrade: true, ask: async () => "no json" });
  assert.deepEqual(third.checks.map((c) => c.id), ["AC-1", "AC-3", "AC-4", "AC-5", "AC-6"]);
  assert.equal(third.fallback, true);
});

test("deployments of one app run one after the other, also after a failure", async () => {
  const log: string[] = [];
  const slow = oneAtATime("Kanban", async () => {
    await new Promise((r) => setTimeout(r, 20));
    log.push("first");
    throw new Error("x");
  });
  const next = oneAtATime("kanban", async () => log.push("second"));
  await assert.rejects(slow);
  await next;
  assert.deepEqual(log, ["first", "second"]);
});

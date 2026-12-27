import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { assertSameBuild, RETRY_ACTION, retryBlocks, retryGateFor, withoutButton } from "./deployRetry.js";
import type { ApprovedActionPayload } from "./queue.js";
import { BuildIntegrityError, WorkspaceNotFoundError, workspaceDirFor } from "./workspaces.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "agentorg-retry-"));
process.env.WORKSPACES_DIR = TMP;
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const spec = { appName: "kanban", env: "uat" as const, sourceTaskId: "1.1" };
const server = path.join(workspaceDirFor("development", "1.1"), "server.js");
fs.mkdirSync(path.dirname(server), { recursive: true });
fs.writeFileSync(server, "// approved");

const job = (over: Partial<ApprovedActionPayload> = {}): ApprovedActionPayload => ({
  kind: "execute-approved-action",
  taskId: "9.9",
  department: "product-management",
  channelId: "C1",
  gateId: 5,
  actionCategory: "deploy_uat",
  payload: { department: "product-management", spec },
  ...over,
});

test("a failed deployment gets a retry gate with the approved details", () => {
  const gate = retryGateFor(job(), new Error("port is already allocated"));
  assert.equal(gate?.actionCategory, "deploy_uat");
  assert.deepEqual(gate?.payload.spec, spec);
  assert.equal(gate?.payload.retryOfGateId, 5);
});

test("no retry for other actions, or when repeating the deployment cannot help", () => {
  assert.equal(retryGateFor(job({ actionCategory: "handoff" }), new Error("x")), null);
  assert.equal(retryGateFor(job(), new WorkspaceNotFoundError("development/1.1", "db", [])), null);
  assert.equal(retryGateFor(job(), new BuildIntegrityError("changed")), null);
});

test("a retry ships only the approved build, also after a second failure", () => {
  const first = retryGateFor(job(), new Error("x"))!;
  const retry = job({ gateId: 6, payload: first.payload });
  assert.doesNotThrow(() => assertSameBuild(job())); // a first deployment has no hash yet
  assert.doesNotThrow(() => assertSameBuild(retry));
  fs.writeFileSync(server, "// changed by Development");
  assert.throws(() => assertSameBuild(retry), BuildIntegrityError);
  assert.equal(retryGateFor(retry, new Error("x"))?.payload.buildHash, first.payload.buildHash);
  assert.equal(retryGateFor(retry, new Error("x"))?.payload.retryOfGateId, 6);
});

test("the click replaces the button and keeps the error readable", () => {
  const blocks = retryBlocks(7, ":x: port is already allocated");
  assert.match(JSON.stringify(blocks), /"deploy_retry:7"/);
  assert.equal("deploy_retry:7".match(RETRY_ACTION)?.[1], "7");
  const done = JSON.stringify(withoutButton(blocks, "Retry started"));
  assert.match(done, /port is already allocated/);
  assert.match(done, /Retry started/);
  assert.doesNotMatch(done, /deploy_retry/);
});

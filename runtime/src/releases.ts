import {
  lineage,
  loadApp,
  loadChange,
  loadFullSpec,
  MAX_SPEC_CHARS,
  saveApp,
  specForPrompt,
  storedAppNames,
} from "./acceptance.js";
import {
  DeployGateRow,
  EnvironmentRecord,
  getTask,
  HandoffGateRow,
  listApprovedDeployGates,
  listEnvironments,
} from "./db.js";
import type { DeploySpec } from "./deploy.js";
import {
  BuildIntegrityError,
  hashTree,
  readVerification,
  resolveSourceWorkspace,
  safeAppName,
  workspaceDirFor,
} from "./workspaces.js";

/**
 * What is deployed, and how a change request continues from it.
 *
 * A PM thread owns the apps deployed from it. A change posted there becomes a new Development ticket
 * that starts with a copy of the deployed build, so every version stays as it was released, and keeps
 * the app's name, address and database. A build that is live is never edited in place.
 */

export interface Release {
  gateId: number;
  appName: string;
  env: "uat" | "prod";
  /** The Development task whose build is deployed. */
  sourceTaskId: string;
  /** The PM thread it was approved in. */
  threadId: string;
  at: number;
}

/** Successful deployments, newest first. */
export function releasesFrom(
  gates: DeployGateRow[],
  environments: Array<Pick<EnvironmentRecord, "app_name" | "env">>
): Release[] {
  const releases: Release[] = [];
  for (const g of gates) {
    const spec = g.payload.spec as DeploySpec | undefined;
    if (!spec?.appName) continue;
    const appName = safeAppName(spec.appName);
    const env = g.action_category === "promote_prod" ? "prod" : "uat";
    const deployedAt = typeof g.payload.deployedAt === "string" ? Date.parse(g.payload.deployedAt) : null;
    // Gates from before deployments were recorded: approved, not known to have failed, and running
    const legacy =
      !g.payload.tracked && !g.has_retry && environments.some((e) => e.app_name === appName && e.env === env);
    if (deployedAt === null && !legacy) continue;
    releases.push({
      gateId: g.id,
      appName,
      env,
      sourceTaskId: spec.sourceTaskId ?? g.task_id,
      threadId: g.task_id,
      at: deployedAt ?? g.decided_at?.getTime() ?? 0,
    });
  }
  return releases.sort((a, b) => b.at - a.at || b.gateId - a.gateId);
}

/** The version a change continues from: what is in UAT, since production only gets versions from there. */
export function currentRelease(releases: Release[], appName: string, env?: "uat" | "prod"): Release | undefined {
  const own = releases.filter((r) => r.appName === appName);
  return env ? own.find((r) => r.env === env) : (own.find((r) => r.env === "uat") ?? own[0]);
}

export const appsOfThread = (releases: Release[], threadId: string): string[] => [
  ...new Set(releases.filter((r) => r.threadId === threadId).map((r) => r.appName)),
];

export async function loadReleases(): Promise<Release[]> {
  return releasesFrom(await listApprovedDeployGates(), await listEnvironments());
}

/** Decide the name of a build's app once and store it. A new app never gets a name that is in use. */
export function appNameForBuild(devTaskId: string, title: string, releases: Release[]): string {
  const stored = loadApp(devTaskId);
  if (stored) return stored.appName;
  let name = releases.find((r) => r.sourceTaskId === devTaskId)?.appName;
  if (!name) {
    const taken = new Set([...storedAppNames(), ...releases.map((r) => r.appName)]);
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 32).replace(/^-|-$/g, "");
    const proposed = slug || safeAppName(`app-${devTaskId}`);
    name = proposed;
    for (let n = 2; taken.has(name); n++) name = `${proposed}-${n}`;
  }
  saveApp(devTaskId, { appName: name });
  return name;
}

/**
 * The app a Development task builds: the same name for its folder, containers, address and repository.
 * The runtime decides it, not a model, and every later version of the app keeps it.
 */
export async function resolveAppName(devTaskId: string): Promise<string> {
  return appNameForBuild(devTaskId, (await getTask(devTaskId))?.summary ?? "", await loadReleases());
}

/**
 * Why deploying this build would throw away a version that is live, or null. Two changes built from
 * the same version do not contain each other. Going back to an earlier version is allowed.
 */
export function deployConflict(spec: DeploySpec, buildTaskId: string, releases: Release[]): string | null {
  const appName = safeAppName(spec.appName);
  const live = currentRelease(releases, appName, spec.env);
  if (!live || lineage(buildTaskId).includes(live.sourceTaskId) || lineage(live.sourceTaskId).includes(buildTaskId)) {
    return null;
  }
  return loadChange(buildTaskId)?.appName === appName
    ? `Not deployed: \`${appName}\` was updated after this change was started, and this build does not contain that update (\`task:${live.sourceTaskId}\`). ` +
        "Post the change again in this thread, so it is built on the current version."
    : `Not deployed: \`${appName}\` is already the name of another app, which this build would replace. ` +
        "Post the request again in a new thread, so it is deployed under its own name.";
}

/** Throws when the deployed build cannot serve as the start of a change. */
export function assertUsableBase(devTaskId: string): void {
  resolveSourceWorkspace({ sourceTaskId: devTaskId });
  const dir = workspaceDirFor("development", devTaskId);
  const verified = readVerification(dir);
  if (verified && hashTree(dir) !== verified.treeHash) {
    throw new BuildIntegrityError(
      `The files of the deployed build (\`task:${devTaskId}\`) were changed after it was verified, so a change cannot safely start from them.`
    );
  }
}

// --- PM handoffs -----------------------------------------------------------------------------

export interface HandoffItem {
  department: string;
  priority?: "p0" | "p1" | "p2";
  title: string;
  prompt: string;
  /** Written by the PM: a deployed app of this thread, or "new". */
  app?: string;
  /** Set by the runtime: the deployed app this ticket changes. */
  changeOf?: string;
}

/**
 * Decide which Development tickets change a deployed app of this thread. Tickets for the same app are
 * merged: built side by side they would each lack the other's work.
 */
export function assignApps(items: HandoffItem[], apps: string[]): { items: HandoffItem[]; error?: string } {
  const out: HandoffItem[] = [];
  for (const { changeOf: _ignored, ...item } of items) {
    if (item.department !== "development" || apps.length === 0 || item.app?.trim().toLowerCase() === "new") {
      out.push(item);
      continue;
    }
    const named = item.app?.trim() ? apps.find((a) => a === safeAppName(item.app!.trim())) : undefined;
    const target = named ?? (apps.length === 1 ? apps[0] : undefined);
    if (!target) {
      return { items: [], error: `this thread has several deployed apps (${apps.join(", ")}), and the ticket does not say which one to change` };
    }
    const same = out.find((o) => o.changeOf === target);
    if (same) same.prompt += `\n\n## ${item.title}\n${item.prompt}`;
    else out.push({ ...item, changeOf: target });
  }
  return { items: out };
}

// --- What the PM needs to know when a human writes in a thread ---------------------------------

/** The latest ticket of this thread, unless a deployed version already contains it. */
export function undeliveredHandoff(gates: HandoffGateRow[], releases: Release[]): HandoffGateRow | null {
  const latest = gates[0];
  if (!latest) return null;
  const dispatched = latest.payload.dispatched as string[] | undefined;
  const delivered = dispatched
    ? releases.some((r) => lineage(r.sourceTaskId).some((id) => dispatched.includes(id)))
    : latest.status === "approved" && releases.some((r) => r.gateId > latest.id);
  return delivered ? null : latest;
}

const HANDOFF_STATE = {
  pending: "not approved yet, so Development has not started on it",
  approved: "approved, so Development has it, but it is not deployed",
  rejected: "rejected by the human",
} as const;

export function pmThreadContext(p: {
  threadId: string;
  releases: Release[];
  handoffGates: HandoffGateRow[];
  urls: Map<string, string>;
}): string {
  const own = p.releases.filter((r) => r.threadId === p.threadId);
  const apps = appsOfThread(p.releases, p.threadId);
  const open = undeliveredHandoff(p.handoffGates, own);
  const parts: string[] = [];

  if (apps.length > 0) {
    const budget = Math.floor(MAX_SPEC_CHARS / apps.length);
    parts.push(
      `## DEPLOYED FROM THIS THREAD\n${apps
        .map((app) => {
          const live = currentRelease(own, app)!;
          const spec = loadFullSpec(live.sourceTaskId);
          return `### App \`${app}\`${p.urls.has(app) ? ` (${p.urls.get(app)})` : ""}\n${spec ? specForPrompt(spec, budget) : "(no stored specification)"}`;
        })
        .join("\n\n")}`,
      `## HOW TO HANDLE A CHANGE
The human's message is a follow-up to the above. If it asks for a change to a deployed app:
- Specify only what changes; the specification above stays valid for everything else. For each point say what is new, and which existing requirement (REQ-*) it replaces, if any. Continue the REQ numbering for new requirements, and state exact texts, limits and defaults.
- Say what happens to data that is already stored, for example which value existing records get for a new field. Existing data is never dropped unless the human asks for that.
- Emit ONE \`handoffs\` ticket for \`development\` per app, with \`"app": "<app name>"\`. Development continues from the deployed code, and approval later updates the same app at the same address with the same database. Never ask for a rebuild. Use \`"app": "new"\` only when the human clearly asks for a separate, additional app.
- Skip market research, and draw a wireframe only for screens that change.
If it is a question or a remark, answer it without a \`handoffs\` block. If it is a \`deploy-env\` block, repeat that block unchanged and nothing else.`
    );
  }

  if (open) {
    const handoffs = (open.payload.handoffs as HandoffItem[] | undefined) ?? [];
    parts.push(
      `## ${apps.length ? "CHANGE THAT IS NOT DEPLOYED YET" : "YOUR LATEST SPECIFICATION IN THIS THREAD"}
State: ${HANDOFF_STATE[open.status]}. The human may be responding to it.
${apps.length ? "Development starts from the deployed version, which does not contain this. So a new ticket must repeat everything from it that is still wanted." : "If they want something changed, deliver the complete updated specification and ticket, not only the difference. If it is a question, answer it without a `handoffs` block. If it is a `deploy-env` block, repeat that block unchanged and nothing else."}

${specForPrompt(String(open.payload.spec ?? handoffs.map((h) => `${h.title}\n${h.prompt}`).join("\n\n")))}`
    );
  }
  return parts.join("\n\n");
}

/** For a new thread: where the apps that exist already are changed. */
export function otherAppsContext(apps: Array<{ appName: string; url?: string; threadLink?: string }>): string {
  if (apps.length === 0) return "";
  return `## APPS ALREADY DEPLOYED FROM OTHER THREADS
${apps.map((a) => `- \`${a.appName}\`${a.url ? ` at ${a.url}` : ""}${a.threadLink ? `, thread: ${a.threadLink}` : ""}`).join("\n")}
An app is changed in the thread it was built in, because its specification is there. If the human clearly asks to change one of these apps, do not write a specification or a \`handoffs\` block: ask them to post the same message in that app's thread and give the link. For anything else, ignore this list.`;
}

/** Runs deployments of one app one after the other: each has to see what the previous one released. */
const deployQueue = new Map<string, Promise<unknown>>();
export function oneAtATime<T>(appName: string, run: () => Promise<T>): Promise<T> {
  const key = safeAppName(appName);
  const next = (deployQueue.get(key) ?? Promise.resolve()).then(run, run);
  deployQueue.set(key, next.catch(() => {}));
  return next;
}

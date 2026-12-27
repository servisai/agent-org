import { App, type types } from "@slack/bolt";
import { startArtifactsServer } from "./artifactsServer.js";
import { syncBoardMarkdown } from "./board.js";
import { ENV, loadDepartments } from "./config.js";
import { getTask, isRetryOutdated, resolveApprovalGate, resetTaskAttempt, updateBoardItemStatus, upsertTask } from "./db.js";
import { RETRY_ACTION, withoutButton } from "./deployRetry.js";
import { agentQueue } from "./queue.js";

const departments = loadDepartments();
const channelNameToDept = new Map<string, string>();
for (const [name, cfg] of departments.entries()) {
  channelNameToDept.set(cfg.channel.replace(/^#/, ""), name);
}

const app = new App({
  token: ENV.slackBotToken,
  appToken: ENV.slackAppToken,
  signingSecret: ENV.slackSigningSecret,
  socketMode: true,
});

// Cache Slack channel_id -> channel_name to avoid repeated API lookups
const channelIdCache = new Map<string, string>();

async function getChannelName(channelId: string): Promise<string | null> {
  if (channelIdCache.has(channelId)) {
    return channelIdCache.get(channelId)!;
  }
  const info = await app.client.conversations.info({ channel: channelId });
  const name = info.channel?.name;
  if (name) channelIdCache.set(channelId, name);
  return name ?? null;
}

// Listen to messages in mapped #agent-* department channels
app.message(async ({ message, say }) => {
  if (message.subtype || !("text" in message) || !message.text) return;
  if ("bot_id" in message && message.bot_id) return;

  const channelName = await getChannelName(message.channel);
  if (!channelName) return;

  const dept = channelNameToDept.get(channelName);
  if (!dept) return;

  // One Slack thread = one task
  const taskId = ("thread_ts" in message && message.thread_ts) || message.ts;

  // The summary says what the thread is about, so a later reply does not replace it
  const known = await getTask(taskId);
  await upsertTask({
    taskId,
    department: dept,
    channelId: message.channel,
    status: "queued",
    summary: known?.summary ? undefined : message.text.slice(0, 200),
  });
  await resetTaskAttempt(taskId);

  await agentQueue.add("lead-task", {
    kind: "lead-task",
    taskId,
    department: dept,
    channelId: message.channel,
    userText: message.text,
    requestedBy: message.user ?? "unknown",
  });

  await say({
    thread_ts: taskId,
    text: `:hourglass_flowing_sand: Queued for *${dept}* (\`task:${taskId}\`).`,
  });
});

// Handle Human-in-the-Loop Approve / Reject button clicks
app.action(/^gate_(approve|reject):(\d+)$/, async ({ action, ack, body, client }) => {
  await ack();
  if (action.type !== "button" || !("action_id" in action)) return;

  const match = action.action_id.match(/^gate_(approve|reject):(\d+)$/);
  if (!match) return;

  const decision = match[1] === "approve" ? "approved" : "rejected";
  const gateId = Number(match[2]);
  const userId = body.user.id;

  const resolved = await resolveApprovalGate({
    gateId,
    status: decision,
    decidedBy: userId,
  });

  if (!resolved) return;

  const channelId =
    "channel" in body && body.channel?.id ? body.channel.id : "";
  const deptName = String(resolved.payload.department ?? "customer-service");

  if (decision === "approved") {
    await agentQueue.add(
      "execute-approved-action",
      {
        kind: "execute-approved-action",
        taskId: resolved.task_id,
        department: deptName,
        channelId,
        gateId,
        actionCategory: resolved.action_category,
        payload: resolved.payload,
      },
      { jobId: `gate-${gateId}` }
    );
  } else {
    await updateBoardItemStatus({ taskId: resolved.task_id, status: "in_progress" });
    await syncBoardMarkdown(deptName);
    await upsertTask({
      taskId: resolved.task_id,
      department: deptName,
      channelId,
      status: "running",
    });
    if (channelId) {
      await client.chat.postMessage({
        channel: channelId,
        thread_ts: resolved.task_id,
        text: `:arrows_counterclockwise: Gate #${gateId} rejected — task reopened (\`in_progress\`). Reply in this thread with what failed or needs adjustment.`,
      });
    }
  }

  if ("message" in body && body.message && "channel" in body && body.channel) {
    const badge = decision === "approved" ? ":white_check_mark: Approved" : ":x: Rejected";
    await client.chat.update({
      channel: body.channel.id,
      ts: body.message.ts,
      text: `${badge} by <@${userId}> (gate #${gateId})`,
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `${badge} by <@${userId}> — *${resolved.action_category}* (gate #${gateId})`,
          },
        },
      ],
    });
  }
});

// Repeat a deployment that failed after it was approved: same build, same details, no agents involved
app.action(RETRY_ACTION, async ({ action, ack, body, client }) => {
  await ack();
  if (action.type !== "button" || !("action_id" in action)) return;
  if (body.type !== "block_actions" || !body.channel?.id) return;
  const gateId = Number(action.action_id.match(RETRY_ACTION)?.[1]);
  const channelId = body.channel.id;

  const outdated = await isRetryOutdated(gateId);
  // Only the first click gets the gate, so a double click cannot start two deployments
  const gate = await resolveApprovalGate({
    gateId,
    status: outdated ? "rejected" : "approved",
    decidedBy: body.user.id,
  });
  if (!gate) return;

  if (!outdated) {
    const department = String(gate.payload.department);
    await upsertTask({ taskId: gate.task_id, department, channelId, status: "running" });
    await agentQueue.add(
      "execute-approved-action",
      {
        kind: "execute-approved-action",
        taskId: gate.task_id,
        department,
        channelId,
        gateId,
        actionCategory: gate.action_category,
        payload: gate.payload,
      },
      { jobId: `gate-${gateId}` }
    );
  }

  if (body.message) {
    const note = outdated
      ? ":no_entry_sign: Not retried: a newer deployment of this app was approved after this one."
      : `:arrows_counterclockwise: Retry started by <@${body.user.id}> (gate #${gateId}). The result will be posted in this thread.`;
    await client.chat.update({
      channel: channelId,
      ts: body.message.ts,
      text: note,
      blocks: withoutButton((body.message.blocks ?? []) as types.KnownBlock[], note),
    });
  }
});

async function main() {
  startArtifactsServer();
  await app.start();
  console.log(
    `Slack control plane running. Loaded departments: ${[...departments.keys()].join(", ")}`
  );
}

main().catch((err) => {
  console.error("Fatal Slack app error:", err);
  process.exit(1);
});

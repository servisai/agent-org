import { App } from "@slack/bolt";
import cron from "node-cron";
import { ENV, loadDepartments } from "./config.js";
import { agentQueue, DailyReportPayload } from "./queue.js";

const departments = loadDepartments();
const slack = new App({
  token: ENV.slackBotToken,
  signingSecret: ENV.slackSigningSecret || "scheduler-unused",
}).client;

async function resolveChannelId(channelName: string): Promise<string | null> {
  const clean = channelName.replace(/^#/, "");
  const list = await slack.conversations.list({
    types: "public_channel,private_channel",
    limit: 200,
  });
  const found = list.channels?.find((c) => c.name === clean);
  return found?.id ?? null;
}

export function startScheduler(): void {
  for (const [name, dept] of departments.entries()) {
    for (const job of dept.schedule ?? []) {
      if (!cron.validate(job.cron)) {
        console.warn(`Invalid cron "${job.cron}" for ${name}/${job.name}`);
        continue;
      }

      cron.schedule(job.cron, async () => {
        console.log(`Triggering scheduled job ${name}/${job.name}`);
        await agentQueue.add(`cron:${name}:${job.name}`, {
          kind: "daily-report",
          department: name,
          channelName: dept.channel,
        } satisfies DailyReportPayload);
      });

      console.log(`Scheduled ${name}/${job.name} (${job.cron}) -> ${dept.channel}`);
    }
  }
}

export { resolveChannelId };

if (import.meta.url === `file://${process.argv[1]}`) {
  startScheduler();
}

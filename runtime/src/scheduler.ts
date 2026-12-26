import path from "node:path";
import { fileURLToPath } from "node:url";
import cron from "node-cron";
import { loadDepartments } from "./config.js";
import { agentQueue, DailyReportPayload } from "./queue.js";

const departments = loadDepartments();

export function startScheduler(): void {
  const timezone = process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
  for (const [name, dept] of departments.entries()) {
    for (const job of dept.schedule ?? []) {
      if (!cron.validate(job.cron)) {
        console.warn(`Invalid cron "${job.cron}" for ${name}/${job.name}`);
        continue;
      }

      cron.schedule(
        job.cron,
        async () => {
          console.log(`Triggering scheduled job ${name}/${job.name}`);
          await agentQueue.add(`cron:${name}:${job.name}`, {
            kind: "daily-report",
            department: name,
            channelName: dept.channel,
          } satisfies DailyReportPayload);
        },
        { timezone }
      );

      console.log(`Scheduled ${name}/${job.name} (${job.cron}, tz=${timezone}) -> ${dept.channel}`);
    }
  }
}

const currentFile = path.resolve(fileURLToPath(import.meta.url));
const entryFile = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (currentFile === entryFile) {
  startScheduler();
}

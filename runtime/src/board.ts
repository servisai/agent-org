import fs from "node:fs";
import path from "node:path";
import { ENV } from "./config.js";
import {
  BoardItem,
  BoardStatus,
  getDailyTokenSummary,
  listBoardItems,
} from "./db.js";

const COLUMNS: Array<{ key: BoardStatus; heading: string }> = [
  { key: "backlog", heading: "Backlog" },
  { key: "in_progress", heading: "In Progress" },
  { key: "review", heading: "Review" },
  { key: "done", heading: "Done" },
  { key: "blocked", heading: "Blocked" },
];

/** Sync Postgres board_items to g-brain/departments/<dept>/board.md */
export async function syncBoardMarkdown(department: string): Promise<string> {
  const items = await listBoardItems(department);
  const grouped = new Map<BoardStatus, BoardItem[]>();
  for (const col of COLUMNS) grouped.set(col.key, []);
  for (const item of items) {
    grouped.get(item.status)?.push(item);
  }

  const lines: string[] = [`# ${department} Agile Board`, ""];
  for (const col of COLUMNS) {
    lines.push(`## ${col.heading}`);
    const colItems = grouped.get(col.key) ?? [];
    if (colItems.length === 0) {
      lines.push("- (empty)");
    } else {
      for (const it of colItems) {
        const ref = it.task_id ? ` (\`task:${it.task_id}\`)` : "";
        lines.push(`- **[${it.priority.toUpperCase()}]** #${it.id} ${it.title}${ref}`);
      }
    }
    lines.push("");
  }

  const filePath = path.join(ENV.gBrainDir, "departments", department, "board.md");
  fs.writeFileSync(filePath, lines.join("\n"), "utf-8");
  return filePath;
}

/** Build a human-readable daily progress + token budget report for Slack. */
export async function buildDailyReport(department: string): Promise<string> {
  const items = await listBoardItems(department);
  const counts: Record<BoardStatus, number> = {
    backlog: 0,
    in_progress: 0,
    review: 0,
    done: 0,
    blocked: 0,
  };
  for (const item of items) counts[item.status]++;

  const tokenRows = await getDailyTokenSummary(
    department === "finance" ? undefined : department
  );

  const recentDone = items
    .filter((i) => i.status === "done" || i.status === "review")
    .slice(0, 5)
    .map((i) => `• #${i.id} [${i.status}] ${i.title}`)
    .join("\n");

  const blockers = items
    .filter((i) => i.status === "blocked")
    .map((i) => `• #${i.id} ${i.title}`)
    .join("\n");

  const tokenText = tokenRows.length
    ? tokenRows
        .map(
          (r) =>
            `• *${r.department}*: ${r.input_tokens} in / ${r.output_tokens} out (~$${r.cost_usd})`
        )
        .join("\n")
    : "• No token usage recorded today.";

  return [
    `*Daily Progress Report — ${department}* (${new Date().toISOString().slice(0, 10)})`,
    `*Board Summary*: Backlog ${counts.backlog} · In Progress ${counts.in_progress} · Review ${counts.review} · Done ${counts.done} · Blocked ${counts.blocked}`,
    recentDone ? `*Recent Highlights*\n${recentDone}` : `*Recent Highlights*\n• No completed/review items yet.`,
    blockers ? `*Blockers*\n${blockers}` : "",
    `*Today's Token Usage*\n${tokenText}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

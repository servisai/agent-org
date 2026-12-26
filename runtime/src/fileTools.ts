import fs from "node:fs";
import path from "node:path";
import { walkFiles } from "./workspaces.js";

/** How Dev and QA look at and change code that does not fit in one message. */

const MAX_READ_CHARS = 30_000;
const MAX_MATCHES = 100;
const MAX_SEARCHED_BYTES = 1_000_000;

export interface FilePart {
  content: string;
  /** Only when the file is not complete in `content`. */
  lines?: string;
  note?: string;
}

/** Whole lines from `fromLine` on, up to the size limit, and where to continue. */
export function readPart(text: string, fromLine = 1): FilePart {
  const lines = text.split("\n");
  const first = Math.max(1, Math.floor(fromLine) || 1);
  if (first > lines.length) throw new Error(`The file has only ${lines.length} lines`);
  let last = first - 1;
  let size = 0;
  while (last < lines.length && size + lines[last].length + 1 <= MAX_READ_CHARS) size += lines[last++].length + 1;
  const cutLine = last < first; // one line longer than the limit, e.g. minified code
  if (cutLine) last = first;
  const content = lines.slice(first - 1, last).join("\n").slice(0, MAX_READ_CHARS);
  if (first === 1 && last === lines.length && !cutLine) return { content };
  const notes = [
    cutLine ? `line ${first} is too long to show completely` : "",
    last < lines.length ? `continue with from_line ${last + 1}` : "",
  ].filter(Boolean);
  return { content, lines: `${first}-${last} of ${lines.length}`, ...(notes.length ? { note: notes.join("; ") } : {}) };
}

/** Replace text that occurs exactly once, or every occurrence with `all`. */
export function editText(text: string, oldText: string, newText: string, all = false): string {
  if (!oldText) throw new Error("old_text is empty. Use write_file to create a file");
  if (oldText === newText) throw new Error("old_text and new_text are the same");
  // Models write \n, also when the file uses Windows line endings
  if (!text.includes(oldText) && text.includes("\r\n") && !oldText.includes("\r")) {
    oldText = oldText.replace(/\n/g, "\r\n");
    newText = newText.replace(/\r?\n/g, "\r\n");
  }
  const parts = text.split(oldText);
  if (parts.length === 1) {
    throw new Error("old_text does not occur in the file. Read the file again and copy the text exactly, including spaces");
  }
  if (parts.length > 2 && !all) {
    throw new Error(`old_text occurs ${parts.length - 1} times. Include more surrounding lines, or set replace_all`);
  }
  return parts.join(newText);
}

/** Lines containing `query` (plain text, any case) as "path:line: text". */
export function searchFiles(dir: string, base: string, query: string): { matches: string[]; truncated: boolean } {
  const needle = query.toLowerCase();
  const matches: string[] = [];
  for (const rel of walkFiles(dir, base)) {
    const file = path.join(base, rel);
    if (fs.statSync(file).size > MAX_SEARCHED_BYTES) continue;
    const text = fs.readFileSync(file, "utf-8");
    if (text.includes("\0")) continue; // binary
    for (const [i, line] of text.split("\n").entries()) {
      if (!line.toLowerCase().includes(needle)) continue;
      if (matches.length === MAX_MATCHES) return { matches, truncated: true };
      matches.push(`${rel}:${i + 1}: ${line.trim().slice(0, 200)}`);
    }
  }
  return { matches, truncated: false };
}

import fs from "node:fs";
import path from "node:path";
import { ENV } from "./config.js";
import { db } from "./db.js";

export interface LessonMatch {
  filePath: string;
  title: string;
  content: string;
  similarity: number;
}

export interface DepartmentContext {
  orgDefaults: string;
  mustRemember: string;
  skills: Record<string, string>;
  relevantLessons: LessonMatch[];
}

function deptDir(department: string): string {
  return path.join(ENV.gBrainDir, "departments", department);
}

/** Load org-wide defaults shared across all departments. */
export function loadOrgDefaults(): string {
  const filePath = path.join(ENV.gBrainDir, "org-defaults.md");
  if (!fs.existsSync(filePath)) return "";
  return fs.readFileSync(filePath, "utf-8");
}

/** Tier 1: Read must-remember.md in full on every run. */
export function loadMustRemember(department: string): string {
  const filePath = path.join(deptDir(department), "must-remember.md");
  if (!fs.existsSync(filePath)) return "";
  return fs.readFileSync(filePath, "utf-8");
}

/** Load all skill playbooks for a department. */
export function loadSkills(department: string): Record<string, string> {
  const skillsDir = path.join(deptDir(department), "skills");
  const skills: Record<string, string> = {};
  if (!fs.existsSync(skillsDir)) return skills;

  for (const file of fs.readdirSync(skillsDir)) {
    if (!file.endsWith(".md")) continue;
    const name = file.replace(/\.md$/, "");
    skills[name] = fs.readFileSync(path.join(skillsDir, file), "utf-8");
  }
  return skills;
}

/** Tier 3: Search lessons/ by semantic similarity via Python embedder + pgvector. */
export async function searchLessons(
  department: string,
  queryText: string,
  limit = 5
): Promise<LessonMatch[]> {
  try {
    const resp = await fetch(`${ENV.embedderUrl}/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ texts: [queryText] }),
    });
    if (!resp.ok) return [];

    const data = (await resp.json()) as { embeddings: number[][] };
    const vector = data.embeddings[0];
    if (!vector?.length) return [];

    const vectorLiteral = `[${vector.map((v) => v.toFixed(6)).join(",")}]`;
    const res = await db.query<{
      file_path: string;
      title: string;
      content: string;
      similarity: number;
    }>(
      `
      SELECT
        file_path,
        COALESCE(title, file_path) AS title,
        content,
        1 - (embedding <=> $2::vector) AS similarity
      FROM brain_lessons
      WHERE department = $1
      ORDER BY embedding <=> $2::vector
      LIMIT $3
      `,
      [department, vectorLiteral, limit]
    );

    return res.rows.map((r) => ({
      filePath: r.file_path,
      title: r.title,
      content: r.content,
      similarity: r.similarity,
    }));
  } catch {
    // Embedder sidecar or DB may not be running in early local tests
    return [];
  }
}

export async function loadDepartmentContext(
  department: string,
  queryText: string
): Promise<DepartmentContext> {
  const [orgDefaults, mustRemember, skills, relevantLessons] = await Promise.all([
    Promise.resolve(loadOrgDefaults()),
    Promise.resolve(loadMustRemember(department)),
    Promise.resolve(loadSkills(department)),
    searchLessons(department, queryText),
  ]);
  return { orgDefaults, mustRemember, skills, relevantLessons };
}

/** Save an interactive HTML wireframe/artifact under departments/<dept>/artifacts/. */
export function saveHtmlArtifact(params: {
  department: string;
  taskId: string;
  html: string;
}): string {
  const artifactsDir = path.join(deptDir(params.department), "artifacts");
  fs.mkdirSync(artifactsDir, { recursive: true });
  const safeTaskId = params.taskId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const filePath = path.join(artifactsDir, `${safeTaskId}-wireframe.html`);
  fs.writeFileSync(filePath, params.html, "utf-8");
  return filePath;
}

/** Tier 2: Append a task execution record to logbook/YYYY-MM-DD-<taskId>.md */
export function writeLogbookEntry(params: {
  department: string;
  taskId: string;
  summary: string;
  details: string;
}): string {
  const logDir = path.join(deptDir(params.department), "logbook");
  fs.mkdirSync(logDir, { recursive: true });

  const date = new Date().toISOString().slice(0, 10);
  const safeTaskId = params.taskId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const filePath = path.join(logDir, `${date}-${safeTaskId}.md`);

  const body = `# Task ${params.taskId} (${date})\n\n## Summary\n${params.summary}\n\n## Details\n${params.details}\n`;
  fs.writeFileSync(filePath, body, "utf-8");
  return filePath;
}

/** Tier 3: Save a new lesson and trigger pgvector re-indexing. */
export async function saveLesson(params: {
  department: string;
  slug: string;
  title: string;
  body: string;
}): Promise<string> {
  const lessonsDir = path.join(deptDir(params.department), "lessons");
  fs.mkdirSync(lessonsDir, { recursive: true });

  const safeSlug = params.slug.replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase();
  const filePath = path.join(lessonsDir, `${safeSlug}.md`);
  fs.writeFileSync(filePath, `# ${params.title}\n\n${params.body}\n`, "utf-8");

  await fetch(`${ENV.embedderUrl}/reindex`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ department: params.department }),
  }).catch(() => {});

  return filePath;
}

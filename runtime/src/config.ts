import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import YAML from "yaml";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, "../..");
dotenv.config({ path: path.join(ROOT_DIR, ".env") });

export const ENV = {
  slackBotToken: process.env.SLACK_BOT_TOKEN ?? "",
  slackAppToken: process.env.SLACK_APP_TOKEN ?? "",
  slackSigningSecret: process.env.SLACK_SIGNING_SECRET ?? "",
  databaseUrl:
    process.env.DATABASE_URL ??
    "postgresql://agentorg:agentorg_dev_password@localhost:5432/gbrain",
  redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
  embedderUrl: process.env.EMBEDDER_URL ?? "http://localhost:8100",
  ollamaUrl: process.env.OLLAMA_URL ?? "http://localhost:11434",
  geminiApiKey: process.env.GEMINI_API_KEY ?? "",
  gBrainDir: process.env.G_BRAIN_DIR ?? path.join(ROOT_DIR, "g-brain"),
};

export type TrustPolicy = "human_yes" | "auto";

export interface DepartmentConfig {
  name: string;
  channel: string;
  mission: string;
  model: {
    lead: string;
    worker: string;
  };
  schedule?: Array<{ name: string; cron: string; skill: string }>;
  trust_gates: {
    save_lesson: TrustPolicy;
    routine_task: TrustPolicy;
    lesson_to_rule: TrustPolicy;
    publish_external: TrustPolicy;
    spend_money: TrustPolicy;
  };
}

/** Load all department configs from g-brain/departments/<dept>/config.yaml */
export function loadDepartments(): Map<string, DepartmentConfig> {
  const deptsDir = path.join(ENV.gBrainDir, "departments");
  const result = new Map<string, DepartmentConfig>();
  if (!fs.existsSync(deptsDir)) return result;

  for (const entry of fs.readdirSync(deptsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const configPath = path.join(deptsDir, entry.name, "config.yaml");
    if (!fs.existsSync(configPath)) continue;
    const parsed = YAML.parse(fs.readFileSync(configPath, "utf-8")) as DepartmentConfig;
    result.set(parsed.name, parsed);
  }
  return result;
}

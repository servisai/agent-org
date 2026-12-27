import fs from "node:fs";
import os from "node:os";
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
  artifactsHost: process.env.ARTIFACTS_HOST ?? "127.0.0.1",
  artifactsPort: Number(process.env.ARTIFACTS_PORT ?? 3100),
  publicBaseUrl: process.env.PUBLIC_BASE_URL ?? "",
  geminiApiKey: process.env.GEMINI_API_KEY ?? "",
  gBrainDir: process.env.G_BRAIN_DIR ?? path.join(ROOT_DIR, "g-brain"),
  ticketProvider: (process.env.TICKET_PROVIDER ?? "postgres") as TicketProviderName,
  wikiProvider: (process.env.WIKI_PROVIDER ?? "gbrain") as WikiProviderName,
  defaultQualityLevel: process.env.DEFAULT_QUALITY_LEVEL ?? "L2",
  gitProvider: (process.env.GIT_PROVIDER ?? "github") as GitProviderName,
  targetRepoUrl: process.env.TARGET_REPO_URL ?? "",
  gitBaseBranch: process.env.GIT_BASE_BRANCH ?? "main",
  gitToken: process.env.GIT_TOKEN ?? "",
  gitOrg: (process.env.GIT_ORG ?? "").trim(),
  githubApiUrl: (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, ""),
  gitAuthorName: process.env.GIT_AUTHOR_NAME ?? "Agent Org Bot",
  gitAuthorEmail: process.env.GIT_AUTHOR_EMAIL ?? "agent-bot@example.com",
  qaWorkflowMode: (process.env.QA_WORKFLOW_MODE ?? "pre_uat") as QaWorkflowMode,
};

export type TicketProviderName = "postgres" | "jira" | "linear" | "github";
export type WikiProviderName = "gbrain" | "confluence" | "notion" | "outline";
export type GitProviderName = "github" | "gitlab" | "bitbucket" | "generic";
export type QaWorkflowMode = "pre_uat" | "uat_first";

/** Detect the host's primary non-internal IPv4 address on the Wi-Fi / LAN. */
export function getHostLanIp(): string {
  const nets = os.networkInterfaces();
  // Prefer macOS Wi-Fi interface (en0) first, then any non-internal IPv4
  const preferred = ["en0", "en1", "eth0", "wlan0"];
  for (const name of preferred) {
    for (const net of nets[name] ?? []) {
      if (net.family === "IPv4" && !net.internal) return net.address;
    }
  }
  for (const entries of Object.values(nets)) {
    for (const net of entries ?? []) {
      if (net.family === "IPv4" && !net.internal) return net.address;
    }
  }
  return "127.0.0.1";
}

export function getArtifactsBaseUrl(): string {
  if (ENV.publicBaseUrl) return ENV.publicBaseUrl.replace(/\/+$/, "");
  return `http://${getHostLanIp()}:${ENV.artifactsPort}`;
}

export type TrustPolicy = "human_yes" | "auto";

export interface DepartmentConfig {
  name: string;
  channel: string;
  mission: string;
  daily_budget_usd?: number;
  model: {
    lead: string;
    worker: string;
    reviewer?: string;
    max_review_iterations?: number;
  };
  schedule?: Array<{ name: string; cron: string; skill: string }>;
  integrations?: {
    ticket_provider?: TicketProviderName;
    wiki_provider?: WikiProviderName;
  };
  trust_gates: {
    save_lesson: TrustPolicy;
    routine_task: TrustPolicy;
    lesson_to_rule: TrustPolicy;
    publish_external: TrustPolicy;
    spend_money: TrustPolicy;
    sandbox_exec?: TrustPolicy;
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

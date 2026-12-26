import { FlowProducer, Queue } from "bullmq";
import { Redis } from "ioredis";
import { ENV } from "./config.js";

export const redisConnection = new Redis(ENV.redisUrl, {
  maxRetriesPerRequest: null,
});

export const AGENT_QUEUE_NAME = "agent-org-tasks";

export const agentQueue = new Queue(AGENT_QUEUE_NAME, {
  connection: redisConnection,
  defaultJobOptions: {
    attempts: 4,
    backoff: { type: "exponential", delay: 3000 },
    removeOnComplete: { age: 3600, count: 500 },
    removeOnFail: { age: 86400, count: 500 },
  },
});

export const flowProducer = new FlowProducer({
  connection: redisConnection,
});

export interface LeadTaskPayload {
  kind: "lead-task";
  taskId: string;
  department: string;
  channelId: string;
  userText: string;
  requestedBy: string;
  /** Release gate only: the Development task whose build QA passed. */
  releaseSourceTaskId?: string;
}

export interface WorkerSubtaskPayload {
  kind: "worker-subtask";
  taskId: string;
  department: string;
  channelId: string;
  subtaskTitle: string;
  subtaskPrompt: string;
}

export interface ApprovedActionPayload {
  kind: "execute-approved-action";
  taskId: string;
  department: string;
  channelId: string;
  gateId: number;
  actionCategory: string;
  payload: Record<string, unknown>;
}

export interface DailyReportPayload {
  kind: "daily-report";
  department: string;
  channelName: string;
}


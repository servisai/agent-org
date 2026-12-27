import path from "node:path";
import { App } from "@slack/bolt";
import { Job, UnrecoverableError, Worker } from "bullmq";
import {
  addHumanMessage,
  loadChange,
  loadFullSpec,
  loadSpec,
  saveApp,
  saveSpec,
  specForPrompt,
  specFromPmOutput,
  storedChecklist,
} from "./acceptance.js";
import { describeSave, recordQaPass, saveQaPassedVersion } from "./appRepo.js";
import { buildDailyReport } from "./board.js";
import {
  loadDepartmentContext,
  saveHtmlArtifact,
  saveLesson,
  writeLogbookEntry,
} from "./brain.js";
import { BrowserUnavailableError, CodingLoopResult, runCodingLoop } from "./codingLoop.js";
import { generateWithRetry } from "./llm.js";
import { billedTokens, estimateUsd, TokenUsage } from "./pricing.js";
import { DepartmentConfig, ENV, getArtifactsBaseUrl, loadDepartments } from "./config.js";
import {
  createApprovalGate,
  findPassedQaTask,
  getDailyTokenSummary,
  getOrgCostBreakdown,
  getTask,
  incrementTaskAttempt,
  listBoardItems,
  listDevHandoffGates,
  listDevTasksForRoot,
  listEnvironments,
  markGateDeployed,
  recordDispatch,
  recordTokenUsage,
  resetTaskAttempt,
  upsertTask,
} from "./db.js";
import { commitDevSandboxToPr, DeploySpec, pickDeploySource, runDeploy } from "./deploy.js";
import { assertSameBuild, retryBlocks, retryGateFor } from "./deployRetry.js";
import { getTicketProvider } from "./integrations/tickets.js";
import { getWikiProvider } from "./integrations/wiki.js";
import {
  AGENT_QUEUE_NAME,
  agentQueue,
  ApprovedActionPayload,
  DailyReportPayload,
  flowProducer,
  LeadTaskPayload,
  redisConnection,
  WorkerSubtaskPayload,
} from "./queue.js";
import { followUpJobId } from "./jobIds.js";
import { ensureQaBrowserImage } from "./qaBrowser.js";
import { redactSecrets } from "./redact.js";
import {
  appsOfThread,
  assertUsableBase,
  assignApps,
  currentRelease,
  deployConflict,
  HandoffItem,
  loadReleases,
  oneAtATime,
  otherAppsContext,
  pmThreadContext,
  resolveAppName,
  undeliveredHandoff,
} from "./releases.js";
import { runInDockerSandbox, SandboxSpec } from "./sandbox.js";
import {
  BuildIntegrityError,
  collectSnapshot,
  WorkspaceNotFoundError,
  workspaceDirFor,
} from "./workspaces.js";
import { resolveSlackChannelId } from "./slackChannels.js";

const departments = loadDepartments();
const slack = new App({
  token: ENV.slackBotToken,
  signingSecret: ENV.slackSigningSecret || "worker-unused",
}).client;

interface SynthesizePayload {
  kind: "synthesize-task";
  taskId: string;
  department: string;
  channelId: string;
  userText: string;
  releaseSourceTaskId?: string;
}

interface PlanOutput {
  mode?: "direct" | "delegate";
  answer?: string;
  subtasks?: Array<{ title: string; prompt: string }>;
}

type AnyJobPayload =
  | LeadTaskPayload
  | WorkerSubtaskPayload
  | SynthesizePayload
  | ApprovedActionPayload
  | DailyReportPayload;

async function generateText(params: {
  model: string;
  prompt: string;
  json?: boolean;
  taskId?: string;
  channelId?: string;
  department: string;
}): Promise<string> {
  await assertWithinDailyBudget({
    department: params.department,
    model: params.model,
    channelId: params.channelId,
    taskId: params.taskId,
  });
  if (params.model.startsWith("ollama:")) {
    const ollamaModel = params.model.slice("ollama:".length);
    try {
      const resp = await fetch(`${ENV.ollamaUrl}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: ollamaModel,
          prompt: params.prompt,
          stream: false,
          ...(params.json ? { format: "json" } : {}),
        }),
      });
      if (!resp.ok) throw new Error(`Ollama HTTP ${resp.status}`);
      const data = (await resp.json()) as {
        response?: string;
        prompt_eval_count?: number;
        eval_count?: number;
      };
      await trackUsage({
        taskId: params.taskId,
        department: params.department,
        model: params.model,
        usageMetadata: {
          promptTokenCount: data.prompt_eval_count ?? 0,
          candidatesTokenCount: data.eval_count ?? 0,
        },
      });
      return data.response ?? "";
    } catch (err) {
      console.warn(
        `Ollama (${ollamaModel}) unavailable, falling back to gemini-3.5-flash-lite:`,
        err instanceof Error ? err.message : err
      );
      return generateText({ ...params, model: "gemini-3.5-flash-lite" });
    }
  }

  const response = await generateWithRetry({
    model: params.model,
    contents: [{ role: "user", parts: [{ text: params.prompt }] }],
    ...(params.json ? { config: { responseMimeType: "application/json" } } : {}),
  });
  await trackUsage({
    taskId: params.taskId,
    department: params.department,
    model: params.model,
    usageMetadata: response.usageMetadata,
  });
  return response.text ?? "";
}

const alertedToday = new Set<string>();

function getDeptBudget(department: string): number | undefined {
  return departments.get(department)?.daily_budget_usd;
}

async function assertWithinDailyBudget(params: {
  department: string;
  model: string;
  channelId?: string;
  taskId?: string;
}): Promise<void> {
  if (params.model.startsWith("ollama:")) return;
  const budget = getDeptBudget(params.department);
  if (budget === undefined) return;
  const [summary] = await getDailyTokenSummary(params.department);
  const spent = summary ? Number(summary.cost_usd) : 0;
  if (spent >= budget) {
    const msg = `:no_entry: Daily budget ($${budget.toFixed(2)}) reached for *${params.department}* (spent $${spent.toFixed(4)}). Request blocked.`;
    if (params.channelId && params.taskId) {
      await postThread(params.channelId, params.taskId, msg).catch(() => {});
    }
    throw new UnrecoverableError(msg);
  }
}

async function trackUsage(params: {
  taskId?: string;
  department: string;
  model: string;
  usageMetadata?: TokenUsage;
}) {
  const usage = params.usageMetadata ?? {};
  const { input: inputTokens, output: outputTokens } = billedTokens(usage);
  if (inputTokens === 0 && outputTokens === 0) return;
  await recordTokenUsage({
    taskId: params.taskId,
    department: params.department,
    model: params.model,
    inputTokens,
    outputTokens,
    estimatedCostUsd: estimateUsd(params.model, usage),
  });

  const budget = getDeptBudget(params.department);
  const alertKey = `${new Date().toISOString().slice(0, 10)}:${params.department}`;
  if (budget && !alertedToday.has(alertKey) && ENV.slackBotToken) {
    const [summary] = await getDailyTokenSummary(params.department);
    const spent = summary ? Number(summary.cost_usd) : 0;
    if (spent >= budget * 0.8) {
      alertedToday.add(alertKey);
      const financeChannelId = await resolveSlackChannelId(slack, "agent-finance");
      if (financeChannelId) {
        await slack.chat.postMessage({
          channel: financeChannelId,
          text: `:warning: *Budget Alert*: *${params.department}* has spent *$${spent.toFixed(4)}* today (${((spent / budget) * 100).toFixed(0)}% of its $${budget.toFixed(2)} daily budget).`,
        });
      }
    }
  }
}

async function postThread(channelId: string, threadTs: string, text: string) {
  if (!ENV.slackBotToken) return;
  await slack.chat.postMessage({ channel: channelId, thread_ts: threadTs, text });
}

async function postApprovalPrompt(params: {
  channelId: string;
  threadTs: string;
  gateId: number;
  category: string;
  preview: string;
}) {
  if (!ENV.slackBotToken) return;
  await slack.chat.postMessage({
    channel: params.channelId,
    thread_ts: params.threadTs,
    text: `Approval required for ${params.category}`,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*Approval Required* (\`${params.category}\` · gate #${params.gateId})\n\n${params.preview.slice(0, 2500)}`,
        },
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "Approve" },
            style: "primary",
            action_id: `gate_approve:${params.gateId}`,
          },
          {
            type: "button",
            text: { type: "plain_text", text: "Reject" },
            style: "danger",
            action_id: `gate_reject:${params.gateId}`,
          },
        ],
      },
    ],
  });
}

async function formatContextPrompt(
  dept: DepartmentConfig,
  ctx: Awaited<ReturnType<typeof loadDepartmentContext>>
): Promise<string> {
  const lessonsText = ctx.relevantLessons.length
    ? ctx.relevantLessons
        .map((l) => `### ${l.title} (score: ${l.similarity.toFixed(2)})\n${l.content}`)
        .join("\n\n")
    : "No prior lessons matched.";

  const skillsText = Object.entries(ctx.skills)
    .map(([name, md]) => `### Skill: ${name}\n${md}`)
    .join("\n\n");

  const boardItems = (await listBoardItems(dept.name))
    .filter((b) => b.status !== "done")
    .slice(0, 10);
  const boardText = boardItems.length
    ? boardItems
        .map((b) => `- #${b.id} [${b.status}] (${b.priority}) ${b.title}`)
        .join("\n")
    : "(no active board items)";

  const envs = (await listEnvironments()).filter((e) => e.status === "active");
  const hasProdOrBrownfield =
    Boolean(ENV.targetRepoUrl) ||
    envs.some((e) => e.env === "prod" || e.mode === "brownfield");
  const baselineQuality = hasProdOrBrownfield ? "L3" : ENV.defaultQualityLevel;

  const sections = [
    `You are the ${dept.name} department agent. Mission: ${dept.mission}`,
    `## EFFECTIVE QUALITY BASELINE\nBaseline: **${baselineQuality}**${
      hasProdOrBrownfield
        ? " (auto-escalated to L3 because a brownfield/production repo or prod environment is active)"
        : " (escalate to L3 if task involves auth, payments, PII, or public launch)"
    }`,
    ctx.orgDefaults ? `## ORG-WIDE PREFERENCES\n${ctx.orgDefaults}` : "",
    `## MUST REMEMBER\n${ctx.mustRemember || "(empty)"}`,
    `## LIVE AGILE BOARD\n${boardText}`,
    `## SKILLS\n${skillsText || "(none)"}`,
    `## RELEVANT LESSONS\n${lessonsText}`,
  ].filter(Boolean);

  if (dept.name === "finance") {
    const breakdown = await getOrgCostBreakdown();
    const costText = breakdown.length
      ? breakdown
          .map(
            (r) =>
              `- ${r.department} (${r.model}): today ${r.today_tokens} tokens ($${r.today_cost_usd}) | month ${r.month_tokens} tokens ($${r.month_cost_usd})`
          )
          .join("\n")
      : "(no token usage recorded in Postgres yet)";
    sections.push(`## LIVE ORG TOKEN & COST TELEMETRY\n${costText}`);
  }

  if (dept.name === "development" || dept.name === "qa-testing") {
    sections.push(
      `## QA WORKFLOW MODE\nCurrent mode: **${ENV.qaWorkflowMode}**${
        ENV.qaWorkflowMode === "pre_uat"
          ? " (Pre-UAT Integration QA: Dev builds and verifies in the sandbox tool loop; the runtime then auto-dispatches QA BEFORE deploy_uat. QA tests that exact build, mounted read-only at `/workspace/app`.)"
          : " (UAT-First: Dev proposes `deploy-env` for UAT first, and QA tests the live UAT URL.)"
      }`
    );
    if (envs.length > 0) {
      const envText = envs
        .map(
          (e) =>
            `- ${e.app_name} [${e.env}/${e.mode}]: ${e.url ?? e.pr_url ?? "pending"}`
        )
        .join("\n");
      sections.push(`## LIVE ENVIRONMENTS (UAT / PROD)\n${envText}`);
    }
  }

  return sections.join("\n\n");
}

async function runCodeReviewLoop(params: {
  dept: DepartmentConfig;
  taskId: string;
  channelId: string;
  userText: string;
  initialOutput: string;
}): Promise<{ finalOutput: string; reviewSummary: string }> {
  const reviewer = params.dept.model.reviewer;
  const looksLikeCode =
    /```(sandbox-exec|deploy-env)/i.test(params.initialOutput) ||
    (params.dept.name === "development" && params.initialOutput.length > 800);

  if (!reviewer || !looksLikeCode) {
    return { finalOutput: params.initialOutput, reviewSummary: "" };
  }

  const maxIterations = Math.min(Math.max(params.dept.model.max_review_iterations ?? 10, 1), 20);
  let currentOutput = params.initialOutput;
  let lastReview = "";

  for (let iter = 1; iter <= maxIterations; iter++) {
    lastReview = await generateText({
      model: reviewer,
      taskId: params.taskId,
      channelId: params.channelId,
      department: params.dept.name,
      prompt: `You are a senior independent code reviewer (${reviewer}). Review the following engineering deliverable concisely for bugs, security risks, missing error handling, and testability. End with an exact line: "Verdict: APPROVE" or "Verdict: REQUEST CHANGES".\n\n${currentOutput.slice(0, 6000)}`,
    });

    const approved =
      /Verdict:\s*APPROVE\b/i.test(lastReview) &&
      !/REQUEST CHANGES/i.test(lastReview);

    if (approved) {
      return {
        finalOutput: currentOutput,
        reviewSummary: `:mag: *Cross-Model Code Review* (\`${reviewer}\` · passed on iteration ${iter}/${maxIterations})\n${lastReview.trim()}`,
      };
    }

    if (iter < maxIterations) {
      await postThread(
        params.channelId,
        params.taskId,
        `:recycle: Review iteration ${iter}/${maxIterations} (\`${reviewer}\`): *REQUEST CHANGES* — sending back to *${params.dept.name}* to fix...`
      );
      const revised = await generateText({
        model: params.dept.model.lead,
        taskId: params.taskId,
        channelId: params.channelId,
        department: params.dept.name,
        prompt: `Original task:\n${params.userText}\n\nYour previous deliverable:\n${currentOutput.slice(0, 6000)}\n\nCode review feedback (iteration ${iter}/${maxIterations}):\n${lastReview}\n\nFix all valid review issues and output the COMPLETE updated deliverable in clean Markdown (preserving any updated \`sandbox-exec\`, \`deploy-env\`, \`html\`, and \`handoffs\` blocks).`,
      });
      if (revised.trim()) currentOutput = revised;
    }
  }

  return {
    finalOutput: currentOutput,
    reviewSummary: `:warning: *Cross-Model Code Review* (\`${reviewer}\` · reached max ${maxIterations}/${maxIterations} iterations — human review needed)\n${lastReview.trim()}`,
  };
}

async function finalizeTask(params: {
  dept: DepartmentConfig;
  taskId: string;
  channelId: string;
  userText: string;
  logDetails: string;
  finalSummary: string;
  releaseSourceTaskId?: string;
}) {
  const { finalOutput, reviewSummary } = await runCodeReviewLoop({
    dept: params.dept,
    taskId: params.taskId,
    channelId: params.channelId,
    userText: params.userText,
    initialOutput: params.finalSummary,
  });

  let slackText = finalOutput;
  const htmlMatch = slackText.match(/```html\s*([\s\S]*?)```/i);
  if (htmlMatch?.[1]) {
    const artifactPath = saveHtmlArtifact({
      department: params.dept.name,
      taskId: params.taskId,
      html: htmlMatch[1].trim(),
    });
    const filename = path.basename(artifactPath);
    const previewUrl = `${getArtifactsBaseUrl()}/artifacts/${params.dept.name}/${filename}`;
    slackText =
      slackText.replace(htmlMatch[0], "").trim() +
      `\n\n:art: *Interactive Wireframe*: ${previewUrl}\n_Local file: \`${artifactPath}\`_`;
  }

  // Extract optional cross-department handoffs block
  let handoffs: HandoffItem[] = [];
  const handoffMatch = slackText.match(/```handoffs\s*([\s\S]*?)```/i);
  if (handoffMatch?.[1]) {
    try {
      const parsed = JSON.parse(handoffMatch[1].trim()) as HandoffItem[];
      handoffs = parsed.filter((h) => h.department && departments.has(h.department) && h.title && h.prompt);
      // Enforce PM -> Dev -> QA state machine: PM cannot skip Dev to spawn QA directly
      if (params.dept.name === "product-management") {
        handoffs = handoffs.filter((h) => h.department !== "qa-testing");
        const assigned = assignApps(handoffs, appsOfThread(await loadReleases(), params.taskId));
        if (assigned.error) throw new Error(assigned.error);
        handoffs = assigned.items;
      }
      if (handoffs.length > 0) {
        const listText = handoffs
          .map((h) => `• *#${h.department}* [${(h.priority ?? "p1").toUpperCase()}]: ${h.title}`)
          .join("\n");
        slackText =
          slackText.replace(handoffMatch[0], "").trim() +
          `\n\n:arrow_right: *Proposed Downstream Handoffs*\n${listText}`;
      }
    } catch (err) {
      slackText += `\n\n:warning: *\`handoffs\` block ignored*: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  const changedApps = [...new Set(handoffs.flatMap((h) => h.changeOf ?? []))];
  if (changedApps.length > 0) {
    slackText +=
      `\n\n:pencil2: *Change to ${changedApps.map((a) => `\`${a}\``).join(", ")}*: Development continues from the deployed version. ` +
      "The name, address and stored data stay the same.";
    if (undeliveredHandoff(await listDevHandoffGates(params.taskId), await loadReleases())?.status === "approved") {
      slackText +=
        "\n:warning: An earlier change from this thread is not deployed yet, and this one does not build on it. Once one of the two is deployed, the other can no longer be. Check that this ticket contains everything you want, or deploy the earlier change first.";
    }
  }

  // Extract optional OpenHands-style sandbox-exec block (dev & qa only)
  let sandboxSpec: SandboxSpec | null = null;
  const sandboxMatch = slackText.match(/```sandbox-exec\s*([\s\S]*?)```/i);
  if (
    sandboxMatch?.[1] &&
    (params.dept.name === "development" || params.dept.name === "qa-testing")
  ) {
    try {
      const parsed = JSON.parse(sandboxMatch[1].trim()) as SandboxSpec;
      if (parsed.command) {
        sandboxSpec = parsed;
        const netLabel = parsed.allowNetwork === true ? "network: on" : "network: off";
        slackText =
          slackText.replace(sandboxMatch[0], "").trim() +
          `\n\n:gear: *Proposed Sandbox Command* (\`${parsed.image ?? "node:22-alpine"}\` · \`${netLabel}\`): \`${parsed.command}\``;
      }
    } catch (err) {
      slackText += `\n\n:warning: *Malformed \`sandbox-exec\` JSON ignored*: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  // Extract optional persistent UAT / Prod deployment block (development or PM release gate)
  let deploySpec: DeploySpec | null = null;
  const deployMatch =
    slackText.match(/```deploy-env\s*([\s\S]*?)```/i) ??
    slackText.match(/(?:^|\n)deploy-env\s*\n(\{[\s\S]*?\})/i);
  if (
    deployMatch?.[1] &&
    (params.dept.name === "development" || params.dept.name === "product-management")
  ) {
    try {
      const parsed = JSON.parse(deployMatch[1].trim()) as Partial<DeploySpec>;
      if (parsed.env === "uat" || parsed.env === "prod") {
        const source = pickDeploySource({
          releaseSourceTaskId: params.releaseSourceTaskId,
          requested: parsed.sourceTaskId,
          devTaskIds: (await listDevTasksForRoot(params.taskId)).map((t) => t.task_id),
        });
        if (source.error) throw new Error(source.error);
        deploySpec = {
          // Decided by the runtime: another name would be another app, with an empty database
          appName: await resolveAppName(source.taskId ?? params.taskId),
          env: parsed.env,
          mode: parsed.mode,
          port: parsed.port,
          ttlHours: parsed.ttlHours,
          sourceTaskId: source.taskId,
        };
        slackText =
          slackText.replace(deployMatch[0], "").trim() +
          `\n\n:rocket: *Proposed ${deploySpec.env.toUpperCase()} Deploy* (\`${deploySpec.mode ?? "greenfield"}\`): \`${deploySpec.appName}\``;
      }
    } catch (err) {
      slackText += `\n\n:warning: *\`deploy-env\` block ignored*: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  if (reviewSummary) {
    slackText += `\n\n${reviewSummary}`;
  }

  // Collapse large raw code blocks (>15 lines) in Slack; full output stays in logbook/
  slackText = slackText.replace(
    /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g,
    (full, lang: string, body: string) => {
      const lineCount = body.split("\n").length;
      if (lineCount <= 15) return full;
      const label = lang ? `\`${lang}\`` : "code";
      return `_[${label} block (${lineCount} lines) omitted from Slack — saved in logbook]_`;
    }
  );

  writeLogbookEntry({
    department: params.dept.name,
    taskId: params.taskId,
    summary: params.userText.slice(0, 140),
    details: `${params.logDetails}\n\n## Final Output\n${finalOutput}\n\n${reviewSummary}`,
  });

  await postThread(params.channelId, params.taskId, slackText);

  if (handoffs.length > 0) {
    const gateId = await createApprovalGate({
      taskId: params.taskId,
      actionCategory: "handoff",
      payload: {
        department: params.dept.name,
        handoffs,
        ...(params.dept.name === "product-management" ? { spec: specFromPmOutput(finalOutput) } : {}),
      },
    });
    await postApprovalPrompt({
      channelId: params.channelId,
      threadTs: params.taskId,
      gateId,
      category: "handoff",
      preview: `Dispatch ${handoffs.length} ticket(s) to: ${handoffs.map((h) => `*${h.department}*`).join(", ")}`,
    });
  }

  if (sandboxSpec) {
    const canAutoRun =
      params.dept.trust_gates.sandbox_exec === "auto" && sandboxSpec.allowNetwork !== true;
    if (canAutoRun) {
      await postThread(
        params.channelId,
        params.taskId,
        `:gear: Running automatically in isolated Docker sandbox (\`${sandboxSpec.image ?? "node:22-alpine"}\` · \`network: off\`): \`${sandboxSpec.command}\``
      );
      await agentQueue.add(
        "execute-approved-action",
        {
          kind: "execute-approved-action",
          taskId: params.taskId,
          department: params.dept.name,
          channelId: params.channelId,
          gateId: 0,
          actionCategory: "sandbox_exec",
          payload: { department: params.dept.name, spec: sandboxSpec },
        },
        { jobId: `auto-sandbox-${params.taskId}-${Date.now()}` }
      );
    } else {
      const gateId = await createApprovalGate({
        taskId: params.taskId,
        actionCategory: "sandbox_exec",
        payload: { department: params.dept.name, spec: sandboxSpec },
      });
      const netLabel = sandboxSpec.allowNetwork === true ? "network: on" : "network: off";
      await postApprovalPrompt({
        channelId: params.channelId,
        threadTs: params.taskId,
        gateId,
        category: "sandbox_exec",
        preview: `Run in isolated Docker sandbox (\`${sandboxSpec.image ?? "node:22-alpine"}\` · \`${netLabel}\`): \`${sandboxSpec.command}\``,
      });
    }
  }

  if (deploySpec) {
    const category = deploySpec.env === "prod" ? "promote_prod" : "deploy_uat";
    const gateId = await createApprovalGate({
      taskId: params.taskId,
      actionCategory: category,
      payload: { department: params.dept.name, spec: deploySpec, tracked: true },
    });
    const isUpdate = Boolean(currentRelease(await loadReleases(), deploySpec.appName, deploySpec.env));
    await postApprovalPrompt({
      channelId: params.channelId,
      threadTs: params.taskId,
      gateId,
      category,
      preview:
        `Deploy \`${deploySpec.appName}\` to *${deploySpec.env.toUpperCase()}* (${deploySpec.mode ?? "greenfield"})` +
        (isUpdate ? "\nThis updates the running app. Its address and stored data stay the same." : ""),
    });
  }

  const ticketProvider = getTicketProvider(params.dept);
  const hasDownstreamGate = handoffs.length > 0 || Boolean(sandboxSpec) || Boolean(deploySpec);

  if (hasDownstreamGate) {
    await getTicketProvider(params.dept).updateStatus({
      department: params.dept.name,
      taskId: params.taskId,
      status: "review",
    });
    await upsertTask({
      taskId: params.taskId,
      department: params.dept.name,
      channelId: params.channelId,
      status: "waiting_approval",
    });
  } else if (params.dept.trust_gates.routine_task === "human_yes") {
    const gateId = await createApprovalGate({
      taskId: params.taskId,
      actionCategory: "routine_task",
      payload: {
        department: params.dept.name,
        summary: params.finalSummary.slice(0, 500),
      },
    });
    await ticketProvider.updateStatus({
      department: params.dept.name,
      taskId: params.taskId,
      status: "review",
    });
    await upsertTask({
      taskId: params.taskId,
      department: params.dept.name,
      channelId: params.channelId,
      status: "waiting_approval",
    });
    await postApprovalPrompt({
      channelId: params.channelId,
      threadTs: params.taskId,
      gateId,
      category: "routine_task",
      preview: "Approve to mark this task *Done* on the Agile board.",
    });
  } else {
    await ticketProvider.updateStatus({
      department: params.dept.name,
      taskId: params.taskId,
      status: "done",
    });
    await upsertTask({
      taskId: params.taskId,
      department: params.dept.name,
      channelId: params.channelId,
      status: "done",
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Development & QA: tool-loop departments with a strict PM -> Dev -> QA -> PM state machine.
// The runtime (not the model) resolves workspaces, verifies test evidence, and routes defects.
// ---------------------------------------------------------------------------------------------

const MAX_CODING_ATTEMPTS = 3;
const MAX_QA_DEFECT_ROUNDS = 2;
const RETRY_MARKER = "\n\n[RETRY CONTEXT]";

/** Fix rounds are counted per Development ticket, so sibling tickets do not use up each other's. */
const qaRoundsKey = (devTaskId: string) => `qa-defect-rounds:${devTaskId}`;

async function routeQaDefect(args: {
  payload: LeadTaskPayload;
  currentTask: Awaited<ReturnType<typeof getTask>>;
  loopRes: CodingLoopResult;
  ticketProvider: ReturnType<typeof getTicketProvider>;
  jobId: string;
}) {
  const { payload, currentTask, loopRes, ticketProvider, jobId } = args;
  await ticketProvider.updateStatus({
    department: payload.department,
    taskId: payload.taskId,
    status: "blocked",
  });
  await upsertTask({
    taskId: payload.taskId,
    department: payload.department,
    channelId: payload.channelId,
    status: "blocked",
  });
  await postThread(
    payload.channelId,
    payload.taskId,
    `:bug: *QA found defects* (\`${loopRes.failureKind}\`)\n\n${loopRes.summary.slice(0, 2500)}`
  );

  const devTaskId = currentTask?.source_task_id ?? null;
  const devTask = devTaskId ? await getTask(devTaskId) : null;
  if (!devTaskId || !devTask) {
    await postThread(
      payload.channelId,
      payload.taskId,
      ":octagonal_sign: No originating Development task found in the task graph — human triage required."
    );
    return;
  }

  const roundsKey = qaRoundsKey(devTaskId);
  const rounds = await redisConnection.incr(roundsKey);
  await redisConnection.expire(roundsKey, 7 * 24 * 3600);

  if (rounds > MAX_QA_DEFECT_ROUNDS) {
    const msg = `:octagonal_sign: QA and Development have gone ${MAX_QA_DEFECT_ROUNDS} fix rounds without a passing build. Human intervention required.`;
    await postThread(payload.channelId, payload.taskId, msg);
    await postThread(devTask.channel_id, devTaskId, msg);
    return;
  }

  await postThread(
    devTask.channel_id,
    devTaskId,
    `:bug: QA (\`task:${payload.taskId}\`) reported defects (fix round ${rounds}/${MAX_QA_DEFECT_ROUNDS}). Re-running *development* on the same workspace.\n\n${loopRes.summary.slice(0, 1500)}`
  );
  await agentQueue.add(
    "lead-task",
    {
      kind: "lead-task",
      taskId: devTaskId,
      department: "development",
      channelId: devTask.channel_id,
      userText:
        `Fix the defects QA reported against your build. Work in the EXISTING workspace (list_files / read_file); do not start over.\n\n` +
        `Original ticket: ${devTask.summary ?? "(see thread)"}\n\nQA report:\n${loopRes.summary.slice(0, 12_000)}\n\n` +
        `Add or update automated tests so each defect is covered, then re-verify.`,
      requestedBy: "system:qa-defect",
    },
    { jobId: followUpJobId("qa-defect", devTaskId, jobId) }
  );
}

async function stopCoding(p: {
  payload: LeadTaskPayload;
  ticketProvider: ReturnType<typeof getTicketProvider>;
  status: "blocked" | "done";
}): Promise<void> {
  const { taskId, department, channelId } = p.payload;
  await p.ticketProvider.updateStatus({ department, taskId, status: p.status });
  await upsertTask({ taskId, department, channelId, status: p.status });
}

/** Link to a task's Slack thread, or undefined when Slack does not give one. */
async function threadLink(taskId: string): Promise<string | undefined> {
  const task = await getTask(taskId);
  if (!task) return undefined;
  return slack.chat
    .getPermalink({ channel: task.channel_id, message_ts: taskId })
    .then((r) => r.permalink)
    .catch(() => undefined);
}

async function handleCodingTask(args: {
  payload: LeadTaskPayload;
  dept: DepartmentConfig;
  systemPrompt: string;
  ticketProvider: ReturnType<typeof getTicketProvider>;
  jobId: string;
}) {
  const { payload, dept, systemPrompt, ticketProvider, jobId } = args;
  const isQa = payload.department === "qa-testing";
  const department = payload.department as "development" | "qa-testing";
  const currentTask = await getTask(payload.taskId);
  const specTaskId = isQa ? (currentTask?.source_task_id ?? null) : payload.taskId;
  if (!isQa) {
    const live = (await loadReleases()).find((r) => r.sourceTaskId === payload.taskId);
    if (live) {
      // Later versions start from this build and retries repeat it, so it stays as it was released
      const link = await threadLink(live.threadId);
      await stopCoding({ payload, ticketProvider, status: "done" });
      await postThread(
        payload.channelId,
        payload.taskId,
        `:lock: This build is deployed as \`${live.appName}\`, so it is not changed any more. Post what should change in its Product Management thread${link ? `: ${link}` : "."}\nDevelopment then continues from this version in a new thread.`
      );
      return;
    }
  }
  // Requests typed in the Development channel, and later replies in a Development thread
  if (!isQa && !/^(system|handoff):/.test(payload.requestedBy)) addHumanMessage(payload.taskId, payload.userText);

  const budgetCheck = () =>
    assertWithinDailyBudget({
      department: payload.department,
      model: dept.model.lead,
      channelId: payload.channelId,
      taskId: payload.taskId,
    });
  await budgetCheck();

  // Text written by a model or human is only a fallback hint; the task graph is authoritative.
  const hintMatch = isQa ? payload.userText.match(/development\/[a-zA-Z0-9._-]+/) : null;

  const change = loadChange(specTaskId);
  const previousQa = isQa && change ? await findPassedQaTask(change.baseTaskId) : null;

  let loopRes: CodingLoopResult;
  try {
    loopRes = await runCodingLoop({
      department,
      taskId: payload.taskId,
      model: dept.model.lead,
      systemPrompt,
      userPrompt: payload.userText,
      sourceTaskId: isQa ? (currentTask?.source_task_id ?? null) : null,
      requestedSourceWorkspace: hintMatch?.[0] ?? null,
      specTaskId,
      previousTestsDir: previousQa ? path.join(workspaceDirFor("qa-testing", previousQa), "tests") : null,
      browserImage: isQa
        ? () =>
            ensureQaBrowserImage(() =>
              postThread(
                payload.channelId,
                payload.taskId,
                ":hourglass_flowing_sand: Building the browser QA uses to test apps. This happens once and can take several minutes."
              )
            )
        : undefined,
      // With a target repo the build ships through that repo's own pipeline instead.
      requireDeployable: !isQa && !ENV.targetRepoUrl,
      beforeTurn: budgetCheck,
      onUsage: (usage) =>
        trackUsage({
          taskId: payload.taskId,
          department: payload.department,
          model: dept.model.lead,
          usageMetadata: usage,
        }),
    });
  } catch (err) {
    if (
      err instanceof WorkspaceNotFoundError ||
      err instanceof BuildIntegrityError ||
      err instanceof BrowserUnavailableError
    ) {
      // Deterministic failure: retrying cannot fix it. Say exactly what is wrong, once.
      await stopCoding({ payload, ticketProvider, status: "blocked" });
      writeLogbookEntry({
        department: payload.department,
        taskId: payload.taskId,
        summary: payload.userText.slice(0, 140),
        details: `Blocked before any model turn: ${err.message}`,
      });
      await postThread(
        payload.channelId,
        payload.taskId,
        `:octagonal_sign: *${payload.department}* cannot start: ${err.message}`
      );
      return;
    }
    throw err;
  }

  writeLogbookEntry({
    department: payload.department,
    taskId: payload.taskId,
    summary: payload.userText.slice(0, 140),
    details:
      `${loopRes.summary}\n\n` +
      (loopRes.notes.length ? `Notes:\n${loopRes.notes.map((n) => `- ${n}`).join("\n")}\n\n` : "") +
      (loopRes.trace.length ? `## Turns\n${loopRes.trace.join("\n")}\n\n` : "") +
      `## Last Sandbox Output (exit ${loopRes.lastExitCode})\nstdout:\n${loopRes.lastStdout}\nstderr:\n${loopRes.lastStderr}`,
  });

  // QA found a real defect: send it back to Development (bounded), do not retry QA.
  if (loopRes.defect) {
    await routeQaDefect({ payload, currentTask, loopRes, ticketProvider, jobId });
    return;
  }

  // The loop ended without a verified result: bounded retry in the SAME workspace.
  if (!loopRes.passed) {
    const attempts = await incrementTaskAttempt(payload.taskId);
    await ticketProvider.updateStatus({
      department: payload.department,
      taskId: payload.taskId,
      status: "blocked",
    });
    if (attempts >= MAX_CODING_ATTEMPTS) {
      await upsertTask({
        taskId: payload.taskId,
        department: payload.department,
        channelId: payload.channelId,
        status: "blocked",
      });
      await postThread(
        payload.channelId,
        payload.taskId,
        `:octagonal_sign: *${payload.department}* has no verified result after ${attempts}/${MAX_CODING_ATTEMPTS} attempts (\`${loopRes.failureKind ?? "unknown"}\`). Human intervention required.\n\n${loopRes.summary.slice(0, 1500)}`
      );
      return;
    }
    await postThread(
      payload.channelId,
      payload.taskId,
      `:recycle: Attempt ${attempts}/${MAX_CODING_ATTEMPTS} did not produce a verified result (\`${loopRes.failureKind ?? "unknown"}\`) — retrying in the same workspace...`
    );
    const base = payload.userText.split(RETRY_MARKER)[0];
    await agentQueue.add(
      "lead-task",
      {
        ...payload,
        userText:
          `${base}${RETRY_MARKER}\nAttempt ${attempts}/${MAX_CODING_ATTEMPTS} ended without a verified result (${loopRes.failureKind ?? "unknown"}).\n` +
          `What the earlier attempts did, and the files they left, is listed at the end.`,
        requestedBy: "system:coding-retry",
      },
      { jobId: followUpJobId("coding-retry", payload.taskId, jobId) }
    );
    return;
  }

  // ---- Passed ------------------------------------------------------------------------------
  await resetTaskAttempt(payload.taskId);
  await ticketProvider.updateStatus({
    department: payload.department,
    taskId: payload.taskId,
    status: "done",
  });
  await upsertTask({
    taskId: payload.taskId,
    department: payload.department,
    channelId: payload.channelId,
    status: "done",
  });
  // Tell the humans how contradictions in the specification were read, while they can still object
  const known = new Set(change ? storedChecklist(change.baseTaskId)?.decisions : []);
  const newDecisions = (loopRes.checklist?.decisions ?? []).filter((d) => !known.has(d));
  const decisions =
    !isQa && newDecisions.length
      ? `\n\n:scales: *Where the specification was unclear, this build and QA follow:*\n${newDecisions.map((d) => `- ${d}`).join("\n")}\nReply in this thread to change one.`
      : "";
  await postThread(
    payload.channelId,
    payload.taskId,
    `:white_check_mark: *${payload.department}* verified (test-backed run, exit \`0\`).\n\n${loopRes.summary.slice(0, 6000)}${decisions}`
  );

  if (!isQa) {
    await afterDevPassed({ payload, dept, currentTask, loopRes });
    return;
  }

  // QA passed -> back to PM for the Release Readiness Gate
  if (
    currentTask?.root_task_id &&
    currentTask?.root_channel_id &&
    currentTask.root_task_id !== payload.taskId
  ) {
    const devTaskId = currentTask.source_task_id ?? currentTask.parent_task_id ?? "";
    await redisConnection.del(qaRoundsKey(devTaskId));
    const dynamicAppName = await resolveAppName(devTaskId || currentTask.root_task_id);
    await postThread(
      currentTask.root_channel_id,
      currentTask.root_task_id,
      `:checkered_flag: *QA Passed* (\`task:${payload.taskId}\`). Handing back to *product-management* for Release Readiness Gate...`
    );
    if (devTaskId && loopRes.verification) {
      recordQaPass(devTaskId, {
        appName: dynamicAppName,
        treeHash: loopRes.verification.treeHash,
        subject: (await getTask(devTaskId))?.summary ?? "",
      });
      const saved = await saveQaPassedVersion(devTaskId);
      if (saved) await postThread(currentTask.root_channel_id, currentTask.root_task_id, describeSave(saved));
    }
    const spec = loadFullSpec(devTaskId);
    const isChange = loadChange(devTaskId) !== null;
    await agentQueue.add(
      "lead-task",
      {
        kind: "lead-task",
        taskId: currentTask.root_task_id,
        department: "product-management",
        channelId: currentTask.root_channel_id,
        userText: `Release Readiness Gate: QA verification passed for QA task ${payload.taskId} (Dev task: ${devTaskId}).\n\nQA Summary:\n${loopRes.summary.slice(0, 20_000)}\n\n${spec ? `Your PRD, as given to Development and QA:\n${specForPrompt(spec)}\n\n` : ""}${isChange ? `This build changes the deployed app ${dynamicAppName}: approval updates the running app and keeps its stored data. Say what changes for its users.\n\n` : ""}Name every check QA lists as not tested or tested only in part, so the human who approves knows. Review against your PRD acceptance criteria and Quality Level. If ready for UAT, summarize readiness and emit ONE fenced \`\`\`deploy-env\`\`\` JSON block:\n\`\`\`deploy-env\n{"appName":"${dynamicAppName}","env":"uat","port":4100,"sourceTaskId":"${devTaskId}"}\n\`\`\``,
        requestedBy: "system:qa-passed",
        releaseSourceTaskId: devTaskId || undefined,
      },
      { jobId: followUpJobId("qa-passed", payload.taskId, jobId) }
    );
  }
}

async function afterDevPassed(args: {
  payload: LeadTaskPayload;
  dept: DepartmentConfig;
  currentTask: Awaited<ReturnType<typeof getTask>>;
  loopRes: CodingLoopResult;
}) {
  const { payload, dept, currentTask, loopRes } = args;

  // Advisory cross-model review. Never a gate: the gate is the test evidence above.
  let advisory = "";
  const reviewer = dept.model.reviewer;
  if (reviewer) {
    try {
      const snapshot = collectSnapshot(workspaceDirFor("development", payload.taskId));
      const review = await generateText({
        model: reviewer,
        taskId: payload.taskId,
        channelId: payload.channelId,
        department: payload.department,
        prompt: `You are a senior independent code reviewer. Review this implementation for bugs, security risks (injection, XSS, unsafe file or network use, hardcoded secrets), missing error handling, and gaps in the tests. List the top issues by severity, concisely. This review is ADVISORY and does not block anything; do not output a verdict line.\n\n${snapshot}`,
      });
      advisory = review.trim().slice(0, 1800);
    } catch (err) {
      advisory = `(advisory review unavailable: ${err instanceof Error ? err.message : String(err)})`;
    }
    if (advisory) {
      await postThread(
        payload.channelId,
        payload.taskId,
        `:mag: *Advisory cross-model review* (\`${reviewer}\`, non-blocking)\n${advisory}`
      );
    }
  }

  if (ENV.targetRepoUrl) {
    const appName = await resolveAppName(payload.taskId);
    const prRes = await commitDevSandboxToPr({
      appName,
      taskId: payload.taskId,
      commitMessage: `feat(${appName}): ${currentTask?.summary ?? payload.taskId} [task:${payload.taskId}]`,
    }).catch((err) => {
      console.warn("Dev feature-branch PR failed:", err);
      return null;
    });
    if (prRes?.prUrl || prRes?.branch) {
      await postThread(
        payload.channelId,
        payload.taskId,
        `:git: Committed Dev code to branch \`${prRes.branch}\`${prRes.prUrl ? ` · PR: ${prRes.prUrl}` : ""}`
      );
    }
  }

  // Auto-dispatch QA. Dedupe per verified build and fix round: a retried job for the same build does
  // not dispatch twice, but every fix round gets a fresh QA run even when Development found nothing
  // to change (QA may have been wrong). MAX_QA_DEFECT_ROUNDS bounds the back and forth.
  const qaChannelId = await resolveSlackChannelId(slack, "#agent-qa-testing");
  if (!qaChannelId) {
    await postThread(
      payload.channelId,
      payload.taskId,
      ":warning: Could not find #agent-qa-testing; QA was not dispatched."
    );
    return;
  }
  const buildId = (loopRes.verification?.treeHash ?? `${Date.now()}`).slice(0, 12);
  const round = (await redisConnection.get(qaRoundsKey(payload.taskId))) ?? "0";
  const dedupeKey = `auto-qa:${payload.taskId}:${buildId}:${round}`;
  if (!(await redisConnection.set(dedupeKey, "1", "EX", 86400, "NX"))) {
    await postThread(
      payload.channelId,
      payload.taskId,
      `:information_source: Build \`${buildId}\` was already sent to *qa-testing* and has not changed, so it was not sent again. To re-test it, reply in its QA thread.`
    );
    return;
  }

  try {
    // Without a stored specification the ticket text is all there is
    const requirements = loadSpec(payload.taskId)
      ? "the full specification and its acceptance checks, which the runtime adds to your task."
      : `\n${payload.userText.split(RETRY_MARKER)[0].slice(0, 3000)}`;
    const qaPrompt =
      `Verify the build for: ${currentTask?.summary ?? payload.userText.slice(0, 200)}\n\n` +
      `Build under test: development task:${payload.taskId} · build ${buildId}. The runtime resolves it from the task graph and mounts it read-only at /workspace/app.\n\n` +
      `Requirements and acceptance criteria from the originating ticket: ${requirements}\n\n` +
      `Dev summary:\n${loopRes.summary.slice(0, 1500)}` +
      (advisory ? `\n\nAdvisory review notes (non-binding):\n${advisory.slice(0, 800)}` : "");
    const posted = await slack.chat.postMessage({
      channel: qaChannelId,
      text: `:incoming_envelope: *Auto-Handoff from development* (source \`task:${payload.taskId}\`, build \`${buildId}\`)\n${qaPrompt.slice(0, 2500)}`,
    });
    const qaTaskId = posted.ts ?? `${Date.now()}`;
    await upsertTask({
      taskId: qaTaskId,
      department: "qa-testing",
      channelId: qaChannelId,
      status: "queued",
      summary: `QA: ${currentTask?.summary ?? payload.taskId}`.slice(0, 200),
      parentTaskId: payload.taskId,
      rootTaskId: currentTask?.root_task_id ?? payload.taskId,
      rootChannelId: currentTask?.root_channel_id ?? payload.channelId,
      sourceTaskId: payload.taskId,
    });
    await agentQueue.add(
      "lead-task",
      {
        kind: "lead-task",
        taskId: qaTaskId,
        department: "qa-testing",
        channelId: qaChannelId,
        userText: qaPrompt,
        requestedBy: "handoff:development",
      },
      { jobId: `auto-qa-${qaTaskId}` }
    );
    await postThread(
      payload.channelId,
      payload.taskId,
      `:arrow_right: Auto-dispatched build \`${buildId}\` to *qa-testing* (\`task:${qaTaskId}\`).`
    );
  } catch (err) {
    await redisConnection.del(dedupeKey); // let a retry re-dispatch
    throw err;
  }
}

/** What the PM has to know about earlier work when a human writes; empty for everything else. */
async function pmContext(payload: LeadTaskPayload): Promise<string> {
  if (payload.department !== "product-management" || /^(system|handoff):/.test(payload.requestedBy)) return "";
  const releases = await loadReleases();
  const urls = new Map(
    (await listEnvironments()).filter((e) => e.env === "uat" && e.url).map((e) => [e.app_name, String(e.url)])
  );
  const own = pmThreadContext({
    threadId: payload.taskId,
    releases,
    handoffGates: await listDevHandoffGates(payload.taskId),
    urls,
  });
  if (own) return own;
  const apps = [...new Set(releases.map((r) => r.appName))].slice(0, 20);
  return otherAppsContext(
    await Promise.all(
      apps.map(async (appName) => ({
        appName,
        url: urls.get(appName),
        threadLink: await threadLink(currentRelease(releases, appName)!.threadId),
      }))
    )
  );
}

async function handleLeadTask(payload: LeadTaskPayload, jobId: string) {
  const dept = departments.get(payload.department);
  if (!dept) throw new Error(`Unknown department: ${payload.department}`);

  await upsertTask({
    taskId: payload.taskId,
    department: payload.department,
    channelId: payload.channelId,
    status: "running",
  });

  const ticketProvider = getTicketProvider(dept);
  const ticketRef = await ticketProvider.createTicket({
    department: payload.department,
    taskId: payload.taskId,
    title: payload.userText.slice(0, 120),
    description: payload.userText,
  });
  if (ticketRef.url) {
    await postThread(
      payload.channelId,
      payload.taskId,
      `:ticket: Tracked in *${ticketRef.provider}* (${ticketRef.externalId ?? "ticket"}): ${ticketRef.url}`
    );
  }

  const ctx = await loadDepartmentContext(payload.department, payload.userText);
  const systemPrompt = await formatContextPrompt(dept, ctx);

  // Development & QA run as tool loops with runtime-verified evidence (see handleCodingTask)
  if (payload.department === "development" || payload.department === "qa-testing") {
    await handleCodingTask({ payload, dept, systemPrompt, ticketProvider, jobId });
    return;
  }

  const threadContext = await pmContext(payload);

  const raw =
    (await generateText({
      model: dept.model.lead,
      taskId: payload.taskId,
      channelId: payload.channelId,
      department: payload.department,
      prompt: `${systemPrompt}${threadContext ? `\n\n---\n${threadContext}` : ""}\n\n---\nTask from Slack:\n${payload.userText}\n\nRULES:\n- NEVER reply with ETAs, promises of future work, or "we are working on it". Produce the complete deliverable immediately.\n- If this can be answered or built in a single step, respond directly in **clean Markdown** (do NOT wrap in JSON).${
        // Workers would not see the thread's specification
        threadContext
          ? ""
          : `\n- ONLY if it genuinely needs parallel workers, respond with ONLY valid JSON:\n{"mode":"delegate","subtasks":[{"title":"...","prompt":"..."}]}`
      }`,
    })) || "";

  const trimmed = raw.trim();
  const unfenced = trimmed.replace(/^```json\s*|\s*```$/gi, "").trim();
  let plan: PlanOutput | null = null;
  if (unfenced.startsWith("{")) {
    try {
      const parsed = JSON.parse(unfenced) as PlanOutput;
      if (parsed.mode === "delegate" && Array.isArray(parsed.subtasks)) {
        plan = parsed;
      } else if (parsed.mode === "direct" && parsed.answer) {
        plan = parsed;
      }
    } catch {
      // Not valid JSON; treat as direct Markdown below
    }
  }

  // 1-call fast path: direct Markdown (or parsed direct answer)
  if (!plan || plan.mode !== "delegate") {
    const directAnswer = plan?.answer ?? trimmed;
    await finalizeTask({
      dept,
      taskId: payload.taskId,
      channelId: payload.channelId,
      userText: payload.userText,
      logDetails: directAnswer,
      finalSummary: directAnswer,
      releaseSourceTaskId: payload.releaseSourceTaskId,
    });
    return;
  }

  const subtasks =
    plan.subtasks && plan.subtasks.length > 0
      ? plan.subtasks
      : [{ title: "Handle task", prompt: payload.userText }];

  await postThread(
    payload.channelId,
    payload.taskId,
    `:thread: Dispatching *${subtasks.length}* worker thread(s): ${subtasks
      .map((s) => `\`${s.title}\``)
      .join(", ")}`
  );

  // Fan out subtasks in parallel; synthesize-task runs once all children finish
  const flowJobOpts = {
    attempts: 4,
    backoff: { type: "exponential" as const, delay: 3000 },
  };
  await flowProducer.add({
    name: "synthesize-task",
    queueName: AGENT_QUEUE_NAME,
    opts: flowJobOpts,
    data: {
      kind: "synthesize-task",
      taskId: payload.taskId,
      department: payload.department,
      channelId: payload.channelId,
      userText: payload.userText,
      releaseSourceTaskId: payload.releaseSourceTaskId,
    } satisfies SynthesizePayload,
    children: subtasks.map((st) => ({
      name: "worker-subtask",
      queueName: AGENT_QUEUE_NAME,
      opts: flowJobOpts,
      data: {
        kind: "worker-subtask",
        taskId: payload.taskId,
        department: payload.department,
        channelId: payload.channelId,
        subtaskTitle: st.title,
        subtaskPrompt: st.prompt,
      } satisfies WorkerSubtaskPayload,
    })),
  });
}

async function handleWorkerSubtask(payload: WorkerSubtaskPayload): Promise<string> {
  const dept = departments.get(payload.department);
  if (!dept) throw new Error(`Unknown department: ${payload.department}`);

  const ctx = await loadDepartmentContext(payload.department, payload.subtaskPrompt);
  const systemPrompt = await formatContextPrompt(dept, ctx);

  const output =
    (await generateText({
      model: dept.model.worker,
      taskId: payload.taskId,
      channelId: payload.channelId,
      department: payload.department,
      prompt: `${systemPrompt}\n\n---\nSubtask: ${payload.subtaskTitle}\nInstructions: ${payload.subtaskPrompt}`,
    })) || "(no output)";
  await postThread(
    payload.channelId,
    payload.taskId,
    `:white_check_mark: Worker \`${payload.subtaskTitle}\` finished.`
  );
  return `### ${payload.subtaskTitle}\n${output}`;
}

async function handleSynthesizeTask(job: Job<SynthesizePayload>) {
  const payload = job.data;
  const dept = departments.get(payload.department);
  if (!dept) throw new Error(`Unknown department: ${payload.department}`);

  const childrenValues = await job.getChildrenValues<string>();
  const workerOutputs = Object.values(childrenValues).join("\n\n");

  const finalSummary =
    (await generateText({
      model: dept.model.lead,
      taskId: payload.taskId,
      channelId: payload.channelId,
      department: payload.department,
      prompt: `Original request:\n${payload.userText}\n\nWorker outputs:\n${workerOutputs}\n\nSynthesize a concise, actionable final deliverable for the Slack thread. IMPORTANT: Preserve any valid \`\`\`sandbox-exec\`\`\`, \`\`\`deploy-env\`\`\`, \`\`\`html\`\`\`, and \`\`\`handoffs\`\`\` fenced JSON/HTML blocks, and the full text of every requirement (REQ-*) and acceptance criterion, from the worker outputs (do not drop them or paste raw source code outside \`sandbox-exec.files\`).`,
    })) || workerOutputs;

  await finalizeTask({
    dept,
    taskId: payload.taskId,
    channelId: payload.channelId,
    userText: payload.userText,
    logDetails: `${workerOutputs}\n\n## Final Synthesis\n${finalSummary}`,
    finalSummary,
    releaseSourceTaskId: payload.releaseSourceTaskId,
  });
}

async function handleApprovedAction(payload: ApprovedActionPayload) {
  if (payload.actionCategory === "save_lesson") {
    await saveLesson({
      department: payload.department,
      slug: String(payload.payload.slug ?? `lesson-${Date.now()}`),
      title: String(payload.payload.title ?? "Lesson Learned"),
      body: String(payload.payload.body ?? ""),
    });
  }

  if (payload.actionCategory === "handoff") {
    const handoffs = (payload.payload.handoffs as HandoffItem[] | undefined) ?? [];
    const sourceTask = await getTask(payload.taskId);
    const rootTaskId = sourceTask?.root_task_id ?? payload.taskId;
    const rootChannelId = sourceTask?.root_channel_id ?? payload.channelId;

    const dispatched: string[] = [];
    for (let idx = 0; idx < handoffs.length; idx++) {
      const h = handoffs[idx];
      const targetDept = departments.get(h.department);
      if (!targetDept) continue;
      const targetChannelId = await resolveSlackChannelId(slack, targetDept.channel);
      if (!targetChannelId) continue;

      const base = h.changeOf ? currentRelease(await loadReleases(), h.changeOf) : undefined;
      if (base) assertUsableBase(base.sourceTaskId);

      // Dedupe before posting to Slack; release claim if dispatch fails so retries can recover
      const dedupeKey = `handoff-sent:${payload.gateId}:${idx}`;
      const claimed = await redisConnection.set(dedupeKey, "1", "EX", 86400, "NX");
      if (!claimed) continue;

      try {
        const safeSourceTaskId = payload.taskId.replace(/[^a-zA-Z0-9._-]/g, "_");
        const sourceWorkspaceHint =
          ENV.qaWorkflowMode === "pre_uat" &&
          payload.department === "development" &&
          h.department === "qa-testing"
            ? `\n\nSource Workspace (for \`sandbox-exec.sourceWorkspace\`): \`development/${safeSourceTaskId}\` (mounted at \`/workspace/app\`)`
            : "";

        const posted = await slack.chat.postMessage({
          channel: targetChannelId,
          text: `:incoming_envelope: *Handoff from ${payload.department}* (source \`task:${payload.taskId}\`)\n*${h.title}*${base ? `\n_Change to the deployed app \`${base.appName}\`, continuing from \`task:${base.sourceTaskId}\`_` : ""}\n\n${h.prompt}${sourceWorkspaceHint}`,
        });
        const newTaskId = posted.ts ?? `${Date.now()}`;
        if (h.department === "development") {
          // The ticket is only the PM's summary; Development and QA also need the text behind it.
          const spec = typeof payload.payload.spec === "string" ? payload.payload.spec : "";
          saveSpec(newTaskId, `## Development ticket: ${h.title}\n${h.prompt}\n\n## Product specification\n${spec || "(none)"}`);
          if (base) saveApp(newTaskId, { appName: base.appName, baseTaskId: base.sourceTaskId });
        }
        await upsertTask({
          taskId: newTaskId,
          department: h.department,
          channelId: targetChannelId,
          status: "queued",
          summary: h.title,
          parentTaskId: payload.taskId,
          rootTaskId,
          rootChannelId,
          sourceTaskId: payload.taskId,
        });
        if (h.department === "development") await recordDispatch(payload.gateId, newTaskId);
        await agentQueue.add(
          "lead-task",
          {
            kind: "lead-task",
            taskId: newTaskId,
            department: h.department,
            channelId: targetChannelId,
            userText: `${h.title}\n\n${h.prompt}${sourceWorkspaceHint}`,
            requestedBy: `handoff:${payload.department}`,
          },
          { jobId: `handoff-${payload.gateId}-${idx}` }
        );
        dispatched.push(`*${h.department}* (\`task:${newTaskId}\`)`);
      } catch (err) {
        await redisConnection.del(dedupeKey);
        throw err;
      }
    }
    if (payload.channelId && dispatched.length > 0) {
      await postThread(
        payload.channelId,
        payload.taskId,
        `:incoming_envelope: Dispatched handoffs to: ${dispatched.join(", ")}`
      );
    }
    return;
  }

  if (payload.actionCategory === "sandbox_exec") {
    const spec = payload.payload.spec as SandboxSpec | undefined;
    if (spec?.command) {
      // Cache sandbox result by taskId + gateId so BullMQ retries of post-sandbox steps don't re-run Docker
      const receiptKey = `sandbox-ran:${payload.taskId}:${payload.gateId}`;
      const cached = await redisConnection.get(receiptKey);
      const result = cached
        ? (JSON.parse(cached) as Awaited<ReturnType<typeof runInDockerSandbox>>)
        : await runInDockerSandbox({
            department: payload.department,
            taskId: payload.taskId,
            spec,
          });
      if (!cached) {
        await redisConnection.set(receiptKey, JSON.stringify(result), "EX", 3600);
        const output = [
          `:terminal: *Sandbox Result* (\`${result.image}\` · exit \`${result.exitCode}\`)`,
          result.stdout ? `*stdout*\n\`\`\`\n${result.stdout.slice(0, 2500)}\n\`\`\`` : "",
          result.stderr ? `*stderr*\n\`\`\`\n${result.stderr.slice(0, 1500)}\n\`\`\`` : "",
        ]
          .filter(Boolean)
          .join("\n\n");
        if (payload.channelId) {
          await postThread(payload.channelId, payload.taskId, output);
        }
      }

      const dept = departments.get(payload.department);
      if (result.exitCode !== 0) {
        const attempts = await incrementTaskAttempt(payload.taskId);
        const MAX_SANDBOX_ATTEMPTS = 3;

        await getTicketProvider(dept).updateStatus({
          department: payload.department,
          taskId: payload.taskId,
          status: "blocked",
        });

        if (attempts >= MAX_SANDBOX_ATTEMPTS) {
          await upsertTask({
            taskId: payload.taskId,
            department: payload.department,
            channelId: payload.channelId,
            status: "blocked",
          });
          if (payload.channelId) {
            await postThread(
              payload.channelId,
              payload.taskId,
              `:octagonal_sign: Max sandbox retry attempts (${attempts}/${MAX_SANDBOX_ATTEMPTS}) reached — task marked *blocked*. Human intervention required.`
            );
          }
          return;
        }

        await upsertTask({
          taskId: payload.taskId,
          department: payload.department,
          channelId: payload.channelId,
          status: "running",
        });
        await agentQueue.add(
          "lead-task",
          {
            kind: "lead-task",
            taskId: payload.taskId,
            department: payload.department,
            channelId: payload.channelId,
            userText: `Sandbox command failed (attempt ${attempts}/${MAX_SANDBOX_ATTEMPTS}, exit ${result.exitCode}): \`${spec.command}\`\n\nstdout:\n${result.stdout.slice(0, 1500)}\n\nstderr:\n${result.stderr.slice(0, 1500)}\n\nDiagnose this failure and either fix it via a new sandbox-exec or emit a handoffs ticket to the owning department.`,
            requestedBy: "system:sandbox-failure",
          },
          { jobId: `sandbox-retry-${payload.taskId}-${attempts}` }
        );
      } else {
        await resetTaskAttempt(payload.taskId);
        await getTicketProvider(dept).updateStatus({
          department: payload.department,
          taskId: payload.taskId,
          status: "done",
        });
        await upsertTask({
          taskId: payload.taskId,
          department: payload.department,
          channelId: payload.channelId,
          status: "done",
        });

        // Commit Dev's verified sandbox code to a feature branch & PR immediately
        if (payload.department === "development" && ENV.targetRepoUrl) {
          const devTask = await getTask(payload.taskId);
          const appName = (devTask?.summary ?? `app-${payload.taskId}`)
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, "")
            .slice(0, 40) || `app-${payload.taskId}`;
          const prRes = await commitDevSandboxToPr({
            appName,
            taskId: payload.taskId,
            commitMessage: `feat(${appName}): ${devTask?.summary ?? payload.taskId} [task:${payload.taskId}]`,
          }).catch((err) => {
            console.warn("Dev feature-branch PR failed:", err);
            return null;
          });
          if (prRes?.prUrl || prRes?.branch) {
            await postThread(
              payload.channelId,
              payload.taskId,
              `:git: Committed Dev code to branch \`${prRes.branch}\`${prRes.prUrl ? ` · PR: ${prRes.prUrl}` : ""}`
            );
          }
        }

        // Release Readiness Gate: notify originating PM thread when pre_uat QA passes
        if (payload.department === "qa-testing" && ENV.qaWorkflowMode === "pre_uat") {
          const qaTask = await getTask(payload.taskId);
          if (
            qaTask?.root_task_id &&
            qaTask?.root_channel_id &&
            qaTask.root_task_id !== payload.taskId
          ) {
            const devTaskId = qaTask.parent_task_id ?? qaTask.source_task_id ?? "";
            const devTask = devTaskId ? await getTask(devTaskId) : null;
            const dynamicAppName =
              (devTask?.summary ?? qaTask.summary ?? `app-${qaTask.root_task_id}`)
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, "-")
                .replace(/^-|-$/g, "")
                .slice(0, 32) || `app-${qaTask.root_task_id}`;

            await postThread(
              qaTask.root_channel_id,
              qaTask.root_task_id,
              `:checkered_flag: *QA Passed* (\`task:${payload.taskId}\` · exit \`0\`). Handing back to *product-management* for Release Readiness Gate...`
            );
            await agentQueue.add(
              "lead-task",
              {
                kind: "lead-task",
                taskId: qaTask.root_task_id,
                department: "product-management",
                channelId: qaTask.root_channel_id,
                userText: `Release Readiness Gate: QA verification passed (exit 0) for QA task ${payload.taskId} (Dev task: ${devTaskId}).\n\nQA stdout:\n${result.stdout.slice(0, 1500)}\n\nReview against your PRD acceptance criteria and Quality Level. If ready for UAT, summarize readiness and emit ONE fenced \`\`\`deploy-env\`\`\` JSON block:\n\`\`\`deploy-env\n{"appName":"${dynamicAppName}","env":"uat","port":4100,"sourceTaskId":"${devTaskId}"}\n\`\`\``,
                requestedBy: "system:qa-passed",
              },
              { jobId: `qa-passed-${payload.taskId}-${payload.gateId}` }
            );
          }
        }
      }
    }
    return;
  }

  if (payload.actionCategory === "deploy_uat" || payload.actionCategory === "promote_prod") {
    const spec = payload.payload.spec as DeploySpec | undefined;
    if (spec?.appName) {
      assertSameBuild(payload);
      const res = await oneAtATime(spec.appName, async () => {
        const conflict = deployConflict(spec, spec.sourceTaskId ?? payload.taskId, await loadReleases());
        if (conflict) throw new BuildIntegrityError(conflict);
        const deployed = await runDeploy({ taskId: payload.taskId, spec });
        await markGateDeployed(payload.gateId);
        return deployed;
      });
      if (payload.channelId) {
        await postThread(
          payload.channelId,
          payload.taskId,
          `:rocket: *${res.env.toUpperCase()} Deployment Ready* — ${res.details}`
        );
      }
    }
    const dept = departments.get(payload.department);
    await getTicketProvider(dept).updateStatus({
      department: payload.department,
      taskId: payload.taskId,
      status: "done",
    });
    await upsertTask({
      taskId: payload.taskId,
      department: payload.department,
      channelId: payload.channelId,
      status: "done",
    });
    return;
  }

  if (payload.actionCategory === "publish_external") {
    const dept = departments.get(payload.department);
    const wiki = getWikiProvider(dept);
    const res = await wiki.publishPage({
      department: payload.department,
      slug: String(payload.payload.slug ?? payload.taskId),
      title: String(payload.payload.title ?? `Task ${payload.taskId}`),
      markdown: String(payload.payload.summary ?? ""),
    });
    if (payload.channelId) {
      await postThread(
        payload.channelId,
        payload.taskId,
        `:books: Published to *${res.provider}*: ${res.location}`
      );
    }
  }

  const dept = departments.get(payload.department);
  await getTicketProvider(dept).updateStatus({
    department: payload.department,
    taskId: payload.taskId,
    status: "done",
  });
  await upsertTask({
    taskId: payload.taskId,
    department: payload.department,
    channelId: payload.channelId,
    status: "done",
  });

  if (payload.channelId) {
    await postThread(
      payload.channelId,
      payload.taskId,
      `:rocket: Executed approved action \`${payload.actionCategory}\` (gate #${payload.gateId}).`
    );
  }
}

/** Offer to repeat a failed deployment; returns false when the plain failure message should be posted. */
async function postRetryPrompt(job: ApprovedActionPayload, err: Error, text: string): Promise<boolean> {
  const gate = retryGateFor(job, err);
  if (!gate) return false;
  const gateId = await createApprovalGate({ taskId: job.taskId, ...gate });
  await slack.chat.postMessage({
    channel: job.channelId,
    thread_ts: job.taskId,
    text,
    blocks: retryBlocks(gateId, text),
  });
  return true;
}

async function handleDailyReport(payload: DailyReportPayload) {
  const report = await buildDailyReport(payload.department);
  const logPath = writeLogbookEntry({
    department: payload.department,
    taskId: `daily-report-${new Date().toISOString().slice(0, 10)}`,
    summary: `Daily progress report for ${payload.department}`,
    details: report,
  });

  if (ENV.slackBotToken) {
    const channelId = await resolveSlackChannelId(slack, payload.channelName);
    if (channelId) {
      await slack.chat.postMessage({ channel: channelId, text: report });
    }
  }
  console.log(`Generated daily report for ${payload.department}: ${logPath}`);
}

const worker = new Worker<AnyJobPayload>(
  AGENT_QUEUE_NAME,
  async (job) => {
    switch (job.data.kind) {
      case "lead-task":
        return handleLeadTask(job.data, job.id ?? `${job.timestamp}`);
      case "worker-subtask":
        return handleWorkerSubtask(job.data);
      case "synthesize-task":
        return handleSynthesizeTask(job as Job<SynthesizePayload>);
      case "execute-approved-action":
        return handleApprovedAction(job.data);
      case "daily-report":
        return handleDailyReport(job.data);
    }
  },
  {
    connection: redisConnection,
    concurrency: 5,
  }
);

worker.on("failed", async (job, err) => {
  console.error(`Job ${job?.id} (${job?.name}) failed:`, err);
  if (job?.data && "taskId" in job.data && "channelId" in job.data) {
    const maxAttempts = job.opts?.attempts ?? 1;
    const isFinal = err instanceof UnrecoverableError || job.attemptsMade >= maxAttempts;
    if (isFinal) {
      await upsertTask({
        taskId: job.data.taskId,
        department: job.data.department,
        channelId: job.data.channelId,
        status: "failed",
      }).catch(() => {});
      if (
        job.data.channelId &&
        (!(err instanceof UnrecoverableError) ||
          err instanceof WorkspaceNotFoundError ||
          err instanceof BuildIntegrityError)
      ) {
        const text = `:x: Task failed after ${job.attemptsMade} attempt(s): ${redactSecrets(err.message).slice(0, 2000)}`;
        const offered =
          job.data.kind === "execute-approved-action" &&
          (await postRetryPrompt(job.data, err, text).catch((e) => {
            console.error("Could not offer a deployment retry:", e);
            return false;
          }));
        if (!offered) await postThread(job.data.channelId, job.data.taskId, text).catch(() => {});
      }
    }
  }
});

console.log(
  `Worker box online (concurrency=5). Departments: ${[...departments.keys()].join(", ")}`
);

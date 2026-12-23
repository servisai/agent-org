import { syncBoardMarkdown } from "../board.js";
import { DepartmentConfig, ENV, TicketProviderName } from "../config.js";
import {
  BoardStatus,
  createBoardItem,
  updateBoardItemStatus,
} from "../db.js";

export interface TicketRef {
  provider: TicketProviderName;
  externalId?: string;
  url?: string;
}

export interface TicketProvider {
  name: TicketProviderName;
  createTicket(params: {
    department: string;
    taskId: string;
    title: string;
    description: string;
    priority?: "p0" | "p1" | "p2";
  }): Promise<TicketRef>;
  updateStatus(params: {
    department: string;
    taskId: string;
    status: BoardStatus;
    externalId?: string;
  }): Promise<void>;
}

function getTicketProviderName(dept?: DepartmentConfig): TicketProviderName {
  return dept?.integrations?.ticket_provider ?? ENV.ticketProvider;
}

async function createJiraTicket(params: {
  department: string;
  title: string;
  description: string;
}): Promise<TicketRef> {
  const base = process.env.JIRA_BASE_URL?.replace(/\/+$/, "");
  const email = process.env.JIRA_EMAIL;
  const token = process.env.JIRA_API_TOKEN;
  const projectKey = process.env.JIRA_PROJECT_KEY;
  if (!base || !email || !token || !projectKey) {
    console.warn("Jira credentials incomplete; falling back to local board only.");
    return { provider: "postgres" };
  }

  const auth = Buffer.from(`${email}:${token}`).toString("base64");
  const resp = await fetch(`${base}/rest/api/3/issue`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      fields: {
        project: { key: projectKey },
        summary: `[${params.department}] ${params.title}`,
        issuetype: { name: "Task" },
        description: {
          type: "doc",
          version: 1,
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: params.description.slice(0, 3000) }],
            },
          ],
        },
      },
    }),
  });
  if (!resp.ok) {
    console.warn(`Jira create failed (${resp.status}): ${await resp.text()}`);
    return { provider: "postgres" };
  }
  const data = (await resp.json()) as { key?: string };
  return {
    provider: "jira",
    externalId: data.key,
    url: data.key ? `${base}/browse/${data.key}` : undefined,
  };
}

async function createLinearTicket(params: {
  department: string;
  title: string;
  description: string;
}): Promise<TicketRef> {
  const apiKey = process.env.LINEAR_API_KEY;
  const teamId = process.env.LINEAR_TEAM_ID;
  if (!apiKey || !teamId) {
    console.warn("Linear credentials incomplete; falling back to local board only.");
    return { provider: "postgres" };
  }

  const resp = await fetch("https://api.linear.app/graphql", {
    method: "POST",
    headers: {
      Authorization: apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query: `mutation CreateIssue($input: IssueCreateInput!) {
        issueCreate(input: $input) { issue { id identifier url } }
      }`,
      variables: {
        input: {
          teamId,
          title: `[${params.department}] ${params.title}`,
          description: params.description.slice(0, 4000),
        },
      },
    }),
  });
  if (!resp.ok) {
    console.warn(`Linear create failed (${resp.status}): ${await resp.text()}`);
    return { provider: "postgres" };
  }
  const data = (await resp.json()) as {
    data?: { issueCreate?: { issue?: { identifier?: string; url?: string } } };
  };
  const issue = data.data?.issueCreate?.issue;
  return {
    provider: "linear",
    externalId: issue?.identifier,
    url: issue?.url,
  };
}

async function createGithubIssue(params: {
  department: string;
  title: string;
  description: string;
}): Promise<TicketRef> {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO; // owner/repo
  if (!token || !repo) {
    console.warn("GitHub credentials incomplete; falling back to local board only.");
    return { provider: "postgres" };
  }

  const resp = await fetch(`https://api.github.com/repos/${repo}/issues`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      title: `[${params.department}] ${params.title}`,
      body: params.description.slice(0, 4000),
      labels: [params.department],
    }),
  });
  if (!resp.ok) {
    console.warn(`GitHub issue create failed (${resp.status}): ${await resp.text()}`);
    return { provider: "postgres" };
  }
  const data = (await resp.json()) as { number?: number; html_url?: string };
  return {
    provider: "github",
    externalId: data.number ? `#${data.number}` : undefined,
    url: data.html_url,
  };
}

export function getTicketProvider(dept?: DepartmentConfig): TicketProvider {
  const providerName = getTicketProviderName(dept);

  return {
    name: providerName,
    async createTicket(params) {
      // Always record in local Postgres + board.md as local audit/cache
      await createBoardItem({
        department: params.department,
        taskId: params.taskId,
        title: params.title,
        description: params.description,
        status: "in_progress",
        priority: params.priority ?? "p1",
      });
      await syncBoardMarkdown(params.department);

      switch (providerName) {
        case "jira":
          return createJiraTicket(params);
        case "linear":
          return createLinearTicket(params);
        case "github":
          return createGithubIssue(params);
        default:
          return { provider: "postgres" };
      }
    },
    async updateStatus(params) {
      await updateBoardItemStatus({ taskId: params.taskId, status: params.status });
      await syncBoardMarkdown(params.department);
    },
  };
}

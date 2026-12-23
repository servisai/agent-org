import fs from "node:fs";
import path from "node:path";
import { DepartmentConfig, ENV, WikiProviderName } from "../config.js";

export interface WikiPublishResult {
  provider: WikiProviderName;
  location: string;
}

export interface WikiProvider {
  name: WikiProviderName;
  publishPage(params: {
    department: string;
    slug: string;
    title: string;
    markdown: string;
  }): Promise<WikiPublishResult>;
}

function getWikiProviderName(dept?: DepartmentConfig): WikiProviderName {
  return dept?.integrations?.wiki_provider ?? ENV.wikiProvider;
}

function publishToGBrain(params: {
  department: string;
  slug: string;
  title: string;
  markdown: string;
}): WikiPublishResult {
  const wikiDir = path.join(ENV.gBrainDir, "departments", params.department, "wiki");
  fs.mkdirSync(wikiDir, { recursive: true });
  const safeSlug = params.slug.replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase();
  const filePath = path.join(wikiDir, `${safeSlug}.md`);
  fs.writeFileSync(filePath, `# ${params.title}\n\n${params.markdown}\n`, "utf-8");
  return { provider: "gbrain", location: filePath };
}

async function publishToConfluence(params: {
  title: string;
  markdown: string;
}): Promise<WikiPublishResult | null> {
  const base = process.env.CONFLUENCE_BASE_URL?.replace(/\/+$/, "");
  const email = process.env.CONFLUENCE_EMAIL;
  const token = process.env.CONFLUENCE_API_TOKEN;
  const spaceId = process.env.CONFLUENCE_SPACE_ID;
  if (!base || !email || !token || !spaceId) return null;

  const auth = Buffer.from(`${email}:${token}`).toString("base64");
  const resp = await fetch(`${base}/wiki/api/v2/pages`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      spaceId,
      status: "current",
      title: params.title,
      body: {
        representation: "storage",
        value: `<pre>${params.markdown.replace(/</g, "&lt;")}</pre>`,
      },
    }),
  });
  if (!resp.ok) {
    console.warn(`Confluence publish failed (${resp.status}): ${await resp.text()}`);
    return null;
  }
  const data = (await resp.json()) as { _links?: { webui?: string } };
  return {
    provider: "confluence",
    location: data._links?.webui ? `${base}/wiki${data._links.webui}` : base,
  };
}

async function publishToNotion(params: {
  title: string;
  markdown: string;
}): Promise<WikiPublishResult | null> {
  const apiKey = process.env.NOTION_API_KEY;
  const parentId = process.env.NOTION_PARENT_PAGE_ID;
  if (!apiKey || !parentId) return null;

  const resp = await fetch("https://api.notion.com/v1/pages", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Notion-Version": "2022-06-28",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      parent: { page_id: parentId },
      properties: {
        title: { title: [{ text: { content: params.title } }] },
      },
      children: [
        {
          object: "block",
          type: "paragraph",
          paragraph: {
            rich_text: [{ type: "text", text: { content: params.markdown.slice(0, 1900) } }],
          },
        },
      ],
    }),
  });
  if (!resp.ok) {
    console.warn(`Notion publish failed (${resp.status}): ${await resp.text()}`);
    return null;
  }
  const data = (await resp.json()) as { url?: string };
  return { provider: "notion", location: data.url ?? "https://notion.so" };
}

async function publishToOutline(params: {
  title: string;
  markdown: string;
}): Promise<WikiPublishResult | null> {
  const base = process.env.OUTLINE_BASE_URL?.replace(/\/+$/, "");
  const apiKey = process.env.OUTLINE_API_KEY;
  const collectionId = process.env.OUTLINE_COLLECTION_ID;
  if (!base || !apiKey || !collectionId) return null;

  const resp = await fetch(`${base}/api/documents.create`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      title: params.title,
      text: params.markdown,
      collectionId,
      publish: true,
    }),
  });
  if (!resp.ok) {
    console.warn(`Outline publish failed (${resp.status}): ${await resp.text()}`);
    return null;
  }
  const data = (await resp.json()) as { data?: { url?: string } };
  return {
    provider: "outline",
    location: data.data?.url ? `${base}${data.data.url}` : base,
  };
}

export function getWikiProvider(dept?: DepartmentConfig): WikiProvider {
  const providerName = getWikiProviderName(dept);

  return {
    name: providerName,
    async publishPage(params) {
      // Always keep a local g-brain copy
      const local = publishToGBrain(params);

      let external: WikiPublishResult | null = null;
      if (providerName === "confluence") external = await publishToConfluence(params);
      else if (providerName === "notion") external = await publishToNotion(params);
      else if (providerName === "outline") external = await publishToOutline(params);

      return external ?? local;
    },
  };
}

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { syncBoardMarkdown } from "./board.js";
import { ENV, getArtifactsBaseUrl, getHostLanIp } from "./config.js";
import { BoardStatus, listBoardItems, updateBoardItemById } from "./db.js";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

const VALID_STATUSES = new Set<BoardStatus>([
  "backlog",
  "in_progress",
  "review",
  "done",
  "blocked",
]);

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf-8");
      if (raw.length > 64_000) reject(new Error("Body too large"));
    });
    req.on("end", () => {
      try {
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function renderKanbanHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Agent Org — Kanban Oversight</title>
  <style>
    :root { --bg: #0f172a; --card: #1e293b; --border: #334155; --text: #f8fafc; --muted: #94a3b8; --accent: #38bdf8; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); padding: 20px; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 18px; }
    h1 { margin: 0; font-size: 20px; }
    .meta { font-size: 12px; color: var(--muted); }
    .filters { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 18px; }
    .pill { background: var(--card); border: 1px solid var(--border); color: var(--text); padding: 6px 12px; border-radius: 999px; cursor: pointer; font-size: 13px; }
    .pill.active { background: var(--accent); color: #0f172a; border-color: var(--accent); font-weight: 600; }
    .board { display: grid; grid-template-columns: repeat(3, minmax(260px, 1fr)); gap: 16px; }
    @media (max-width: 820px) { .board { grid-template-columns: 1fr; } }
    .col { background: #111827; border: 1px solid var(--border); border-radius: 10px; padding: 12px; min-height: 300px; }
    .col h2 { margin: 0 0 12px; font-size: 14px; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); display: flex; justify-content: space-between; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; margin-bottom: 10px; }
    .card-top { display: flex; justify-content: space-between; gap: 8px; font-size: 11px; color: var(--muted); margin-bottom: 6px; }
    .badge { padding: 2px 6px; border-radius: 4px; background: #334155; color: #e2e8f0; font-weight: 600; }
    .badge.p0 { background: #7f1d1d; color: #fecaca; }
    .badge.review { background: #78350f; color: #fde68a; }
    .badge.blocked { background: #7f1d1d; color: #fecaca; }
    .title { font-size: 14px; font-weight: 500; margin-bottom: 8px; line-height: 1.35; }
    .actions { display: flex; gap: 6px; flex-wrap: wrap; }
    .btn { background: #0f172a; border: 1px solid var(--border); color: var(--text); padding: 4px 8px; border-radius: 5px; font-size: 12px; cursor: pointer; }
    .btn:hover { border-color: var(--accent); color: var(--accent); }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>Agent Org — Agile Oversight Board</h1>
      <div class="meta" id="status-line">Loading...</div>
    </div>
    <button class="pill" onclick="loadItems()">Refresh</button>
  </header>

  <div class="filters" id="filters"></div>
  <div class="board">
    <div class="col"><h2><span>To Do</span><span id="count-todo">0</span></h2><div id="col-todo"></div></div>
    <div class="col"><h2><span>In Progress</span><span id="count-in_progress">0</span></h2><div id="col-in_progress"></div></div>
    <div class="col"><h2><span>Done</span><span id="count-done">0</span></h2><div id="col-done"></div></div>
  </div>

  <script>
    const DEPTS = ["all", "product-management", "development", "qa-testing", "finance", "customer-service"];
    let selectedDept = "all";

    function renderFilters() {
      document.getElementById("filters").innerHTML = DEPTS.map(d =>
        '<button class="pill ' + (d === selectedDept ? 'active' : '') + '" onclick="setDept(\\'' + d + '\\')">' + (d === 'all' ? 'All Departments' : d) + '</button>'
      ).join("");
    }

    function setDept(d) { selectedDept = d; renderFilters(); loadItems(); }

    async function moveItem(id, status) {
      await fetch('/api/board-items/' + id, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status })
      });
      await loadItems();
    }

    function escapeHtml(s) {
      return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }

    async function loadItems() {
      try {
        const res = await fetch('/api/board-items?department=' + encodeURIComponent(selectedDept));
        const items = await res.json();
        const cols = { todo: [], in_progress: [], done: [] };
        for (const it of items) {
          if (it.status === 'backlog') cols.todo.push(it);
          else if (it.status === 'done') cols.done.push(it);
          else cols.in_progress.push(it);
        }
        for (const key of ['todo', 'in_progress', 'done']) {
          document.getElementById('count-' + key).textContent = cols[key].length;
          document.getElementById('col-' + key).innerHTML = cols[key].map(it => {
            const buttons = key === 'todo'
              ? '<button class="btn" onclick="moveItem(' + it.id + ',\\'in_progress\\')">Start</button><button class="btn" onclick="moveItem(' + it.id + ',\\'done\\')">Done</button>'
              : key === 'in_progress'
              ? '<button class="btn" onclick="moveItem(' + it.id + ',\\'backlog\\')">To Do</button><button class="btn" onclick="moveItem(' + it.id + ',\\'done\\')">Mark Done</button>'
              : '<button class="btn" onclick="moveItem(' + it.id + ',\\'in_progress\\')">Reopen</button>';
            const statusBadge = (it.status === 'review' || it.status === 'blocked')
              ? '<span class="badge ' + it.status + '">' + it.status + '</span>' : '';
            return '<div class="card">'
              + '<div class="card-top"><span>#' + it.id + ' · ' + escapeHtml(it.department) + '</span><span>' + statusBadge + ' <span class="badge ' + escapeHtml(it.priority) + '">' + escapeHtml(it.priority).toUpperCase() + '</span></span></div>'
              + '<div class="title">' + escapeHtml(it.title) + '</div>'
              + '<div class="actions">' + buttons + '</div>'
              + '</div>';
          }).join('') || '<div class="meta">Empty</div>';
        }
        document.getElementById('status-line').textContent = 'Synced ' + new Date().toLocaleTimeString() + ' · ' + items.length + ' item(s)';
      } catch (e) {
        document.getElementById('status-line').textContent = 'Connection error — retrying...';
      }
    }

    renderFilters();
    loadItems();
    setInterval(loadItems, 5000);
  </script>
</body>
</html>`;
}

export function startArtifactsServer(): http.Server {
  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://localhost");
    const urlPath = reqUrl.pathname;

    if (urlPath === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          hostIp: getHostLanIp(),
          baseUrl: getArtifactsBaseUrl(),
          kanbanUrl: `${getArtifactsBaseUrl()}/kanban`,
        })
      );
      return;
    }

    if (urlPath === "/kanban" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderKanbanHtml());
      return;
    }

    if (urlPath === "/api/board-items" && req.method === "GET") {
      const dept = reqUrl.searchParams.get("department") ?? "all";
      const items = await listBoardItems(dept);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(items));
      return;
    }

    const patchMatch = urlPath.match(/^\/api\/board-items\/(\d+)$/);
    if (patchMatch && req.method === "PATCH") {
      try {
        const id = Number(patchMatch[1]);
        const body = await readJsonBody(req);
        const status = String(body.status ?? "") as BoardStatus;
        if (!VALID_STATUSES.has(status)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid status" }));
          return;
        }
        const updated = await updateBoardItemById({ id, status });
        if (!updated) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Board item not found" }));
          return;
        }
        await syncBoardMarkdown(updated.department);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(updated));
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid JSON body" }));
      }
      return;
    }

    // Serve GET /artifacts/<department>/<filename>
    const match = urlPath.match(/^\/artifacts\/([a-z0-9-]+)\/([a-zA-Z0-9._-]+)$/);
    if (!match) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }

    const [, dept, filename] = match;
    const artifactsDir = path.resolve(ENV.gBrainDir, "departments", dept, "artifacts");
    const targetFile = path.resolve(artifactsDir, filename);

    if (!targetFile.startsWith(artifactsDir + path.sep) || !fs.existsSync(targetFile)) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Artifact not found");
      return;
    }

    const ext = path.extname(filename).toLowerCase();
    res.writeHead(200, {
      "Content-Type": CONTENT_TYPES[ext] ?? "application/octet-stream",
    });
    fs.createReadStream(targetFile).pipe(res);
  });

  server.listen(ENV.artifactsPort, "0.0.0.0", () => {
    console.log(
      `Artifacts & Kanban server listening on 0.0.0.0:${ENV.artifactsPort} (Kanban: ${getArtifactsBaseUrl()}/kanban)`
    );
  });

  return server;
}

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { ENV, getArtifactsBaseUrl, getHostLanIp } from "./config.js";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

export function startArtifactsServer(): http.Server {
  const server = http.createServer((req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];

    if (urlPath === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          hostIp: getHostLanIp(),
          baseUrl: getArtifactsBaseUrl(),
        })
      );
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

    // Prevent path traversal outside artifactsDir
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
      `Artifacts HTTP server listening on 0.0.0.0:${ENV.artifactsPort} (LAN/staging URL: ${getArtifactsBaseUrl()})`
    );
  });

  return server;
}

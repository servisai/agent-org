"use strict";
/**
 * Browser helper for QA acceptance tests. Runs inside the offline QA sandbox.
 *
 *   const { openApp } = require("qa-browser");
 *   test("AC-1 total updates while typing", async (t) => {
 *     const { page } = await openApp(t);
 *     await page.fill("#amount", "10");
 *     assert.equal(await page.textContent("#total"), "$10.00");
 *   });
 *
 * Every openApp() starts its own copy of the build with `npm start`, exactly as a deployment would,
 * and closes it when the test ends. Each opened page is logged for the runtime, which only accepts a
 * user-interface check as tested when a browser test for it was opened here.
 */
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const APP_DIR = "/workspace/app";
const EVIDENCE = "/workspace/.factory/browser.jsonl";
const START_TIMEOUT_MS = 20_000;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** Start a private, writable copy of the build. Resolves once it answers HTTP. */
async function startApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-"));
  fs.cpSync(APP_DIR, dir, {
    recursive: true,
    filter: (src) => path.relative(APP_DIR, src).split(path.sep)[0] !== "node_modules",
  });
  const deps = path.join(APP_DIR, "node_modules");
  if (fs.existsSync(deps)) fs.symlinkSync(deps, path.join(dir, "node_modules"));

  const port = await freePort();
  let log = "";
  let exited = null;
  const child = spawn("npm", ["start"], {
    cwd: dir,
    env: { ...process.env, PORT: String(port), NODE_TEST_CONTEXT: undefined },
    detached: true, // own process group, so npm and the server it starts stop together
    stdio: ["ignore", "pipe", "pipe"],
  });
  const collect = (chunk) => {
    log = (log + chunk).slice(-4000);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  child.on("error", (err) => {
    collect(err.message);
    exited = 1;
  });
  child.on("exit", (code) => {
    exited = code ?? 1;
  });

  const stop = () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // already gone
    }
    child.stdout.destroy();
    child.stderr.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  };

  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    if (exited !== null) {
      stop();
      throw new Error(`The app stopped while starting (\`npm start\`, exit ${exited}).\n${log}`);
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      return { url, stop, status: res.status, contentType: res.headers.get("content-type") ?? "", body: await res.text() };
    } catch {
      if (Date.now() > deadline) {
        stop();
        throw new Error(`The app did not answer on PORT=${port} within ${START_TIMEOUT_MS / 1000}s after \`npm start\`.\n${log}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

// One browser per test file; it closes shortly after the last page so the process can exit.
let browserPromise = null;
let openPages = 0;
let closeTimer = null;

function getBrowser() {
  clearTimeout(closeTimer);
  browserPromise ??= require("playwright-core").chromium.launch({
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  return browserPromise;
}

function releaseBrowser() {
  if (--openPages > 0) return;
  closeTimer = setTimeout(async () => {
    const closing = browserPromise;
    browserPromise = null;
    await (await closing)?.close();
  }, 300);
}

/**
 * @param t   the node:test context of the running test (its name must contain the check id)
 * @param options.viewport   e.g. { width: 390, height: 844 }
 * @returns { page, url, errors }  a Playwright page on the app's start page; `errors` collects
 *          uncaught exceptions in the page
 */
async function openApp(t, options = {}) {
  if (!t || typeof t.name !== "string" || typeof t.after !== "function") {
    throw new Error("Pass the test context: test('AC-1 ...', async (t) => { const { page } = await openApp(t); ... })");
  }
  const app = await startApp();
  openPages++;
  let context;
  t.after(async () => {
    await context?.close();
    app.stop();
    releaseBrowser();
  });
  const browser = await getBrowser();
  context = await browser.newContext({ viewport: options.viewport ?? { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  await page.goto(app.url, { waitUntil: "load" });
  fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
  fs.appendFileSync(EVIDENCE, `${JSON.stringify({ test: t.fullName ?? t.name })}\n`);
  return { page, url: app.url, errors };
}

module.exports = { openApp, startApp };

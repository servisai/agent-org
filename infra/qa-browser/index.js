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
 * and closes it when the test ends. When the sandbox has a database (DATABASE_URL), every copy also
 * gets its own empty one; with `upgradeFrom` the deployed version fills it first. Each opened page is logged for the runtime, which only accepts a
 * user-interface check as tested when a browser test for it was opened here.
 */
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const APP_DIR = "/workspace/app";
const BASE_DIR = "/workspace/base"; // the deployed version, when this build is a change to an app with a database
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

/** An empty database for one copy of the app, or null when the build does not use one. */
async function createDatabase() {
  if (!process.env.DATABASE_URL) return null;
  const { Client, Pool } = require("pg");
  const admin = async (sql) => {
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query(sql);
    } finally {
      await client.end();
    }
  };
  const name = `app_${randomBytes(8).toString("hex")}`;
  await admin(`CREATE DATABASE ${name}`);
  const url = new URL(process.env.DATABASE_URL);
  url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: url.href, max: 2, idleTimeoutMillis: 500 });
  pool.on("error", () => {}); // connections cut by DROP DATABASE
  return {
    url: url.href,
    db: { query: (sql, params) => pool.query(sql, params) },
    drop: async () => {
      await pool.end();
      await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    },
  };
}

/** A private, writable copy of a build. */
function copyBuild(from) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-"));
  fs.cpSync(from, dir, {
    recursive: true,
    filter: (src) => path.relative(from, src).split(path.sep)[0] !== "node_modules",
  });
  const deps = path.join(from, "node_modules");
  if (fs.existsSync(deps)) fs.symlinkSync(deps, path.join(dir, "node_modules"));
  return dir;
}

/** Start the deployed version on this database, let the test create data in it, and stop it. */
async function runPrevious(use, port, url, database) {
  if (!fs.existsSync(BASE_DIR)) throw new Error("upgradeFrom: this build is not a change to a deployed app with a database");
  const dir = copyBuild(BASE_DIR);
  const app = launch(dir, port, { DATABASE_URL: database.url });
  try {
    await app.ready(url);
    await use({ url, db: database.db });
  } finally {
    await app.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Start a private, writable copy of the build. Resolves once it answers HTTP.
 * @param options.upgradeFrom   async ({ url, db }) => {...}  runs against the deployed version first;
 *          the build then starts on the database this leaves behind, as it will when it is deployed
 * @returns { url, db, restart, stop }  `db.query(sql, params)` reads the app's own database (null
 *          without one); `restart()` stops the app and starts it again with the same data and address
 */
async function startApp(options = {}) {
  const dir = copyBuild(APP_DIR);
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const database = await createDatabase();
  let running = null;

  const stop = async () => {
    await running?.kill();
    await database?.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  const start = async () => {
    running = launch(dir, port, database ? { DATABASE_URL: database.url } : {});
    return running.ready(url);
  };
  const restart = async () => {
    await running.kill();
    await start();
  };

  try {
    if (options.upgradeFrom) await runPrevious(options.upgradeFrom, port, url, database);
    const first = await start();
    return { url, db: database?.db ?? null, restart, stop, ...first };
  } catch (err) {
    await stop();
    throw err;
  }
}

/** Run `npm start` in `dir`. */
function launch(dir, port, extraEnv) {
  let log = "";
  let exited = null;
  const child = spawn("npm", ["start"], {
    cwd: dir,
    env: { ...process.env, ...extraEnv, PORT: String(port), NODE_TEST_CONTEXT: undefined },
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

  /** Resolves when the port is free again, so the app can be started on it once more. */
  const kill = async () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // already gone
    }
    child.stdout.destroy();
    child.stderr.destroy();
    for (let i = 0; i < 50 && !(await canListen(port)); i++) await new Promise((r) => setTimeout(r, 50));
  };

  const ready = async (url) => {
    const deadline = Date.now() + START_TIMEOUT_MS;
    for (;;) {
      if (exited !== null) throw new Error(`The app stopped while starting (\`npm start\`, exit ${exited}).\n${log}`);
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
        return { status: res.status, contentType: res.headers.get("content-type") ?? "", body: await res.text() };
      } catch {
        if (Date.now() > deadline) {
          throw new Error(`The app did not answer on PORT=${port} within ${START_TIMEOUT_MS / 1000}s after \`npm start\`.\n${log}`);
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  };
  return { ready, kill };
}

function canListen(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, () => srv.close(() => resolve(true)));
  });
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
 * @param options.upgradeFrom   see startApp()
 * @returns { page, url, errors, db, restart }  a Playwright page on the app's start page; `errors`
 *          collects uncaught exceptions in the page; `db` and `restart` as in startApp()
 */
async function openApp(t, options = {}) {
  if (!t || typeof t.name !== "string" || typeof t.after !== "function") {
    throw new Error("Pass the test context: test('AC-1 ...', async (t) => { const { page } = await openApp(t); ... })");
  }
  const app = await startApp({ upgradeFrom: options.upgradeFrom });
  openPages++;
  let context;
  t.after(async () => {
    await context?.close();
    await app.stop();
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
  return { page, url: app.url, errors, db: app.db, restart: app.restart };
}

module.exports = { openApp, startApp };

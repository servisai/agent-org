import fs from "node:fs";
import path from "node:path";
import { describeSave, saveAppVersion } from "./appRepo.js";
import { ROOT_DIR } from "./config.js";

/**
 * npm run save-apps [app ...]: give apps that are already deployed their own repository, starting
 * with the deployed version. Without names it covers every deployed app; repositories that already
 * hold a version are left as they are.
 */
const deployments = path.join(ROOT_DIR, "deployments");
const names = process.argv.slice(2);
const deployed = fs.existsSync(deployments)
  ? fs.readdirSync(deployments, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  : [];
const unknown = names.filter((n) => !deployed.includes(n));
if (unknown.length || !deployed.length) {
  console.error(`${unknown.length ? `Not deployed: ${unknown.join(", ")}. ` : ""}Deployed apps: ${deployed.join(", ") || "none"}`);
  process.exit(1);
}
for (const appName of names.length ? names : deployed) {
  const result = await saveAppVersion({ appName });
  if (!result) {
    console.error("TARGET_REPO_URL is set, so all work goes to that repository and apps get none of their own.");
    process.exit(1);
  }
  if (result.status === "not_configured") {
    console.error(`Nothing was saved: ${result.note}.`);
    process.exit(1);
  }
  if (result.status === "failed") process.exitCode = 1;
  const text = result.status === "unchanged" ? `already has a repository: ${result.repoUrl}` : describeSave(result).replace(/^:\w+: /, "");
  console.log(`${appName}: ${text}`);
}

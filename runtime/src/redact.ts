import { ENV } from "./config.js";

/** Remove credentials from text that may reach Slack, logs or the queue's stored failure reason. */
export function redactSecrets(text: string, secrets: string[] = [ENV.gitToken]): string {
  let out = text;
  for (const s of secrets) if (s) out = out.split(s).join("[redacted]");
  return out
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=_.-]{8,}/gi, "$1 [redacted]")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^@/\s]+@/gi, "$1[redacted]@");
}

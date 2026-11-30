import { resolve } from "node:path";
import { config } from "dotenv";

// Optional pilot configuration, provisioned with owner-only permissions.
config({ path: resolve(__dirname, "../../.nunes-web-push.env") });

export function pushSenderSecret(instance: unknown): string | undefined {
  if (instance === "nunes" && process.env["NUNES_PUSH_NOTIFICATIONS_SECRET"]) {
    return process.env["NUNES_PUSH_NOTIFICATIONS_SECRET"];
  }
  return process.env["PUSH_NOTIFICATIONS_SECRET"];
}

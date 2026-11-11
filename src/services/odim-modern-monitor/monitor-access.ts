import type { SessionData } from "../../sdk-local";

/** The modern read contract is explicitly available only to these tenants. */
export function supportsModernMonitor(instance: string): boolean {
  return instance === "odim" || instance === "infotec";
}

export function hasModernMonitorScope(session: Pick<SessionData, "instance" | "role">): boolean {
  return supportsModernMonitor(session.instance) && session.role === "ADMIN";
}

/** Odim still requires its usable-copy gate; Infotec uses the central native tables. */
export function isModernMonitorEnabled(instance: string, flags: Record<string, string>): boolean {
  return supportsModernMonitor(instance) && flags["feature_new_frontend_enabled"] === "true" &&
    (instance === "infotec" || flags["feature_odim_usable_copy_enabled"] === "true");
}

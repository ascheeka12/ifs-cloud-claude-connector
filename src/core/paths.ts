import os from "node:os";
import path from "node:path";
import fs from "node:fs";

/** Product identity, used in messages, file names and IFS objects we create. */
export const PRODUCT = {
  id: "ifs-cloud-claude-connector",
  display: "IFS Cloud Claude Connector",
  /** Title of the per-user helper Quick Report that runs read-only SQL. */
  sqlHelperTitle: "Claude Connector SQL",
  /** Default IAM client id (IFS limits client ids to 20 characters). */
  clientId: "CLAUDE_CONNECTOR",
  /** Default loopback port for the sign-in redirect. */
  port: 47901,
  issues: "https://github.com/ascheeka12/ifs-cloud-claude-connector/issues",
} as const;

/** Folder for this user's settings, guides, audit log and remembered sign-ins. */
export function homeDir(): string {
  const override = process.env.IFS_CONNECTOR_HOME;
  return override && !isUnfilled(override) ? path.resolve(override) : path.join(os.homedir(), ".ifs-claude-connector");
}

export function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Claude Desktop passes "${user_config.x}" literally when an optional setting is left empty. */
export function isUnfilled(value: string | undefined | null): boolean {
  return value == null || value.trim() === "" || /^\$\{[^}]*\}$/.test(value.trim());
}

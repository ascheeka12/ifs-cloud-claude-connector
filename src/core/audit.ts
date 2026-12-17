/**
 * Audit trail of every write actually sent to IFS (never of dry runs):
 * one JSON line per call in ~/.ifs-claude-connector/audit.log. Bodies are
 * kept short and never contain tokens.
 */
import fs from "node:fs";
import path from "node:path";
import { ensureDir, homeDir } from "./paths.js";

export interface AuditEntry {
  at: string;
  env: string;
  host: string;
  user: string | null;
  tool: string;
  step: string;
  method: string;
  path: string;
  status: number;
  ok: boolean;
  body?: string;
}

export function auditFile(): string {
  return path.join(homeDir(), "audit.log");
}

export function writeAudit(entry: Omit<AuditEntry, "at">): void {
  if (/^(0|false|no|off)$/i.test(process.env.IFS_CONNECTOR_AUDIT || "")) return;
  try {
    ensureDir(homeDir());
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry, body: entry.body?.slice(0, 2000) });
    fs.appendFileSync(auditFile(), line + "\n", { mode: 0o600 });
  } catch {
    /* auditing must never break the call itself */
  }
}

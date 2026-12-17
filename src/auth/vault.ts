/**
 * Remembering a sign-in between sessions (of any AI app that runs the connector).
 *
 * Only the refresh token is kept, encrypted with Windows DPAPI for the current
 * Windows user (it cannot be read by another account or on another PC). On
 * other systems nothing is written and each new session signs in again, which
 * is quick while the browser still has an IFS/Microsoft session.
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { ensureDir, homeDir } from "../core/paths.js";

export interface Remembered {
  host: string;
  clientId: string;
  refreshToken: string;
  user: string;
  savedAt: number;
}

export interface Vault {
  load(envName: string): Promise<Remembered | null>;
  save(envName: string, data: Remembered): Promise<void>;
  forget(envName: string): Promise<void>;
  readonly persistent: boolean;
}

const PROTECT =
  "Add-Type -AssemblyName System.Security;" +
  "$t=[Console]::In.ReadToEnd();" +
  "$b=[Text.Encoding]::UTF8.GetBytes($t);" +
  "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser'))";
const UNPROTECT =
  "Add-Type -AssemblyName System.Security;" +
  "$t=[Console]::In.ReadToEnd().Trim();" +
  "$b=[Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($t),$null,'CurrentUser');" +
  "[Text.Encoding]::UTF8.GetString($b)";

function powershell(script: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err.trim() || `powershell exited ${code}`))));
    child.stdin.end(input);
  });
}

const safeName = (n: string) => n.replace(/[^A-Za-z0-9_-]/g, "_");

class DpapiVault implements Vault {
  readonly persistent = true;
  private file(envName: string) {
    return path.join(ensureDir(path.join(homeDir(), "signins")), safeName(envName) + ".dpapi");
  }
  async load(envName: string): Promise<Remembered | null> {
    const f = this.file(envName);
    if (!fs.existsSync(f)) return null;
    try {
      const json = await powershell(UNPROTECT, fs.readFileSync(f, "utf8"));
      const data = JSON.parse(json) as Remembered;
      return data && typeof data.refreshToken === "string" ? data : null;
    } catch {
      return null;
    }
  }
  async save(envName: string, data: Remembered): Promise<void> {
    try {
      const sealed = await powershell(PROTECT, JSON.stringify(data));
      fs.writeFileSync(this.file(envName), sealed, { mode: 0o600 });
    } catch {
      /* remembering is a convenience; the session still works */
    }
  }
  async forget(envName: string): Promise<void> {
    try {
      fs.rmSync(this.file(envName), { force: true });
    } catch {
      /* already gone */
    }
  }
}

class MemoryVault implements Vault {
  readonly persistent = false;
  private data = new Map<string, Remembered>();
  async load(envName: string) {
    return this.data.get(envName) ?? null;
  }
  async save(envName: string, data: Remembered) {
    this.data.set(envName, data);
  }
  async forget(envName: string) {
    this.data.delete(envName);
  }
}

export function defaultVault(): Vault {
  const off = /^(0|false|no|off)$/i.test(process.env.IFS_CONNECTOR_REMEMBER_SIGNIN || "");
  return process.platform === "win32" && !off ? new DpapiVault() : new MemoryVault();
}

export { MemoryVault };

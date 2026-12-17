// Reinstalls the Codex plugin from this folder (marketplace "ifs-tools").
// Codex locks its copy of the plugin while it runs, so this checks first and
// stops with a message instead of leaving a half-removed copy behind.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(fs.readFileSync(path.join(root, ".codex-plugin", "plugin.json"), "utf8"));
const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const cached = path.join(codexHome, "plugins", "cache", "ifs-tools", "ifs-cloud", version);

if (fs.existsSync(cached)) {
  const probe = cached + ".lock-probe";
  try {
    fs.renameSync(cached, probe);
    fs.renameSync(probe, cached);
  } catch {
    console.error("Codex is using the plugin right now. Quit Codex completely (also from the system tray), then run npm run codex again.");
    process.exit(1);
  }
}
// A fixed command line (no user input), run through the shell so codex.cmd is found on Windows.
const r = spawnSync("codex plugin add ifs-cloud@ifs-tools", { stdio: "inherit", shell: true });
if (r.status !== 0) {
  console.error("codex plugin add failed. If the ifs-tools marketplace is missing, run: codex plugin marketplace add \"" + root + "\"");
  process.exit(r.status ?? 1);
}
console.log("Codex now has this folder's version " + version + ". Start a new Codex conversation to use it.");

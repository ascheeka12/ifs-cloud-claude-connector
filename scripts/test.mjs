// Compile the tests (and the code they import) with esbuild, then run them
// with Node's built-in test runner. No network: IFS is simulated.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, ".test-build");
fs.rmSync(out, { recursive: true, force: true });
const tests = fs.readdirSync(path.join(root, "test")).filter((f) => f.endsWith(".test.ts"));
await build({
  entryPoints: tests.map((f) => path.join(root, "test", f)),
  outdir: out,
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  packages: "external",
  outExtension: { ".js": ".mjs" },
  logLevel: "warning",
});
const r = spawnSync(process.execPath, ["--test", "--test-timeout=30000", ...tests.map((f) => path.join(out, f.replace(/\.ts$/, ".mjs")))], { stdio: "inherit", cwd: root });
process.exit(r.status ?? 1);

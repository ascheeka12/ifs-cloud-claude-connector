// Sets the version everywhere it is written, in one step:
//   npm run set-version -- 0.3.0
// package.json, package-lock.json, manifest.json (Claude Desktop),
// .claude-plugin/plugin.json, .codex-plugin/plugin.json and src/server.ts.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const VERSIONED = ["package.json", "manifest.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json"];

export function versions() {
  const found = Object.fromEntries(VERSIONED.map((f) => [f, JSON.parse(fs.readFileSync(path.join(root, f), "utf8")).version]));
  found["src/server.ts"] = fs.readFileSync(path.join(root, "src", "server.ts"), "utf8").match(/export const VERSION = "([^"]+)"/)?.[1];
  return found;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const next = process.argv[2];
  if (!/^\d+\.\d+\.\d+$/.test(next || "")) {
    console.error("Usage: npm run set-version -- <major.minor.patch>");
    process.exit(1);
  }
  const edit = (file, from, to) => {
    const p = path.join(root, file);
    const text = fs.readFileSync(p, "utf8");
    if (!from.test(text)) throw new Error(`No version found in ${file}.`);
    fs.writeFileSync(p, text.replace(from, to));
  };
  for (const f of VERSIONED) edit(f, /"version": "[^"]+"/, `"version": "${next}"`);
  // package-lock.json: the project's own two entries only (first two occurrences).
  const lockPath = path.join(root, "package-lock.json");
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  lock.version = next;
  if (lock.packages?.[""]) lock.packages[""].version = next;
  fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + "\n");
  edit("src/server.ts", /export const VERSION = "[^"]+";/, `export const VERSION = "${next}";`);
  console.log(`Version ${next} set in ${[...VERSIONED, "package-lock.json", "src/server.ts"].join(", ")}. Add a CHANGELOG entry, then npm run package.`);
}

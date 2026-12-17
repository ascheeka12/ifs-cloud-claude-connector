// Bundle the server into one file (dist/server.js) so it runs with plain
// `node` and no npm install, and copy the bundled guides next to it.
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
fs.rmSync(dist, { recursive: true, force: true });

await build({
  entryPoints: [path.join(root, "src", "index.ts")],
  outfile: path.join(dist, "server.js"),
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  legalComments: "eof",
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
  },
  logLevel: "warning",
});

fs.mkdirSync(path.join(dist, "guides"), { recursive: true });
for (const f of fs.readdirSync(path.join(root, "guides")).filter((n) => n.endsWith(".md"))) {
  fs.copyFileSync(path.join(root, "guides", f), path.join(dist, "guides", f));
}
const size = (fs.statSync(path.join(dist, "server.js")).size / 1024).toFixed(0);
console.log(`dist/server.js (${size} KB) and ${fs.readdirSync(path.join(dist, "guides")).length} guides`);

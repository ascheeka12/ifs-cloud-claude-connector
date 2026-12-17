// Builds the Claude plugin upload from this folder, so Claude and Codex always
// get the same files: release/ifs-cloud-connector-claude-<version>.zip
// (.claude-plugin, .mcp.json, dist, README, LICENSE). Run after `npm run build`.
// No dependencies: a small zip writer using Node's zlib.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { versions } from "./set-version.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const mismatched = Object.entries(versions()).filter(([, v]) => v !== version);
if (mismatched.length) throw new Error(`Version mismatch with package.json (${version}): ${mismatched.map(([f, v]) => f + "=" + v).join(", ")}. Run npm run set-version -- ${version}.`);
if (!fs.existsSync(path.join(root, "dist", "server.js"))) throw new Error("dist/server.js is missing: run npm run build first.");

const files = [".claude-plugin/plugin.json", ".mcp.json", "README.md", "LICENSE"];
(function walk(dir) {
  for (const name of fs.readdirSync(path.join(root, dir)).sort()) {
    const rel = dir + "/" + name;
    fs.statSync(path.join(root, rel)).isDirectory() ? walk(rel) : files.push(rel);
  }
})("dist");

const table = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

const now = new Date();
const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
const locals = [], centrals = [];
let offset = 0;
for (const rel of files) {
  const data = fs.readFileSync(path.join(root, rel));
  const packed = zlib.deflateRawSync(data, { level: 9 });
  const name = Buffer.from(rel, "utf8");
  const crc = crc32(data);
  const head = Buffer.alloc(30);
  head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0800, 6); head.writeUInt16LE(8, 8);
  head.writeUInt16LE(dosTime, 10); head.writeUInt16LE(dosDate, 12); head.writeUInt32LE(crc, 14);
  head.writeUInt32LE(packed.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(8, 10); central.writeUInt16LE(dosTime, 12); central.writeUInt16LE(dosDate, 14); central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(offset, 42);
  locals.push(head, name, packed);
  centrals.push(central, name);
  offset += head.length + name.length + packed.length;
}
const centralSize = centrals.reduce((n, b) => n + b.length, 0);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16);

const outDir = path.join(root, "release");
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, `ifs-cloud-connector-claude-${version}.zip`);
fs.writeFileSync(out, Buffer.concat([...locals, ...centrals, end]));
console.log(`${path.relative(root, out)} (${files.length} files, ${(fs.statSync(out).size / 1024).toFixed(0)} KB): upload this to Claude.`);

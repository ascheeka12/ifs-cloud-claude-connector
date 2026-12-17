/**
 * Guides: markdown files that teach Claude how to work with one IFS area
 * (which projection, entity sets, filters and fields to use). Bundled guides
 * ship in dist/guides; your own live in ~/.ifs-claude-connector/guides (or
 * IFS_CONNECTOR_GUIDES) and win over a bundled guide with the same file name.
 * Files are read fresh on every call, so a saved guide is usable at once.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { tool, LOCAL } from "./common.js";
import { ensureDir, homeDir, isUnfilled } from "../core/paths.js";

export interface Guide {
  slug: string;
  title: string;
  summary: string;
  file: string;
  own: boolean;
}

export function userGuideDir(): string {
  const d = process.env.IFS_CONNECTOR_GUIDES;
  return d && !isUnfilled(d) ? path.resolve(d) : path.join(homeDir(), "guides");
}

export function bundledGuideDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const c of [path.join(here, "guides"), path.join(here, "..", "guides"), path.join(here, "..", "..", "guides")]) {
    if (fs.existsSync(c)) return c;
  }
  return path.join(here, "guides");
}

function readGuide(file: string, own: boolean): Guide {
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/);
  const title = lines.find((l) => /^#\s+/.test(l))?.replace(/^#\s+/, "").trim() || path.basename(file, ".md");
  const summary = lines.find((l) => l.trim() && !l.startsWith("#"))?.trim() || "";
  return { slug: path.basename(file, ".md"), title, summary, file, own };
}

export function listGuides(): Guide[] {
  const out = new Map<string, Guide>();
  for (const [dir, own] of [[userGuideDir(), true], [bundledGuideDir(), false]] as const) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".md")).sort()) {
      const slug = f.slice(0, -3);
      if (!out.has(slug)) {
        try {
          out.set(slug, readGuide(path.join(dir, f), own));
        } catch {
          /* unreadable file: skip */
        }
      }
    }
  }
  return [...out.values()];
}

const IGNORE = new Set(["ifs", "the", "and", "for", "with", "from", "how", "what", "guide", "use", "into", "this", "that"]);
const words = (t: string) => t.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !IGNORE.has(w));

export function rankGuides(guides: Guide[], query: string): { guide: Guide; score: number }[] {
  const q = query.trim().toLowerCase();
  return guides
    .map((guide) => {
      if (q === guide.slug || q === guide.title.toLowerCase()) return { guide, score: 1000 };
      const head = (guide.slug + " " + guide.title).toLowerCase();
      const body = guide.summary.toLowerCase();
      let score = head.includes(q) ? 10 : 0;
      for (const w of words(q)) score += (head.includes(w) ? 3 : 0) + (body.includes(w) ? 1 : 0);
      return { guide, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
}

const NOTHING_FOUND = [
  "No guide covers this yet. Do not guess projection or field names. Instead:",
  "1. Find the screen the user works in with ifs_find_screen (use the user's own words). If several screens match, show them and ask which one is meant.",
  "2. Summarise its projection with ifs_projection_spec, and read a few records with ifs_read to confirm the fields.",
  "3. Answer the user's question. Then offer to save what you learned as a guide with ifs_guide_save (see the 'writing-guides' guide for the format) so next time it is direct.",
].join("\n");

export const guide = tool({
  name: "ifs_guide",
  title: "Find a guide for an IFS task",
  description:
    "Look up the guide for an IFS task before reading or writing data: it names the projection, entity sets, filters and fields to use. " +
    "Give keywords (e.g. 'customer orders', 'purchase', 'inventory') or an exact guide name; leave empty to list all guides. When nothing matches, the answer explains how to find the right projection.",
  input: { topic: z.string().optional().describe("Keywords or a guide name") },
  annotations: LOCAL,
  async run(_ctx, a) {
    const all = listGuides();
    if (!a.topic) {
      if (!all.length) return "No guides yet.\n" + NOTHING_FOUND;
      return ["Available guides (ask for one by name):", ...all.map((g) => `  ${g.slug}${g.own ? " (yours)" : ""} - ${g.title}: ${g.summary}`)].join("\n");
    }
    const ranked = rankGuides(all, a.topic);
    if (!ranked.length) return `Nothing matches "${a.topic}".\n${NOTHING_FOUND}`;
    const best = ranked[0].guide;
    const others = ranked.slice(1, 4).map((r) => r.guide.slug);
    return [
      `Guide: ${best.slug}${best.own ? " (yours)" : ""}${others.length ? `   (also close: ${others.join(", ")})` : ""}`,
      "",
      fs.readFileSync(best.file, "utf8"),
    ].join("\n");
  },
});

export const guideSave = tool({
  name: "ifs_guide_save",
  title: "Save a guide",
  description:
    "Save (or update) one of your own guides as markdown in your guides folder, for a business process you worked out (projection, entity sets, filters, fields, examples). " +
    "Start it with '# Title' and a one-line summary that says when to use it. Updating shows which lines changed. Bundled guides are never overwritten; a guide of yours with the same name takes precedence.",
  input: {
    name: z.string().regex(/^[a-z0-9][a-z0-9-]{1,60}$/).describe("File name without .md, lowercase with dashes, e.g. sales-customer-orders"),
    content: z.string().min(20).describe("The whole guide in markdown"),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(_ctx, a) {
    if (!/^#\s+\S/.test(a.content.trimStart())) return "Start the guide with a '# Title' line, then a one-line summary.";
    const dir = ensureDir(userGuideDir());
    const file = path.join(dir, a.name + ".md");
    const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    fs.writeFileSync(file, a.content.endsWith("\n") ? a.content : a.content + "\n", "utf8");
    if (before == null) return `Saved new guide ${a.name} to ${file}. ifs_guide finds it from now on.`;
    const oldSet = new Set(before.split(/\r?\n/));
    const newSet = new Set(a.content.split(/\r?\n/));
    const added = [...newSet].filter((l) => !oldSet.has(l)).length;
    const removed = [...oldSet].filter((l) => !newSet.has(l)).length;
    return `Updated guide ${a.name} (${file}): ${added} line(s) added, ${removed} removed.`;
  },
});

export const guideTools = [guide, guideSave];

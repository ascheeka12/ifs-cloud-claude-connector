import { z } from "zod";
import { tool, envArg, READS, where, DB_NAME } from "./common.js";
import { SQL_REQUIREMENTS } from "./data.js";
import { call, explain, filterParam, getOk, lit, rows } from "../ifs/client.js";
import { runQuery, bareColumn } from "../ifs/sql.js";
import { capText, table } from "../core/format.js";
import type { IfsSession } from "../auth/session.js";

// ---------------------------------------------------------------- ifs_describe
// Never filter dictionary_sys_lu_active on base_view/base_table: both are
// computed per row and such a WHERE takes minutes. Use lu_name,
// direct_base_table, or go through dictionary_sys_view.

async function dict(s: IfsSession, sql: string, maxRows: number) {
  const r = await runQuery(s, sql, { maxRows });
  return r.data.map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => !k.includes("@")).map(([k, v]) => [bareColumn(k).toUpperCase(), v])));
}

const toSnake = (n: string) => (/[a-z]/.test(n) && !n.includes("_") ? n.replace(/([a-z0-9])([A-Z])/g, "$1_$2") : n).toUpperCase();
const flag = (v: unknown, letter: string) => {
  const s = String(v ?? "");
  return s && !/^(-|N|FALSE)$/i.test(s) ? (s.length === 1 ? s : letter) : "-";
};

export const describe = tool({
  name: "ifs_describe",
  title: "Look up IFS's data dictionary",
  description:
    "IFS's own data dictionary. With name - an LU (CustomerOrder), view (CUSTOMER_ORDER) or table (CUSTOMER_ORDER_TAB) - shows the LU's module, base view, table and package, its other views, and every column with prompt, flags (K key, P parent key, A attribute; M mandatory, I insertable, U updatable, L list of values), table column, reference and enumeration. " +
    "With search, finds LUs whose name or prompt contains the text. Use it before writing SQL, an event or a Quick Report.",
  input: {
    env: envArg,
    name: z.string().optional().describe("LU, view or table name"),
    search: z.string().optional().describe("Part of an LU name or prompt, e.g. supplier invoice"),
    filter: z.string().optional().describe("Only columns whose name or prompt contains this"),
  },
  annotations: READS,
  requires: [
    ...SQL_REQUIREMENTS,
    { kind: "view", view: "dictionary_sys_lu_active", columns: ["lu_name", "module", "lu_prompt", "direct_base_table", "base_view", "base_table", "base_package"] },
    { kind: "view", view: "dictionary_sys_view", columns: ["lu_name", "view_name", "view_prompt", "view_index"] },
    {
      kind: "view",
      view: "dictionary_sys_view_column",
      columns: ["view_name", "column_name", "column_datatype", "column_prompt", "type_flag", "required_flag", "insert_flag", "update_flag", "lov_flag", "table_column_name", "column_reference", "enumeration", "column_index"],
    },
    { kind: "view", view: "dictionary_sys_tab_columns", columns: ["table_name", "column_name", "data_type", "data_length", "data_precision", "data_scale", "nullable", "column_id"] },
  ],
  async run({ conns }, a) {
    const s = conns.session(a.env);
    if (a.search) {
      const t = a.search.trim();
      if (!/^[A-Za-z0-9 _-]{2,60}$/.test(t)) return "search is 2-60 letters, digits, spaces, _ or -.";
      const up = t.toUpperCase();
      const found = await dict(
        s,
        `SELECT lu_name, module, base_view, base_table, lu_prompt FROM dictionary_sys_lu_active WHERE UPPER(lu_name) LIKE ${lit("%" + up.replace(/[\s_-]+/g, "") + "%")} OR UPPER(lu_prompt) LIKE ${lit("%" + up + "%")} ORDER BY lu_name`,
        80,
      );
      if (!found.length) return `${where(s)} No LU name or prompt contains "${t}".`;
      return capText([`${where(s)} ${found.length} LUs match "${t}"${found.length >= 80 ? " (first 80)" : ""}; pass one as name for its columns:`, ...table(found, ["LU_NAME", "MODULE", "BASE_VIEW", "BASE_TABLE", "LU_PROMPT"])].join("\n"));
    }
    const name = (a.name || "").trim();
    if (!DB_NAME.test(name)) return "Give name (an LU, view or table) or search.";
    const up = name.toUpperCase();
    const candidates = [...new Set([up, toSnake(name)])].map(lit).join(", ");
    const hits = await dict(
      s,
      `SELECT 'LU' AS kind, lu_name, module, base_view AS view_name, base_table AS table_name, base_package AS package_name, lu_prompt AS prompt FROM dictionary_sys_lu_active ` +
        `WHERE UPPER(lu_name) = ${lit(up.replace(/_/g, ""))} OR direct_base_table IN (${candidates}) OR lu_name IN (SELECT lu_name FROM dictionary_sys_view WHERE view_name IN (${candidates})) ` +
        `UNION ALL SELECT 'VIEW', lu_name, NULL, view_name, NULL, NULL, view_prompt FROM dictionary_sys_view WHERE view_name IN (${candidates})`,
      20,
    );
    const out: string[] = [];
    const lu = hits.find((h) => h.KIND === "LU" && (String(h.LU_NAME).toUpperCase() === up.replace(/_/g, "") || h.VIEW_NAME === up || h.TABLE_NAME === up));
    const view = hits.find((h) => h.KIND === "VIEW" && h.VIEW_NAME === up);
    let viewName: string | null = null;
    if (lu) {
      viewName = view ? String(view.VIEW_NAME) : String(lu.VIEW_NAME || "");
      out.push(`${where(s)} LU ${lu.LU_NAME}${lu.MODULE ? " (" + lu.MODULE + ")" : ""}${lu.PROMPT ? ` "${lu.PROMPT}"` : ""}: base view ${lu.VIEW_NAME || "-"}, table ${lu.TABLE_NAME || "-"}, package ${lu.PACKAGE_NAME || "-"}`);
      if (lu.TABLE_NAME === up) out.push(`  ${up} is its table: events fire on this table and their NEW/OLD parameters use the table columns below.`);
      const views = await dict(s, `SELECT view_name FROM dictionary_sys_view WHERE lu_name = ${lit(lu.LU_NAME)} ORDER BY view_index`, 60);
      const others = views.map((v) => String(v.VIEW_NAME)).filter((v) => v !== viewName);
      if (others.length) out.push(`  Other views: ${others.join(", ")}`);
    } else if (view) {
      viewName = String(view.VIEW_NAME);
      out.push(`${where(s)} View ${viewName}${view.PROMPT ? ` "${view.PROMPT}"` : ""}${view.LU_NAME ? " of LU " + view.LU_NAME : ""}`);
    }
    const f = (a.filter || "").toLowerCase();
    const keep = (...vals: unknown[]) => !f || vals.some((v) => String(v ?? "").toLowerCase().includes(f));
    if (viewName) {
      const cols = await dict(
        s,
        `SELECT column_name, column_datatype, column_prompt, type_flag, required_flag, insert_flag, update_flag, lov_flag, table_column_name, column_reference, enumeration FROM dictionary_sys_view_column WHERE view_name = ${lit(viewName)} ORDER BY column_index`,
        1000,
      );
      if (cols.length) {
        const shown = cols
          .filter((c) => keep(c.COLUMN_NAME, c.COLUMN_PROMPT, c.TABLE_COLUMN_NAME))
          .map((c) => ({
            COLUMN: c.COLUMN_NAME,
            TYPE: c.COLUMN_DATATYPE,
            PROMPT: c.COLUMN_PROMPT,
            FLAGS: flag(c.TYPE_FLAG, "A") + flag(c.REQUIRED_FLAG, "M") + flag(c.INSERT_FLAG, "I") + flag(c.UPDATE_FLAG, "U") + flag(c.LOV_FLAG, "L"),
            "TABLE COLUMN": c.TABLE_COLUMN_NAME === c.COLUMN_NAME ? "=" : c.TABLE_COLUMN_NAME,
            "REFERENCE / ENUM": [c.COLUMN_REFERENCE, c.ENUMERATION ? "enum " + c.ENUMERATION : ""].filter(Boolean).join(" "),
          }));
        out.push(`Columns of ${viewName} (${f ? `${shown.length} of ${cols.length}` : cols.length}; "=" means the table column has the same name):`, ...table(shown, ["COLUMN", "TYPE", "PROMPT", "FLAGS", "TABLE COLUMN", "REFERENCE / ENUM"]));
        return capText(out.join("\n"));
      }
    }
    // A table no LU owns, such as a custom-field _CFT table.
    if (!lu || lu.TABLE_NAME !== up) {
      const cols = await dict(s, `SELECT column_name, data_type, data_length, data_precision, data_scale, nullable FROM dictionary_sys_tab_columns WHERE table_name = ${lit(up)} ORDER BY column_id`, 1000);
      if (cols.length) {
        if (!out.length) out.push(`${where(s)} Table ${up} (no LU owns it):`);
        out.push(
          ...table(
            cols.filter((c) => keep(c.COLUMN_NAME)).map((c) => ({
              COLUMN: c.COLUMN_NAME,
              TYPE: String(c.DATA_TYPE) + (/CHAR/.test(String(c.DATA_TYPE)) ? `(${c.DATA_LENGTH})` : c.DATA_PRECISION ? `(${c.DATA_PRECISION}${c.DATA_SCALE ? "," + c.DATA_SCALE : ""})` : ""),
              NULLABLE: c.NULLABLE === "N" ? "not null" : "",
            })),
            ["COLUMN", "TYPE", "NULLABLE"],
          ),
        );
        return capText(out.join("\n"));
      }
    }
    return out.length ? capText(out.join("\n")) : `${where(s)} No LU, view or table called ${name} in IFS's dictionary. Try search.`;
  },
});

// ---------------------------------------------------------------- ifs_find_screen
const NAV = "ClientNavigator.svc/NavigatorEntries";
const ROUTE: Record<string, string> = { "/Page": "page", "/Tree": "tree", "/Assistant": "assistant", "/Lobby": "lobby", "/Internal": "page" };

export const findScreen = tool({
  name: "ifs_find_screen",
  title: "Find an IFS screen",
  description:
    "Find a screen in the IFS navigator by (part of) its menu label: full menu path, page type, the projection behind it, whether you are granted it, and a link that opens it. " +
    "Use for 'where do I find X in IFS', and to learn which projection to read with ifs_read.",
  input: { env: envArg, search: z.string().describe("Part of the menu label, e.g. customer order") },
  annotations: READS,
  requires: [
    {
      kind: "set",
      projection: "ClientNavigator",
      set: "NavigatorEntries",
      fields: ["Id", "ParentId", "Label", "PageType", "Projection", "Client", "Page", "EntryGranted", "HomeForEntity", "Hidden", "ScopeId"],
    },
  ],
  async run({ conns }, a) {
    const s = conns.session(a.env);
    const text = a.search.trim().replace(/\s+/g, " ");
    if (!/^[\p{L}\p{N} &().,/'_-]{2,80}$/u.test(text)) return "search is 2-80 characters of a menu label.";
    const kinds = Object.keys(ROUTE).map((k) => `PageType eq ${lit(k)}`).join(" or ");
    const select = "$select=Id,ParentId,Label,PageType,Projection,Client,Page,EntryGranted,HomeForEntity,Hidden,ScopeId&$orderby=Label&$top=200";
    const search = (words: string[]) => getOk(s, `${NAV}?${filterParam(`(${words.map((w) => `contains(tolower(Label),${lit(w.toLowerCase())})`).join(" and ")}) and (${kinds})`)}&${select}`);
    let res = await search([text]);
    let how = "";
    const words = text.split(" ").filter((w) => w.length > 1);
    if (!rows(res).length && words.length > 1) {
      res = await search(words);
      how = " (all words, anywhere in the label)";
    }
    const entries = rows(res).filter((e) => ROUTE[String(e.PageType)]);
    if (!entries.length) return `${where(s)} No screen label contains "${text}". Try one distinctive word, or the title IFS shows on the page.`;

    // Walk the menu folders upward, one level per round, up to 20 ids per call.
    const folders = new Map<string, Record<string, unknown>>();
    const k = (id: unknown, scope: unknown) => `${id}|${scope ?? ""}`;
    let wanted = entries.map((e) => [e.ParentId, e.ScopeId] as const);
    for (let depth = 0; depth < 8 && wanted.length; depth++) {
      const ids = [...new Set(wanted.filter(([id, sc]) => id && !folders.has(k(id, sc))).map(([id]) => Number(id)).filter(Number.isFinite))];
      if (!ids.length) break;
      const next: (readonly [unknown, unknown])[] = [];
      for (let i = 0; i < ids.length; i += 20) {
        const part = ids.slice(i, i + 20);
        const r = await getOk(s, `${NAV}?${filterParam(part.map((id) => `Id eq ${id}`).join(" or "))}&$select=Id,ParentId,Label,ScopeId&$top=200`);
        for (const f of rows(r)) {
          folders.set(k(f.Id, f.ScopeId), f);
          next.push([f.ParentId, f.ScopeId]);
        }
      }
      wanted = next;
    }
    const menuPath = (e: Record<string, unknown>) => {
      const labels: string[] = [];
      let id = e.ParentId;
      for (let i = 0; id && i < 10; i++) {
        const f = folders.get(k(id, e.ScopeId));
        if (!f) break;
        labels.unshift(String(f.Label));
        id = f.ParentId;
      }
      return [...labels, String(e.Label)].join(" > ");
    };
    const screens = new Map<string, { e: Record<string, unknown>; paths: Set<string>; granted: boolean; hidden: boolean }>();
    for (const e of entries) {
      const key = `${e.PageType}|${e.Client}|${e.Page}`;
      const sc = screens.get(key) ?? { e, paths: new Set<string>(), granted: false, hidden: true };
      sc.paths.add(menuPath(e));
      sc.granted ||= e.EntryGranted === true;
      sc.hidden &&= e.Hidden === true;
      screens.set(key, sc);
    }
    const web = s.env.origin + "/main/ifsapplications/web/";
    const link = (e: Record<string, unknown>) => {
      const type = String(e.PageType);
      if (type === "/Lobby") return web + "lobby/" + encodeURIComponent(String(e.Page || ""));
      if (type === "/Internal") return /^(page|tree|assistant)\//.test(String(e.Page || "")) ? web + e.Page : "";
      return e.Client && e.Page ? `${web}${ROUTE[type]}/${encodeURIComponent(String(e.Client))}/${encodeURIComponent(String(e.Page))}` : "";
    };
    const lower = text.toLowerCase();
    const list = [...screens.values()].sort(
      (x, y) => Number(String(y.e.Label).toLowerCase() === lower) - Number(String(x.e.Label).toLowerCase() === lower) || String(x.e.Label).localeCompare(String(y.e.Label)),
    );
    const out = [`${where(s)} ${list.length} screen(s) with "${text}" in the label${how}${list.length > 25 ? "; showing 25 - narrow the search" : ""}:`];
    for (const { e, paths, granted, hidden } of list.slice(0, 25)) {
      const type = String(e.PageType).slice(1).toLowerCase();
      out.push("", `${e.Label} - ${type}${e.Projection ? ", projection " + e.Projection : ""}${granted ? "" : "  (NOT granted to you)"}${hidden ? "  (hidden in menus)" : ""}`);
      for (const p of [...paths].slice(0, 3)) out.push("   menu: " + p);
      if (e.HomeForEntity) out.push("   home page of entity " + e.HomeForEntity);
      if (e.PageType === "/Assistant") out.push("   an assistant: its steps may use other projections too");
      const l = link(e);
      if (l) out.push("   open: " + l);
    }
    return capText(out.join("\n"));
  },
});

// ---------------------------------------------------------------- ifs_projection_spec
interface OpenApi {
  paths?: Record<string, Record<string, { summary?: string; parameters?: { name: string; in: string }[] }>>;
  definitions?: Record<string, { properties?: Record<string, { type?: string; format?: string; enum?: string[]; maxLength?: number; $ref?: string }>; required?: string[] }>;
  components?: { schemas?: OpenApi["definitions"] };
}

export const projectionSpec = tool({
  name: "ifs_projection_spec",
  title: "Summarise an IFS projection",
  description:
    "Read a projection's OpenAPI description ($openapi?V2) and summarise it: entity sets with their operations and keys, fields with types and enums, and actions/functions. Use it to learn a projection before reading or writing, or to write a new guide with ifs_guide_save.",
  input: {
    env: envArg,
    projection: z.string().regex(/^[A-Za-z0-9_]+$/).describe("Projection name, e.g. CustomerOrderHandling"),
    entity: z.string().optional().describe("Only this entity set or type, with all its fields"),
  },
  annotations: READS,
  async run({ conns }, a) {
    const s = conns.session(a.env);
    const r = await call(s, { method: "GET", path: `${a.projection}.svc/$openapi?V2` });
    if (!r.ok) return `${where(s)} ${explain(r)}`;
    const spec = r.body as OpenApi;
    const schemas = spec.definitions || spec.components?.schemas || {};
    // An entity set has both a collection path (/Name) and a keyed path (/Name(key));
    // any other top-level path is an action or function.
    const top = new Map<string, { verbs: string[]; key?: string; keyVerbs?: string[] }>();
    for (const [p, methods] of Object.entries(spec.paths || {})) {
      const m = /^\/([A-Za-z0-9_]+)(\([^/]*\))?$/.exec(p);
      if (!m) continue;
      const verbs = Object.keys(methods).filter((v) => /^(get|post|patch|put|delete)$/i.test(v)).map((v) => v.toUpperCase());
      const entry = top.get(m[1]) ?? { verbs: [] };
      if (m[2]) {
        entry.key = m[2];
        entry.keyVerbs = verbs;
      } else entry.verbs = verbs;
      top.set(m[1], entry);
    }
    const sets = new Map<string, string[]>();
    const ops: string[] = [];
    for (const [name, e] of top) {
      if (e.key) sets.set(name, [...e.verbs.map((v) => (v === "GET" ? "GET (list)" : v)), ...(e.keyVerbs || []).map((v) => `${v} ${name}${e.key}`)]);
      else ops.push(`${e.verbs.join("/")} ${name}`);
    }
    const out = [`${where(s)} Projection ${a.projection}`];
    const want = a.entity?.toLowerCase();
    out.push("Entity sets:");
    for (const [name, verbs] of sets) if (!want || name.toLowerCase().includes(want)) out.push(`  ${name}: ${[...verbs].join(", ")}`);
    if (!want && ops.length) out.push("Actions and functions:", ...ops.slice(0, 80).map((o) => "  " + o));
    const types = Object.entries(schemas).filter(([n]) => !want || n.toLowerCase().includes(want.replace(/set$/, "")));
    out.push(`Types (${types.length}${want ? "" : "; pass entity for one type's fields"}):`);
    for (const [n, def] of types.slice(0, want ? 10 : 40)) {
      const props = Object.entries(def.properties || {});
      if (!want) {
        out.push(`  ${n}: ${props.length} fields`);
        continue;
      }
      out.push(`  ${n}:`);
      for (const [p, d] of props) {
        const t = d.$ref ? "ref " + d.$ref.split("/").pop() : [d.type, d.format].filter(Boolean).join(" ");
        out.push(`    ${p}: ${t}${d.maxLength ? "(" + d.maxLength + ")" : ""}${d.enum ? " enum " + d.enum.join("|") : ""}${def.required?.includes(p) ? " required" : ""}`);
      }
    }
    return capText(out.join("\n"));
  },
});

export const exploreTools = [describe, findScreen, projectionSpec];

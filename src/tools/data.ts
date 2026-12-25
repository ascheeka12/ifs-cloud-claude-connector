import { z } from "zod";
import { tool, envArg, applyArg, READS, REMOVES, where, type Context } from "./common.js";
import { call, explain, rows, checkPath, type IfsResponse } from "../ifs/client.js";
import { runQuery, hiddenNote } from "../ifs/sql.js";
import { capText, stripOData, tsv, cell } from "../core/format.js";
import { csvTarget, toCsv, writeCsv } from "../core/csv.js";
import { ChangePlan, StopPlan } from "../core/plan.js";
import type { Requirement } from "../ifs/capabilities.js";

const QR_SQL: Requirement[] = [
  { kind: "set", projection: "QuickReportHandling", set: "QuickReportSet", fields: ["QuickReportId", "Description", "QrType", "SqlExpression", "DataTypesAttr"] },
  { kind: "set", projection: "QuickReportHandling", set: "QuickReportVirtualSet", fields: ["Description", "QrType", "Comments", "SqlExpression"] },
  { kind: "operation", projection: "QuickReportHandling", name: "SaveNewAction", params: ["Objkey"] },
  { kind: "sql" },
];
export const SQL_REQUIREMENTS = QR_SQL;

const paramsArg = z.record(z.string(), z.string()).optional().describe('Values for &NAME parameters in the SQL, e.g. { "COMPANY": "10" }');

// ---------------------------------------------------------------- ifs_read
export const read = tool({
  name: "ifs_read",
  title: "Read from an IFS projection",
  description:
    "GET any IFS projection resource as the signed-in user: <Projection>.svc/<EntitySet>?$filter=...&$select=...&$top=... (also single records, functions, $metadata). " +
    "Check ifs_guide for a matching guide first; find the projection behind a screen with ifs_find_screen. IFS filter rules: wrap $filter in ((...)), no space after commas inside functions, " +
    "and enum values need their full type, e.g. Objstate eq IfsApp.CustomerOrderHandling.CustomerOrderState'Released'. Keep $select and $top small.",
  input: {
    env: envArg,
    path: z.string().describe("Path under /main/ifsapplications/projection/v1/, e.g. CustomerOrderHandling.svc/CustomerOrderSet?$filter=((OrderNo eq 'C100'))&$select=OrderNo,Objstate"),
  },
  annotations: READS,
  async run({ conns }, a) {
    const s = conns.session(a.env);
    const r = await call(s, { method: "GET", path: a.path });
    if (!r.ok) return `${where(s)}\n${explain(r)}`;
    const body = r.body as Record<string, unknown>;
    const count = Array.isArray(body?.value) ? `, ${(body.value as unknown[]).length} rows` : "";
    const more = body?.["@odata.nextLink"] ? "\nMore rows exist: narrow with $filter, or page with $skip, or use ifs_export_csv." : "";
    const text = typeof r.body === "string" ? r.body : JSON.stringify(stripOData(r.body), null, 1);
    return capText(`${where(s)} GET ${a.path.split("?")[0]} - HTTP ${r.status}, ${r.ms} ms${count}${more}\n${text}`);
  },
});

// ---------------------------------------------------------------- ifs_write
export const write = tool({
  name: "ifs_write",
  title: "Create, change or delete an IFS record (dry run first)",
  description:
    "POST (create a record or call an action), PATCH (change fields) or DELETE a record through an IFS projection, as the signed-in user. " +
    "A dry run unless apply is true: the dry run shows the exact call and, for PATCH/DELETE, the record as it is now. Show it to the user and apply only after they confirm. " +
    "Refused on read-only and production environments. Prefer the dedicated tools (custom fields, events, Quick Reports) where they exist.",
  input: {
    env: envArg,
    method: z.enum(["POST", "PATCH", "DELETE"]),
    path: z.string().describe("Projection path: an entity set for POST (CustomerHandling.svc/CustomerInfoSet), a record key for PATCH/DELETE (...Set(CustomerId='X')), or an action"),
    body: z.record(z.string(), z.unknown()).optional().describe("JSON body for POST/PATCH"),
    if_match: z.string().optional().describe("The record's @odata.etag for optimistic locking; when left out the current etag is read before PATCH/DELETE"),
    apply: applyArg,
  },
  annotations: REMOVES,
  async run({ conns }, a) {
    const s = conns.session(a.env);
    checkPath(a.path);
    if (a.method !== "DELETE" && !a.body) return "Give body for POST and PATCH.";
    const plan = new ChangePlan(s, "ifs_write", a.apply);
    let etag = a.if_match;
    if (a.method !== "POST") {
      const cur = await call(s, { method: "GET", path: a.path });
      if (!cur.ok) return `${where(s)} Could not read the record first: ${explain(cur)}`;
      const rec = (cur.body || {}) as Record<string, unknown>;
      etag ??= (rec["@odata.etag"] as string | undefined) ?? cur.etag ?? undefined;
      if (a.method === "PATCH") {
        plan.note("Field changes:");
        for (const [k, v] of Object.entries(a.body || {})) plan.note(`  ${k}: ${cell(rec[k], 120) || "(empty)"} -> ${cell(v, 120) || "(empty)"}`);
      } else {
        plan.note("The record that would be deleted:");
        for (const [k, v] of Object.entries(stripOData(rec) as Record<string, unknown>).slice(0, 25)) plan.note(`  ${k}: ${cell(v, 120)}`);
      }
    }
    try {
      const r = await plan.step(`${a.method} ${a.path.split("?")[0]}`, {
        method: a.method,
        path: a.path,
        body: a.body,
        headers: etag ? { "If-Match": etag } : undefined,
      });
      if (r && r.body && typeof r.body === "object") plan.note("IFS answered: " + cell(stripOData(r.body), 1500));
    } catch (e) {
      if (e instanceof StopPlan) return plan.stoppedReport("Write", "Read the record with ifs_read to see its state.");
      throw e;
    }
    return plan.report("Done");
  },
});

// ---------------------------------------------------------------- ifs_sql
export const sql = tool({
  name: "ifs_sql",
  title: "Run a read-only SQL query in IFS",
  description:
    "Run one SELECT or WITH statement in IFS with the signed-in user's own privileges (through a private helper Quick Report). Rows come back tab-separated. " +
    "Look up view and column names with ifs_describe first - never guess them. Use IFS views (CUSTOMER_ORDER), not _TAB tables, so row-level security applies. " +
    "IFS leaves out columns named OBJID, OBJKEY or OBJVERSION: select them under another name (objkey AS object_key). Queries run one at a time, so combine them where you can instead of sending many at once.",
  input: {
    env: envArg,
    sql: z.string().describe("One SELECT or WITH statement; comments are removed and a trailing ; is fine"),
    max_rows: z.number().int().min(1).max(1000).optional().describe("Rows to return (default 50, at most 1000)"),
    params: paramsArg,
  },
  annotations: READS,
  requires: QR_SQL,
  async run({ conns }, a) {
    const s = conns.session(a.env);
    const res = await runQuery(s, a.sql, { maxRows: a.max_rows ?? 50, params: a.params });
    const note = hiddenNote(res.hidden);
    if (!res.data.length) return [`${where(s)} 0 rows (${res.ms} ms).`, note].filter(Boolean).join("\n");
    const head = `${where(s)} ${res.data.length} rows${res.more ? " shown; more exist - raise max_rows or narrow the query" : ""} (${res.ms} ms):`;
    const renamed = res.data.map((r) => Object.fromEntries(res.keys.map((k, i) => [res.columns[i], r[k]])));
    return capText([head, ...(note ? [note] : []), ...(res.columns.length ? tsv(renamed, res.columns) : [])].join("\n"));
  },
});

// ---------------------------------------------------------------- ifs_export_csv
async function allPages(ctx: Context, env: string | undefined, path: string, maxRows: number) {
  const s = ctx.conns.session(env);
  const p = checkPath(path);
  const [base, query = ""] = p.split("?");
  // A single record (CompanySet(Company='10')) rejects $top/$skip: read it once.
  const keyed = /\)$/.test(base);
  if (keyed) {
    const r = await call(s, { method: "GET", path: p });
    if (!r.ok) throw new Error(explain(r));
    const body = r.body as Record<string, unknown>;
    return { s, data: Array.isArray(body?.value) ? rows(r) : [body], more: false };
  }
  const params = new URLSearchParams(query);
  params.delete("$top");
  params.delete("$skip");
  const pageSize = 500;
  let data: Record<string, unknown>[] = [];
  for (let skip = 0; data.length < maxRows + 1; skip += pageSize) {
    const qs = [params.toString(), `$top=${pageSize}`, `$skip=${skip}`].filter(Boolean).join("&");
    const r: IfsResponse = await call(s, { method: "GET", path: `${base}?${qs}` });
    if (!r.ok) throw new Error(explain(r));
    const page = rows(r);
    data = data.concat(page);
    if (page.length < pageSize) break;
  }
  return { s, data: data.slice(0, maxRows), more: data.length > maxRows };
}

export const exportCsv = tool({
  name: "ifs_export_csv",
  title: "Export IFS data to a CSV file",
  description:
    "Write rows to a CSV file on this PC instead of into the chat - for large results or data the user wants in Excel. Give either sql (a read-only query, like ifs_sql) or path (a projection entity set, paged automatically). " +
    "Only the row count, columns and file path come back. Ask the user where to save the file. UTF-8 with BOM; values that Excel would run as formulas are neutralised.",
  input: {
    env: envArg,
    sql: z.string().optional().describe("A SELECT or WITH statement, with the same rules as ifs_sql (OBJID, OBJKEY and OBJVERSION need another name: objkey AS object_key)"),
    path: z.string().optional().describe("A projection path such as CustomerOrderHandling.svc/CustomerOrderSet?$filter=...&$select=..."),
    csv_file: z.string().describe("Full path of the .csv file, e.g. C:\\Users\\you\\Documents\\orders.csv (folder must exist)"),
    overwrite: z.boolean().optional().describe("Replace the file if it exists"),
    max_rows: z.number().int().min(1).max(200000).optional().describe("Rows to write (default 50000)"),
    params: paramsArg,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  async run(ctx, a) {
    if (!!a.sql === !!a.path) return "Give either sql or path (one of them).";
    const target = csvTarget(a.csv_file, !!a.overwrite);
    const max = a.max_rows ?? 50_000;
    let columns: string[];
    let keys: string[];
    let data: Record<string, unknown>[];
    let more: boolean;
    let note = "";
    let s;
    if (a.sql) {
      s = ctx.conns.session(a.env);
      const res = await runQuery(s, a.sql, { maxRows: max, params: a.params });
      ({ columns, keys, data, more } = res);
      note = hiddenNote(res.hidden);
    } else {
      const got = await allPages(ctx, a.env, a.path!, max);
      s = got.s;
      data = got.data.map((r) => stripOData(r) as Record<string, unknown>);
      more = got.more;
      keys = [...new Set(data.flatMap((r) => Object.keys(r)))].filter((k) => !k.startsWith("@"));
      columns = keys;
    }
    if (!data.length) return `${where(s)} 0 rows - no file was written.`;
    if (!columns.length) return [`${where(s)} ${data.length} rows without any column - no file was written.`, note].filter(Boolean).join("\n");
    writeCsv(target, toCsv(columns, data, keys), !!a.overwrite);
    return [
      `${where(s)} Saved ${data.length} rows x ${columns.length} columns to ${target}.`,
      more ? `More rows exist beyond max_rows (${max}); raise it or narrow the selection.` : "",
      "Columns: " + columns.join(", "),
      note,
      "The rows were written to the file only.",
    ]
      .filter(Boolean)
      .join("\n");
  },
});

export const dataTools = [read, write, sql, exportCsv];

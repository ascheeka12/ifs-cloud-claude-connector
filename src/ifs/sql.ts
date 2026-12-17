/**
 * Read-only SQL with the user's own privileges.
 *
 * IFS has no general "run this SQL" API, but a SQL Quick Report runs with the
 * privileges of whoever runs it. The connector keeps one private helper Quick
 * Report per user (titled PRODUCT.sqlHelperTitle + user), replaces its SQL and
 * reads the result through QuickReports.svc.
 *
 * IFS caches the projection it generates for a Quick Report, versioned to the
 * second. Two saves within the same second are answered with the earlier
 * query's rows, so saves are spaced more than a second apart and every answer
 * is compared with the columns IFS derived from the new SQL (DataTypesAttr).
 */
import type { IfsSession } from "../auth/session.js";
import { PRODUCT } from "../core/paths.js";
import { call, explain, filterParam, keyLit, lit, rows, type IfsResponse } from "./client.js";

const QRH = "QuickReportHandling.svc/";
const SAVE_SPACING_MS = 1_100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface SqlState {
  helperId?: string;
  lastSave?: number;
  spacingMs?: number;
}

const stateOf = (s: IfsSession): SqlState => ((s.state.sql ??= {}) as SqlState);

/** Remove -- and /* *\/ comments outside string literals, and a trailing semicolon. */
export function stripComments(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const d = sql[i + 1];
    if (c === "'") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") break;
        else j++;
      }
      out += sql.slice(i, j + 1);
      i = j + 1;
    } else if (c === "-" && d === "-") {
      const j = sql.indexOf("\n", i);
      i = j < 0 ? sql.length : j;
    } else if (c === "/" && d === "*") {
      const j = sql.indexOf("*/", i + 2);
      i = j < 0 ? sql.length : j + 2;
      out += " ";
    } else {
      out += c;
      i++;
    }
  }
  return out.trim().replace(/;\s*$/, "").trim();
}

export function isReadOnlyQuery(sql: string): boolean {
  return /^(select|with)\b/i.test(sql);
}

/** Column names IFS gives a result: the alias, or the expression with every other character made _. */
export const columnKey = (name: string) => String(name).toUpperCase().replace(/[^A-Z0-9_]/g, "_");

/** Result column names without IFS's C<n>_ prefix. */
export const bareColumn = (k: string) => k.replace(/^C\d+_/, "");

function expectedColumns(dataTypesAttr: unknown): string | null {
  const names = String(dataTypesAttr || "")
    .split("\n")
    .map((l) => /^\$(.+)=[A-Z_]+$/.exec(l.trim()))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => columnKey(m[1]));
  return names.length ? names.join(",") : null;
}

function answeredColumns(r: IfsResponse): string | null {
  const first = rows(r)[0];
  if (!first) return null;
  return Object.keys(first)
    .filter((k) => !k.includes("@"))
    .map((k) => columnKey(bareColumn(k)))
    .join(",");
}

function helperTitle(s: IfsSession): string {
  const user = String(s.user || "").split("@")[0].replace(/[^A-Za-z0-9._-]/g, "").toUpperCase().slice(0, 20);
  return PRODUCT.sqlHelperTitle + (user ? " " + user : "");
}

export function isHelperTitle(title: unknown): boolean {
  return String(title || "").toLowerCase().startsWith(PRODUCT.sqlHelperTitle.toLowerCase());
}

/** Create a SQL Quick Report the way IFS's own page does; returns its id. */
export async function createQuickReport(s: IfsSession, fields: { Description: string; SqlExpression: string; Comments?: string; CategoryId?: string }): Promise<string> {
  const draft = await call(s, { method: "POST", path: QRH + "QuickReportVirtualSet", body: { QrType: "SQLStatement", ...fields } });
  const objkey = (draft.body as { Objkey?: string })?.Objkey;
  if (!draft.ok || !objkey) throw new Error("Could not prepare the Quick Report: " + explain(draft));
  const saved = await call(s, { method: "POST", path: QRH + "SaveNewAction", body: { Objkey: objkey } });
  const id = (saved.body as { value?: unknown })?.value;
  if (!saved.ok || id == null) throw new Error("Could not save the Quick Report: " + explain(saved));
  await call(s, {
    method: "POST",
    path: `${QRH}QuickReportVirtualSet(Objkey=${keyLit(objkey)})/IfsApp.QuickReportHandling.QuickReportVirtual_CleanupVirtualEntity`,
    body: {},
  }).catch(() => null);
  return String(id);
}

async function helperId(s: IfsSession, fresh: boolean): Promise<string> {
  const st = stateOf(s);
  if (st.helperId && !fresh) return st.helperId;
  await s.accessToken(); // the title includes the user name
  const title = helperTitle(s);
  const found = await call(s, {
    method: "GET",
    path: `${QRH}QuickReportSet?$select=QuickReportId,Description,QrType&${filterParam(`startswith(tolower(Description),${lit(title.toLowerCase())})`)}&$top=20`,
  });
  if (!found.ok) throw new Error("Could not look for the SQL helper Quick Report: " + explain(found));
  let id: string | null = null;
  for (const r of rows(found)) {
    if (String(r.Description || "").trim().toLowerCase() !== title.toLowerCase()) continue;
    if (r.QrType && r.QrType !== "SQLStatement") continue;
    if (id == null || Number(r.QuickReportId) > Number(id)) id = String(r.QuickReportId);
  }
  if (!id) {
    id = await createQuickReport(s, {
      Description: title,
      Comments: `Private helper of ${PRODUCT.display}: runs read-only queries for this user. Its SQL is replaced on every run.`,
      SqlExpression: "SELECT 1 AS ok FROM dual",
    });
    st.lastSave = Date.now();
  }
  st.helperId = id;
  return id;
}

async function saveSql(s: IfsSession, id: string, sql: string): Promise<IfsResponse> {
  const st = stateOf(s);
  const gap = Date.now() - (st.lastSave || 0);
  const spacing = st.spacingMs ?? SAVE_SPACING_MS;
  if (gap < spacing) await sleep(spacing - gap);
  const r = await call(s, { method: "PATCH", path: `${QRH}QuickReportSet(QuickReportId=${encodeURIComponent(id)})`, body: { SqlExpression: sql } });
  st.lastSave = Date.now();
  return r;
}

export interface QueryResult {
  columns: string[];
  keys: string[];
  data: Record<string, unknown>[];
  more: boolean;
  ms: number;
}

/**
 * Run one SELECT/WITH through the helper report. params fills &NAME parameters.
 * Throws with a readable message on any failure.
 */
export async function runQuery(s: IfsSession, sqlIn: string, opts: { maxRows: number; params?: Record<string, string> }): Promise<QueryResult> {
  if (!s.env.sqlHelper) throw new Error(`Read-only SQL is turned off for ${s.env.name} ("sqlHelper": false in config.json).`);
  const sql = stripComments(sqlIn);
  if (!isReadOnlyQuery(sql)) throw new Error("Only one SELECT or WITH statement can run here (read-only).");
  const args = Object.entries(opts.params || {})
    .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
    .map(([k, v]) => `${k}=${keyLit(v)}`)
    .join(",");
  const top = opts.maxRows + 1;

  for (let attempt = 0; attempt < 2; attempt++) {
    const id = await helperId(s, attempt > 0);
    let saved = await saveSql(s, id, sql);
    if (!saved.ok) {
      if (attempt === 0 && (saved.status === 404 || saved.status === 410)) continue; // helper was deleted: make it again
      throw new Error("IFS refused the query: " + explain(saved));
    }
    let dta = (saved.body as { DataTypesAttr?: unknown })?.DataTypesAttr;
    if (dta === undefined) {
      const d = await call(s, { method: "GET", path: `${QRH}QuickReportSet(QuickReportId=${encodeURIComponent(id)})?$select=DataTypesAttr` });
      if (d.ok) dta = (d.body as { DataTypesAttr?: unknown })?.DataTypesAttr;
    }
    const want = expectedColumns(dta);
    const read = () => call(s, { method: "GET", path: `QuickReports.svc/QuickReport_${encodeURIComponent(id)}(${args})?$top=${top}` });
    let r = await read();
    if (!r.ok) {
      if (attempt === 0 && (r.status === 404 || r.status === 410)) continue;
      throw new Error("The query failed: " + explain(r));
    }
    let saves = 1;
    while (want && answeredColumns(r) && answeredColumns(r) !== want && saves < 3) {
      saved = await saveSql(s, id, sql);
      saves++;
      if (!saved.ok) throw new Error("IFS refused the query: " + explain(saved));
      r = await read();
      if (!r.ok) throw new Error("The query failed: " + explain(r));
    }
    const got = answeredColumns(r);
    if (want && got && got !== want) {
      throw new Error("IFS answered with the previous query's result even after re-saving (its Quick Report cache lagged). Please ask again.");
    }

    let data = rows(r);
    let ms = r.ms;
    let next = (r.body as Record<string, unknown>)?.["@odata.nextLink"];
    while (typeof next === "string" && data.length < top) {
      const rel = next.replace(/^https?:\/\/[^/]+/, "").replace(/^\/main\/ifsapplications\/projection\/v1\//, "");
      if (!rel.startsWith("QuickReports.svc/")) break;
      const more = await call(s, { method: "GET", path: rel });
      if (!more.ok) throw new Error("Reading the next page failed: " + explain(more));
      data = data.concat(rows(more));
      ms += more.ms;
      next = (more.body as Record<string, unknown>)?.["@odata.nextLink"];
    }
    const keys = data[0] ? Object.keys(data[0]).filter((k) => !k.includes("@")) : [];
    return { keys, columns: keys.map(bareColumn), data: data.slice(0, opts.maxRows), more: data.length > opts.maxRows, ms };
  }
  throw new Error("The SQL helper Quick Report could not be found or created.");
}

/** Probe whether a view and columns exist: null when fine, else the reason. */
export async function probeSql(s: IfsSession, sql: string): Promise<string | null> {
  try {
    await runQuery(s, sql, { maxRows: 1 });
    return null;
  } catch (e) {
    const m = (e as Error).message;
    if (/Sql Expression is wrong|ORA-00904|ORA-00942/i.test(m)) return "the view or one of its columns does not exist here";
    return m.slice(0, 300);
  }
}

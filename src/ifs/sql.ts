/**
 * Read-only SQL with the user's own privileges.
 *
 * IFS has no general "run this SQL" API, but a SQL Quick Report runs with the
 * privileges of whoever runs it. The connector keeps one private helper Quick
 * Report per user (titled PRODUCT.sqlHelperTitle + user), replaces its SQL and
 * reads the result through QuickReports.svc.
 *
 * All of a user's queries share that one report, also those of other apps and
 * of other copies of this connector, and IFS caches the projection it generates
 * for a report, versioned to the second. So an answer can belong to another
 * query. Three things keep results apart:
 *  - queries on one report run one at a time in this process;
 *  - saves are spaced more than a second apart, and repeated while another app
 *    has the report locked;
 *  - every run adds a marker column with a random name, and only rows that carry
 *    it are accepted. The marker is removed before anyone sees the result.
 */
import crypto from "node:crypto";
import type { IfsSession } from "../auth/session.js";
import { PRODUCT } from "../core/paths.js";
import { call, explain, filterParam, keyLit, lit, rows, type IfsResponse } from "./client.js";

const QRH = "QuickReportHandling.svc/";
const SAVE_SPACING_MS = 1_100;
/** Saves tried while another app has the report locked, and answers read before giving up. */
const LOCK_TRIES = 4;
const ANSWER_TRIES = 3;
/** Reads repeated while a server of IFS still expects the parameters of an earlier query (about 15 seconds). */
const SERVER_TRIES = 25;
const SERVER_WAIT_MS = 600;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface SqlState {
  helperId?: string;
  /** Title of the report helperId belongs to: another user has another helper. */
  helperFor?: string;
  spacingMs?: number;
}

const stateOf = (s: IfsSession): SqlState => ((s.state.sql ??= {}) as SqlState);
const spacingOf = (s: IfsSession) => stateOf(s).spacingMs ?? SAVE_SPACING_MS;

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

/** An & that IFS may take for a parameter: any but one before a blank, % or an apostrophe ('Smith & Sons', '%&%', '&'). */
const TAKEN = /&(?![\s%']|$)/g;

/**
 * Write the values of &NAME (or &[M]NAME) parameters into the statement, so that
 * IFS finds none in it: its servers learn changed parameters one by one within
 * about ten seconds, and until then they refuse this query and later ones.
 * As in IFS, a value is always a text, with or without quotes around &NAME.
 * IFS also takes the & in 'R&D' for a parameter. Here it is plain text when it
 * stands between two letters or digits and params has no value of that name.
 */
export function fillParams(sql: string, params: Record<string, string> = {}): string {
  const given = new Map(Object.entries(params).map(([k, v]) => [k.replace(/^&/, "").toUpperCase(), String(v).replace(/'/g, "''")]));
  const unused = new Set(given.keys());
  const valueOf = (name: string): string => {
    const value = given.get(name.toUpperCase());
    if (value === undefined) throw new Error(`&${name} in the SQL has no value: give ${name} in params. For a plain & in a text write CHR(38), e.g. 'R'||CHR(38)||'D'.`);
    unused.delete(name.toUpperCase());
    return value;
  };
  const literal = (text: string) => {
    const pieces = text.split(TAKEN);
    return pieces.length > 1 ? `('${pieces.join("'||CHR(38)||'")}')` : `'${text}'`;
  };
  const fill = (text: string) => {
    let filled = -1; // where the last parameter ended: in '&YEAR&MONTH' the second one needs a value as well
    return text.replace(/&(?:\[[^\]']*\])?(\w+)/g, (all, name: string, at: number) => {
      const plain = all[1] !== "[" && at !== filled && /[\p{L}\p{N}]$/u.test(text.slice(0, at)) && !given.has(name.toUpperCase());
      if (plain) return all;
      filled = at + all.length;
      return valueOf(name);
    });
  };
  const out = sql.replace(/'(?:[^']|'')*'|"[^"]*"|(?<![\w$#])&(?:AO|APPOWNER)\.|&(?:\[[^\]']*\])?(\w+)/gi, (part, name?: string) => {
    if (part[0] === '"') return part.replace(TAKEN, "_"); // as IFS itself writes such a column name
    if (part[0] === "'") return literal(fill(part.slice(1, -1)));
    return name === undefined ? "" : literal(valueOf(name)); // &AO.CUSTOMER_ORDER: that schema is the default one
  });
  if (unused.size) throw new Error(`params has a value for ${[...unused].join(", ")}, but the SQL has no &${[...unused][0]}.`);
  if (out.search(TAKEN) >= 0) throw new Error("Outside a text an & is only possible as &NAME with a value in params.");
  return out;
}

/** Column names IFS gives a result: the alias, or the expression with every other character made _. */
export const columnKey = (name: string) => String(name).toUpperCase().replace(/[^A-Z0-9_]/g, "_");

/** Result column names without IFS's C<n>_ prefix. */
export const bareColumn = (k: string) => k.replace(/^C\d+_/, "");

/** Columns with these names are left out of the result by IFS. */
const HIDDEN = /^OBJ(ID|KEY|VERSION)$/;

/** What to tell the user about columns IFS left out; empty when there are none. */
export function hiddenNote(hidden: string[]): string {
  if (!hidden.length) return "";
  const [first] = hidden;
  return `IFS leaves out columns named ${hidden.join(", ")}. To get them, select them under another name, e.g. ${first.toLowerCase()} AS ${first.toLowerCase().replace("obj", "object_")}.`;
}

/** The column names IFS derived from the saved SQL; empty when it did not say. */
function derivedColumns(dataTypesAttr: unknown): string[] {
  return String(dataTypesAttr || "")
    .split("\n")
    .map((l) => /^\$(.+)=[A-Z_]+$/.exec(l.trim()))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => columnKey(m[1]));
}

const keysOf = (row: Record<string, unknown> | undefined) => Object.keys(row || {}).filter((k) => !k.includes("@"));

/** The form of marker names; other apps that share the helper report use the same one. */
const MARKER = /^TRN_[0-9A-F]{8}$/;
const newMarker = () => "TRN_" + crypto.randomBytes(4).toString("hex").toUpperCase();
const markerKey = (row: Record<string, unknown> | undefined, mark: string) => keysOf(row).find((k) => columnKey(bareColumn(k)) === mark);

/**
 * The statement with a marker column that numbers its rows. The outer join gives
 * one row with an empty marker when the statement finds nothing, so an empty
 * result is proven too.
 */
function wrap(sql: string, mark: string, top: number): string {
  return `SELECT q.* FROM (SELECT 1 AS one FROM dual) m LEFT JOIN (SELECT i.*, ROWNUM AS ${mark} FROM (${sql}) i WHERE ROWNUM <= ${top}) q ON 1 = 1 ORDER BY q.${mark}`;
}

/** One queue per helper report, shared by every session of this process. */
interface Lane {
  tail: Promise<unknown>;
  lastSave: number;
}
const lanes = new Map<string, Lane>();

function laneFor(key: string): Lane {
  let lane = lanes.get(key);
  if (!lane) lanes.set(key, (lane = { tail: Promise.resolve(), lastSave: 0 }));
  return lane;
}

function inTurn<T>(lane: Lane, task: () => Promise<T>): Promise<T> {
  const turn = lane.tail.then(task);
  lane.tail = turn.catch(() => null);
  return turn;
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

async function helperId(s: IfsSession, lane: Lane, title: string, fresh: boolean): Promise<string> {
  const st = stateOf(s);
  if (st.helperId && st.helperFor === title && !fresh) return st.helperId;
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
    lane.lastSave = Date.now();
  }
  st.helperId = id;
  st.helperFor = title;
  return id;
}

/** The helper report a query runs on. */
interface Helper {
  s: IfsSession;
  lane: Lane;
  id: string;
}

/** The helper report no longer exists. */
class HelperGone extends Error {}
/** IFS rejected the statement itself, so another form of it may still run. */
class StatementRefused extends Error {}

const isGone = (r: IfsResponse) => r.status === 404 || r.status === 410;
const isLocked = (r: IfsResponse) => !r.ok && /FND_LOCKED|currently locked/i.test(r.text);
/** IFS does not serve the report yet. */
const isOutdated = (r: IfsResponse) => isGone(r) || (r.status === 400 && /Cannot find EntitySet/i.test(r.text));
/** This server of IFS still expects the parameters of an earlier query, of another app for example. Ours have none. */
const expectsOthers = (r: IfsResponse) => r.status === 400 && /has no function with parameters/i.test(r.text);

function failure(what: string, r: IfsResponse): Error {
  const aboutStatement = !!(r.body as { error?: unknown } | null)?.error && ![401, 403, 404, 410].includes(r.status) && !/MI_MODIFIED_ERROR/.test(r.text);
  return new (aboutStatement ? StatementRefused : Error)(what + explain(r));
}

const reportPath = (id: string) => `${QRH}QuickReportSet(QuickReportId=${encodeURIComponent(id)})`;

/** Replace the helper's SQL; returns the column names IFS derived from it. */
async function saveSql({ s, lane, id }: Helper, sql: string): Promise<string[]> {
  const spacing = spacingOf(s);
  let r: IfsResponse;
  for (let n = 1; ; n++) {
    const gap = Date.now() - lane.lastSave;
    if (gap < spacing) await sleep(spacing - gap);
    r = await call(s, { method: "PATCH", path: reportPath(id), body: { SqlExpression: sql } });
    lane.lastSave = Date.now();
    if (!isLocked(r) || n >= LOCK_TRIES) break;
  }
  if (isLocked(r)) throw new Error("The SQL helper Quick Report stayed in use by another app or window of yours. Ask again in a moment. " + explain(r));
  if (isGone(r)) throw new HelperGone("IFS refused the query: " + explain(r));
  if (!r.ok) throw failure("IFS refused the query: ", r);
  let dta = (r.body as { DataTypesAttr?: unknown } | null)?.DataTypesAttr;
  if (dta === undefined) {
    const d = await call(s, { method: "GET", path: `${reportPath(id)}?$select=DataTypesAttr` });
    if (d.ok) dta = (d.body as { DataTypesAttr?: unknown })?.DataTypesAttr;
  }
  return derivedColumns(dta);
}

/** Whether the helper still holds exactly this SQL, so no other app replaced it meanwhile. */
async function stillHolds({ s, id }: Helper, sql: string): Promise<boolean> {
  const text = (v: unknown) => String(v ?? "").replace(/\r\n?/g, "\n").trim();
  const r = await call(s, { method: "GET", path: `${reportPath(id)}?$select=SqlExpression` });
  return r.ok && text((r.body as { SqlExpression?: unknown })?.SqlExpression) === text(sql);
}

interface Query {
  sql: string;
  top: number;
}
interface Pages {
  data: Record<string, unknown>[];
  ms: number;
}
type Late = { late: IfsResponse | null };

/**
 * Read all pages of the result. Stops with late at the first page that accept
 * refuses: it answers another query, or IFS does not serve the new SQL yet.
 */
async function readPages(h: Helper, q: Query, accept: (page: Record<string, unknown>[]) => boolean): Promise<Pages | Late> {
  let data: Record<string, unknown>[] = [];
  let ms = 0;
  let path = `QuickReports.svc/QuickReport_${encodeURIComponent(h.id)}()?$top=${q.top}`;
  for (let first = true; ; first = false) {
    let r = await call(h.s, { method: "GET", path });
    for (let n = 1; expectsOthers(r) && n < SERVER_TRIES; n++) {
      await sleep(Math.min(SERVER_WAIT_MS, spacingOf(h.s)));
      r = await call(h.s, { method: "GET", path });
    }
    if (expectsOthers(r)) throw new Error("IFS still expects the parameters of an earlier query. Please ask again in a moment. " + explain(r));
    if (isOutdated(r)) return { late: r };
    if (!r.ok) throw failure(first ? "The query failed: " : "Reading the next page failed: ", r);
    const page = rows(r);
    // An empty later page carries no proof of its own: it may be another query's.
    const ours = first || page.length ? accept(page) : await stillHolds(h, q.sql);
    if (!ours) return { late: null };
    data = data.concat(page);
    ms += r.ms;
    const next = (r.body as Record<string, unknown>)?.["@odata.nextLink"];
    if (typeof next !== "string" || data.length >= q.top) break;
    const rel = next.replace(/^https?:\/\/[^/]+/, "").replace(/^\/main\/ifsapplications\/projection\/v1\//, "");
    if (!rel.startsWith("QuickReports.svc/")) break;
    path = rel;
  }
  return { data, ms };
}

function gaveUp(last: IfsResponse | null): Error {
  if (!last) return new Error("IFS kept answering with another query's result, so it was not used. Please ask again.");
  return new Error("The query failed: " + explain(last));
}

interface Answer extends Pages {
  names: string[];
  keys: string[];
}

/** Save and read until every row carries this run's own marker; rows come back in the statement's order, without it. */
async function runMarked(h: Helper, build: (mark: string) => string, top: number): Promise<Answer> {
  let last: IfsResponse | null = null;
  for (let n = 0; n < ANSWER_TRIES; n++) {
    const mark = newMarker();
    const sql = build(mark);
    const names = await saveSql(h, sql);
    const got = await readPages(h, { sql, top }, (page) => {
      const k = markerKey(page[0], mark);
      return !!k && page.every((row) => k in row);
    });
    if ("late" in got) {
      last = got.late;
      continue;
    }
    const own = markerKey(got.data[0], mark)!;
    const data = got.data
      .filter((row) => row[own] != null)
      .sort((a, b) => Number(a[own]) - Number(b[own]))
      .map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => k !== own && !k.startsWith(own + "@"))));
    return { names: names.filter((x) => x !== mark), keys: keysOf(got.data[0]).filter((k) => k !== own), data, ms: got.ms };
  }
  throw gaveUp(last);
}

/**
 * For a statement IFS accepts only as written (a LONG column, for example). A
 * marker statement runs first, so an answer that differs from it is newer than
 * anything before; then its columns must be this statement's and the report must
 * still hold exactly this SQL.
 */
async function runPlain(h: Helper, q: Query): Promise<Answer> {
  await saveSql(h, q.sql); // when the statement is wrong, this gives IFS's message about it as written
  await runMarked(h, (mark) => `SELECT 1 AS ${mark} FROM dual`, 2);
  let last: IfsResponse | null = null;
  for (let n = 0; n < ANSWER_TRIES; n++) {
    const names = await saveSql(h, q.sql);
    const want = names.filter((x) => !HIDDEN.test(x)).join(",");
    const got = await readPages(h, q, (page) => {
      if (!page.length) return true;
      const cols = keysOf(page[0]).map((k) => columnKey(bareColumn(k))).filter((x) => !HIDDEN.test(x));
      return want ? cols.join(",") === want : !cols.some((x) => MARKER.test(x));
    });
    if ("late" in got) last = got.late;
    else if (await stillHolds(h, q.sql)) return { names, keys: keysOf(got.data[0]), ...got };
    else last = null;
  }
  throw gaveUp(last);
}

export interface QueryResult {
  columns: string[];
  keys: string[];
  data: Record<string, unknown>[];
  more: boolean;
  ms: number;
  /** Selected columns IFS left out because of their name; see hiddenNote. */
  hidden: string[];
}

/**
 * Run one SELECT/WITH through the helper report. params fills &NAME parameters.
 * Throws with a readable message on any failure.
 */
export async function runQuery(s: IfsSession, sqlIn: string, opts: { maxRows: number; params?: Record<string, string> }): Promise<QueryResult> {
  if (!s.env.sqlHelper) throw new Error(`Read-only SQL is turned off for ${s.env.name} ("sqlHelper": false in config.json).`);
  const asked = stripComments(sqlIn);
  if (!isReadOnlyQuery(asked)) throw new Error("Only one SELECT or WITH statement can run here (read-only).");
  const sql = fillParams(asked, opts.params);
  const q: Query = { sql, top: opts.maxRows + 1 };

  await s.accessToken(); // the title includes the user name
  const title = helperTitle(s);
  const lane = laneFor(s.env.origin + "|" + title);
  return inTurn(lane, async () => {
    for (let attempt = 0; ; attempt++) {
      const h: Helper = { s, lane, id: await helperId(s, lane, title, attempt > 0) };
      try {
        const { names, keys, data, ms } = await runMarked(h, (mark) => wrap(sql, mark, q.top), q.top).catch((e) => {
          if (e instanceof StatementRefused) return runPlain(h, q);
          throw e;
        });
        const columns = keys.map(bareColumn);
        const shown = new Set(columns.map(columnKey));
        const hidden = names.filter((x) => HIDDEN.test(x) && !shown.has(x));
        return { keys, columns, data: data.slice(0, opts.maxRows), more: data.length > opts.maxRows, ms, hidden };
      } catch (e) {
        if (attempt === 0 && e instanceof HelperGone) continue; // helper was deleted: make it again
        throw e;
      }
    }
  });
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

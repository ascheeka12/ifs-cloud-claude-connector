/**
 * SQL Quick Reports that users run from IFS. Creating one also grants its
 * projection to permission set FND_QUICK_REPORTS (IFS does this itself);
 * Publish gives it to every permission set that can read the views it uses.
 */
import { z } from "zod";
import { tool, envArg, applyArg, READS, REMOVES, where, preflight } from "./common.js";
import { SQL_REQUIREMENTS } from "./data.js";
import { sqlDiff } from "./events.js";
import { call, explain, filterParam, getOk, keyLit, lit, rows, type IfsResponse } from "../ifs/client.js";
import { isHelperTitle, isReadOnlyQuery, stripComments, bareColumn } from "../ifs/sql.js";
import { ChangePlan, StopPlan } from "../core/plan.js";
import { capText, cell, table } from "../core/format.js";
import type { IfsSession } from "../auth/session.js";
import type { Requirement } from "../ifs/capabilities.js";

const QRH = "QuickReportHandling.svc/";
const REQ: Requirement[] = [
  ...SQL_REQUIREMENTS,
  { kind: "set", projection: "QuickReportHandling", set: "QuickReportSet", fields: ["QuickReportId", "Description", "QrType", "SqlExpression", "Comments", "CategoryId"] },
  { kind: "set", projection: "QuickReportHandling", set: "ReportCategorySet", fields: ["CategoryId", "Description"] },
  { kind: "operation", projection: "QuickReportHandling", name: "PublishAction", params: ["QuickReportId"] },
];

/** &NAME parameters as IFS reads them, spelled as in the SQL; &AO. &APPOWNER. &IAL. are schema prefixes. */
export function reportParameters(sql: string): { name: string; mandatory: boolean }[] {
  const found = new Map<string, { name: string; mandatory: boolean }>();
  const re = /&(\[M\])?([A-Za-z_][A-Za-z0-9_]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql))) {
    const key = m[2].toUpperCase();
    if (sql[m.index + m[0].length] === "." && ["AO", "APPOWNER", "IAL"].includes(key)) continue;
    const known = found.get(key);
    found.set(key, { name: known?.name ?? m[2], mandatory: !!known?.mandatory || !!m[1] });
  }
  return [...found.values()];
}

async function categoryId(s: IfsSession, cat: string): Promise<string> {
  const all = rows(await getOk(s, `${QRH}ReportCategorySet?$select=CategoryId,Description&$top=500`));
  const hit = all.find((c) => String(c.CategoryId) === cat) || all.find((c) => String(c.Description).toLowerCase() === cat.toLowerCase());
  if (!hit) throw new Error(`No report category "${cat}". Existing: ${all.map((c) => `${c.CategoryId} ${c.Description}`).join("; ")}`);
  return String(hit.CategoryId);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** How long a test run waits for IFS to know a saved report, and how often it asks. */
export const registering = { waitMs: 15_000, everyMs: 1_000 };
/**
 * The servers of IFS learn a new report, and changed parameters of an old one,
 * one by one within about ten seconds. Until then they answer like this.
 */
const notYet = (r: IfsResponse) => !r.ok && /Cannot find EntitySet|has no function with parameters|MI_MODIFIED_ERROR/i.test(r.text);

/**
 * Run a just-saved report once. IFS wants all its parameters in the call, spelled
 * as in the SQL; an optional one may be empty, as when a user leaves it blank.
 */
async function testRun(s: IfsSession, id: string, sql: string, params: Record<string, string> = {}): Promise<string[]> {
  const given = new Map(Object.entries(params).map(([k, v]) => [k.replace(/^&/, "").toUpperCase(), v]));
  const asked = reportParameters(sql).map((p) => ({ ...p, value: given.get(p.name.toUpperCase()) }));
  const open = asked.filter((p) => p.value === undefined);
  const path = (value: (p: (typeof asked)[number]) => string) => `QuickReports.svc/QuickReport_${encodeURIComponent(id)}(${asked.map((p) => `${p.name}=${value(p)}`).join(",")})?$top=3`;
  const mandatory = open.filter((p) => p.mandatory).map((p) => p.name);
  if (mandatory.length) return [`Test run: not done, because the report needs a value for ${mandatory.join(", ")}. To test it, run it from Quick Reports or with ifs_read: ${path(() => "'...'")}`];

  const title = "Test run" + (open.length ? ` with ${open.map((p) => p.name).join(", ")} left empty` : "");
  const until = Date.now() + registering.waitMs;
  let r: IfsResponse;
  while (notYet((r = await call(s, { method: "GET", path: path((p) => (p.value === undefined ? "null" : keyLit(p.value))) })))) {
    if (Date.now() >= until) return [`${title}: IFS does not know the saved version of the report everywhere yet (${explain(r)}). It is saved - run it from Quick Reports in a moment.`];
    await sleep(registering.everyMs);
  }
  if (!r.ok) return [`${title} failed: ${explain(r)}`];
  const data = rows(r);
  if (!data.length) return [`${title}: the report runs and returned no rows.`];
  const keys = Object.keys(data[0]).filter((k) => !k.includes("@"));
  return [`${title} (first rows):`, ...table(data.map((d) => Object.fromEntries(keys.map((k) => [bareColumn(k), d[k]]))), keys.map(bareColumn))];
}

export const quickReport = tool({
  name: "ifs_quick_report",
  title: "List, show, create, change, publish or delete Quick Reports",
  description:
    "SQL Quick Reports in IFS. With search: list reports. With quick_report_id alone: show one (SQL, parameters, category). With title + sql: create one. With quick_report_id + sql/title/comments/category: change it (the dry run shows changed SQL lines). " +
    "publish: true runs IFS Publish; delete: true with quick_report_id deletes it. &NAME in the SQL becomes a parameter (&[M]NAME mandatory). Test new SQL with ifs_sql first. Changes are dry runs unless apply is true.",
  input: {
    env: envArg,
    search: z.string().optional().describe("List reports whose title contains this"),
    quick_report_id: z.string().optional(),
    title: z.string().max(50).optional().describe("Title users see (50 characters at most)"),
    sql: z.string().optional().describe("One SELECT or WITH statement"),
    comments: z.string().optional(),
    category: z.string().optional().describe("Report category id or name (existing)"),
    publish: z.boolean().optional(),
    delete: z.boolean().optional(),
    test_params: z.record(z.string(), z.string()).optional().describe("Parameter values for the test run after applying"),
    apply: applyArg,
  },
  annotations: REMOVES,
  requires: REQ,
  async run({ conns }, a) {
    const s = conns.session(a.env);
    const id = a.quick_report_id?.trim();
    if (id && !/^\d+$/.test(id)) return "quick_report_id is a number.";
    const changes = a.sql !== undefined || a.title !== undefined || a.comments !== undefined || a.category !== undefined || a.publish || a.delete;

    // ---- list
    if (!id && !a.sql) {
      const f = a.search ? `&${filterParam(`contains(tolower(Description),${lit(a.search.toLowerCase())})`)}` : "";
      const list = rows(await getOk(s, `${QRH}QuickReportSet?$select=QuickReportId,Description,QrType,CategoryId&$orderby=Description${f}&$top=100`)).filter((r) => !isHelperTitle(r.Description));
      if (!list.length) return `${where(s)} No Quick Reports${a.search ? ` with "${a.search}" in the title` : ""}.`;
      return capText([`${where(s)} ${list.length} Quick Report(s):`, ...table(list, ["QuickReportId", "Description", "QrType", "CategoryId"])].join("\n"));
    }

    let current: Record<string, unknown> | null = null;
    let etag: string | undefined;
    if (id) {
      const r = await call(s, { method: "GET", path: `${QRH}QuickReportSet(QuickReportId=${id})` });
      if (!r.ok) return `${where(s)} ${explain(r)}`;
      current = r.body as Record<string, unknown>;
      etag = (current["@odata.etag"] as string) || r.etag || undefined;
      if (isHelperTitle(current.Description)) return `${where(s)} Report ${id} is the connector's own SQL helper; it is not changed here.`;
    }

    // ---- show
    if (id && !changes) {
      const c = current!;
      const params = reportParameters(String(c.SqlExpression || ""));
      return capText(
        [
          `${where(s)} Quick Report ${id}: "${c.Description}" (${c.QrType}${c.CategoryId ? ", category " + c.CategoryId : ""})`,
          c.Comments ? "Comments: " + cell(c.Comments, 400) : "",
          params.length ? "Parameters: " + params.map((p) => p.name + (p.mandatory ? " (mandatory)" : "")).join(", ") : "Parameters: none",
          "SQL:",
          ...String(c.SqlExpression || "").split(/\r?\n/).map((l) => "  " + l),
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }

    // ---- create / change / publish / delete
    let sql: string | undefined;
    if (a.sql !== undefined) {
      sql = stripComments(a.sql);
      if (!isReadOnlyQuery(sql)) return "A Quick Report's SQL is one SELECT or WITH statement.";
    }
    if (!id && (!a.title || !sql)) return "To create a report give title and sql.";
    if (a.delete && (!id || a.sql || a.title || a.publish)) return "delete: true goes with quick_report_id only.";
    const refused = await preflight(s, { name: "ifs_quick_report", requires: REQ });
    if (refused) return refused;
    const cat = a.category ? await categoryId(s, a.category) : undefined;

    const plan = new ChangePlan(s, "ifs_quick_report", a.apply);
    let newId = id;
    try {
      if (a.delete) {
        plan.note(`Report ${id} "${current!.Description}" will be deleted for everyone.`);
        await plan.step(`delete report ${id}`, { method: "DELETE", path: `${QRH}QuickReportSet(QuickReportId=${id})`, headers: etag ? { "If-Match": etag } : undefined });
        return plan.report(`Deleted Quick Report ${id}`);
      }
      if (!id) {
        const params = reportParameters(sql!);
        if (params.length) plan.note("Users will be asked for: " + params.map((p) => p.name + (p.mandatory ? " (mandatory)" : "")).join(", "));
        const n = plan.nextNumber;
        const staged = await plan.step(`prepare report "${a.title}"`, {
          method: "POST",
          path: `${QRH}QuickReportVirtualSet`,
          body: { Description: a.title, QrType: "SQLStatement", SqlExpression: sql, Comments: a.comments ?? "", ...(cat ? { CategoryId: cat } : {}) },
        });
        const saved = await plan.step("save it (IFS checks the SQL here)", { method: "POST", path: `${QRH}SaveNewAction`, body: { Objkey: plan.objkey(staged, n) } });
        if (plan.applying) {
          newId = String((saved?.body as { value?: unknown })?.value ?? "");
          plan.note(`New report id: ${newId}`);
        }
      } else {
        const body: Record<string, unknown> = {};
        if (sql !== undefined) {
          sqlDiff(plan, String(current!.SqlExpression || ""), sql);
          body.SqlExpression = sql;
        }
        if (a.title !== undefined) {
          plan.note(`title: ${current!.Description} -> ${a.title}`);
          body.Description = a.title;
        }
        if (a.comments !== undefined) body.Comments = a.comments;
        if (cat !== undefined) {
          plan.note(`category: ${current!.CategoryId || "-"} -> ${cat}`);
          body.CategoryId = cat;
        }
        if (Object.keys(body).length) {
          await plan.step(`change report ${id}`, { method: "PATCH", path: `${QRH}QuickReportSet(QuickReportId=${id})`, body, headers: etag ? { "If-Match": etag } : undefined });
        }
      }
      if (a.publish) {
        await plan.step("publish it (every permission set that can read its views gets it)", {
          method: "POST",
          path: `${QRH}PublishAction`,
          body: { QuickReportId: plan.applying ? Number(newId) : `<report id>` },
        });
      }
    } catch (e) {
      if (e instanceof StopPlan) return plan.stoppedReport("Quick Report", "Show the report with quick_report_id to see where it stands.");
      throw e;
    }
    if (!plan.applying) return plan.report("");
    const tail = newId && sql ? ["", ...(await testRun(s, newId, sql, a.test_params))] : [];
    return plan.report(id ? `Changed Quick Report ${id}` : `Created Quick Report ${newId}`, tail);
  },
});

export const quickReportTools = [quickReport];

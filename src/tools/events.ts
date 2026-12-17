/**
 * Custom events and their Execute Online SQL actions.
 * The call order follows IFS's own New Custom Event and New Event Action assistants.
 */
import { z } from "zod";
import { tool, envArg, applyArg, READS, CHANGES, where, preflight, LU_NAME, DB_NAME } from "./common.js";
import { call, explain, filterParam, getOk, keyLit, lit, rows } from "../ifs/client.js";
import { ChangePlan, StopPlan } from "../core/plan.js";
import { capText, cell, fieldLines } from "../core/format.js";
import type { IfsSession } from "../auth/session.js";
import type { Requirement } from "../ifs/capabilities.js";

const EV = "CustomEventHandling.svc/";
const ACT = "EventActionHandling.svc/";
const EVENT_FIELDS = "EventLuName,EventId,EventDescription,EventEnable,EventTableName,NewRow,ModifyRow,RemoveRow";
const ACTION_FIELDS = "EventLuName,EventId,ActionNumber,FndEventActionType,ActionEnable,Description";

const eventKey = (lu: string, id: string) => `${EV}FndEvents(EventLuName=${keyLit(lu)},EventId=${keyLit(id)})`;
// EventActionHandling declares ActionNumber as text, so it is quoted in the key.
const actionKey = (lu: string, id: string, n: string) => `${ACT}FndEventActions(EventLuName=${keyLit(lu)},EventId=${keyLit(id)},ActionNumber=${keyLit(n)})`;
const yes = (v: unknown) => v === true || v === "TRUE" || v === "True";
const firesOn = (e: Record<string, unknown>) =>
  (["NewRow", "ModifyRow", "RemoveRow"] as const).filter((k) => yes(e[k])).map((k) => k.replace("Row", "").toLowerCase()).join("/") || "nothing";

const READ_REQ: Requirement[] = [
  { kind: "set", projection: "CustomEventHandling", set: "FndEvents", fields: EVENT_FIELDS.split(","), nav: "DictionarySysColumnsArray", navFields: ["ColumnName", "OldValue", "NewValue", "DataType"] },
  { kind: "set", projection: "EventActionHandling", set: "FndEventActions", fields: [...ACTION_FIELDS.split(","), "SqlStatement"] },
];

const CREATE_REQ: Requirement[] = [
  ...READ_REQ,
  { kind: "set", projection: "NewCustomEventAssistantHandling", set: "FndEvents", fields: EVENT_FIELDS.split(",") },
  { kind: "operation", projection: "NewCustomEventAssistantHandling", name: "SaveNewCustomEvent", params: ["Objkey"] },
  { kind: "operation", projection: "CustomEventHandling", name: "UpdateDetailsOnFndEventParameter", params: ["EventLuName", "EventId", "ColumnName", "OldValue", "NewValue", "DataType"] },
  { kind: "set", projection: "NewEventActionHandling", set: "NewEventActionVirtualSet", fields: ["EventLuName", "EventId", "FndEventActionType", "Description", "SqlStatement", "ActionEnable"] },
  { kind: "operation", projection: "NewEventActionHandling", name: "GetId", params: ["EventLuName", "EventId", "Objkey"] },
  { kind: "operation", projection: "NewEventActionHandling", name: "CreateNewEventAction", params: ["EventLuName", "EventId", "Objkey"] },
];

async function eventColumns(s: IfsSession, lu: string, id: string) {
  const r = await call(s, { method: "GET", path: `${eventKey(lu, id)}/DictionarySysColumnsArray?$select=ColumnName,OldValue,NewValue,DataType&$top=3000` });
  return r.ok ? rows(r) : null;
}

async function actionsOf(s: IfsSession, lu: string, id: string, withSql = false) {
  const r = await getOk(s, `${ACT}FndEventActions?$select=${ACTION_FIELDS}${withSql ? ",SqlStatement" : ""}&${filterParam(`EventLuName eq ${lit(lu)} and EventId eq ${lit(id)}`)}&$top=500`);
  return rows(r).sort((a, b) => Number(a.ActionNumber) - Number(b.ActionNumber));
}

export const events = tool({
  name: "ifs_events",
  title: "Show IFS custom events",
  description:
    "Custom and application events: with event, one event in full (table, when it fires, NEW/OLD parameters, each action with its SQL); with lu, every event on that LU with its actions; with search, events whose id, LU or description contains the text.",
  input: {
    env: envArg,
    event: z.string().optional().describe("Event id, e.g. C_ORDER_RELEASED"),
    lu: z.string().optional().describe("LU name, e.g. CustomerOrder"),
    search: z.string().optional(),
  },
  annotations: READS,
  requires: READ_REQ,
  async run({ conns }, a) {
    const s = conns.session(a.env);
    if (a.event) {
      let f = `EventId eq ${lit(a.event.toUpperCase())}`;
      if (a.lu) f += ` and EventLuName eq ${lit(a.lu)}`;
      const found = rows(await getOk(s, `${EV}FndEvents?${filterParam(f)}&$top=10`));
      if (!found.length) return `${where(s)} No event ${a.event}${a.lu ? " on " + a.lu : ""}.`;
      if (found.length > 1) return `${where(s)} ${a.event} exists on several LUs; give lu: ${found.map((e) => e.EventLuName).join(", ")}`;
      const e = found[0];
      const lu = String(e.EventLuName);
      const id = String(e.EventId);
      const out = [`${where(s)} Event ${lu}.${id}: ${yes(e.EventEnable) ? "enabled" : "DISABLED"}, fires on ${firesOn(e)} of ${e.EventTableName || "?"}`];
      out.push(...fieldLines(e, ["EventLuName", "EventId", "EventEnable", "NewRow", "ModifyRow", "RemoveRow", "EventTableName", "Objid", "Objversion", "Objkey"]));
      const cols = await eventColumns(s, lu, id);
      if (cols) {
        const pick = (k: string) => cols.filter((c) => c[k] === true).map((c) => c.ColumnName).join(", ") || "none";
        out.push(`Parameters: NEW ${pick("NewValue")}; OLD ${pick("OldValue")}   (used as &NEW:<COLUMN> / &OLD:<COLUMN> in actions)`);
      }
      const acts = await actionsOf(s, lu, id, true);
      out.push(`Actions (${acts.length}):`);
      for (const x of acts) {
        out.push(`- ${x.ActionNumber} ${x.FndEventActionType}: ${yes(x.ActionEnable) ? "enabled" : "DISABLED"}${x.Description ? " - " + x.Description : ""}`);
        if (x.SqlStatement) out.push("  SQL:", ...String(x.SqlStatement).split(/\r?\n/).map((l) => "    " + l));
      }
      return capText(out.join("\n"));
    }
    let f: string;
    if (a.lu) f = `EventLuName eq ${lit(a.lu)}`;
    else if (a.search) {
      const t = lit(a.search.toLowerCase());
      f = `contains(tolower(EventId),${t}) or contains(tolower(EventLuName),${t}) or contains(tolower(EventDescription),${t})`;
    } else return "Give event, lu or search.";
    const list = rows(await getOk(s, `${EV}FndEvents?$select=${EVENT_FIELDS}&${filterParam(f)}&$top=300`));
    if (!list.length) return `${where(s)} No events ${a.lu ? "on " + a.lu : `matching "${a.search}"`}.`;
    const out = [`${where(s)} ${list.length} event(s); pass event for parameters and action SQL:`];
    for (const e of list.sort((x, y) => `${x.EventLuName}.${x.EventId}`.localeCompare(`${y.EventLuName}.${y.EventId}`))) {
      out.push(`- ${e.EventLuName}.${e.EventId}: ${yes(e.EventEnable) ? "enabled" : "DISABLED"}, ${firesOn(e)} of ${e.EventTableName || "?"}${e.EventDescription ? " - " + cell(e.EventDescription, 90) : ""}`);
    }
    return capText(out.join("\n"));
  },
});

export const eventCreate = tool({
  name: "ifs_event_create",
  title: "Create a custom event (dry run first)",
  description:
    "Create a custom event with NEW/OLD parameters and an Execute Online SQL action, or add parameters / an action to an existing event. " +
    "Dry run unless apply is true. Check the table and its columns with ifs_describe first. The action is created disabled and enabled only at the end if asked.",
  input: {
    env: envArg,
    lu: z.string().describe("LU the event belongs to, e.g. CustomerOrder"),
    event_id: z.string().describe("Event id: capitals, digits and _ (32 at most), e.g. C_ORDER_RELEASED"),
    table: z.string().optional().describe("Table it fires on, e.g. CUSTOMER_ORDER_TAB (new events only)"),
    fire_on: z.array(z.enum(["new", "modify", "remove"])).optional().describe("When it fires (new events only)"),
    description: z.string().optional(),
    new_columns: z.array(z.string()).optional().describe("Columns available as &NEW:<COLUMN>"),
    old_columns: z.array(z.string()).optional().describe("Columns available as &OLD:<COLUMN>"),
    action_sql: z.string().optional().describe("PL/SQL block of an Execute Online SQL action to add"),
    action_description: z.string().optional(),
    enable_action: z.boolean().optional().describe("Enable the new action (default false: left disabled for review)"),
    apply: applyArg,
  },
  annotations: CHANGES,
  requires: CREATE_REQ,
  async run(ctx, a) {
    const s = ctx.conns.session(a.env);
    const lu = a.lu.trim();
    const id = a.event_id.trim().toUpperCase();
    if (!LU_NAME.test(lu)) return "lu must be an LU name such as CustomerOrder.";
    if (!/^[A-Z][A-Z0-9_]{0,31}$/.test(id)) return "event_id must be capitals, digits and _ (32 at most).";
    const newCols = (a.new_columns || []).map((c) => c.toUpperCase());
    const oldCols = (a.old_columns || []).map((c) => c.toUpperCase());
    if ([...newCols, ...oldCols].some((c) => !DB_NAME.test(c))) return "Column names must be plain database column names.";

    const existing = await call(s, { method: "GET", path: `${eventKey(lu, id)}?$select=${EVENT_FIELDS}` });
    if (!existing.ok && existing.status !== 404) return `${where(s)} Could not check whether the event exists: ${explain(existing)}`;
    const exists = existing.ok;
    const cur = (existing.body || {}) as Record<string, unknown>;
    if (!exists) {
      if (!a.table || !DB_NAME.test(a.table)) return "table is required for a new event (e.g. CUSTOMER_ORDER_TAB).";
      if (!a.fire_on?.length) return "fire_on is required for a new event: any of new, modify, remove.";
    } else if (a.table && String(cur.EventTableName || "").toUpperCase() !== a.table.toUpperCase()) {
      return `${where(s)} ${lu}.${id} already exists on ${cur.EventTableName}, not ${a.table}. Nothing changed.`;
    }
    if (exists && !a.action_sql && !newCols.length && !oldCols.length) return `${where(s)} ${lu}.${id} already exists; give columns or action_sql to add.`;

    const refused = await preflight(s, { name: "ifs_event_create", requires: CREATE_REQ });
    if (refused) return refused;
    const plan = new ChangePlan(s, "ifs_event_create", a.apply);
    plan.note(exists ? `Event ${lu}.${id} exists (${firesOn(cur)} of ${cur.EventTableName}); it is kept and only the items below are added.` : `Event ${lu}.${id} does not exist yet.`);
    try {
      if (!exists) {
        const n = plan.nextNumber;
        const staged = await plan.step("prepare the event", {
          method: "POST",
          path: "NewCustomEventAssistantHandling.svc/FndEvents",
          body: {
            EventLuName: lu,
            EventId: id,
            EventDescription: a.description || id,
            EventEnable: true,
            EventTableName: a.table!.toUpperCase(),
            NewRow: a.fire_on!.includes("new"),
            ModifyRow: a.fire_on!.includes("modify"),
            RemoveRow: a.fire_on!.includes("remove"),
          },
        });
        await plan.step("save the event", { method: "POST", path: "NewCustomEventAssistantHandling.svc/SaveNewCustomEvent", body: { Objkey: plan.objkey(staged, n) } });
      }
      const wanted = [...new Set([...newCols, ...oldCols])];
      if (wanted.length) {
        const cols = plan.applying || exists ? await eventColumns(s, lu, id) : null;
        const byName = new Map((cols || []).map((c) => [String(c.ColumnName).toUpperCase(), c]));
        for (const c of wanted) {
          const known = byName.get(c);
          if (cols && !known) {
            plan.note(`Column ${c} is not on the event's table.`);
            if (plan.applying) throw new StopPlan("unknown column");
            continue;
          }
          await plan.step(`parameter ${c}`, {
            method: "POST",
            path: `${EV}UpdateDetailsOnFndEventParameter`,
            body: {
              EventLuName: lu,
              EventId: id,
              ColumnName: c,
              OldValue: oldCols.includes(c) || yes(known?.OldValue),
              NewValue: newCols.includes(c) || yes(known?.NewValue),
              DataType: known ? known.DataType : "<read from the event's columns>",
            },
          });
        }
      }
      if (a.action_sql) {
        const before = plan.applying ? (await actionsOf(s, lu, id)).map((x) => String(x.ActionNumber)) : [];
        const n = plan.nextNumber;
        const staged = await plan.step("prepare the Execute Online SQL action (disabled)", {
          method: "POST",
          path: "NewEventActionHandling.svc/NewEventActionVirtualSet",
          body: { EventLuName: lu, EventId: id, FndEventActionType: "ExecuteOnlineSQL", Description: a.action_description || id, SqlStatement: a.action_sql, ActionEnable: false },
        });
        const ok = plan.objkey(staged, n);
        await plan.step("let IFS prepare the action's conditions (GetId)", { method: "POST", path: "NewEventActionHandling.svc/GetId", body: { EventLuName: lu, EventId: id, Objkey: ok } });
        await plan.step("create the action", { method: "POST", path: "NewEventActionHandling.svc/CreateNewEventAction", body: { EventLuName: lu, EventId: id, Objkey: ok } });
        let num = "<new action number>";
        if (plan.applying) {
          const fresh = (await actionsOf(s, lu, id)).map((x) => String(x.ActionNumber)).filter((x) => !before.includes(x));
          if (!fresh.length) {
            plan.note("The new action could not be found afterwards; check the event in IFS.");
            throw new StopPlan("action not found");
          }
          num = fresh.sort((x, y) => Number(y) - Number(x))[0];
        }
        await plan.step(`write the SQL${a.enable_action ? " and enable" : ""} action ${num}`, {
          method: "PATCH",
          path: plan.applying ? actionKey(lu, id, num) : `${ACT}FndEventActions(...ActionNumber='${num}')`,
          body: { SqlStatement: a.action_sql, ActionEnable: !!a.enable_action },
        });
      }
    } catch (e) {
      if (e instanceof StopPlan) return plan.stoppedReport(`Creating ${lu}.${id}`, "ifs_events shows what exists now.");
      throw e;
    }
    if (!plan.applying) return plan.report("");
    const after = await events.run(ctx, { env: a.env, lu, event: id });
    return plan.report(`Created/updated ${lu}.${id}`, ["", after]);
  },
});

export const eventActionUpdate = tool({
  name: "ifs_event_action_update",
  title: "Change an event action (dry run first)",
  description:
    "Change one event action: its Execute Online SQL, enabled flag or description. The dry run shows the SQL lines that change. Dry run unless apply is true.",
  input: {
    env: envArg,
    lu: z.string(),
    event_id: z.string(),
    action_number: z.string().describe("From ifs_events"),
    sql: z.string().optional().describe("The complete new SQL"),
    enabled: z.boolean().optional(),
    description: z.string().optional(),
    apply: applyArg,
  },
  annotations: CHANGES,
  requires: [READ_REQ[1]],
  async run({ conns }, a) {
    const s = conns.session(a.env);
    const lu = a.lu.trim();
    const id = a.event_id.trim().toUpperCase();
    const n = a.action_number.trim();
    if (!LU_NAME.test(lu) || !/^\d+$/.test(n)) return "Give lu, event_id and a numeric action_number (ifs_events lists them).";
    const curR = await call(s, { method: "GET", path: actionKey(lu, id, n) });
    if (!curR.ok) return `${where(s)} ${explain(curR)}`;
    const cur = (curR.body || {}) as Record<string, unknown>;
    const body: Record<string, unknown> = {};
    if (a.sql !== undefined) {
      if (cur.FndEventActionType !== "ExecuteOnlineSQL") return `${where(s)} Action ${n} is ${cur.FndEventActionType}, not Execute Online SQL.`;
      body.SqlStatement = a.sql;
    }
    if (a.enabled !== undefined) body.ActionEnable = a.enabled;
    if (a.description !== undefined) body.Description = a.description;
    if (!Object.keys(body).length) return "Give sql, enabled or description to change.";
    const refused = await preflight(s, { name: "ifs_event_action_update", requires: [READ_REQ[1]] });
    if (refused) return refused;
    const plan = new ChangePlan(s, "ifs_event_action_update", a.apply);
    plan.note(`Action ${n} of ${lu}.${id} (${cur.FndEventActionType}, ${yes(cur.ActionEnable) ? "enabled" : "disabled"}):`);
    if (body.SqlStatement !== undefined) sqlDiff(plan, String(cur.SqlStatement || ""), String(body.SqlStatement));
    if (body.ActionEnable !== undefined) plan.note(`enabled: ${yes(cur.ActionEnable) ? "yes" : "no"} -> ${body.ActionEnable ? "yes" : "no"}`);
    if (body.Description !== undefined) plan.note(`description: ${cur.Description || ""} -> ${body.Description}`);
    try {
      await plan.step("update the action", { method: "PATCH", path: actionKey(lu, id, n), body, headers: curR.etag ? { "If-Match": curR.etag } : undefined });
    } catch (e) {
      if (e instanceof StopPlan) return plan.stoppedReport(`Changing action ${n}`, "ifs_events shows the action now.");
      throw e;
    }
    return plan.report(`Changed action ${n} of ${lu}.${id}`);
  },
});

/** Show which lines of SQL change, leaving out the unchanged start and end. */
export function sqlDiff(plan: { note(t: string): void }, before: string, after: string): void {
  const o = before.split(/\r?\n/);
  const w = after.split(/\r?\n/);
  if (before === after) return plan.note("SQL unchanged.");
  let i = 0;
  while (i < o.length && i < w.length && o[i] === w[i]) i++;
  let j = 0;
  while (j < o.length - i && j < w.length - i && o[o.length - 1 - j] === w[w.length - 1 - j]) j++;
  plan.note(`SQL lines ${i + 1}-${o.length - j} of ${o.length} become ${w.length - i - j} line(s):`);
  for (const l of o.slice(i, o.length - j).slice(0, 40)) plan.note("  - " + l);
  for (const l of w.slice(i, w.length - j).slice(0, 40)) plan.note("  + " + l);
}

export const eventTools = [events, eventCreate, eventActionUpdate];

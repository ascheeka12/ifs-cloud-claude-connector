/**
 * Custom fields on standard entities (Entity Configuration, LuType CUSTOM_FIELD).
 * A new field becomes column CF$_<NAME> in the entity's _CFT table and _CFV view
 * once the entity's configuration is published.
 */
import { z } from "zod";
import { tool, envArg, applyArg, READS, CHANGES, where, preflight, LU_NAME } from "./common.js";
import { filterParam, getOk, keyLit, lit, rows } from "../ifs/client.js";
import { ChangePlan, StopPlan } from "../core/plan.js";
import { capText, fieldLines, table } from "../core/format.js";
import type { Requirement } from "../ifs/capabilities.js";

const EC = "EntityConfigHandling.svc/";
const yes = (v: unknown) => v === true || v === "TRUE" || v === "True";
const FORMATS = {
  STRING: ["UNFORMATTED", "UPPERCASE", "LOWERCASE"],
  NUMBER: ["NORMAL", "DECIMAL", "CURRENCY", "PERCENTAGE"],
  DATE: ["DATE", "DATETIME", "TIME"],
} as const;

const READ_REQ: Requirement[] = [
  { kind: "set", projection: "EntityConfigHandling", set: "CustomLusSet", fields: ["Lu", "LuType"] },
  { kind: "set", projection: "EntityConfigHandling", set: "CustomFieldAttributesSet", fields: ["Lu", "LuType", "AttributeName", "Prompt", "Used", "Published"] },
];
const PUBLISH_REQ: Requirement[] = [
  ...READ_REQ,
  { kind: "operation", projection: "EntityConfigHandling", name: "Approve", params: ["Lu", "LuType"] },
  { kind: "operation", projection: "EntityConfigHandling", name: "Publish", params: ["Lu", "LuType"] },
];
const CREATE_REQ: Requirement[] = [
  ...PUBLISH_REQ,
  {
    kind: "set",
    projection: "EntityConfigHandling",
    set: "CustomAttributesVirtuals",
    fields: ["Lu", "LuType", "AttributeName", "Prompt", "CustomAttributeType", "DataType", "DefaultValueType", "Insertable", "Updatable", "Queryable", "EnabledOnReports", "DataLength", "TextFormat"],
    bound: "CustomAttributesVirtual_CreateCustomAttributes",
  },
  { kind: "operation", projection: "EntityConfigHandling", name: "ApproveAttribute", params: ["Lu", "LuType", "AttributeName"] },
];

async function configurationOf(s: Parameters<typeof getOk>[0], lu: string) {
  return rows(await getOk(s, `${EC}CustomLusSet?${filterParam(`Lu eq ${lit(lu)}`)}&$top=5`)).find((r) => r.LuType === "CUSTOM_FIELD");
}

export const customFields = tool({
  name: "ifs_custom_fields",
  title: "Show an entity's custom fields",
  description:
    "Custom fields of an entity (LU): the configuration's state, and each field with prompt, type, length, approved (Used) and published; with attribute, every setting of one field.",
  input: { env: envArg, lu: z.string().describe("LU name, e.g. CustomerOrder"), attribute: z.string().optional().describe("Field name without CF$_") },
  annotations: READS,
  requires: READ_REQ,
  async run({ conns }, a) {
    const s = conns.session(a.env);
    const lu = a.lu.trim();
    if (!LU_NAME.test(lu)) return "lu must be an LU name such as CustomerOrder.";
    const cfg = await configurationOf(s, lu);
    let f = `Lu eq ${lit(lu)}`;
    if (a.attribute) f += ` and AttributeName eq ${lit(a.attribute.toUpperCase())}`;
    const attrs = rows(await getOk(s, `${EC}CustomFieldAttributesSet?${filterParam(f)}&$top=500`)).filter((r) => r.LuType === "CUSTOM_FIELD");
    const out = [`${where(s)} ${lu}`];
    out.push(
      cfg
        ? `  configuration: approved ${yes(cfg.UsedDb) ? "yes" : "no"}, in sync with the database ${yes(cfg.SynchronizedDb) ? "yes" : "no"}`
        : "  no custom field configuration yet (the first field creates it)",
    );
    if (!attrs.length) return out.concat(a.attribute ? `No custom field ${a.attribute} on ${lu}.` : `No custom fields on ${lu}.`).join("\n");
    if (a.attribute) {
      for (const x of attrs) out.push(`Field ${x.AttributeName} (column CF$_${x.AttributeName}):`, ...fieldLines(x, ["Lu", "LuType", "AttributeName", "Objid", "Objversion", "Objkey"]));
      return capText(out.join("\n"));
    }
    const cols = ["AttributeName", "Prompt", "CustomAttributeType", "DataType", "DataLength", "Used", "Published"].filter((c) => attrs.some((x) => x[c] != null && x[c] !== ""));
    out.push(`${attrs.length} custom field(s) (column CF$_<NAME>; Used = approved):`, ...table(attrs.sort((x, y) => String(x.AttributeName).localeCompare(String(y.AttributeName))), cols));
    return capText(out.join("\n"));
  },
});

export const customFieldCreate = tool({
  name: "ifs_custom_field_create",
  title: "Create a custom field (dry run first)",
  description:
    "Create a persistent custom field (text, number or date) on an entity, approve it, and optionally publish. Publishing regenerates the entity's custom-field table and view and also publishes every other approved change on that entity. " +
    "Dry run unless apply is true. Reference, enumeration and read-only fields are created in IFS itself.",
  input: {
    env: envArg,
    lu: z.string().describe("LU name, e.g. CustomerOrder"),
    attribute: z.string().describe("Field name without CF$_: capitals, digits and _ (26 at most)"),
    prompt: z.string().min(1).max(100).describe("Label users see"),
    data_type: z.enum(["STRING", "NUMBER", "DATE"]).optional().describe("Default STRING"),
    length: z.number().int().min(1).max(4000).optional().describe("STRING length (default 100)"),
    format: z.string().optional().describe("STRING: UNFORMATTED/UPPERCASE/LOWERCASE; NUMBER: NORMAL/DECIMAL/CURRENCY/PERCENTAGE; DATE: DATE/DATETIME/TIME"),
    on_reports: z.boolean().optional().describe("Available on reports"),
    publish: z.boolean().optional().describe("Publish the entity's custom fields after approving"),
    apply: applyArg,
  },
  annotations: CHANGES,
  requires: CREATE_REQ,
  async run(ctx, a) {
    const s = ctx.conns.session(a.env);
    const lu = a.lu.trim();
    const attr = a.attribute.trim().toUpperCase();
    const type = a.data_type || "STRING";
    if (!LU_NAME.test(lu)) return "lu must be an LU name such as CustomerOrder.";
    if (!/^[A-Z][A-Z0-9_]{0,25}$/.test(attr)) return "attribute must be capitals, digits and _ (26 at most), starting with a letter.";
    const fmt = (a.format || FORMATS[type][0]).toUpperCase();
    if (!(FORMATS[type] as readonly string[]).includes(fmt)) return `format for ${type} is one of ${FORMATS[type].join(", ")}.`;
    const exists = rows(await getOk(s, `${EC}CustomFieldAttributesSet?${filterParam(`Lu eq ${lit(lu)} and AttributeName eq ${lit(attr)}`)}&$top=2`));
    if (exists.length) return `${where(s)} ${lu} already has a custom field ${attr}. Nothing changed.`;
    const refused = await preflight(s, { name: "ifs_custom_field_create", requires: CREATE_REQ });
    if (refused) return refused;

    const body: Record<string, unknown> = {
      Lu: lu,
      LuType: "CUSTOM_FIELD",
      AttributeName: attr,
      Prompt: a.prompt,
      CustomAttributeType: "PERSISTENT_FIELD",
      DataType: type,
      DefaultValueType: "NO_DEFAULT_VALUE",
      AlternateKey: false,
      Insertable: true,
      Updatable: true,
      Queryable: true,
      Lov: false,
      Indexed: false,
      EnabledOnReports: !!a.on_reports,
      Private: false,
      Used: false,
      Published: false,
      Multiline: false,
      ClickableHyperlink: false,
      Swap: false,
    };
    if (type === "STRING") Object.assign(body, { DataLength: a.length ?? 100, TextFormat: fmt });
    if (type === "NUMBER") body.NumberFormat = fmt;
    if (type === "DATE") body.DateFormat = fmt;

    const plan = new ChangePlan(s, "ifs_custom_field_create", a.apply);
    plan.note(`${lu} has no custom field ${attr} yet. It will become column CF$_${attr}.`);
    const key = { Lu: lu, LuType: "CUSTOM_FIELD" };
    try {
      const n = plan.nextNumber;
      const staged = await plan.step("prepare the field", { method: "POST", path: `${EC}CustomAttributesVirtuals`, body });
      await plan.step("create it", {
        method: "POST",
        path: `${EC}CustomAttributesVirtuals(Objkey=${keyLit(plan.objkey(staged, n))})/IfsApp.EntityConfigHandling.CustomAttributesVirtual_CreateCustomAttributes`,
        body: {},
      });
      await plan.step("approve the field", { method: "POST", path: `${EC}ApproveAttribute`, body: { ...key, AttributeName: attr } });
      await plan.step(`approve ${lu}'s configuration`, { method: "POST", path: `${EC}Approve`, body: key });
      if (a.publish) await plan.step(`publish ${lu}'s custom fields (regenerates its _CFT table and _CFV view for everyone)`, { method: "POST", path: `${EC}Publish`, body: key });
      else plan.note("Not published: the column exists only after publishing (publish: true, or Publish in Entity Configuration).");
    } catch (e) {
      if (e instanceof StopPlan) return plan.stoppedReport(`Creating ${lu}.${attr}`, "ifs_custom_fields shows where it stands.");
      throw e;
    }
    if (!plan.applying) return plan.report("");
    return plan.report(`Created ${lu}.${attr}`, ["", await customFields.run(ctx, { env: a.env, lu, attribute: attr })]);
  },
});

export const customFieldsPublish = tool({
  name: "ifs_custom_fields_publish",
  title: "Publish an entity's custom fields (dry run first)",
  description:
    "Publish an entity's custom fields: approves its configuration if needed, then runs IFS Publish, which regenerates the custom-field table, views and package with every approved change on the entity - anyone's, not only yours. The dry run lists what is waiting. Dry run unless apply is true.",
  input: { env: envArg, lu: z.string().describe("LU name, e.g. CustomerOrder"), apply: applyArg },
  annotations: CHANGES,
  requires: PUBLISH_REQ,
  async run({ conns }, a) {
    const s = conns.session(a.env);
    const lu = a.lu.trim();
    if (!LU_NAME.test(lu)) return "lu must be an LU name such as CustomerOrder.";
    const cfg = await configurationOf(s, lu);
    if (!cfg) return `${where(s)} ${lu} has no custom fields; nothing to publish.`;
    const attrs = rows(await getOk(s, `${EC}CustomFieldAttributesSet?$select=Lu,LuType,AttributeName,Used,Published&${filterParam(`Lu eq ${lit(lu)}`)}&$top=500`)).filter((r) => r.LuType === "CUSTOM_FIELD");
    const waiting = attrs.filter((r) => yes(r.Used) && !yes(r.Published)).map((r) => r.AttributeName);
    const leaving = attrs.filter((r) => !yes(r.Used) && yes(r.Published)).map((r) => r.AttributeName);
    if (!waiting.length && !leaving.length && yes(cfg.SynchronizedDb)) return `${where(s)} ${lu}'s custom fields are already published as approved.`;
    const refused = await preflight(s, { name: "ifs_custom_fields_publish", requires: PUBLISH_REQ });
    if (refused) return refused;
    const plan = new ChangePlan(s, "ifs_custom_fields_publish", a.apply);
    plan.note(`Approved but not published: ${waiting.join(", ") || "none"}${leaving.length ? `; disapproved, will leave the views: ${leaving.join(", ")}` : ""}.`);
    plan.note(`Publishing regenerates ${lu}'s custom-field objects for everyone, including other people's approved changes.`);
    const key = { Lu: lu, LuType: "CUSTOM_FIELD" };
    try {
      if (!yes(cfg.UsedDb)) await plan.step(`approve ${lu}'s configuration`, { method: "POST", path: `${EC}Approve`, body: key });
      await plan.step(`publish ${lu}'s custom fields`, { method: "POST", path: `${EC}Publish`, body: key });
    } catch (e) {
      if (e instanceof StopPlan) return plan.stoppedReport(`Publishing ${lu}`, "ifs_custom_fields shows where it stands.");
      throw e;
    }
    return plan.report(`Published ${lu}'s custom fields`);
  },
});

export const customFieldTools = [customFields, customFieldCreate, customFieldsPublish];

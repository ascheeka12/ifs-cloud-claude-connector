/**
 * "Will this work on this environment?"
 *
 * Every tool declares what it depends on: projection entity sets and their
 * fields, actions and their parameters, and database views it reads through
 * SQL. Before a write runs, and in ifs_check, those requirements are checked
 * against the environment's own $metadata (CSDL JSON) and data dictionary, so
 * a release difference is reported before anything is changed.
 */
import type { IfsSession } from "../auth/session.js";
import { call } from "./client.js";
import { probeSql } from "./sql.js";

export type Requirement =
  | { kind: "set"; projection: string; set: string; fields?: string[]; nav?: string; navFields?: string[]; bound?: string }
  | { kind: "operation"; projection: string; name: string; params?: string[] }
  | { kind: "view"; view: string; columns: string[] }
  | { kind: "sql" };

export interface Csdl {
  sets: Record<string, string>; // entity set -> entity type
  types: Record<string, { fields: Set<string>; navs: Record<string, string> }>;
  operations: Record<string, string[]>; // action/function import -> parameter names
  bound: Record<string, Set<string>>; // entity type -> bound action names
}

const lastPart = (t: unknown) => String(t || "").replace(/^Collection\((.*)\)$/, "$1").split(".").pop() || "";

/** Read the parts of an OData CSDL JSON document that requirements refer to. */
export function readCsdl(doc: Record<string, unknown>): Csdl {
  const out: Csdl = { sets: {}, types: {}, operations: {}, bound: {} };
  const overloads: Record<string, { $IsBound?: boolean; $Parameter?: { $Name: string; $Type: string }[] }[]> = {};
  for (const [ns, schema] of Object.entries(doc || {})) {
    if (ns.startsWith("$") || !schema || typeof schema !== "object") continue;
    for (const [name, def] of Object.entries(schema as Record<string, unknown>)) {
      if (Array.isArray(def)) {
        overloads[name] = def;
        overloads[ns + "." + name] = def;
        continue;
      }
      const d = def as Record<string, unknown>;
      if (!d || typeof d !== "object") continue;
      if (d.$Kind === "EntityType" || d.$Kind === "ComplexType") {
        const t = { fields: new Set<string>(), navs: {} as Record<string, string> };
        for (const [p, pv] of Object.entries(d)) {
          if (p.startsWith("$")) continue;
          const pd = pv as Record<string, unknown>;
          if (pd?.$Kind === "NavigationProperty") t.navs[p] = lastPart(pd.$Type);
          else t.fields.add(p);
        }
        out.types[name] = t;
      } else if (d.$Kind === "EntityContainer") {
        for (const [m, mv] of Object.entries(d)) {
          if (m.startsWith("$") || !mv) continue;
          const md = mv as Record<string, unknown>;
          const target = (md.$Action || md.$Function) as string | undefined;
          if (target) out.operations[m] = [target];
          else if (md.$Type) out.sets[m] = lastPart(md.$Type);
        }
      }
    }
  }
  for (const [m, [target]] of Object.entries(out.operations)) {
    const defs = overloads[target] || overloads[lastPart(target)] || [];
    out.operations[m] = [...new Set(defs.flatMap((o) => (o.$Parameter || []).map((p) => p.$Name)))];
  }
  for (const [name, defs] of Object.entries(overloads)) {
    if (name.includes(".")) continue;
    for (const o of defs) {
      if (!o.$IsBound || !o.$Parameter?.length) continue;
      const t = lastPart(o.$Parameter[0].$Type);
      (out.bound[t] ??= new Set()).add(name);
    }
  }
  return out;
}

/** What a requirement misses in a projection's CSDL; empty when satisfied. */
export function missingIn(req: Requirement, csdl: Csdl): string[] {
  if (req.kind === "operation") {
    const params = csdl.operations[req.name];
    if (!params) return [`${req.projection}: ${req.name} is not there`];
    return (req.params || []).filter((p) => !params.includes(p)).map((p) => `${req.projection}: ${req.name} has no parameter ${p}`);
  }
  if (req.kind !== "set") return [];
  const typeName = csdl.sets[req.set];
  if (!typeName) return [`${req.projection}: entity set ${req.set} is not there`];
  const type = csdl.types[typeName];
  if (!type) return [`${req.projection}: the type of ${req.set} is not described`];
  const out = (req.fields || []).filter((f) => !type.fields.has(f)).map((f) => `${req.projection}: ${req.set} has no field ${f}`);
  if (req.nav) {
    const target = csdl.types[type.navs[req.nav]];
    if (!target) out.push(`${req.projection}: ${req.set} has no navigation ${req.nav}`);
    else out.push(...(req.navFields || []).filter((f) => !target.fields.has(f)).map((f) => `${req.projection}: ${req.set}/${req.nav} has no field ${f}`));
  }
  if (req.bound && !csdl.bound[typeName]?.has(req.bound)) out.push(`${req.projection}: ${req.set} has no action ${req.bound}`);
  return out;
}

interface CapCache {
  csdl: Record<string, Csdl | { error: string }>;
  sql: Record<string, string | null>;
}

export interface Problem {
  what: string;
  notGranted: boolean;
}

/** Check requirements against the environment; results are cached for the session. */
export async function checkRequirements(s: IfsSession, reqs: Requirement[], fresh = false): Promise<Problem[]> {
  if (fresh || !s.state.caps) s.state.caps = { csdl: {}, sql: {} } satisfies CapCache;
  const cache = s.state.caps as CapCache;
  const problems: Problem[] = [];
  for (const req of reqs) {
    if (req.kind === "set" || req.kind === "operation") {
      if (!(req.projection in cache.csdl)) {
        const r = await call(s, { method: "GET", path: `${req.projection}.svc/$metadata` });
        cache.csdl[req.projection] =
          r.ok && r.body && typeof r.body === "object"
            ? readCsdl(r.body as Record<string, unknown>)
            : {
                error:
                  r.status === 403
                    ? `you are not granted projection ${req.projection}`
                    : r.status === 404
                      ? `projection ${req.projection} does not exist on this release`
                      : `the description of ${req.projection} could not be read (HTTP ${r.status})`,
              };
      }
      const c = cache.csdl[req.projection];
      if ("error" in c) problems.push({ what: c.error, notGranted: c.error.startsWith("you are not granted") });
      else for (const m of missingIn(req, c)) problems.push({ what: m, notGranted: false });
    } else {
      const sql = req.kind === "sql" ? "SELECT 1 AS ok FROM dual" : `SELECT ${req.columns.join(", ")} FROM ${req.view} WHERE 1 = 0`;
      const key = req.kind === "sql" ? "*" : `${req.view}(${req.columns.join(",")})`;
      if (!(key in cache.sql)) cache.sql[key] = await probeSql(s, sql);
      const why = cache.sql[key];
      if (why) problems.push({ what: req.kind === "sql" ? `read-only SQL cannot run: ${why}` : `view ${req.view}: ${why}`, notGranted: false });
    }
  }
  // Report each distinct problem once.
  const seen = new Set<string>();
  return problems.filter((p) => !seen.has(p.what) && !!seen.add(p.what));
}

/**
 * A tiny simulated IFS Cloud host for tests: gateway challenge, OpenID
 * discovery, token endpoint and whatever projection routes a test adds.
 */
import { Connections } from "../src/ifs/client.js";
import { MemoryVault } from "../src/auth/vault.js";
import { resolveEntry, type LoadedConfig } from "../src/core/config.js";
import type { Requirement } from "../src/ifs/capabilities.js";

export const HOST = "acme-uat.ifs.cloud";
export const ORIGIN = "https://" + HOST;
export const ISSUER = ORIGIN + "/auth/realms/acmeuat";

export function jwt(claims: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "none" })}.${enc(claims)}.sig`;
}

export interface Seen {
  method: string;
  path: string;
  body?: unknown;
  headers: Record<string, string>;
}

type Handler = (req: Seen) => { status?: number; body?: unknown; headers?: Record<string, string> } | undefined;

export class FakeIfs {
  seen: Seen[] = [];
  routes: { method: string; match: RegExp; handle: Handler }[] = [];
  tokenCalls = 0;

  on(method: string, match: RegExp, handle: Handler) {
    this.routes.unshift({ method, match, handle });
    return this;
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init?.method || "GET").toUpperCase();
    const headers = Object.fromEntries(Object.entries((init?.headers as Record<string, string>) || {}));
    const path = decodeURIComponent(url.pathname) + (url.search ? decodeURIComponent(url.search) : "");
    const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
      new Response(status === 204 ? null : typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...extra } });

    if (url.origin !== ORIGIN) throw new Error("fake IFS: unexpected host " + url.origin);
    if (path === "/main/ifsapplications/projection/v1/" && !headers.Authorization) {
      return new Response("", { status: 401, headers: { "www-authenticate": `Bearer realm="x", authorization_uri="${ORIGIN}/auth/realms/acmeuat/protocol/openid-connect/auth"` } });
    }
    if (path === "/auth/realms/acmeuat/.well-known/openid-configuration") {
      return json(200, { issuer: ISSUER, authorization_endpoint: ISSUER + "/protocol/openid-connect/auth", token_endpoint: ISSUER + "/protocol/openid-connect/token" });
    }
    if (path.endsWith("/protocol/openid-connect/token")) {
      this.tokenCalls++;
      const now = Math.floor(Date.now() / 1000);
      return json(200, { access_token: jwt({ iss: ISSUER, azp: "CLAUDE_CONNECTOR", exp: now + 300, preferred_username: "JANE" }), refresh_token: "r" + this.tokenCalls, expires_in: 300 });
    }
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const rel = path.replace("/main/ifsapplications/projection/v1/", "");
    const seen: Seen = { method, path: rel, body, headers };
    this.seen.push(seen);
    for (const r of this.routes) {
      if (r.method === method && r.match.test(rel)) {
        const out = r.handle(seen);
        if (out) return json(out.status ?? 200, out.body ?? {}, out.headers);
      }
    }
    return json(404, { error: { code: "NOT_FOUND", message: "no fake route for " + method + " " + rel } });
  };

  /** Describe the projections in $metadata so that a tool finds everything it requires. */
  offers(requirements: Requirement[] = []) {
    const docs: Record<string, Record<string, Record<string, unknown>>> = {};
    for (const q of requirements) {
      if (q.kind !== "set" && q.kind !== "operation") continue;
      const ns = "IfsApp." + q.projection;
      const doc = (docs[q.projection] ??= { Container: { $Kind: "EntityContainer" } });
      if (q.kind === "operation") {
        doc.Container[q.name] = { $Action: `${ns}.${q.name}` };
        (doc as Record<string, unknown>)[q.name] = [{ $Kind: "Action", $Parameter: (q.params || []).map(($Name) => ({ $Name, $Type: "Edm.String" })) }];
        continue;
      }
      const type = (name: string, fields: string[] = []) => Object.assign((doc[name] ??= { $Kind: "EntityType" }), Object.fromEntries(fields.map((f) => [f, {}])));
      doc.Container[q.set] = { $Collection: true, $Type: `${ns}.${q.set}Type` };
      Object.assign(type(q.set + "Type", q.fields), q.nav ? { [q.nav]: { $Kind: "NavigationProperty", $Type: `${ns}.${q.nav}Type` } } : {});
      if (q.nav) type(q.nav + "Type", q.navFields);
      if (q.bound) (doc as Record<string, unknown>)[q.bound] = [{ $Kind: "Action", $IsBound: true, $Parameter: [{ $Name: q.set, $Type: `${ns}.${q.set}Type` }] }];
    }
    return this.on("GET", /^\w+\.svc\/\$metadata/, (r) => {
      const name = r.path.split(".svc")[0];
      return docs[name] && { body: { $Version: "4.01", ["IfsApp." + name]: docs[name] } };
    });
  }

  /** A refresh token already "remembered", so no browser sign-in is needed. */
  connections(entry: Record<string, unknown> = {}): Connections {
    const env = resolveEntry("UAT", { host: HOST, ...entry });
    if (typeof env === "string") throw new Error(env);
    const config: LoadedConfig = { environments: { UAT: env }, problems: [], file: null };
    const vault = new MemoryVault();
    void vault.save("UAT", { host: HOST, clientId: env.clientId, refreshToken: "remembered", user: "JANE", savedAt: Date.now() });
    return new Connections(config, { fetch: this.fetch as typeof fetch, vault, openBrowser: () => true });
  }
}

export interface FakeTable {
  columns: string[];
  rows: unknown[][] | ((params: Record<string, string>) => unknown[][]);
}

/**
 * The SQL helper Quick Report, behaving as a live IFS does: one stored SQL text,
 * answers that may lag behind it, a function whose parameters are the &NAMEs of
 * the served SQL, a lock while another app saves, OBJID/OBJKEY/OBJVERSION left
 * out of the rows, and results in pages.
 */
export class FakeQuickReports {
  id = 42;
  exists = true;
  /** The SQL text stored in the report, and the one its projection still answers with. */
  sql = "";
  served = "";
  /** Every accepted save, and when it came. */
  saves: { sql: string; at: number }[] = [];
  created: Record<string, unknown>[] = [];
  /** The next saves whose SQL is not served, and the next saves that find the report locked. */
  lag = 0;
  locked = 0;
  lockHits = 0;
  /** The next reads answered by a server that still expects another query's parameters. */
  unaware = 0;
  pageSize = Infinity;
  /** Rows of a page come in reverse order. */
  shuffle = false;
  /** An Oracle message when IFS does not accept this SQL. */
  refuse?: (sql: string) => string | false;
  /** Runs before every read with its number, e.g. to save another app's SQL in between. */
  beforeRead?: (n: number) => void;
  private reads = 0;

  /** answers: [text that identifies the statement, its result]. */
  constructor(
    ifs: FakeIfs,
    private answers: [string, FakeTable][],
    opts: Partial<Pick<FakeQuickReports, "sql" | "served" | "lag" | "locked" | "unaware" | "pageSize" | "shuffle" | "refuse" | "beforeRead">> = {},
  ) {
    Object.assign(this, opts);
    const dbError = (message: string) => ({ status: 500, body: { error: { code: "DATABASE_ERROR", message: "Database error occurred.", details: [{ message }] } } });
    const mine = (path: string) => this.exists && path.includes(`(QuickReportId=${this.id})`);
    ifs.on("GET", /^QuickReportHandling\.svc\/QuickReportSet\?/, () => ({
      body: { value: this.exists ? [{ QuickReportId: this.id, Description: "Claude Connector SQL JANE", QrType: "SQLStatement" }] : [] },
    }));
    ifs.on("GET", /^QuickReportHandling\.svc\/QuickReportSet\(/, (r) => (mine(r.path) ? { body: { SqlExpression: this.sql, DataTypesAttr: this.derived(this.sql) } } : undefined));
    ifs.on("POST", /^QuickReportHandling\.svc\/QuickReportVirtualSet$/, (r) => {
      this.created.push(r.body as Record<string, unknown>);
      return { body: { Objkey: "NEW" } };
    });
    ifs.on("POST", /^QuickReportHandling\.svc\/SaveNewAction$/, () => {
      this.id++;
      this.exists = true;
      return { body: { value: this.id } };
    });
    ifs.on("PATCH", /^QuickReportHandling\.svc\/QuickReportSet\(/, (r) => {
      if (!mine(r.path)) return undefined;
      if (this.locked > 0) {
        this.locked--;
        this.lockHits++;
        return dbError("ORA-20113: QuickReport.FND_LOCKED: The Quick Report is currently locked by another user.");
      }
      const sql = (r.body as { SqlExpression: string }).SqlExpression;
      const why = this.refuse?.(sql);
      if (why) return dbError(why);
      this.save(sql);
      return { body: { DataTypesAttr: this.derived(sql) } };
    });
    ifs.on("GET", /^QuickReports\.svc\/QuickReport_\d+\(/, (r) => {
      if (!this.exists || !r.path.includes(`QuickReport_${this.id}(`)) return undefined;
      this.beforeRead?.(++this.reads);
      const [, args, query] = /\((.*)\)\?(.*)$/.exec(r.path)!;
      const params = Object.fromEntries([...args.matchAll(/(\w+)='((?:[^']|'')*)'/g)].map((m) => [m[1], m[2].replace(/''/g, "'")]));
      const names = [...new Set([...this.served.matchAll(/&(?![\s%']|$)(\w*)/g)].map((m) => m[1]))];
      if (names.sort().join() !== Object.keys(params).sort().join() || this.unaware > 0) {
        this.unaware--;
        return { status: 400, body: { error: { code: "REQUEST_ERROR", message: "Malformed Request.", details: [{ message: `The function import 'QuickReport_${this.id}' has no function with parameters '[${Object.keys(params)}]'.` }] } } };
      }
      const all = this.result(this.served, params).slice(0, Number(/\$top=(\d+)/.exec(query)![1]));
      const from = Number(/\$skiptoken=(\d+)/.exec(query)?.[1] ?? 0);
      const page = all.slice(from, from + this.pageSize);
      if (this.shuffle) page.reverse();
      const next = from + this.pageSize < all.length ? { "@odata.nextLink": `${ORIGIN}/main/ifsapplications/projection/v1/QuickReports.svc/QuickReport_${this.id}(${args})?$top=${/\$top=(\d+)/.exec(query)![1]}&$skiptoken=${from + this.pageSize}` } : {};
      return { body: { value: page, ...next } };
    });
  }

  /** Store SQL in the report, as the connector or another app that shares it does. */
  save(sql: string) {
    this.sql = sql;
    this.saves.push({ sql, at: Date.now() });
    if (this.lag > 0) this.lag--;
    else this.served = sql;
  }

  private table(sql: string): FakeTable & { mark?: string } {
    const only = /^SELECT 1 AS (\w+) FROM dual$/.exec(sql)?.[1];
    if (only) return { columns: [], rows: [[]], mark: only };
    const hit = this.answers.find(([text]) => sql.includes(text));
    return { ...(hit?.[1] ?? { columns: ["OLD"], rows: [[1]] }), mark: /ROWNUM AS (\w+)/.exec(sql)?.[1] };
  }

  private derived(sql: string): string {
    const t = this.table(sql);
    return "!QUICK_REPORT\n" + [...t.columns, ...(t.mark ? [t.mark] : [])].map((c) => `$${c}=STRING\n`).join("");
  }

  private result(sql: string, params: Record<string, string>): Record<string, unknown>[] {
    const t = this.table(sql);
    const columns = [...t.columns, ...(t.mark ? [t.mark] : [])];
    const limit = Number(/ROWNUM <= (\d+)\) q/.exec(sql)?.[1] ?? Infinity);
    let data = (typeof t.rows === "function" ? t.rows(params) : t.rows).slice(0, limit).map((r, i) => [...r, ...(t.mark ? [i + 1] : [])]);
    if (t.mark && !data.length) data = [columns.map(() => null)]; // the outer join's row
    return data.map((r) => Object.fromEntries(r.map((v, i) => [`C${i + 1}_${columns[i].replace(/[^A-Za-z0-9_]/g, "_")}`, v] as const).filter((_, i) => !/^OBJ(ID|KEY|VERSION)$/.test(columns[i]))));
  }
}

export interface FakeEvent {
  EventLuName: string;
  EventId: string;
  EventDescription: string;
  EventEnable: boolean;
  EventTableName: string;
  NewRow: boolean;
  ModifyRow: boolean;
  RemoveRow: boolean;
}
interface FakeAction {
  EventLuName: string;
  EventId: string;
  ActionNumber: string;
  FndEventActionType: string;
  ActionEnable: boolean;
  Description: string;
  SqlStatement: string;
}

/**
 * Custom events as a live IFS keeps them: an event is on while one of its actions
 * is. Whenever an action is added or switched, IFS removes and writes the event's
 * triggers, and it names them after the event's id alone.
 */
export class FakeEvents {
  events: FakeEvent[] = [];
  actions: FakeAction[] = [];
  /** Trigger name -> the LU whose event wrote it, and its status in the database. */
  triggers = new Map<string, { lu: string; status: string }>();
  /** The status new triggers get; null when they get lost. */
  outcome: string | null = "VALID";
  /** The HTTP status of the list of events, to simulate one that cannot be read. */
  listStatus = 200;

  constructor(ifs: FakeIfs) {
    const staged = new Map<string, Record<string, unknown>>();
    const stage = (body: unknown) => {
      const Objkey = "K" + (staged.size + 1);
      staged.set(Objkey, body as Record<string, unknown>);
      return { body: { Objkey } };
    };
    const refuse = (status: number, message: string) => ({ status, body: { error: { code: "DATABASE_ERROR", message: "Database error occurred.", details: [{ message }] } } });
    const quoted = (path: string) => Object.fromEntries([...path.matchAll(/(\w+)(?:=| eq )'([^']*)'/g)].map((m) => [m[1], m[2]]));
    const fits = (path: string) => (x: object) => Object.entries(quoted(path)).every(([k, v]) => String((x as Record<string, unknown>)[k]) === v);
    ifs.on("GET", /^CustomEventHandling\.svc\/FndEvents\?/, (r) => (this.listStatus === 200 ? { body: { value: this.events.filter(fits(r.path)) } } : refuse(this.listStatus, "No access.")));
    ifs.on("GET", /^CustomEventHandling\.svc\/FndEvents\(.*\/DictionarySysColumnsArray/, () => ({
      body: { value: ["ORDER_NO", "NOTE"].map((ColumnName) => ({ ColumnName, OldValue: false, NewValue: false, DataType: "String" })) },
    }));
    ifs.on("POST", /^CustomEventHandling\.svc\/UpdateDetailsOnFndEventParameter$/, () => ({ body: {} }));
    ifs.on("POST", /^NewCustomEventAssistantHandling\.svc\/FndEvents$/, (r) => stage(r.body));
    ifs.on("POST", /^NewCustomEventAssistantHandling\.svc\/SaveNewCustomEvent$/, (r) => {
      this.events.push({ ...(staged.get((r.body as { Objkey: string }).Objkey) as unknown as FakeEvent), EventEnable: false });
      return { body: {} };
    });
    ifs.on("POST", /^NewEventActionHandling\.svc\/NewEventActionVirtualSet$/, (r) => stage(r.body));
    ifs.on("POST", /^NewEventActionHandling\.svc\/GetId$/, () => ({ body: {} }));
    ifs.on("POST", /^NewEventActionHandling\.svc\/CreateNewEventAction$/, (r) => {
      const a = staged.get((r.body as { Objkey: string }).Objkey) as unknown as FakeAction;
      this.actions.push({ ...a, ActionNumber: String(this.actions.filter((x) => x.EventLuName === a.EventLuName && x.EventId === a.EventId).length) });
      this.refresh(a.EventLuName, a.EventId);
      return { body: {} };
    });
    ifs.on("GET", /^EventActionHandling\.svc\/FndEventActions\?/, (r) => ({ body: { value: this.actions.filter(fits(r.path)) } }));
    ifs.on("GET", /^EventActionHandling\.svc\/FndEventActions\(/, (r) => {
      const a = this.actions.find(fits(r.path));
      return a && { body: { "@odata.etag": 'W/"1"', ...a } };
    });
    ifs.on("PATCH", /^EventActionHandling\.svc\/FndEventActions\(/, (r) => {
      const a = this.actions.find(fits(r.path))!;
      const before = { ...a };
      Object.assign(a, r.body);
      if (a.ActionEnable !== before.ActionEnable && !this.refresh(a.EventLuName, a.EventId)) {
        Object.assign(a, before);
        return refuse(500, "ORA-06502: PL/SQL: numeric or value error: character string buffer too small");
      }
      return { body: a };
    });
  }

  /** An event that exists already, with one action. */
  add(lu: string, id: string, fires: ("NewRow" | "ModifyRow" | "RemoveRow")[], on = true): FakeEvent {
    const e: FakeEvent = { EventLuName: lu, EventId: id, EventDescription: id, EventEnable: false, EventTableName: lu.toUpperCase() + "_TAB", NewRow: false, ModifyRow: false, RemoveRow: false };
    for (const k of fires) e[k] = true;
    this.events.push(e);
    this.actions.push({ EventLuName: lu, EventId: id, ActionNumber: "0", FndEventActionType: "ExecuteOnlineSQL", ActionEnable: on, Description: "old", SqlStatement: "BEGIN NULL; END;" });
    this.refresh(lu, id);
    return e;
  }

  /** What IFS does when an action of the event was added or switched; false when a trigger name is too long. */
  private refresh(lu: string, id: string): boolean {
    const e = this.events.find((x) => x.EventLuName === lu && x.EventId === id)!;
    const names = ([["NewRow", "_EVI"], ["ModifyRow", "_EVU"], ["RemoveRow", "_EVD"]] as const).filter(([k]) => e[k]).map(([, end]) => id + end);
    const on = this.actions.some((a) => a.EventLuName === lu && a.EventId === id && a.ActionEnable);
    if (on && names.some((n) => n.length > 30)) return false;
    e.EventEnable = on;
    for (const n of names) {
      this.triggers.delete(n);
      if (on && this.outcome) this.triggers.set(n, { lu, status: this.outcome });
    }
    return true;
  }
}

type Field = Record<string, unknown> & { Lu: string; AttributeName: string; Used: boolean; Published: boolean };

/**
 * Entity Configuration as a live IFS keeps it: the first field of an LU creates the
 * configuration, and only when IFS is told a type of the LU other than Utility does it
 * write the name of the custom-field table there. Publishing needs that name. The last
 * field takes the configuration with it.
 */
export class FakeFields {
  units: Record<string, { LogicalUnitType: string; Excluded?: string; RowkeyInEntity?: string }> = {
    SalesOrder: { LogicalUnitType: "EntityWithState" },
    SalesTools: { LogicalUnitType: "Utility" },
    SalesSecret: { LogicalUnitType: "Entity", Excluded: "TRUE" },
    SalesTotal: { LogicalUnitType: "Entity", RowkeyInEntity: "FALSE" },
  };
  configs = new Map<string, { table: string | null; used: boolean; published: boolean; inSync: boolean }>();
  fields: Field[] = [];
  private draft?: Record<string, unknown>;

  constructor(private ifs: FakeIfs) {
    const refused = (message: string) => ({ status: 500, body: { error: { code: "DATABASE_ERROR", message: "Database error occurred.", details: [{ message }] } } });
    const luIn = (path: string) => /Lu eq '(\w+)'/.exec(path)?.[1] ?? "";
    const svc = (rest: string) => new RegExp("^EntityConfigHandling\\.svc/" + rest);
    ifs.on("GET", svc("CustomLusSet\\?"), (r) => {
      const lu = luIn(r.path);
      const c = this.configs.get(lu);
      const unit = this.units[lu];
      return { body: { value: unit ? [{ Lu: lu, LuType: "CUSTOM_FIELD", Excluded: "FALSE", RowkeyInEntity: "TRUE", ...unit, UsedDb: !!c?.used, PublishedDb: !!c?.published, SynchronizedDb: !!c?.inSync, CountAttributes: this.of(lu).length }] : [] } };
    });
    ifs.on("GET", svc("CustomFieldAttributesSet\\?"), (r) => {
      const name = /AttributeName eq '(\w+)'/.exec(r.path)?.[1];
      return { body: { value: this.of(luIn(r.path)).filter((x) => !name || x.AttributeName === name) } };
    });
    const keyed = (path: string) => this.field(/Lu='(\w+)'/.exec(path)![1], /AttributeName='(\w+)'/.exec(path)![1]);
    ifs.on("GET", svc("CustomFieldAttributesSet\\("), (r) => {
      const x = keyed(r.path);
      return x && { body: { "@odata.etag": `W/"${x.AttributeName}"`, ...x } };
    });
    ifs.on("DELETE", svc("CustomFieldAttributesSet\\("), (r) => {
      const x = keyed(r.path);
      if (!x) return undefined;
      if (x.Published) return refused("ORA-20105: CustomFieldAttributes.REM_UNDEPLOY: The attribute is deployed into the database.");
      this.fields = this.fields.filter((y) => y !== x);
      if (!this.of(x.Lu).length) this.configs.delete(x.Lu);
      return { status: 204, body: "" };
    });
    ifs.on("POST", svc("CustomAttributesVirtuals$"), (r) => {
      this.draft = r.body as Record<string, unknown>;
      return { status: 201, body: { Objkey: "DRAFT" } };
    });
    ifs.on("POST", svc("CustomAttributesVirtuals\\(Objkey='DRAFT'\\)/"), () => {
      this.create(this.draft as { Lu: string; AttributeName: string });
      return { body: {} };
    });
    ifs.on("POST", svc("ApproveAttribute$"), (r) => {
      const b = r.body as { Lu: string; AttributeName: string };
      this.field(b.Lu, b.AttributeName)!.Used = true;
      return { body: {} };
    });
    ifs.on("POST", svc("Approve$"), (r) => {
      this.configs.get((r.body as { Lu: string }).Lu)!.used = true;
      return { body: {} };
    });
    ifs.on("POST", svc("Publish$"), (r) => {
      const lu = (r.body as { Lu: string }).Lu;
      const c = this.configs.get(lu)!;
      if (!c.table) return refused(`ORA-20105: CustomObjSys.BASE_TABLE_NOT_FOUND: The Logical Unit "${lu}" does not have a registered Base Table and cannot be used.`);
      Object.assign(c, { published: true, inSync: true });
      for (const x of this.of(lu)) x.Published = x.Used;
      return { body: {} };
    });
  }

  of = (lu: string) => this.fields.filter((x) => x.Lu === lu);
  field = (lu: string, name: string) => this.of(lu).find((x) => x.AttributeName === name);

  create(b: Record<string, unknown> & { Lu: string; AttributeName: string }, approved = false) {
    const named = b.LogicalUnitType && b.LogicalUnitType !== "Utility";
    if (!this.configs.has(b.Lu)) this.configs.set(b.Lu, { table: named ? b.Lu.replace(/(?<=[a-z])(?=[A-Z])/g, "_").toUpperCase() + "_CFT" : null, used: approved, published: false, inSync: false });
    this.configs.get(b.Lu)!.inSync = false;
    const { LogicalUnitType: _, ...rest } = b;
    this.fields.push({ AddedToPackage: null, ApplicationPackage: null, ...rest, LuType: "CUSTOM_FIELD", Used: approved, Published: false });
  }

  /** What the view CUSTOM_FIELDS answers for the LU in the SQL that was sent last. */
  tableOf(): unknown[][] {
    const sql = this.ifs.seen.filter((x) => x.method === "PATCH" && x.path.startsWith("QuickReportHandling")).map((x) => (x.body as { SqlExpression: string }).SqlExpression).at(-1) ?? "";
    const c = this.configs.get(/lu = '(\w+)'/.exec(sql)?.[1] ?? "");
    return c ? [[c.table]] : [];
  }
}

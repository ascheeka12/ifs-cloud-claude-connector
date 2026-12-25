/**
 * A tiny simulated IFS Cloud host for tests: gateway challenge, OpenID
 * discovery, token endpoint and whatever projection routes a test adds.
 */
import { Connections } from "../src/ifs/client.js";
import { MemoryVault } from "../src/auth/vault.js";
import { resolveEntry, type LoadedConfig } from "../src/core/config.js";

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
      new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...extra } });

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

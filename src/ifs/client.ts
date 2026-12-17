/**
 * HTTP calls to an IFS Cloud environment, as the signed-in user.
 *
 * Only two bases are reachable, both on the environment's own host:
 *  - projections:  /main/ifsapplications/projection/v1/
 *  - lobby:        /main/ifsapplications/web/server/lobby/page/
 * A path from the model is checked so the bearer token can never leave the host.
 */
import type { LoadedConfig, Environment } from "../core/config.js";
import { IfsSession, PROJECTION_ROOT, systemBrowser, type SessionDeps } from "../auth/session.js";
import { defaultVault } from "../auth/vault.js";

export const BASES = {
  projection: PROJECTION_ROOT,
  lobby: "/main/ifsapplications/web/server/lobby/page/",
} as const;
export type Base = keyof typeof BASES;

export interface IfsRequest {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  base?: Base;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface IfsResponse {
  ok: boolean;
  status: number;
  body: unknown;
  text: string;
  ms: number;
  method: string;
  path: string;
  base: Base;
  etag: string | null;
}

const TIMEOUT_MS = 90_000;
export const CALLER_HEADERS = new Set(["if-match", "if-none-match", "x-ifs-content-disposition"]);

/** Holds one session per configured environment. */
export class Connections {
  private sessions = new Map<string, IfsSession>();
  readonly deps: SessionDeps;

  constructor(
    readonly config: LoadedConfig,
    deps?: Partial<SessionDeps>,
  ) {
    this.deps = {
      fetch: (input, init) => fetch(input, init),
      openBrowser: systemBrowser,
      now: () => Date.now(),
      vault: defaultVault(),
      firstWaitMs: 30_000,
      laterWaitMs: 120_000,
      listenMs: 10 * 60_000,
      ...deps,
    };
  }

  names(): string[] {
    return Object.keys(this.config.environments);
  }

  /** Resolve a name (any case); with one environment the name may be left out. */
  environment(name?: string): Environment {
    const names = this.names();
    if (!names.length) {
      const extra = this.config.problems.length ? " Problems: " + this.config.problems.join(" ") : "";
      throw new Error("No IFS environment is configured. Run ifs_setup_help for the steps." + extra);
    }
    if (!name) {
      if (names.length === 1) return this.config.environments[names[0]];
      throw new Error(`Several environments are configured (${names.join(", ")}). Say which one to use.`);
    }
    const hit = names.find((n) => n.toLowerCase() === String(name).toLowerCase());
    if (!hit) throw new Error(`No environment called ${name}. Configured: ${names.join(", ")}.`);
    return this.config.environments[hit];
  }

  session(name?: string): IfsSession {
    const env = this.environment(name);
    let s = this.sessions.get(env.name);
    if (!s) {
      s = new IfsSession(env, this.deps);
      this.sessions.set(env.name, s);
    }
    return s;
  }

  existing(name: string): IfsSession | undefined {
    return this.sessions.get(name);
  }
}

/** Reject anything that is not a plain relative path under the chosen base. */
export function checkPath(path: string): string {
  if (/^\s*\/\//.test(String(path ?? ""))) throw new Error(`"${path}" looks like a link to another host; give a relative path.`);
  const p = String(path ?? "").trim().replace(/^\/+/, "");
  if (!p) throw new Error("Give a path such as CustomerHandling.svc/CustomerSet.");
  if (/^[a-z][a-z0-9+.-]*:/i.test(p) || p.startsWith("/") || p.includes("\\") || /[\u0000-\u001f\u007f]/.test(p)) {
    throw new Error(`"${path}" is not a relative path. Give it as <Projection>.svc/<EntitySet>?..., without a host.`);
  }
  if (/(^|\/)\.\.?(\/|$|\?)/.test(p) || /%2e%2e|%2f/i.test(p.split("?")[0])) throw new Error(`"${path}" may not contain . or .. segments.`);
  if (p.startsWith("@")) throw new Error(`"${path}" is not a relative path.`);
  return p;
}

/**
 * IFS answers MI_MODIFIED_ERROR (often as HTTP 503) while it rebuilds a projection's
 * cached metadata, e.g. right after a Quick Report is saved. It clears within seconds,
 * so such calls are repeated after these pauses. Tests may shorten them.
 */
export const staleRetry = { delaysMs: [1000, 2000, 3000, 4000] };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isStaleMetadata(body: unknown, text: string): boolean {
  const code = (body as { error?: { code?: string } })?.error?.code;
  return code === "MI_MODIFIED_ERROR" || /MI_MODIFIED_ERROR/.test(text || "");
}

export async function call(session: IfsSession, req: IfsRequest): Promise<IfsResponse> {
  const method = (req.method || "GET").toUpperCase() as NonNullable<IfsRequest["method"]>;
  const base: Base = req.base || "projection";
  const path = checkPath(req.path);
  const url = new URL(session.env.origin + BASES[base] + path);
  if (url.origin !== session.env.origin) throw new Error("That path would leave the IFS host; refused.");

  let staleTries = 0;
  let renewed = false;
  const attempt = async (): Promise<IfsResponse> => {
    const token = await session.accessToken();
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers || {})) if (CALLER_HEADERS.has(k.toLowerCase())) headers[k] = v;
    headers.Authorization = "Bearer " + token;
    headers.Accept = "application/json";
    if (/^(PATCH|PUT|DELETE)$/.test(method) && !Object.keys(headers).some((k) => k.toLowerCase() === "if-match")) headers["If-Match"] = "*";
    const init: RequestInit = { method, headers, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) };
    if (req.body !== undefined && method !== "GET") {
      init.body = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
      headers["Content-Type"] = "application/json";
    }
    const started = Date.now();
    let res: Response;
    try {
      res = await session.httpFetch(url.toString(), init);
    } catch (e) {
      const err = e as Error & { cause?: { message?: string } };
      const why = err.name === "TimeoutError" ? `no answer within ${TIMEOUT_MS / 1000} s` : err.cause?.message || err.message;
      throw new Error(`${method} ${shortPath(base, path)} on ${session.env.host} failed: ${why}.`);
    }
    const text = await res.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    const out: IfsResponse = { ok: res.ok, status: res.status, body, text, ms: Date.now() - started, method, path, base, etag: res.headers.get("etag") };
    if (!res.ok) {
      if (isStaleMetadata(body, text) && staleTries < staleRetry.delaysMs.length) {
        await sleep(staleRetry.delaysMs[staleTries++]);
        return attempt();
      }
      if (res.status === 401 && !renewed) {
        renewed = true;
        session.expire();
        return attempt();
      }
    }
    return out;
  };
  return attempt();
}

export function shortPath(base: Base, path: string): string {
  return (base === "lobby" ? "lobby/" : "") + path.split("?")[0];
}

const projectionOf = (path: string) => /^([A-Za-z0-9_]+)\.svc/.exec(path)?.[1] ?? "";

/** A readable explanation of a failed call, with the likely fix. */
export function explain(r: IfsResponse): string {
  let msg = "";
  const err = (r.body as { error?: { code?: string; message?: unknown; details?: { message?: string }[] } })?.error;
  const html = /^\s*<(!doctype|html)/i.test(r.text || "");
  if (err) {
    const m = err.message as { value?: string } | string | undefined;
    msg = (typeof m === "object" ? m?.value : m) || err.code || "";
    const details = (err.details || []).map((d) => d.message).filter(Boolean);
    if (details.length) msg += " | " + details.join(" | ");
    if (err.code && !msg.includes(err.code)) msg = `${err.code}: ${msg}`;
  } else if (html) {
    msg = "the IFS gateway answered with a web page instead of IFS data (not a permission problem in IFS itself)";
  } else {
    msg = String(r.text || "").slice(0, 400);
  }
  let hint = "";
  if (r.status === 403 && !html) {
    const p = r.base === "projection" ? projectionOf(r.path) : "";
    hint = p
      ? ` Your IFS user is not granted projection ${p}; ask your IFS administrator for a permission set that grants it.`
      : " Your IFS user lacks the permission for this (Lobby Designer access, or for SQL data sources the LOBBY DATASOURCE DESIGNER privilege).";
  } else if (r.status === 401) {
    hint = " The sign-in was not accepted; run ifs_sign_in with again: true.";
  } else if (r.status === 404 && r.base === "projection") {
    hint = " Check the projection and entity set names (ifs_find_screen finds the projection behind a screen).";
  }
  return `HTTP ${r.status} on ${r.method} ${shortPath(r.base, r.path)}${msg ? ": " + msg : ""}.${hint}`;
}

// ---- OData helpers -------------------------------------------------------

/** A quoted OData string literal. */
export const lit = (v: unknown) => "'" + String(v ?? "").replace(/'/g, "''") + "'";
/** A value inside a key predicate, URL-encoded. */
export const keyLit = (v: unknown) => "'" + encodeURIComponent(String(v ?? "").replace(/'/g, "''")) + "'";
export const filterParam = (expr: string) => "$filter=" + encodeURIComponent(expr);

export function rows(r: IfsResponse | null | undefined): Record<string, unknown>[] {
  const v = (r?.body as { value?: unknown })?.value;
  return Array.isArray(v) ? (v as Record<string, unknown>[]) : [];
}

/** GET that throws a readable error on failure. */
export async function getOk(session: IfsSession, path: string, base: Base = "projection"): Promise<IfsResponse> {
  const r = await call(session, { method: "GET", path, base });
  if (!r.ok) throw new Error(explain(r));
  return r;
}

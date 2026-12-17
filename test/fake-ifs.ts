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

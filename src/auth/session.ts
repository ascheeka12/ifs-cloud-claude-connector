/**
 * Signing in to one IFS Cloud environment as the person using the AI app (Claude, Codex or any MCP client).
 *
 * Flow: OAuth 2.0 authorization code with PKCE against the environment's own
 * IFS IAM (Keycloak) realm, using a public IAM client (no secret). The browser
 * shows IFS's normal sign-in page, so Microsoft/Entra ID single sign-on works
 * exactly as it does for the IFS web client. The redirect lands on a listener
 * bound to 127.0.0.1 that runs only while a sign-in is open.
 */
import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import type { Environment } from "../core/config.js";
import type { Vault } from "./vault.js";

export const PROJECTION_ROOT = "/main/ifsapplications/projection/v1/";
const CALLBACK_PATH = "/signed-in";
const DEFAULT_SCOPE = "openid microprofile-jwt";

export interface SessionDeps {
  fetch: typeof fetch;
  openBrowser: (url: string) => boolean;
  now: () => number;
  vault: Vault;
  /** How long the tool call that opens a sign-in waits for it (ms). */
  firstWaitMs: number;
  /** How long a later call waits for a sign-in that is still open (ms). */
  laterWaitMs: number;
  /** How long the loopback listener stays up for a slow sign-in (ms). */
  listenMs: number;
}

export interface Identity {
  issuer: string;
  realm: string;
  authorizeUrl: string;
  tokenUrl: string;
  endSessionUrl?: string;
}

interface Tokens {
  access: string;
  refresh: string | null;
  expiresAt: number;
  issuedAt: number;
  user: string;
}

interface PendingSignIn {
  url: string;
  done: Promise<void>;
  askedBefore: boolean;
}

export class SignInPending extends Error {
  constructor(public readonly url: string, envName: string) {
    super(
      `Waiting for you to finish signing in to ${envName} in your browser. ` +
        `Complete the sign-in there, then ask again. If no browser window opened, open: ${url}`,
    );
  }
}

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function readJwt(token: string): Record<string, unknown> | null {
  try {
    const part = token.split(".")[1];
    return JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  } catch {
    return null;
  }
}

/** Renew ahead of expiry: 10% of the token's lifetime, between 5 and 30 seconds. */
export function renewMargin(issuedAt: number, expiresAt: number): number {
  return Math.max(5_000, Math.min(30_000, (expiresAt - issuedAt) * 0.1));
}

export function systemBrowser(url: string): boolean {
  // Pass the URL as an argument, never through a shell, so '&' stays part of it.
  const [cmd, args] =
    process.platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    spawn(cmd, args as string[], { detached: true, stdio: "ignore" }).unref();
    return true;
  } catch {
    return false;
  }
}

export function redirectUri(port: number): string {
  return `http://127.0.0.1:${port}${CALLBACK_PATH}`;
}

export class IfsSession {
  private identity: Identity | null = null;
  private tokens: Tokens | null = null;
  private pending: PendingSignIn | null = null;
  private restored = false;
  /** Per-session scratch state other modules may keep (SQL helper id, metadata cache...). */
  readonly state: Record<string, unknown> = {};

  constructor(
    readonly env: Environment,
    private readonly deps: SessionDeps,
  ) {}

  get user(): string | null {
    return this.tokens?.user ?? null;
  }
  get expiresAt(): number | null {
    return this.tokens?.expiresAt ?? null;
  }
  get canRenew(): boolean {
    return !!this.tokens?.refresh;
  }
  get signInOpen(): boolean {
    return !!this.pending;
  }

  /** The HTTP function this session uses (replaceable in tests). */
  httpFetch(url: string, init?: RequestInit): Promise<Response> {
    return this.deps.fetch(url, init);
  }

  /** Find the realm from the gateway's own challenge, then confirm it via OIDC discovery. */
  async discover(): Promise<Identity> {
    if (this.identity) return this.identity;
    const { origin, host } = this.env;
    let realm = this.env.realm;
    if (!realm) {
      let res: Response;
      try {
        res = await this.deps.fetch(origin + PROJECTION_ROOT, { redirect: "manual" });
      } catch (e) {
        throw new Error(`Cannot reach ${host}: ${errorCause(e)}.`);
      }
      const challenge = res.headers.get("www-authenticate") || "";
      const m = /\/realms\/([A-Za-z0-9._-]+)/.exec(challenge);
      if (!m) {
        throw new Error(
          `${host} did not say which sign-in realm it uses (HTTP ${res.status}). Add "realm" to the ${this.env.name} entry in config.json.`,
        );
      }
      realm = m[1];
    }
    for (const base of ["/auth/realms/", "/realms/"]) {
      const issuer = origin + base + realm;
      let doc: Record<string, string>;
      try {
        const r = await this.deps.fetch(issuer + "/.well-known/openid-configuration");
        if (!r.ok) continue;
        doc = (await r.json()) as Record<string, string>;
      } catch {
        continue;
      }
      if (doc.issuer !== issuer) continue;
      for (const k of ["authorization_endpoint", "token_endpoint"]) {
        if (!sameOrigin(doc[k], origin)) throw new Error(`The sign-in configuration of ${host} points ${k} to another site; refusing it.`);
      }
      this.identity = {
        issuer,
        realm,
        authorizeUrl: doc.authorization_endpoint,
        tokenUrl: doc.token_endpoint,
        endSessionUrl: sameOrigin(doc.end_session_endpoint, origin) ? doc.end_session_endpoint : undefined,
      };
      return this.identity;
    }
    throw new Error(`Realm ${realm} on ${host} has no OpenID configuration under /auth/realms or /realms.`);
  }

  /** A valid access token: cached, renewed, restored from a remembered sign-in, or a new sign-in. */
  async accessToken(): Promise<string> {
    const now = this.deps.now();
    const t = this.tokens;
    if (t && now < t.expiresAt - renewMargin(t.issuedAt, t.expiresAt)) return t.access;
    if (t?.refresh) {
      try {
        await this.renew(t.refresh);
        return this.tokens!.access;
      } catch {
        this.tokens = null;
      }
    }
    if (!this.restored) {
      this.restored = true;
      const saved = await this.deps.vault.load(this.env.name);
      if (saved && saved.host === this.env.host && saved.clientId === this.env.clientId) {
        try {
          await this.renew(saved.refreshToken);
          return this.tokens!.access;
        } catch {
          await this.deps.vault.forget(this.env.name);
        }
      }
    }
    await this.signIn();
    return this.tokens!.access;
  }

  /** Force the next call to renew (used after a 401). */
  expire(): void {
    if (this.tokens) this.tokens.expiresAt = 0;
  }

  async signOut(): Promise<void> {
    this.tokens = null;
    this.restored = true;
    await this.deps.vault.forget(this.env.name);
  }

  private async renew(refreshToken: string): Promise<void> {
    const id = await this.discover();
    const r = await this.deps.fetch(id.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: this.env.clientId }).toString(),
    });
    if (!r.ok) throw new Error(`Token renewal refused (HTTP ${r.status}).`);
    await this.accept((await r.json()) as Record<string, unknown>, refreshToken);
  }

  private async accept(json: Record<string, unknown>, previousRefresh: string | null): Promise<void> {
    const access = typeof json.access_token === "string" ? json.access_token : "";
    if (!access) throw new Error("The sign-in answer had no access token.");
    const claims = readJwt(access) || {};
    const id = this.identity;
    if (id && claims.iss && claims.iss !== id.issuer) throw new Error(`The token comes from ${claims.iss}, not ${id.issuer}.`);
    if (claims.azp && String(claims.azp).toLowerCase() !== this.env.clientId.toLowerCase()) {
      throw new Error(`The token was issued to client ${claims.azp}, not ${this.env.clientId}.`);
    }
    const now = this.deps.now();
    const expiresAt = typeof claims.exp === "number" ? claims.exp * 1000 : now + (Number(json.expires_in) || 300) * 1000;
    const refresh = typeof json.refresh_token === "string" ? json.refresh_token : previousRefresh;
    const user = String(claims.preferred_username || claims.upn || claims.email || claims.sub || "unknown");
    this.tokens = { access, refresh, expiresAt, issuedAt: now, user };
    if (refresh) {
      await this.deps.vault.save(this.env.name, { host: this.env.host, clientId: this.env.clientId, refreshToken: refresh, user, savedAt: now });
    }
  }

  /**
   * Open (or keep waiting for) a browser sign-in. The call that opens it waits
   * firstWaitMs; if the person has not finished by then it throws
   * SignInPending with the URL, and the next call picks the same sign-in up.
   */
  async signIn(): Promise<void> {
    const id = await this.discover();
    if (!this.pending) this.pending = this.startSignIn(id);
    const p = this.pending;
    const wait = p.askedBefore ? this.deps.laterWaitMs : this.deps.firstWaitMs;
    p.askedBefore = true;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), wait)));
    try {
      const outcome = await Promise.race([p.done.then(() => "done" as const), timeout]);
      if (outcome === "timeout") throw new SignInPending(p.url, this.env.name);
    } finally {
      clearTimeout(timer);
    }
  }

  private startSignIn(id: Identity): PendingSignIn {
    const verifier = b64url(crypto.randomBytes(32));
    const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
    const state = b64url(crypto.randomBytes(16));
    const redirect = redirectUri(this.env.port);
    const auth = new URL(id.authorizeUrl);
    auth.searchParams.set("client_id", this.env.clientId);
    auth.searchParams.set("response_type", "code");
    auth.searchParams.set("redirect_uri", redirect);
    auth.searchParams.set("scope", this.env.scope || DEFAULT_SCOPE);
    auth.searchParams.set("code_challenge", challenge);
    auth.searchParams.set("code_challenge_method", "S256");
    auth.searchParams.set("state", state);
    const entry: PendingSignIn = { url: auth.toString(), askedBefore: false, done: Promise.resolve() };

    entry.done = new Promise<void>((resolve, reject) => {
      let finished = false;
      const server = http.createServer(async (req, res) => {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        if (u.pathname !== CALLBACK_PATH) {
          res.writeHead(404).end();
          return;
        }
        if (u.searchParams.get("state") !== state) {
          page(res, false, "This answer does not belong to the sign-in that was started.");
          return;
        }
        if (finished) {
          page(res, !!this.tokens, this.tokens ? `Already signed in as ${this.tokens.user}.` : "This sign-in has ended. Ask your AI app to sign in again.");
          return;
        }
        const error = u.searchParams.get("error");
        if (error) {
          const text = `${error}: ${u.searchParams.get("error_description") || ""}`.trim();
          page(res, false, "Sign-in failed: " + text);
          end(new Error(`Sign-in to ${this.env.name} failed: ${text}` + (/redirect/i.test(text) ? ` Is ${redirect} a redirect URI of IAM client ${this.env.clientId}?` : "")));
          return;
        }
        const code = u.searchParams.get("code");
        if (!code) {
          page(res, false, "Sign-in failed: no authorization code came back.");
          end(new Error(`Sign-in to ${this.env.name} returned no authorization code.`));
          return;
        }
        try {
          const r = await this.deps.fetch(id.tokenUrl, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "authorization_code",
              code,
              redirect_uri: redirect,
              client_id: this.env.clientId,
              code_verifier: verifier,
            }).toString(),
          });
          const text = await r.text();
          if (!r.ok) throw new Error(`Token exchange failed (HTTP ${r.status}): ${text.slice(0, 300)}`);
          await this.accept(JSON.parse(text), null);
          page(res, true, `Signed in to ${this.env.name} as ${this.tokens!.user}.`);
          end(null);
        } catch (e) {
          page(res, false, "Sign-in failed: " + (e as Error).message);
          end(e as Error);
        }
      });
      const life = setTimeout(() => end(new Error(`The sign-in to ${this.env.name} was not finished within ${Math.round(this.deps.listenMs / 60000)} minutes.`)), this.deps.listenMs);
      life.unref?.();
      const end = (err: Error | null) => {
        if (finished) return;
        finished = true;
        clearTimeout(life);
        this.pending = null;
        // Keep answering a reload of the result page for a short while.
        const linger = setTimeout(() => server.close(), 60_000);
        linger.unref?.();
        server.unref();
        if (err) reject(err);
        else resolve();
      };
      server.on("error", (e: NodeJS.ErrnoException) =>
        end(
          new Error(
            e.code === "EADDRINUSE"
              ? `Port ${this.env.port} is already in use (another sign-in, or another program). Close it, or set "port" for ${this.env.name} and add that redirect URI to the IAM client.`
              : `Cannot listen on 127.0.0.1:${this.env.port}: ${e.message}`,
          ),
        ),
      );
      // The listener alone must not keep the process alive (stdio does that).
      server.unref();
      server.listen(this.env.port, "127.0.0.1", () => this.deps.openBrowser(entry.url));
    });
    entry.done.catch(() => undefined); // nobody may be waiting when it fails
    return entry;
  }
}

function sameOrigin(url: string | undefined, origin: string): boolean {
  try {
    return !!url && new URL(url).origin === origin;
  } catch {
    return false;
  }
}

function errorCause(e: unknown): string {
  const err = e as { cause?: { message?: string }; message?: string };
  return err?.cause?.message || err?.message || String(e);
}

function page(res: http.ServerResponse, ok: boolean, message: string) {
  const safe = message.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  res.writeHead(ok ? 200 : 400, { "Content-Type": "text/html; charset=utf-8" });
  res.end(
    `<!doctype html><meta charset="utf-8"><title>IFS Cloud Claude Connector</title>` +
      `<body style="font:16px system-ui,Segoe UI,sans-serif;max-width:560px;margin:64px auto;color:#222">` +
      `<h2 style="color:${ok ? "#1a7f37" : "#b42318"}">${ok ? "Signed in" : "Not signed in"}</h2><p>${safe}</p>` +
      `<p style="color:#666">You can close this tab and return to your AI app.</p></body>`,
  );
}

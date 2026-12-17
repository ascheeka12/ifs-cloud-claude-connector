import { z } from "zod";
import { tool, envArg, READS, LOCAL, where, type Tool } from "./common.js";
import { redirectUri } from "../auth/session.js";
import { configFile } from "../core/config.js";
import { auditFile } from "../core/audit.js";
import { hhmm } from "../core/format.js";
import { PRODUCT, homeDir } from "../core/paths.js";
import { checkRequirements } from "../ifs/capabilities.js";
import { runQuery } from "../ifs/sql.js";

export const environments = tool({
  name: "ifs_environments",
  title: "IFS environments",
  description:
    "List the configured IFS Cloud environments: host, kind (UAT, CFG, PROD...), whether writes are allowed, and whether you are signed in (as whom, until when).",
  input: {},
  annotations: LOCAL,
  async run({ conns }) {
    const names = conns.names();
    const out: string[] = [];
    if (!names.length) out.push("No IFS environment is configured yet. Run ifs_setup_help for the steps.");
    else out.push("Configured IFS environments:");
    for (const n of names) {
      const e = conns.config.environments[n];
      const s = conns.existing(n);
      const mode = e.readOnly ? (e.production ? "production, read only" : "read only") : "reads and confirmed writes";
      const state = s?.user
        ? `signed in as ${s.user}, token until ${hhmm(s.expiresAt || 0)}${s.canRenew ? " (renews automatically)" : ""}`
        : s?.signInOpen
          ? "sign-in open in the browser"
          : "not signed in yet (the first call opens the IFS sign-in)";
      out.push(`  ${n}  ${e.host}  [${e.label}; ${mode}; SQL ${e.sqlHelper ? "on" : "off"}]  ${state}`);
    }
    for (const p of conns.config.problems) out.push("  Not used: " + p);
    out.push(`Settings file: ${conns.config.file || configFile() + " (not created yet)"}`);
    return out.join("\n");
  },
});

export const setupHelp = tool({
  name: "ifs_setup_help",
  title: "How to set up an IFS environment",
  description:
    "Step-by-step setup for a new IFS environment: the settings entry, and the IAM client an IFS administrator creates once per environment. Use when nothing is configured or a sign-in fails.",
  input: { env: envArg },
  annotations: LOCAL,
  async run({ conns }, a) {
    let name = "UAT";
    let host = "<company>-uat.ifs.cloud";
    let clientId: string = PRODUCT.clientId;
    let port: number = PRODUCT.port;
    try {
      const e = conns.environment(a.env);
      ({ name, host, clientId, port } = e);
    } catch {
      /* not configured yet: show defaults */
    }
    const client = {
      ClientId: clientId,
      Description: `${PRODUCT.display} (local, public PKCE client)`,
      Enabled: true,
      Type: "CustomClient",
      PublicClient: true,
      ServiceAccountsEnabled: false,
      DirectAccessGrantsEnabled: false,
      RedirectUris: redirectUri(port),
    };
    return [
      `Setting up ${PRODUCT.display} for an IFS environment (once per environment):`,
      "",
      "1. Add the environment to the settings file",
      `   ${configFile()}`,
      `   { "environments": { "${name}": { "host": "${host}" } } }`,
      '   Optional: "readOnly": true keeps every change a dry run there; "sqlHelper": false turns off read-only SQL.',
      "   Production hosts (<company>.ifs.cloud) are refused unless the entry sets \"allowProduction\": true, and are then read only.",
      "   In Claude Desktop you can instead fill in the extension's IFS environments setting; in Codex or another MCP client, set IFS_ENVIRONMENTS.",
      "",
      "2. An IFS administrator creates a public IAM client (no secret):",
      "   Solution Manager > Access Control > Identity and Access Manager > IAM Clients > New:",
      `   Client ID ${client.ClientId}; Enabled; Public Client: yes; Service Accounts: no; Direct Access Grants: no;`,
      `   Redirect URI: ${client.RedirectUris}`,
      "   Or with one REST call: POST IdentityAndAccessHandling.svc/CreateClient with body",
      "   " + JSON.stringify({ ClientStruct: client }),
      "   One client serves every user of the connector on that environment; each user still gets only their own IFS permissions.",
      "",
      "3. Ask your AI app anything about IFS (or run ifs_sign_in). Your browser opens the normal IFS sign-in -",
      "   with Microsoft single sign-on it is usually one click - and the tab confirms when you are signed in.",
      "",
      `If port ${port} is taken on this PC, set "port" for the environment and use that number in the client's redirect URI.`,
      `Your data stays between this PC and IFS. Changes that were applied are logged in ${auditFile()}.`,
      `Connector folder: ${homeDir()}`,
    ].join("\n");
  },
});

export const signIn = tool({
  name: "ifs_sign_in",
  title: "Sign in to IFS",
  description:
    "Sign in to an IFS environment through IFS's own sign-in page in the browser (Microsoft SSO works as usual). Other tools sign in by themselves on first use; use this to sign in up front, or with again: true to switch user or refresh permissions.",
  input: { env: envArg, again: z.boolean().optional().describe("Sign in again even when already signed in") },
  annotations: READS,
  async run({ conns }, a) {
    const s = conns.session(a.env);
    if (a.again) await s.signOut();
    await s.accessToken();
    return `Signed in to ${s.env.name} (${s.env.host}) as ${s.user}; token valid until ${hhmm(s.expiresAt || 0)} and renewed automatically.`;
  },
});

export const signOut = tool({
  name: "ifs_sign_out",
  title: "Sign out of IFS",
  description: "Forget the sign-in for an environment on this PC (including a remembered sign-in).",
  input: { env: envArg },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  async run({ conns }, a) {
    const s = conns.session(a.env);
    await s.signOut();
    return `Signed out of ${s.env.name}. The next IFS call opens the sign-in again.`;
  },
});

/** ifs_check needs every tool's requirements; server.ts supplies them. */
export function makeCheck(all: () => Tool<z.ZodRawShape>[]) {
  return tool({
    name: "ifs_check",
    title: "Check compatibility with this IFS environment",
    description:
      "Check which connector tools work on an environment: reads its IFS release and verifies every projection, field, action and view each tool uses against the environment's own metadata. Nothing is changed. Run it on a new environment, after an IFS update, or when a call fails with an unknown field.",
    input: { env: envArg, fresh: z.boolean().optional().describe("Read everything again instead of using what this session already checked") },
    annotations: READS,
    async run({ conns }, a) {
      const s = conns.session(a.env);
      await s.accessToken();
      if (a.fresh) delete s.state.caps;
      let release = "unknown";
      if (s.env.sqlHelper) {
        try {
          const r = await runQuery(s, "SELECT version FROM module WHERE module = 'FNDBAS'", { maxRows: 1 });
          const k = r.keys.find((x) => /VERSION$/i.test(x));
          if (k && r.data[0]?.[k]) release = String(r.data[0][k]);
        } catch {
          /* release stays unknown */
        }
      }
      const ready: string[] = [];
      const lines: string[] = [];
      for (const t of all()) {
        if (!t.requires?.length) continue;
        const problems = await checkRequirements(s, t.requires);
        if (!problems.length) ready.push(t.name);
        else {
          const granted = problems.every((p) => p.notGranted);
          lines.push(`  ${t.name}${granted ? " (not granted to you - a permission set issue, not the release)" : ""}:`);
          for (const p of problems) lines.push("    - " + p.what);
        }
      }
      return [
        `${where(s)} IFS release ${release}.`,
        `Ready (${ready.length}): ${ready.join(", ") || "none"}.`,
        ...(lines.length ? ["Not ready here:", ...lines] : ["Every tool's requirements are met."]),
        "Always available: ifs_environments, ifs_setup_help, ifs_sign_in, ifs_sign_out, ifs_read, ifs_guide.",
        "Writes repeat this check themselves and refuse before changing anything if something is missing.",
      ].join("\n");
    },
  });
}

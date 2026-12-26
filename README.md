# IFS Cloud Connector

**Work in IFS Cloud from Claude, Codex or any MCP-capable AI app, as yourself.** Ask about your data, find screens, look up the data dictionary, run read-only SQL, export to Excel, and make configuration changes that you review before they happen.

Independent project · Node.js 20+ · runs locally on your PC · MIT license · not affiliated with or endorsed by IFS

[Install](#install) · [Codex and other AI apps](#codex-and-other-ai-apps) · [Set up IFS](#one-time-setup-in-ifs) · [What you can ask](#what-you-can-ask) · [Tools](#tools) · [Safety](#safety) · [Troubleshooting](#troubleshooting)

---

<p align="center"><img src="docs/images/setup-flow.svg" alt="First-time setup in 5 steps: IFS admin creates the IAM client, install, add your host, sign in, ask Claude" width="900"></p>

## How it works

```
Claude, Codex or any MCP client  ──MCP/stdio──▶  connector on your PC  ──HTTPS + your token──▶  IFS Cloud
                                               │
                                     IFS sign-in in your browser
                                   (Microsoft SSO works as usual)
```

- You sign in through IFS's normal sign-in page. The AI app only sees what **your** IFS user is allowed to see.
- No passwords or secrets are stored. On Windows the sign-in is remembered encrypted for your Windows account (DPAPI), so you rarely need to sign in again.
- Data goes only between your PC and IFS, plus the parts of results that the AI app reads to answer you.

## What you can ask

| You ask | The connector |
|---|---|
| "Where do I find supplier invoices?" | Finds the screen, its menu path and projection, with a link (`ifs_find_screen`) |
| "Show released customer orders for site 100 this week" | Reads the projection with the right filters (`ifs_guide` + `ifs_read`) |
| "Which columns does CUSTOMER_ORDER_JOIN have?" | Looks up IFS's data dictionary (`ifs_describe`) |
| "Total open order value per customer, top 10" | Runs a read-only query with your privileges (`ifs_sql`) |
| "Export all open purchase order lines to Excel" | Writes a CSV file on your PC (`ifs_export_csv`) |
| "Create a Quick Report for overdue deliveries" | Tests the SQL, shows a dry run, creates it after you confirm (`ifs_quick_report`) |
| "Add a text field 'Delivery note' to customer orders" | Dry run, then create + approve (+ publish) (`ifs_custom_field_create`) |
| "When an order is released, log it in my table" | Dry run, then a custom event with an Execute Online SQL action (`ifs_event_create`) |

### What it looks like

The examples below are real connector output, produced against a simulated IFS with made-up data (fictional company "acme", user JANE).

**Where is a screen?** Menu path, projection and a direct link. Screens you have no permission for are marked.

<img src="docs/images/02-find-screen.png" alt="ifs_find_screen result: menu paths and links for customer order screens" width="800">

**Questions answered with read-only SQL**, run with your own IFS privileges:

<img src="docs/images/03-sql.png" alt="ifs_sql result: top 5 customers by open order value" width="800">

**Changes are a dry run first.** Claude shows you exactly what it will do, and does it only after you say yes:

<img src="docs/images/04-dry-run.png" alt="ifs_custom_field_create dry run listing the four IFS calls it would make" width="800">

## Install

### Claude Code (plugin)

```powershell
claude plugin marketplace add ascheeka12/ifs-cloud-claude-connector
claude plugin install ifs-cloud-claude-connector@ifs-claude-tools
```

Then create your settings file (next section) and start a new Claude Code session.

### Claude Desktop

1. Download `ifs-cloud-claude-connector.mcpb` from the [latest release](https://github.com/ascheeka12/ifs-cloud-claude-connector/releases) and open it (or drag it into **Settings → Extensions**).
2. Either enter your environment host names, e.g. `yourcompany-uat.ifs.cloud, yourcompany-cfg.ifs.cloud`, or choose a **settings folder** that contains your `config.json` (needed for options such as `clientId`). The settings folder also keeps your remembered sign-in, audit log and guides.

If your Claude Desktop has no Extensions page, add the server to `claude_desktop_config.json` instead (quit Claude Desktop from the tray first):

```json
{
  "mcpServers": {
    "ifs-cloud": {
      "command": "node",
      "args": ["C:\\path\\to\\ifs-cloud-claude-connector\\dist\\server.js"],
      "env": { "IFS_ENVIRONMENTS": "yourcompany-uat.ifs.cloud" }
    }
  }
}
```

### Codex and other AI apps

Every app runs the same `dist/server.js`, so the tools, built-in guides and safety rules are identical. Point every app at the same settings folder and they also share your environments, saved guides, remembered sign-in and audit log. Set it once as a user environment variable (skip this if you use the default `~/.ifs-claude-connector`), then restart the AI app:

```powershell
setx IFS_CONNECTOR_HOME "C:\path\to\your\settings"
```

**Codex (plugin):**

```powershell
codex plugin marketplace add ascheeka12/ifs-cloud-claude-connector
codex plugin add ifs-cloud@ifs-tools
```

Start a new Codex conversation and ask it to run `ifs_check`. To update later: `codex plugin marketplace upgrade`, then `codex plugin remove ifs-cloud@ifs-tools` and `codex plugin add ifs-cloud@ifs-tools`.

**Codex (config.toml), without the plugin:**

```toml
[mcp_servers.ifs-cloud]
command = "node"
args = ["C:/path/to/ifs-cloud-claude-connector/dist/server.js"]
env_vars = ["IFS_CONNECTOR_HOME"]
tool_timeout_sec = 300
```

**VS Code (GitHub Copilot), `.vscode/mcp.json`:**

```json
{ "servers": { "ifs-cloud": { "type": "stdio", "command": "node", "args": ["C:/path/to/ifs-cloud-claude-connector/dist/server.js"] } } }
```

**Cursor, Windsurf, Gemini CLI and other MCP clients:** add a stdio server with command `node` and argument `<path>/dist/server.js` to the client's MCP settings, in the same `mcpServers` form as the Claude Desktop example above. Add `"env": { "IFS_CONNECTOR_HOME": "<settings folder>" }` if the client does not pass your environment variables on.

Use one IFS connector per app: if an app also has another IFS MCP server, disable that one so the tools don't overlap.

### From source

```powershell
git clone https://github.com/ascheeka12/ifs-cloud-claude-connector.git
cd ifs-cloud-claude-connector
npm install
npm run check
```

`dist/server.js` is committed and self-contained, so running the connector itself needs only Node.js, with no `npm install`.

## Settings

Create `%USERPROFILE%\.ifs-claude-connector\config.json` (on macOS or Linux, `~/.ifs-claude-connector/config.json`):

```json
{
  "environments": {
    "UAT": { "host": "yourcompany-uat.ifs.cloud" },
    "CFG": { "host": "yourcompany-cfg.ifs.cloud", "readOnly": true }
  }
}
```

| Option per environment | Meaning |
|---|---|
| `host` | The IFS Cloud host name (required) |
| `readOnly` | `true`: changes there always stay dry runs |
| `sqlHelper` | `false`: turn off read-only SQL (it uses a private Quick Report of yours) |
| `clientId` | IAM client id (default `CLAUDE_CONNECTOR`) |
| `port` | Local sign-in port (default `47901`) |
| `realm`, `scope` | Only if your IFS needs something unusual (the realm is normally detected) |
| `allowProduction` | Production hosts (`yourcompany.ifs.cloud`) are refused unless this is `true`, and are then read only |
| `production` | Required only for hosts outside `*.ifs.cloud`: say whether it is production |

Environment variables: `IFS_ENVIRONMENTS` (comma-separated hosts or `NAME=host`), `IFS_READ_ONLY` (names or `*`), `IFS_CONNECTOR_CONFIG` (other settings file), `IFS_CONNECTOR_GUIDES` (your guides folder), `IFS_CONNECTOR_REMEMBER_SIGNIN=false` (don't remember sign-ins), `IFS_CONNECTOR_AUDIT=false` (no audit log).

## One-time setup in IFS

An IFS administrator creates one **public IAM client** per environment. In IFS go to **Solution Manager → Access Control → Identity and Access Manager → IAM Clients → New** and set:

| Field | Value |
|---|---|
| Client ID | `CLAUDE_CONNECTOR` |
| Enabled | Yes |
| Public Client | Yes (no secret) |
| Service Accounts Enabled | No |
| Direct Access Grants Enabled | No |
| Redirect URIs | `http://127.0.0.1:47901/signed-in` |

It looks like this when done (Enabled and Public Client on, Service Accounts and Direct Access Grants off):

<img src="docs/images/iam-client.png" alt="IFS IAM client form: Client ID CLAUDE_CONNECTOR, Enabled and Public Client on, Service Accounts and Direct Access Grants off, Redirect Uri http://127.0.0.1:47901/signed-in" width="900">

Ask Claude to run `ifs_setup_help`: it prints the same values, plus a single REST call that creates the client. One client serves everyone, and each person still gets only their own IFS permissions.

## First run

1. Start a new Claude session and ask: **"Which IFS environments are set up?"** You should see your environment(s):

   <img src="docs/images/01-environments.png" alt="ifs_environments result showing UAT signed in" width="760">

2. Ask anything, e.g. **"Run ifs_check on UAT"**. The first time, your browser opens IFS's sign-in page. Sign in as usual (with Microsoft SSO if your company uses it). You then see:

   <img src="docs/images/05-signed-in.png" alt="Browser page: Signed in to UAT as JANE. You can close this tab and return to Claude." width="420">

   *If the sign-in page says "Invalid parameter: redirect_uri", the IAM client above is missing or its Redirect URI differs.*

3. Close the tab and go back to Claude; it carries on by itself. On Windows you stay signed in between sessions.

## Tools

| Tool | What it does |
|---|---|
| `ifs_environments` | Configured environments and sign-in status |
| `ifs_setup_help` | Setup steps and the IAM client definition |
| `ifs_sign_in` / `ifs_sign_out` | Sign in up front or as someone else / forget the sign-in |
| `ifs_check` | Which tools work on this environment's IFS release (checked against its own metadata) |
| `ifs_guide` / `ifs_guide_save` | Find a guide for a task / save your own |
| `ifs_find_screen` | Screen by menu label: menu path, projection, grant, link |
| `ifs_describe` | Data dictionary: LU, view, table, columns, flags |
| `ifs_projection_spec` | Entity sets, fields, enums and actions of a projection |
| `ifs_read` | Any projection read (OData) |
| `ifs_sql` | Read-only `SELECT`/`WITH` with your privileges |
| `ifs_export_csv` | SQL or projection rows to a CSV file |
| `ifs_write` | Create, change or delete a record (dry run first) |
| `ifs_quick_report` | Quick Reports: list, show, create, change, publish, delete |
| `ifs_events`, `ifs_event_create`, `ifs_event_action_update` | Custom events and Execute Online SQL actions |
| `ifs_custom_fields`, `ifs_custom_field_create`, `ifs_custom_fields_publish`, `ifs_custom_field_delete` | Custom fields on entities |

Prompt: **build_ifs_guide** walks Claude through working out an IFS process and saving it as a guide.

## Guides

Guides are short markdown files that tell Claude which projection, entity sets, fields and filters answer questions in one area. A few general guides ship with the connector. Your own are saved in `.ifs-claude-connector\guides` and are used straight away. Share a guide with a colleague by copying the file into their guides folder.

## Safety

- **Production is protected**: production hosts are refused by default, and even when allowed they are read only.
- **Dry run first**: every change lists the exact IFS calls and runs only when Claude calls again with `apply: true`, after you confirm.
- **Checked before changing**: every write first checks that this IFS release offers each projection, field and action it will use. If anything is missing it stops before sending anything.
- **Stops at the first failure**, and tells you which steps already happened.
- **Audit log**: every applied call is recorded in `.ifs-claude-connector\audit.log` (time, environment, user, call, result).
- **Your permissions only**: no service account and no stored passwords. The token is checked to come from your environment's realm and client.
- **No host hopping**: paths are checked so the token can never be sent to another site.

See [SECURITY.md](SECURITY.md) for details.

## Troubleshooting

| Symptom | Fix |
|---|---|
| "Waiting for you to finish signing in" | Finish the sign-in in the browser tab that opened, then ask again. If no tab opened, open the link in the message. |
| Sign-in page says invalid redirect URI | The IAM client's Redirect URI must be exactly `http://127.0.0.1:47901/signed-in` (or your `port`). |
| "Port 47901 is already in use" | Close the other sign-in, or set `port` and add that redirect URI to the IAM client. |
| HTTP 403 naming a projection | Your IFS user needs a permission set that grants that projection. |
| A call fails with an unknown field | Run `ifs_check`; your IFS release may differ. |
| No tools in Claude Desktop | Quit Claude Desktop from the tray, check the config is valid JSON, start it again. Check `node --version` is 20 or newer. |

## Development

```powershell
npm install
npm run typecheck   # TypeScript
npm test            # offline tests against a simulated IFS
npm run build       # dist/server.js + dist/guides
```

### One folder for every app

This folder is the only source for Claude, Codex and every other MCP client: they all run `dist/server.js` from here. To make a change:

```powershell
# 1. edit src/ (or guides/), then:
npm run set-version -- 0.3.0   # only for a new version: sets it in all five places
npm run package                # typecheck, tests, build, then release/ifs-cloud-connector-claude-<version>.zip
npm run codex                  # reinstall in Codex from this folder (quit Codex first)
```

2. Upload `release/ifs-cloud-connector-claude-<version>.zip` to Claude in place of the previous upload.
3. Commit, push and tag `v<version>`: GitHub builds the Claude Desktop `.mcpb` release and other people can install from the repository.

Your settings (environments, client ID, remembered sign-in, guides, audit log) stay in your settings folder, never in this repository. Every app finds it through `IFS_CONNECTOR_HOME`.

The source is in `src/`: `auth/` (sign-in), `ifs/` (HTTP client, SQL helper, capability check), `core/` (config, dry-run plans, audit, CSV) and `tools/` (one file per area). [docs/ifs-api-notes.md](docs/ifs-api-notes.md) records how IFS Cloud behaves and the call sequences the tools use.

# Security

## Model

The connector runs on your PC and acts in IFS Cloud **as you**, with your own IFS permissions. It holds no shared credentials.

| Topic | How it is handled |
|---|---|
| Sign-in | OAuth 2.0 authorization code with PKCE (S256) against your environment's IFS IAM realm; public client, no secret. The `state` value is checked on return. |
| Realm | Read from the IFS gateway's own challenge and confirmed through OpenID discovery: the issuer must match, and the sign-in endpoints must be on the same host. |
| Tokens | The access token is kept in memory. The refresh token is kept only on Windows, encrypted with DPAPI for your Windows account (`.ifs-claude-connector\signins`). Turn this off with `IFS_CONNECTOR_REMEMBER_SIGNIN=false`. Every token must come from the expected issuer and IAM client. |
| Redirect listener | Bound to `127.0.0.1` only, and running only while a sign-in is open. |
| Requests | Only to the configured host, under the projection and Lobby Designer paths. Paths from the model are checked: no other hosts, no `..`, no full URLs. Only `If-Match`, `If-None-Match` and `X-IFS-Content-Disposition` can be set by the caller. |
| Production | Refused unless `allowProduction` is set, and then always read only. |
| Changes | Dry run first. The changes the tool will make are checked against the environment's metadata before anything is sent. Applied calls are logged to `.ifs-claude-connector\audit.log`. |
| SQL | Only one `SELECT`/`WITH` statement, run through a private Quick Report under your user, so IFS applies your privileges. Can be turned off per environment. |
| CSV | Cells that Excel would treat as formulas are neutralised. Existing files are not overwritten unless you ask. |

## What reaches the AI model

Tool results (the rows, records and text that answer your question) are sent to Claude by the Claude app, as for any tool. Use `$select`, `$top` and `ifs_export_csv` to keep large or sensitive data in files on your PC instead.

## Reporting a problem

Please open a private security advisory on the GitHub repository, or an issue without sensitive details.

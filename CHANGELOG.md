# Changelog

## 0.2.0 - 2026-12-17

- Works with any MCP client, not only Claude: a Codex plugin (`.codex-plugin`, marketplace `ifs-tools`) runs the same `dist/server.js`, plus setup for VS Code, Cursor and other clients.
- Messages and the sign-in page say "your AI app" instead of "Claude". Settings folder, client ID and the SQL helper report are unchanged, so existing setups keep working.
- Display name is now "IFS Cloud Connector" (messages, sign-in page, server name). The repository, install commands and plugin names stay the same.

## 0.1.1 - 2026-12-17

- IFS "Cached Service metadata is outdated" (MI_MODIFIED_ERROR) answers are retried up to 4 times over about 10 seconds instead of once.
- Dry runs show record keys decoded.
- Claude Desktop extension: optional settings folder.

## 0.1.0 - 2026-12-17

First version.

- Sign-in through IFS's own page (authorization code + PKCE; Microsoft SSO works), realm detected automatically, sign-in remembered with Windows DPAPI.
- Environments from config.json or IFS_ENVIRONMENTS; production refused by default and read only when allowed; per-environment read-only.
- Read tools: projection reads, read-only SQL, CSV export, screen finder, data dictionary, projection summary, guides.
- Change tools (dry run first, checked against the environment's metadata, audit-logged): generic record writes, Quick Reports, custom events and actions, custom fields and publishing.
- Claude Code plugin, Claude Desktop extension manifest, offline test suite against a simulated IFS.

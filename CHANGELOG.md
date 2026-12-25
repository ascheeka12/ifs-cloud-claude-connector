# Changelog

## 0.2.2 - 2026-12-25

- Names such as `'R&D'` work as written. An `&` directly between two letters or digits is plain text when `params` has no value of that name; before, the query was refused with a hint to write `CHR(38)`.
- Column titles with an `&`, such as `"Sales & Marketing"`, are no longer refused.
- The notes of 0.2.1 said that IFS makes a parameter of every `&`. It does not when a blank, `%` or an apostrophe follows: `'Smith & Sons'` always worked.

## 0.2.1 - 2026-12-25

- Read-only SQL (`ifs_sql`, `ifs_export_csv` and the tools that look things up with SQL) returns only rows that are proven to belong to the query that was asked. All queries of a user share one helper Quick Report, and an answer used to be accepted when its column names matched, so an overlapping or late answer with the same names could be returned. Every run now adds a marker column with a random name, accepts only rows that carry it, on every page, and removes it again. An empty result is proven the same way.
- Queries on the same helper report wait for each other instead of failing with ORA-20113 "currently locked". When another app has the report locked, the save is tried again.
- Queries with `&NAME` parameters work. The servers of IFS learn changed parameters one by one within about ten seconds, so these queries, and others right after them, failed with "has no function with parameters". The values are now written into the query before IFS gets it. A value that is missing, or that no `&NAME` uses, is named at once.
- Queries that select OBJID, OBJKEY or OBJVERSION work. IFS leaves these columns out of the result; the answer names them and says how to get them (`objkey AS object_key`).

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

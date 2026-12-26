# Changelog

## 0.3.0 - 2026-12-26

- The first custom field of an LU can be published. IFS writes the name of the custom-field table into the LU's configuration when its first field is created, but only when it is told the LU's type then. The connector did not send it, so the field was created and approved, and publishing was refused with "does not have a registered Base Table". LUs that had custom fields already were not affected.
- What IFS refuses only after a field is created is now said in the dry run: an LU that is excluded from custom fields, that has no OBJKEY, that is of type Utility (IFS keeps no table for its fields), or whose configuration was saved without its table.
- New: `ifs_custom_field_delete` deletes a custom field that is not published, such as one that was left over by the fault above. Dry run first, with the settings of the field. Published fields and fields in a configuration package are refused.
- `ifs_custom_fields` no longer shows a configuration for an LU that has no custom fields.

## 0.2.3 - 2026-12-26

- A new custom event's id can have 26 characters. IFS adds four for the names of its database triggers, which can have 30. Before, 32 were accepted, and the event could not be switched on later. Existing events with a longer id work as before.
- A new custom event is refused when its id is used on another LU. IFS names the triggers after the id alone, so the two events would stop each other. For events that share an id already, the dry run points it out.
- After an action is switched on, the connector looks for the event's triggers in the database. It warns when one is missing or not valid, and when the event itself is off: until now such an event looked fine but never ran.
- The test run of a saved Quick Report no longer says "failed" while IFS is still learning its parameters. It finds the parameters in any capitals (IFS wants them exactly as in the SQL), leaves an optional one without a value empty, and names a mandatory one that has no value.
- Quick Report parameters are shown as they are spelled in the SQL.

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

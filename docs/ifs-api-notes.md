# IFS Cloud API – Engineering Notes

Working knowledge for building our MCP server against IFS Cloud. These notes
describe how IFS Cloud itself behaves (endpoints, call order, quirks), plus the
design rules we follow. Verify each sequence on our own environment and release
before relying on it; mark items **[verified]** once proven on our system.

---

## 1. Base URLs

| Purpose | Path (relative to `https://<host>`) |
|---|---|
| Projections (OData v4) | `/main/ifsapplications/projection/v1/<Projection>.svc/...` |
| Projection metadata (CSDL, JSON) | `.../<Projection>.svc/$metadata` |
| Projection OpenAPI spec | `.../<Projection>.svc/$openapi?V2` |
| Lobby Designer (web server, same bearer token) | `/main/ifsapplications/web/server/lobby/page/...` |
| Opening a screen in the browser | `/main/ifsapplications/web/page/<Client>/<Page>` (also `tree/`, `assistant/`, `lobby/<id>`) |

Never build URLs from model input without checks: the endpoint must be a plain
path beginning with exactly one `/`, contain no `..`, no control characters, no
`\`, and the final URL's origin must equal the configured origin. Otherwise the
bearer token could be sent to another host.

---

## 2. Authentication (Keycloak / IAM)

### Finding the realm
- An unauthenticated `GET /main/ifsapplications/projection/v1/` returns 401 with
  a `WWW-Authenticate` header that contains `/realms/<realm>` (sometimes
  `/auth/realms/<realm>`). Read the realm from there instead of asking the user.
- Confirm by fetching `<origin>/auth/realms/<realm>/.well-known/openid-configuration`
  (fall back to `/realms/<realm>/...`). Accept it only if `issuer` equals the URL
  we built and both `authorization_endpoint` and `token_endpoint` are on the
  same origin.
- Allow a manual realm override in config for unusual setups.

### Interactive login (per user) – Authorization Code + PKCE
- Public IAM client (no secret), PKCE S256, `state` checked on callback.
- Redirect to a loopback listener on `127.0.0.1:<port>/<path>` (RFC 8252).
  Port must be configurable; the same URI must be registered on the IAM client.
- Scope that works with the IFS gateway: `openid microprofile-jwt`.
- Exchange the code at the token endpoint (`application/x-www-form-urlencoded`).
- Validate the access token: `iss` must equal the discovered issuer and `azp`
  must equal our client id.
- Username for display: `preferred_username`, else `upn`, else `sub`.
- Start the listener only when a login begins; close it after a timeout.
  Keep it alive briefly after success so a page reload doesn't show
  "connection refused".
- The tool call that triggers login should wait a limited time (about 30 s),
  then return the login URL and ask the user to finish in the browser and retry.

### Service account – Client Credentials
- Confidential client with a secret. The secret is **never** accepted through
  chat; read it from an environment variable or the OS credential store, in one
  place only. Strip it from any error object before logging.
- No refresh token is issued; request a new token when the old one is near expiry.

### Token renewal
- Renew before expiry with a margin scaled to the token's lifetime
  (about 10 %, minimum 5 s, maximum 30 s). A fixed 5-minute margin breaks
  short-lived tokens (each call would fetch a new token).
- On 401 from an API call: mark the token expired, renew once, retry once.
- **403 is not "log in again"** – it means the user lacks a grant. Report which
  projection needs to be granted through a permission set.

### IAM client to create once per environment
Solution Manager › Access Control › Identity and Access Manager › IAM Clients:
public client, enabled, no service accounts, no direct access grants, redirect
URI = our loopback URI. Can also be created with
`POST IdentityAndAccessHandling.svc/CreateClient` (body `{ "ClientStruct": {...} }`;
`RedirectUris` is one comma-separated string). Client IDs are limited to 20 characters.

---

## 3. HTTP conventions

- Headers: `Authorization: Bearer`, `Accept: application/json`,
  `Content-Type: application/json` on bodies.
- `PATCH`/`PUT`/`DELETE` need `If-Match` (use the row's `@odata.etag`, or `*`).
- Allowed caller headers: `If-Match`, `If-None-Match`, `X-IFS-Content-Disposition`
  (file name on upload/download). Reject anything else. Server headers must
  always override caller headers.
- Error body `{"error":{"code","message","details":[...]}}`. If the body is an
  HTML page, it came from the gateway, not IFS – permissions won't fix it.
- Error code `MI_MODIFIED_ERROR` ("cached service metadata is outdated"): retry once.
- Use a request timeout (~90 s).

---

## 4. OData quirks in IFS

- Wrap `$filter` expressions in double parentheses: `$filter=((...))`.
- No space after commas in function calls: `startswith(tolower(Description),'abc')`.
- **Enum fields** need a fully qualified literal:
  `Objstate eq IfsApp.CustomerOrderHandling.CustomerOrderState'Released'`
  (plain `'Released'` fails). Pattern: `IfsApp.<Projection>.<EnumType>'<Value>'`.
- Strings: escape `'` as `''`; URL-encode the filter.
- **Keyed/singleton paths** such as `CompanySet(Company='10')` reject `$top`/`$skip`
  (`SYSTEM_QUERY_OPTION_NOT_ALLOWED`) – don't paginate them.
- Large sets: page with `$top`/`$skip` or follow `@odata.nextLink`. Keep `$select` tight.
- Strip `@odata.context` and `@odata.etag` from output shown to the model,
  but keep the etag internally for writes.
- Cap response size (e.g. 100 KB). If larger, return the record count, field list
  and one sample, and suggest `$top`, `$filter`, `$select` or CSV export.

---

## 5. Version / capability check via `$metadata`

`GET <Projection>.svc/$metadata` returns CSDL as JSON. From it we can read:
entity sets and their types, properties and navigation properties of each type,
action/function imports with parameter names, and bound actions per type.

Use it to check, before any write, that every entity set, field, action and
parameter we will call exists on this environment's release. If something is
missing, refuse before sending anything. Cache results per session.
- 403 on `$metadata` → projection not granted to the user.
- 404 → projection doesn't exist on this release.

Read the release from SQL: `SELECT version FROM module WHERE module = 'FNDBAS'`.

---

## 6. Navigator – "where is screen X?"

`ClientNavigator.svc/NavigatorEntries`, fields:
`Id, ParentId, Label, PageType, Projection, Client, Page, EntryGranted, HomeForEntity, Hidden, ScopeId`.

- Search: `contains(tolower(Label),'<text>')` and `PageType` in
  `/Page`, `/Tree`, `/Assistant`, `/Lobby`, `/Internal`. If nothing matches,
  retry with each word separately.
- Folders have no `PageType`. Build the menu path by walking `ParentId` upward
  (0 = top), batching `Id eq ...` lookups (≈20 per call), keyed by `Id + ScopeId`.
- The same screen often appears under several menus; group by `PageType|Client|Page`.
- `EntryGranted` = whether the user may open it. `/Assistant` screens may call
  other projections in their steps.

---

## 7. Data dictionary (via SQL)

IFS dictionary views:
- `dictionary_sys_lu_active` – `lu_name, module, lu_prompt, direct_base_table, base_view, base_table, base_package`
- `dictionary_sys_view` – `lu_name, view_name, type_of_view, view_prompt, view_index`
- `dictionary_sys_view_column` – `view_name, column_name, column_datatype, column_prompt, type_flag, required_flag, insert_flag, update_flag, lov_flag, table_column_name, column_reference, enumeration, column_index`
- `dictionary_sys_tab_columns` – `table_name, column_name, data_type, data_length, data_precision, data_scale, nullable, column_id` (for tables no LU owns, e.g. custom-field `_CFT`)

**Performance trap:** `base_view` and `base_table` in `dictionary_sys_lu_active`
are computed per row. Filtering on them takes over a minute. Filter on
`lu_name`, `direct_base_table`, or join through `dictionary_sys_view`.

Flags: K key, P parent key, A attribute; M mandatory, I insertable, U updatable,
L list of values. LU names are CamelCase (`CustomerOrder`); views and tables
are UPPER_SNAKE (`CUSTOMER_ORDER`, `CUSTOMER_ORDER_TAB`).

Only put identifiers into SQL after a strict pattern check
(`^[A-Za-z][A-Za-z0-9_$#]{0,127}$`).

---

## 8. Read-only SQL through a Quick Report

IFS has no generic "run SQL" API, but a SQL Quick Report runs with the user's own
privileges. Approach: keep one private helper Quick Report per user (our own title),
overwrite its SQL, and read the results.

1. Find it: `QuickReportHandling.svc/QuickReportSet?$filter=startswith(tolower(Description),'<title>')`, `QrType = SQLStatement`.
2. If missing, create it:
   - `POST QuickReportHandling.svc/QuickReportVirtualSet` `{Description, QrType:"SQLStatement", Comments, SqlExpression}` → returns `Objkey`
   - `POST QuickReportHandling.svc/SaveNewAction` `{Objkey}` → `value` = new QuickReportId
   - `POST QuickReportHandling.svc/QuickReportVirtualSet(Objkey='..')/IfsApp.QuickReportHandling.QuickReportVirtual_CleanupVirtualEntity` `{}`
3. Set SQL: `PATCH QuickReportHandling.svc/QuickReportSet(QuickReportId=<id>)` `{SqlExpression}`.
   IFS validates the SQL on save ("Sql Expression is wrong" / ORA-00904 / ORA-00942).
4. Run: `GET QuickReports.svc/QuickReport_<id>(<PARAM>='..',...)?$top=<n>`.
   Result columns are prefixed (`C1_NAME`...): strip `^C\d+_`.

**One report, many queries:** every query of a user goes through the same report,
also those of other apps and of other copies of the connector. IFS versions the
generated report projection to the **second**: two saves within one second return the
*previous* query's rows. Equal column names prove nothing, since two queries often
have the same ones. Rules:
- Run queries on one report one at a time, and wait ≥1.1 s between saves.
- Add a marker column with a random name, and accept only rows that carry it, on every
  page: `SELECT q.* FROM (SELECT 1 AS one FROM dual) m LEFT JOIN (SELECT i.*, ROWNUM AS <MARK> FROM (<sql>) i WHERE ROWNUM <= <n>) q ON 1 = 1 ORDER BY q.<MARK>`.
  A query without rows gives one row with an empty marker, so "no rows" is proven too.
  `WITH` works inside. Otherwise save again with a new marker (max 3 tries).
- Never let a parameter reach IFS. It takes an `&` for one also in `'R&D'` and in
  `&AO.CUSTOMER_ORDER`. Only an `&` before a blank, a line break, `%` or an apostrophe is
  plain text (`'Smith & Sons'`, `'%&%'`, `'&'`, `"Sales & Marketing"`). It refuses calls
  without the parameters: HTTP 400 "The function import ... has no function with parameters
  '[...]'". Changed parameters are worse: the servers of an environment learn them one by
  one. For about ten seconds calls are refused at random, also right after a good answer,
  and also the calls of the next query without parameters. So write the values into the
  SQL: a value is always text in IFS, with or without quotes around `&NAME` (`'it''s'`).
  Write any other `&` in a text as `CHR(38)`.
- The same answer still comes after another app used parameters. Saving again does not
  help then; repeat the read, for every page, for up to 15 seconds.
- A save while another app saves fails with ORA-20113 `QuickReport.FND_LOCKED`: try again.
- Some statements run only as written (for example some with a LONG column).
  Then run a marker statement first, compare the columns with `DataTypesAttr` (lines like
  `$NAME=TYPE`), and check that `SqlExpression` still is this SQL after reading.
  IFS names an expression column by replacing every non `[A-Za-z0-9_]` char with `_`.

**Hidden columns:** IFS leaves columns named `OBJID`, `OBJKEY` and `OBJVERSION` out of the
rows although `DataTypesAttr` lists them. Select them under another name (`objkey AS object_key`).

Only allow `SELECT` / `WITH` (after stripping comments). Allow turning this
feature off per environment, since it creates an object in IFS.

A **newly created** report may not be runnable immediately
("Cannot find EntitySet" 400): retry for a few seconds.

Quick Report parameters: `&NAME` (optional), `&[M]NAME` (mandatory). `&AO.`,
`&APPOWNER.` and `&IAL.` are schema prefixes, not parameters. A call of the report names
all of them, spelled exactly as in the SQL: `'&order_no'` needs `QuickReport_42(order_no='A1')`,
not `ORDER_NO`. An optional one that is left blank is `null`. Anything else gives the same
HTTP 400 "has no function with parameters" as a server that has not learned them yet, so
check the names first and only then repeat the call.

---

## 9. Quick Reports (user-facing)

- Create: same `QuickReportVirtualSet` + `SaveNewAction` calls (IFS grants the
  report's projection to permission set `FND_QUICK_REPORTS`).
- Change: `PATCH QuickReportSet(QuickReportId=..)` with `SqlExpression`, `Description`, `Comments`, `CategoryId`.
- Categories: `QuickReportHandling.svc/ReportCategorySet` (`CategoryId, Description`).
- Publish: `POST QuickReportHandling.svc/PublishAction` `{QuickReportId}` – every
  permission set that can read the views used gets the report.
- Delete: `DELETE QuickReportSet(QuickReportId=..)`.

---

## 10. Custom events

Read:
- `CustomEventHandling.svc/FndEvents` – `EventLuName, EventId, EventDescription, EventEnable, EventTableName, NewRow, ModifyRow, RemoveRow`
- Parameters: `FndEvents(EventLuName='..',EventId='..')/DictionarySysColumnsArray` – `ColumnName, OldValue, NewValue, DataType`
- Actions: `EventActionHandling.svc/FndEventActions` – `EventLuName, EventId, ActionNumber, FndEventActionType, ActionEnable, Description, SqlStatement`
- **`ActionNumber` is a quoted string in the key** of `EventActionHandling`: `ActionNumber='3'`.

Create (event + Execute Online SQL action), in this order:
1. `POST NewCustomEventAssistantHandling.svc/FndEvents` `{EventLuName, EventId, EventDescription, EventEnable, EventTableName, NewRow, ModifyRow, RemoveRow}` → `Objkey`
2. `POST NewCustomEventAssistantHandling.svc/SaveNewCustomEvent` `{Objkey}`
3. Per column: `POST CustomEventHandling.svc/UpdateDetailsOnFndEventParameter` `{EventLuName, EventId, ColumnName, OldValue, NewValue, DataType}` (DataType read from the event's columns)
4. `POST NewEventActionHandling.svc/NewEventActionVirtualSet` `{EventLuName, EventId, FndEventActionType:"ExecuteOnlineSQL", Description, SqlStatement, ActionEnable:false}` → `Objkey`
5. `POST NewEventActionHandling.svc/GetId` `{EventLuName, EventId, Objkey}`
6. `POST NewEventActionHandling.svc/CreateNewEventAction` `{EventLuName, EventId, Objkey}`
7. Find the new `ActionNumber` (compare action list before/after), then
   `PATCH` the action with `{SqlStatement, ActionEnable}`.

In SQL use `&NEW:<COLUMN>` / `&OLD:<COLUMN>`. IFS checks the SQL only when it runs.

**Triggers.** An event on a table runs through database triggers that IFS names after the
event's id alone: `<ID>_EVI` (new), `<ID>_EVU` (modify), `<ID>_EVD` (remove).
- Their names can have 30 characters, so a new id is `^[A-Z][A-Z0-9_]{0,25}$`. IFS itself
  takes 32, but cannot switch such an event on. Events that programs call have no triggers;
  many ids of application events are longer.
- Two events with one id on different LUs share the triggers. Adding an action to one of
  them, even a disabled one, or switching or deleting it removes the trigger of the other,
  which still shows as enabled. So look for the id on every LU before creating an event.

**On and off.** IFS switches the event itself: it is on while at least one action is, and a new
event is saved as off whatever `EventEnable` says. It writes the triggers when an action is added
or deleted, or its enabled flag changes; sending the same value again does nothing. An event can
be on without its triggers, and then it never runs. To see them: `all_objects` with
`object_type = 'TRIGGER'` and `status`. `all_triggers` leaves out most of them.

Delete: each action first, then the event (`DELETE` on each key path).

---

## 11. Custom fields (Entity Configuration)

Read:
- `EntityConfigHandling.svc/CustomLusSet` – `Lu, LuType, LogicalUnitType, UsedDb, PublishedDb, SynchronizedDb, CountAttributes, Excluded, RowkeyInEntity, ...`.
  Lists **every** LU, also those without a custom field (`CountAttributes` 0). Always filter by `Lu`: a filter on `Excluded` runs into a timeout.
- `EntityConfigHandling.svc/CustomFieldAttributesSet` – `Lu, LuType, AttributeName, Prompt, Used, Published, ApplicationPackage, ...`
- `LuType` for fields on standard entities = `CUSTOM_FIELD`.
  Key literal: `LuType=IfsApp.EntityConfigHandling.CustomObjectsType'CUSTOM_FIELD'`.
- Column becomes `CF$_<ATTR>` in table `<TABLE>_CFT`, view `<VIEW>_CFV`.

Create (persistent text/number/date):
1. `POST EntityConfigHandling.svc/CustomAttributesVirtuals` with
   `Lu, LuType:"CUSTOM_FIELD", LogicalUnitType (from CustomLusSet), AttributeName, Prompt, CustomAttributeType:"PERSISTENT_FIELD", DataType (STRING|NUMBER|DATE), DefaultValueType:"NO_DEFAULT_VALUE", Insertable, Updatable, Queryable, ...`
   plus `DataLength`+`TextFormat` (STRING), `NumberFormat` (NUMBER) or `DateFormat` (DATE) → `Objkey`
2. `POST CustomAttributesVirtuals(Objkey='..')/IfsApp.EntityConfigHandling.CustomAttributesVirtual_CreateCustomAttributes` `{}`
3. `POST EntityConfigHandling.svc/ApproveAttribute` `{Lu, LuType, AttributeName}`
4. `POST EntityConfigHandling.svc/Approve` `{Lu, LuType}`
5. (optional) `POST EntityConfigHandling.svc/Publish` `{Lu, LuType}`

**`LogicalUnitType` is not marked as required, but it is.** With an LU's first field IFS creates the
configuration (view `CUSTOM_FIELDS`) and writes the name of the `_CFT` table into it only when it knows a
type other than `Utility`. Without it, create and approve succeed, and every Publish on that LU fails with
"The Logical Unit ... does not have a registered Base Table and cannot be used". Creating the field again in
another way does not help while the configuration exists; it goes away with its last field.

Formats: STRING – UNFORMATTED/UPPERCASE/LOWERCASE; NUMBER – NORMAL/DECIMAL/CURRENCY/PERCENTAGE;
DATE – DATE/DATETIME/TIME. Attribute name max 26 chars. STRING length 1–4000.

**Publish regenerates the entity's custom-field table, views and package and
includes everyone's approved changes** – always warn the user. Don't offer
"Unpublish" (it takes all custom fields of the entity offline).

Delete an unpublished field: `DELETE CustomFieldAttributesSet(Lu='..',LuType=IfsApp.EntityConfigHandling.CustomObjectsType'CUSTOM_FIELD',AttributeName='..')`;
IFS refuses it for a published one.

Delete a published field: `DisapproveAttribute` → `Publish` (if it was published) →
`RemovePackage` (if in a package) → `DELETE CustomLusSet(..)/CustomFieldAttributesArray(..,AttributeName='..')`.
Dropping the data column: `CleanUpData` `{Lu, LuType, CanCleanupAll:false}` – drops
**every** unused column, so only on explicit request.

---

## 12. Configuration packages (ACP)

Items held by a configuration package can't be deleted (ORA-20110
`ITEM_CONNECTED_TO_PKG`). They must be removed from the package first via the
projection's `RemovePackage` action. After that, the package no longer delivers
the item, so only do it on explicit request.
Package membership for events/actions: join `fnd_event` / `fnd_event_action`
`objkey` to `app_config_package_item.configuration_item_id` and `app_config_package`.

---

## 13. Lobby pages (Lobby Designer web API)

Base: `/main/ifsapplications/web/server/lobby/page/`
- List pages: `GET overview/Web`
- Page: `GET <pageId>`; save `POST save/<pageId>`; remove `DELETE remove/<pageId>` `{Objid, Objversion}`
- Element: save `POST <element path>`; remove `DELETE element/<id>` `{Objid, Objversion}`
- Data source: `GET ds-designer-definition/<id>`; save `POST data-source/save/sql/<id>`; delete `DELETE data-source/delete/<id>`
- Element types we support first: Counter (1 numeric column), BarChart (label + number).
- A section heading is a group with an **empty Elements array** (otherwise HTTP 500).
- Test every data source's SQL before saving anything.
- Never modify locked (IFS-delivered) objects.
- Needs Lobby Designer access; SQL data sources also need system privilege
  `LOBBY DATASOURCE DESIGNER`.
- These calls aren't in any `$metadata`. Mark them as unverified until proven.

---

## 14. Building skills (guides) from real traffic

- **HAR recording** (browser DevTools › Network › Save as HAR while doing the task in IFS):
  keep only `/projection/v1/<Projection>.svc/...` calls, group by projection + entity set + method,
  and anonymise filter values. Good for transactional flows.
- **OpenAPI** (`<Projection>.svc/$openapi?V2`): entity sets, fields, types, keys,
  actions. Good for master data.
- Store skills as markdown, one per business process. Reload them without restarting the server.

---

## 15. Our design rules

1. **Production protection**: every environment has an explicit `isProduction` flag.
   Production is read-only unless an admin config allows otherwise.
2. **Dry run by default**: every write shows the exact calls first and runs only with
   `apply: true` after the user confirms. Read-only environments never write.
3. **Capability check** (§5) before every write. Refuse if anything is missing.
4. **Stop at the first failed step** and report which steps already ran.
5. **Audit log** of every applied write (user, environment, time, calls, result).
6. **Tokens** in the OS credential store, never plain-text files.
7. **CSV export**: UTF-8 with BOM, CRLF, quote when needed, prefix `'` to cells starting
   with `= + @ tab CR` or `-` followed by a letter (formula injection). Never overwrite
   without an explicit flag.
8. **No secrets in chat, logs or errors.**
9. **Output for the model**: compact tables, capped length (~14 000 chars), with a
   hint to narrow the query when cut.

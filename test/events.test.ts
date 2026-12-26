/** Custom events: ids that IFS can use for its triggers, and events that are on but never run. */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FakeEvents, FakeIfs, FakeQuickReports } from "./fake-ifs.js";
import { eventActionUpdate, eventCreate } from "../src/tools/events.js";

process.env.IFS_CONNECTOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "icc-events-"));

/** A simulated IFS with custom events, and read-only SQL that sees their triggers. */
function setup(entry: Record<string, unknown> = {}) {
  const ifs = new FakeIfs().offers(eventCreate.requires);
  const live = new FakeEvents(ifs);
  const sql = new FakeQuickReports(ifs, [["all_objects", { columns: ["OBJECT_NAME", "STATUS"], rows: () => [...live.triggers].map(([name, t]) => [name, t.status]) }]]);
  const conns = ifs.connections(entry);
  conns.session().state.sql = { spacingMs: 0 };
  const changes = () => ifs.seen.filter((x) => x.method !== "GET" && !x.path.startsWith("QuickReportHandling")).map((x) => x.path);
  return { ifs, live, sql, ctx: { conns }, changes };
}
const order = { lu: "SalesOrder", table: "SALES_ORDER_TAB", fire_on: ["new" as const, "modify" as const], action_sql: "BEGIN NULL; END;" };
const ID26 = "C_" + "ORDER_".repeat(4);

test("events: a new id has room for what IFS adds to it; an existing longer one keeps working", async () => {
  assert.equal(ID26.length, 26);
  const { live, ctx, changes } = setup();
  assert.match(await eventCreate.run(ctx, { ...order, event_id: ID26 }), /DRY RUN/);
  for (const apply of [false, true]) {
    assert.match(await eventCreate.run(ctx, { ...order, event_id: ID26 + "X", apply }), /has 27 characters; a new event can have 26 at most.*Choose a shorter one/);
  }
  assert.match(await eventCreate.run(ctx, { ...order, event_id: "C-ORDER" }), /must be capitals, digits and _ \(26 at most for a new event, 32 for an existing one\)/);
  assert.deepEqual(changes(), []);

  // Events that programs call have no triggers, so a long id is no problem there.
  live.add("SalesOrder", "ORDER_CONFIRMATION_WAS_PRINTED", []);
  const called = await eventCreate.run(ctx, { lu: "SalesOrder", event_id: "ORDER_CONFIRMATION_WAS_PRINTED", action_sql: "BEGIN NULL; END;" });
  assert.match(called, /DRY RUN/);
  assert.doesNotMatch(called, /Careful/);

  // One on a table, made before this limit: IFS cannot switch it on, and the dry run says why.
  live.add("SalesOrder", ID26 + "X", ["ModifyRow"], false);
  const args = { lu: "SalesOrder", event_id: ID26 + "X", action_number: "0", enabled: true };
  assert.match(await eventActionUpdate.run(ctx, args), /DRY RUN[^]*Careful: IFS cannot switch this event on. Its id has 27 characters/);
  assert.match(await eventActionUpdate.run(ctx, { ...args, apply: true }), /FAILED[^]*ORA-06502/);
});

test("events: an id that another LU uses is refused before anything is sent", async () => {
  const { live, ctx, changes } = setup();
  live.add("Invoice", "C_CHECK_DATE", ["ModifyRow"]);
  for (const apply of [false, true]) {
    assert.match(await eventCreate.run(ctx, { ...order, event_id: "c_check_date", apply }), /The id C_CHECK_DATE is already used on Invoice\..*Nothing changed: choose another id, or give that LU/);
  }
  // Without knowing the ids that are used, nothing is created either.
  live.listStatus = 403;
  assert.match(await eventCreate.run(ctx, { ...order, event_id: "C_CHECK_OTHER", apply: true }), /Could not check whether the event exists: .*No access/);
  assert.deepEqual(changes(), []);
  assert.equal(live.triggers.get("C_CHECK_DATE_EVU")?.lu, "Invoice");
});

test("events: after switching on, the triggers are looked up in the database", async () => {
  const { live, sql, ctx } = setup();
  const off = await eventCreate.run(ctx, { ...order, event_id: "C_ORDER_NOTE", new_columns: ["NOTE"], apply: true });
  assert.match(off, /^Created\/updated SalesOrder\.C_ORDER_NOTE/);
  assert.equal(live.events[0].EventEnable, false);
  const update = (change: { enabled?: boolean; description?: string; apply?: boolean }) =>
    eventActionUpdate.run(ctx, { lu: "SalesOrder", event_id: "C_ORDER_NOTE", action_number: "0", ...change });
  const quiet = [off, await update({ enabled: true }), await update({ description: "new text", apply: true })];
  const on = await update({ enabled: true, apply: true });
  const saves = sql.saves.length;
  quiet.push(await update({ enabled: false, apply: true }));
  assert.match(on, /Checked: the database has triggers C_ORDER_NOTE_EVI, C_ORDER_NOTE_EVU\./);
  for (const answer of quiet) assert.doesNotMatch(answer, /WARNING|Careful|checked/i, "nothing was switched on, so nothing is looked up");
  assert.deepEqual([saves, sql.saves.length], [1, 1]);
  assert.match(sql.saves.at(-1)!.sql, /object_type = 'TRIGGER' AND object_name IN \('C_ORDER_NOTE_EVI', 'C_ORDER_NOTE_EVU'\)/);

  const both = await eventCreate.run(ctx, { ...order, fire_on: ["remove"], event_id: "C_ORDER_GONE", enable_action: true, apply: true });
  assert.match(both, /enable action 0 - done[^]*Checked: the database has trigger C_ORDER_GONE_EVD\.[^]*C_ORDER_GONE: enabled/);
  assert.doesNotMatch(both + on, /WARNING|Careful/);
});

test("events: one that is switched on but will not run is reported, and the change still counts as done", async () => {
  const { live, sql, ctx } = setup();
  const create = (event_id: string) => eventCreate.run(ctx, { ...order, event_id, enable_action: true, apply: true });
  const switchOn = (event_id: string) => eventActionUpdate.run(ctx, { lu: "SalesOrder", event_id, action_number: "0", enabled: true, apply: true });
  live.outcome = null;
  assert.match(await create("C_LOST"), /^Created\/updated[^]*WARNING: triggers C_LOST_EVI, C_LOST_EVU not found in the database[^]*Switch the action off and on again/);
  live.outcome = "INVALID";
  assert.match(await create("C_BROKEN"), /^Created\/updated[^]*WARNING: the database does not accept triggers C_BROKEN_EVI, C_BROKEN_EVU\. Saving records of SALES_ORDER_TAB can fail/);
  live.outcome = "VALID";

  // The action was on already, but somebody switched the event itself off: IFS does nothing then.
  live.add("SalesOrder", "C_EVENT_OFF", ["NewRow"]).EventEnable = false;
  assert.match(await switchOn("C_EVENT_OFF"), /^Changed action 0[^]*WARNING: the action is enabled, but the event itself is off/);

  // An event that programs call has no trigger to look for.
  live.add("SalesOrder", "ORDER_WAS_PRINTED", [], false);
  const before = sql.saves.length;
  assert.match(await switchOn("ORDER_WAS_PRINTED"), /^Changed action 0/);
  assert.equal(sql.saves.length, before);

  const noSql = setup({ sqlHelper: false });
  assert.match(await eventCreate.run(noSql.ctx, { ...order, event_id: "C_ORDER_NOTE", enable_action: true, apply: true }), /^Created\/updated[^]*could not be checked: Read-only SQL is turned off/);
});

test("events: two events that share an id are pointed out before one stops the other", async () => {
  const { ifs, live, ctx } = setup();
  live.add("Invoice", "C_CHECK_DATE", ["ModifyRow"]);
  live.add("SalesOrder", "C_CHECK_DATE", ["NewRow", "ModifyRow"], false);
  const mine = { lu: "SalesOrder", event_id: "C_CHECK_DATE", action_number: "0" };
  const careful = /Careful: Invoice\.C_CHECK_DATE has the same id and so the same trigger C_CHECK_DATE_EVU\. IFS keeps only one of that name/;
  assert.match(await eventActionUpdate.run(ctx, { ...mine, enabled: true }), careful);
  assert.match(await eventCreate.run(ctx, { lu: "SalesOrder", event_id: "C_CHECK_DATE", action_sql: "BEGIN NULL; END;" }), careful);
  assert.equal(live.triggers.get("C_CHECK_DATE_EVU")?.lu, undefined, "adding the switched-off event removed the trigger, as in IFS");

  // Other changes of an action leave the triggers alone.
  const seen = ifs.seen.length;
  assert.doesNotMatch(await eventActionUpdate.run(ctx, { ...mine, description: "new text" }), /Careful/);
  assert.ok(!ifs.seen.slice(seen).some((x) => x.path.startsWith("CustomEventHandling.svc/FndEvents?")));

  // Different kinds of change have different triggers.
  live.add("Invoice", "C_CHECK_NAME", ["ModifyRow"]);
  live.add("SalesOrder", "C_CHECK_NAME", ["NewRow"], false);
  assert.doesNotMatch(await eventActionUpdate.run(ctx, { ...mine, event_id: "C_CHECK_NAME", enabled: true }), /Careful/);
});

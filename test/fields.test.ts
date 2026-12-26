/** Custom fields: the first field of an LU, configurations that IFS cannot publish, and deleting a field. */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FakeFields, FakeIfs, FakeQuickReports } from "./fake-ifs.js";
import { customFieldCreate, customFieldDelete, customFields, customFieldsPublish } from "../src/tools/customFields.js";

process.env.IFS_CONNECTOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "icc-fields-"));

function setup(entry: Record<string, unknown> = {}) {
  const ifs = new FakeIfs().offers([...customFieldCreate.requires!, ...customFieldDelete.requires!]);
  const live = new FakeFields(ifs);
  const sql = new FakeQuickReports(ifs, [["FROM custom_fields", { columns: ["TABLE_NAME"], rows: () => live.tableOf() }]]);
  const conns = ifs.connections(entry);
  conns.session().state.sql = { spacingMs: 0 };
  const changes = () => ifs.seen.filter((x) => x.method !== "GET" && !x.path.startsWith("QuickReportHandling")).map((x) => x.method + " " + x.path.replace("EntityConfigHandling.svc/", ""));
  return { ifs, live, sql, ctx: { conns }, changes };
}
const owner = { lu: "SalesOrder", attribute: "C_OWNER", prompt: "Owner", length: 250, publish: true };

test("fields: the first field of an LU is created with the LU's type, so that IFS can publish it", async () => {
  const { ifs, live, sql, ctx, changes } = setup();
  assert.match(await customFields.run(ctx, { lu: "SalesOrder" }), /no custom field configuration yet[^]*No custom fields on SalesOrder/);
  assert.match(await customFieldsPublish.run(ctx, { lu: "SalesOrder" }), /has no custom fields; nothing to publish/);
  const dry = await customFieldCreate.run(ctx, owner);
  assert.match(dry, /DRY RUN[^]*"LogicalUnitType":"EntityWithState"[^]*5\. publish SalesOrder's/);
  assert.doesNotMatch(dry, /Not checked/);
  assert.deepEqual(changes(), []);

  assert.match(await customFieldCreate.run(ctx, { ...owner, apply: true }), /Created SalesOrder\.C_OWNER[^]*5\. publish SalesOrder's.* - done[^]*Published: yes/);
  assert.equal(live.configs.get("SalesOrder")!.table, "SALES_ORDER_CFT");
  assert.equal(sql.saves.length, 0, "no SQL is needed for an LU without custom fields");
  // The simulated IFS refuses what the real one refuses: without the type, publishing fails.
  const old = new FakeIfs();
  const bare = new FakeFields(old);
  bare.create({ Lu: "SalesOrder", AttributeName: "C_OWNER" });
  assert.equal(bare.configs.get("SalesOrder")!.table, null);
  assert.equal(ifs.seen.filter((x) => x.path.endsWith("/Publish")).length, 1);
});

test("fields: a further field works as before, without and with a published configuration", async () => {
  const { live, sql, ctx } = setup();
  live.create({ Lu: "SalesOrder", LogicalUnitType: "EntityWithState", AttributeName: "C_FIRST" });
  assert.match(await customFieldCreate.run(ctx, { ...owner, publish: false, apply: true }), /Created SalesOrder\.C_OWNER/);
  assert.match(await customFieldsPublish.run(ctx, { lu: "SalesOrder", apply: true }), /Published SalesOrder's custom fields/);
  const asked = sql.saves.length;
  assert.ok(asked > 0);
  assert.match(await customFieldCreate.run(ctx, { ...owner, attribute: "C_THIRD", apply: true }), /Created SalesOrder\.C_THIRD[^]*Published: yes/);
  assert.equal(sql.saves.length, asked, "a published configuration has its table");
});

test("fields: what IFS would refuse later is said before anything is sent", async () => {
  const { live, ctx, changes } = setup();
  for (const apply of [false, true]) {
    const said = (lu: string) => customFieldCreate.run(ctx, { ...owner, lu, apply });
    assert.match(await said("SalesOrdr"), /does not list SalesOrdr among the LUs.*Nothing changed/);
    assert.match(await said("SalesTools"), /SalesTools is an LU of type Utility.*Nothing changed/);
    assert.match(await said("SalesSecret"), /IFS excludes SalesSecret from custom fields.*Nothing changed/);
    assert.match(await said("SalesTotal"), /its base view has no OBJKEY.*Nothing changed/);
  }
  // A configuration without the name of its table: neither another field nor publishing can work.
  live.create({ Lu: "SalesOrder", AttributeName: "C_BROKEN" }, true);
  for (const apply of [false, true]) {
    assert.match(await customFieldCreate.run(ctx, { ...owner, apply }), /configuration is incomplete.*Nothing changed.*\(C_BROKEN\) with ifs_custom_field_delete/);
    assert.match(await customFieldsPublish.run(ctx, { lu: "SalesOrder", apply }), /configuration is incomplete.*\(C_BROKEN\)/);
  }
  assert.deepEqual(changes(), []);

  // The way out: delete that field, create the field again.
  assert.match(await customFieldDelete.run(ctx, { lu: "SalesOrder", attribute: "c_broken", apply: true }), /only custom field: IFS removes the whole configuration[^]*delete the field C_BROKEN - done/);
  assert.equal(live.configs.size, 0);
  assert.match(await customFieldCreate.run(ctx, { ...owner, apply: true }), /Published: yes/);
});

test("fields: without SQL the change goes on, and says what was not checked", async () => {
  const { live, ctx } = setup({ sqlHelper: false });
  live.create({ Lu: "SalesOrder", LogicalUnitType: "EntityWithState", AttributeName: "C_FIRST" });
  assert.match(await customFieldCreate.run(ctx, owner), /DRY RUN[^]*Not checked: whether the existing configuration names its table/);
  // An LU of type Utility can have read-only fields; its configuration has no table, and that is right.
  live.create({ Lu: "SalesTools", LogicalUnitType: "Utility", AttributeName: "C_READ" }, true);
  const dry = await customFieldsPublish.run(ctx, { lu: "SalesTools" });
  assert.match(dry, /DRY RUN/);
  assert.doesNotMatch(dry, /Not checked/);
});

test("fields: only an unpublished field outside of packages can be deleted", async () => {
  const { ifs, live, ctx, changes } = setup();
  live.create({ Lu: "SalesOrder", LogicalUnitType: "EntityWithState", AttributeName: "C_ONE", Prompt: "One" }, true);
  live.create({ Lu: "SalesOrder", AttributeName: "C_TWO", Prompt: "Two" }, true);
  const two = { lu: "SalesOrder", attribute: "C_TWO" };
  const dry = await customFieldDelete.run(ctx, two);
  assert.match(dry, /DRY RUN[^]*cannot be undone[^]*Prompt: Two[^]*1\. delete the field C_TWO\n +DELETE EntityConfigHandling\.svc\/CustomFieldAttributesSet\(Lu='SalesOrder',LuType=IfsApp\.EntityConfigHandling\.CustomObjectsType'CUSTOM_FIELD',AttributeName='C_TWO'\)/);
  assert.doesNotMatch(dry, /only custom field/);
  assert.match(await customFieldDelete.run(ctx, { ...two, attribute: "C_NONE", apply: true }), /has no custom field C_NONE\. Nothing to delete/);
  assert.match(await customFieldDelete.run(ctx, { ...two, attribute: "C_ONE')/X", apply: true }), /attribute must be/);
  live.field("SalesOrder", "C_TWO")!.ApplicationPackage = "SALES_PACK";
  assert.match(await customFieldDelete.run(ctx, { ...two, apply: true }), /belongs to the configuration package SALES_PACK.*Nothing changed/);
  assert.deepEqual(changes(), []);

  live.field("SalesOrder", "C_TWO")!.ApplicationPackage = null;
  assert.match(await customFieldDelete.run(ctx, { ...two, apply: true }), /Deleted SalesOrder\.C_TWO/);
  assert.equal(ifs.seen.find((x) => x.method === "DELETE")!.headers["If-Match"], 'W/"C_TWO"');
  assert.match(await customFieldsPublish.run(ctx, { lu: "SalesOrder", apply: true }), /Published/);
  assert.match(await customFieldDelete.run(ctx, { ...two, attribute: "C_ONE", apply: true }), /C_ONE is published, so it is not deleted here.*Nothing changed/);
  assert.ok(live.field("SalesOrder", "C_ONE"));
  // A read-only environment never changes.
  const locked = setup({ readOnly: true });
  locked.live.create({ Lu: "SalesOrder", LogicalUnitType: "Entity", AttributeName: "C_ONE" });
  assert.match(await customFieldDelete.run(locked.ctx, { ...two, attribute: "C_ONE", apply: true }), /Nothing was changed: UAT is read-only/);
  assert.deepEqual(locked.changes(), []);
});

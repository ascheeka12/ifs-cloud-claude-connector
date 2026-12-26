/** Quick Reports: the test run after saving must not call a report wrong that only needs a moment, or a value. */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FakeIfs, FakeQuickReports } from "./fake-ifs.js";
import { staleRetry } from "../src/ifs/client.js";
import { quickReport, registering } from "../src/tools/quickReports.js";

process.env.IFS_CONNECTOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "icc-reports-"));

const badRequest = (message: string) => ({ status: 400, body: { error: { code: "REQUEST_ERROR", message: "Malformed Request.", details: [{ message }] } } });
const outdated = { status: 503, body: { error: { code: "MI_MODIFIED_ERROR", message: "Cached Service metadata is outdated. Please try again." } } };

/**
 * A simulated IFS with one Quick Report of the user, number 77. Its servers learn
 * a saved report only after `late` more calls: a new one is unknown until then, an
 * old one still has the parameters it had before.
 */
function setup(late = 0, saved = "") {
  const ifs = new FakeIfs().offers(quickReport.requires);
  new FakeQuickReports(ifs, []); // the private helper for read-only SQL
  const report = { sql: saved, served: saved, late, calls: [] as string[], outdated: 0, refuse: "" };
  const names = (sql: string) => [...new Set([...sql.matchAll(/&(?:\[M\])?(\w+)/g)].map((m) => m[1]))].sort().join();
  ifs.on("POST", /^QuickReportHandling\.svc\/QuickReportVirtualSet$/, (r) => {
    report.sql = (r.body as { SqlExpression: string }).SqlExpression;
    return { body: { Objkey: "K" } };
  });
  ifs.on("POST", /^QuickReportHandling\.svc\/SaveNewAction$/, () => ({ body: { value: 77 } }));
  ifs.on("GET", /^QuickReportHandling\.svc\/QuickReportSet\(QuickReportId=77\)/, () => ({ body: { QuickReportId: 77, Description: "Open orders", QrType: "SQLStatement", SqlExpression: report.sql } }));
  ifs.on("PATCH", /^QuickReportHandling\.svc\/QuickReportSet\(QuickReportId=77\)/, (r) => {
    report.sql = (r.body as { SqlExpression: string }).SqlExpression;
    return { body: {} };
  });
  ifs.on("GET", /^QuickReports\.svc\/QuickReport_77\(/, (r) => {
    const args = /\((.*)\)\?/.exec(r.path)![1];
    report.calls.push(args);
    if (report.outdated-- > 0) return outdated;
    if (report.late > 0) report.late--;
    else report.served = report.sql;
    if (!report.served) return badRequest("Cannot find EntitySet, Singleton, ActionImport or FunctionImport with name 'QuickReport_77'.");
    const given = [...args.matchAll(/(\w+)=(?:'(?:[^']|'')*'|null)/g)].map((m) => m[1]);
    if (given.sort().join() !== names(report.served)) return badRequest(`The function import 'QuickReport_77' has no function with parameters '[${given.join(", ")}]'.`);
    if (report.refuse) return badRequest(report.refuse);
    return { body: { value: [{ C1_ORDER_NO: "A1", C2_SITE: "10" }] } };
  });
  const conns = ifs.connections();
  conns.session().state.sql = { spacingMs: 0 };
  return { report, ctx: { conns } };
}

/** Do not wait for real between the calls of a test run. */
async function quickly(run: () => Promise<void>) {
  const usual = { ...registering };
  const retries = staleRetry.delaysMs;
  Object.assign(registering, { waitMs: 60, everyMs: 1 });
  staleRetry.delaysMs = [];
  try {
    await run();
  } finally {
    Object.assign(registering, usual);
    staleRetry.delaysMs = retries;
  }
}
const create = { title: "Open orders", sql: "select order_no, site from sales_order", apply: true };

test("reports: the test run waits until IFS knows a new report, or the new parameters of an old one", () =>
  quickly(async () => {
    const fresh = setup(3);
    assert.match(await quickReport.run(fresh.ctx, create), /^Created Quick Report 77[^]*Test run \(first rows\):[^]*A1\s+10/);
    assert.equal(fresh.report.calls.length, 4);

    const changed = setup(2, "select order_no, site from sales_order");
    const sql = "select order_no, site from sales_order where site = '&SITE'";
    assert.match(await quickReport.run(changed.ctx, { quick_report_id: "77", sql, test_params: { SITE: "10" }, apply: true }), /^Changed Quick Report 77[^]*Test run \(first rows\):[^]*A1\s+10/);
    assert.deepEqual(changed.report.calls, ["SITE='10'", "SITE='10'", "SITE='10'"]);

    const slow = setup();
    slow.report.outdated = 2;
    assert.match(await quickReport.run(slow.ctx, create), /Test run \(first rows\)/);

    const never = setup(1e9);
    const start = Date.now();
    const out = await quickReport.run(never.ctx, create);
    assert.ok(Date.now() - start < 2_500, "it gives up in time");
    assert.match(out, /^Created Quick Report 77[^]*Test run: IFS does not know the saved version of the report everywhere yet \(.*Cannot find EntitySet.*\)\. It is saved/);
    assert.doesNotMatch(out, /failed/i);
  }));

test("reports: the test run gives every parameter, spelled as in the SQL", () =>
  quickly(async () => {
    const { report, ctx } = setup();
    const sql = "select order_no, site from sales_order where order_no = '&order_no' and site like nvl('&Site', '%')";
    const dry = await quickReport.run(ctx, { ...create, sql, apply: false });
    assert.match(dry, /DRY RUN[^]*Users will be asked for: order_no, Site\n/);
    // Names in any capitals fit; an optional parameter without a value is left empty, as a user may do.
    assert.match(await quickReport.run(ctx, { ...create, sql, test_params: { "&Order_NO": "O'1" } }), /Test run with Site left empty \(first rows\):[^]*A1\s+10/);
    assert.deepEqual(report.calls, ["order_no='O''1',Site=null"]);
  }));

test("reports: a missing mandatory value or a real error is named, without waiting", () =>
  quickly(async () => {
    const { report, ctx } = setup();
    const sql = "select order_no, site from sales_order where company = '&[M]COMPANY' and site = '&SITE'";
    const without = await quickReport.run(ctx, { ...create, sql, test_params: { SITE: "10" } });
    assert.match(without, /^Created Quick Report 77[^]*Test run: not done, because the report needs a value for COMPANY\. .*QuickReport_77\(COMPANY='\.\.\.',SITE='\.\.\.'\)\?\$top=3/);
    assert.equal(report.calls.length, 0);

    report.refuse = "ORA-01722: invalid number";
    assert.match(await quickReport.run(ctx, create), /Test run failed: .*ORA-01722/);
    assert.equal(report.calls.length, 1);
  }));

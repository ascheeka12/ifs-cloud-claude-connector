import test from "node:test";
import assert from "node:assert/strict";
import { classifyIfsCloudHost } from "../src/core/hosts.js";
import { parseHostList, parseReadOnly, resolveEntry } from "../src/core/config.js";
import { checkPath } from "../src/ifs/client.js";
import { csvValue, toCsv } from "../src/core/csv.js";
import { stripComments, isReadOnlyQuery, columnKey } from "../src/ifs/sql.js";
import { readCsdl, missingIn } from "../src/ifs/capabilities.js";
import { reportParameters } from "../src/tools/quickReports.js";
import { rankGuides } from "../src/tools/guides.js";
import { renewMargin } from "../src/auth/session.js";

test("hosts: stages, production and build hosts", () => {
  assert.deepEqual(classifyIfsCloudHost("acme-uat.ifs.cloud"), { host: "acme-uat.ifs.cloud", label: "UAT", production: false, recognised: true });
  assert.equal(classifyIfsCloudHost("https://acme-dev2.ifs.cloud/")?.label, "DEV2");
  assert.equal(classifyIfsCloudHost("acme.ifs.cloud")?.production, true);
  assert.equal(classifyIfsCloudHost("acme-x.build.ifs.cloud")?.production, false);
  assert.equal(classifyIfsCloudHost("big-company.ifs.cloud")?.production, true, "a dash without a known stage is still production");
  assert.equal(classifyIfsCloudHost("ifs.example.com"), null);
});

test("config: production refused unless allowed, then read-only", () => {
  assert.match(String(resolveEntry("P", { host: "acme.ifs.cloud" })), /PRODUCTION/);
  const p = resolveEntry("P", { host: "acme.ifs.cloud", allowProduction: true });
  assert.ok(typeof p !== "string" && p.readOnly && p.production);
  const u = resolveEntry("UAT", { host: "acme-uat.ifs.cloud" });
  assert.ok(typeof u !== "string" && !u.readOnly && u.sqlHelper);
});

test("config: a custom domain must say whether it is production", () => {
  assert.match(String(resolveEntry("X", { host: "ifs.example.com" })), /must say "production"/);
  const ok = resolveEntry("X", { host: "ifs.example.com", production: false });
  assert.ok(typeof ok !== "string" && !ok.production);
});

test("config: host list and read-only list", () => {
  assert.deepEqual(Object.keys(parseHostList("acme-cfg.ifs.cloud, TEST1=acme-uat.ifs.cloud")), ["CFG", "TEST1"]);
  assert.deepEqual(parseHostList("${user_config.environments}"), {});
  assert.throws(() => parseHostList("acme-uat.ifs.cloud,other-uat.ifs.cloud"), /both called UAT/);
  assert.deepEqual(parseReadOnly("*", ["A", "B"]), ["A", "B"]);
  assert.throws(() => parseReadOnly("C", ["A"]), /not configured/);
});

test("paths: the bearer token cannot leave the host", () => {
  assert.equal(checkPath("/CustomerHandling.svc/CustomerSet?$top=1"), "CustomerHandling.svc/CustomerSet?$top=1");
  for (const bad of ["https://evil.com/x", "//evil.com/x", "@evil.com/x", "../x", "a/../../b", "a\\b", "x%2F..%2Fy", ""]) {
    assert.throws(() => checkPath(bad), Error, bad);
  }
});

test("csv: quoting and formula neutralising", () => {
  assert.equal(csvValue("=SUM(A1)"), "'=SUM(A1)");
  assert.equal(csvValue("-x"), "'-x");
  assert.equal(csvValue("-12.5"), "-12.5");
  assert.equal(csvValue('a,"b"'), '"a,""b"""');
  assert.equal(csvValue(12), "12");
  assert.ok(toCsv(["A"], [{ A: 1 }]).startsWith("﻿A\r\n1\r\n"));
});

test("sql: comments, read-only check, column keys", () => {
  assert.equal(stripComments("select 'a--b' -- c\n from dual; "), "select 'a--b' \n from dual");
  assert.equal(stripComments("/* x */ select 1 from dual"), "select 1 from dual");
  assert.ok(isReadOnlyQuery("WITH x AS (select 1 from dual) select * from x"));
  assert.ok(!isReadOnlyQuery("delete from x"));
  assert.equal(columnKey("COUNT(*)"), "COUNT___");
});

test("capabilities: CSDL reading and missing parts", () => {
  const csdl = readCsdl({
    IfsApp: {
      Customer: { $Kind: "EntityType", CustomerId: {}, Name: {}, Lines: { $Kind: "NavigationProperty", $Type: "IfsApp.Line" } },
      Line: { $Kind: "EntityType", LineNo: {} },
      DoIt: [{ $Parameter: [{ $Name: "Objkey", $Type: "Edm.String" }] }],
      Close: [{ $IsBound: true, $Parameter: [{ $Name: "it", $Type: "IfsApp.Customer" }] }],
      Container: { $Kind: "EntityContainer", CustomerSet: { $Type: "IfsApp.Customer" }, DoIt: { $Action: "IfsApp.DoIt" } },
    },
  });
  assert.deepEqual(missingIn({ kind: "set", projection: "P", set: "CustomerSet", fields: ["Name"], nav: "Lines", navFields: ["LineNo"], bound: "Close" }, csdl), []);
  assert.deepEqual(missingIn({ kind: "set", projection: "P", set: "CustomerSet", fields: ["Nope"] }, csdl), ["P: CustomerSet has no field Nope"]);
  assert.deepEqual(missingIn({ kind: "operation", projection: "P", name: "DoIt", params: ["Objkey", "X"] }, csdl), ["P: DoIt has no parameter X"]);
  assert.deepEqual(missingIn({ kind: "set", projection: "P", set: "Gone" }, csdl), ["P: entity set Gone is not there"]);
});

test("quick report parameters", () => {
  assert.deepEqual(reportParameters("select * from &AO.customer_order where company = &[M]COMPANY and site = &SITE or x = &company"), [
    { name: "COMPANY", mandatory: true },
    { name: "SITE", mandatory: false },
  ]);
});

test("quick report parameters keep the spelling of the SQL, which IFS wants in a call", () => {
  assert.deepEqual(reportParameters("select 1 from dual where a = '&order_no' or b = '&[M]Order_No' or c = '&Site'"), [
    { name: "order_no", mandatory: true },
    { name: "Site", mandatory: false },
  ]);
});

test("guides: ranking", () => {
  const g = (slug: string, title: string, summary: string) => ({ slug, title, summary, file: "", own: false });
  const ranked = rankGuides([g("odata-basics", "OData basics", "filters and enums"), g("sales-orders", "Customer orders", "orders and lines")], "customer orders");
  assert.equal(ranked[0].guide.slug, "sales-orders");
  assert.equal(rankGuides([g("a", "A", "")], "a")[0].score, 1000);
});

test("token renewal margin scales with lifetime", () => {
  assert.equal(renewMargin(0, 180_000), 18_000);
  assert.equal(renewMargin(0, 10_000), 5_000);
  assert.equal(renewMargin(0, 3_600_000), 30_000);
});

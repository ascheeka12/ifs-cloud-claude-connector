/** Read-only SQL: every answer must belong to its own query, although all of them share one helper report. */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FakeIfs, FakeQuickReports, type FakeTable } from "./fake-ifs.js";
import { fillParams, probeSql, runQuery } from "../src/ifs/sql.js";
import { exportCsv, sql as ifsSql } from "../src/tools/data.js";

process.env.IFS_CONNECTOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "icc-sql-"));

type Options = ConstructorParameters<typeof FakeQuickReports>[2];

/** A simulated IFS with these answers, and sessions of the same user that do not wait between saves. */
function setup(answers: [string, FakeTable][], opts: Options = {}, spacingMs = 0) {
  const ifs = new FakeIfs();
  const report = new FakeQuickReports(ifs, answers, opts);
  const connections = () => {
    const conns = ifs.connections();
    conns.session().state.sql = { spacingMs };
    return conns;
  };
  const conns = connections();
  return { ifs, report, conns, s: conns.session(), another: () => connections().session() };
}

const total = (n: number): FakeTable => ({ columns: ["TOTAL"], rows: [[n]] });
const years: [string, FakeTable][] = [
  ["y = 2025", total(2025)],
  ["y = 2026", total(2026)],
];
const q2025 = "select sum(v) total from t where y = 2025";
const q2026 = "select sum(v) total from t where y = 2026";
const values = (r: { data: Record<string, unknown>[] }) => r.data.map((row) => Object.values(row));
const numbers = (n: number) => Array.from({ length: n }, (_, i) => [i + 1]);

test("SQL: parallel queries with the same column names each get their own result", async () => {
  const { report, s, another } = setup(years, { refuse: (sql) => /from nowhere/.test(sql) && "ORA-00942: table or view does not exist" }, 40);
  const other = another(); // e.g. the same environment configured under two names
  await Promise.all([s.accessToken(), other.accessToken()]);
  const got = await Promise.all([runQuery(s, q2025, { maxRows: 5 }), runQuery(s, q2026, { maxRows: 5 }), runQuery(other, q2025, { maxRows: 5 }), runQuery(other, q2026, { maxRows: 5 })]);
  assert.deepEqual(got.map(values), [[[2025]], [[2026]], [[2025]], [[2026]]]);
  assert.equal(report.saves.length, 4, "they waited for each other, so no answer had to be asked again");
  for (let i = 1; i < report.saves.length; i++) assert.ok(report.saves[i].at - report.saves[i - 1].at >= 35, "saves are spaced across sessions");
  // A failing query does not block the ones behind it.
  const [bad, good] = await Promise.allSettled([runQuery(s, "select x from nowhere", { maxRows: 1 }), runQuery(s, q2025, { maxRows: 1 })]);
  assert.equal(bad.status, "rejected");
  assert.equal(good.status, "fulfilled");
});

test("SQL: a late answer with the same column names is never returned", async () => {
  const late = setup(years, { served: q2025, lag: 1 });
  assert.deepEqual(values(await runQuery(late.s, q2026, { maxRows: 5 })), [[2026]]);
  assert.equal(late.report.saves.length, 2, "asked again once");

  // Another app replaces the SQL between this query's save and its read.
  const shared = setup(years, { beforeRead: (n) => n === 1 && shared.report.save(q2025) });
  assert.deepEqual(values(await runQuery(shared.s, q2026, { maxRows: 5 })), [[2026]]);

  // IFS never catches up: refused instead of shown.
  const stuck = setup(years, { served: q2025, lag: 99 });
  await assert.rejects(runQuery(stuck.s, q2026, { maxRows: 5 }), /another query's result, so it was not used/);
  assert.equal(stuck.report.saves.length, 3);
});

test("SQL: an empty result is proven, not assumed", async () => {
  const answers: [string, FakeTable][] = [
    ["from nothing", { columns: ["ORDER_NO"], rows: [] }],
    ["from orders", { columns: ["ORDER_NO"], rows: [["A"]] }],
  ];
  const empty = setup(answers);
  const r = await runQuery(empty.s, "select order_no from nothing", { maxRows: 5 });
  assert.deepEqual([r.columns, r.data, r.more, r.hidden], [["ORDER_NO"], [], false, []]);
  assert.equal(empty.report.saves.length, 1);
  assert.match(await ifsSql.run({ conns: empty.conns }, { sql: "select order_no from nothing" }), /\] 0 rows \(\d+ ms\)\.$/);

  // An earlier query's empty answer is not taken for this one's.
  const before = setup(answers, { served: "select order_no from nothing", lag: 1 });
  assert.deepEqual(values(await runQuery(before.s, "select order_no from orders", { maxRows: 5 })), [["A"]]);
});

test("SQL: rows keep the statement's order, limited to max_rows, without the marker", async () => {
  const { report, conns, s } = setup([["from list", { columns: ["N"], rows: numbers(12) }]], { shuffle: true, pageSize: 4 });
  const some = await runQuery(s, "select n from list order by n", { maxRows: 10 });
  assert.deepEqual(some.data, numbers(10).map(([n]) => ({ C1_N: n })));
  assert.deepEqual([some.keys, some.columns, some.more], [["C1_N"], ["N"], true]);
  assert.match(report.sql, /ROWNUM <= 11\b.*ORDER BY q\.TRN_[0-9A-F]{8}$/);
  const all = await runQuery(s, "select n from list order by n", { maxRows: 12 });
  assert.deepEqual([all.data.length, all.more], [12, false]);
  assert.equal(new Set(report.saves.map((x) => /TRN_\w+/.exec(x.sql)![0])).size, 2, "every run has its own marker");

  const text = await ifsSql.run({ conns }, { sql: "select n from list order by n", max_rows: 3 });
  assert.deepEqual(text.split("\n").slice(1), ["N", "1", "2", "3"]);
  assert.match(text, /3 rows shown; more exist/);
});

test("SQL: columns IFS leaves out are named instead of failing the query", async () => {
  const { report, conns, s } = setup([
    ["from only", { columns: ["OBJID"], rows: [["x"], ["y"]] }],
    ["from currency", { columns: ["CODE", "OBJKEY", "OBJVERSION"], rows: [["AED", "k", "v"], ["USD", "k", "v"]] }],
  ]);
  const r = await runQuery(s, "select code, objkey, objversion from currency", { maxRows: 5 });
  assert.deepEqual([r.columns, values(r), r.hidden], [["CODE"], [["AED"], ["USD"]], ["OBJKEY", "OBJVERSION"]]);
  assert.equal(report.saves.length, 1, "not mistaken for a late answer");

  const text = await ifsSql.run({ conns }, { sql: "select code, objkey, objversion from currency" });
  assert.match(text, /IFS leaves out columns named OBJKEY, OBJVERSION\..*objkey AS object_key\.\nCODE\nAED\nUSD$/);
  const none = await ifsSql.run({ conns }, { sql: "select objid from only" });
  assert.match(none, /2 rows .*\nIFS leaves out columns named OBJID\..*objid AS object_id\.$/);
});

test("SQL: a report locked by another app is tried again", async () => {
  const busy = setup(years, { locked: 2 });
  assert.deepEqual(values(await runQuery(busy.s, q2025, { maxRows: 5 })), [[2025]]);
  assert.equal(busy.report.lockHits, 2);

  const blocked = setup(years, { locked: 99 });
  await assert.rejects(runQuery(blocked.s, q2025, { maxRows: 5 }), /stayed in use by another app.*currently locked/);
  assert.equal(blocked.report.lockHits, 4, "gives up after a few tries, without trying another form of the statement");
});

test("SQL: values of &NAME parameters are written into the statement", () => {
  const same = (sql: string, params: Record<string, string>, want: string) => assert.equal(fillParams(sql, params), want);
  same("select '&WORD' w from dual", { WORD: "it's" }, "select 'it''s' w from dual");
  same("select * from t where id = &ID and name like '%&[M]NAME%'", { id: "5", "&Name": "x" }, "select * from t where id = '5' and name like '%x%'");
  same("select '&A' a, '&AB' b from dual", { A: "1", AB: "" }, "select '1' a, '' b from dual");
  same("select $1 from t where a = '&A'", { A: "$& $1" }, "select $1 from t where a = '$& $1'");
  same("select * from t where name = '&NAME'", { NAME: "R&D" }, "select * from t where name = ('R'||CHR(38)||'D')");
  same("select * from &AO.customer_order, &appowner.site", {}, "select * from customer_order, site");

  assert.throws(() => fillParams("select '&WORD' from dual"), /^Error: &WORD in the SQL has no value: give WORD in params\. For a plain & in a text write CHR\(38\)/);
  assert.throws(() => fillParams("select 1 from t where a = '&YEAR&MONTH'", { YEAR: "2026" }), /&MONTH in the SQL has no value/);
  assert.throws(() => fillParams("select 1 from t where a like '%&NAME%' or b = 'x&[M]B'", { NAME: "x" }), /&B in the SQL has no value/);
  assert.throws(() => fillParams("select &1 from t"), /&1 in the SQL has no value/);
  assert.throws(() => fillParams("select 1 from t", { COMPANY: "10" }), /params has a value for COMPANY, but the SQL has no &COMPANY\./);
  assert.throws(() => fillParams("select 1 from t where a = nex&AO.tval"), /&AO in the SQL has no value/, "leaving out the prefix never joins two words");
});

test("SQL: a plain & stays a plain &", () => {
  // IFS runs these as they are.
  for (const sql of ["select 'Smith & Sons' a, '&' b, 'it''s 5&%' c, 'x&''y' d from dual", 'select sum(v) "Sales & Marketing" from t', 'select "It\'s" , \'a\'\'b\' from t -- x']) assert.equal(fillParams(sql), sql);
  // It would take these for parameters.
  const same = (sql: string, want: string, params?: Record<string, string>) => assert.equal(fillParams(sql, params), want);
  same("select * from t where name in ('R&D', 'A&1', 'M&S & Co')", "select * from t where name in (('R'||CHR(38)||'D'), ('A'||CHR(38)||'1'), ('M'||CHR(38)||'S & Co'))");
  same("select 'a&-b' x, '&(c)' y, 'A&B&C' z from dual", "select ('a'||CHR(38)||'-b') x, (''||CHR(38)||'(c)') y, ('A'||CHR(38)||'B'||CHR(38)||'C') z from dual");
  same("select 'É&D' x from t where c = '&C'", "select ('É'||CHR(38)||'D') x from t where c = '1'", { C: "1" });
  same("select 'R&D' x from dual", "select 'R1' x from dual", { D: "1" });
  same('select 1 "R&D" from dual', 'select 1 "R_D" from dual');
  assert.throws(() => fillParams("select 1 from t where a = 2 &- 1"), /Outside a text an & is only possible as &NAME/);
});

test("SQL: IFS never gets a parameter, and a server that still expects some is asked again", async () => {
  const answers: [string, FakeTable][] = [
    ["'it''s'", { columns: ["WORD"], rows: [["it's"]] }],
    ["y = 2025", total(2025)],
  ];
  const { report, s } = setup(answers);
  assert.deepEqual(values(await runQuery(s, "select '&WORD' word from dual", { maxRows: 5, params: { WORD: "it's" } })), [["it's"]]);
  await assert.rejects(runQuery(s, "select '&WORD' word from dual", { maxRows: 5 }), /&WORD in the SQL has no value/);
  assert.deepEqual([report.saves.length, report.saves.some((x) => x.sql.includes("&"))], [1, false]);

  // Another app ran a query with parameters: some servers of IFS refuse ours for a while, also between two pages.
  const after = setup(answers, { unaware: 20 });
  assert.deepEqual(values(await runQuery(after.s, q2025, { maxRows: 5 })), [[2025]]);
  assert.equal(after.report.saves.length, 1, "saving again would not help");
  const pages = setup([["from list", { columns: ["N"], rows: numbers(9) }]], { pageSize: 4, beforeRead: (n) => n === 2 && (pages.report.unaware = 6) });
  assert.deepEqual(values(await runQuery(pages.s, "select n from list", { maxRows: 9 })), numbers(9));
  const never = setup(answers, { unaware: 999 });
  await assert.rejects(runQuery(never.s, q2025, { maxRows: 5 }), /still expects the parameters of an earlier query\. Please ask again/);
  assert.equal(never.report.saves.length, 1);
});

test("SQL: a statement IFS accepts only as written still runs, and wrong ones say why", async () => {
  const refuse = (sql: string) => /LEFT JOIN/.test(sql) && "ORA-00997: illegal use of LONG datatype";
  const answers: [string, FakeTable][] = [["from special", { columns: ["N", "OBJKEY"], rows: [[7, "k"]] }]];
  const odd = setup(answers, { refuse });
  const r = await runQuery(odd.s, "select n, objkey from special", { maxRows: 5 });
  assert.deepEqual([r.columns, values(r), r.hidden], [["N"], [[7]], ["OBJKEY"]]);

  // Without a marker of its own it still never gets the answer of a statement with the same columns:
  // neither an earlier one that IFS keeps serving, nor one another app saves after this one's last save.
  const theirs = "select n, objkey from other";
  const both: [string, FakeTable][] = [...answers, ["from other", { columns: ["N", "OBJKEY"], rows: [[8, "k"]] }]];
  const late = setup(both, { refuse, served: theirs, lag: 2 });
  assert.deepEqual(values(await runQuery(late.s, "select n, objkey from special", { maxRows: 5 })), [[7]]);
  const shared = setup(both, { refuse, beforeRead: (n) => n === 2 && shared.report.save(theirs) });
  assert.deepEqual(values(await runQuery(shared.s, "select n, objkey from special", { maxRows: 5 })), [[7]]);

  const wrong = setup([], { refuse: (sql) => (/LEFT JOIN/.test(sql) ? "ORA-00918: column ambiguously defined" : "ORA-20105: Column(s) A exist(s) multiple times.") });
  await assert.rejects(runQuery(wrong.s, "select 1 a, 2 a from dual", { maxRows: 5 }), /IFS refused the query: .*multiple times/);
  const missing = setup([], { refuse: () => "ORA-00904: \"NOPE\": invalid identifier" });
  assert.match((await probeSql(missing.s, "SELECT nope FROM x WHERE 1 = 0"))!, /does not exist here/);
  assert.equal(await probeSql(setup([["from x", { columns: ["A"], rows: [] }]]).s, "SELECT a from x WHERE 1 = 0"), null);
});

test("SQL: a deleted helper report is made again with the same title", async () => {
  const { report, s } = setup(years);
  await runQuery(s, q2025, { maxRows: 5 });
  report.exists = false;
  assert.deepEqual(values(await runQuery(s, q2026, { maxRows: 5 })), [[2026]]);
  assert.equal(report.created.length, 1);
  assert.equal(report.created[0].Description, "Claude Connector SQL JANE");
});

test("CSV export: all pages of one query, in order and without the marker", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "icc-csv-"));
  const file = path.join(dir, "out.csv");
  const rows = Array.from({ length: 1200 }, (_, i) => [i + 1, "n" + (i + 1), "k"]);
  const answers: [string, FakeTable][] = [
    ["from big", { columns: ["ID", "NAME", "OBJKEY"], rows }],
    ["from other", { columns: ["ID", "NAME", "OBJKEY"], rows: rows.map(([id]) => [id, "WRONG", "k"]) }],
    ["from only", { columns: ["OBJID"], rows: [["x"]] }],
  ];
  // Another app replaces the SQL while the second page is about to be read.
  const { report, conns } = setup(answers, { pageSize: 500, shuffle: true, beforeRead: (n) => n === 2 && report.save("select id, name, objkey from other") });
  const said = await exportCsv.run({ conns }, { sql: "select id, name, objkey from big", csv_file: file });
  assert.match(said, /Saved 1200 rows x 2 columns/);
  assert.match(said, /Columns: ID, NAME\nIFS leaves out columns named OBJKEY\./);
  const lines = fs.readFileSync(file, "utf8").replace("\uFEFF", "").trimEnd().split("\r\n");
  assert.deepEqual(lines, ["ID,NAME", ...rows.map(([id, name]) => `${id},${name}`)]);

  const none = await exportCsv.run({ conns }, { sql: "select objid from only", csv_file: path.join(dir, "none.csv") });
  assert.match(none, /1 rows without any column - no file was written\.\nIFS leaves out columns named OBJID/);
  assert.deepEqual(fs.readdirSync(dir), ["out.csv"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

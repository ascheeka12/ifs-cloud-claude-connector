import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { FakeIfs, HOST, ISSUER, jwt } from "./fake-ifs.js";
import { Connections, call, staleRetry } from "../src/ifs/client.js";
import { MemoryVault } from "../src/auth/vault.js";
import { resolveEntry } from "../src/core/config.js";
import { write } from "../src/tools/data.js";
import { runQuery } from "../src/ifs/sql.js";
import { createServer, allTools } from "../src/server.js";

// Keep audit log and guides of test runs out of the real home folder.
process.env.IFS_CONNECTOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "icc-test-"));

test("browser sign-in: realm discovery, PKCE, token checks", async () => {
  const ifs = new FakeIfs();
  const env = resolveEntry("UAT", { host: HOST, port: 47955 });
  if (typeof env === "string") throw new Error(env);
  let verifierSent = "";
  const fetchSpy: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/token") && typeof init?.body === "string") verifierSent = new URLSearchParams(init.body).get("code_verifier") || "";
    return ifs.fetch(input as string, init);
  };
  const conns = new Connections(
    { environments: { UAT: env }, problems: [], file: null },
    {
      fetch: fetchSpy,
      vault: new MemoryVault(),
      openBrowser: (url) => {
        const u = new URL(url);
        assert.equal(u.origin + u.pathname, ISSUER + "/protocol/openid-connect/auth");
        assert.equal(u.searchParams.get("code_challenge_method"), "S256");
        const back = `${u.searchParams.get("redirect_uri")}?code=abc&state=${u.searchParams.get("state")}`;
        setTimeout(() => void fetch(back).then((r) => r.text()), 10);
        return true;
      },
    },
  );
  const s = conns.session();
  await s.accessToken();
  assert.equal(s.user, "JANE");
  assert.ok(verifierSent.length >= 43, "PKCE verifier sent with the code");
});

test("a token for another client is rejected", async () => {
  const ifs = new FakeIfs();
  const bad: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/token")) {
      return new Response(JSON.stringify({ access_token: jwt({ iss: ISSUER, azp: "SOMEONE_ELSE", exp: 9e9 }), refresh_token: "x" }), { status: 200 });
    }
    return ifs.fetch(input as string, init);
  };
  const env = resolveEntry("UAT", { host: HOST, port: 47956 });
  if (typeof env === "string") throw new Error(env);
  const vault = new MemoryVault();
  await vault.save("UAT", { host: HOST, clientId: env.clientId, refreshToken: "r", user: "x", savedAt: 0 });
  const conns = new Connections({ environments: { UAT: env }, problems: [], file: null }, { fetch: bad, vault, openBrowser: () => true, firstWaitMs: 50 });
  await assert.rejects(conns.session().accessToken(), /Waiting for you to finish signing in/);
});

test("ifs_write: dry run sends nothing, apply sends with If-Match, read-only blocks", async () => {
  const ifs = new FakeIfs().on("GET", /^CustomerHandling\.svc\/CustomerSet\(/, () => ({ body: { "@odata.etag": 'W/"7"', CustomerId: "C1", Name: "Old" } }));
  ifs.on("PATCH", /^CustomerHandling\.svc\/CustomerSet\(/, () => ({ body: { CustomerId: "C1", Name: "New" } }));
  const args = { method: "PATCH" as const, path: "CustomerHandling.svc/CustomerSet(CustomerId='C1')", body: { Name: "New" } };

  const dry = await write.run({ conns: ifs.connections() }, args);
  assert.match(dry, /DRY RUN/);
  assert.match(dry, /Name: Old -> New/);
  assert.equal(ifs.seen.filter((x) => x.method !== "GET").length, 0);

  const done = await write.run({ conns: ifs.connections() }, { ...args, apply: true });
  assert.match(done, /done \(HTTP 200/);
  const patch = ifs.seen.find((x) => x.method === "PATCH")!;
  assert.equal(patch.headers["If-Match"], 'W/"7"');
  assert.deepEqual(patch.body, { Name: "New" });

  const before = ifs.seen.length;
  const blocked = await write.run({ conns: ifs.connections({ readOnly: true }) }, { ...args, apply: true });
  assert.match(blocked, /read-only/);
  assert.equal(ifs.seen.slice(before).filter((x) => x.method !== "GET").length, 0);
});

test("read-only SQL: helper report, stale cache detected and re-saved", async () => {
  const ifs = new FakeIfs();
  let saves = 0;
  let mark = ""; // the marker column this run added to the statement
  ifs.on("GET", /^QuickReportHandling\.svc\/QuickReportSet\?/, () => ({ body: { value: [{ QuickReportId: 42, Description: "Claude Connector SQL JANE", QrType: "SQLStatement" }] } }));
  ifs.on("PATCH", /^QuickReportHandling\.svc\/QuickReportSet\(QuickReportId=42\)/, (r) => {
    saves++;
    mark = /ROWNUM AS (\w+)/.exec((r.body as { SqlExpression: string }).SqlExpression)![1];
    return { body: { DataTypesAttr: `$ORDER_NO=TEXT\n$TOTAL=NUMBER\n$${mark}=NUMBER\n` } };
  });
  // The first read answers with the previous query's columns.
  ifs.on("GET", /^QuickReports\.svc\/QuickReport_42/, () =>
    saves < 2 ? { body: { value: [{ C1_OLD: 1 }] } } : { body: { value: [{ C1_ORDER_NO: "A1", C2_TOTAL: 5, [`C3_${mark}`]: 1 }, { C1_ORDER_NO: "A2", C2_TOTAL: 7, [`C3_${mark}`]: 2 }] } },
  );
  const conns = ifs.connections();
  const s = conns.session();
  s.state.sql = { spacingMs: 0 };
  const r = await runQuery(s, "select order_no, total from x -- note", { maxRows: 10 });
  assert.equal(saves, 2);
  assert.deepEqual(r.columns, ["ORDER_NO", "TOTAL"]);
  assert.equal(r.data.length, 2);
  await assert.rejects(runQuery(s, "update x set a = 1", { maxRows: 1 }), /SELECT or WITH/);
});

test("MCP: tools are listed and callable over the protocol", async () => {
  const ifs = new FakeIfs();
  const server = createServer(ifs.connections());
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(b);
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  assert.equal(new Set(names).size, names.length, "unique tool names");
  assert.deepEqual(names.sort(), allTools().map((t) => t.name).sort());
  for (const must of ["ifs_read", "ifs_write", "ifs_sql", "ifs_find_screen", "ifs_describe", "ifs_guide", "ifs_check", "ifs_quick_report"]) assert.ok(names.includes(must), must);
  const res = await client.callTool({ name: "ifs_environments", arguments: {} });
  assert.match(JSON.stringify(res.content), /acme-uat\.ifs\.cloud/);
  const guides = await client.callTool({ name: "ifs_guide", arguments: {} });
  assert.match(JSON.stringify(guides.content), /odata-basics/);
  await client.close();
});

test("dry run shows keys decoded", async () => {
  const ifs = new FakeIfs().on("GET", /^CustomerHandling\.svc\/CustomerSet\(/, () => ({ body: { Name: "A" } }));
  const dry = await write.run({ conns: ifs.connections() }, { method: "DELETE", path: "CustomerHandling.svc/CustomerSet(CustomerId='A%20B')" });
  assert.match(dry, /CustomerSet\(CustomerId='A B'\)/);
});

test("stale IFS metadata (MI_MODIFIED_ERROR) is retried until it clears", async () => {
  const saved = staleRetry.delaysMs;
  staleRetry.delaysMs = [1, 1, 1, 1];
  try {
    let n = 0;
    const stale = { status: 503, body: { error: { code: "MI_MODIFIED_ERROR", message: "Cached Service metadata is outdated. Please try again." } } };
    const ifs = new FakeIfs().on("GET", /^QuickReports\.svc\/QuickReport_1\(\)/, () => (++n <= 3 ? stale : { body: { value: [{ A: 1 }] } }));
    const s = ifs.connections().session();
    const ok = await call(s, { path: "QuickReports.svc/QuickReport_1()" });
    assert.equal(ok.status, 200);
    assert.equal(n, 4);

    n = -100; // stays stale: gives up after the configured retries
    const bad = await call(s, { path: "QuickReports.svc/QuickReport_1()" });
    assert.equal(bad.status, 503);
    assert.equal(n, -95);
  } finally {
    staleRetry.delaysMs = saved;
  }
});

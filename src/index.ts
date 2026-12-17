/**
 * IFS Cloud Claude Connector - MCP server over stdio, for Claude, Codex or any MCP client.
 * stdout carries the MCP protocol only; diagnostics go to stderr.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, type LoadedConfig } from "./core/config.js";
import { Connections } from "./ifs/client.js";
import { createServer, VERSION } from "./server.js";
import { PRODUCT } from "./core/paths.js";

async function main() {
  if (process.argv.includes("--version")) {
    process.stdout.write(VERSION + "\n");
    return;
  }
  let config: LoadedConfig;
  try {
    config = loadConfig();
  } catch (e) {
    process.stderr.write(`${PRODUCT.id}: ${(e as Error).message}\n`);
    config = { environments: {}, problems: [(e as Error).message], file: null };
  }
  for (const p of config.problems) process.stderr.write(`${PRODUCT.id}: ${p}\n`);
  const server = createServer(new Connections(config));
  await server.connect(new StdioServerTransport());
  process.stdin.on("close", () => process.exit(0));
}

main().catch((e) => {
  process.stderr.write(`${PRODUCT.id}: fatal: ${(e as Error)?.stack || e}\n`);
  process.exit(1);
});

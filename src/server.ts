import fs from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Connections } from "./ifs/client.js";
import { SignInPending } from "./auth/session.js";
import { PRODUCT } from "./core/paths.js";
import type { Tool } from "./tools/common.js";
import { environments, setupHelp, signIn, signOut, makeCheck } from "./tools/environment.js";
import { dataTools } from "./tools/data.js";
import { exploreTools } from "./tools/explore.js";
import { guideTools, listGuides } from "./tools/guides.js";
import { eventTools } from "./tools/events.js";
import { customFieldTools } from "./tools/customFields.js";
import { quickReportTools } from "./tools/quickReports.js";

export const VERSION = "0.3.0";

export function allTools(): Tool<z.ZodRawShape>[] {
  const list: Tool<z.ZodRawShape>[] = [
    environments,
    setupHelp,
    signIn,
    signOut,
    ...guideTools,
    ...exploreTools,
    ...dataTools,
    ...quickReportTools,
    ...eventTools,
    ...customFieldTools,
  ] as unknown as Tool<z.ZodRawShape>[];
  list.splice(4, 0, makeCheck(() => list) as unknown as Tool<z.ZodRawShape>);
  return list;
}

function instructions(conns: Connections): string {
  const names = conns.names();
  return [
    `${PRODUCT.display}: works in IFS Cloud${names.length ? " (" + names.join(", ") + ")" : ""} as the signed-in user, with that user's IFS permissions.`,
    "How to work:",
    "- Before reading or writing business data, call ifs_guide with the topic; it says which projection and fields to use. Never guess projection, entity set, view or column names.",
    "- To learn where something is, use ifs_find_screen (menu path and projection), ifs_projection_spec (fields of a projection) and ifs_describe (database views and columns).",
    "- For SQL, look names up with ifs_describe first and use IFS views, not _TAB tables. Large results go to a file with ifs_export_csv.",
    "- Every change is a dry run first. Show the user the dry run, and call again with apply: true only after they confirm. Read-only and production environments never change.",
    "- If a tool says a sign-in is waiting, tell the user to finish it in the browser and then retry. Run ifs_check on a new environment or when a call fails with an unknown field.",
  ].join("\n");
}

export function createServer(conns: Connections): McpServer {
  const server = new McpServer({ name: PRODUCT.id, version: VERSION }, { instructions: instructions(conns) });

  for (const t of allTools()) {
    server.registerTool(t.name, { title: t.title, description: t.description, inputSchema: t.input, annotations: t.annotations }, async (args: unknown) => {
      try {
        const text = await t.run({ conns }, args as never);
        return { content: [{ type: "text" as const, text }] };
      } catch (e) {
        if (e instanceof SignInPending) return { content: [{ type: "text" as const, text: e.message }] };
        return { content: [{ type: "text" as const, text: "Error: " + ((e as Error)?.message || String(e)) }], isError: true };
      }
    });
  }

  // Guides are also offered as resources for clients that browse them.
  for (const g of listGuides()) {
    server.registerResource(
      g.slug,
      `ifs-guide://${g.slug}`,
      { title: g.title, description: g.summary, mimeType: "text/markdown" },
      async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: fs.readFileSync(g.file, "utf8") }] }),
    );
  }

  server.registerPrompt(
    "build_ifs_guide",
    {
      title: "Build a guide for an IFS process",
      description: "Work out how to read (and if needed change) data for one IFS screen or process, then save it as a reusable guide.",
      argsSchema: {
        process: z.string().describe("The screen or business process, e.g. 'customer order lines' or 'Purchase Requisitions'"),
        guide_name: z.string().optional().describe("File name for the guide, e.g. purchase-requisitions"),
      },
    },
    ({ process, guide_name }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              `Build an IFS guide for: ${process}.`,
              "1. Load the 'writing-guides' guide with ifs_guide for the format.",
              "2. Find the screen with ifs_find_screen; if several match, ask me which one.",
              "3. Summarise the projection with ifs_projection_spec (and the main entity with entity:), and read 3 sample rows with ifs_read to confirm field names and enum values.",
              "4. Ask me which questions the guide should answer (lists, filters, totals, changes).",
              `5. Draft the guide, show it to me, and save it with ifs_guide_save${guide_name ? ` as ${guide_name}` : ""} after I confirm.`,
            ].join("\n"),
          },
        },
      ],
    }),
  );

  return server;
}

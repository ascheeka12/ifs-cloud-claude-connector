import { z } from "zod";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { Connections } from "../ifs/client.js";
import type { IfsSession } from "../auth/session.js";
import { checkRequirements, type Requirement } from "../ifs/capabilities.js";
import { PRODUCT } from "../core/paths.js";

export interface Context {
  conns: Connections;
}

export interface Tool<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  input: S;
  annotations: ToolAnnotations;
  /** What the tool calls in IFS; checked by ifs_check and before writes. */
  requires?: Requirement[];
  run(ctx: Context, args: z.infer<z.ZodObject<S>>): Promise<string>;
}

export function tool<S extends z.ZodRawShape>(t: Tool<S>): Tool<S> {
  return t;
}

// ---- shared argument schemas ----------------------------------------------
export const envArg = z
  .string()
  .optional()
  .describe("Environment name from the configuration (e.g. UAT). May be left out when only one is configured.");
export const applyArg = z
  .boolean()
  .optional()
  .describe("Leave out (or false) for a dry run that lists every call without changing anything. true runs them - only after the user has seen the dry run and confirmed.");

// ---- annotation presets -----------------------------------------------------
export const READS: ToolAnnotations = { readOnlyHint: true, openWorldHint: true };
export const LOCAL: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
export const CHANGES: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
export const REMOVES: ToolAnnotations = { ...CHANGES, destructiveHint: true };

/** "[UAT · acme-uat.ifs.cloud · jane]" - every answer starts with where it came from. */
export function where(s: IfsSession): string {
  return `[${s.env.name} · ${s.env.host}${s.user ? " · " + s.user : ""}]`;
}

/** Before a write: null when everything the tool needs is there, else a refusal. */
export async function preflight(s: IfsSession, t: { name: string; requires?: Requirement[] }): Promise<string | null> {
  const problems = await checkRequirements(s, t.requires || []);
  if (!problems.length) return null;
  const granted = problems.every((p) => p.notGranted);
  return [
    `${where(s)} Not started: ${t.name} needs things this environment does not offer:`,
    ...problems.map((p) => "  - " + p.what),
    granted
      ? "Nothing was sent. Ask your IFS administrator for a permission set that grants these projections."
      : `Nothing was sent. Run ifs_check for the full picture; if this is a newer IFS release, report it at ${PRODUCT.issues}.`,
  ].join("\n");
}

/** Identifiers that go into OData keys or SQL. */
export const LU_NAME = /^[A-Za-z][A-Za-z0-9]{0,59}$/;
export const DB_NAME = /^[A-Za-z][A-Za-z0-9_$#]{0,127}$/;

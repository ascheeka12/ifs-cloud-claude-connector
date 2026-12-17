/**
 * Which IFS environments the connector may use, and how.
 *
 * Two sources, merged (the environment variables win for a name both define):
 *
 * 1. config.json in the connector's home folder (~/.ifs-claude-connector), or
 *    the file named by IFS_CONNECTOR_CONFIG:
 *
 *    {
 *      "environments": {
 *        "UAT": { "host": "acme-uat.ifs.cloud" },
 *        "CFG": { "host": "acme-cfg.ifs.cloud", "readOnly": true }
 *      }
 *    }
 *
 *    Per environment, all optional except host: clientId, port, realm, scope,
 *    readOnly, sqlHelper (false turns read-only SQL off), production and
 *    allowProduction (see below).
 *
 * 2. IFS_ENVIRONMENTS: comma-separated hosts, each named after its stage
 *    (acme-uat.ifs.cloud becomes UAT) or given as NAME=host. IFS_READ_ONLY
 *    lists names whose writes always stay dry runs, or * for all.
 *
 * Production: a production host is refused unless its entry sets
 * "allowProduction": true, and even then it is always read-only. A host
 * outside *.ifs.cloud must state "production": true or false.
 */
import fs from "node:fs";
import path from "node:path";
import { homeDir, isUnfilled, PRODUCT } from "./paths.js";
import { classifyIfsCloudHost, isHostName, normaliseHost } from "./hosts.js";

export interface Environment {
  name: string;
  host: string;
  origin: string;
  label: string;
  production: boolean;
  readOnly: boolean;
  clientId: string;
  port: number;
  realm?: string;
  scope?: string;
  sqlHelper: boolean;
}

export interface LoadedConfig {
  environments: Record<string, Environment>;
  /** Problems with single entries; those entries are left out. */
  problems: string[];
  file: string | null;
}

interface RawEntry {
  host?: string;
  clientId?: string;
  port?: number;
  realm?: string;
  scope?: string;
  readOnly?: boolean;
  sqlHelper?: boolean;
  production?: boolean;
  allowProduction?: boolean;
}

const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

export function configFile(env: NodeJS.ProcessEnv = process.env): string {
  const named = env.IFS_CONNECTOR_CONFIG;
  return named && !isUnfilled(named) ? path.resolve(named) : path.join(homeDir(), "config.json");
}

function readFileEntries(file: string): Record<string, RawEntry> {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, "utf8").replace(/^﻿/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${(e as Error).message}`);
  }
  const envs = (parsed as { environments?: unknown })?.environments;
  if (envs == null) return {};
  if (typeof envs !== "object" || Array.isArray(envs)) throw new Error(`${file}: "environments" must be an object of NAME: { host }.`);
  return envs as Record<string, RawEntry>;
}

export function parseHostList(text: string | undefined): Record<string, RawEntry> {
  const out: Record<string, RawEntry> = {};
  if (isUnfilled(text)) return out;
  for (const part of String(text).split(/[,;\s]+/).filter(Boolean)) {
    const eq = part.indexOf("=");
    const given = eq > 0 ? part.slice(0, eq) : "";
    const host = normaliseHost(eq > 0 ? part.slice(eq + 1) : part);
    if (!isHostName(host)) throw new Error(`IFS_ENVIRONMENTS: "${part}" is not a host name such as acme-uat.ifs.cloud or NAME=host.`);
    const name = given || classifyIfsCloudHost(host)?.label || host.split(".")[0].toUpperCase();
    if (!NAME.test(name)) throw new Error(`IFS_ENVIRONMENTS: "${name}" is not a usable name; write it as NAME=${host}.`);
    if (out[name]) throw new Error(`IFS_ENVIRONMENTS: two hosts are both called ${name}; name them, e.g. ${name}2=${host}.`);
    out[name] = { host };
  }
  return out;
}

export function parseReadOnly(text: string | undefined, names: string[]): string[] {
  if (isUnfilled(text)) return [];
  const out: string[] = [];
  for (const part of String(text).split(/[,;\s]+/).filter(Boolean)) {
    if (part === "*") return [...names];
    const hit = names.find((n) => n.toLowerCase() === part.toLowerCase());
    if (!hit) throw new Error(`IFS_READ_ONLY names "${part}", which is not configured (configured: ${names.join(", ") || "none"}).`);
    out.push(hit);
  }
  return out;
}

/** Turn one raw entry into an Environment, or return why it cannot be used. */
export function resolveEntry(name: string, raw: RawEntry): Environment | string {
  if (!NAME.test(name)) return `${name}: names are letters, digits, _ and - (32 at most), starting with a letter.`;
  const host = normaliseHost(raw.host || "");
  if (!isHostName(host)) return `${name}: "${raw.host ?? ""}" is not a host name such as acme-uat.ifs.cloud.`;
  const known = classifyIfsCloudHost(host);
  let production: boolean;
  let label: string;
  if (known) {
    production = raw.production === true || known.production;
    label = known.label;
  } else {
    if (typeof raw.production !== "boolean") {
      return `${name}: ${host} is not an *.ifs.cloud host, so its entry must say "production": true or false.`;
    }
    production = raw.production;
    label = production ? "PROD" : name.toUpperCase();
  }
  if (production && raw.allowProduction !== true) {
    return `${name}: ${host} is a PRODUCTION environment. It is not used unless its entry sets "allowProduction": true, and then only for reads.`;
  }
  const port = raw.port == null ? PRODUCT.port : Number(raw.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return `${name}: port must be a number from 1024 to 65535.`;
  const clientId = String(raw.clientId || PRODUCT.clientId);
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(clientId)) return `${name}: clientId "${clientId}" has characters an IAM client id cannot have.`;
  return {
    name,
    host,
    origin: "https://" + host,
    label,
    production,
    readOnly: production || raw.readOnly === true,
    clientId,
    port,
    realm: raw.realm || undefined,
    scope: raw.scope || undefined,
    sqlHelper: raw.sqlHelper !== false,
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): LoadedConfig {
  const file = configFile(env);
  const raw: Record<string, RawEntry> = { ...readFileEntries(file) };
  for (const [name, entry] of Object.entries(parseHostList(env.IFS_ENVIRONMENTS))) {
    raw[name] = { ...raw[name], ...entry };
  }
  for (const name of parseReadOnly(env.IFS_READ_ONLY, Object.keys(raw))) raw[name] = { ...raw[name], readOnly: true };

  const environments: Record<string, Environment> = {};
  const problems: string[] = [];
  for (const [name, entry] of Object.entries(raw)) {
    const r = resolveEntry(name, entry || {});
    if (typeof r === "string") problems.push(r);
    else environments[name] = r;
  }
  return { environments, problems, file: fs.existsSync(file) ? file : null };
}

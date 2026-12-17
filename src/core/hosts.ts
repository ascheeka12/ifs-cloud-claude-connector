/**
 * Recognising IFS Cloud hosts.
 *
 * SaaS tenants follow <tenant>-<stage>.ifs.cloud, where the stage suffix says
 * what kind of environment it is (cfg, uat, dev2, ...). A host without a stage
 * suffix (<tenant>.ifs.cloud) is the production tenant. Build-platform hosts
 * have more labels (<tenant>-<x>.build.ifs.cloud) and are never production.
 *
 * Hosts outside *.ifs.cloud are allowed only when the configuration says
 * explicitly whether they are production (see config.ts).
 */

export interface HostInfo {
  host: string;
  /** Short label such as UAT, CFG, DEV2 or PROD. */
  label: string;
  production: boolean;
  /** true when the label came from the host name, false when the config had to say it. */
  recognised: boolean;
}

const STAGES = new Set(["cfg", "uat", "dev", "test", "tst", "acc", "fix", "demo", "trn", "train", "sandbox", "sbx", "qa", "sit", "pre", "mig"]);
const HOSTNAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function normaliseHost(input: string): string {
  return String(input || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/:\d+$/, "");
}

export function isHostName(host: string): boolean {
  return HOSTNAME.test(host);
}

/** Classify a *.ifs.cloud host; null for any other domain. */
export function classifyIfsCloudHost(input: string): HostInfo | null {
  const host = normaliseHost(input);
  if (!isHostName(host) || !host.endsWith(".ifs.cloud")) return null;
  const labels = host.slice(0, -".ifs.cloud".length).split(".");
  const first = labels[0];
  const dash = first.lastIndexOf("-");
  if (dash > 0) {
    const suffix = first.slice(dash + 1);
    const stage = suffix.replace(/\d+$/, "");
    if (STAGES.has(stage)) return { host, label: suffix.toUpperCase(), production: false, recognised: true };
  }
  if (labels.length > 1) return { host, label: "BUILD", production: false, recognised: true };
  return { host, label: "PROD", production: true, recognised: true };
}

/** Compact text output for the model: tables, field lists and a length cap. */

export const MAX_OUTPUT = 14_000;

export function cell(v: unknown, max = 60): string {
  if (v == null) return "";
  const s = typeof v === "boolean" ? (v ? "yes" : "no") : typeof v === "object" ? JSON.stringify(v) : String(v);
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

/** A plain-text table with padded columns. */
export function table(rowsIn: Record<string, unknown>[], columns: string[], max = 48): string[] {
  if (!rowsIn.length) return [];
  const widths = columns.map((c) => Math.min(max, Math.max(c.length, ...rowsIn.map((r) => cell(r[c], max).length))));
  const line = (vals: string[]) => "  " + vals.map((v, i) => (i === vals.length - 1 ? v : v.padEnd(widths[i]))).join("  ").trimEnd();
  return [line(columns), ...rowsIn.map((r) => line(columns.map((c) => cell(r[c], max))))];
}

/** Tab-separated rows, for query results. */
export function tsv(rowsIn: Record<string, unknown>[], columns: string[]): string[] {
  return [columns.join("\t"), ...rowsIn.map((r) => columns.map((c) => cell(r[c], 300).replace(/\t/g, " ")).join("\t"))];
}

/** "key: value" lines for one record, skipping empty values and OData annotations. */
export function fieldLines(row: Record<string, unknown>, skip: string[] = []): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(row)) {
    if (k.startsWith("@") || skip.includes(k) || v == null || v === "") continue;
    const s = typeof v === "object" ? JSON.stringify(v) : String(v);
    if (s.includes("\n") || s.length > 160) out.push(`  ${k}:`, ...s.split(/\r?\n/).slice(0, 200).map((l) => "    " + l));
    else out.push(`  ${k}: ${typeof v === "boolean" ? (v ? "yes" : "no") : s}`);
  }
  return out;
}

export function capText(text: string, max = MAX_OUTPUT): string {
  if (text.length <= max) return text;
  return text.slice(0, max) + `\n… output cut at ${max} of ${text.length} characters. Narrow the request ($select, $filter, $top, or a smaller query).`;
}

/** Remove OData bookkeeping from a response body before showing it. */
export function stripOData(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripOData);
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) if (!/^@odata\.(context|etag|metadataEtag)$/.test(k) && !/@odata\.mediaReadLink$/.test(k)) o[k] = stripOData(val);
    return o;
  }
  return v;
}

export const hhmm = (ms: number) => new Date(ms).toTimeString().slice(0, 5);

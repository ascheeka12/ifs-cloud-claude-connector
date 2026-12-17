/**
 * CSV files for Excel: UTF-8 with BOM, comma separated, CRLF line ends.
 * A text value that Excel would treat as a formula gets a leading apostrophe,
 * so opening the file never runs anything.
 */
import fs from "node:fs";
import path from "node:path";

export function csvValue(v: unknown): string {
  if (v == null) return "";
  let s = typeof v === "object" ? JSON.stringify(v) : String(v);
  if (typeof v === "string" && /^([=+@\t\r]|-[^0-9\s.])/.test(s)) s = "'" + s;
  return /[",\r\n]|^\s|\s$/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

export function toCsv(columns: string[], data: Record<string, unknown>[], keys: string[] = columns): string {
  const lines = [columns.map(csvValue).join(","), ...data.map((r) => keys.map((k) => csvValue(r[k])).join(","))];
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

/** Validate a target file: absolute .csv path in an existing folder; no overwrite unless asked. */
export function csvTarget(file: string, overwrite: boolean): string {
  const p = String(file || "").trim();
  if (!path.isAbsolute(p) || !/\.csv$/i.test(p)) throw new Error("csv_file must be the full path of a .csv file, e.g. C:\\Users\\you\\Documents\\orders.csv.");
  const dir = path.dirname(p);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`The folder ${dir} does not exist.`);
  if (fs.existsSync(p) && !overwrite) throw new Error(`${p} already exists. Pass overwrite: true to replace it, or choose another name.`);
  return p;
}

export function writeCsv(file: string, content: string, overwrite: boolean): void {
  fs.writeFileSync(file, content, { flag: overwrite ? "w" : "wx" });
}

/**
 * Every write goes through a ChangePlan.
 *
 * Without apply it is a dry run: each step is listed with the exact call and
 * nothing is sent. With apply the steps run in order and the plan stops at the
 * first failure, reporting which steps already happened. On a read-only
 * environment apply is ignored. Every applied call is written to the audit log.
 */
import type { IfsSession } from "../auth/session.js";
import { call, explain, shortPath, type IfsRequest, type IfsResponse } from "../ifs/client.js";
import { writeAudit } from "./audit.js";
import { cell } from "./format.js";

/** Paths are shown to people decoded (key values are URL-encoded on the wire). */
function readable(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

export class StopPlan extends Error {
  constructor(reason: string) {
    super(reason);
  }
}

export class ChangePlan {
  readonly applying: boolean;
  readonly blocked: boolean;
  private lines: string[] = [];
  private count = 0;

  constructor(
    private readonly session: IfsSession,
    private readonly tool: string,
    apply: boolean | undefined,
  ) {
    this.blocked = !!apply && session.env.readOnly;
    this.applying = !!apply && !session.env.readOnly;
  }

  note(text: string): void {
    this.lines.push("  " + text);
  }

  /** Number the next step will get; used to describe values a later step needs. */
  get nextNumber(): number {
    return this.count + 1;
  }

  /**
   * One call. Returns the response when applied, null in a dry run.
   * okStatuses: extra statuses that count as success. optional: a failure is
   * logged but does not stop the plan (for cleanups).
   */
  async step(label: string, req: IfsRequest, opts: { okStatuses?: number[]; optional?: boolean } = {}): Promise<IfsResponse | null> {
    const n = ++this.count;
    const shown = `${req.method || "GET"} ${readable(shortPath(req.base || "projection", req.path))}${req.body !== undefined ? "  " + cell(req.body, 700) : ""}`;
    if (!this.applying) {
      this.lines.push(`${n}. ${label}\n     ${shown}`);
      return null;
    }
    const r = await call(this.session, req);
    const good = r.ok || (opts.okStatuses || []).includes(r.status);
    writeAudit({
      env: this.session.env.name,
      host: this.session.env.host,
      user: this.session.user,
      tool: this.tool,
      step: label,
      method: r.method,
      path: shortPath(r.base, r.path),
      status: r.status,
      ok: good,
      body: req.body === undefined ? undefined : JSON.stringify(req.body),
    });
    const verdict = good ? "done" : opts.optional ? "skipped (harmless)" : "FAILED";
    this.lines.push(`${n}. ${label} - ${verdict} (HTTP ${r.status}, ${r.ms} ms)` + (good ? "" : `\n     ${shown}\n     ${explain(r)}`));
    if (!good && !opts.optional) throw new StopPlan(label);
    return r;
  }

  /** The value a staged record answered with (its Objkey); in a dry run, a placeholder. */
  objkey(r: IfsResponse | null, fromStep: number): string {
    if (!this.applying) return `<Objkey from step ${fromStep}>`;
    const k = (r?.body as { Objkey?: string })?.Objkey;
    if (!k) {
      this.note("IFS accepted the step but returned no Objkey; stopping here.");
      throw new StopPlan("no Objkey");
    }
    return k;
  }

  report(doneTitle: string, extra: string[] = []): string {
    const env = this.session.env;
    const head = this.applying
      ? `${doneTitle} on ${env.name} (${env.host}):`
      : this.blocked
        ? `Nothing was changed: ${env.name} is read-only${env.production ? " (production)" : ""}, so apply is ignored there. The calls it would make:`
        : `DRY RUN - nothing was changed on ${env.name} (${env.host}). Show this to the user; run again with apply: true only after they confirm:`;
    return [head, ...this.lines, ...extra].join("\n");
  }

  stoppedReport(title: string, readBackHint: string): string {
    this.note(`Stopped at the first failure. The steps before it were carried out. ${readBackHint}`);
    return this.report(title);
  }
}

import { count, money, when, ago } from "../format";
import "../styles/jobs.css";
import { Button, ButtonLink, PageHeader, Table, Card as UICard, Badge as UIBadge, Disclosure, ErrorText, Line, Text, Notice, Heading } from "../ui";
// The Jobs page (#208): what Fuzer's scheduled Dagster jobs did, without opening Dagster.
import { api, type DetectorTier, type JobCheck, type JobRunSummary, type JobTrigger, type JobsOverview } from "../api";
import { Status, href, useAsync } from "../lib";

const RUN_CLASS: Record<string, string> = {
  SUCCESS: "ok", FAILURE: "fail", CANCELED: "fail", STARTED: "updating", STARTING: "updating", QUEUED: "key",
  NOT_STARTED: "key", CANCELING: "updating",
};
const CHECK_LABEL: Record<string, string> = { pass: "pass", warn: "warn", fail: "fail", running: "running", not_run: "not run" };

const duration = (sec: number | null) =>
  sec == null ? "" : sec < 90 ? `${Math.round(sec)} s` : sec < 5400 ? `${Math.round(sec / 60)} min` : `${(sec / 3600).toFixed(1)} h`;

const runHref = (id: string) => href(`/jobs/run/${id}`);

export function RunBadge({ status }: { status: string }) {
  return <UIBadge tone={status === "SUCCESS" ? "ok" : status === "FAILURE" ? "danger" : status === "CANCELED" ? "warn" : "muted"}>{status.toLowerCase().replace(/_/g, " ")}</UIBadge>;
}

export function JobsPage() {
  const o = useAsync(() => api.jobs(), []);
  return (
    <section className="jobs">
      {/* The header's row is there from the start, and the tiers wait for the overview, so nothing jumps as they
          arrive (#15). */}
      <PageHeader actions={<span className="jobs-dagster">{o.data && <DagsterLink d={o.data.dagster} />}</span>}>Jobs</PageHeader>
      <Status of={o} />
      {o.data && !o.data.available && (
        <UICard>
          <p>Scheduler history is unavailable in this deployment. A deployment operator can check the scheduler service.</p>
          <Text as="p" small>Running Fuzer yourself? Start the scheduler with <code>fuzer up</code> (without{" "}
            <code>--no-jobs</code>), or on its own with <code>fuzer jobs</code>.</Text>
          <p><a href={href("/sources")}>Inspect recorded source loads</a> or <a href={href("/browse")}>Explore loaded records</a>.</p>
          <Button disabled={o.loading} onClick={o.reload}>Refresh scheduler history</Button>
        </UICard>
      )}
      {o.data?.available && <Overview o={o.data} />}
      {(o.data || o.error) && <Tiers />}
    </section>
  );
}

/** Each detector tier: what runs in it, and its runs, time and findings over the last day (P3.2). */
function Tiers() {
  const t = useAsync(() => api.jobTiers(), []);
  const rows = (t.data?.tiers ?? []).filter((x) => x.detectors.length);
  if (!rows.length) return null;
  return <>
    <Heading>Detector tiers</Heading>
    <div className="scroll-x">
      <Table variant="list">
        <thead><tr><th>Tier</th><th>Detectors</th><th>Last run</th><th>Last day</th></tr></thead>
        <tbody>{rows.map((x) => <TierRow key={x.tier} x={x} />)}</tbody>
      </Table>
    </div>
  </>;
}

function TierRow({ x }: { x: DetectorTier }) {
  return <tr>
    <td>{x.label}</td>
    <td className="small">{x.detectors.length <= 3 ? x.detectors.map((d) => d.title).join(", ")
      : <Disclosure label={<>{x.detectors.length} detectors</>}><ul className="tier-detectors">{x.detectors.map((d) => <li key={d.title}>{d.title}</li>)}</ul></Disclosure>}</td>
    <td className="small">{x.last_at ? ago(x.last_at, "Time unknown") : <Text muted>never</Text>}</td>
    <td className="small">{x.runs ? <>{x.runs} runs, {duration(x.seconds)} in all ({duration(x.avg_seconds)} each), {x.found} found
      {x.failures > 0 && <ErrorText inline>, {x.failures} failed</ErrorText>}</> : <Text muted>no runs</Text>}</td>
  </tr>;
}

function DagsterLink({ d }: { d: JobsOverview["dagster"] }) {
  return d.reachable ? (
    <ButtonLink href={d.url} target="_blank" rel="noreferrer">Open in Dagster ↗</ButtonLink>
  ) : (
    <Text small muted title={d.url}>Dagster UI not reachable</Text>
  );
}

function Overview({ o }: { o: JobsOverview }) {
  return (
    <>
      <div className={`banner health-${o.health.level}`} role="status">
        <i className="dot" aria-hidden="true" />
        <div>
          <strong>{o.health.summary}</strong>
          {!o.scheduler.running && (
            <Text as="div" small>
              The scheduler reports no running daemon, so schedules and sensors may not fire.
              {" "}Last recorded heartbeat: {when(o.scheduler.last_heartbeat, "Time unknown")}.
              Ask a deployment operator to inspect the scheduler service; retrying a source load does not repair it.
            </Text>
          )}
        </div>
      </div>

      <Heading>Jobs</Heading>
      <div className="scroll-x">
        <Table variant="results" className="first-column-wide">
          <thead>
            <tr><th>Job</th><th>Runs when</th><th>Last run</th><th>Next</th><th>Recent runs</th></tr>
          </thead>
          <tbody>
            {o.jobs.map((j) => (
              <tr key={j.name} className="static">
                <td>
                  {j.description ? <><div>{j.description}</div><code className="muted small">{j.name}</code></> : <code>{j.name}</code>}
                </td>
                <td>{j.triggers.length ? j.triggers.map((t) => <Trigger key={t.name} t={t} />) : <Text small muted>manual only</Text>}</td>
                <td>
                  {idle(j) && (
                    <Text as="div" small>
                      <UIBadge tone="muted">{idle(j)!.reason}</UIBadge>
                      <Text muted> checked {ago(idle(j)!.time, "Time unknown")}</Text>
                    </Text>
                  )}
                  {j.last_run ? (
                    <div className={idle(j) ? "jobs-idle-last" : undefined}>
                      {idle(j) && <Text small muted>Last ran </Text>}
                      <a href={runHref(j.last_run.run_id)} aria-label={`Inspect ${j.name} last run`}><RunBadge status={j.last_run.status} /></a>
                      <Text as="div" small muted>{ago(j.last_run.start ?? j.last_run.end, "Time unknown")}{j.last_run.seconds != null && ` · ${duration(j.last_run.seconds)}`}</Text>
                    </div>
                  ) : !idle(j) && <Text small muted>never run</Text>}
                </td>
                <td className="small">{j.triggers.map((t) => t.next_tick).filter(Boolean).map((n) => ago(n, "Time unknown")).join(", ") || <Text muted>—</Text>}</td>
                <td><RunDots runs={j.recent_runs} stale={!!idle(j)} /></td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>

      <Heading>Data checks</Heading>
      <div className="scroll-x">
        <Table variant="list" density="compact">
          <thead><tr><th>Check</th><th>Result</th><th>Details</th><th>Checked</th></tr></thead>
          <tbody>
            {o.checks.map((c) => <CheckRow key={`${c.asset}.${c.name}`} c={c} />)}
          </tbody>
        </Table>
      </div>

      <Heading>Sensors</Heading>
      <div className="scroll-x">
        <Table variant="list">
          <thead><tr><th>Sensor</th><th>State</th><th>Last evaluation</th><th>Outcome</th></tr></thead>
          <tbody>
            {o.sensors.map((s) => (
              <tr key={s.name}>
                <td><code>{s.name}</code>{s.description && <Text as="div" small muted>{s.description}</Text>}</td>
                <td><OnOff on={s.status === "on"} /></td>
                <td className="small">{s.last_tick ? ago(s.last_tick.time, "Time unknown") : <Text muted>never</Text>}</td>
                <td className="small">
                  {s.last_tick?.error ? <ErrorText inline>{s.last_tick.error}</ErrorText>
                    : s.last_tick?.skip_reason ? <Text muted>Skipped: {s.last_tick.skip_reason}</Text>
                    : s.last_tick?.run_keys.length ? <>Started a run for {runKeyNames(s.last_tick.run_keys)}</>
                    : s.last_tick ? s.last_tick.status.toLowerCase() : ""}
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>

      {o.claude && <ClaudeSpend c={o.claude} />}
    </>
  );
}

/** Sensor run keys are JSON maps of the exports that changed; show their names. */
function runKeyNames(keys: string[]): string {
  const names = keys.flatMap((k) => {
    try {
      return Object.keys(JSON.parse(k));
    } catch {
      return [k];
    }
  });
  return names.join(", ");
}

/** A cron line in plain words for the patterns the jobs use; anything else is shown as written. */
export function cronWords(cron: string): string {
  const [minute, hour, day, month, weekday, ...rest] = cron.trim().split(/\s+/);
  if (rest.length || weekday === undefined || day !== "*" || month !== "*") return cron;
  const every = (field: string) => /^\*\/\d+$/.test(field) ? Number(field.slice(2)) : null;
  const number = (field: string) => /^\d+$/.test(field);
  const at = (h: string, m: string) => `${h.padStart(2, "0")}:${m.padStart(2, "0")}`;
  const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  if (weekday === "*") {
    if (minute === "*" && hour === "*") return "every minute";
    if (every(minute) && hour === "*") return `every ${every(minute)} minutes`;
    if (number(minute) && hour === "*") return `hourly at :${minute.padStart(2, "0")}`;
    if (number(minute) && every(hour)) return `every ${every(hour)} hours`;
    if (number(minute) && number(hour)) return `daily at ${at(hour, minute)}`;
  } else if (number(weekday) && number(minute) && number(hour)) return `${days[Number(weekday) % 7]}s at ${at(hour, minute)}`;
  return cron;
}

function Trigger({ t }: { t: JobTrigger }) {
  return (
    <div className="trigger">
      <OnOff on={t.status === "on"} />
      {t.kind === "schedule" ? <span title={[t.cron, t.timezone].filter(Boolean).join(" ")}>{cronWords(t.cron ?? "")}</span> : <span>when <code>{t.name}</code> fires</span>}
    </div>
  );
}

function OnOff({ on }: { on: boolean }) {
  return <UIBadge tone={on ? "ok" : "muted"}>{on ? "on" : "off"}</UIBadge>;
}

type Job = JobsOverview["jobs"][number];

/** A job whose schedule starts a run only when there is work (a write-back approved, a study queued) checks every
 * tick and, with nothing to do, starts nothing. Its latest check is newer than its last run, so the last run and the
 * recent ones are history (weeks old, say), not what the job is doing now: say it is idle and when it last looked. */
function idle(j: Job): { reason: string; time: string } | null {
  const last = j.last_run?.start ?? j.last_run?.end ?? null;
  const ticks = j.triggers.filter((t) => t.kind === "schedule" && t.last_tick?.time).map((t) => t.last_tick!);
  const tick = ticks.sort((a, b) => (b.time ?? "").localeCompare(a.time ?? ""))[0];
  if (!tick || tick.status !== "SKIPPED" || (last && Date.parse(tick.time!) <= Date.parse(last))) return null;
  // only "nothing due": a tick skipped behind a run still going is that run's to show
  return /nothing is due/i.test(tick.skip_reason ?? "") ? { reason: "Idle: nothing due", time: tick.time! } : null;
}

function RunDots({ runs, stale = false }: { runs: JobRunSummary[]; stale?: boolean }) {
  if (!runs.length) return <Text small muted>—</Text>;
  return (
    <span className={`run-dots${stale ? " stale" : ""}`} title={stale ? "Earlier runs; nothing has been due since" : undefined}>
      {[...runs].reverse().map((r) => (
        <a key={r.run_id} href={runHref(r.run_id)} className={`run-dot run-${RUN_CLASS[r.status] ?? "key"}`}
          title={`${r.status.toLowerCase()} · ${r.start ? when(r.start) : "not started"}`}
          aria-label={`${r.status.toLowerCase()} run ${ago(r.start, "Time unknown")}`} onClick={(e) => e.stopPropagation()} />
      ))}
    </span>
  );
}

function CheckRow({ c }: { c: JobCheck }) {
  const examples = Array.isArray(c.metadata.examples) ? (c.metadata.examples as unknown[]) : [];
  const rest = Object.entries(c.metadata).filter(([k]) => k !== "examples");
  return (
    <tr>
      <td><code>{c.name}</code>{c.description && <Text as="div" small muted>{c.description}</Text>}</td>
      <td><UIBadge tone={c.level === "pass" ? "ok" : c.level === "fail" ? "danger" : c.level === "warn" ? "warn" : "muted"}>{CHECK_LABEL[c.level] ?? "unknown"}</UIBadge></td>
      <td className="small">
        {c.note && <div className={c.level === "fail" ? "error" : "muted"}>{c.note}</div>}
        {rest.length > 0 && <div>{rest.map(([k, v]) => `${k.replace(/_/g, " ")}: ${fmtValue(v)}`).join(" · ")}</div>}
        {examples.length > 0 && (
          <div className="examples">
            {examples.slice(0, 8).map((ex, i) => {
              const label = exampleLabel(ex);
              return label ? <a key={i} href={href("/browse", { q: label })}>{label}</a> : <code key={i}>{JSON.stringify(ex).slice(0, 60)}</code>;
            })}
            {examples.length > 8 && <Text muted>+{examples.length - 8} more</Text>}
          </div>
        )}
      </td>
      <td className="small">
        {c.run_id ? <a href={runHref(c.run_id)}>{ago(c.time, "Time unknown")}</a> : <Text muted>never</Text>}
      </td>
    </tr>
  );
}

/** A check example is a label, or a row with one: link it to a search. */
function exampleLabel(ex: unknown): string | null {
  if (typeof ex === "string") return ex;
  if (ex && typeof ex === "object") {
    const o = ex as Record<string, unknown>;
    const v = o.label ?? o.tag ?? o.number ?? o.src_label ?? o.src;
    return typeof v === "string" ? v : null;
  }
  return null;
}

const fmtValue = (v: unknown) =>
  typeof v === "number" ? v.toLocaleString(undefined, { maximumFractionDigits: 3 })
    : typeof v === "object" ? JSON.stringify(v).slice(0, 60) : String(v);

function ClaudeSpend({ c }: { c: NonNullable<JobsOverview["claude"]> }) {
  return (
    <>
      <Heading>Claude spend</Heading>
      <UICard>
        <Text as="p" small>
          The nightly <code>claude_reading</code> job is <OnOff on={c.schedule === "on"} />
          {c.schedule !== "on" && " (off by default because it costs money; turn it on in Dagster)"}.
          {" "}Last 30 days: <strong>{money(c.usd_30d)}</strong> across {c.runs.length} run{c.runs.length === 1 ? "" : "s"}.
        </Text>
        {Object.keys(c.limits).length > 0 && (
          <Text as="p" small>
            Limits per run: {Object.entries(c.limits).map(([k, v]) => limitText(k, v)).join(" · ")}
          </Text>
        )}
        {c.runs.length > 0 && (
          <Table variant="list" density="compact">
            <thead><tr><th>Run</th><th>Status</th><th>Model</th><th>Tokens in / out</th><th>Cost</th></tr></thead>
            <tbody>
              {c.runs.map((r) => (
                <tr key={r.run_id}>
                  <td><a href={runHref(r.run_id)}>{r.start ? when(r.start) : r.run_id.slice(0, 8)}</a></td>
                  <td><RunBadge status={r.status} /></td>
                  <td><code>{r.model || "—"}</code></td>
                  <td>{count(r.input_tokens)} / {count(r.output_tokens)}</td>
                  <td>{money(r.usd)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </UICard>
    </>
  );
}

function limitText(key: string, v: number | boolean): string {
  if (key === "batch") return v ? "batch requests (half price)" : "no batching";
  if (key === "max_sre_usd") return `${money(Number(v))} per SRE run`;
  return `up to ${count(Number(v))} ${key.replace(/^max_/, "").replace(/_/g, " ")}`;
}

export function JobRunPage({ id }: { id: string }) {
  const r = useAsync(() => api.jobRun(id), [id]);
  if (!r.data) return <section><PageHeader>Job run</PageHeader>
    <Status of={r} />
    {r.error && <p>The scheduler run could not be read. <a href={href("/jobs")}>Return to Jobs</a> to inspect available history.</p>}
  </section>;
  const d = r.data;
  const tags = Object.entries(d.tags).filter(([k]) => k !== "dagster/failure_reason");
  return (
    <section className="jobs">
      <Line>
        <PageHeader record><code>{d.job}</code></PageHeader>
        <RunBadge status={d.status} />
      </Line>
      <Text as="p" small>
        Run <code>{d.run_id.slice(0, 8)}</code> · started by {d.trigger}
        {" · Scheduler start: "}{when(d.start, "Time unknown")}
        {d.seconds != null && ` · took ${duration(d.seconds)}`}
      </Text>
      <Text as="p" small><a href={href("/jobs")}>Return to Jobs</a>{" · "}
        <a href={href("/sources")}>Inspect source Runs and Quality</a>. Scheduler times describe execution, not source event dates.</Text>
      {["FAILURE", "CANCELED"].includes(d.status) && <Notice>This execution did not complete successfully.
        Inspect errors and recorded source runs before deliberately retrying in Sources; some earlier steps may have completed.</Notice>}

      {d.errors.length > 0 && (
        <>
          <Heading>What went wrong</Heading>
          {d.errors.map((e, i) => (
            <UICard key={i} className="error-card">
              <Text as="div" small muted>{e.step ? <>step <code>{e.step}</code></> : "run"}{e.error_class && <> · {e.error_class}</>}</Text>
              <pre className="data">{e.message}</pre>
              {e.stack && (
                <Disclosure label={<>Stack trace</>}>
                  <pre className="data">{e.stack}</pre>
                </Disclosure>
              )}
            </UICard>
          ))}
        </>
      )}

      {d.assets.length > 0 && (
        <>
          <Heading>Recorded asset results</Heading>
          <div className="grid">
            {d.assets.map((a) => (
              <UICard key={a.asset} title={<code>{a.asset}</code>}>
                <Text as="p" small>Scheduler observation: {when(a.time, "Time unknown")}</Text>
                <Table variant="keyValue" density="compact" headingCase="verbatim">
                  <tbody>
                    {Object.entries(a.metadata).map(([k, v]) => (
                      <tr key={k}><th>{k.replace(/_/g, " ")}</th><td>{fmtValue(v)}</td></tr>
                    ))}
                  </tbody>
                </Table>
              </UICard>
            ))}
          </div>
        </>
      )}

      {tags.length > 0 && (
        <>
          <Heading>Tags</Heading>
          <Table variant="keyValue" density="compact" headingCase="verbatim">
            <tbody>{tags.map(([k, v]) => <tr key={k}><th>{k}</th><td><code>{v}</code></td></tr>)}</tbody>
          </Table>
        </>
      )}

      <Heading>Log (last {d.log_tail.length})</Heading>
      <div className="scroll-x">
        <Table variant="list" density="compact" className="wrap-last-column">
          <thead><tr><th>Time</th><th>Level</th><th>Step</th><th>Message</th></tr></thead>
          <tbody>
            {d.log_tail.map((l, i) => (
              <tr key={i} className={l.level === "ERROR" || l.level === "CRITICAL" ? "log-error" : undefined}>
                <td className="mono" title={l.time ?? undefined}>{when(l.time, "Time unknown", true)}</td>
                <td>{l.level}</td>
                <td className="mono">{l.step ?? ""}</td>
                <td>{l.message}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
    </section>
  );
}

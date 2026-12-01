import { useState } from "react";
import { when } from "../../format";
import { ActionStatus, Badge, Card as UICard, ConfirmAction, Table, Disclosure, Text, Notice, Heading } from "../../ui";
import { api, type RelatedUpset, type UpsetView } from "../../api";
import { Status, useAsync, useAction } from "../../lib";
import { PlotlyChart } from "../../analytics/PlotlyChart";
import { caseHref } from "./shared";

const ROLE: Record<RelatedUpset["role"], { label: string; tone: "ok" | "warn" | "danger" | "muted" }> = {
  likely_cause: { label: "Likely cause", tone: "danger" },
  likely_knock_on: { label: "Likely knock-on", tone: "warn" },
  same_time: { label: "Same time, connected", tone: "warn" },
  seen_together: { label: "Seen together before", tone: "muted" },
  coincident: { label: "Coincident", tone: "muted" },
};

const lag = (m: number) => m === 0 ? "same time" : `${Math.abs(m) >= 120 ? `${(Math.abs(m) / 60).toFixed(1)} h` : `${Math.abs(m)} min`} ${m < 0 ? "earlier" : "later"}`;

/** An upset case's triage evidence: how it spread across the plant, its detections in time order, and the other
 * upsets around it (a cascade the SRE split into several cases), with a merge so the IOC triages and dispatches once. */
export function UpsetPanel({ upsetId, itemId, person, canMerge, onMerged }: {
  upsetId: number; itemId: number; person: string; canMerge: boolean; onMerged: () => void;
}) {
  // an upset the plant's upsets no longer hold (rebuilt since the case opened) has nothing to show: no panel, not
  // "Couldn't load: no upset 329 · Try again" (tour I, I5)
  const view = useAsync(() => api.upsetView(upsetId).catch((e: Error & { status?: number }) => {
    if (e.status === 404) return null;
    throw e;
  }), [upsetId]);
  const v = view.data;
  if (view.data === null) return null;
  return (
    <UICard className="upset-panel" title="How it spread">
      <Status of={view} />
      {v && <Spread v={v} />}
      {v && <Detections v={v} />}
      {v && <Related v={v} upsetId={upsetId} itemId={itemId} person={person} canMerge={canMerge}
        onMerged={() => { view.reload(); onMerged(); }} />}
    </UICard>
  );
}

function Spread({ v }: { v: UpsetView }) {
  const s = v.spread;
  if (!s.spec || !s.summary) return <Text as="p" small muted>{s.note ?? "It reached no unit in the plant model."}</Text>;
  const order = s.summary.order;
  return <>
    <Text as="p" small>Started with <strong>{v.signature}</strong> at {when(v.upset.start)} and reached {s.summary.units}{" "}
      {s.summary.units === 1 ? "unit" : "units"}{order.length > 1 && <>: {order.slice(1, 6).map((o) => `${o.unit} (+${o.minutes_after_first} min)`).join(", ")}
      {order.length > 6 && `, and ${order.length - 6} more`}</>}.</Text>
    {order.length > 1 && <PlotlyChart spec={s.spec} label={`${s.title}. First cause ${s.summary.first_cause}.`} />}
  </>;
}

function Detections({ v }: { v: UpsetView }) {
  const shown = v.timeline.slice(0, 25);
  return (
    <Disclosure className="evidence-item" open={v.timeline.length <= 8} label={<><strong>Detections in time order</strong> <Text small muted>· {v.upset.detections} in all,
        the first is the likely first cause</Text></>}>
      <Table density="compact">
        <thead><tr><th>Started</th><th>Unit</th><th>Point</th><th>Finding</th></tr></thead>
        <tbody>{shown.map((d, i) => (
          <tr key={d.id}><td>{when(d.start)}</td><td>{d.unit ?? "—"}</td><td>{d.point ?? "—"}</td>
            <td>{d.finding}{i === 0 && <> <Badge tone="danger">first</Badge></>}{d.end === null && <> <Badge tone="warn">still on</Badge></>}</td></tr>
        ))}</tbody>
      </Table>
      {v.timeline.length > shown.length && <Text as="p" small muted>The first {shown.length} of {v.detections_shown} shown.</Text>}
    </Disclosure>
  );
}

function Related({ v, upsetId, itemId, person, canMerge, onMerged }: {
  v: UpsetView; upsetId: number; itemId: number; person: string; canMerge: boolean; onMerged: () => void;
}) {
  const a = useAction();
  const [done, setDone] = useState<{ text: string; moved?: number } | null>(null);
  const rows = v.related.related.filter((r) => r.role !== "coincident" || r.work_item_id);
  return (
    <section>
      <Heading level={3}>Around the same time</Heading>
      <Text as="p" small muted>Other upsets within {v.related.window_hours} h, most likely related first. {v.related.basis}</Text>
      {v.merged.length > 0 && <Text as="p" small>Merged into this case: {v.merged.map((m) => m.signature).join("; ")}.</Text>}
      {rows.length === 0 && <Text as="p" small muted>Nothing connected in the plant model or seen with it before.</Text>}
      <ul className="related-upsets">
        {rows.map((r) => {
          const role = ROLE[r.role];
          const other = r.work_item_id && !r.same_case && r.case_state !== "done" && r.case_state !== "cancelled";
          // A likely cause hosts the event: this case moves under it. Anything else comes into this case.
          const up = r.role === "likely_cause";
          return (
            <li key={r.id} className="evidence-item">
              <div><Badge tone={role.tone}>{role.label}</Badge> <strong>{r.signature}</strong>{" "}
                <Text small muted>· {lag(r.lag_minutes)} · {r.hops === null ? "not linked in the plant model" :
                  r.hops === 0 ? "shares a unit" : `${r.hops} ${r.hops === 1 ? "link" : "links"} away`}
                  {r.seen_together > 0 && ` · seen together ${r.seen_together}× in 90 days`}</Text></div>
              <Text as="div" small>
                {r.same_case ? "Already on this case." : r.work_item_id
                  ? <>Case <a href={caseHref(r.work_item_id)}>{r.case_title ?? `#${r.work_item_id}`}</a>{r.case_state && r.case_state !== "open" && ` (${r.case_state})`}</>
                  : <Text muted>No case: too small to hand to the IOC on its own.</Text>}
              </Text>
              {canMerge && other && (
                <ConfirmAction busy={!!a.busy} label={up ? "Move this case under it" : "Bring into this case"}
                  consequence={up
                    ? `This case (#${itemId}) joins case #${r.work_item_id} and is cancelled, with the reason on both histories. Triage and dispatch it once, from ${r.signature}. Split it back out on Exceptions if it was a different event.`
                    : `Case #${r.work_item_id} joins this one and is cancelled, with the reason on both histories. Triage and dispatch it once from here. Split it back out on Exceptions if it was a different event.`}
                  onConfirm={() => a.run("merge", () => up
                    ? api.mergeUpset(upsetId, r.id, person, `${ROLE[r.role].label.toLowerCase()}: ${r.signature}, ${lag(r.lag_minutes)}`)
                    : api.mergeUpset(r.id, upsetId, person, `${ROLE[r.role].label.toLowerCase()} of ${v.signature}, ${lag(r.lag_minutes)}`),
                  (res) => { setDone(up ? { text: `Merged: this case now runs as case #${res.item_id}.`, moved: res.item_id }
                    : { text: `Merged: case #${res.cancelled_case} is now part of this one.` }); onMerged(); })} />
              )}
            </li>
          );
        })}
      </ul>
      <ActionStatus busy={a.busy} error={a.error}>
        {done && <Notice>{done.text} {done.moved && <a href={caseHref(done.moved)}>Open that case</a>}</Notice>}
      </ActionStatus>
    </section>
  );
}

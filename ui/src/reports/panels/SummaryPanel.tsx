/** The `summary` panel: the AI note for this report, scope, window and day, written by the summary specialist from the
 * report's own panel results and kept for everyone. The first visit with AI access to the report's default view (its
 * default window, ending today) writes it, and writes it again once the kept one went stale (the server says when:
 * `due`); another scope, window or day shows "Write the note" to someone with AI
 * access. A read only reads the kept note. */
import { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import type { ReportSummary, SummaryPanelResult } from "../../api/commentary";
import { usePermission } from "../../Auth";
import { ago } from "../../format";
import { entityHref, errorMessage, href } from "../../lib";
import { display } from "../../entityRefs";
import { useEntityNames } from "../../useEntityNames";
import { Button, ErrorText, List, Text } from "../../ui";
import { PanelFrame, usePanel } from "../panels";
import type { PanelProps } from "../spec";

/** A citation by its name: a case, an entity, or a measure by its label (a key is never shown). */
function Cite({ c, names, labels }: { c: string; names: ReturnType<typeof useEntityNames>; labels: Record<string, string> }) {
  const n = /^case:(\d+)$/.exec(c);
  if (n) return <a href={href(`/cases/${n[1]}`)}>case {n[1]}</a>;
  if (c.startsWith("fz-")) return <a href={entityHref(c)}>{display(c, names)}</a>;
  if (labels[c]) return <a href={href(`/metrics/${encodeURIComponent(c)}`)}>{labels[c]}</a>;
  return null;
}

function Cites({ cites, names, labels }: { cites: string[]; names: ReturnType<typeof useEntityNames>; labels: Record<string, string> }) {
  const shown = cites.filter((c) => /^case:\d+$/.test(c) || c.startsWith("fz-") || labels[c]);
  if (!shown.length) return null;
  return <Text small muted> {shown.map((c, j) => <span key={c}>{j > 0 ? " · " : ""}<Cite c={c} names={names} labels={labels} /></span>)}</Text>;
}

export function SummaryPanel(props: PanelProps) {
  const { report, panel, scope, window, at } = props;
  const key = report.definition.key;
  const ai = usePermission("ai");
  const period = { scope, window, at };
  const kept = usePanel<SummaryPanelResult>(props);
  const [written, setWritten] = useState<{ here: string; summary: ReportSummary } | null>(null);
  const [writing, setWriting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const asked = useRef<string | null>(null);
  const here = `${key}|${period.scope}|${window}|${at}`;
  const canWrite = ai && !!kept.data?.can_write;
  const note = written?.here === here ? written.summary : kept.data?.summary ?? null;
  // a note that fails its checks is shown only to whoever can write it again; what the checks found is the server's
  // (Evals), not a line on the report (tour H10: "Check cites case:898, not on the page")
  const summary = note && (canWrite || note.checks?.ok !== false) ? note : null;
  const names = useEntityNames([...new Set((summary?.points ?? []).flatMap((p) => p.cites).filter((c) => c.startsWith("fz-")))]);
  // a note written unasked that fails says nothing (tour H10): the button to write it stays; one asked for says why
  const write = (rewrite = false, unasked = false) => {
    asked.current = here;
    setWriting(true);
    setError(null);
    api.writeReportSummary(key, period, rewrite).then((r) => setWritten({ here, summary: r.summary }),
      (e) => { if (!unasked) setError(errorMessage(e)); })
      .finally(() => setWriting(false));
  };
  useEffect(() => {
    // Once per period per visit, never retried, and only on the report's own view (the server says when: `due`).
    if (!ai || !kept.data?.due || !kept.data.can_write || asked.current === here) return;
    write(false, true);
  }, [ai, here, kept.data?.due, kept.data?.can_write]);
  return <PanelFrame title={panel.title ?? "Summary"} result={kept.data} loading={kept} className="report-summary"
    detail={summary ? <>Claude · {ago(summary.written_at)} · shared</> : undefined}>
    {summary && <>
      <Text as="p"><strong>{summary.headline}</strong></Text>
      {summary.points.length > 0 && <List>{summary.points.map((p, i) => <li key={i}>{p.text}
        <Cites cites={p.cites} names={names} labels={summary.labels ?? {}} />
      </li>)}</List>}
      {canWrite && !writing && <Button variant="link" size="sm" onClick={() => write(true)}>Write again</Button>}
    </>}
    {writing && <Text small muted>{summary ? "Writing a newer one…" : "Writing the note…"}</Text>}
    {!summary && !writing && kept.data && (canWrite
      ? <Button size="sm" onClick={() => write()}>Write the note</Button>
      : <Text small muted>No note for this period.</Text>)}
    <ErrorText>{error}</ErrorText>
  </PanelFrame>;
}

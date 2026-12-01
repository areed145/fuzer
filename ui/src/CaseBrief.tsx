/** The specialist brief on a case (P4.3): what the owning specialist found before anyone opened it and its proposed
 * disposition with a confidence. What it cost is AI usage's, not the case's (#1348), and what it could not check (a
 * method with no measurement to run on) is the agent's working, not the case's: it stops the gate, and the proposal's
 * confidence says it (#1384). The person who decides says whether they followed the proposal; the brief never decides. */
import { useState } from "react";
import { useAction } from "./lib";
import { ago, percent, when } from "./format";
import { api, type WorkItem } from "./api";
import { Actor } from "./work";
import { Markdown } from "./Markdown";
import { say } from "./wording";
import { Badge, Button, Card, Disclosure, Input, Notice, Table, ErrorText, Line, Text } from "./ui";

const pct = (x: number | null | undefined) => (x == null ? "no confidence given" : `${percent(x)} confident`);
const FOLLOWED = { yes: "Followed", partly: "Partly followed", no: "Not followed" } as const;

export function CaseBrief({ it, person, readOnly = false, reload }: {
  it: WorkItem; person?: string; readOnly?: boolean; reload?: () => void;
}) {
  const v = it.brief;
  const [note, setNote] = useState("");
  const act = useAction();
  if (!v || (!v.expected && !v.entry)) return null;
  const e = v.entry;
  if (!e) {
    if (it.closed_at) return null;
    return <Card className="case-brief" title="Specialist brief"><Text as="p" small muted>The specialist has not briefed this case yet. Due {when(v.due)}.</Text></Card>;
  }
  // the specialist could not be reached: it is asked again on its own, and a person can ask now (P5.32a, tour H2)
  if (e.missing && e.retrying) return <Card className="case-brief" title="Specialist brief">
    <Line small>
      <span>Brief failed, retrying{e.retry_at && Date.parse(e.retry_at) > Date.now() ? ` ${ago(e.retry_at)}` : ""}.</span>
      {!readOnly && person && <Button variant="secondary" size="sm" disabled={!!act.busy}
        onClick={() => act.run("retry", () => api.retryBrief(it.id, person), reload)}>Try again</Button>}
    </Line>
    <ErrorText>{act.error}</ErrorText>
  </Card>;
  if (e.missing) return <Card className="case-brief" title="Specialist brief"><Text as="p" small>No brief: {e.missing}.</Text></Card>;
  const b = e.brief ?? {};
  const p = b.proposal ?? {};
  const evidence = b.evidence ?? [], analysis = b.analysis ?? [], similar = b.similar ?? [];
  return (
    <Card className="case-brief" title="Specialist brief">
      {/* the specialist cites entities by id ("V-2002 (fz-tag-89c2b263acef)"): read by name, as every page does (tour D8) */}
      {b.what_happened && <Markdown text={say(b.what_happened)} />}
      {p.disposition && (
        <Notice tone="info">
          <strong>Proposed: {say(p.disposition)}</strong> <Text small>({pct(p.confidence)})</Text>
          {p.why && <Text as="div" small><Markdown text={say(p.why)} /></Text>}
        </Notice>
      )}
      {(e.lessons ?? []).length > 0 && (
        <Text as="div" small><strong>Reviewed lessons it was given</strong>
          <ul>{(e.lessons ?? []).map((l) => <li key={l.id}>{say(l.title)}{l.by && <> (approved by <Actor who={l.by} />)</>}
            {l.review_overdue && <> <Badge tone="warn">review overdue</Badge></>}</li>)}</ul>
        </Text>
      )}
      {evidence.length + analysis.length + similar.length > 0 && (
        <Disclosure label={<>Evidence, analysis and similar cases</>}>
          {evidence.length > 0 && <Table density="compact" variant="list">
            <thead><tr><th>Record</th><th>Shows</th></tr></thead>
            <tbody>{evidence.map((x, i) => <tr key={i}><td className="small"><Markdown text={say(x.ref ?? "")} /></td><td className="small"><Markdown text={say(x.says ?? "")} /></td></tr>)}</tbody>
          </Table>}
          {analysis.length > 0 && <Table density="compact" variant="list">
            <thead><tr><th>Method</th><th>Result</th></tr></thead>
            <tbody>{analysis.map((x, i) => <tr key={i}><td className="mono small">{x.method}</td><td className="small">{say(x.says)}</td></tr>)}</tbody>
          </Table>}
          {similar.length > 0 && <Table density="compact" variant="list">
            <thead><tr><th>Similar case</th><th>What fixed it</th></tr></thead>
            <tbody>{similar.map((x, i) => <tr key={i}><td className="mono small">{x.case}</td><td className="small">{say(x.fixed_by)}</td></tr>)}</tbody>
          </Table>}
        </Disclosure>
      )}
      {v.verdict ? (
        <Text as="p" small>{FOLLOWED[v.verdict.followed]} by <Actor who={v.verdict.by} /> {when(v.verdict.at)}
          {v.verdict.note && <>: {v.verdict.note}</>}</Text>
      ) : !readOnly && person && p.disposition ? (
        <Line small>
          <span>Did you follow the proposal?</span>
          <Input aria-label="Note on the proposal" placeholder="Note (optional)" value={note}
            onChange={(ev) => setNote(ev.target.value)} />
          {(["yes", "partly", "no"] as const).map((f) => (
            <Button key={f} disabled={!!act.busy}
              onClick={() => act.run(f, () => api.briefVerdict(it.id, person, f, note || undefined), reload)}>
              {FOLLOWED[f]}</Button>
          ))}
          <ErrorText>{act.error}</ErrorText>
        </Line>
      ) : null}
    </Card>
  );
}

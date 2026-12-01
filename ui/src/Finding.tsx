import "./styles/finding.css";
import { money, percent, when } from "./format";
import type { CaseSource, Finding, FindingItem } from "./api";
import { entityHref } from "./lib";
import { Card, Disclosure, Facts, Text, List, Heading } from "./ui";
import { reportedBy } from "./work";
import { detectorName, person, say, unit as wordUnit } from "./wording";

const ORIGIN: Record<Finding["origin"], string> = { deterministic: "Rule", agentic: "Agent", external: "Another system" };

function number(v: number): string {
  return v.toLocaleString(undefined, { maximumSignificantDigits: 4 });
}

function Value({ item }: { item: FindingItem }) {
  const { kind, value, unit } = item;
  if (kind === "asset") return <a href={entityHref(String(value))}>{item.text}</a>;
  if (kind === "flag") return <>{value ? "yes" : "no"}</>;
  if (kind === "time") return <time dateTime={String(value)}>{when(String(value))}</time>;
  if (kind === "page" && String(value).startsWith("#/")) return <a href={String(value)}>{item.text ?? "Open"}</a>;
  if (kind === "link" && /^https?:\/\//.test(String(value))) return <a href={String(value)} target="_blank" rel="noopener noreferrer">{item.text ?? "Open"}</a>;
  return <>{typeof value === "number" ? number(value) : say(String(value))}{unit ? ` ${wordUnit(unit)}` : ""}</>;
}

/** The findings Fuzer works out when a person asks: Auto-assign and an outage's windows (ops/replan.py). */
const ASKED = new Set(["replan.auto_assign", "replan.outage_window"]);

const WHO: Record<Finding["origin"], string> = { deterministic: "A rule", agentic: "An agent", external: "Another system" };

/** Who reported an outside finding: the person its items name ("Reported by" on a field report, "From" on a message),
 * else the person who opened the case from it (`openedBy`, when that is a person and not the system that raised it): a
 * field report kept before it named its reporter read "Another system found this" (tour D17). */
const reporter = (finding: Finding, openedBy?: string | null, source?: string | null): string | null => {
  if (finding.origin !== "external") return null;
  const r = finding.items.find((i) => i.label === "Reported by" || i.label === "From");
  if (r) return person(String(r.value));
  const human = openedBy && openedBy !== source && openedBy !== "system" && !/^(agent|detector):/.test(openedBy);
  return human ? person(openedBy) : null;
};

/** What was found, as one sentence a person reads first (#1082): who found it, when, what, and what is at stake.
 * "A rule found this on Dec 30, 2025, 9:20 PM: Low alarm on OK-J08-03 (peak 156 psig) ..., still going. $4,026 at
 * stake." The labelled fields stay one tap away. */
export function findingSentence(finding: Finding, title: string, openedBy?: string | null, source?: string | null): string {
  const going = finding.items.find((i) => i.kind === "flag" && /still going/i.test(i.label));
  const at = finding.start ? ` on ${when(finding.start)}${finding.end ? ` to ${when(finding.end)}` : ""}` : "";
  const what = say(title).replace(/[.?\s]+$/, "");
  const stake = finding.value_usd != null && finding.value_usd > 0 ? ` ${money(finding.value_usd)} at stake.` : "";
  const sure = finding.confidence != null ? ` ${percent(finding.confidence)} confident.` : "";
  const who = reporter(finding, openedBy, source);
  // a follow-up's close-out note is what it asks, so it is said with it (tour G, G20), as the close-out's words: it says
  // what was done too, so it is not "Left to do" (tour I, G20; "Left to do" is how one kept before reads)
  const left = finding.items.find((i) => i.label === "Close-out note" || i.label === "Left to do");
  const todo = left ? ` The close-out said: ${say(String(left.value)).replace(/[.\s]+$/, "")}.` : "";
  // a plan change a planner asked for was worked out, not found: no "A rule found this" on their own request (tour H15)
  const asked = ASKED.has(finding.detector);
  return `${asked ? "Worked out" : who ? `${who} reported this` : `${WHO[finding.origin]} found this`}${asked ? at.replace(/^ on /, " for ") : at}: ${what}${going ? (going.value ? ", still going" : ", now over") : ""}.${todo}${stake}${sure}`;
}

/** The one evidence component (P1.1): a finding reads the same on the case, the task and the phone. How it was
 * found comes first (rule, agent or another system, with the method and its standard), then when, then what was
 * found as labelled values with their units, times in local time and assets by name. */
export function FindingEvidence({ finding, checks = true, openedBy, source }: {
  finding: Finding; checks?: boolean; openedBy?: string | null; source?: string | null;
}) {
  const who = reporter(finding, openedBy, source);
  return (
    <div className="finding">
      <Facts items={[
        ["Found by", who ?? ORIGIN[finding.origin]],
        finding.method && ["Method", finding.method],
        finding.standard && ["Standard", finding.standard],
        finding.start && ["Window", <><time dateTime={finding.start}>{when(finding.start)}</time>
          {finding.end ? <> to <time dateTime={finding.end}>{when(finding.end)}</time></> : null}</>],
        finding.confidence != null && ["Confidence", percent(finding.confidence)],
        finding.value_usd != null && ["Value at stake", money(finding.value_usd)],
        ...finding.items.filter((item) => !(item.label === "Reported by" && who))
          .map((item) => [item.label === "Left to do" ? "Close-out note" : item.label, <Value item={item} />] as const),
      ]} />
      {checks && finding.checks.length > 0 && <>
        <Heading level={4} small>Checks before the work</Heading>
        <List as="ol" small>{finding.checks.map((c) => <li key={c}>{say(c)}</li>)}</List>
      </>}
    </div>
  );
}

/** What was found, from every system that reported the event this case works, so the decision weighs them together
 * (#464, P1.1). One source reads as its finding; several are listed, each with its own. */
export function CaseFindings({ sources, openedBy }: { sources?: CaseSource[]; openedBy?: string | null }) {
  const all = sources ?? [];
  if (!all.length) return null;
  if (all.length === 1) return (
    <Card className="case-findings" title="What was found">
      <p className="finding-sentence">{findingSentence(all[0].finding, all[0].title, openedBy, all[0].source)}</p>
      <Disclosure className="evidence-item" label="How it was found and the values">
        <FindingEvidence finding={all[0].finding} openedBy={openedBy} source={all[0].source} />
      </Disclosure>
    </Card>
  );
  return (
    <Card className="case-findings" title={reportedBy(all)}>
      {all.map((x) => <Disclosure key={x.id} open className="evidence-item" label={<><strong>{x.label}</strong> from {detectorName(x.source ?? "unknown")}: {say(x.title)}{" "}
          <Text small muted>· {when(x.first_seen)}{x.state !== "open" ? ` · ${x.state}` : ""}</Text></>}>
        <FindingEvidence finding={x.finding} />
      </Disclosure>)}
    </Card>
  );
}

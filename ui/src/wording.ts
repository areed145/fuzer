/** Words for people (#1072): the browser half of the display layer in `src/fuzer/core/wording.py`. Alarm kinds,
 * unit symbols, queue names and plurals read the same on every page, whatever spelling the record carries. */

import { when, whenDay } from "./format";

const LIMIT: Record<string, string> = { hihi: "high-high", hi: "high", lo: "low", lolo: "low-low" };
const BASIS: Record<string, string> = { alarm: "alarm", iow: "IOW limit", learned: "learned normal range" };
const KEYS: Record<string, string> = {
  stopped: "Stopped", step: "Step change", drift_up: "Drifting up", spe: "Multivariate anomaly",
  dp_rising: "Pressure drop rising",
};

/** A detection key as words: alarm:lo is "Low alarm", iow:hi "High IOW limit". */
export function alarm(key: string | null | undefined): string {
  if (!key) return "Process upset";
  if (KEYS[key]) return KEYS[key];
  const [head, tail = ""] = key.split(":", 2);
  if (BASIS[head] && LIMIT[tail]) {
    if (head === "learned") return `${tail.startsWith("hi") ? "Above" : "Below"} learned normal range`;
    const words = `${LIMIT[tail]} ${BASIS[head]}`;
    return words[0].toUpperCase() + words.slice(1);
  }
  if (head === "instrument") return `Instrument fault (${tail.replace(/_/g, " ")})`;
  const words = key.replace(/[:_]/g, " ");
  return words[0].toUpperCase() + words.slice(1);
}

const lowerFirst = (s: string) => (s.length > 1 && s[1] === s[1].toUpperCase() && /[A-Z]/.test(s[1]) ? s : s[0].toLowerCase() + s.slice(1));

const UNIT = /(?<![\w])(?:k|M)?(?:Sm3|Am3|m3)(?!\w)|(?<![\w])deg[CF](?!\w)|(?<=\d ?)um(?!\w)|^um$/g;

/** Unit spellings in running text as their symbols: degF is °F, degC is °C, Sm3 Sm³, um µm (only after a number). */
export function units(text: string): string {
  return text.replace(UNIT, (s) => (s === "um" ? "µm" : s === "degC" ? "°C" : s === "degF" ? "°F" : s.replace("3", "³")));
}

/** A unit as printed. */
export const unit = (u: string | null | undefined): string => (u ? units(u) : "");

/** A routing role as its queue: "role:data_steward" and "ops_lead" read "data steward queue", "ops lead queue". */
export function queue(role: string | null | undefined): string {
  const name = String(role ?? "").replace(/^role:/, "").replace(/_/g, " ").trim();
  return name ? `${name} queue` : "no queue";
}

/** A person's roles in short form, as a picker shows them (tour F, F17): an owner holds "every role", and more than
 * two read as the first and a count ("ops lead +4"), never all seven in one option. */
export function rolesShort(roles: string[], owner?: boolean): string {
  if (owner) return "every role";
  const words = roles.map((r) => r.replace(/_/g, " "));
  return words.length > 2 ? `${words[0]} +${words.length - 1}` : words.join(", ");
}

/** "1 detection", "7 detections". */
export function plural(n: number, word: string, many?: string): string {
  return `${n.toLocaleString()} ${n === 1 ? word : many ?? `${word}s`}`;
}

const KEY = /(?<![\w:/])((?:alarm|iow|learned|instrument):[a-z_]+)(?!\w)/g;
const ROLE = /\brole:([a-z_]+)( queue)?/g;
const SNAKE_QUEUE = /\b([a-z]+(?:_[a-z]+)+) queue\b/g;
// a source system named in a sentence by its key ("sap has it under"), never inside an id or a path
const SYSTEM = /(?<![\w:/.\-])(sap|jde|sre|dcs)(?![\w:/.\-])/g;
// the shared demo sign-in, as the record keeps it ("user:demo"); people see the account's name
const DEMO_ACTOR = /\buser:demo\b/g;
// a signed-in account as the record keeps it ("user:9abd…"); people see the account's display name
const ACCOUNT_ACTOR = /\buser:[0-9a-f]{32}\b/g;
const NAMES_KEY = "fuzer.people-names";
// the last names this browser saw, so a page opens with names rather than a placeholder while the list reloads
let accountNames: Record<string, string> = (() => {
  try { return JSON.parse(globalThis.localStorage?.getItem(NAMES_KEY) ?? "{}") ?? {}; } catch { return {}; }
})();

/** The accounts' display names by actor (GET /work/names), loaded once by the app shell. */
export function setPeopleNames(names: Record<string, string>) {
  if (!names || Array.isArray(names) || names === accountNames) return;
  accountNames = names;
  try { globalThis.localStorage?.setItem(NAMES_KEY, JSON.stringify(names)); } catch { /* names last for this visit */ }
}
const accountName = (actor: string) => accountNames[actor] ?? "a signed-in user";

/** A state or label as a sentence starts: "open" reads "Open". */
export const cap = (s: string | null | undefined): string => (s ? s[0].toUpperCase() + s.slice(1) : "");

let workKinds: Record<string, string> = {};
/** Each kind of work's label (GET /work/kinds), loaded once by the app shell. */
export function setWorkKinds(kinds: Record<string, string>) {
  if (kinds && !Array.isArray(kinds)) workKinds = kinds;
}
/** A kind of work (a case's or an event's type) by its one label (#1358): "SAP order", never "sap order" on one page
 * and "Sap order" on the next; a kind nothing labels reads as its name in words, as the server says it. */
export const workKind = (type: string): string => workKinds[type] ?? cap(type.replace(/_/g, " "));

// Sources whose key is not a word (#1383): "ptw" read "Ptw"; the demo's sample crew, the synthetic field operators a
// demonstration facility runs (ops/sample_crew.py), read as a source name in lower case beside the kind.
// The data steward's jobs raise work as "stewardship" (tour G, C8), and the SRE's upsets are Fuzer's own (tour H9).
const SOURCE_WORDS: Record<string, string> = { ptw: "Permit to work", "sample crew": "Demo crew", stewardship: "Data steward checks",
  sre: "Fuzer" };

/** What raised an event, as words (#16): "alarm_performance" reads "Alarm performance", an agent ("agent:opportunity_scan")
 * as Fuzer, and a person who raised it ("user:demo") by their name. Every row and finding that says
 * where an event came from reads it here: a row read it as a person and showed "Machine health · rotating_screen"
 * (tour D8). */
export function detectorName(source: string): string {
  if (SOURCE_WORDS[source]) return SOURCE_WORDS[source];
  // a follow-up is raised from the case it follows up (tour G, C8: "case:989" in the Source filter)
  const fromCase = /^case:(\d+)$/.exec(source);
  if (fromCase) return `Case ${fromCase[1]}`;
  return /^[a-z0-9]+(_[a-z0-9]+)*$/.test(source)
    ? cap(source.replace(/_/g, " ")).replace(/\b(sre|sap|iow|dcs)\b/gi, (w) => w.toUpperCase()) : person(source);
}

/** Who did something, as a name: the demo sign-in reads "Demo account", the system "Fuzer". */
export function person(who: string | null | undefined): string {
  if (!who) return "";
  // the SRE is Fuzer's own loop watching the process data, not someone people deal with: "started by SRE agent" and
  // "Reported 3 times by SRE" named an internal part (tour H9)
  // Every agent is Fuzer too: which specialist ran a step is the server's, not a page's ("with Field operations
  // facilities agent", "Reporter agent", "Planner agent", tour I, H9)
  if (who === "system" || /^agent:[a-z0-9_-]+$/.test(who)) return "Fuzer";
  // a detector reads as what it is (red team #16): "detector:rotating_screen" is the "Rotating screen detector"
  const machine = /^(detector):([a-z0-9_-]+)$/.exec(who);
  if (machine) return `${cap(machine[2].replace(/[_-]/g, " ")).replace(/\b(sre|sap|iow|dcs)\b/gi, (w) => w.toUpperCase())} ${machine[1]}`;
  return who.replace(DEMO_ACTOR, "Demo account").replace(ACCOUNT_ACTOR, accountName);
}

// A date or a plant time written into text ("tripped 2026-11-27 04:45", "due 2026-12-14"), never one inside an id,
// a path or a record's key ("10-V-2004@2026-11-30"), nor an instant with an offset (tour H, H9)
const ISO_DATE = /(?<![\w@/=.:-])(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2})(?::\d{2})?)?(?!\w|[:.-]\d|\+\d)/g;

// A day written without its year by a model ("has read 0% since 12-02 07:30", "trips on 11-22 and 11-24", tour I,
// H11): read as this year's, only after a word that says it is a day, or with a time
const MONTH_DAY = /(?<![\w@/=.:-])((?:since|on|from|to|until|till|at|by|after|before|and) )?(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?: (\d{2}:\d{2}))?(?![\w:-]|[.]\d)/g;

/** A date written into text as the app shows dates: "2026-11-27 04:45" reads "Nov 27, 4:45 AM", "2026-12-14"
 * "Dec 14", with the year only when it is not this year. */
export const dates = (text: string): string =>
  text.replace(ISO_DATE, (_, day: string, time?: string) => (time ? when(`${day}T${time}`).replace(/ plant time$/, "") : whenDay(day)))
    .replace(MONTH_DAY, (all, lead: string, m: string, d: string, time?: string) => {
      if (!lead && !time) return all;  // "10-12" alone may be anything; after "since", or with a time, it is a day
      const day = `${new Date().getFullYear()}-${m}-${d}`;
      return (lead ?? "") + (time ? when(`${day}T${time}`).replace(/ plant time$/, "") : whenDay(day));
    });

/** Text a record carries, in people's words: alarm keys, queue roles, unit spellings and written dates. Text with
 * none comes back unchanged. */
export function say(text: string): string;
export function say(text: string | null | undefined): string | null | undefined;
export function say(text: string | null | undefined) {
  if (!text) return text;
  return units(dates(text)
    .replace(KEY, (_, k: string) => lowerFirst(alarm(k)))
    .replace(ROLE, (_, r: string, q?: string) => (q ? queue(r) : queue(r).replace(/ queue$/, "")))
    .replace(SNAKE_QUEUE, (_, r: string) => queue(r))
    .replace(SYSTEM, (k: string) => k.toUpperCase())
    .replace(DEMO_ACTOR, "Demo account")
    .replace(ACCOUNT_ACTOR, accountName));
}

const DOC_TYPES: Record<string, string> = {
  pid: "P&ID drawing", p_id: "P&ID drawing", pfd: "Process flow diagram", oem_manual: "OEM manual", datasheet: "Datasheet",
  procedure: "Procedure", troubleshooting_guide: "Troubleshooting guide", drawing: "Drawing",
};

/** Each kind's name as people read it, filled from the declared ontology (applyOntology in kinds.ts): the one place a
 * kind is labelled. */
export const KIND_LABELS: Record<string, string> = {};

/** What an entity is, in the words of someone who works the plant (#1072): a compressor's page says "Compressor"
 * (its template), not "Tag"; a drawing says "P&ID drawing", not "Document". Other kinds read as the ontology labels them. */
export function kindWord(kind: string, fields?: { template?: unknown; doc_type?: unknown; format?: unknown }): string {
  const template = typeof fields?.template === "string" ? fields.template.trim() : "";
  if (kind === "tag" && template) return template;
  const doc = typeof fields?.doc_type === "string" ? fields.doc_type.toLowerCase() : "";
  if (kind === "document" && doc) return DOC_TYPES[doc] ?? doc.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
  // the ontology is the one place a kind is labelled; before it loads, the kind's own name
  const label = KIND_LABELS[kind];
  return label ?? kind.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}

/** Kinds people operate and ask about as assets; any other record is asked about as itself. */
export const ASSET_KINDS = ["tag", "equipment", "well", "facility", "area"];

/** Plant abbreviations a record lower-cased, as written on the plant (#1072): "lp production separator" reads
 * "LP production separator", "st1 test separator" "ST1 test separator"; and a date written into a title as the pages
 * show dates ("Step change on 20-GT-2000A from 2026-11-30 13:10" on Plan, tour I, H9). */
export const acronyms = (text: string): string =>
  dates(text).replace(/\b(lp|hp|mp|ip|esd|psv|st\d|gt\d?)\b/g, (w) => w.toUpperCase());


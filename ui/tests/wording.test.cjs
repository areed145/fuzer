// The browser half of the wording layer (#1072): what people read carries no machine text.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { runInNewContext } = require("node:vm");
const ts = require("typescript");

// wording reads dates as format writes them, so format is loaded the same way
const load = (file, require) => {
  const out = {};
  const code = ts.transpileModule(readFileSync(resolve(__dirname, `../src/${file}`), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  runInNewContext(code, { exports: out, require });
  return out;
};
const format = load("format.ts");
const exportsObject = load("wording.ts", () => format);
const { KIND_LABELS, acronyms, alarm, detectorName, kindWord, person, plural, queue, say, setPeopleNames, unit } = exportsObject;

const MACHINE = /\b(?:alarm|iow|role):[a-z_]|\bdegC\b|\bSm3\b|\b[a-z]+_[a-z_]+ queue\b/;

test("record text reads in people's words, and words that only contain a unit stay", () => {
  for (const [raw, want] of [
    ["OK_J08_03.WHP alarm:lo: 8 Sm3 oil at risk", "OK_J08_03.WHP low alarm: 8 Sm³ oil at risk"],
    ["with the ops_lead queue, sent to role:data_steward", "with the ops lead queue, sent to data steward"],
    ["48.06 degC, 3,548 Am3/h, 12 kSm3/d, 4.2 um", "48.06 °C, 3,548 Am³/h, 12 kSm³/d, 4.2 µm"],
    ["summer um and a forum", "summer um and a forum"],
  ]) {
    assert.equal(say(raw), want);
    assert.equal(say(want), want);
    assert.doesNotMatch(want, MACHINE);
  }
});

test("alarm kinds, units, queues, plurals, kinds and acronyms", () => {
  assert.equal(alarm("alarm:hihi"), "High-high alarm");
  assert.equal(alarm("iow:lo"), "Low IOW limit");
  assert.deepEqual([unit("degC"), unit("Sm3/d"), unit("um"), unit("barg"), unit(null)], ["°C", "Sm³/d", "µm", "barg", ""]);
  assert.equal(queue("role:data_steward"), "data steward queue");
  assert.equal(queue("ops_lead"), "ops lead queue");
  assert.deepEqual([plural(1, "event"), plural(3, "event"), plural(1, "place")], ["1 event", "3 events", "1 place"]);
  assert.equal(kindWord("tag", { template: "Compressor" }), "Compressor");
  assert.equal(kindWord("work_order", {}), "Work order");  // before the ontology loads: the kind's own name
  KIND_LABELS.timeseries = "Historian point";  // then the ontology's label, the one place a kind is named
  assert.equal(kindWord("timeseries"), "Historian point");
  assert.equal(kindWord("document", { doc_type: "oem_manual" }), "OEM manual");
  assert.equal(kindWord("document", {}), "Document");
  assert.equal(acronyms("365-day preventive maintenance, lp production separator"), "365-day preventive maintenance, LP production separator");
  assert.equal(acronyms("st1 test separator, help"), "ST1 test separator, help");
  // tour I, H9: a title with a date in it on Plan read "Step change on 20-GT-2000A from 2026-11-30 13:10"
  assert.match(acronyms("Step change on 20-GT-2000A from 2026-11-30 13:10"), /^Step change on 20-GT-2000A from Nov 30(, 2026)?, 1:10 PM$/);
});

test("a signed-in account reads as its name, never its actor id", () => {
  const id = "user:9abd0c5686d748c987c6101bfc432705";
  assert.equal(person(id), "a signed-in user");  // before the names load: no id on screen
  setPeopleNames({ [id]: "Adam Reeder" });
  assert.equal(person(id), "Adam Reeder");
  assert.equal(person("user:demo"), "Demo account");
  assert.equal(person("system"), "Fuzer");
  // a hyphen in an agent's name kept it raw: "agent:maintenance-integrity wrote the specialist brief" (tour C8); every
  // agent reads as Fuzer (tour I, H9: "Maintenance integrity agent", "Reporter agent" on cases)
  assert.equal(person("agent:maintenance-integrity"), "Fuzer");
  assert.equal(person("agent:field_ops_facilities"), "Fuzer");
  assert.equal(person("detector:rotating_screen"), "Rotating screen detector");
  assert.equal(say(`handed over by ${id}`), "handed over by Adam Reeder");
});

test("#16 what raised an event reads as words, not its code", () => {
  assert.equal(detectorName("alarm_performance"), "Alarm performance");
  assert.equal(detectorName("rotating_screen"), "Rotating screen");
  // the SRE is Fuzer's own loop (tour H9: "Reported 3 times by SRE", "started by SRE agent")
  assert.equal(detectorName("sre"), "Fuzer");
  assert.equal(person("agent:sre"), "Fuzer");
  assert.equal(detectorName("agent:opportunity_scan"), "Fuzer");
  assert.equal(detectorName("SAP PM"), "SAP PM");
  // a row's source is a system or the person who raised it, read here, never as an actor (tour D8:
  // "Machine health · rotating_screen")
  assert.equal(detectorName("user:demo"), "Demo account");
  assert.equal(detectorName("sample crew"), "Demo crew");
});

test("dates written into text read as the pages show them, never an id or an instant (tour H, H9)", () => {
  const y = new Date().getFullYear();
  assert.equal(say(`Train from 20-V-2101A tripped ${y}-11-27 04:45: no precursor`), "Train from 20-V-2101A tripped Nov 27, 4:45 AM: no precursor");
  assert.equal(say(`on order (4500000010), due ${y}-12-14`), "on order (4500000010), due Dec 14");
  assert.equal(say(`from ${y - 1}-12-30 21:20`), `from Dec 30, ${y - 1}, 9:20 PM`);
  for (const kept of ["10-V-2004@2026-11-30", "OKLOG-2025-12-24-01146#1", "at 2026-11-30T12:00:00+00:00", "/reports?day=2026-11-30"]) {
    assert.equal(say(kept), kept);
  }
  // tour I, H11: a model's day without its year ("0% since 12-02 07:30", "trips on 11-22 and 11-24")
  assert.equal(say("has read 0% since 12-02 07:30"), "has read 0% since Dec 2, 7:30 AM");
  assert.equal(say("trips on 11-22 and 11-24"), "trips on Nov 22 and Nov 24");
  for (const kept of ["pages 10-12", "20-K-2300A", "10-P-1001C", "OK-J12-09", "13-45 bar"]) assert.equal(say(kept), kept);
});

# Evals and quality

How the detectors, the ops loop and the assistant are scored.

## The loop, end to end

`fuzer eval --loop` (`src/fuzer/evals/loop.py`) drives every type of work in the routing table through the loop
with the same operations the API calls: it **arrives** about a tagged asset, is **matched** to it, **routed** where
the routing table says, seen on someone's My work or on All work (**triage**), **dispatched** to a field operator
with what to check, read on their job list with no raw ids and reported on site then done (**field**), every
remaining decision taken until the case and the work **close**, and closed with a time and outcome a measure can
**count**. A type the field never sees is worked at the desk instead. The report names the first step that failed
for each type and why, and the command exits 1 when any type fails. It writes cases, so run it on a scratch copy;
`tests/evals/test_loop.py`, `test_loop_kestrel.py` and `test_loop_harrier.py` run it on Ocant, Kestrel and Harrier.

Work **arrives** the way it does in production (P1.7c, Gate A). Each bundle's `evals/loop.yaml` names what brings each
type in and the window of the bundle's history where it does: a registered detector run as a schedule runs it
(`compressor_trips`, `machine_health`, `iow_breaches`, `records_gaps`), the window detectors through the SRE scan and
hand-off (upsets), a source's sync (SAP notifications), a scheduled data check (`sync: source_health`,
`sync: scorecard`), the next delivery in the bundle's history (`deliver: deliveries/<folder>`, loaded as a source's
load job takes it, with `rebuild: true` for the register build that follows: a delivery with duplicate keys, one whose
columns drifted, one whose fill dropped; `incremental: true` when the source sends only the rows that changed, like a
point descriptor edited in PI; a revision of a smart P&ID export), a new export the mapping suggester proposes a mapping for (`suggest:`), an operator's reading on a round
(`round: {point, value}`), a delivery followed by the detector that reads it (`deliver` with `detector`), Claude's
recorded readings of a datasheet or a scanned drawing loaded into the readers' cache as a reader run leaves them
(`readings: deliveries/<folder>`, one `<cache>.json` per reader, keyed to each record's current content, so nothing
calls a model; then the curve reader's review queue and, with `rebuild: true`, the build that lands the drawing), or
the register build's own questions (`build: true`: the stewards' questions, which run their
queue process once the processes load, as on the API's start). Work about a source rather than an asset (records that
match nothing, links that name nothing) says `about: source`, and its match step checks it names one of the project's
sources. Kestrel's windows are relative (`today-1d 03:10`) like its
process model. The arrive step takes the exception that came in, about an asset and with its own case; whatever else
the same run brought in is set aside, so it doesn't host the next type's work. A type the bundle names nothing for is
raised by the loop and listed as `synthetic`: on Ocant none; on Kestrel and Harrier only a curve to confirm, since none
of their datasheets has a pump or choke curve for the reader to read (#747). Arrivals that change the data (deliveries,
suggestions, rounds, readings) run after the other types, since the rebuild after a load runs the detectors too and a round finding would
host the next detector's work on the same machine.

**Gate C** (P8.4): Harrier, a crude oil pipeline and terminal with no wells, passes the loop on the standard operating
model (`fuzer operating-model adopt`, no deviations) from its seed bundle alone, with no change under `src/fuzer/`.
Its vapour recovery compressor trips and leaks a valve, its tank vapour header breaches its IOW while the oxidiser
takes the vapours, and its deliveries, drawings and register questions arrive as on the other two bundles.

**The onboarding journey** (P8.4) puts a new asset's road to that point on one page: Settings, Onboarding
(`GET /onboarding`, `fuzer onboarding`). Each step says whether it is ready, blocked or still to do, and each gap says
what it prevents and links to the page that fixes it: the bundle (pack, facility, timezone); sources (held or failing
loads block, datasets never loaded are listed); the source packs the bundle names; the operating model (applied, and any
difference nobody has named); the register's open questions in the data steward's queue; the roster's seats; and the
loop eval, run on a copy. The page reads only. `tests/evals/test_onboarding_harrier.py` walks Harrier from its bundle
to the standard model adopted.

**Write-back** (#751) is a step of the loop: the field's done on an SAP notification drafts its close-out, a named
planner (`loop-planner`) approves it, it goes in SAP's batch through the write-back queue's `sap_pm` adapter, and only
SAP's confirm releases the close-out's case. SAP is a stand-in for the run (`fuzer.evals.mock_sap`), holding the
project's notifications and answering over HTTP as SAP PM's notification service would; the step checks that SAP now
holds the notification completed. Work no system raised says "no source to write back to", and desk work about a
record says nothing goes back.

Each bundle's run keeps the job each field type handed the operator in `ui/tests/fixtures/`: Ocant's in
`loop-field-jobs.json`, Kestrel's and Harrier's in `loop-field-jobs-kestrel.json` and `loop-field-jobs-harrier.json`
(rewrite them with `FUZER_WRITE_FIXTURES=1`; the test fails when the API's job shape drifts from them), and the browser
tests render every one at 390 px: title, what the IOC asked and the asset visible, no raw ids, no sideways scroll,
and 44 px tap targets for On site and Done.

Decisions come from the eval's playbook, one entry per process step, and what each type's own source says when it
raises one from `ARRIVE`; a new process or work type adds its entries there. Agent steps get a scripted answer and
nothing calls a model. Work arrives through the front door every source uses; later epics make each type arrive from
its own source or detector.

## Measurement roles against the process model

Every historian point gets a role from the controlled list in `core/roles.py` with each rebuild (`graph/roles.py`,
the `measurement_role` table): what it means for the equipment or well it is on, proposed from its description, its
instrument letters, its units and that equipment's class. `fuzer eval --roles` (`src/fuzer/evals/roles.py`) scores
the proposals against the fake plant's `process_model.json`, which says which unit variable each point is; a unit
that holds one value names its role there (`"role": "differential_pressure"`). It fails under 90% right, or when a
wrong role was confident enough not to go to a steward. `tests/evals/test_measurement_roles.py` runs it on Ocant and Kestrel.

A proposal below the confidence threshold is steward work: it is a question on Master data › Questions › Measurement roles and a case in the data steward's queue,
with the point's evidence and the proposed role. Confirming it or choosing another role pins it in
`measurement_role_pin`, live at once and kept by every rebuild.

Compressor monitoring reads roles (P1.4c): a trip's cause family comes from the role of the point that moved first
and the ISO 14224 class of what it is on, the train's run signal is its driver's speed or power role, vibration zones
read the casing vibration role and the heat rate reads the ambient temperature role. `tests/analysis/test_trips.py`
blanks every point's description and renames the tags, and the trips, vibration and ambient come out the same.
Surge, heat rate, motor load and cooler fouling find their points by role and a compressor's driver by its class
in the train (P1.4d); `tests/analysis/test_rotating.py` blanks the descriptions and checks they come out the same. A
stage's scrubber, cooler and its counterparts on the other trains still come from its tag name: the register holds
no stage order or stage piping yet (P2.7).

## Replaying history to score the detectors

The SRE runs unattended, so nobody checks each thing it raises. Before trusting it, and after
every detector change, it is replayed over a fake plant's past, where the process model's events are
the ground truth (`replay.py`, `fuzer eval --ops`).

**Replay.** The period is walked in 6-hour windows, as the schedule runs. Each window's detector call
gets a time-series source that refuses values after the window's end (`Peek`), so a detector can't
use what happened later. Normal ranges are learned from the 90 days before the period and again every
30 days, then put back. A detection still open at a window's end and picked up in the next is one
detection, first seen at the end of the window that raised it.

**Ground truth.** Upsets (trips, shutdowns, shut-ins, bearing wear, fouling, high discharge
temperature, high level, a bad instrument, a gas lift valve failing open, hydrate restriction, pump
head loss, choke wear) are what a detector should find. Routine events (choke moves, pump changeovers,
planned downtime, curtailment, bypass opening) don't need finding but explain what they cause. A ramp
runs from where it leaves zero to where it returns.

**Matching.** An upset is found by a detection on its own unit (a train: any of its machines; a field
shutdown: anything) starting from an hour before it to 6 hours after it ends. A detection that finds
none is explained if it is on something an event affects at the time, downstream in the model: a trip
reaches the lift gas headers, their child headers, the wells and jackets on them, the export meters
and their pumps; a slow ramp only its own unit, else months of fouling would excuse every alarm. The
rest are false alarms.

**Scores.** Recall and median hours to detect per kind of upset (with the missed ones), precision,
false alarms per week, seconds per window. Each `fuzer eval --ops` run is kept in `ops_eval`; it exits
1 if overall or any kind's recall fell since the last run of the same detector and period.
`tests/evals/test_replay.py` is the CI check: it replays 3–13 November 2024 on Ocant, with a scripted
detector to test the scoring and the `limits` detector (the #101 excursions, standing in until #96).
`fuzer eval --ops --full` (`ops_eval.py`) scores everything that runs on a schedule:
- **SRE:** the replay of the period, with grouping.
- **Diagnosis:** the period's upsets handed off. The likeliest cause must name a unit of the matching
  injected event, and cite its records.
- **Daily reports:** each day closed. Every line cited, a trip day led by the trip, no operating
  instructions.
- **Opportunities:** gas lift gains against a calculation by hand.

It uses a scripted Claude by default (no network) and the real one with `--live`. Each run is kept, and
it fails when a score is under its floor (`GATES`, `CEILINGS`) or recall fell since the last run. The
GitHub workflow (`.github/workflows/ci.yml`) runs the tests and this eval on the fake Ocant plant for
4–10 November 2024.

## Sweeping the work detectors over history

The work detectors (well tests, gas lift, quality drift, flare, loops, trips, machine health, and the rest that raise
cases rather than SRE detections) are scored by a sweep (`sweep.py`, `fuzer eval --sweep`, P3.6a). Each bundle's
`evals/detections.yaml` says, per detector, the stretch of history to sweep and the events it should raise: a key
fragment and the window in which a run should raise it. A detector that can't arise on the bundle's asset type says
why (`not_here`). An entry may first land the next delivery in the bundle's history (`deliver`), for a detector that
reads what it brings (a bypass register, a changed alarm limit, a lab result), bring the plan in from its sources first
(`plan: true`, for the plan changes the late parts and lapsed permits swept before it put on planned work), and may score only some of the
detector's work types (`types`): Ocant's alarm floods each follow an injected upset, while a bad actor there is the rule
itself applied to the DCS's alarm data.

**Runs.** The detector runs as a schedule runs it, every `every_days` across the stretch (or on the dates listed
under `at`, for a slow one), and at each event's end so a short event is never stepped over. It gets the time
arguments its signature takes: the stretch since the previous run, or the run's own time.

**Matching.** A raise is a new exception of one of the detector's own work types. A key held open is not raised
again; one raised again after it cleared counts again. It is true when its key holds an event's key and the run
falls in the event's window, and a false alarm otherwise. An event can list several keys for one cause (a loop's
transmitter, and its controller's measurement and output): a raise on any of them is true.

**Scores.** Recall (events raised over events declared), precision (true raises over all), false alarms a week, and
which events were missed and which raises were false. `fuzer eval --sweep` keeps each detector's scores in
`ops_eval` as `sweep:<detector>`, which the Detection page reads, and exits 1 when one is under its floor
(`sweep.GATES`, or the detector's own `gates` in the file, set where a false alarm is kept as found rather than
hidden). `tests/evals/test_sweep.py` checks Ocant's cheap detectors on every change and its whole sweep (about 20 minutes)
in the e2e tier; `test_sweep_kestrel.py` and `test_sweep_harrier.py` sweep those bundles whole on every change.

**Every detector scored (P3.6c).** A window detector is scored by the replay its eval names; a work detector by the
sweep on at least one bundle that declares events for it, unless `sweep.SCORED_ELSEWHERE` says how it is scored
instead (the opportunity scan by the ops eval's hand calculation; the deviation review, a rule over an adopted
operating model, by its own test). `test_every_detector_has_a_score_and_a_floor` fails for a new detector until it is
one of these.

## Reading drawings

`fuzer pid-score` scores what Claude read off the fake plant's P&IDs and PFDs against their answer key
(`pid_truth.json`): precision and recall for tags, piping, off-page lines, loops, line numbers, alarm and
trip settings, design ratings, notes and PFD streams, overall and per degradation level. `--gate` fails a
run under an element's floor (`llm_pids.FLOORS`) or more than 0.05 below the last recorded run of the same
model; `--record` keeps the run in `evals/runs/`. Model calls are cached per image, so a prompt change
re-reads once and a pipeline change re-scores for free. `tests/sources/test_llm_pids.py` gates the
pipeline behind a scripted reader in CI.

## The assistant

Questions with answer keys, and the latest results: [assistant eval](assistant-eval.md).

# Time series

Process values from PI and ADX, operating limits and excursions.

## PI Web API and ADX connectors
On a `pi_web_api` connection in the source catalog, the `pi_points` and `pi_af` datasets load from
PI Web API instead of files (`pi_web_api.py`): the point list paged, point and
element attributes through `/batch`, yielding the same rows as the file exports,
so mappings don't change. On an `adx` connection, `adx_series` reads the series
catalog (`adx.py`) and the `adx_series.yaml` mapping merges cluster, database,
table and series id onto the PI point's timeseries entity. Live datasets have no
cheap change marker, so the file sensor skips them and the daily `refresh_all`
loads them; an unchanged server is still skipped by content hash. Setting `sources.pi.url` or `sources.adx.url`
(or the old `FUZER_PI_WEB_API_URL`, `FUZER_ADX_URL`) makes the connection on the next load and moves the datasets
onto it; `fuzer sources test <id>` checks it step by step. The time-series providers read values through the first
enabled connection of their type.

`uv run fakeplant historian` serves a fake PI Web API and ADX (a small KQL subset)
over a fake plant's points, with upsets taken from the plant's own downtime and
log records, for development and tests.

### Proven on responses Fuzer did not write (R.2)

The fake historian was written from the same reading of the vendor docs as the connectors, so a wrong
assumption would pass against it. `tests/sources/test_historian_recorded.py` runs the connectors against
responses under `tests/sources/fixtures/historian/`, each naming where it came from, when, and how much of it
is verbatim, with no network. What they found, each fixed in the connector and in the fake:

| System | What differed | Fixed |
|---|---|---|
| ADX | A v1 query answers with four tables (the result, `@ExtendedProperties`, `QueryStatus`, `TableOfContents`); the fake sent one. | The client finds the result through the table of contents; the fake sends all four. |
| ADX | A query can fail after the 200 status line, saying so only in `QueryStatus` (severity 2 or less). The client read the first table and would have shown a truncated trend. | The client raises `failed partway` with ADX's own message. |
| ADX | `ColumnType` for a real is `real` and for a long is `long`; the fake wrote `double` and `int64`. | The fake uses ADX's names. |
| ADX | The REST API requires `Accept: application/json`; without it an error body need not be JSON. | Every request sends it. |
| ADX | A 401 has no JSON body, and a 429 means throttled. Both read as a bare status code. | `fuzer sources test` says what failed and what to do, in plain words; Fuzer still never retries on its own. |
| ADX | Discovering tables sent `.show tables`, a management command, to the query endpoint, which refuses it. | Discovery lists the configured catalog table; the connector sends queries only. The connection test signs in with `print ok = 1`, so a refused token fails at authenticate, not at read. |
| ADX | A non-finite real comes back as the string `"NaN"`. | Values skip it like an empty bin. |
| PI Web API | AF writes a resolved PI Point reference as `\\server?id\tag?id;options`. The connector read `tag?id` as the point's name. | The IDs are dropped. |
| PI Web API | An attribute on a template usually names its point with substitution parameters (`\\%Server%\%Element%.%Attribute%`), which the connector read literally. | Those points are read through the attribute's `Links.Point`, one batch for the lot. |
| PI Web API | A batch with a failed sub-request answers 207 Multi-Status; the fake answered 200. A refused sub-request (403, no read access) leaves that point's attributes empty, and the point still loads. | The fake answers 207. |
| PI Web API | Lists carry pagination `Links` (First, Previous, Next, Last); the fake sent none. | The fake sends them. The connector still pages by `startIndex` and stops on a short page. |
| PI Web API | A 401 carries no JSON body, and a busy server or gateway answers 503 with an `Errors` list. Both read as a bare status. | `fuzer sources test` says what failed and what to do, with the server's `Errors`. |

The ADX responses come from Microsoft's REST reference, including an error recorded on its public help cluster. The
PI Web API ones follow the object model AVEVA published (the PI Developers Club client generated from the PI Web
API specification) with synthetic values, since no public PI Web API server can be read: they prove the shapes, not
a server's behaviour, and are re-recorded from the pilot's own server under PL.2.

Coupled synthetic values: a fake plant can ship a process model
(`process_model.json`). It lists its units (compressor trains, compressors,
coolers, vessels, lift gas headers, jackets, wells, pumps, meters, valves), which
PI point measures which variable, and its stories as timed events taken from the
same downtime and log records. `process_model.py` evaluates it with numpy on a
fixed 5-minute grid in absolute time: inputs are stateless, lags are truncated
convolutions with 12 h of warm-up, and values are interpolated to the requested
times. A timestamp therefore reads the same value from any window or step, and
the fake PI / ADX serve the same numbers. Relations: compressor discharge
pressure and temperature by stage, heat from a failing bearing after a lag, a
trip taking a train's capacity out of the lift gas header, header pressure
setting wells' injection rate and casing pressure, oil from lift gas by each
well's performance curve, wellhead pressure through an equal-percentage choke,
pump head and power from a quadratic curve, a hunting level transmitter, and
liquid carryover between vessels. On Ocant, 998 points are modelled; the rest,
and the Ocant asset, keep the per-point signals. A month of 12 points reads
in about 20 ms.

Instruments and the historian (#868): real readings also carry what the instruments and the historian did
to them, so a fake plant can list planted faults in `instrument_faults.json`, which is also their answer
key (`sources/instruments.py`). A reading can freeze at its last value, stick (following the process at
2% of its true change), turn noisy, pin at the top of its range, drift for days and be recalibrated, or
be stored as a digital state (Bad Input, Comm Fail) instead of a value. An interface outage stores
I/O Timeout on every point of one jacket's RTU for an hour or more. Faults apply in absolute time like
the model. The synthetic provider leaves bad values out, as the PI reader does, and the analyses line
values up by time, not by order. The fake PI serves the states as PI system digital states (`Good`
false), and `recorded` returns the archive after swinging-door compression (the point's `compdev`, else
0.2% of its level). Ocant plants about 25 faults and 3 outages from June 2024 to December 2025, away from
the quarter its normal ranges are learned on. They go on transmitters with no alarm or IOW that aren't a
run signal, so limits, excursions and operating modes are unchanged. Instrument health finds every
frozen, stuck, noisy and pinned fault. Drift needs a redundant twin to find, and a gap is only a gap.

Real well upsets (#904): `evals/3w/` keeps eight real instances from Petrobras's 3W Dataset (CC BY 4.0,
its licence and attribution beside it): two of normal operation, and an abrupt rise in water cut, two
spurious DHSV closures, a rapid productivity loss and two quick choke restrictions, each a few hours at
1 Hz with its onset labelled. `fuzer.evals.wells3w` replays one onto a fake Ocant well (`Overlay`, a source
over any other): tree pressure as WHP, tree temperature as WHT and annulus pressure as CASP, scaled to the
well's level, the last value held for three hours after the record ends. `score(src)` runs change
detection as the SRE's steps detector reads (10-minute steps, 180-minute windows) and instrument health
over each. Today it finds 5 of the 6 upsets (it misses the water cut, a slow fall over two hours), and dates
two of them too early at that coarse step, which count as false alarms. At 1-minute steps and 60-minute windows
it finds all 6, each within 45 minutes of its onset. Health finds all three stretches where a 3W reading is frozen in the source (one well's annulus pressure, for hours), and
raises one noisy reading as that pressure starts moving again.

A real rig's faults (#904): `evals/pronto/` keeps the three labelled days of the PRONTO benchmark from
Cranfield's three-phase flow facility (CC BY 4.0, its licence and attribution beside it): an air blockage,
three air leakages, two diverted flows and slugging, one row a second with the rig's alarms, 17 process
readings and a label. `fuzer.evals.pronto` runs change detection over every reading but the air and water
flow in, which the operators set by hand: a change in normal running within 15 minutes after they move
one is explained. The tests last minutes, so it reads 1-minute medians in 20-minute windows. Today it
finds 6 of the 8 fault onsets, a median 6 minutes in, with no unexplained change in 3.3 hours of normal
running. It misses the air blockage, which starts 6 minutes into its day, and the second bout of slugging.

## Trend templates (P5.12)

An entity's trend reads by its equipment class, not one chart per tag. `core/trend_templates.yaml` holds a template
per ISO 14224 class: groups of measurement roles (P1.4), each group a panel, in the order an engineer reads them, some
switched off at first. A trace is a role on the unit, or on a neighbour: its `driver`, what it has `driven`, what is
`upstream` or `downstream` of it. A compressor's suction pressure can come from its scrubber and its speed from its gas
turbine. `GET /entities/{id}/trend-view` (`analysis/trend_view.py`) returns the groups with each trace's values,
point, units and shared axis, the unit's other points (switched off), and the roles the template expects but the unit
has no point for. Templates ship for compressors, gas turbines, pumps, vessels, heat exchangers and wells. A bundle adds
or replaces one under `trend_templates: {classes: {CODE: ...}}` in its `pack.yaml`, in the same shape; the pack is
refused at init if a template names an unknown role or relation (`core/trends.py`). A class with no template is
grouped by what each point measures. Values come through
`values.around`, so the window, limits and provider match the rest of the entity page.

## One trend with event lanes (P5.13)

The entity page's Measurements tab draws the trend view as one chart (`ui/src/TrendView.tsx`, `trendFigure.ts`): each
template group is a panel on a shared time axis, and traces in a panel share an axis per unit. Beneath them are the
unit's event lanes from `GET /entities/{id}/timeline?start&end` (`ops/timeline.py`): alarms, operator log entries,
cases, notifications and work orders, and downtime and incidents. Each event names the record it came from, and
clicking a marker opens it. Chips switch each trace, group and lane on or off; a group the template switches off is
one chip until it is on. On a phone, groups switch as a whole and each panel carries one unit, so every line is read
against its own scale.

The window and what is switched on are kept in the page link (P5.13c): `show` and `hide` list the traces and lanes
switched on or off against the template's defaults, and `at` and `w` the centre and width when they differ from the
latest incident and 3 days, so a link sent to the field opens the same chart. A case page draws the same chart over
its event's window (`GET /work/items/{id}/around` now names the `units` its subjects are read on), above the alarms
and log entries around it; a case on several units offers a chip per unit.

The tab is the entity's one time series view (P5.13d). Readings landed from other sources (well tests, lab samples,
inspection readings, `graph.measurements`) are a "Tests and samples" group in the same chart: each is a stepped,
dotted series with a marker per reading and its method in the hover, carrying the reading before the window in and
the one after it out, so a monthly well test reads across a 3-day window. The group starts on when a reading falls in
the window. Their whole history stays below the chart, closed until asked for.

A control loop opens on its process value with its setpoint on the same axis, its controller output and its mode
each on their own axis.

The chart reads without the chips (P5.15a, b). Above each panel is its key: the panel's name, then each trace's name
in its colour with its last value, so a trace is matched by name rather than colour alone (on a phone the key is a list,
one trace a line, a long name cut and whole in the hover). A panel carries one unit, or a pair of series on two
scales (speed and power); any other unit starts a "continued" panel under it. The heading names the unit. Plotly's floating toolbar is gone: drag to zoom, and a
Reset zoom button shows once zoomed.

The lanes read too (P5.15c). Alarms get a row per point, the most urgent first: a point's priority where the record
gives one, else its limit (hihi and lolo before hi and lo). Past eight points the rest share a row that says how many.
Markers too close to tell apart at the chart's width are one, with the count on it. A click on a marker or a span
opens a card under the chart listing what it holds, each with a link to its record, and the page stays where it is.
A click anywhere else pins that time and lists every shown trace's value there; a second click pins a second time and
adds each value's change between them, both times drawn on the chart as A and B (P5.15d). Zooming in reads the values
again for the zoomed range, at the finest step that keeps it to a chart's worth (5 minutes for an hour), and the
heading says the step (P5.15e). On a phone the panels are shorter, the chips go under the chart so it starts in the
first screen, and a sideways swipe moves the window earlier or later (P5.15f).

## One spec for every chart over time

Every chart over time is drawn from one config, a trend spec, that the server builds and the browser only draws
(`analysis/trend_spec.py`, `GET /entities/{id}/trend-spec`). A spec has the time window, its panels (each listing
its series by key, with an axis mode), its series (each worded once: label, printed unit, tag, role, the neighbour it
is on, line or steps, values, limits), the series it opens on (`focus`, by key, point, tag or role), the marks drawn on
the chart itself (the 12 h leading into an incident, a case's window) and the event lanes under it. Because a panel
names series by key, a series keeps its identity and colour whatever else is switched on. It is built on the trend
view, so the template, window, centre, limits and provider are the trend view's own.

The chart itself is `ui/src/trends/TrendChart.tsx`, drawing the spec through `trends/figure.ts`, where its
readability rules live. A series' colour runs on across panels, so the first line of every panel is not the same
colour. A series' limits draw when it is the one the chart is about, alone in its panel, or on a scale of its own; a
limit near the line is a dashed line named at the right edge (HiHi and LoLo in the danger colour, learned ranges
dotted; limits that sit close are named together on one line, and one out of order says so, "Hi 137 (above HiHi)"),
and one far from it is named at the panel's edge with an arrow instead of stretching the scale. Only events in
the window are drawn; those before or after are counted on their lane's name ("Suction flow alarm · 2 earlier"). Hover,
pins and the event card read times as the rest of Fuzer does. On a phone the chart opens on its first three panels,
with the rest one tap away, and the controls are one row: the window, earlier and later.

A case's trend is about the case (`GET /entities/{id}/trend-spec?case=<id>`, `ops.around.trend`): it opens on the
points the case's findings were seen on (a reported tag's own points: a case about a thermocouple charts that
thermocouple, not a suction flow that alarmed in the same hours), or the points that alarmed in its window when the
findings name none, shades the event (to the window's
end when it is still going) and marks its start with what it was, read from the title ("Step change", "Low alarm").
Every other value is behind Show all.

## Operating limits, IOWs and excursions

An excursion needs a limit, and "high" depends on what the unit is doing. Limits are data, per PI
point, dated and with their source record, in `point_limit`:

- **Alarm limits** (HiHi / Hi / Lo / LoLo): PI AF limit traits on an attribute (`pi_af_element.yaml`,
  a `limits` block over each attribute) and DCS / SCADA alarm exports (`dcs_alarm.yaml`: one row per
  alarm, the DCS's names for the types mapped, enabled flag, priority, last change). When both give
  one, the first source in the pack's `limits.priority` counts (Ocant: the DCS, which actually alarms).
  Where the DCS also exports its alarm and event journal (`dcs_alarm_journal.yaml`, #859: ALARM, ACK, RTN,
  SHELVE, SUPPRESS and STATE events to the second), the alarm analyses count the alarms it logged over the
  windows it covers, matched to points through these limits, instead of deriving them from readings.
- **Integrity operating windows** (API RP 584, `iow_window.yaml`): class (critical / standard /
  informational), low and high limit, time allowed outside ("2 h", "24 hours"), damage mechanism and
  response, effective and superseded dates. A register written against an instrument tag counts for
  that tag's one point.
- **Learned normal ranges** (`point_normal`, `fuzer limits learn`): the 1st, 50th and 99th percentile
  of each point per operating mode of its unit over a window (default 90 days). A point with no
  source limits uses the running range, with a margin, labelled learned. Positions operators set
  (chokes, valves) are left out (`limits.not_learned`).

**Operating mode.** A point's unit is the equipment tag its instrument belongs to, or the well. A unit
runs when its run signal, the first of its points matching the pack's `limits.run_signals` (Ocant:
motor power, turbine speed, vibration, choke opening), is above a level; it is in `startup` for
`settle_minutes` after it starts. Units without a signal (scrubbers, coolers) follow the units in the
same area and train (the train `graph.structure` reads from piping and drives), else the area. Excursions count only while
running, so a stopped pump's low flow, or a standby pump, raises nothing.

**Checks** (`limits.issues`, `fuzer limits issues`, `/limits/issues`): sources disagreeing (AF not
updated after an MOC), out of order (Hi above HiHi), disabled, standing (inside the learned normal
range), implausible (many times the normal value: often psi typed against barg), and missing (no
alarm limits where most points measuring the same thing have some), and drawing: a P&ID's alarm and
trip table (landed as `design` limits, source `pid`, that never count themselves) differs from the alarm
that counts, or shows settings no source configures. Limits flagged standing,
implausible or out of order aren't used for excursions.

**Excursions** (`limits.scan`, `fuzer limits scan`, the `excursion` table): stretches outside a
limit while running, with start, end (open while still outside), peak and minutes outside. An
excursion ends only once the value is back inside by a 1% deadband, as an alarm's does, and back
outside within 30 minutes is the same one. A scan extends an excursion still open from the last one.
An IOW breach past its allowed time (critical or standard) starts an `iow_breach` work item (engineer
review, `requiresHuman`, then a notification if inspection or repair is needed), one per IOW while open;
later breaches go to it as evidence. The SRE will run the scan every 6 hours and group what it
finds.

Limits show on trends (dashed lines, IOWs solid, learned grey; off-scale ones named), on each series
from `/entities/{id}/values`, in the troubleshooting brief, and through the `limits(ref)` MCP tool.

Ocant's limits are set from its process model run without the stories (choke moves kept), so the
stories cross them: train A's fouled 3rd stage after-cooler breaches IOW-001 (critical, 144 degC, 2 h)
on hot afternoons in summer 2025 and IOW-004 (standard) for weeks; the inlet separator's high level in
November 2024. Planted faults (answer key `limits.json`): AF Hi typed in psi, DCS limits moved without
AF, alarms disabled, Hi above HiHi, a Lo inside the normal range, points with no limits, and an IOW on
a tag that doesn't exist. The P&IDs' alarm and trip tables show the limits as designed in 2019, so
every alarm moved since, or never configured, also disagrees with its drawing. The checks find all of
them and nothing else (learning on a quiet quarter).

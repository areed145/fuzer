"""The loop acceptance eval (P1.7): every type of work on a bundle, driven through the nine-step loop with the same
domain operations the API calls, and a report of the first step that failed for each type.

    arrive    the work comes in through the front door (`raise_exception`), about an asset in the register
    match     its reference resolves to that asset, nothing left unmatched
    route     it goes where the routing table says: its process, its role's queue, or the board to be dispatched
    triage    someone can see it: in a person's or a queue's Inbox, or on the board for the IOC
    dispatch  the IOC sends it to a field operator with what to check
    field     the field job reads as words (no raw ids) on the operator's list, and they report on site, then done
    close     every remaining decision is taken (the playbook below), and the case and the work close
    write_back  work from a system that takes write-back goes back to it: the field's close-out drafted, a named
              planner approves it, it goes in the system's batch, and only the system's confirm releases its case
    count     the closed work is on the record a measure reads: closed with a time and an outcome

A type the field never sees (`audience` without "field") skips dispatch and field: the person holding its queue
works it at the desk. Decisions come from `PLAYBOOK`, one entry per process step, so a new process or work type adds
its decisions here. Agent steps get a scripted answer; nothing calls a model.

The eval writes to the database it runs on (cases open and close), so run it on a copy: a test database or
`fuzer eval --loop` against a scratch project.

Work arrives the way it does in production (P1.7c, Gate A): each bundle's `evals/loop.yaml` says, per type, what
brings it in: a registered detector run as a schedule runs it (`detectors.run`) over the window the bundle names, the
window detectors through the SRE scan and hand-off, a source's sync, the register build's own questions, or a case
closed out contained with its follow-up sent to the operator queue (`closeout`, the follow-up's field job). The arrive
step runs that and takes the exception it raised. A type the bundle names no arrival for is raised by the loop itself
and reported `synthetic`, so the report shows what is not yet covered. Before the run, the processes load and the
cases opened before they did run them (`routing.adopt_open_cases`), as on the API's start. Work about a source rather
than an asset (`about: source`) matches one of the project's sources instead of an asset (#747). A type that cannot
arise on the bundle's asset type says why (`not_here: "a pipeline has no wells"`): it is reported under `not_here`,
not run and not raised synthetically. Work about planned work (a plan change, P5.21) brings the plan in from its
sources first (`plan: true`, run after every other type, since planned work holds back the trips and upsets on its
plant) and the type it is about through that type's own arrival (`after: permit_lapsed`).

Write-back runs against a stand-in for SAP PM (evals/mock_sap.py): for the run, the project's SAP system sends
through the queue's `sap_pm` adapter to it, and the step reads back what SAP holds (#751). A type whose work came from
no system that takes write-back says so at that step.
"""

import json
import re
from contextlib import contextmanager
from datetime import datetime, timedelta
from pathlib import Path

import yaml

from ..core import work
from ..core.exceptions import clear_exception, raise_exception
from ..core.findings import external
from ..core.jsonsafe import plain

STEPS = ("arrive", "match", "route", "triage", "dispatch", "field", "close", "write_back", "count")
IOC, FIELD, BY = "loop-ioc", "loop-field", "loop-eval"
PLANNER = "loop-planner"  # approves write-backs: a named person, never the system (P5.7)
FIELD_ROLE = "operator"
MAX_STEPS = 30  # decisions per case before the run gives up: a process that loops forever fails

# The human decisions (and scripted agent answers) per process step. A step not listed is completed with no data.
PLAYBOOK: dict[str, dict[str, dict]] = {
    "upset": {
        "triage": {"triage": "real", "triage_note": "Confirmed by the field check."},
        "diagnose": {"diagnosis": "Scripted diagnosis for the loop eval.", "proposed_action": "Inspect and repair."},
        "approve": {"approval": "approved"},
        "draft_notification": {"notification_text": "Inspect and repair (loop eval)."},
        "raise_notification": {"notification": "LOOP-1"},
        "confirm": {"outcome": "resolved"},
    },
    "iow_breach": {"review": {"iow_decision": "close", "note": "No damage expected (loop eval)."}},
}

# What a type's own source says when it raises one, where its process routes or correlates on it.
ARRIVE: dict[str, dict] = {
    "iow_breach": {"iow": "{key}", "level": "critical"},
    "upset": {"incident_id": "{key}", "ongoing": True},
}

# A source's sync that raises its own work, by the name a bundle's evals/loop.yaml uses.
SOURCES = {"sap_notifications": lambda conn: __import__("fuzer.ops.intake", fromlist=["intake"]).sync_notifications(
    conn, enabled=True), "routines": lambda conn: _routines(conn), "messages": lambda conn: _messages(conn)}


def _messages(conn) -> dict:
    """The loaded messages to the IOC read, as the register follow-up reads them (P2.8), then the stewards' queue
    synced: one read raises both types, and the questions still open come back after the other type's run set them
    aside."""
    from ..core.pack import resolve
    from ..graph import data_work
    from ..ops import messages

    out = messages.read_new(conn, resolve(conn))
    data_work.sync(conn)
    return out


def _routines(conn) -> dict:
    """SAP's maintenance plans as routines, and their next occurrences raised (as the register follow-up does), looking
    a year ahead: a bundle's next due dates can be further out than a routine's lead time."""
    from ..ops import plan, routines

    plan.sync_maintenance_plans(conn)  # SAP's next due tasks as bars first, as the register follow-up runs them
    routines.sync_sap(conn)
    return routines.raise_due(conn, horizon_days=366)

# A check production runs on a schedule or after each load that raises data work, by the name evals/loop.yaml uses.
SYNCS = {
    "source_health": lambda conn: __import__("fuzer.sources.alerts", fromlist=["alerts"]).check(conn, by="sources"),
    "scorecard": lambda conn: __import__("fuzer.sources.scorecard", fromlist=["scorecard"]).sync(conn),
}

_ID = re.compile(r"\bfz-[\w-]+")  # a Fuzer id; a person reads names, never these


class Step(Exception):
    """A loop step that did not complete, with what was wrong."""


def arrivals(conn) -> dict[str, dict]:
    """How each type arrives on this project's bundle: its evals/loop.yaml `arrive` map, or none."""
    from ..core import bundles
    from ..core.pack import resolve

    folder = bundles.find(resolve(conn).name)  # this database's own pack (not one cached for another database)
    path = Path(folder) / "evals" / "loop.yaml" if folder else None
    from ..sources.relative_dates import place

    if not (path and path.is_file()):
        return {}
    return place((yaml.safe_load(path.read_text()) or {}).get("arrive", {}))  # `today-1d 03:10` reads as a date


def _bundle(conn) -> Path:
    from ..core import bundles
    from ..core.pack import resolve

    folder = bundles.find(resolve(conn).name)
    if not folder:
        raise Step("this project has no bundle folder to deliver from")
    return Path(folder)


def _watch_live(conn, pack, since: str, until: str) -> str:
    """The watch switched to live mode over a window, with a stand-in model that proposes the first stretch or drift
    each area it reads shows it, as if its recorded runs had passed the bar. Live mode is switched back after."""
    from ..core import settings
    from ..ops import watch

    def stand_in(prompt: str) -> dict:
        ev = json.loads(prompt.split("Evidence:\n", 1)[1])
        seen = [{"subject": s["points"][0]["name"], "start": s["start"], "end": s["end"], "evidence": [s["points"][0]["id"]]}
                for s in ev.get("unexplained_stretches") or []][:1] or [
            {"subject": d["name"], "start": d.get("baseline_from"), "evidence": [d["id"]]} for d in ev.get("drifts") or []][:1] or [
            {"subject": x.get("name") or x.get("point") or x.get("text") or ev.get("area"), "start": x.get("start") or
             x.get("at") or ev["since"], "evidence": [x["id"]]}
            for k in ("alarms", "log", "notifications") for x in ev.get(k) or [] if isinstance(x, dict) and x.get("id")][:1]
        props = [{**p, "why": "it moves while its area holds", "ruled_out": "no planned change in the log"} for p in seen]
        return {"answer": "```json\n" + json.dumps({"proposals": props}) + "\n```", "usage": {"cost_usd": 0.0}}

    was = settings.get(conn, "watch.live")
    settings.set(conn, "watch.live", True, by=BY)
    try:
        out = watch.watch(conn, pack, since, until, ask=stand_in, budget=False,
                          recorded=[{"kind": "watch", "bundle": "loop", "passes": True, "windows": [{}]}])
    finally:
        settings.set(conn, "watch.live", was, by=BY)
        conn.commit()
    if out["status"] != "live" or not out["proposals"]:
        raise Step(f"the watch raised nothing: {out.get('note')}")
    return "the watch in live mode"


def _skill_falls_short(conn, skill: str) -> str:
    """Two decided cases whose brief from `skill` the person did not follow, then the specialist's draft (a stand-in
    for the model: the live playbook with one line added) as the agent worker writes it."""
    import json

    from psycopg.types.json import Jsonb

    from ..agents import skill_drafts, skill_versions

    for i in (1, 2):
        with conn.transaction():
            item = conn.execute("insert into work_item (type, title, subjects, state, created_by) values ('records_gap', "
                                "%s, '{}', 'done', %s) returning id", (f"Loop eval: a case {skill} briefed ({i})", BY)
                                ).fetchone()["id"]
            conn.execute("insert into work_event (item_id, kind, actor, data) values (%s, 'brief_verdict', %s, %s)",
                         (item, IOC, Jsonb({"pack": skill, "followed": "no", "note": "the brief missed the cause"})))
    playbook = skill_versions.live(conn, skill)["playbook"] + "\n\nCheck the cause the last two briefs missed.\n"
    said = json.dumps({"playbook": playbook, "questions": [{"question": "What did the briefs miss?",
                                                             "must_mention": ["cause"]}], "why": "Two briefs missed it."})
    out = skill_drafts.prepare(conn, skill, lambda q: {"answer": f"```json\n{said}\n```", "usage": {}})
    if "missing" in out:
        raise Step(f"no draft for {skill}: {out['missing']}")
    return f"two briefs from {skill} not followed, and its specialist's draft"


def _noisy(conn, pack, t: dict) -> str:
    """A window detector made noisy on this asset (P6.3): its quieter parameter set to `value`, each detection it then
    raises over [since, until] that it does not raise at its usual value a case the IOC closes as a false alarm, then
    the tuning job as its schedule runs it. The value is put back after, so the work that runs later sees the detector
    as it was."""
    from psycopg.types.json import Jsonb

    from ..core import detectors, settings
    from ..ops import disposition, routing, tuning
    from ..sources.relative_dates import place
    from ..sources.timeseries import provider

    t = place({"t": t})["t"]
    d = detectors.get(t["detector"])
    param, p = next(iter(d.quieter)), settings.project()
    since, until = (datetime.fromisoformat(str(t[k])) for k in ("since", "until"))
    src, windows = provider(), []
    while since < until:
        windows.append((since, min(since + timedelta(hours=6), until)))
        since += timedelta(hours=6)
    usual = {(f["point_id"], f["start"]) for a, b in windows for f in d.fn(conn, pack, a, b, src)}
    settings.set(conn, param, t["value"], by=BY, reason="loop eval: made noisy", project_name=p)
    try:
        found = [f for a, b in windows for f in d.fn(conn, pack, a, b, src)
                 if (f["point_id"], f["start"]) not in usual][: t.get("cases", 12)]
        for f in found:
            item = routing.open_task(conn, "upset", f"Loop eval: {d.name} on {f['point']}", BY,
                                     key=f"loop:noisy:{d.name}:{f['point_id']}:{f['start'].isoformat()}")["id"]
            conn.execute("insert into exception_record (type, key, title, source, state, subjects, evidence, "
                         "item_id) values ('upset', %s, %s, %s, 'closed', %s, %s, %s)",
                         (f"loop:noisy:{item}", f"Loop eval: {d.name} on {f['point']}", BY,
                          [x for x in (f.get("unit_id"), f.get("point_id")) if x],
                          Jsonb({"finding": {"detector": f"sre.{d.name}", "start": f["start"].isoformat()}}), item))
            disposition.record(conn, pack, item, IOC, "false_alarm", note="Nothing wrong on site (loop eval).")
        conn.commit()
        if "min_cases" in t:  # a bundle whose quiet history holds few such cases
            settings.set(conn, "tuning.min_cases", t["min_cases"], by=BY, reason="loop eval", project_name=p)
        made = tuning.propose(conn, pack)
    finally:
        settings.reset(conn, param, by=BY, reason="loop eval: put back", project_name=p)
        if "min_cases" in t:
            settings.reset(conn, "tuning.min_cases", by=BY, reason="loop eval: put back", project_name=p)
    return f"{len(found)} {d.name} cases closed as false alarms at {param} {t['value']}, then the tuning job " \
           f"({len(made)} proposal{'s' if len(made) != 1 else ''})"


def _bring(conn, how: dict) -> str:
    """Run what brings a type in, as production runs it. Returns what ran, in words."""
    from ..core import detectors
    from ..core.pack import resolve

    pack, how = resolve(conn), dict(how)
    landed = ""
    how.pop("about", None)
    if how.pop("plan", False):  # the integrated plan from its sources, as after every register build
        from ..ops import pipeline

        pipeline.sync_plan(conn)
        conn.commit()
        landed = "the plan from its sources, then "
    if "after" in how:  # what another type's arrival brings in first (the trip, part or permit a plan change is about)
        first = how.pop("after")
        landed += f"{_bring(conn, arrivals(conn)[first])} raising {first}, then "
        conn.commit()
    if "deviation" in how:  # a deviation someone named, with the review date they gave it, now past
        from ..workflow import operating_model as om

        d = how.pop("deviation")
        om.name(conn, d["part"], d["key"], d["reason"], d["owner"], d.get("by", IOC), str(d["review_by"])[:10])
        landed = f"the {d['part']} deviation {d['key']} named with its review date, then "
    if "deliver" in how and "detector" in how:  # the next delivery lands, then the detector that reads it runs
        from ..sources import ingest

        ingest.ingest(conn, _bundle(conn) / how.pop("deliver"), how.pop("datasets", None),
                      snapshot=not how.pop("incremental", False), trigger="sensor")
        conn.commit()
        landed = "a delivery, then "
        if how.pop("rebuild", False):  # the register build after the load makes its records entities
            from ..ops import pipeline

            pipeline.rebuild(conn, pack)
            conn.commit()
            landed = "a delivery and the rebuild after it, then "
    if "obligation" in how:  # an obligation coming due in a few days with no report started (P7.6c)
        from datetime import date

        from ..graph import operations
        from ..ops import reports

        o, today = how["obligation"], date.fromisoformat(operations.as_of(conn))
        period = reports.period_of(today.replace(day=1) - timedelta(days=1))
        if reports.latest(conn, o["template"], period):  # on the 1st, the month's report type already drafted it
            period = reports._shift(period, -1)
        due_days = (today + timedelta(days=5) - date.fromisoformat(f"{reports._shift(period, 1)}-01")).days + 1
        reports.set_obligation(conn, o["name"], o["template"], BY, regulator=o.get("regulator"), due_days=due_days,
                               lead_days=30, draft_ahead=False)
        reports.run_calendar(conn, pack, today)
        return f"the obligations calendar, {o['name']} due in 5 days with no report started"
    if "report" in how:  # the month's regulatory report drafted from its records, for its review (P7.6)
        from datetime import date

        from ..graph import operations
        from ..ops import reports

        period = reports.period_of(date.fromisoformat(operations.as_of(conn)) - timedelta(days=1))
        reports.assemble(conn, pack, how["report"], period, by="agent:reporter")
        return f"drafting the {reports.TEMPLATES[how['report']].title.lower()} for {period}"
    if "tuning" in how:  # a detector made noisy, its cases closed as false alarms, then the tuning job (P6.3)
        return _noisy(conn, pack, how["tuning"])
    if "watch" in how:  # the agentic watch in live mode (P3.11d) proposes what no rule raised, for triage
        return _watch_live(conn, pack, how["since"], how["until"])
    if "skill" in how:  # a skill falls short twice (briefs not followed), and its specialist drafts a change
        return _skill_falls_short(conn, how["skill"])
    if how.get("closeout"):  # a close-out that left work for the field: its follow-up goes out as a field job (P5.30b)
        from ..ops import disposition

        [ref] = _assets(conn, 1)
        subjects = [r["fuzer_id"] for r in conn.execute(
            "select fuzer_id from entity_key where kind || ':' || key = %s", (ref,))]
        from ..ops import routing

        case = routing.open_task(conn, "manual", f"Loop eval: weep on {ref.removeprefix('tag:')}, clamped", IOC,
                                 key=f"loop-closeout:{ref}", subjects=subjects)["id"]
        disposition.record(conn, pack, case, IOC, "real", failure_mode="OTH", cause="3", activity="6",
                           outcome="contained", note="Fit a new gasket at the next opportunity (loop eval).",
                           follow_up_to=f"role:{FIELD_ROLE}")
        return f"a close-out on {ref.removeprefix('tag:')}, contained, its follow-up sent to the operator queue"
    if "round" in how:  # an operator takes a reading on a round, on the phone
        from ..ops import rounds

        point = how["round"]["point"]
        rounds.open_shift(conn)
        conn.commit()
        run_ = next((r for r in rounds.runs(conn) if any(p["point_id"] == point for p in rounds.run(conn, r["id"])["points"])),
                    None)
        if run_ is None:
            raise Step(f"no open round has the point {point}")
        rounds.take(conn, run_["id"], point, FIELD, value=how["round"].get("value"), passed=how["round"].get("passed"),
                    note="Taken on the round (loop eval).")
        return f"an operator's reading on {point}"
    if "detector" in how:
        name = how.pop("detector")
        out = detectors.run(conn, pack, name, **how)
        if isinstance(out, dict) and out.get("status") in (detectors.OFF, detectors.NOT_APPLICABLE):
            raise Step(f"{name} did not run: {out['note']}")
        return landed + name
    if how.get("scan") == "sre":  # the window detectors raise upsets through the SRE scan and its hand-off
        from ..ops import sre, sre_handoff

        sre.scan(conn, pack, how["since"], how["until"])
        sre_handoff.handoff(conn, pack, max_diagnoses=0)
        return "the SRE scan's window detectors"
    if "source" in how:
        if how["source"] not in SOURCES:
            raise Step(f"no source sync called {how['source']}")
        SOURCES[how["source"]](conn)
        return f"the {how['source']} sync"
    if how.get("build"):
        return "the register build"
    if "deliver" in how:  # the next delivery in the bundle's history lands, as the source's load job takes it
        from ..ops import pipeline
        from ..sources import ingest

        names = list(how.get("datasets") or [])
        # `incremental`: the source sends only the rows that changed, so the rest of the dataset stays
        ingest.ingest(conn, _bundle(conn) / how["deliver"], names or None, snapshot=not how.get("incremental"),
                      trigger="sensor")
        conn.commit()
        if how.get("rebuild"):  # the register build that follows every load (the stewards' questions, the scorecard)
            pipeline.rebuild(conn, pack)
            conn.commit()
        return f"a delivery of {', '.join(names) or how['deliver']}" + (" and the rebuild after it" if how.get("rebuild") else "")
    if "readings" in how:  # Claude's readings of drawings or datasheets, as a reader run left them in its cache
        from ..graph import data_work
        from ..ops import pipeline
        from ..sources import llm_curves

        n = _recorded(conn, _bundle(conn) / how["readings"])
        llm_curves.queue_reviews(conn, pack)  # what the curve reader does once every datasheet has a current reading
        if how.get("rebuild"):  # the build after a reader run lands what the drawings show, and its questions
            pipeline.rebuild(conn, pack)
        data_work.sync(conn)
        conn.commit()
        return f"{n} cached reading{'s' if n != 1 else ''}, then the reader's review queue" + (
            " and the rebuild after it" if how.get("rebuild") else "")
    if "suggest" in how:  # a new export lands: the mapping suggester proposes one, the stewards' queue picks it up
        from ..graph import data_work
        from ..sources import suggest

        suggest.run(conn, pack, _bundle(conn) / how["suggest"])
        data_work.sync(conn)
        conn.commit()
        return "the mapping suggester on a new export"
    if "sync" in how:
        if how["sync"] not in SYNCS:
            raise Step(f"no sync called {how['sync']}")
        SYNCS[how["sync"]](conn)
        return f"the {how['sync']} check"
    raise Step(f"evals/loop.yaml says neither a detector, a scan, a source nor the build: {how}")


def _recorded(conn, folder: Path) -> int:
    """Load a bundle's recorded readings into the readers' cache, as a reader run stores them: `<cache>.json` holds
    {source_key: result} for one reader (`datasheet`, `pid`), keyed to the content the record has now, so the reader
    takes them as current and never calls a model. Returns how many were loaded."""
    import json

    from psycopg.types.json import Jsonb

    from ..sources import llm_curves, llm_pids

    readers = {  # cache -> (prompt version, the content fingerprint a current reading carries)
        llm_curves.CACHE: (llm_curves.PROMPT_VERSION, "select payload->>'file_sha256' as h from source_record "
                           "where source = 'edms' and record_type = 'document' and source_key = %s", 16),
        "pid": (llm_pids.PROMPT_VERSION, "select payload->>'image_sha256' as h from source_record "
                "where source = 'pid' and record_type = 'sheet' and source_key = %s", None),
    }
    n = 0
    for path in sorted(folder.glob("*.json")):
        if path.stem not in readers:
            raise Step(f"no reader caches readings as {path.stem}")
        version, query, cut = readers[path.stem]
        for key, result in json.loads(path.read_text()).items():
            row = conn.execute(query, (key,)).fetchone()
            if not (row and row["h"]):
                raise Step(f"{path.stem} reading of {key}: no such record with content to read")
            conn.execute(
                """
                insert into llm_extraction (source, source_key, text_hash, model, prompt_version, result)
                values (%s, %s, %s, 'recorded', %s, %s)
                on conflict (source, source_key) do update set text_hash = excluded.text_hash, model = excluded.model,
                    prompt_version = excluded.prompt_version, result = excluded.result, created_at = now()
                """, (path.stem, key, row["h"][:cut], version, Jsonb(result)))
            n += 1
    return n


def _arrived(conn, kind: str, since, build: bool, about: str = "asset") -> dict | None:
    """The exception that came in: open, about an asset (or, for work about a source or the operating model, about
    no asset), its own case (not joined to another), not the loop's."""
    return conn.execute(
        """
        select * from exception_record where type = %s and state = 'open' and joined_to is null
          and (cardinality(subjects) > 0) = %s and coalesce(source, '') <> %s and (%s or last_seen >= %s)
        order by last_seen desc, id desc limit 1
        """, (kind, about == "asset", BY, build, since)).fetchone()


def _source_of(conn, row: dict) -> str | None:
    """The project source or dataset a piece of work about a source names: in its finding, else its key."""
    from ..sources import catalog

    names = set(catalog.datasets(conn)) | {r["source"] for r in conn.execute("select distinct source from crosswalk")}
    names |= {r["name"] for r in conn.execute("select name from source_system")}
    said = [str((e.get("data") or {}).get(k) or "") for e in (row.get("evidence") or []) if isinstance(e, dict)
            for k in ("dataset", "source")]
    for name in [*said, *(row["key"] or "").replace(":", " ").split()]:
        if name in names or name.lower() in names:
            return name
        if name.partition("_")[0].lower() in names:  # a new export, named for the system it comes from
            return name
    return None


def _people(conn) -> None:
    from ..workflow import bpmn, engine

    engine.set_person(conn, IOC, sorted(bpmn.PERSON_ROLES - {FIELD_ROLE}), by=BY)
    engine.set_person(conn, FIELD, [FIELD_ROLE], by=BY)
    engine.set_person(conn, PLANNER, ["maintenance_planner"], by=BY)


def _assets(conn, n: int) -> list[str]:
    """`n` tagged assets no open work is about, none sharing what it stands for on the plant (`anchors`) with
    another or with open work, so each type's case is its own (none joins another's)."""
    from ..ops.exceptions import anchors

    if n <= 0:
        return []
    taken = anchors(conn, [s for r in conn.execute("select subjects from exception_record where state = 'open'")
                           for s in r["subjects"] or []])
    out = []
    for r in conn.execute("select k.key, k.fuzer_id from entity_key k join entity e on e.fuzer_id = k.fuzer_id "
                          "where k.kind = 'tag' order by k.key"):
        mine = anchors(conn, [r["fuzer_id"]])
        if mine & taken:
            continue
        out.append(f"tag:{r['key']}")
        taken |= mine
        if len(out) == n:
            break
    return out


def _waiting(conn, item_id: int) -> list[dict]:
    return conn.execute(
        """
        select t.id, t.kind, t.element, t.role, t.assignee, t.due_at, p.process_key
        from work_token t join work_process p on p.id = t.process_id
        where t.item_id = %s and t.state = 'waiting' order by t.id
        """, (item_id,)).fetchall()


def _work_through(conn, item_id: int) -> None:
    """Take every remaining decision on the case from the playbook until nothing waits."""
    from ..workflow import engine

    for _ in range(MAX_STEPS):
        open_steps = _waiting(conn, item_id)
        if not open_steps:
            return
        t = open_steps[0]
        data = PLAYBOOK.get(t["process_key"], {}).get(t["element"], {})
        if t["kind"] in ("user", "fix"):
            engine.complete(conn, t["id"], t["assignee"] or IOC, data)
        elif t["kind"] == "agent":
            engine.complete(conn, t["id"], f"agent:{t['role']}", data)
        elif t["kind"] == "timer":
            engine.tick(conn, now=t["due_at"] + timedelta(minutes=1))
        else:
            raise Step(f"waits on a {t['kind']} at '{t['element']}' that nothing in the loop sends")
    raise Step(f"still open after {MAX_STEPS} decisions: '{_waiting(conn, item_id)[0]['element']}' keeps coming back")


def _set_aside(conn, since, kept: int | None) -> int:
    """What an arrival brought in besides the exception the loop worked (the other breaches a scan found), cleared
    with its case, so it doesn't host the next type's work: in production a person works each, here none is ours."""
    rows = conn.execute("select id, type, key, item_id from exception_record where state = 'open' and first_seen >= %s "
                        "and id <> %s", (since, kept or 0)).fetchall()
    for r in rows:
        if r["item_id"] and conn.execute("select 1 from work_item where id = %s and closed_at is null",
                                         (r["item_id"],)).fetchone():
            work.close_case(conn, r["item_id"], "cancelled", BY, reason="Brought in with another (loop eval).")
        clear_exception(conn, r["type"], r["key"], BY, reason="Brought in with another (loop eval).")
    conn.commit()
    return len(rows)


def _names(conn, ids) -> list[str]:
    return [r["label"] for r in conn.execute("select label from entity_label where fuzer_id = any(%s) order by label",
                                             (list(ids),))] or list(ids)


def _row(conn, exception_id: int) -> dict:
    return conn.execute("select * from exception_record where id = %s", (exception_id,)).fetchone()


def _visible(conn, row: dict, route: dict, how: dict | None = None) -> str:
    """Where someone can see the work: a person's or queue's Inbox, or the board; work its close-out already sent to
    the operator queue, on the field's list to take."""
    from ..ops import exceptions, routing

    if route["starts"] == "dispatch" and (how or {}).get("closeout"):
        if not any(j["id"] == row["id"] for j in exceptions.field_jobs(conn, FIELD, brief=True)):
            raise Step("its close-out sent it to the operator queue, but it is not on the field's list")
        return "on the field's list, to take"
    if route["starts"] == "dispatch":
        if not routing.waiting_case(conn, row["item_id"]):
            raise Step("its route waits for the IOC, but no case waits at To dispatch")
        return "on the board, to dispatch"
    if not row["item_id"]:
        raise Step(f"no case opened, but its route {route['starts']}s")
    mine = work._engine().my_work(conn, IOC)
    ids = {w["item_id"] for w in mine.get("mine", []) + mine.get("queue", [])}
    if row["item_id"] in ids:
        return "in the IOC's Inbox"
    waiting = _waiting(conn, row["item_id"])
    if waiting and waiting[0]["kind"] == "agent":
        return f"with agent:{waiting[0]['role']}"
    raise Step("its case is in nobody's Inbox")


def _routed(conn, row: dict, route: dict, how: dict | None = None) -> str:
    from ..ops import routing

    if route["starts"] == "dispatch":  # its case opens when it arrives and waits for the IOC (step 4)
        if (how or {}).get("closeout"):  # the close-out that raised it is the IOC sending it: a Field check, at once
            if not any(t["element"] == "field_check" and t["role"] == FIELD_ROLE for t in _waiting(conn, row["item_id"])):
                raise Step("its close-out sent it to the operator queue, but its case has no Field check there")
            return "sent to the operator queue by its close-out, as a Field check"
        if not routing.waiting_case(conn, row["item_id"]):
            raise Step("its route waits for the IOC to dispatch, but its case isn't waiting at To dispatch")
        return "waits on the board"
    if not row["item_id"]:
        raise Step(f"no case, but its route {route['starts']}s")
    procs = [r["process_key"] for r in conn.execute("select process_key from work_process where item_id = %s",
                                                    (row["item_id"],))]
    if route["process"] and route["process"] not in procs:
        raise Step(f"its case runs {procs or 'no process'}, not {route['process']}")
    if route["starts"] == "queue":
        roles = {t["role"] for t in _waiting(conn, row["item_id"])}
        if route["role"] not in roles:
            raise Step(f"its case waits on {sorted(r for r in roles if r) or 'nobody'}, not the {route['role']} queue")
        return f"in the {route['role']} queue"
    return f"started {route['process']}"


def _readable(job: dict) -> None:
    """What the operator reads: a title, assets by name, the finding as labelled values, and no raw ids."""
    said = [job["title"], *(a.get("name") or a.get("label") or "" for a in job["assets"]),
            *(f"{i['label']} {i.get('text') if i.get('kind') == 'asset' else i.get('value')}"  # an asset reads by name
              for i in job["finding"]["items"])]
    if not job["assets"]:
        raise Step("the field job names no asset to go to")
    if bad := [s for s in said if _ID.search(str(s))]:
        raise Step(f"the field job shows raw ids: {bad[:3]}")


def _write_back(conn, exception_id: int, field: bool, sap) -> str:
    """The work goes back to the system it came from, through the write-back queue: the close-out the field's done
    drafted, approved by a named planner, sent in the system's batch, and its case released only by the confirm."""
    from ..ops import closeout, writeback

    r = _row(conn, exception_id)
    found = closeout.listing(conn, state=None, exception_id=exception_id)
    if not found:
        if closeout.mode(conn, r["source"])[0] == "none":
            return "no source to write back to"
        if not field:  # a close-out follows the field's report; desk work about a record changes nothing there
            return f"worked at the desk: nothing goes back to {r['source']}"
        raise Step(f"its work came from {r['source']}, which takes write-back, but the field's done drafted no "
                   f"close-out for it")
    c = found[0]
    wb = conn.execute("select * from writeback where source_ref = %s order by id desc limit 1",
                      (f"closeout:{c['id']}",)).fetchone()
    if wb is None or wb["state"] != "awaiting_approval":
        raise Step(f"the {r['source']} close-out isn't waiting for approval ({wb and wb['state']})")
    held = conn.execute("select state from work_item where id = %s", (c["item_id"],)).fetchone()
    if held is None or held["state"] in ("done", "cancelled"):
        raise Step("the close-out's case was released before the system confirmed it")
    closeout.approve(conn, c["id"], PLANNER)
    conn.commit()
    wb = writeback.get(conn, wb["id"])
    writeback.run(conn, now=wb["due_at"])  # the system's next batch
    wb = writeback.get(conn, wb["id"])
    if wb["state"] != "confirmed":
        raise Step(f"the {r['source']} write-back is {wb['state']}" + (f": {wb['error']}" if wb["error"] else ""))
    case = conn.execute("select state from work_item where id = %s", (c["item_id"],)).fetchone()
    if case["state"] != "done":
        raise Step(f"{r['source']} confirmed it, but its case is still {case['state']}")
    if sap is not None and r["source"] == "sap":
        held = sap.notifications.get(c["record"]) or {}
        want = c["draft"].get("status")
        if c["action"] == "complete" and held.get("status") != want:
            raise Step(f"SAP holds notification {c['record']} as {held.get('status')}, not {want}")
    adapter = writeback.policy(conn, r["source"])["adapter"]
    return (f"{c['action']} {r['source'].upper()} {c['record']}: approved by {PLANNER}, sent through {adapter}, "
            f"confirmed")


@contextmanager
def _sap_stand_in(conn):
    """For the run, the project's SAP system writes back to a stand-in for SAP PM holding its notifications."""
    from .mock_sap import MockSapPm

    have = conn.execute("select writeback from source_system where name = 'sap'").fetchone()
    if have is None:
        yield None
        return
    held = {r["source_key"]: (r["status"] or "OSNO") for r in conn.execute(
        "select source_key, payload->>'status' as status from source_record where source = 'sap'")}
    from psycopg.types.json import Jsonb

    with MockSapPm(held) as sap:
        conn.execute("update source_system set writeback = %s where name = 'sap'",
                     (Jsonb({**(have["writeback"] or {}), "adapter": "sap_pm", "url": sap.url}),))
        conn.commit()
        try:
            yield sap
        finally:
            conn.rollback()
            conn.execute("update source_system set writeback = %s where name = 'sap'",
                         (Jsonb(have["writeback"]) if have["writeback"] is not None else None,))
            conn.commit()


def run_type(conn, route: dict, ref: str | None, run_id: str = "", how: dict | None = None, sap=None) -> dict:
    """One type through the loop. Returns {type, starts, steps: {step: what happened}, failed: step or None,
    why: the failure}."""
    from ..ops import exceptions as ex

    t = ex.types(conn)[route["type"]]
    field = "field" in t.audience
    out = {"type": route["type"], "starts": route["starts"], "steps": {}, "failed": None, "why": None}
    row: dict = {}
    since = conn.execute("select now() as t").fetchone()["t"]

    def arrive():
        nonlocal row
        if how:
            what = _bring(conn, how)
            conn.commit()
            found = _arrived(conn, route["type"], since, bool(how.get("build")), how.get("about", "asset"))
            if not found:
                raise Step(f"{what} raised no {route['type']} of its own about {'a source' if how.get('about') == 'source' else 'an asset'}")
            if how.get("about") == "source":
                row = {**found, "raised": True, "about_source": _source_of(conn, found)}
                out["arrived"] = what
                return f"{what} raised it about the {row['about_source'] or found['key']} source"
            if how.get("about") == "skill":  # a drafted change to a skill (P6.4c): about a skill, not an asset
                row = {**found, "raised": True, "about_skill": found["key"]}
                out["arrived"] = what
                return f"{what} raised it about {found['key']}"
            if how.get("about") == "detector":  # a tuning proposal (P6.3): about a detector's parameter, not an asset
                row = {**found, "raised": True, "about_detector": found["key"]}
                out["arrived"] = what
                return f"{what} raised it about {found['key']}"
            if how.get("about") == "report":  # a regulatory report's review (P7.6): about a report, not an asset
                row = {**found, "raised": True, "about_report": found["key"]}
                out["arrived"] = what
                return f"{what} raised it about the {found['key']} report"
            if how.get("about") == "model":  # work about the project's operating model (P8.2): a deviation
                row = {**found, "raised": True, "about_model": found["key"]}
                out["arrived"] = what
                return f"{what} raised it about the {found['key']} deviation"
            row = {**found, "raised": True}
            out["arrived"] = what
            return f"{what} raised it about {', '.join(_names(conn, found['subjects']))}"
        out["arrived"] = "synthetic"
        key = f"loop:{route['type']}:{run_id}"
        said = {k: v.format(key=key) if isinstance(v, str) else v for k, v in ARRIVE.get(route["type"], {}).items()}
        row = raise_exception(conn, route["type"], key, f"Loop eval: {t.label}", BY, refs=[ref],
                              finding=external(BY, {"seen": "in the loop eval", **said}))
        conn.commit()
        if not row.get("raised"):
            raise Step("an open exception of this type and key was already there")
        return f"synthetic: raised by the loop about {ref}"

    def match():
        if "about_skill" in row:  # it names a skill's draft version, not an asset or a source
            return f"matched the skill draft {row['about_skill']}"
        if "about_detector" in row:  # it names a detector, a parameter and a class
            return f"matched the detector setting {row['about_detector']}"
        if "about_report" in row:  # it names a report template and period
            return f"matched the report {row['about_report']}"
        if "about_model" in row:  # it names a deviation from the operating model, not an asset or a source
            return f"matched the operating model's {row['about_model']}"
        if "about_source" in row:  # work about a source names one of the project's sources, not an asset
            if not row["about_source"]:
                raise Step(f"it names no source or dataset of this project ({row['key']})")
            return f"matched the {row['about_source']} source"
        if row["unmatched"] or not row["subjects"]:
            raise Step(f"{', '.join(row['unmatched']) or ref} matched no asset")
        return f"matched {len(row['subjects'])} asset"

    def triage():
        return _visible(conn, _row(conn, row["id"]), route, how)

    def dispatch():
        if not field:
            return "skipped: the field doesn't see this type"
        ex.dispatch(conn, row["id"], IOC, FIELD, reason="Loop eval: check it on site")
        conn.commit()
        if not [j for j in ex.field_jobs(conn, FIELD) if j["id"] == row["id"]]:
            raise Step("dispatched, but not on the operator's job list")
        return f"sent to {FIELD}"

    def field_leg():
        if not field:
            return "skipped: the field doesn't see this type"
        [job] = [j for j in ex.field_jobs(conn, FIELD) if j["id"] == row["id"]]
        out["job"] = plain(job)  # what the phone was given, for the 390 px check (ui/tests/fixtures)
        _readable(job)
        if job["sent"] is None or not (job["sent"].get("reason") or "").strip():
            raise Step("the field job doesn't say what the IOC asked")
        ex.report(conn, row["id"], FIELD, "on_site")
        ex.report(conn, row["id"], FIELD, "done", note="Checked on site (loop eval).")
        conn.commit()
        return "on site, then done"

    def close():
        r = _row(conn, row["id"])
        if not r["item_id"]:
            raise Step("nothing opened a case to close")
        _work_through(conn, r["item_id"])
        conn.commit()
        case = conn.execute("select state from work_item where id = %s", (r["item_id"],)).fetchone()
        if case["state"] not in ("done", "cancelled"):
            if not field:  # worked at the desk: the queue holder closes it
                work.close_case(conn, r["item_id"], "done", IOC, reason="Worked at the desk (loop eval).")
                conn.commit()
            else:
                raise Step(f"its case is still {case['state']} with nothing waiting")
        ex.reconcile(conn)
        conn.commit()
        if _row(conn, row["id"])["state"] == "open":
            raise Step("the case closed, but the exception is still open")
        return "case and exception closed"

    def count():
        r = _row(conn, row["id"])
        case = conn.execute("select closed_at, outcome, state from work_item where id = %s", (r["item_id"],)).fetchone()
        if not case["closed_at"]:
            raise Step("closed without a closing time, so no measure can count it")
        return f"closed {case['state']}" + (f" ({case['outcome']})" if case["outcome"] else "")

    for name, fn in (("arrive", arrive), ("match", match), ("route", lambda: _routed(conn, _row(conn, row["id"]), route, how)),
                     ("triage", triage), ("dispatch", dispatch), ("field", field_leg), ("close", close),
                     ("write_back", lambda: _write_back(conn, row["id"], field, sap)), ("count", count)):
        try:
            out["steps"][name] = fn()
        except Exception as e:  # a step that raised is the step that failed; the rest don't run
            conn.rollback()
            out["failed"], out["why"] = name, str(e) if isinstance(e, Step) else f"{type(e).__name__}: {e}"
            break
    if how and not out["failed"]:
        out["set_aside"] = _set_aside(conn, since, row.get("id"))
    return out


def run(conn, only: list[str] | None = None, arrive: dict | None = None) -> dict:
    """Every type in the routing table (or `only` these) through the loop on this database. `arrive` is how each type
    comes in (the bundle's evals/loop.yaml when not given; {} raises every type synthetically)."""
    from ..ops import routines, routing
    from ..workflow import engine

    routines._type()  # registered, as the API's start registers it
    engine.load_defaults(conn)
    routing.adopt_open_cases(conn, by=BY)  # as the API's start does: work raised before the processes loaded runs them
    _people(conn)
    conn.commit()
    routes = [r for r in routing.routes(conn) if only is None or r["type"] in only]
    arrive = arrivals(conn) if arrive is None else arrive
    not_here = {r["type"]: arrive[r["type"]]["not_here"] for r in routes if "not_here" in (arrive.get(r["type"]) or {})}
    routes = [r for r in routes if r["type"] not in not_here]
    bare = [r["type"] for r in routes if not arrive.get(r["type"])]  # raised by the loop: each needs an asset of its own
    free = _assets(conn, len(bare)) if bare else []
    if len(free) < len(bare):
        raise ValueError(f"the register has {len(free)} free tagged assets for {len(bare)} types the loop raises")
    refs = dict(zip(bare, free, strict=True))
    run_id = conn.execute("select to_char(now(), 'YYYYMMDDHH24MISSUS') as t").fetchone()["t"]  # one key per run
    # deliveries go last: the register build after a load runs the detectors too, and would bring in (and set aside)
    # the work another type's own detector is about to raise; after them the types that bring the plan in, whose
    # planned work would hold back the trips and upsets on its plant
    routes.sort(key=lambda r: (bool((arrive.get(r["type"]) or {}).get("plan")),
                               bool({"deliver", "suggest", "round", "readings"} & set(arrive.get(r["type"], {})))))
    with _sap_stand_in(conn) as sap:
        results = [run_type(conn, r, refs.get(r["type"]), run_id, arrive.get(r["type"]), sap) for r in routes]
    return {"types": results, "passed": sum(not r["failed"] for r in results), "not_here": not_here,
            "synthetic": [r["type"] for r in results if r.get("arrived") == "synthetic"], "failed": [
        f"{r['type']}: {r['failed']}: {r['why']}" for r in results if r["failed"]]}

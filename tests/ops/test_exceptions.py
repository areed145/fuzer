"""The exception contract (core/exceptions.py) and the event outbox (core/events.py) on an empty database."""

import os
import re
import tempfile

import pytest

from fuzer.core import db, events, work
from fuzer.core.exceptions import (
    TYPES,
    ExceptionError,
    ExceptionType,
    clear_exception,
    raise_exception,
)
from fuzer.core.findings import external, text
from fuzer.ops import board
from fuzer.ops import exceptions as impl
from fuzer.resources import PACKAGE


def waits(conn, row: dict) -> bool:
    """Its case opened when it arrived and waits at To dispatch, held by nobody (step 4 of docs/work-model.md)."""
    from fuzer.ops import routing

    case = conn.execute("select assignee, role, step from work_item where id = %s", (row["item_id"],)).fetchone()
    return routing.waiting_case(conn, row["item_id"]) and case == {"assignee": None, "role": None,
                                                                    "step": routing.TO_DISPATCH}


def pairs(row: dict) -> list[tuple[str, str]]:
    """A row's finding as a person reads it: each item's label and its value as text."""
    return [(i["label"], text(i)) for i in row["finding"]["items"]]


@pytest.fixture(scope="module")
def conn():
    os.environ.pop("FUZER_DATABASE_URL", None)
    os.environ.setdefault("FUZER_PGDATA", tempfile.mkdtemp(prefix="fzpg"))
    with db.connect() as c:
        db.reset(c)
        from fuzer.workflow import engine

        engine.load_defaults(c)  # the standard processes: queue cases run as queue_item (#509)
        c.execute("insert into entity (fuzer_id, kind) values ('fz-pump-1', 'equipment'), ('fz-well-a12', 'well')")
        c.execute("insert into entity_key (kind, key, fuzer_id) values ('tag', 'P-101', 'fz-pump-1')")
        c.execute("insert into crosswalk (source, record_type, source_key, fuzer_id, method, confidence) "
                  "values ('sap', 'equipment', '10004711', 'fz-pump-1', 'key', 1)")
        c.commit()
        yield c


@pytest.fixture
def types(monkeypatch):
    def declare(name, **kw):
        monkeypatch.setitem(TYPES, name, ExceptionType(name, name, **kw))

    return declare


def test_refs_match_entities_in_any_terms_and_unmatched_ones_stay(conn):
    ids, unmatched = impl.match(conn, ["tag:P-101", "sap/10004711", "fz-well-a12", "tag:NOPE", "tag:P-101"])
    assert ids == ["fz-pump-1", "fz-well-a12"] and unmatched == ["tag:NOPE"]


def test_one_open_exception_per_condition_routed_to_its_queue(conn, types):
    types("pump_vibration", role="role:reliability")
    first = raise_exception(conn, "pump_vibration", "P-101", "P-101 vibration high", "sre", refs=["tag:P-101"],
                            priority=0.7, finding=external("test", {"mm_s": 9.1}))
    again = raise_exception(conn, "pump_vibration", "P-101", "P-101 vibration still high", "sre",
                            refs=["tag:SPARE-9"], finding=external("test", {"mm_s": 9.8}))
    assert first["raised"] and not again["raised"] and again["id"] == first["id"]
    assert again["raised_count"] == 2 and again["evidence"]["mm_s"] == 9.8
    assert again["subjects"] == ["fz-pump-1"] and again["unmatched"] == ["tag:SPARE-9"]
    case = conn.execute("select * from work_item where id = %s", (first["item_id"],)).fetchone()
    assert case["title"] == "P-101 vibration still high"  # a reworded exception rewords the case that took its title
    assert case["role"] == "reliability" and case["subjects"] == ["fz-pump-1"]  # the engine's bare role: its queue
    assert case["payload"]["exception_id"] == first["id"] and case["payload"]["mm_s"] == 9.1
    raised = [e for e in events.pending(conn, "exception.raised") if e["ref"] == f"exception:{first['id']}"]
    assert len(raised) == 1 and raised[0]["payload"]["role"] == "reliability"

    cleared = clear_exception(conn, "pump_vibration", "P-101", "sre", reason="back to normal")
    assert cleared["state"] == "cleared"
    assert conn.execute("select state from work_item where id = %s", (first["item_id"],)).fetchone()["state"] == "done"
    assert clear_exception(conn, "pump_vibration", "P-101", "sre") is None
    conn.commit()


def test_a_case_closed_while_the_condition_holds_does_not_hide_it(conn, types):
    from fuzer.core import work

    types("late_material", role="role:planner")
    first = raise_exception(conn, "late_material", "PO-77", "PO 77 late", "sap")
    work.close_case(conn, first["item_id"], "done", "pam")
    second = raise_exception(conn, "late_material", "PO-77", "PO 77 still late", "sap")
    assert second["raised"] and second["id"] != first["id"] and second["item_id"] != first["item_id"]
    assert conn.execute("select state from exception_record where id = %s", (first["id"],)).fetchone()["state"] == "closed"
    conn.commit()


def test_a_condition_raised_again_still_says_when_it_was_first_found(conn, types):
    """#1384: a rule re-raising a standing condition each scan moved its finding's start to the last scan, so a case
    opened Nov 14 read "A rule found this on Nov 21" and its trend opened on Nov 21. Later evidence keeps the first
    start; an earlier one (a source correcting itself) still moves it back."""
    from fuzer.core.findings import Finding

    types("hot_bearing", role="role:engineer")
    raise_exception(conn, "hot_bearing", "B-1384", "Bearing hot", "rules",
                    finding=Finding("test", "deterministic", start="2026-11-14T14:07"))
    again = raise_exception(conn, "hot_bearing", "B-1384", "Bearing hot", "rules",
                            finding=Finding("test", "deterministic", start="2026-11-21T09:00", data={"peak": 193}))
    assert again["evidence"]["finding"]["start"] == "2026-11-14T14:07" and again["evidence"]["peak"] == 193
    earlier = raise_exception(conn, "hot_bearing", "B-1384", "Bearing hot", "rules",
                              finding=Finding("test", "deterministic", start="2026-11-13T22:00"))
    assert earlier["evidence"]["finding"]["start"] == "2026-11-13T22:00"
    clear_exception(conn, "hot_bearing", "B-1384", "rules")
    conn.commit()


def test_an_exception_nobody_is_routed_to_waits_on_the_board(conn, types):
    types("field_report", audience=("ioc", "field"))
    e = raise_exception(conn, "field_report", "walkdown-3", "Leak at well A-12 flowline", "olga",
                        refs=["fz-well-a12"], value_usd=1200)
    assert waits(conn, e) and e["need"] == "condition"  # its case is open from the start, at To dispatch
    assert next(r for r in impl.listing(conn) if r["id"] == e["id"])["stage"] == "dispatch"
    card = next(c for c in board._exception_cards(conn) if c["key"] == f"exception:{e['id']}")
    assert card["unit_id"] == "fz-well-a12" and card["value_usd"] == 1200
    assert any(r["id"] == e["id"] for r in impl.listing(conn, audience="field"))
    conn.commit()


def test_unknown_types_and_missing_keys_are_refused(conn, types):
    with pytest.raises(ExceptionError, match="no exception type"):
        raise_exception(conn, "nope", "k", "t", "me")
    types("keyed")
    with pytest.raises(ExceptionError, match="needs a key"):
        raise_exception(conn, "keyed", "", "t", "me")
    conn.rollback()


def test_the_outbox_delivers_and_retries_failed_handlers(conn, monkeypatch):
    seen = []
    # Load the real subscribers first: deliver() imports them, and a first import while HANDLERS is swapped out
    # would register them into the throwaway dict, leaving the real one without them for the rest of the run
    # (that is what made the close-out test flake: its event was delivered to nobody).
    events.load_subscribers()
    monkeypatch.setattr(events, "HANDLERS", {})
    events.subscriber("t.ok")(lambda c, e: seen.append(e["payload"]["n"]))
    events.subscriber("t.bad")(lambda c, e: 1 / 0)
    conn.execute("update event_outbox set delivered_at = now()")  # only this test's events
    events.publish(conn, "t.ok", None, {"n": 1})
    bad = events.publish(conn, "t.bad", None, {})
    events.publish(conn, "t.nobody", None, {})
    assert events.deliver(conn) == {"delivered": 2, "failed": 1} and seen == [1]
    row = conn.execute("select * from event_outbox where id = %s", (bad,)).fetchone()
    assert row["delivered_at"] is None and row["attempts"] == 1 and "ZeroDivisionError" not in row["last_error"]
    assert "division by zero" in row["last_error"]


def test_every_subscriber_module_is_loaded_by_deliver():
    declared = set()
    for f in PACKAGE.rglob("*.py"):
        if re.search(r"^@events\.subscriber\(", f.read_text(), re.MULTILINE):
            declared.add("fuzer." + ".".join(f.relative_to(PACKAGE).with_suffix("").parts))
    assert declared == set(events.SUBSCRIBERS)


def test_work_opened_before_the_contract_is_adopted(conn):
    from fuzer.core import work

    item = work.open_case(conn, "source_issue", "Source x is stale", "fuzer", role="role:data_steward",
                          payload={"dataset": "x", "problem": "stale"})
    iow = work.open_case(conn, "integrity", "IOW 9 breach", "agent:sre", payload={"start": {"iow": "IOW-9"}})
    conn.execute((PACKAGE / "ops" / "schema.sql").read_text())  # idempotent, as on every schema change
    row = conn.execute("select * from exception_record where item_id = %s", (item["id"],)).fetchone()
    assert row["type"] == "source_issue" and row["key"] == "x:stale" and row["state"] == "open"
    row = conn.execute("select * from exception_record where item_id = %s", (iow["id"],)).fetchone()
    assert row["type"] == "iow_breach" and row["key"] == "IOW-9"
    conn.rollback()


def _process(key: str) -> str:
    from fuzer.workflow import bpmn

    body = ('<bpmn:startEvent id="s"/><bpmn:userTask id="u" name="Look" fuzer:role="engineer" fuzer:sla="P1D"/>'
            '<bpmn:endEvent id="e"/><bpmn:sequenceFlow id="f1" sourceRef="s" targetRef="u"/>'
            '<bpmn:sequenceFlow id="f2" sourceRef="u" targetRef="e"/>')
    return (f'<bpmn:definitions xmlns:bpmn="{bpmn.BPMN}" xmlns:fuzer="{bpmn.FUZER}" id="d">'
            f'<bpmn:process id="{key}" name="{key}" isExecutable="true" fuzer:correlationKey="key">{body}'
            '</bpmn:process></bpmn:definitions>')


def test_a_process_type_starts_once_and_gets_repeats_as_evidence(conn, types):
    from fuzer.workflow import engine

    engine.set_person(conn, "olga", ["engineer", "workflow_admin"])
    engine.publish(conn, engine.import_bpmn(conn, _process("exc_proc"), "olga")[0]["id"], "olga")
    types("breach", process="exc_proc")
    first = raise_exception(conn, "breach", "IOW-7", "IOW 7 breached", "agent:sre", finding=external("test", {"hours": 3}))
    again = raise_exception(conn, "breach", "IOW-7", "IOW 7 breached again", "agent:sre", finding=external("test", {"hours": 5}))
    assert first["raised"] and not again["raised"] and again["item_id"] == first["item_id"]
    assert conn.execute("select count(*) as n from work_item where type = 'exc_proc'").fetchone()["n"] == 1
    messages = conn.execute("select count(*) as n from work_event where item_id = %s and kind = 'message'",
                            (first["item_id"],)).fetchone()["n"]
    assert messages == 1  # the repeat went to the open process as evidence
    conn.commit()


def test_finished_cases_close_their_exceptions(conn, types):
    from fuzer.core import work
    from fuzer.core.exceptions import reconcile

    types("overdue_pm", role="role:maintenance")
    e = raise_exception(conn, "overdue_pm", "PM-1", "PM 1 overdue", "sap")
    work.close_case(conn, e["item_id"], "done", "mia")
    assert reconcile(conn)["closed"] >= 1
    assert conn.execute("select state from exception_record where id = %s", (e["id"],)).fetchone()["state"] == "closed"
    assert any(x["ref"] == f"exception:{e['id']}" for x in events.pending(conn, "exception.closed"))
    conn.commit()


def test_the_board_asks_for_what_closed_since_a_moment(conn, types):
    from datetime import timedelta

    from fuzer.core import work
    from fuzer.core.exceptions import reconcile

    types("overdue_pm", role="role:maintenance")
    e = raise_exception(conn, "overdue_pm", "PM-2", "PM 2 overdue", "sap")
    work.close_case(conn, e["item_id"], "done", "mia")
    reconcile(conn)
    closed_at = conn.execute("select closed_at from exception_record where id = %s", (e["id"],)).fetchone()["closed_at"]
    ids = lambda since: [r["id"] for r in impl.listing(conn, state=None, closed_since=since, limit=1000)]
    assert e["id"] in ids(closed_at - timedelta(minutes=1))
    assert e["id"] not in ids(closed_at + timedelta(minutes=1))
    assert all(r["closed_at"] is not None for r in impl.listing(conn, state=None, closed_since=closed_at - timedelta(days=1)))
    conn.commit()


def test_the_ioc_dispatches_and_the_field_reports_back(conn, types):
    from fuzer.ops import exceptions as ex

    # nobody on the roster, whatever ran before in this module (another test adds erin and otto): ioc-ann and fred are
    # outside every lane, so the dispatch is a plain hand-off with its reason
    conn.execute("delete from work_person")
    conn.execute("insert into geo_index (fuzer_id, kind, geom_type, minx, miny, maxx, maxy, cx, cy, geometry) values "
                 "('fz-well-a12', 'well', 'Point', 4.1, 52.1, 4.1, 52.1, 4.1, 52.1, '{}') on conflict do nothing")
    conn.execute("insert into edge (src, dst, rel, sources, confidence) values ('fz-pump-1', 'fz-well-a12', 'part_of', '{test}', 1)")
    types("leak", audience=("ioc", "field"))
    e = raise_exception(conn, "leak", "walk-9", "Leak at P-101", "olga", refs=["tag:P-101"],
                        finding=external("test", {"seen_by": "walkdown", "drips_per_min": 12.0, "detail": {"x": 1}}))
    assert waits(conn, e)
    sent = ex.dispatch(conn, e["id"], "ioc-ann", "fred", reason="nearest operator")
    assert sent["item_id"] == e["item_id"] and conn.execute("select assignee from work_item where id = %s",
                                            (sent["item_id"],)).fetchone()["assignee"] == "fred"
    [job] = [j for j in ex.field_jobs(conn, "fred") if j["id"] == e["id"]]
    assert job["assets"][0]["fuzer_id"] == "fz-pump-1" and job["assets"][0]["lat"] == 52.1  # located via its well
    said = {i["label"]: i for i in job["finding"]["items"]}
    assert said["Drips per min"] == {"label": "Drips per min", "value": 12.0, "kind": "number"} and "Detail" not in said
    assert job["finding"]["origin"] == "external" and job["finding"]["subjects"] == ["fz-pump-1"]
    assert ("Drips per min", "12") in pairs(job)
    assert job["sent"]["by"] == "ioc-ann" and job["sent"]["reason"] == "nearest operator"  # what the IOC asked for
    ex.report(conn, e["id"], "fred", "on_site")
    with pytest.raises(ExceptionError, match="say why"):
        ex.report(conn, e["id"], "fred", "could_not_do")
    done = ex.report(conn, e["id"], "fred", "done", note="tightened the gland")
    assert [f["status"] for f in done["evidence"]["field"]] == ["on_site", "done"]
    # back in the IOC's queue to close out, saying what it was (#1115), not closed by the field's Done, and not with
    # the dispatcher in person, who may be off shift (#1364)
    case = conn.execute("select state, assignee, role from work_item where id = %s", (sent["item_id"],)).fetchone()
    assert done["state"] == "open" and case == {"state": "open", "assignee": None, "role": "ops_lead"}
    assert conn.execute("select data->>'reason' as r from work_event where item_id = %s and kind = 'handed_off' "
                        "order by id desc limit 1", (sent["item_id"],)).fetchone()["r"].startswith("Back from the field: done")
    assert not [j for j in ex.field_jobs(conn, "fred") if j["id"] == e["id"]]  # done: off their list
    work.close_case(conn, sent["item_id"], "done", "ioc-ann", reason="gland tightened, closed out")
    ex.reconcile(conn)
    assert {r["id"]: r for r in ex.listing(conn, state=None, type="leak", limit=100)}[e["id"]]["state"] == "closed"
    topics = {x["topic"] for x in events.pending(conn) if x["ref"] == f"exception:{e['id']}"}
    assert {"exception.raised", "exception.dispatched", "exception.reported"} <= topics
    conn.commit()


PIXEL = ("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQ"
         "AAAABJRU5ErkJggg==")


def test_a_report_carries_a_reading_and_a_photo_the_ioc_sees(conn, types):
    """P5.3b (#642): Done with a reading and a photo; the case's history says it in words and links the photo,
    which the API serves back as the image the phone sent."""
    from fuzer.api import ops as api
    from fuzer.ops import exceptions as ex

    types("leak", audience=("ioc", "field"))
    e = raise_exception(conn, "leak", "walk-photo", "Leak at P-102 (photo)", "olga", refs=["tag:P-102"])
    ex.dispatch(conn, e["id"], "ioc-ann", "fred", reason="look at the gland")
    conn.commit()
    with pytest.raises(ExceptionError, match="needs its unit"):
        ex.report(conn, e["id"], "fred", "note", "hot", reading={"value": 72})
    with pytest.raises(ExceptionError, match="JPEG, PNG or WebP"):
        ex.report(conn, e["id"], "fred", "note", "x", photos=["data:text/html;base64,PGI+"])
    conn.rollback()
    row = api.exception_report(e["id"], api.FieldReport(by="fred", status="done", note="gland repacked",
                                                        reading={"value": 72.5, "unit": "°C", "what": "Gland"},
                                                        photos=[PIXEL]), conn)
    [entry] = row["evidence"]["field"]
    assert entry["reading"] == {"value": 72.5, "unit": "°C", "what": "Gland"} and len(entry["photos"]) == 1
    said = conn.execute("select data from work_event where item_id = %s and kind = 'commented' order by id desc limit 1",
                        (row["item_id"],)).fetchone()["data"]
    assert said["text"] == "Field: Done: gland repacked (Gland 72.5 °C; 1 photo)"
    assert said["attachments"] == [{"kind": "photo", "exception_id": e["id"], "photo_id": entry["photos"][0]}]
    img = api.exception_photo(e["id"], entry["photos"][0], conn)
    assert img.media_type == "image/png" and img.body.startswith(b"\x89PNG")
    with pytest.raises(Exception, match="404"):
        api.exception_photo(e["id"] + 999, entry["photos"][0], conn)


def test_a_report_made_offline_arrives_once_with_its_time(conn, types):
    """P5.3c (#643): the phone sends a report it kept without signal, then again after losing the answer: it is
    applied once and keeps the time it was made, which the case history says."""
    from datetime import datetime, timedelta

    from fuzer.api import ops as api
    from fuzer.ops import exceptions as ex

    types("leak", audience=("ioc", "field"))
    e = raise_exception(conn, "leak", "walk-offline", "Leak at P-103 (offline)", "olga", refs=["tag:P-103"])
    ex.dispatch(conn, e["id"], "ioc-ann", "fred", reason="look at it")
    conn.commit()
    made = (datetime.now().astimezone() - timedelta(minutes=40)).replace(microsecond=0)
    sent = api.FieldReport(by="fred", status="note", note="drip rate 12/min", client_id="phone-1-abc", at=made.isoformat())
    api.exception_report(e["id"], sent, conn)
    again = api.exception_report(e["id"], sent, conn)
    entries = [f for f in again["evidence"]["field"] if f.get("client_id") == "phone-1-abc"]
    assert len(entries) == 1 and datetime.fromisoformat(entries[0]["at"]) == made and entries[0]["received_at"]
    said = conn.execute("select count(*) as n, max(data->>'text') as t from work_event where item_id = %s and "
                        "kind = 'commented'", (again["item_id"],)).fetchone()
    assert said["n"] == 1 and "sent when back in signal" in said["t"]
    future = ex.report(conn, e["id"], "fred", "note", "clock ahead", client_id="phone-1-def",
                       at=(datetime.now().astimezone() + timedelta(days=1)).isoformat())
    assert datetime.fromisoformat(future["evidence"]["field"][-1]["at"]) <= datetime.now().astimezone()
    conn.commit()


def test_the_field_reporting_back_returns_the_ioc_step_to_its_queue(conn, types):
    """Dispatching a process case hands its open person step (the IOC's decision) to the operator; when they say
    done, or that they couldn't, it goes back to whoever had it, so it reappears in the IOC's Inbox."""
    from fuzer.ops import exceptions as ex
    from fuzer.workflow import engine

    engine.set_person(conn, "olga", ["engineer", "workflow_admin"])
    engine.publish(conn, engine.import_bpmn(conn, _process("field_proc"), "olga")[0]["id"], "olga")
    types("pressure_low", process="field_proc", audience=("ioc", "field"))
    e = raise_exception(conn, "pressure_low", "WHP-3", "Low wellhead pressure", "agent:sre", refs=["fz-well-a12"],
                        finding=external("test", {"start": "2025-12-30T00:00", "ongoing": True, "upset_id": 3}))
    step = lambda: conn.execute("select assignee, role from work_token where item_id = %s and kind = 'user' "
                                "and state = 'waiting'", (e["item_id"],)).fetchone()
    assert step() == {"assignee": None, "role": "engineer"}
    ex.dispatch(conn, e["id"], "olga", "fred", reason="check the gauge at the wellhead")
    assert step()["assignee"] == "fred"
    [job] = [j for j in ex.field_jobs(conn, "fred") if j["id"] == e["id"]]
    assert job["sent"]["reason"] == "check the gauge at the wellhead" and job["task_name"] == "Look"
    assert ("Start", "2025-12-30 00:00") in pairs(job) and ("Ongoing", "yes") in pairs(job)
    assert {"label": "Start", "value": "2025-12-30T00:00", "kind": "time"} in job["finding"]["items"]
    assert not any(k == "Upset id" for k, _ in pairs(job))  # internal ids aren't something to look for on site
    ex.report(conn, e["id"], "fred", "on_site")
    assert step()["assignee"] == "fred"  # on site: still theirs
    ex.report(conn, e["id"], "fred", "done", note="gauge reads 13 barg; wing valve was part closed, reopened")
    assert step() == {"assignee": None, "role": "engineer"}  # back in the engineer queue
    assert not [j for j in ex.field_jobs(conn, "fred") if j["id"] == e["id"]]
    back = conn.execute("select data from work_event where item_id = %s and kind = 'handed_off' order by id desc "
                        "limit 1", (e["item_id"],)).fetchone()["data"]
    assert back["to"] == "role:engineer" and back["reason"].startswith("Back from the field: done")
    assert conn.execute("select 1 from work_event where item_id = %s and kind = 'commented' and data->>'text' like "
                        "'%%wing valve%%'", (e["item_id"],)).fetchone()  # what they found is on the case history
    conn.commit()


def test_could_not_do_releases_the_job_to_the_ioc_queue_and_its_stage_follows_the_next_dispatch(conn, types):
    """Could not do ends the field's part (#1364): the job leaves the operator, even one who also holds the ops lead
    role, for the IOC's queue, Back from the field. Sent out again, it is with the field, not still back."""
    from fuzer.core import work
    from fuzer.ops import exceptions as ex
    from fuzer.workflow import engine

    engine.set_person(conn, "fred", ["operator", "ops_lead"])  # like the demo account, both ends of the job
    types("walkdown", audience=("ioc", "field"))
    e = raise_exception(conn, "walkdown", "walk-12", "Smell of gas near P-101", "olga", refs=["tag:P-101"])
    sent = ex.dispatch(conn, e["id"], "ioc-ann", "fred", reason="walk the area")
    stage = lambda: next(r["stage"] for r in ex.listing(conn) if r["id"] == e["id"])
    assert stage() == "field"
    ex.report(conn, e["id"], "fred", "could_not_do", note="area barriered off for lifting")
    case = conn.execute("select state, assignee, role from work_item where id = %s", (sent["item_id"],)).fetchone()
    assert case["state"] == "open" and case["assignee"] is None and case["role"] == "ops_lead"
    assert not [j for j in ex.field_jobs(conn, "fred") if j["id"] == e["id"]]  # not theirs, nor a field job queued
    assert stage() == "back"
    ex.dispatch(conn, e["id"], "ioc-ann", "role:operator", reason="try again after the lift")
    assert stage() == "field"  # the latest dispatch decides, not the earlier visit's Could not do
    work.take(conn, sent["item_id"], "fred")
    assert stage() == "field"
    ex.report(conn, e["id"], "fred", "done", note="no gas, hatch reseated")
    assert stage() == "back"
    work.take(conn, sent["item_id"], "ioc-ann")  # the IOC taking it to close out: still back from the field
    assert stage() == "back"
    conn.commit()


def test_the_fields_jobs_are_listed_by_priority_then_due(conn, types):
    """A gas smell was seventh of eight behind older jobs (#1364): the most urgent job leads, then the soonest due."""
    from fuzer.ops import exceptions as ex

    types("look_round", audience=("ioc", "field"), joins=False)
    raised = [raise_exception(conn, "look_round", f"pri-{k}", f"Job {k}", "olga", refs=["tag:P-101"], priority=p)
              for k, p in (("old-low", 0.2), ("gas", 0.95), ("mid", 0.6), ("none", None))]
    for e in raised:
        ex.dispatch(conn, e["id"], "ioc-ann", "pria", reason="have a look")
    mine = [j["key"] for j in ex.field_jobs(conn, "pria") if j["id"] in {e["id"] for e in raised}]
    assert mine == ["pri-gas", "pri-mid", "pri-old-low", "pri-none"]
    conn.commit()


def test_a_job_routed_to_the_operators_queue_reaches_the_field(conn, types):
    """A type routed to role:operator waits in the operators' Inbox queue and on their My jobs until one takes it."""
    from fuzer.core import work
    from fuzer.ops import exceptions as ex
    from fuzer.workflow import engine

    engine.set_person(conn, "otto", ["operator"])
    types("scada_trip", role="role:operator", audience=("ioc", "field"))
    e = raise_exception(conn, "scada_trip", "PSHH-1", "Compressor tripped on high discharge pressure", "scada",
                        refs=["tag:P-101"])
    assert [q for q in work._engine().my_work(conn, "otto")["queue"] if q["item_id"] == e["item_id"]]
    [job] = [j for j in ex.field_jobs(conn, "otto") if j["id"] == e["id"]]
    assert job["queued"] is True
    ex.dispatch(conn, e["id"], "otto", "otto", reason="taking it")
    [job] = [j for j in ex.field_jobs(conn, "otto") if j["id"] == e["id"]]
    assert job["queued"] is False
    conn.commit()


def test_a_job_taken_from_the_queue_keeps_what_the_ioc_asked_and_goes_back_to_it(conn, types):
    """The IOC dispatches to the operators' queue with what to check; an operator takes it. Their job still says what
    was asked and by whom, and Could not do hands it to the IOC's queue, not to the queue it was taken from."""
    from fuzer.ops import exceptions as ex
    from fuzer.workflow import engine

    engine.set_person(conn, "ivy", ["ops_lead"])
    engine.set_person(conn, "olly", ["operator"])
    types("packing_leak", audience=("ioc", "field"))
    e = raise_exception(conn, "packing_leak", "P-101-PK", "Packing leak on P-101", "sap", refs=["tag:P-101"])
    ex.dispatch(conn, e["id"], "ivy", "role:operator", reason="Check the leak rate and tighten the gland if safe")
    ex.dispatch(conn, e["id"], "olly", "olly", reason="taken from the queue")
    [job] = [j for j in ex.field_jobs(conn, "olly") if j["id"] == e["id"]]
    assert job["sent"]["by"] == "ivy" and job["sent"]["reason"].startswith("Check the leak rate")
    ex.report(conn, e["id"], "olly", "could_not_do", "Gland at end of travel; needs repacking")
    item = conn.execute("select assignee, role from work_item where id = %s", (job["item_id"],)).fetchone()
    assert item == {"assignee": None, "role": "ops_lead"}
    conn.commit()


def test_a_job_taken_from_the_queue_with_take_it_goes_back_to_the_ioc_queue(conn, types):
    """Take it claims the queue's step rather than handing it to yourself; Could not do still goes to the IOC's queue,
    so the IOC decides, not the next operator taking it blind (#1115, #1364)."""
    from fuzer.core import work
    from fuzer.ops import exceptions as ex
    from fuzer.workflow import engine

    engine.set_person(conn, "ivy", ["ops_lead"])
    engine.set_person(conn, "olly", ["operator"])
    types("gland_leak", audience=("ioc", "field"))
    e = raise_exception(conn, "gland_leak", "P-102-PK", "Gland leak on P-102", "sap", refs=["tag:P-101"])
    item = ex.dispatch(conn, e["id"], "ivy", "role:operator", reason="Check the gland")["item_id"]
    work.take(conn, item, "olly")
    ex.report(conn, e["id"], "olly", "could_not_do", "Needs a scaffold")
    held = conn.execute("select assignee, role from work_token where item_id = %s and kind = 'user' and state in "
                        "('ready', 'waiting') union all select assignee, role from work_item where id = %s "
                        "and not exists (select 1 from work_process where item_id = %s)",
                        (item, item, item)).fetchall()
    assert [(h["assignee"], h["role"]) for h in held] == [(None, "ops_lead")]
    conn.commit()


def test_a_queue_case_goes_to_the_field_through_its_own_field_check_and_comes_back(conn, types):
    """Sending a queue case to the field is a step of queue_item (#1145): the IOC's Work the case completes into the
    operator's Field check; their report brings Work the case back to its own queue (#1364), and
    completing it then closes the case instead of sending it out again."""
    from fuzer.core import work as core_work
    from fuzer.ops import exceptions as ex
    from fuzer.workflow import engine

    engine.set_person(conn, "ivy", ["ops_lead"])
    engine.set_person(conn, "olly", ["operator"])
    types("seal_leak", role="role:ops_lead", audience=("ioc", "field"))
    e = raise_exception(conn, "seal_leak", "K-1-SEAL", "Seal vent leaking on K-1", "ldar", refs=["tag:P-101"])
    open_step = lambda: conn.execute("select id, element, assignee, role from work_token where item_id = %s and "
                                     "kind = 'user' and state = 'waiting'", (e["item_id"],)).fetchone()
    assert open_step()["element"] == "work"
    ex.dispatch(conn, e["id"], "ivy", "olly", reason="Sniff the seal vent and read the flow")
    s = open_step()
    assert (s["element"], s["assignee"], s["role"]) == ("field_check", "olly", "operator")
    [job] = [j for j in ex.field_jobs(conn, "olly") if j["id"] == e["id"]]
    assert job["sent"]["reason"].startswith("Sniff the seal vent")
    ex.report(conn, e["id"], "olly", "done", note="vent flow 4 l/min, logged")
    s = open_step()
    assert (s["element"], s["assignee"], s["role"]) == ("work", None, "ops_lead")
    core_work.take(conn, e["item_id"], "ivy")
    core_work.complete_step(conn, s["id"], "ivy", {})
    assert conn.execute("select state from work_item where id = %s", (e["item_id"],)).fetchone()["state"] == "done"
    conn.commit()


def test_handing_a_queue_case_to_another_desk_queue_does_not_send_it_to_the_field(conn, types):
    """Only the field is sent out on a step's field route (#1222). The sample crew's lead "left it in the ops lead
    queue to close out" by dispatching an engineer's case there, which completed Work the case into a Field check held
    by the ops lead queue: the IOC then saw a field check where a close was due. Handing it to another desk queue hands
    the step on, and the lead every queue escalates to may act on it whatever role it names."""
    from fuzer.api.security import _may_work
    from fuzer.ops import exceptions as ex
    from fuzer.workflow import engine

    engine.set_person(conn, "ivy", ["ops_lead"])
    engine.set_person(conn, "ezra", ["engineer"])
    types("lube_low", role="role:engineer", audience=("ioc", "field"))
    e = raise_exception(conn, "lube_low", "GT-1-LUBE", "Lube oil pressure low on GT-1", "rotating", refs=["tag:P-101"])
    ex.dispatch(conn, e["id"], "ezra", "role:ops_lead", reason="left in the ops lead queue to close out")
    steps = conn.execute("select element, role from work_token where item_id = %s and kind = 'user' and state = 'waiting'",
                         (e["item_id"],)).fetchall()
    assert [s["element"] for s in steps] == ["work"]  # handed on, not sent to the field
    assert _may_work(conn, "ivy", "engineer") and _may_work(conn, "ivy", "ops_lead")
    assert not _may_work(conn, "ezra", "data_steward")
    conn.commit()


def test_a_queue_case_started_before_the_field_check_moves_onto_it_when_sent_out(conn, types):
    """A case running the earlier queue_item (one step, no field check) moves to the published version that has one
    when the IOC sends it to the field, so it goes out through the workflow too (#1145)."""
    from pathlib import Path

    from fuzer.ops import exceptions as ex
    from fuzer.workflow import definitions, engine

    engine.set_person(conn, "ivy", ["ops_lead"])
    engine.set_person(conn, "olly", ["operator"])
    old = (Path(__file__).parent / "queue_item_before_field_check.bpmn").read_text()
    engine.publish(conn, engine.import_bpmn(conn, old, "system")[0]["id"], "system")
    types("vent_leak", role="role:ops_lead", audience=("ioc", "field"))
    e = raise_exception(conn, "vent_leak", "K-2-SEAL", "Seal vent leaking on K-2", "ldar", refs=["tag:P-101"])
    current = (definitions.DEFINITIONS_DIR / "queue_item.bpmn").read_text()
    engine.publish(conn, engine.import_bpmn(conn, current, "system")[0]["id"], "system")
    ex.dispatch(conn, e["id"], "ivy", "olly", reason="Read the vent flow")
    s = conn.execute("select element, assignee from work_token where item_id = %s and kind = 'user' and "
                     "state = 'waiting'", (e["item_id"],)).fetchone()
    assert s == {"element": "field_check", "assignee": "olly"}
    conn.commit()


@pytest.mark.parametrize("said", ["done", "could_not_do"])
def test_a_report_on_a_case_handed_to_the_queue_goes_back_to_the_ioc_not_out_again(conn, types, said):
    """A case the IOC handed straight to the operators' queue (no field check of its own, as cases did before #1145)
    and an operator took: their report hands the IOC's step to the IOC's queue (#1364), and is Back from the
    field. It must not move the case onto the field check and send that person out to the field."""
    from pathlib import Path

    from fuzer.ops import exceptions as ex
    from fuzer.workflow import assignment, definitions, engine

    engine.set_person(conn, "ivy", ["ops_lead"])
    engine.set_person(conn, "olly", ["operator"])
    old = (Path(__file__).parent / "queue_item_before_field_check.bpmn").read_text()
    engine.publish(conn, engine.import_bpmn(conn, old, "system")[0]["id"], "system")
    types(f"hiss_{said}", role="role:ops_lead", audience=("ioc", "field"))
    e = raise_exception(conn, f"hiss_{said}", f"V-{said}", f"Hissing at V-{said}", "crew", refs=["tag:P-101"])
    current = (definitions.DEFINITIONS_DIR / "queue_item.bpmn").read_text()
    engine.publish(conn, engine.import_bpmn(conn, current, "system")[0]["id"], "system")
    step = lambda: conn.execute("select id, element, assignee from work_token where item_id = %s and kind = 'user' "
                                "and state = 'waiting'", (e["item_id"],)).fetchall()
    [s] = step()
    assignment.hand_off(conn, s["id"], "ivy", "role:operator", "Go and have a look, report what you find")
    assignment.hand_off(conn, s["id"], "olly", "olly", "taken from the queue")
    ex.report(conn, e["id"], "olly", said, note="Valve is isolated; nothing to hear")
    assert [(r["element"], r["assignee"]) for r in step()] == [("work", None)]
    listed = [r for r in ex.listing(conn) if r["id"] == e["id"]]
    assert listed and listed[0]["back_from_field"] is True
    conn.commit()


def test_another_system_raises_and_clears_a_type_defined_as_data(conn, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from fuzer.api import ops as ops_api

    app = FastAPI()
    app.include_router(ops_api.router)
    app.dependency_overrides[ops_api.get_conn] = lambda: conn
    client = TestClient(app)

    assert client.put("/exceptions/types/upset", json={"by": "ann", "label": "x"}).status_code == 400  # code's
    r = client.put("/exceptions/types/scada_alarm", json={"by": "ann", "label": "SCADA alarm",
                                                          "role": "role:maintenance", "audience": ["ioc", "field"]})
    assert r.status_code == 400 and "no role queue 'maintenance'" in r.text  # a queue no Inbox would show
    r = client.put("/exceptions/types/scada_alarm", json={"by": "ann", "label": "SCADA alarm",
                                                          "role": "operator", "audience": ["ioc", "field"]})
    assert r.status_code == 200 and r.json()["role"] == "role:operator", r.text
    kinds = {k["name"]: k for k in client.get("/exceptions/types").json()}
    assert kinds["scada_alarm"]["defined_in"] == "data" and kinds["upset"]["defined_in"] == "code"

    body = {"by": "scada", "type": "scada_alarm", "key": "N-1001", "title": "P-101 seal leak alarm",
            "refs": ["sap/10004711"], "evidence": {"alarm_priority": "high"}, "source": "scada"}
    first = client.post("/exceptions", json=body).json()
    assert first["raised"] and first["subjects"] == ["fz-pump-1"] and first["item_id"]
    assert first["unmatched_note"] is None
    odd = client.post("/exceptions", json={**body, "key": "N-1002", "refs": ["tag:KRGP-B1-PT-2001"]}).json()
    assert odd["unmatched"] == ["tag:KRGP-B1-PT-2001"] and "matched nothing" in odd["unmatched_note"]
    assert "tag:P-101" in odd["unmatched_note"]  # the forms Fuzer does know, with an example from this register
    forms = {f["form"]: f for f in client.get("/exceptions/refs").json()}
    assert forms["tag:<key>"]["example"] == "tag:P-101" and forms["sap/<source key>"]["example"] == "sap/10004711"
    client.post("/exceptions/clear", json={"by": "scada", "type": "scada_alarm", "key": "N-1002"})
    assert client.post("/exceptions", json=body).json()["raised"] is False
    assert any(x["id"] == first["id"] for x in client.get("/exceptions", params={"audience": "field"}).json())
    assert client.delete("/exceptions/types/scada_alarm").status_code == 400  # one is open
    assert client.post("/exceptions", json={**body, "type": "nope"}).status_code == 400

    cleared = client.post("/exceptions/clear", json={"by": "scada", "type": "scada_alarm", "key": "N-1001",
                                                       "reason": "alarm returned to normal"}).json()
    assert cleared["state"] == "cleared"
    assert conn.execute("select state from work_item where id = %s", (first["item_id"],)).fetchone()["state"] == "done"
    assert client.delete("/exceptions/types/scada_alarm").json() == {"removed": "scada_alarm"}


def test_a_dispatch_is_posted_to_the_alert_webhook(conn, types, monkeypatch):
    from fuzer.ops import exceptions as ex
    from fuzer.sources import alerts

    posted = []
    monkeypatch.setattr(alerts, "post", lambda text: posted.append(text) or True)
    types("gas_smell", audience=("ioc", "field"))
    e = raise_exception(conn, "gas_smell", "pad-4", "Gas smell at pad 4", "olga")
    ex.dispatch(conn, e["id"], "ann", "fred", reason="closest")
    conn.commit()
    events.deliver(conn)
    assert "Dispatched to fred: Gas smell at pad 4 (closest)" in posted


def test_dispatching_an_upset_sends_it_through_its_own_field_check(conn, types):
    """The upset's Triage declares a way to the field: dispatching it to an operator completes Triage with
    `field_check` and hands the process's Field check step to them, so the engineer's decision never lands in the
    operator's list. Their report completes the Field check and Triage comes back to the engineer queue."""
    from fuzer.ops import exceptions as ex
    from fuzer.workflow import engine

    engine.load_defaults(conn)
    engine.set_person(conn, "erin", ["engineer"])
    engine.set_person(conn, "otto", ["operator"])
    types("upset_t", process="upset", audience=("ioc", "field"))
    e = raise_exception(conn, "upset_t", "UP-1", "Low wellhead pressure across 3 assets", "agent:sre",
                        refs=["fz-well-a12"], finding=external("test", {"incident_id": "UP-1", "start": "2025-12-30T00:00"}))
    steps = lambda: conn.execute("select element, assignee, role from work_token where item_id = %s and kind = 'user' "
                                 "and state = 'waiting' order by id", (e["item_id"],)).fetchall()
    assert [s["element"] for s in steps()] == ["triage"]
    ex.dispatch(conn, e["id"], "erin", "otto", reason="read the wellhead gauge")
    assert steps() == [{"element": "field_check", "assignee": "otto", "role": "operator"}]
    [job] = [j for j in ex.field_jobs(conn, "otto") if j["id"] == e["id"]]
    assert job["task_name"] == "Field check" and job["own_step"] is True
    assert job["sent"]["reason"] == "read the wellhead gauge" and job["sent"]["by"] == "erin"
    ex.report(conn, e["id"], "otto", "done", note="gauge reads 13 barg, wing valve part closed")
    assert steps() == [{"element": "triage", "assignee": None, "role": "engineer"}]  # back in its own queue (#1364)
    data = conn.execute("select data from work_process where item_id = %s", (e["item_id"],)).fetchone()["data"]
    assert data["field_result"] == "done" and "13 barg" in data["field_note"]
    [row] = [r for r in engine.my_work(conn, "erin")["queue"] if r["item_id"] == e["item_id"]]
    assert row["handed_reason"].startswith("Back from the field: done: gauge reads 13 barg")  # why it is back
    assert not [j for j in ex.field_jobs(conn, "otto") if j["id"] == e["id"]]
    [listed] = [r for r in ex.listing(conn) if r["id"] == e["id"]]
    assert listed["back_from_field"] is True  # All work's Back from the field list
    conn.commit()
    # the engine putting it back in its own queue is not a reason anyone gave: every row read "Back to its own queue:
    # overdue work stays with its team, marked escalated" (tour E10)
    conn.execute("insert into work_event (item_id, process_id, token_id, definition_id, kind, actor, element, data) "
                 "select t.item_id, t.process_id, t.id, p.definition_id, 'handed_off', 'system', t.element, "
                 "jsonb_build_object('from', 'role:ops_lead', 'to', 'role:engineer', 'reason', 'Back to its own queue') "
                 "from work_token t join work_process p on p.id = t.process_id where t.item_id = %s "
                 "and t.state = 'waiting' and t.kind = 'user'", (e["item_id"],))
    [row] = [r for r in engine.my_work(conn, "erin")["queue"] if r["item_id"] == e["item_id"]]
    assert row["handed_reason"].startswith("Back from the field: done")
    conn.rollback()


def test_a_case_back_from_the_field_with_the_person_who_went_is_still_back(conn, types):
    """Filming the demo, one account sent the upset to the field, took the field check itself and reported done: the
    case came back to that same person, and All work's Back from the field list missed it because it went by who holds
    the case. It goes by the hand-on that returned it, and drops out once the IOC sends it on again."""
    from fuzer.ops import exceptions as ex
    from fuzer.workflow import engine

    engine.load_defaults(conn)
    engine.set_person(conn, "demo", ["engineer", "operator"])
    engine.set_person(conn, "otto", ["operator"])
    types("upset_s", process="upset", audience=("ioc", "field"))
    e = raise_exception(conn, "upset_s", "UP-2", "Low lube oil pressure on train A", "agent:sre",
                        refs=["fz-well-a12"], finding=external("test", {"incident_id": "UP-2", "start": "2025-12-30T00:00"}))
    back = lambda: next(r for r in ex.listing(conn) if r["id"] == e["id"])["back_from_field"]
    ex.dispatch(conn, e["id"], "demo", "demo", reason="read the filter dP")
    assert back() is False  # in the field, not back
    ex.report(conn, e["id"], "demo", "done", note="filter dP 1.1 bar, in the red")
    assert back() is True
    ex.dispatch(conn, e["id"], "demo", "otto", reason="change over the filter")
    assert back() is False  # sent out again
    conn.commit()


def test_an_operator_handed_another_roles_step_is_not_offered_it(conn, types):
    """A step without a field route handed to an operator stays the IOC's decision: My jobs doesn't offer to open it."""
    from fuzer.ops import exceptions as ex
    from fuzer.workflow import engine

    engine.set_person(conn, "olga", ["engineer", "workflow_admin"])
    engine.set_person(conn, "otto", ["operator"])
    engine.publish(conn, engine.import_bpmn(conn, _process("own_proc"), "olga")[0]["id"], "olga")
    types("own_t", process="own_proc", audience=("ioc", "field"))
    e = raise_exception(conn, "own_t", "OWN-1", "Gauge reads odd", "agent:sre", refs=["fz-well-a12"])
    ex.dispatch(conn, e["id"], "olga", "otto", reason="look at it")
    [job] = [j for j in ex.field_jobs(conn, "otto") if j["id"] == e["id"]]
    assert job["task_id"] and job["own_step"] is False
    conn.commit()


def test_equipment_reads_as_the_tag_it_is_installed_at(conn, types):
    """An operator finds "20-K-2100B 1st stage compressor" on site, not "S/N 81710"."""
    from psycopg.types.json import Jsonb

    from fuzer.graph.queries.records import names
    from fuzer.ops import exceptions as ex

    conn.execute("insert into entity (fuzer_id, kind) values ('fz-equipment-81710', 'equipment'), ('fz-tag-k2100b', 'tag')")
    conn.execute("insert into entity_label (fuzer_id, label) values ('fz-equipment-81710', 'S/N 81710'), "
                 "('fz-tag-k2100b', '20-K-2100B')")
    conn.execute("insert into golden (fuzer_id, field, value, source, rule) values "
                 "('fz-equipment-81710', 'description', %s, 'sap', 't')", (Jsonb("1st stage compressor"),))
    conn.execute("insert into edge (src, dst, rel, sources, confidence) values "
                 "('fz-equipment-81710', 'fz-tag-k2100b', 'installed_at', '{sap}', 1)")
    types("vib", audience=("ioc", "field"))
    e = raise_exception(conn, "vib", "V-1", "High vibration", "scada", refs=["fz-equipment-81710"])
    ex.dispatch(conn, e["id"], "ioc-ann", "fred")
    [job] = [j for j in ex.field_jobs(conn, "fred") if j["id"] == e["id"]]
    assert job["assets"][0]["label"] == "20-K-2100B 1st stage compressor"
    assert names(conn, ["fz-equipment-81710"])["fz-equipment-81710"]["at"] == "20-K-2100B"
    conn.commit()


# ---- one event, one case (#464) -------------------------------------------------------------------------------------

@pytest.fixture
def compressor(conn):
    """A compressor tag with its equipment installed at it, a pressure transmitter part of it and that
    transmitter's historian point, as Kestrel's B1-K-2001 is: what SAP, the IOW check and the SRE each refer to."""
    conn.execute("insert into entity (fuzer_id, kind) values ('fz-k-2001', 'tag'), ('fz-pt-2001', 'tag'), "
                 "('fz-eq-82001', 'equipment'), ('fz-pv-2001', 'timeseries'), ('fz-area-b1', 'area'), "
                 "('fz-v-1001', 'tag') on conflict do nothing")
    conn.execute(
        """
        insert into edge (src, rel, dst, sources, confidence) values
          ('fz-eq-82001', 'installed_at', 'fz-k-2001', '{test}', 1), ('fz-pt-2001', 'part_of', 'fz-k-2001', '{test}', 1),
          ('fz-pt-2001', 'has_timeseries', 'fz-pv-2001', '{test}', 1), ('fz-k-2001', 'part_of', 'fz-area-b1', '{test}', 1),
          ('fz-v-1001', 'part_of', 'fz-area-b1', '{test}', 1)
        on conflict do nothing
        """)
    conn.commit()
    return {"tag": "fz-k-2001", "pt": "fz-pt-2001", "equipment": "fz-eq-82001", "point": "fz-pv-2001",
            "elsewhere": "fz-v-1001"}


@pytest.fixture
def three_sources(conn, types, compressor):
    types("sap_note", role="role:maintenance")
    types("iow_hi", role="role:engineer")
    types("upset_x", role="role:engineer")
    yield
    # each test's event is over, so the next test's trip is an event of its own
    conn.rollback()
    conn.execute("update work_item set state = 'done' where id in (select item_id from exception_record "
                 "where subjects && %s::text[] and state = 'open')", (list(compressor.values()),))
    conn.execute("update exception_record set state = 'closed' where subjects && %s::text[] and state = 'open'",
                 (list(compressor.values()),))
    conn.commit()


def _raise_trip(conn, c, n):
    sap = raise_exception(conn, "sap_note", f"N-{n}", "High vibration trip on sales gas compressor", "sap",
                          refs=[c["equipment"]], value_usd=5000, finding=external("test", {"notif_type": "M2"}))
    iow = raise_exception(conn, "iow_hi", f"IOW-{n}", "Inlet pressure IOW breach", "limits", refs=[c["point"]],
                          value_usd=20000, finding=external("test", {"minutes_outside": 95.0}))
    sre = raise_exception(conn, "upset_x", f"U-{n}", "Step change across six assets", "sre", refs=[c["pt"]],
                          finding=external("test", {"detections": 6}))
    return sap, iow, sre


def test_one_event_reported_by_three_systems_is_one_case(conn, compressor, three_sources):
    sap, iow, sre = _raise_trip(conn, compressor, 1)
    assert sap["item_id"] and not sap.get("joined")
    assert iow["joined"] == sre["joined"] == sap["id"] and iow["item_id"] == sre["item_id"] == sap["item_id"]
    assert conn.execute("select count(*) as n from work_item where id = any(%s)",
                        ([sap["item_id"], iow["item_id"], sre["item_id"]],)).fetchone()["n"] == 1
    [row] = [r for r in impl.listing(conn) if sap["id"] in [r["id"]] + [j["id"] for j in r["joined"]]]
    assert row["id"] == sap["id"] and [j["id"] for j in row["joined"]] == [iow["id"], sre["id"]]
    assert row["value_usd"] == 20000  # the event carries its largest value
    assert set(row["subjects"]) == {compressor["equipment"], compressor["point"], compressor["pt"]}
    notes = [r["data"]["text"] for r in conn.execute(
        "select data from work_event where item_id = %s and kind = 'commented' order by id", (sap["item_id"],))]
    assert notes == ["Also reported: iow_hi from limits: Inlet pressure IOW breach",
                     "Also reported: upset_x from sre: Step change across six assets"]
    sources = impl.on_case(conn, sap["item_id"])
    assert [s["id"] for s in sources] == [sap["id"], iow["id"], sre["id"]]
    assert ("Minutes outside", "95") in pairs(sources[1])
    assert sources[1]["finding"]["value_usd"] == 20000 and sources[0]["finding"]["detector"] == "test"
    again = raise_exception(conn, "iow_hi", "IOW-1", "Inlet pressure IOW breach", "limits", refs=[compressor["point"]])
    assert not again["raised"] and again["item_id"] == sap["item_id"]  # a repeat stays on the shared case
    [row] = [r for r in impl.listing(conn) if r["id"] == sap["id"]]
    assert row["reports"] == 4  # seen N× counts every source on the case and its repeats (#496)
    conn.commit()


def test_another_asset_or_a_type_that_does_not_join_gets_its_own_case(conn, compressor, three_sources, types):
    sap, _, _ = _raise_trip(conn, compressor, 2)
    other = raise_exception(conn, "iow_hi", "IOW-V", "Inlet separator level", "limits", refs=[compressor["elsewhere"]])
    assert not other.get("joined") and other["item_id"] != sap["item_id"]  # same area is not the same event
    types("data_gap", role="role:engineer", joins=False)
    gap = raise_exception(conn, "data_gap", "G-1", "Point stale", "sources", refs=[compressor["point"]])
    assert not gap.get("joined") and gap["item_id"] != sap["item_id"]
    conn.commit()


def test_a_case_shows_the_log_entries_about_its_event_around_its_window(conn, compressor, three_sources):
    """P3.5a: an entry mentioning the compressor's transmitter in the event's window is shown; one about another asset
    in the same area, or about the compressor a day later, is not."""
    from fuzer.core.findings import Finding
    from fuzer.ops import around

    entries = [("fz-log-a", "2026-11-11 03:12", "fz-pt-2001", "Tripped on high vibration"),
               ("fz-log-b", "2026-11-11 03:20", "fz-v-1001", "Separator level steady"),
               ("fz-log-c", "2026-11-12 09:00", "fz-k-2001", "Running steady")]
    for fid, at, about, words in entries:
        conn.execute("insert into entity (fuzer_id, kind) values (%s, 'log_entry') on conflict do nothing", (fid,))
        conn.execute("insert into golden (fuzer_id, field, value, source, rule) values (%s, 'timestamp', to_jsonb(%s::text), "
                     "'test', 'test'), (%s, 'text', to_jsonb(%s::text), 'test', 'test') on conflict do nothing",
                     (fid, at, fid, words))
        conn.execute("insert into edge (src, rel, dst, sources, confidence) values (%s, 'mentions', %s, '{test}', 1) "
                     "on conflict do nothing", (fid, about))
    trip = raise_exception(conn, "iow_hi", "IOW-AROUND", "Trip", "limits", refs=[compressor["equipment"]],
                           finding=Finding("test", "deterministic", start="2026-11-11T03:10"))
    ctx = around.context(conn, trip["item_id"])
    assert ctx["window"] == {"start": "2026-11-10T23:10", "end": "2026-11-11T09:10"}
    assert [x["id"] for x in ctx["log"]] == ["fz-log-a"]
    assert [u["id"] for u in ctx["units"]] == ["fz-k-2001"]  # the equipment is read on the tag it is installed at
    assert impl.anchor_map(conn, ["fz-pt-2001"])["fz-pt-2001"] == impl.anchors(conn, ["fz-pt-2001"])
    conn.commit()


def test_a_cases_trend_opens_on_the_point_its_event_was_seen_on_with_the_event_marked(conn, compressor, three_sources):
    """Trends step 3: the case's trend is about the case. It opens on the point the finding was seen on, shades the
    event and marks its start with what it was, read from the title; an event still going is shaded to the window's
    end and says so; a closed one never says it is still going (tour G, G19)."""
    from fuzer.core import clock
    from fuzer.core.findings import Finding
    from fuzer.ops import around

    step = raise_exception(conn, "upset_x", "UPSET-TREND", "Step change on 20-K-2001 from 2026-11-11 03:10", "sre",
                           refs=[compressor["equipment"], compressor["point"]],
                           finding=Finding("test", "deterministic", start="2026-11-11T03:10"))
    t = around.trend(conn, step["item_id"])
    assert t["focus"][0] == compressor["point"]
    assert t["marks"] == [
        {"kind": "window", "start": "2026-11-11T03:10", "end": "2026-11-11T09:10", "label": "Step change, still going",
         "tone": "accent"},
        {"kind": "time", "at": "2026-11-11T03:10", "label": "Step change", "tone": "danger"}]
    conn.execute("update exception_record set state = 'closed', closed_at = now() where id = %s", (step["id"],))
    closed = around.trend(conn, step["item_id"])["marks"][0]
    assert closed["label"] == "Step change" and closed["end"] <= clock.now().isoformat(timespec="minutes"), closed
    assert around._what("Low alarm on OK-J01-06 (peak 190.5 psig) from 2026-11-21 00:40") == "Low alarm"
    assert around.trend(conn, 999_999) is None
    conn.rollback()


def test_an_open_report_from_days_ago_opens_its_chart_on_now(conn, compressor, three_sources):
    """Tour G (G19): case 1266, a field note from Nov 26 dispatched on Dec 1, opened its chart on Nov 26. What a person
    reported and is still open is going on now: its window reaches now. A rule's event keeps its own window."""
    from datetime import timedelta

    from fuzer.core import clock
    from fuzer.core.findings import Finding
    from fuzer.ops import around

    seen = (clock.now() - timedelta(days=5)).isoformat(timespec="minutes")
    note = raise_exception(conn, "upset_x", "NOTE-OLD", "Gauge glass dirty on 20-K-2001", "messages",
                           refs=[compressor["equipment"]], finding=Finding("test", "external", start=seen))
    a, b, _ = around.window(conn, note["item_id"])
    assert a <= clock.wall(seen) and b >= clock.now() - timedelta(minutes=1), (a, b)
    conn.rollback()


def test_a_case_raised_this_hour_ends_its_window_at_now_on_the_plants_clock(conn, compressor, three_sources, monkeypatch):
    """#1350: an event seen ten minutes ago has no six hours after it yet. Its window, the trend's still-going shading
    and the "plant time" label end at now on the plant's clock, not six hours on, and not at UTC's now."""
    from datetime import UTC, datetime, timedelta

    from fuzer.core import clock
    from fuzer.core.findings import Finding
    from fuzer.ops import around

    monkeypatch.setattr(clock, "name", lambda: "America/Chicago")
    seen = datetime.now(UTC) - timedelta(minutes=10)
    trip = raise_exception(conn, "upset_x", "UPSET-NOW", "Step change on 20-K-2001", "sre",
                           refs=[compressor["equipment"]],
                           finding=Finding("test", "deterministic", start=seen.isoformat(timespec="seconds")))
    before = clock.now()
    a, b, _ = around.window(conn, trip["item_id"])
    assert before <= b <= clock.now()  # now on Chicago's wall clock, hours behind UTC's
    assert a == clock.wall(seen.isoformat(timespec="seconds")) - timedelta(hours=4)
    ctx = around.context(conn, trip["item_id"])
    assert ctx["window"]["end"] <= clock.now().isoformat(timespec="minutes")
    shade = next(m for m in around.trend(conn, trip["item_id"])["marks"] if m["kind"] == "window")
    assert shade["end"] <= clock.now().isoformat(timespec="minutes")
    conn.rollback()


def test_a_cases_window_reads_findings_written_with_and_without_a_zone(conn, compressor, three_sources, monkeypatch):
    """#1107: one source writes a finding's start with a zone ("...+00:00", "Z"), another without; the case's window
    reads both on the plant's wall clock instead of failing to compare them."""
    from fuzer.core import clock
    from fuzer.core.findings import Finding
    from fuzer.ops import around, suppression

    monkeypatch.setattr(clock, "name", lambda: "UTC")
    trip = raise_exception(conn, "iow_hi", "IOW-ZONES", "Trip", "limits", refs=[compressor["equipment"]],
                           finding=Finding("test", "deterministic", start="2026-11-11T03:10+00:00"))
    raise_exception(conn, "iow_hi", "IOW-ZONES-2", "Trip", "limits", refs=[compressor["equipment"]],
                    finding=Finding("test", "deterministic", start="2026-11-11T02:40:00", end="2026-11-11T04:05Z"))
    conn.execute("update exception_record set item_id = %s where key = 'IOW-ZONES-2'",
                 (trip["item_id"],))
    a, b, _ = around.window(conn, trip["item_id"])
    assert a.tzinfo is None and b.tzinfo is None
    assert suppression._at({"finding": {"start": "2026-11-11T03:10Z"}}).tzinfo is None
    conn.rollback()


def test_a_recorded_time_reads_on_the_plants_wall_clock(monkeypatch):
    """#1107: with or without a zone, at any precision, a recorded time comes back naive on the plant's clock."""
    from datetime import datetime

    from fuzer.core import clock

    monkeypatch.setattr(clock, "name", lambda: "America/Chicago")
    assert clock.wall("2026-11-11T09:10+00:00") == datetime(2026, 11, 11, 3, 10)
    assert clock.wall("2026-11-11T09:10:30.5Z") == datetime(2026, 11, 11, 3, 10, 30, 500000)
    assert clock.wall("2026-11-11T03:10") == datetime(2026, 11, 11, 3, 10)
    assert clock.wall("2026-11-11") == datetime(2026, 11, 11)
    assert clock.wall(None) is None and clock.wall("not a time") is None


def test_planned_work_and_a_shutdown_suppress_a_machines_detections_and_count_them(conn, compressor, types):
    """P3.5b: a trip on the compressor while a shutdown of it runs is counted under the shutdown, not opened; a
    safety type, a type that doesn't declare it, and another asset still open cases. A person's window ended early
    stops suppressing, and what it held back stays counted."""
    from fuzer.core import gates, plan
    from fuzer.core.findings import Finding
    from fuzer.ops import suppression

    types("trip_x", role="role:engineer", suppress=True)
    types("safety_x", role="role:engineer", suppress=True)
    gates.set_safety_case_types(conn, ["safety_x"], by="test")  # a safety case type: never suppressed
    types("report_x", role="role:engineer")
    shut = plan.propose(conn, "shutdown", "B1 shutdown", "test", "2026-11-10T00:00", "2026-11-12T00:00",
                        refs=[compressor["tag"]], status="scheduled")
    during = Finding("test", "deterministic", start="2026-11-11T03:10")
    a = raise_exception(conn, "trip_x", "T-1", "Train tripped", "trips", refs=[compressor["pt"]], finding=during)
    again = raise_exception(conn, "trip_x", "T-1", "Train tripped", "trips", refs=[compressor["pt"]], finding=during)
    assert a["state"] == again["state"] == "suppressed" and not a["item_id"]
    assert again["suppressed"]["kind"] == "shutdown" and again["suppressed"]["count"] == 2
    assert not conn.execute("select 1 from exception_record where type = 'trip_x'").fetchone()
    safety = raise_exception(conn, "safety_x", "I-1", "IOW", "limits", refs=[compressor["pt"]], finding=during)
    plain = raise_exception(conn, "report_x", "R-1", "Report", "sap", refs=[compressor["pt"]], finding=during)
    other = raise_exception(conn, "trip_x", "T-2", "Separator", "trips", refs=[compressor["elsewhere"]], finding=during)
    after = raise_exception(conn, "trip_x", "T-3", "Tripped again", "trips", refs=[compressor["pt"]],
                            finding=Finding("test", "deterministic", start="2026-11-12T08:00"))
    assert all(x["state"] == "open" for x in (safety, plain, other, after))
    found = suppression.found(conn)
    assert (found["findings"], found["raised"]) == (1, 2) and found["items"][0]["window_id"] == shut["id"]

    mine = suppression.add(conn, [compressor["tag"]], "2020-01-01T00:00", "2099-01-01T00:00", "Valve work", "ann")
    # at a time no other test's plan item covers: a live one on the compressor now ends first and would win
    late = Finding("test", "deterministic", start="2098-06-01T00:00")
    held = raise_exception(conn, "trip_x", "T-4", "Tripped", "trips", refs=[compressor["equipment"]], finding=late)
    assert held["suppressed"]["kind"] == "person"
    assert any(w["kind"] == "person" and w["findings"] == 1 for w in suppression.windows(conn))
    suppression.end(conn, mine["id"], "ann")
    opened = raise_exception(conn, "trip_x", "T-5", "Tripped", "trips", refs=[compressor["equipment"]], finding=late)
    assert opened["state"] == "open" and suppression.found(conn)["findings"] == 2
    conn.rollback()


def test_a_shelved_condition_leaves_the_list_and_returns_when_its_expiry_passes(conn, compressor, types):
    """P3.5c: shelved with a reason and an expiry, it leaves the open list and a repeat raise doesn't bring it back;
    once the expiry passes the work tick's reconcile returns it, and says so on its case. A safety type can't be
    shelved, nor can one be shelved without a reason, into the past or past the longest shelving."""
    from datetime import UTC, datetime, timedelta

    from fuzer.core import gates

    types("standing_x", role="role:engineer")
    types("safety_y", role="role:engineer")
    gates.set_safety_case_types(conn, ["safety_y"], by="test")
    x = raise_exception(conn, "standing_x", "S-1", "Seal weeping", "screen", refs=[compressor["tag"]])
    soon = datetime.now(UTC) + timedelta(days=2)
    with pytest.raises(ExceptionError, match="reason"):
        impl.shelve(conn, x["id"], "ann", " ", soon)
    with pytest.raises(ExceptionError, match="future"):
        impl.shelve(conn, x["id"], "ann", "known", datetime.now(UTC) - timedelta(hours=1))
    with pytest.raises(ExceptionError, match="at most"):
        impl.shelve(conn, x["id"], "ann", "known", datetime.now(UTC) + timedelta(days=400))
    impl.shelve(conn, x["id"], "ann", "Known weep, repair at the next outage", soon.isoformat())
    assert x["id"] not in [r["id"] for r in impl.listing(conn)]
    assert [r["id"] for r in impl.listing(conn, state="shelved")] == [x["id"]]
    again = raise_exception(conn, "standing_x", "S-1", "Seal weeping", "screen", refs=[compressor["tag"]])
    assert not again["raised"] and x["id"] not in [r["id"] for r in impl.listing(conn)]
    assert impl.reconcile(conn)["unshelved"] == 0

    conn.execute("update exception_record set shelved_until = now() - interval '1 minute' where id = %s", (x["id"],))
    assert impl.reconcile(conn)["unshelved"] == 1
    assert x["id"] in [r["id"] for r in impl.listing(conn)]
    notes = [r["data"]["text"] for r in conn.execute(
        "select data from work_event where item_id = %s and kind = 'commented' order by id", (x["item_id"],))]
    assert notes[0].startswith("Shelved until") and notes[-1].startswith("Back on the list: its shelving expired")

    y = raise_exception(conn, "safety_y", "Y-1", "IOW", "limits", refs=[compressor["elsewhere"]])
    with pytest.raises(ExceptionError, match="safety"):
        impl.shelve(conn, y["id"], "ann", "known", soon)
    conn.rollback()


def test_joining_can_be_turned_off(conn, compressor, three_sources):
    from fuzer.core import settings

    settings.set(conn, "exceptions.join_hours", 0, by="test")
    try:
        sap, iow, _ = _raise_trip(conn, compressor, 3)
        assert not iow.get("joined") and iow["item_id"] != sap["item_id"]
    finally:
        settings.set(conn, "exceptions.join_hours", 48, by="test")
    conn.commit()


def test_the_event_is_dispatched_reported_and_closed_once(conn, compressor, three_sources):
    from fuzer.core import work
    from fuzer.core.exceptions import reconcile

    sap, iow, sre = _raise_trip(conn, compressor, 4)
    sent = impl.dispatch(conn, iow["id"], "ioc-ann", "fred", reason="check the compressor")  # from any source's row
    assert sent["id"] == sap["id"]
    assert [j["id"] for j in impl.field_jobs(conn, "fred") if j["item_id"] == sap["item_id"]] == [sap["id"]]
    [job] = [j for j in impl.field_jobs(conn, "fred") if j["item_id"] == sap["item_id"]]
    assert len(job["sources"]) == 3 and {a["fuzer_id"] for a in job["assets"]} >= {compressor["point"]}
    said = impl.report(conn, sre["id"], "fred", "note", note="bearing hot to touch")
    assert said["id"] == sap["id"] and said["evidence"]["field"][-1]["note"] == "bearing hot to touch"
    work.close_case(conn, sap["item_id"], "done", "ann")
    reconcile(conn)
    states = {r["id"]: r["state"] for r in conn.execute(
        "select id, state from exception_record where id = any(%s)", ([sap["id"], iow["id"], sre["id"]],))}
    assert set(states.values()) == {"closed"}
    conn.commit()


def test_a_source_that_clears_leaves_the_case_with_the_others(conn, compressor, three_sources):
    sap, iow, sre = _raise_trip(conn, compressor, 5)
    clear_exception(conn, "iow_hi", "IOW-5", "limits")  # a joined source clears: nothing else changes
    assert conn.execute("select state from work_item where id = %s", (sap["item_id"],)).fetchone()["state"] != "done"
    clear_exception(conn, "sap_note", "N-5", "sap", reason="notification closed")  # the host clears
    assert conn.execute("select state from work_item where id = %s", (sap["item_id"],)).fetchone()["state"] != "done"
    [row] = [r for r in impl.listing(conn) if r["item_id"] == sap["item_id"]]
    assert row["id"] == sre["id"]  # still holding: it carries the case now, the cleared ones under it
    assert sorted((j["id"], j["state"]) for j in row["joined"]) == [(sap["id"], "cleared"), (iow["id"], "cleared")]
    clear_exception(conn, "upset_x", "U-5", "sre")
    assert conn.execute("select state from work_item where id = %s", (sap["item_id"],)).fetchone()["state"] == "done"
    conn.commit()


def test_the_ioc_splits_a_source_that_was_a_different_event(conn, compressor, three_sources):
    sap, iow, _ = _raise_trip(conn, compressor, 6)
    with pytest.raises(ExceptionError, match="isn't part of another's case"):
        impl.split(conn, sap["id"], "ann")
    out = impl.split(conn, iow["id"], "ann", reason="instrument drift, not the trip")
    assert out["joined_to"] is None and out["item_id"] and out["item_id"] != sap["item_id"]
    assert conn.execute("select role from work_item where id = %s", (out["item_id"],)).fetchone()["role"] == "engineer"
    note = conn.execute("select data->>'text' as t from work_event where item_id = %s and kind = 'commented' "
                        "order by id desc limit 1", (sap["item_id"],)).fetchone()["t"]
    assert note.startswith("Split out: iow_hi: Inlet pressure IOW breach (instrument drift, not the trip)")
    conn.commit()


def test_a_waiting_exception_joins_the_case_another_source_opens(conn, compressor, three_sources, types):
    """An SAP notification waits at To dispatch in a case of its own. When the IOW check opens a case on the same
    compressor, the notification joins it and the case it waited in is cancelled; two notifications both waiting join
    when the IOC dispatches one."""
    types("note_waiting")  # no queue: waits to be dispatched
    waiting = raise_exception(conn, "note_waiting", "W-1", "Vibration trip", "sap", refs=[compressor["equipment"]])
    assert waits(conn, waiting)
    iow = raise_exception(conn, "iow_hi", "IOW-7", "Inlet pressure IOW breach", "limits", refs=[compressor["point"]])
    row = conn.execute("select joined_to, item_id from exception_record where id = %s", (waiting["id"],)).fetchone()
    assert row["joined_to"] == iow["id"] and row["item_id"] == iow["item_id"]
    assert conn.execute("select state from work_item where id = %s", (waiting["item_id"],)).fetchone()["state"] == \
        "cancelled"  # one event, one case
    impl.split(conn, waiting["id"], "ann")  # its type routes nowhere: split out, it waits again in a case of its own
    waiting = impl._row(conn, waiting["id"])
    assert waits(conn, waiting) and waiting["item_id"] != iow["item_id"]
    clear_exception(conn, "iow_hi", "IOW-7", "limits")  # the breach is over, its case closes
    other = raise_exception(conn, "note_waiting", "W-2", "Seal leak", "sap", refs=[compressor["pt"]])
    assert waits(conn, other) and not other.get("joined")  # two waiting: each in its own case until one is sent
    sent = impl.dispatch(conn, other["id"], "ann", "fred")
    row = conn.execute("select joined_to, item_id from exception_record where id = %s", (waiting["id"],)).fetchone()
    assert row["joined_to"] == other["id"] and row["item_id"] == sent["item_id"] == other["item_id"]
    assert conn.execute("select state from work_item where id = %s", (waiting["item_id"],)).fetchone()["state"] == \
        "cancelled"
    conn.commit()


@pytest.mark.unit
def test_an_sap_notification_reads_as_words_in_the_field():
    """SAP status and type, and the ISO 14224 failure mode and mechanism, read as words with the code after them;
    the site's damage and cause codes they map from aren't repeated (#494)."""
    from fuzer.core.findings import shown
    from fuzer.ops.intake import finding

    def read(f):
        return dict(pairs({"finding": shown(finding("10004711", f).evidence())}))

    assert read({"notif_type": "M1", "status": "OSNO", "failure_mode": "VIB", "failure_mechanism": "1.2",
                 "damage_code": "D01", "cause_code": "C02", "priority": "2"}) == {
        "Notification": "10004711", "Notification type": "maintenance request (M1)", "Status": "outstanding (OSNO)",
        "SAP priority": "2", "Failure mode": "Vibration (VIB)", "Failure mechanism": "Vibration (1.2)"}
    assert read({"status": "ZZZZ", "damage_code": "DM-LEAK"}) == {
        "Notification": "10004711", "Status": "ZZZZ", "Damage code": "DM-LEAK"}
    assert finding("10004711", {"status": "OSNO"}).record()["origin"] == "external"


def test_a_dispatched_sap_notification_is_due_by_its_priority(conn):
    """SAP priority 1 is due in a day, from when Fuzer raised it (#494); the setting can turn it off."""
    from fuzer.core import settings
    from fuzer.ops import exceptions as ex
    from fuzer.ops import intake  # noqa: F401  (declares sap_notification)

    e = raise_exception(conn, "sap_notification", "N-DUE-1", "Seal leak (notification N-DUE-1)", "sap",
                        refs=["tag:NO-SUCH-TAG"], finding=external("test", {"priority": "1", "status": "OSNO"}))  # matches nothing: joins no case
    row = ex.dispatch(conn, e["id"], "ivy", "role:operator", reason="Check the seal")
    due = conn.execute("select due from work_item where id = %s", (row["item_id"],)).fetchone()["due"]
    assert round((due - row["first_seen"]).total_seconds() / 3600) == 24
    settings.set(conn, "intake.sap_notifications.due_hours", "", by="test")
    try:
        assert ex._due(conn, row) is None
    finally:
        settings.reset(conn, "intake.sap_notifications.due_hours", by="test")
        # over: close it
        conn.execute("update work_item set state = 'done' where id = %s", (row["item_id"],))
        conn.execute("update exception_record set state = 'closed' where id = %s", (e["id"],))
    conn.commit()


def test_a_job_dispatched_after_its_time_ran_out_is_due_from_when_it_was_sent(conn):
    """A notification that waited two days in All work before the IOC sent it is not overdue as it arrives (the
    persona tour found a job sent at 2 PM already 19 h overdue and escalated away from the operator in 3 minutes):
    it gets its priority's hours from the dispatch, and the history says why."""
    from datetime import UTC, datetime, timedelta

    from fuzer.ops import exceptions as ex
    from fuzer.ops import intake  # noqa: F401  (declares sap_notification)

    e = raise_exception(conn, "sap_notification", "N-LATE-1", "Seal leak (notification N-LATE-1)", "sap",
                        refs=["tag:NO-SUCH-TAG"], finding=external("test", {"priority": "1", "status": "OSNO"}))
    conn.execute("update exception_record set first_seen = now() - interval '48 hours' where id = %s", (e["id"],))
    row = ex.dispatch(conn, e["id"], "ivy", "role:operator", reason="Check the seal")
    due = conn.execute("select due from work_item where id = %s", (row["item_id"],)).fetchone()["due"]
    assert abs((due - (datetime.now(UTC) + timedelta(hours=24))).total_seconds()) < 120, due
    said = [r["reason"] for r in conn.execute(
        "select data->>'reason' as reason from work_event where item_id = %s", (row["item_id"],)) if r["reason"]]
    assert any("from when it was sent" in r for r in said), said
    conn.execute("update work_item set state = 'done' where id = %s", (row["item_id"],))
    conn.execute("update exception_record set state = 'closed' where id = %s", (e["id"],))
    conn.commit()


# ---- one front door for work: the routing table and explain (#509) --------------------------------------------------

def _counts(conn) -> tuple:
    return tuple(conn.execute(f"select count(*) as n from {t}").fetchone()["n"]
                 for t in ("exception_record", "work_item", "work_event", "work_process"))


def test_the_routing_table_lists_every_type_with_what_it_starts(conn, types, monkeypatch):
    from fuzer.ops import intake, routing  # noqa: F401  (intake declares sap_notification)

    types("r_queue", role="role:maintenance")
    types("r_proc", process="exc_proc")
    types("r_board", joins=False)
    impl.define(conn, "r_pack", "test", "Pack type", role="role:engineer", source_system="kestrel_scada")
    table = {r["type"]: r for r in routing.routes(conn)}
    assert (table["r_queue"]["starts"], table["r_queue"]["role"]) == ("queue", "maintenance")
    assert (table["r_proc"]["starts"], table["r_proc"]["process"]) == ("process", "exc_proc")
    assert table["r_board"]["starts"] == "dispatch" and table["r_board"]["join_hours"] is None
    assert table["r_queue"]["declared_in"] == "code" and table["r_queue"]["join_hours"] == 48
    assert (table["r_pack"]["declared_in"], table["r_pack"]["source_system"]) == ("source pack", "kestrel_scada")
    due = table["sap_notification"]["due"]
    assert due["by"] == "priority" and due["hours"]["1"] == 24 and due["applies"] == "when dispatched"
    assert table["r_queue"]["due"] is None
    conn.rollback()


def test_explain_says_where_work_goes_and_who_holds_it_without_writing(conn, types):
    from fuzer.ops import routing
    from fuzer.workflow import engine

    engine.set_person(conn, "mia", ["operator"])
    types("r_queue", role="role:operator")
    types("r_board")
    conn.commit()
    before = _counts(conn)
    queued = routing.explain(conn, "r_queue", refs=["tag:P-101", "tag:NOPE"], key="Q-1")
    assert queued["outcome"] == "queue" and queued["queue"]["role"] == "operator" and "mia" in queued["queue"]["holders"]
    assert [m["id"] for m in queued["matched"]] == ["fz-pump-1"] and queued["unmatched"] == ["tag:NOPE"]
    assert "operator queue (" in queued["summary"] and "mia" in queued["summary"]
    waits = routing.explain(conn, "r_board", key="B-1")
    assert waits["outcome"] == "dispatch" and "dispatch" in waits["summary"]
    sent = routing.explain(conn, "r_board", key="B-1", to="role:operator")
    assert sent["outcome"] == "dispatched" and sent["queue"]["role"] == "operator"
    assert _counts(conn) == before  # an explanation leaves nothing behind
    with pytest.raises(ExceptionError, match="no exception type"):
        routing.explain(conn, "no_such_type")


def test_explain_names_the_process_and_each_lane(conn, types):
    from fuzer.ops import routing
    from fuzer.workflow import engine

    engine.set_person(conn, "olga", ["engineer", "workflow_admin"])
    if not conn.execute("select 1 from work_definition where process_key = 'exc_proc' and state = 'published'").fetchone():
        engine.publish(conn, engine.import_bpmn(conn, _process("exc_proc"), "olga")[0]["id"], "olga")
    types("r_proc", process="exc_proc")
    types("r_unpublished", process="never_published")
    conn.commit()
    out = routing.explain(conn, "r_proc", key="P-1")
    assert out["outcome"] == "process" and out["process"]["published"]
    [step] = out["process"]["steps"]
    assert (step["step"], step["role"], step["sla"]) == ("Look", "engineer", "P1D") and "olga" in step["holders"]
    assert "first person step, Look, waits in the engineer queue" in out["summary"]
    missing = routing.explain(conn, "r_unpublished", key="P-1")
    assert not missing["process"]["published"] and "no version of it is published" in missing["summary"]


def test_explain_finds_the_open_exception_and_the_event_it_joins(conn, compressor, three_sources):
    from fuzer.ops import routing

    sap, _, _ = _raise_trip(conn, compressor, 9)
    again = routing.explain(conn, "sap_note", refs=[compressor["equipment"]], key="N-9")
    assert again["outcome"] == "updates" and again["updates"]["exception_id"] == sap["id"]
    joins = routing.explain(conn, "iow_hi", refs=[compressor["point"]], key="IOW-NEW")
    assert joins["outcome"] == "joins" and joins["joins"]["case"]["id"] == sap["item_id"]
    assert f"Joins case {sap['item_id']}" in joins["summary"]
    elsewhere = routing.explain(conn, "iow_hi", refs=[compressor["elsewhere"]], key="IOW-V2")
    assert elsewhere["outcome"] == "queue"  # same area is not the same event


def test_any_type_can_carry_a_due_policy(conn):
    """The due policy is a field of every type (#509): a type defined as data with due_hours is due by its priority
    when dispatched, as SAP notifications are; a bad map is refused."""
    from fuzer.ops import exceptions as ex
    from fuzer.ops import routing

    with pytest.raises(ex.ExceptionError, match="priority to hours"):
        ex.define(conn, "leak_report", "test", "Leak report", due_hours="soon")
    ex.define(conn, "leak_report", "test", "Leak report", due_hours="1:4, 3:48")
    conn.commit()
    try:
        assert routing.route_for(conn, "leak_report")["due"] == {
            "by": "priority", "hours": {"1": 4.0, "3": 48.0}, "setting": None, "from": "raised",
            "applies": "when dispatched"}
        e = raise_exception(conn, "leak_report", "LR-1", "Drip at the manifold", "walkdown",
                            refs=["tag:NO-SUCH-TAG"], finding=external("test", {"priority": "1"}))
        row = ex.dispatch(conn, e["id"], "ivy", "role:operator", reason="Have a look")
        due = conn.execute("select due from work_item where id = %s", (row["item_id"],)).fetchone()["due"]
        assert round((due - row["first_seen"]).total_seconds() / 3600) == 4
        assert routing.route_for(conn, "sap_notification")["due"]["setting"] == "intake.sap_notifications.due_hours"
    finally:
        conn.execute("update work_item set state = 'done' where type = 'leak_report'")
        conn.execute("update exception_record set state = 'closed' where type = 'leak_report'")
        conn.commit()


def test_explain_gives_a_dispatched_sap_notification_its_due_time(conn):
    from fuzer.ops import intake, routing  # noqa: F401  (intake declares sap_notification)

    out = routing.explain(conn, "sap_notification", key="N-EXPLAIN", to="fred", evidence={"priority": "1"})
    assert out["outcome"] == "dispatched" and out["queue"]["assignee"] == "fred" and out["due"]


def test_exceptions_open_cases_only_through_the_front_door():
    """Every case an exception opens goes through routing.route (#509): the exception module calls the Work port
    only to dispatch, feed or comment on a case that exists."""
    src = (PACKAGE / "ops" / "exceptions.py").read_text()
    assert not re.search(r"work\.(open_case|start_or_correlate)\(", src)


def test_a_queue_type_runs_as_the_queue_item_process(conn, types):
    """A type that names a queue and no process starts the standard queue_item process (#509): one step in that
    queue with the role's SLA and escalation, the case typed as the type's case. Clearing the condition or the
    field's Done still closes it, as it did a plain queue case; Could not do hands the step back."""
    from fuzer.core.exceptions import clear_exception
    from fuzer.ops import exceptions as ex
    from fuzer.ops import routing

    types("gas_day_short", role="role:operator", case_type="measurement")
    e = raise_exception(conn, "gas_day_short", "GD-1", "Gas day short", "kestrel", refs=["tag:NOPE-1"])
    proc = conn.execute("select process_key, state from work_process where item_id = %s", (e["item_id"],)).fetchone()
    assert proc["process_key"] == "queue_item" and proc["state"] == "running"
    case = conn.execute("select type, role, due, payload from work_item where id = %s", (e["item_id"],)).fetchone()
    assert case["type"] == "measurement" and case["role"] == "operator" and case["due"] is not None  # the role's SLA
    step = conn.execute("select role, name from work_token where item_id = %s and kind = 'user' and state = 'waiting'",
                        (e["item_id"],)).fetchone()
    assert (step["role"], step["name"]) == ("operator", "Work the case")
    assert routing.queue_case(conn, e["item_id"])
    cleared = clear_exception(conn, "gas_day_short", "GD-1", "kestrel", reason="the day was corrected")
    assert cleared["state"] == "cleared"
    assert conn.execute("select state from work_item where id = %s", (e["item_id"],)).fetchone()["state"] == "done"
    assert conn.execute("select state from work_process where item_id = %s", (e["item_id"],)).fetchone()["state"] == "completed"

    f = raise_exception(conn, "gas_day_short", "GD-2", "Gas day short again", "kestrel", refs=["tag:NOPE-2"])
    ex.dispatch(conn, f["id"], "ioc-ann", "fred", reason="check the meter")
    back = ex.report(conn, f["id"], "fred", "could_not_do", note="meter room locked")
    step = conn.execute("select assignee, role from work_token where item_id = %s and kind = 'user' and state = 'waiting'",
                        (f["item_id"],)).fetchone()
    assert back["state"] == "open" and step["assignee"] != "fred"  # back with the IOC, not left with the operator
    ex.dispatch(conn, f["id"], "ioc-ann", "fred", reason="key is at the gate")
    done = ex.report(conn, f["id"], "fred", "done", note="meter reset")
    step = conn.execute("select assignee from work_token where item_id = %s and kind = 'user' and state = 'waiting'",
                        (f["item_id"],)).fetchone()
    assert done["state"] == "open" and step["assignee"] is None  # the IOC's queue closes it out (#1115, #1364)

    g = raise_exception(conn, "gas_day_short", "GD-3", "Gas day short a third time", "kestrel", refs=["tag:NOPE-3"])
    work.take(conn, g["item_id"], "fred")  # nobody sent it: it was raised straight into the field's queue
    assert ex.report(conn, g["id"], "fred", "done", note="meter reset")["state"] == "closed"
    assert conn.execute("select state from work_item where id = %s", (g["item_id"],)).fetchone()["state"] == "done"

    from fuzer.workflow import engine

    engine.set_person(conn, "fred", ["operator"])
    types("leak", audience=("ioc", "field"))
    w = raise_exception(conn, "leak", "walk-QI", "Leak at the meter run", "olga", refs=["tag:NOPE-4"])
    assert waits(conn, w)  # no queue: its case waits for the IOC
    explained = routing.explain(conn, "leak", key="walk-QI2", to="fred")
    assert explained["process"]["key"] == "queue_item" and "hands it to fred" in explained["summary"]
    sent = ex.dispatch(conn, w["id"], "ioc-ann", "fred", reason="nearest operator")
    assert sent["item_id"] == w["item_id"] and routing.queue_case(conn, sent["item_id"])  # as queue_item too (#509)
    step = conn.execute("select assignee, role, due_at from work_token where item_id = %s and kind = 'user' "
                        "and state = 'waiting'", (sent["item_id"],)).fetchone()
    assert step["assignee"] == "fred" and step["due_at"] is not None
    ex.report(conn, w["id"], "fred", "could_not_do", note="no access")
    assert conn.execute("select assignee, role from work_token where item_id = %s and kind = 'user' and state = "
                        "'waiting'", (sent["item_id"],)).fetchone() == {"assignee": None, "role": "ops_lead"}  # #1364

    types("odd_queue", role="role:not_a_person_role")  # a queue no person role backs stays a plain case
    g = raise_exception(conn, "odd_queue", "OQ-1", "Odd", "kestrel", refs=["tag:NOPE-3"])
    assert not routing.queue_case(conn, g["item_id"])
    assert routing.explain(conn, "gas_day_short", key="GD-3")["process"]["key"] == "queue_item"
    conn.commit()


def test_every_module_that_declares_a_type_is_loaded_with_the_routing_table():
    from fuzer.core import exceptions as port

    declared = set()
    for f in PACKAGE.rglob("*.py"):
        if re.search(r"^\s+return TYPES\.get\(\"\w+\"\) or exception_type\(|^[A-Z_]+ = exception_type\(|^exception_type\("
                     r"|^[A-Z_]+ = \{\w+: exception_type\(",
                     f.read_text(), re.MULTILINE):
            declared.add("fuzer." + ".".join(f.relative_to(PACKAGE).with_suffix("").parts))
    assert declared == set(port.DECLARED_IN)


def test_an_upset_is_not_swallowed_by_an_alert_on_the_same_machine(conn, compressor, types):
    """A machine health alert's case is open on the compressor when the watch raises an upset there: the upset opens
    its own case and runs its workflow. Once the alert's case is closed, the alert raised again joins the upset
    (#1150)."""
    from fuzer.workflow import engine

    engine.load_defaults(conn)
    types("alert_q", role="role:engineer")
    types("upset_q", process="upset", audience=("ioc", "field"))
    alert = raise_exception(conn, "alert_q", "MH-1", "Lube oil pressure below its alarm", "fleet",
                            refs=[compressor["equipment"]], finding=external("test", {"zone": "C"}))
    up = raise_exception(conn, "upset_q", "UP-9", "Step change across four assets", "agent:sre", refs=[compressor["pt"]],
                         finding=external("test", {"incident_id": "UP-9", "start": "2025-12-30T13:30"}))
    assert not up.get("joined") and up["item_id"] != alert["item_id"]
    assert conn.execute("select 1 from work_process where item_id = %s and process_key = 'upset'",
                        (up["item_id"],)).fetchone()
    conn.execute("update work_item set state = 'done' where id = %s", (alert["item_id"],))
    later = raise_exception(conn, "alert_q", "MH-1", "Bearing temperature high", "fleet", refs=[compressor["equipment"]],
                            finding=external("test", {"zone": "C"}))
    assert later["joined"] == up["id"] and later["item_id"] == up["item_id"]
    conn.rollback()


def test_where_an_event_stands_is_decided_once_and_counted_over_every_open_event(conn, types):
    """One definition of open and of each All work view (the simplification review, recommendation 4): the server says each event's
    stage, and the counts every page shows are taken over every open event, not the first listed page."""
    from fuzer.ops import exceptions as ex
    from fuzer.workflow import engine

    engine.set_person(conn, "ivy", ["ops_lead"])
    engine.set_person(conn, "olly", ["operator"])
    types("drip", audience=("ioc", "field"))
    raised = [raise_exception(conn, "drip", f"D-{i}", f"Drip at D-{i}", "walk", refs=[f"tag:D-{i}"]) for i in range(3)]
    ex.dispatch(conn, raised[1]["id"], "ivy", "olly", reason="look at it")
    ex.dispatch(conn, raised[2]["id"], "ivy", "olly", reason="look at it")
    ex.report(conn, raised[2]["id"], "olly", "done", note="tightened it")
    stage = {r["id"]: r["stage"] for r in ex.listing(conn, type="drip")}
    assert [stage[r["id"]] for r in raised] == ["dispatch", "field", "back"]
    from fuzer.ops import worklist

    before = worklist.figures(conn)
    assert before["open"] == sum(before["stages"].values())
    raise_exception(conn, "drip", "D-3", "Drip at D-3", "walk", refs=["tag:D-3"])
    after = worklist.figures(conn)
    assert after["open"] == before["open"] + 1 and after["stages"]["dispatch"] == before["stages"]["dispatch"] + 1
    conn.commit()


def test_all_the_work_is_one_list_filtered_and_sorted_on_any_dimension(conn, types):
    """List and Board read one list (the simplification review): every event and every case no event raised, in one
    row shape, filtered on any dimension with facet counts, and a preset such as My work is only a filter."""
    from fuzer.ops import worklist
    from fuzer.workflow import engine

    engine.set_person(conn, "ivy", ["ops_lead"])
    engine.set_person(conn, "olly", ["operator"])
    types("seep", audience=("ioc", "field"))
    a = raise_exception(conn, "seep", "L-1", "Leak at L-1", "walk", refs=["tag:L-1"], value_usd=500)
    b = raise_exception(conn, "seep", "L-2", "Leak at L-2", "walk", refs=["tag:L-2"], value_usd=900)
    impl.dispatch(conn, b["id"], "ivy", "olly", reason="look at it")
    task = work.open_case(conn, "tidy", "Tidy the store", "ivy", assignee="olly")
    conn.commit()

    out = worklist.rows(conn, kind="seep,tidy")
    by_uid = {r["uid"]: r for r in out["rows"]}
    assert {f"e{a['id']}", f"e{b['id']}", f"c{task['id']}"} <= set(by_uid)
    assert by_uid[f"e{a['id']}"]["stage"] == "dispatch" and by_uid[f"e{b['id']}"]["stage"] == "field"
    assert by_uid[f"c{task['id']}"]["holder"] == "olly" and by_uid[f"c{task['id']}"]["exception_id"] is None
    leaks = [r["uid"] for r in worklist.rows(conn, kind="seep")["rows"]]
    assert leaks.index(f"e{b['id']}") < leaks.index(f"e{a['id']}"), "most valuable first"
    assert worklist.rows(conn, kind="seep", sort="title")["rows"][0]["title"] == "Leak at L-1"

    mine = {r["uid"] for r in worklist.rows(conn, waiting_on="olly", kind="seep,tidy")["rows"]}
    assert mine == {f"e{b['id']}", f"c{task['id']}"}, "My work is a filter: what waits on the person"
    lead = {r["uid"] for r in worklist.rows(conn, waiting_on="ivy", kind="seep")["rows"]}
    assert f"e{a['id']}" in lead, "the ops lead dispatches what nothing routed"

    staged = worklist.rows(conn, kind="seep", stage="dispatch")
    assert [r["uid"] for r in staged["rows"]] == [f"e{a['id']}"]
    assert staged["facets"]["stage"]["field"] == 1, "a dimension's counts leave out its own filter"
    assert staged["facets"]["kind"]["seep"] == 1
    assert worklist.rows(conn, q="l1", kind="seep")["total"] == 1
    with pytest.raises(ValueError):
        worklist.rows(conn, sort="colour")
    queues = {r["uid"]: r["queue"] for r in worklist.rows(conn, kind="seep")["rows"]}
    assert queues[f"e{a['id']}"] == "none", "a seep's type names no team and nobody has it yet"


def test_every_headline_count_equals_the_list_it_opens(conn, types):
    """One count of the work (red team #4): the badge, Home's tiles, My work and the handover read worklist.figures,
    and each figure is exactly the List with the matching filter, so no two screens can disagree."""
    from fuzer.ops import worklist
    from fuzer.workflow import engine

    engine.set_person(conn, "ivy", ["ops_lead"])
    engine.set_person(conn, "olly", ["operator"])
    types("weep", audience=("ioc", "field"))
    a = raise_exception(conn, "weep", "W-1", "Weep at W-1", "walk", refs=["tag:W-1"])
    b = raise_exception(conn, "weep", "W-2", "Weep at W-2", "walk", refs=["tag:W-2"])
    c = raise_exception(conn, "weep", "W-3", "Weep at W-3", "walk", refs=["tag:W-3"])
    impl.dispatch(conn, b["id"], "ivy", "olly", reason="look at it")
    impl.dispatch(conn, c["id"], "ivy", "olly", reason="look at it")
    impl.report(conn, c["id"], "olly", "done", note="tightened it")
    work.open_case(conn, "tidy_rt", "Tidy the store", "ivy", assignee="olly", due="2020-01-01T00:00:00Z")
    assert a

    for person in ("ivy", "olly"):
        f = worklist.figures(conn, person)
        assert f["open"] == worklist.rows(conn)["total"]
        assert f["overdue"] == worklist.rows(conn, overdue=True)["total"] >= 1
        for stage, n in f["stages"].items():
            assert n == worklist.rows(conn, stage=stage)["total"], stage
        assert sum(f["stages"].values()) == f["open"]
        assert f["waiting_on_you"]["total"] == worklist.rows(conn, waiting_on=person)["total"]
        assert f["waiting_on_you"]["overdue"] == worklist.rows(conn, waiting_on=person, overdue=True)["total"]
        assert f["waiting_on_you"]["to_dispatch"] == worklist.rows(conn, waiting_on=person, stage="dispatch")["total"]
    assert worklist.figures(conn, "ivy")["waiting_on_you"]["to_dispatch"] == worklist.figures(conn)["stages"]["dispatch"]
    assert worklist.figures(conn)["waiting_on_you"] is None

    # the shift handover lists the same work in the field and back from it
    from datetime import UTC, datetime, timedelta

    from fuzer.ops import handover
    now = datetime.now(UTC)
    h = handover.facts(conn, now - timedelta(hours=12), now)
    lines = lambda name: len(h["sections"][name]) + h["more"].get(name, 0)
    f = worklist.figures(conn)
    assert (lines("In the field"), lines("Back from the field")) == (f["stages"]["field"], f["stages"]["back"])
    conn.rollback()


def test_a_proposal_case_carries_its_worth_on_the_list_and_sorts_by_it(conn, types):
    """Red team #6: the most valuable work showed no value and sorted below rows worth nothing; a case its scan valued
    (an opportunity) carries that value on the List, the same figure its case page shows."""
    from psycopg.types.json import Jsonb

    from fuzer.ops import worklist

    types("drip2", audience=("ioc",))
    raise_exception(conn, "drip2", "V-1", "Drip at V-1", "walk", refs=["tag:V-1"], value_usd=900)
    case = work.open_case(conn, "opportunity", "Reallocate lift gas on 30-FT-3002", "agent:opportunity_scan")
    conn.execute("insert into opportunity (key, kind, title, value_usd, detail, fingerprint, item_id) "
                 "values ('t-opp', 'lift_gas', 'Reallocate', 5611950, %s, 'f', %s)", (Jsonb({}), case["id"]))
    rows = worklist.rows(conn, kind="drip2,opportunity")["rows"]
    assert rows[0]["uid"] == f"c{case['id']}" and rows[0]["value_usd"] == 5611950
    conn.rollback()


def test_a_job_someone_reported_done_leaves_their_field_jobs_even_when_it_comes_back_to_them(conn, types):
    """Red team #30: one person both dispatching and doing the job (a small crew, the demo login) saw the job they had
    reported done still at the top of their field jobs, due in 3 h."""
    from fuzer.ops import exceptions as ex

    conn.execute("delete from work_person")
    types("leak3", audience=("ioc", "field"))
    e = raise_exception(conn, "leak3", "walk-30", "Leak at P-130", "olga", refs=["tag:P-130"])
    ex.dispatch(conn, e["id"], "dana", "dana", reason="I'll go")
    assert [j for j in ex.field_jobs(conn, "dana") if j["id"] == e["id"]]
    ex.report(conn, e["id"], "dana", "done", note="tightened it")
    assert not [j for j in ex.field_jobs(conn, "dana") if j["id"] == e["id"]]
    conn.rollback()


def test_a_row_waiting_in_your_queue_offers_take_it(conn, types):
    """My work folded into the List: a case waiting unclaimed in a queue of a role the looker acts in carries `take`,
    the step to claim; someone outside the role, or the step once claimed, gets none."""
    from fuzer.ops import worklist
    from fuzer.workflow import engine

    engine.set_person(conn, "ivy", ["ops_lead"])
    engine.set_person(conn, "olly", ["operator"])
    case = work.open_case(conn, "queue_rt", "Approve the order", "system", role="ops_lead")
    row = lambda who: next(r for r in worklist.rows(conn, kind="queue_rt", person=who)["rows"] if r["item_id"] == case["id"])
    work.attach_process(conn, case["id"], "queue_item", {"exception_id": 0}, "system")  # one step, in the ops lead queue
    step = row("ivy")["take"]
    assert step and row("olly")["take"] is None
    engine.claim(conn, step, "ivy")
    assert row("ivy")["take"] is None
    conn.rollback()


def test_an_event_from_before_every_need_had_a_case_gets_one_at_reconcile(conn, types):
    """Step 4 of docs/work-model.md: an open event left with no case (raised before the step) has its case opened at
    To dispatch by the next reconcile, and only once."""
    types("old_walkdown", audience=("ioc", "field"), joins=False)
    e = raise_exception(conn, "old_walkdown", "old-1", "Drip under P-101", "olga", refs=["tag:P-101"])
    conn.execute("update exception_record set item_id = null where id = %s", (e["id"],))  # as it was before the step
    assert impl.reconcile(conn)["cases_opened"] >= 1
    assert waits(conn, impl._row(conn, e["id"]))
    assert impl.open_missing_cases(conn) == 0
    conn.commit()


def _acting(roles):
    """The demo session's pick of roles to act as here (act_as), as the request middleware sets it."""
    from fuzer.core import access

    return access.ACTING.set({db.scope().project or "": roles} if roles else None)


def test_the_demo_account_acting_as_a_desk_role_is_not_shown_an_operators_job(conn, types):
    """#1380 (tour C7): every role's My work opened with "Your field jobs", an operator's job shown to the ops lead and
    the steward. Acting as some roles, the demo account's field jobs and its own steps are those in the roles it acts
    as; acting as the operator (or as every role) the job is still there."""
    from fuzer.core import access
    from fuzer.ops import worklist
    from fuzer.workflow import engine

    demo = "user:demo"
    engine.set_person(conn, "ivy", ["ops_lead"])
    engine.set_person(conn, demo, ["ops_lead", "operator", "data_steward"])
    types("gauge_high", role="role:ops_lead", audience=("ioc", "field"))
    e = raise_exception(conn, "gauge_high", "PG-7", "Outlet gauge reads high on P-101", "rounds", refs=["tag:P-101"])
    impl.dispatch(conn, e["id"], "ivy", "role:operator", reason="Go and read the gauge")
    token = _acting(["operator"])  # acting as the operator, the demo account takes it from the field's queue
    try:
        assert e["id"] in {j["id"] for j in impl.field_jobs(conn, demo) if j["queued"]}
        impl.dispatch(conn, e["id"], demo, demo, "taken from the queue")
    finally:
        access.ACTING.reset(token)
    step = conn.execute("select id, role, assignee from work_token where item_id = %s and kind = 'user' and "
                        "state = 'waiting'", (e["item_id"],)).fetchone()
    assert (step["role"], step["assignee"]) == ("operator", demo)

    def seen():
        jobs = {j["id"] for j in impl.field_jobs(conn, demo)}
        mine = {r["item_id"] for r in engine.my_work(conn, demo)["mine"]}
        waiting = {r["item_id"] for r in worklist.rows(conn, waiting_on=demo)["rows"]}
        return e["id"] in jobs, e["item_id"] in mine, e["item_id"] in waiting

    for roles, shown in ((None, True), (["operator"], True), (["ops_lead"], False), (["data_steward"], False)):
        token = _acting(roles)
        try:
            assert seen() == (shown, shown, shown), roles
        finally:
            access.ACTING.reset(token)
    conn.commit()


def test_a_done_after_a_reading_in_a_note_goes_back_with_that_reading(conn, types):
    """#1385 (tour C15): Done after the reading went in its own note came back as a bare "Back from the field: done".
    It comes back with what the field last said."""
    from fuzer.workflow import engine

    engine.set_person(conn, "ivy", ["ops_lead"])
    engine.set_person(conn, "olly", ["operator"])
    types("level_drift", role="role:ops_lead", audience=("ioc", "field"))
    e = raise_exception(conn, "level_drift", "LT-9", "Level transmitter drifting on P-101", "rounds",
                        refs=["tag:P-101"])
    impl.dispatch(conn, e["id"], "ivy", "olly", reason="Compare the gauge glass with the DCS")
    impl.report(conn, e["id"], "olly", "on_site")
    impl.report(conn, e["id"], "olly", "note", note="gauge glass agrees with the DCS",
                reading={"value": 41, "unit": "%", "what": "level"})
    impl.report(conn, e["id"], "olly", "done")
    back = conn.execute("select data->>'reason' as r from work_event where item_id = %s and kind = 'handed_off' "
                        "order by id desc limit 1", (e["item_id"],)).fetchone()["r"]
    assert back == "Back from the field: done: gauge glass agrees with the DCS; level 41 %"
    assert impl.latest_said([{"note": None}, {"note": " ", "reading": None}]) == ""
    conn.commit()


def test_a_message_case_waits_at_to_dispatch_and_is_counted_there(conn):
    """#1385 (tour C14): To dispatch read 0 while new message cases waited in the ops lead's queue, never sent. A
    message's case waits at To dispatch for the IOC to send it, and To dispatch counts it."""
    from fuzer.ops import messages, worklist
    from fuzer.workflow import engine

    engine.set_person(conn, "ivy", ["ops_lead"])
    before = worklist.figures(conn, "ivy")
    e = raise_exception(conn, messages.MESSAGE_REPORT, "MSG-T1", "P-101 seal weeping", messages.SOURCE,
                        refs=["tag:P-101"])
    assert waits(conn, e)
    assert next(r for r in impl.listing(conn) if r["id"] == e["id"])["stage"] == "dispatch"
    after = worklist.figures(conn, "ivy")
    assert after["stages"]["dispatch"] == before["stages"]["dispatch"] + 1
    assert after["waiting_on_you"]["to_dispatch"] == before["waiting_on_you"]["to_dispatch"] + 1
    conn.commit()


def test_an_upsets_finding_says_still_going_as_the_upset_reads_now(conn, types):
    """Tour H (H11): a case said "still going" after its upset had ended: the finding was the hand-off's snapshot."""
    from datetime import datetime

    from fuzer.core.findings import DETERMINISTIC, Finding, fact

    types("upset_g", audience=("ioc", "field"))
    uid = conn.execute("insert into upset (kind, start) values ('process', '2026-11-29 02:20') returning id"
                       ).fetchone()["id"]
    found = Finding("sre.excursions", DETERMINISTIC, start=datetime(2026, 11, 29, 2, 20),
                    items=(fact("Still going", True),))
    row = raise_exception(conn, "upset_g", f"upset:{uid}", "High alarm on P-101", "agent:sre", refs=["tag:P-101"],
                          finding=found)
    conn.commit()
    going = lambda: next(i["value"] for i in impl.on_case(conn, row["item_id"])[0]["finding"]["items"]
                         if i["label"] == "Still going")
    assert going() is True
    conn.execute("update upset set \"end\" = '2026-11-29 04:00' where id = %s", (uid,))
    conn.commit()
    assert going() is False
    assert impl.on_case(conn, row["item_id"])[0]["finding"]["end"].startswith("2026-11-29T04:00")

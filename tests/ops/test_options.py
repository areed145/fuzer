"""Options with consequences on a case (P5.20, #1251), on Ocant: a gas lift compressor trips and four wells drop out.
Each option says when it is done, the production deferred until then in bbl and $, the risk of waiting, readiness and
clashes; one is recommended with the factor that decided it; one call carries it out and the choice, the
recommendation and the reason stay on the case and are counted per work type."""

from datetime import UTC, datetime, timedelta

import pytest

from fuzer.ops import exceptions as ex
from fuzer.ops import options, plan

WELLS = ["OK-J01-01", "OK-J01-02", "OK-J01-03", "OK-J01-04"]


@pytest.fixture(scope="module")
def conn(ocant_db):
    from fuzer.analysis import trips  # noqa: F401  declares machine_trip
    from fuzer.core import work
    from fuzer.workflow import engine

    c = ocant_db.conn
    engine.load_defaults(c)
    work.add_person(c, "sam", ["operator"], "test")
    work.add_person(c, "riley", ["ops_lead", "engineer"], "test")
    c.commit()
    return c


@pytest.fixture(autouse=True)
def fresh(conn):
    yield
    conn.rollback()
    conn.execute("update exception_record set state = 'closed' where state = 'open' and type = 'machine_trip'")
    conn.execute("update plan_item set status = 'cancelled' where status in ('proposed', 'scheduled', 'in_progress')")
    conn.commit()


def trip(conn, key: str = "K-2300B trip") -> dict:
    e = ex.raise_(conn, "machine_trip", key, "20-K-2300B tripped: four lifted wells on OKJ-01 down", "agent:sre",
                  refs=[f"well:{w}" for w in WELLS], priority=0.9, role=None)
    conn.commit()
    return e


def visit(conn, days: float, title: str = "OKJ-01 well work", kind: str = "maintenance",
          refs=(f"well:{WELLS[0]}",)) -> dict:
    start = datetime.now(UTC) + timedelta(days=days)
    row = plan.propose(conn, kind, title, "planner", start, start + timedelta(hours=8),
                       refs=list(refs), status="scheduled", crew="role:operator")
    conn.commit()
    return row


def by_key(out: dict) -> dict:
    return {o["key"]: o for o in out["options"]}


def test_four_wells_down_cost_by_the_hour_and_dispatch_now_is_recommended(conn):
    e = trip(conn)
    visit(conn, 3)
    out = options.for_exception(conn, e["id"])
    assert out["applies"] is True, out
    assert out["loss"]["wells"] == 4 and out["loss"]["oil_bbld"] > 0
    o = by_key(out)
    assert set(o) == {"dispatch", "window", "shelve", "escalate"}
    d, w, s = o["dispatch"], o["window"], o["shelve"]
    assert d["hours"] < w["hours"] < s["hours"]
    assert d["deferred"]["oil_bbl"] < w["deferred"]["oil_bbl"] < s["deferred"]["oil_bbl"]
    # deferred = rate x time, priced by the pack
    assert w["deferred"]["oil_bbl"] == pytest.approx(out["loss"]["oil_bbld"] * w["hours"] / 24, rel=0.01)
    assert w["deferred"]["usd"] >= w["deferred"]["oil_bbl"] * out["prices"]["oil_bbl"] * 0.99
    assert "OKJ-01 well work" in w["detail"]
    # a trip opens with the engineer queue (machine_trip's role), so escalating goes past it to the ops lead
    assert o["escalate"]["label"] == "Escalate to the ops lead"
    assert out["recommended"] == "dispatch"
    assert "bbl" in out["reason"] and "$" in out["reason"]


def test_a_condition_costing_nothing_rides_along_with_the_visit(conn):
    from fuzer.core import exceptions as port
    from fuzer.core.exceptions import TYPES, ExceptionType

    TYPES["walkdown_check"] = ExceptionType("walkdown_check", "Walkdown check", audience=("ioc", "field"))
    try:
        e = port.raise_exception(conn, "walkdown_check", "GLM gauge", "Gauge on OKJ01-GLM reads low", "olga",
                                 refs=["allocation_node:OKJ01-GLM"], priority=0.3)
        conn.commit()
        visit(conn, 2, refs=["allocation_node:OKJ01-GLM"])
        out = options.for_exception(conn, e["id"])
        assert out["applies"] is True
        assert out["recommended"] == "window", out["reason"]
        assert "visit" in out["reason"].lower()
    finally:
        conn.rollback()
        TYPES.pop("walkdown_check", None)
        conn.execute("update exception_record set state = 'closed' where type = 'walkdown_check'")
        conn.commit()


def test_a_visit_rides_along_only_on_the_same_equipment_not_anywhere_in_the_area(conn):
    """#1358: every field report in Ocant's compression area (half its tags) was offered the one gas turbine PM there.
    A visit is offered on the asset itself or what it is part of (a temperature on its exchanger), not elsewhere in
    the area."""
    from fuzer.core import exceptions as port
    from fuzer.core.exceptions import TYPES, ExceptionType

    TYPES["walkdown_check"] = ExceptionType("walkdown_check", "Walkdown check", audience=("ioc", "field"))
    try:
        e = port.raise_exception(conn, "walkdown_check", "TT weeping", "Weeping fitting at 20-TT-2250B", "olga",
                                 refs=["tag:20-TT-2250B"], priority=0.3)
        conn.commit()
        visit(conn, 2, title="Preventive maintenance gas turbine driver", refs=["tag:20-GT-2000A"])
        w = by_key(options.for_exception(conn, e["id"]))["window"]
        assert w["available"] is False and "nothing scheduled on its equipment" in w["unavailable"]
        visit(conn, 3, title="Clean 20-E-2250B", refs=["tag:20-E-2250B"])
        w = by_key(options.for_exception(conn, e["id"]))["window"]
        assert w["available"] is True and "Clean 20-E-2250B" in w["detail"]
    finally:
        conn.rollback()
        TYPES.pop("walkdown_check", None)
        conn.execute("update exception_record set state = 'closed' where type = 'walkdown_check'")
        conn.commit()


def test_no_visit_on_the_plan_says_so_and_desk_work_has_no_options(conn):
    e = trip(conn)
    out = options.for_exception(conn, e["id"])
    w = by_key(out)["window"]
    assert w["available"] is False and "nothing scheduled" in w["unavailable"]
    desk = conn.execute("select id from exception_record where type = 'criticality_not_assessed' "
                        "and state = 'open' limit 1").fetchone()
    if desk:
        assert options.for_exception(conn, desk["id"])["applies"] is False


def test_choosing_dispatch_sends_the_ask_and_counts_the_recommendation(conn):
    e = trip(conn, "K-2300B trip 2")
    out = options.choose(conn, e["id"], "riley", "dispatch", to="sam", ask="Restart checks on the four wells")
    conn.commit()
    assert out["choice"]["accepted"] is True and out["event"]["stage"] == "field"
    item = out["event"]["item_id"]
    said = [r["body"] for r in conn.execute(
        "select data->>'text' as body from work_event where item_id = %s and kind = 'commented' order by id", (item,))]
    # the option recommended, counted so; but sam was picked, not the operator queue it recommended (tour G17)
    assert any(s.startswith("Chose dispatch now to sam") and "recommended" not in s for s in said), said
    sent = conn.execute("select data->>'reason' as r from work_event where item_id = %s and kind in "
                        "('handed_off', 'created') order by id desc limit 1", (item,)).fetchone()["r"]
    assert sent == "Restart checks on the four wells"
    assert options.for_case(conn, item)["applies"] is False  # the field has it now
    stats = options.acceptance(conn)
    assert stats["decided"] >= 1 and next(t for t in stats["types"] if t["type"] == "machine_trip")["rate"] is not None


def test_a_one_tap_dispatch_asks_the_field_to_look_not_the_cost_sum(conn):
    e = trip(conn, "K-2300B trip 4")
    out = options.choose(conn, e["id"], "riley", "dispatch", to="sam")
    conn.commit()
    sent = conn.execute("select data->>'reason' as r from work_event where item_id = %s and kind in "
                        "('handed_off', 'created') order by id desc limit 1", (out["event"]["item_id"],)).fetchone()["r"]
    assert sent == options.ASK

def test_the_field_gets_only_what_to_do_and_the_why_stays_on_the_case(conn):
    e = trip(conn, "K-2300B trip 5")
    out = options.choose(conn, e["id"], "riley", "dispatch", "the shelf costs more than the trip", to="sam",
                         ask="Check the seal for weeping")
    conn.commit()
    item = out["event"]["item_id"]
    sent = conn.execute("select data->>'reason' as r from work_event where item_id = %s and kind in "
                        "('handed_off', 'created') order by id desc limit 1", (item,)).fetchone()["r"]
    assert sent == "Check the seal for weeping"
    said = [r["body"] for r in conn.execute(
        "select data->>'text' as body from work_event where item_id = %s and kind = 'commented'", (item,))]
    assert any("the shelf costs more than the trip" in s for s in said), said


def test_any_option_takes_an_optional_why_and_is_counted_as_not_taken(conn):
    e = trip(conn, "K-2300B trip 3")
    visit(conn, 3)
    out = options.choose(conn, e["id"], "riley", "window", reason="crew already on OKJ-01 that day")
    conn.commit()
    assert out["choice"]["accepted"] is False and out["choice"]["recommended"] == "dispatch"
    on = conn.execute("select start_at, notes from plan_item where exception_id = %s and status = 'scheduled'",
                      (e["id"],)).fetchone()
    assert on and "crew already on OKJ-01 that day" in on["notes"] and "OKJ-01 well work" in on["notes"]
    assert options.decisions(conn, e["id"])[0]["reason"] == "crew already on OKJ-01 that day"
    conn.execute("update exception_record set state = 'closed' where id = %s", (e["id"],))  # the next trip is its own
    # no why: still carried out (#1347), and the recommendation's reason is not passed off as this choice's
    e2 = trip(conn, "K-2300B trip 5")
    out = options.choose(conn, e2["id"], "riley", "shelve")
    conn.commit()
    assert out["choice"]["accepted"] is False and out["choice"]["reason"] is None
    said = [r["t"] for r in conn.execute("select data->>'text' as t from work_event where item_id = %s and kind = "
                                         "'commented'", (out["event"]["item_id"],))]
    assert any(s.startswith("Chose shelve") and s.endswith("Why: none given") for s in said), said


def test_once_the_field_reports_it_done_the_options_go(conn):
    e = trip(conn, "K-2300B trip 6")
    options.choose(conn, e["id"], "riley", "dispatch", to="sam")
    conn.commit()
    ex.report(conn, e["id"], "sam", "on_site")
    ex.report(conn, e["id"], "sam", "done", "reset the trip and restarted, running")
    conn.commit()
    out = options.for_exception(conn, e["id"])
    assert out["applies"] is False and out["options"] == [], out


def test_the_api_reads_and_chooses(conn):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from fuzer.api import ops as ops_api

    app = FastAPI()
    app.include_router(ops_api.router)
    app.dependency_overrides[ops_api.get_conn] = lambda: conn
    client = TestClient(app)
    e = trip(conn, "K-2300B trip 4")
    r = client.get(f"/exceptions/{e['id']}/options")
    assert r.status_code == 200 and r.json()["recommended"] == "dispatch"
    r = client.post(f"/exceptions/{e['id']}/options/choose",
                    json={"by": "riley", "option": "escalate", "reason": "repeat trip: engineer to look first"})
    assert r.status_code == 200, r.text
    assert client.get("/options/acceptance").json()["decided"] >= 1
    assert client.get("/exceptions/999999/options").status_code == 404


@pytest.fixture
def report_type(conn):
    """A field-work type of its own that never joins another case, so two reports on one asset stay two."""
    from fuzer.core.exceptions import TYPES, ExceptionType

    TYPES["walkdown_check"] = ExceptionType("walkdown_check", "Walkdown check", audience=("ioc", "field"), joins=False)
    yield "walkdown_check"
    TYPES.pop("walkdown_check", None)
    conn.rollback()  # closed again, so a report left in the field is no clash for the next test's trip
    conn.execute("update exception_record set state = 'closed' where state = 'open' and type = 'walkdown_check'")
    conn.commit()


def raise_report(conn, key: str, title: str, refs: list[str]) -> dict:
    from fuzer.core import exceptions as port

    e = port.raise_exception(conn, "walkdown_check", key, title, "olga", refs=refs, priority=0.3)
    conn.commit()
    return e


def test_a_gas_smell_never_reads_low_and_a_report_is_not_costed_as_lost_production(conn, report_type):
    """#1365: a gas smell at a wellhead read "Risk low", and a drip was costed at the well's share of its test rate."""
    e = raise_report(conn, "gas smell", f"Gas smell at the wellhead of {WELLS[0]}", [f"well:{WELLS[0]}"])
    out = options.for_exception(conn, e["id"])
    assert out["applies"] is True
    risks = {o["key"]: o["risk"] for o in out["options"] if o.get("available")}
    assert all(r and r["level"] != "Low" for r in risks.values()), risks
    assert risks["dispatch"]["level"] == "Medium" and "gas smell reported" in risks["dispatch"]["why"]
    # a gas report is never shelved (#1408, tour F2: Shelve 30 days was offered on a gas smell)
    shelve = by_key(out)["shelve"]
    assert shelve["available"] is False and shelve["unavailable"] == "a safety report can't be shelved", shelve
    assert out["recommended"] != "shelve"
    # nothing measured links a smell to lost production: what is behind it, not a loss
    assert out["loss"] is None and all(not o.get("deferred") for o in out["options"])
    assert out["if_it_trips"]["oil_bbld"] > 0
    assert any("nothing measured links it to a loss of production" in u for u in out["unknown"])


def test_no_criticality_and_no_hazard_gives_no_risk_word_and_no_shelf(conn, report_type):
    e = raise_report(conn, "glm gauge", "Gauge on OKJ01-GLM reads low", ["allocation_node:OKJ01-GLM"])
    out = options.for_exception(conn, e["id"])
    if out["criticality"]:
        pytest.skip("this asset has a criticality on record")
    assert all(o.get("risk") is None for o in out["options"] if o.get("available"))
    assert "criticality: not assessed on its assets" in out["unknown"]
    assert out["recommended"] != "shelve", out["reason"]


def test_a_field_report_naming_a_gas_test_and_permit_holds_the_dispatch(conn, report_type):
    """#1365: after "gas detector in alarm, needs gas test and permit", Options said "Dispatch now… ready"."""
    e = raise_report(conn, "gas alarm", f"Gas smell at the wellhead of {WELLS[1]}", [f"well:{WELLS[1]}"])
    options.choose(conn, e["id"], "riley", "dispatch", to="sam")
    ex.report(conn, e["id"], "sam", "could_not_do", "Gas detector in alarm, needs gas test and permit")
    conn.commit()
    out = options.for_exception(conn, e["id"])
    d = by_key(out)["dispatch"]
    assert d["ready"] is False
    assert d["blockers"][0].startswith("Field: waits on a gas test and a permit, from sam's report")
    assert out["recommended"] != "dispatch", out["reason"]
    # a later report that names nothing lets it go again
    ex.report(conn, e["id"], "sam", "note", "Gas test clear, permit issued")
    conn.commit()
    assert by_key(options.for_exception(conn, e["id"]))["dispatch"]["blockers"][:1] != d["blockers"][:1]


def test_an_operator_on_site_at_the_same_asset_is_no_visit_and_no_clash(conn, report_type):
    """#1365: case 1155 flagged a clash with sam, on site at the same transmitter. Tour I, H4: sam's field job was then
    offered and recommended as "the visit" ("sam, on site for ..."): only planned work is a visit. The field's case is
    linked, to add this one to, and is no clash."""
    first = raise_report(conn, "gland", "Loose cable gland on 20-TT-2250B", ["tag:20-TT-2250B"])
    options.choose(conn, first["id"], "riley", "dispatch", to="sam")
    ex.report(conn, first["id"], "sam", "on_site")
    conn.commit()
    e = raise_report(conn, "erratic", "20-TT-2250B reading erratic", ["tag:20-TT-2250B"])
    out = options.for_exception(conn, e["id"])
    o = by_key(out)
    assert o["window"]["available"] is False and "nothing scheduled" in o["window"]["unavailable"], o["window"]
    assert out["field_case"]["exception"] == first["id"], out["field_case"]
    assert not any("20-TT-2250B" in c and "at the same time" in c for c in o["dispatch"]["clashes"]), o["dispatch"]
    assert out["recommended"] == "dispatch", out["reason"]


def message(conn, exception_id: int, text: str) -> None:
    """The message an exception came from, as the message reader keeps it."""
    conn.execute("insert into message (id, channel, sender, text, received_at, outcome, exception_id) "
                 "values (%s, 'radio', 'CRO', %s, now(), 'case', %s)", (f"m-{exception_id}", text, exception_id))
    conn.commit()


def test_a_limit_or_a_leak_with_production_behind_it_is_never_shelved(conn, report_type):
    """#1381: Shelve 30 days was recommended for a pump at 193 °F against a 185 °F limit with a seal weep and 60,000
    bbl/d behind it, and for a falling lift gas header with 177 wells behind it."""
    hot = raise_report(conn, "hot", f"{WELLS[3]} flowline temperature: 193 °F, limits 32 to 185 °F",
                       [f"well:{WELLS[3]}"])
    out = options.for_exception(conn, hot["id"])
    assert out["if_it_trips"]["oil_bbld"] > 0
    s = by_key(out)["shelve"]
    # the reason in words, never a word quoted from the title (tour E, E6: "“limits” with about 210 bbl/d ...")
    assert s["available"] is False and s["unavailable"].startswith("it is past or heading past a limit with about"), s
    assert s["unavailable"].endswith("bbl/d behind it") and "“" not in s["unavailable"]
    assert out["recommended"] != "shelve"
    weep = raise_report(conn, "weep", f"Seal weeping on the {WELLS[3]} flowline pump", [f"well:{WELLS[3]}"])
    assert by_key(options.for_exception(conn, weep["id"]))["shelve"]["unavailable"].startswith("it leaks with about")
    # what the message said counts as the title does
    header = raise_report(conn, "header", "Lift gas on the pad", [f"well:{WELLS[2]}"])
    message(conn, header["id"], "Lift gas header pressure dropping, down to 1150 psig from 1276.")
    assert by_key(options.for_exception(conn, header["id"]))["shelve"]["available"] is False
    # nothing past a limit or leaking: a shelf is still offered
    tidy = raise_report(conn, "sign", f"Faded sign at the wellhead of {WELLS[2]}", [f"well:{WELLS[2]}"])
    assert by_key(options.for_exception(conn, tidy["id"]))["shelve"]["available"] is True


def test_a_gas_test_and_permit_goes_to_the_ops_lead_and_never_back_to_whoever_reads_it(conn, report_type):
    """#1381: Escalate to the engineer was offered for a job waiting on a gas test and a permit, and "Escalate to the
    ops lead, Recommended" was shown to the ops lead."""
    e = raise_report(conn, "gas test", f"Gas smell at the wellhead of {WELLS[1]}", [f"well:{WELLS[1]}"])
    options.choose(conn, e["id"], "riley", "dispatch", to="sam")
    ex.report(conn, e["id"], "sam", "could_not_do", "Gas detector in alarm, needs a gas test and a permit")
    conn.commit()
    out = options.for_exception(conn, e["id"])
    assert by_key(out)["escalate"]["label"] == "Escalate to the ops lead"
    assert out["recommended"] == "escalate" and "the ops lead decides" in out["reason"], out["reason"]
    # read by the ops lead: no escalating to themselves, nothing recommended, and the blocker is theirs
    mine = options.for_exception(conn, e["id"], viewer=["ops_lead"])
    esc = by_key(mine)["escalate"]
    assert esc["available"] is False and esc["unavailable"] == "it would come back to you"
    assert mine["recommended"] is None and mine["reason"].endswith("clear that, then dispatch it."), mine["reason"]
    # read by the engineer, a case with no permit work escalates past the engineer
    other = raise_report(conn, "rattle", f"Rattle at the wellhead of {WELLS[0]}", [f"well:{WELLS[0]}"])
    assert by_key(options.for_exception(conn, other["id"]))["escalate"]["label"] == "Escalate to the engineer"
    assert by_key(options.for_exception(conn, other["id"], viewer=["engineer"]))["escalate"]["label"] == \
        "Escalate to the ops lead"
    # someone holding every role narrows nothing
    every = [r["name"] for r in conn.execute("select name from work_role where kind = 'person'")]
    assert by_key(options.for_exception(conn, e["id"], viewer=every))["escalate"]["available"] is True


def test_a_ride_along_waits_on_what_the_field_said(conn, report_type):
    """#1381: a ride-along was recommended for a job the field said needs depressurising."""
    start = (datetime.now(UTC) + timedelta(days=2)).replace(microsecond=0)
    plan.propose(conn, "maintenance", "Clean 20-E-2250B", "planner", start, start + timedelta(hours=8),
                 refs=["tag:20-E-2250B"], status="scheduled", crew="sam")
    conn.commit()
    e = raise_report(conn, "flange", "Flange bolts loose on 20-TT-2250B", ["tag:20-TT-2250B"])
    options.choose(conn, e["id"], "riley", "dispatch", to="sam")
    ex.report(conn, e["id"], "sam", "could_not_do", "Line still live, needs depressurising before the bolts")
    conn.commit()
    w = by_key(options.for_exception(conn, e["id"]))["window"]
    assert w["available"] and w["operator"] == "sam"
    assert w["ready"] is False and w["blockers"][0].startswith("Field: waits on depressurising"), w


def test_a_message_that_says_it_is_over_is_not_dispatched(conn, report_type):
    """#1381 (B-N10): "Compression bypass opened during the train A restart, closed again at 09:10" asks for nothing,
    yet got "Dispatch now, Recommended"."""
    from fuzer.ops import messages

    e = raise_report(conn, "bypass", "Compression bypass opened during the train A restart", ["tag:20-TT-2250B"])
    message(conn, e["id"], "Compression bypass opened during the train A restart, closed again at 09:10.")
    out = options.for_exception(conn, e["id"])
    assert out["applies"] is False and out["why_not"].startswith("the message says what happened and that it is over")
    assert not messages.info_only("Bypass closed again at 09:10, can someone check the valve?")
    assert not messages.info_only("Seal leak on 10-P-1001A, cleared the drain but still weeping")


def test_a_ride_along_and_a_dispatch_carry_the_message_as_the_ask(conn, report_type):
    """#1381 (C5): a one-tap ride-along sent "go and have a look"; the field never saw "PT-2001 reading erratic"."""
    start = (datetime.now(UTC) + timedelta(days=2)).replace(microsecond=0)
    plan.propose(conn, "maintenance", "Loose cable gland on 20-TT-2250B", "planner", start,
                 start + timedelta(hours=8), refs=["tag:20-TT-2250B"], status="scheduled", crew="sam")
    conn.commit()
    e = raise_report(conn, "erratic 2", "20-TT-2250B reading erratic", ["tag:20-TT-2250B"])
    message(conn, e["id"], "20-TT-2250B reading erratic, jumping 73 degF")
    out = options.choose(conn, e["id"], "riley", "window")
    conn.commit()
    sent = conn.execute("select data->>'reason' as r from work_event where item_id = %s and kind in "
                        "('handed_off', 'created') order by id desc limit 1", (out["event"]["item_id"],)).fetchone()["r"]
    assert sent == "While you are on “Loose cable gland on 20-TT-2250B”: 20-TT-2250B reading erratic, jumping 73 degF"
    d = raise_report(conn, "erratic 3", "Gauge on OKJ01-GLM reads low", ["allocation_node:OKJ01-GLM"])
    message(conn, d["id"], "Gauge on OKJ01-GLM reads low since the night shift")
    out = options.choose(conn, d["id"], "riley", "dispatch", to="sam")
    conn.commit()
    sent = conn.execute("select data->>'reason' as r from work_event where item_id = %s and kind in "
                        "('handed_off', 'created') order by id desc limit 1", (out["event"]["item_id"],)).fetchone()["r"]
    assert sent == "Gauge on OKJ01-GLM reads low since the night shift"


def _queued(conn, person: str) -> set[int]:
    from fuzer.workflow import assignment

    got = assignment.my_work(conn, person)
    return {r["item_id"] for r in got["mine"] + got["queue"]}


def test_shelve_takes_the_case_off_every_queue_until_its_date(conn, report_type):
    """#1390 (D1): Shelve on case 221 said "Shelved, as recommended", yet the case stayed in My work, overdue, with Shelve
    recommended again; only a comment was written."""
    e = raise_report(conn, "sign 2", f"Faded sign at the wellhead of {WELLS[2]}", [f"well:{WELLS[2]}"])
    options.choose(conn, e["id"], "riley", "escalate")  # in a desk queue of riley's, as 221 was in the ops lead's
    conn.commit()
    item = conn.execute("select item_id from exception_record where id = %s", (e["id"],)).fetchone()["item_id"]
    person = "riley"
    assert item in _queued(conn, person)
    shelf = by_key(options.for_exception(conn, e["id"]))
    assert "shelve" in shelf and shelf["shelve"]["available"], shelf["shelve"]
    options.choose(conn, e["id"], "riley", "shelve", reason="sign only, next turnaround")
    conn.commit()
    assert item not in _queued(conn, person), "a shelved case is off the queue until its date"
    out = options.for_exception(conn, e["id"])
    assert out["applies"] is False and out["why_not"].startswith("it is shelved until"), out["why_not"]
    ex.unshelve(conn, e["id"], "riley")
    conn.commit()
    assert item in _queued(conn, person) and options.for_exception(conn, e["id"])["applies"] is True


def test_a_ride_along_adds_a_field_step_for_the_visits_operator_with_the_message(conn, report_type):
    """#1390 (D2, C5): "Add to the visit" on 1168 moved the due date only: no field step, no ask, nothing on sam's
    visit, and the case stayed with the ops lead."""
    e = raise_report(conn, "erratic 4", "20-TT-2250B reading erratic", ["tag:20-TT-2250B"])
    message(conn, e["id"], "20-TT-2250B reading erratic, jumping 73 degF")
    start = (datetime.now(UTC) + timedelta(days=2)).replace(microsecond=0)
    plan.propose(conn, "maintenance", "Clean 20-E-2250B", "planner", start, start + timedelta(hours=8),
                 refs=["tag:20-E-2250B"], status="scheduled", crew="sam")
    conn.commit()
    w = by_key(options.for_exception(conn, e["id"]))["window"]
    assert w["available"] and w["operator"] == "sam" and "Clean 20-E-2250B" in w["detail"], w
    out = options.choose(conn, e["id"], "riley", "window")
    conn.commit()
    item = out["event"]["item_id"]
    assert out["event"]["stage"] == "field", out["event"]
    held = conn.execute("select assignee from work_item where id = %s", (item,)).fetchone()["assignee"]
    step = conn.execute("select assignee, element from work_token where item_id = %s and state = 'waiting' "
                        "and kind = 'user'", (item,)).fetchone()
    assert step and step["assignee"] == "sam" and step["element"] == "field_check", (held, step)
    sent = conn.execute("select data->>'reason' as r from work_event where item_id = %s and kind in "
                        "('handed_off', 'created') order by id desc limit 1", (item,)).fetchone()["r"]
    assert sent == "While you are on “Clean 20-E-2250B”: 20-TT-2250B reading erratic, jumping 73 degF"
    bar = conn.execute("select start_at, crew from plan_item where exception_id = %s and status = 'scheduled'",
                       (e["id"],)).fetchone()
    assert bar["crew"] == "sam" and bar["start_at"] == start, bar


def test_a_ride_along_with_no_open_step_is_a_field_check_with_the_case_text(conn, report_type):
    """#1402 (D2, E13): a ride-along on a case with no open step went to sam as the desk step "Work the case", and one
    on a case with no message asked "While you are there: go and have a look", naming no visit and no case."""
    start = (datetime.now(UTC) + timedelta(days=2)).replace(microsecond=0)
    plan.propose(conn, "maintenance", "Clean 20-E-2250B", "planner", start, start + timedelta(hours=8),
                 refs=["tag:20-E-2250B"], status="scheduled", crew="sam")
    conn.commit()
    e = raise_report(conn, "fogged", "20-TT-2250B sight glass fogged inside", ["tag:20-TT-2250B"])
    item = conn.execute("select item_id from exception_record where id = %s", (e["id"],)).fetchone()["item_id"]
    assert not conn.execute("select 1 from work_token where item_id = %s and kind = 'user' and state in "
                            "('ready', 'waiting')", (item,)).fetchone(), "the case waits with no open step"
    out = options.choose(conn, e["id"], "riley", "window")
    conn.commit()
    item = out["event"]["item_id"]
    steps = conn.execute("select element, role, assignee from work_token where item_id = %s and kind = 'user' and "
                         "state in ('ready', 'waiting')", (item,)).fetchall()
    assert [(s["element"], s["assignee"]) for s in steps] == [("field_check", "sam")], steps
    ask = conn.execute("select data->>'reason' as r from work_event where item_id = %s and kind = 'handed_off' "
                       "order by id desc limit 1", (item,)).fetchone()["r"]
    assert ask == "While you are on “Clean 20-E-2250B”: 20-TT-2250B sight glass fogged inside", ask
    assert options.ASK.lower() not in ask.lower()
    # the field's report comes back to the desk, not to a fresh field check
    ex.report(conn, e["id"], "sam", "done", "Glass cleaned")
    conn.commit()
    back = conn.execute("select element, role, assignee from work_token where item_id = %s and kind = 'user' and "
                        "state in ('ready', 'waiting')", (item,)).fetchall()
    assert [(s["element"], s["role"]) for s in back] == [("work", "ops_lead")], back


def _opt(key: str, usd: float, hours: float, risk: str | None, ready: bool = True, **more) -> dict:
    return {"key": key, "available": True, "ready": ready, "hours": hours, "deferred": {"usd": usd, "oil_bbl": 0},
            "risk": {"level": risk, "why": ""} if risk else None, "blockers": [] if ready else ["Spares: none"],
            "clashes": [], "label": {"escalate": "Escalate to the engineer"}.get(key, key), "detail": "x, Wed 25 Nov",
            **more}


def test_options_never_recommend_shelve(conn, report_type):
    """#1390 (D4): Shelve was recommended for a loose coupling guard on a running export pump and a missing Ex cover
    bolt. A person may still choose it; the rule never recommends it."""
    cheap_shelf = [_opt("dispatch", 0, 4, "Low"), _opt("shelve", 0, 700, "Low"), _opt("escalate", 0, 28, "Low")]
    assert options.recommend(cheap_shelf, None, 5000)[0] == "dispatch"
    blocked = [_opt("dispatch", 0, 4, "Low", ready=False), _opt("shelve", 0, 700, "Low"), _opt("escalate", 0, 28, "Low")]
    assert options.recommend(blocked, None, 5000)[0] == "escalate"
    no_basis = [_opt("dispatch", 0, 4, None), _opt("shelve", 0, 700, None), _opt("escalate", 0, 28, None)]
    assert options.recommend(no_basis, None, 5000)[0] == "dispatch"
    # on Ocant: a tidy-up with no limit or leak in it still offers a shelf, and never recommends it
    tidy = raise_report(conn, "guard", f"Loose coupling guard at the wellhead of {WELLS[2]}", [f"well:{WELLS[2]}"])
    out = options.for_exception(conn, tidy["id"])
    assert by_key(out)["shelve"]["available"] is True and out["recommended"] != "shelve", out["reason"]


def test_no_risk_word_beside_a_risk_that_is_not_known(conn):
    """#1390 (B-N4): "Risk low · ready" stood beside "The risk of waiting is not known" when no wait was open."""
    key, reason, _ = options.recommend([_opt("dispatch", 0, 4, "Low"), _opt("escalate", 0, 28, "Medium")], None, 5000)
    assert key == "dispatch" and "not known" not in reason, reason
    key, reason, _ = options.recommend([_opt("dispatch", 0, 4, None), _opt("escalate", 0, 28, None)], None, 5000)
    assert key == "dispatch" and "The risk of waiting is not known" in reason, reason


def test_a_question_or_a_bulletin_gets_no_options(conn, report_type):
    """#1390 (B-N10): "Anyone know why train C tripped?" and a vendor's service bulletin got full options with Escalate
    recommended; neither asks for field work."""
    from fuzer.ops import messages

    q = raise_report(conn, "train c", "Anyone know why train C tripped", ["tag:20-TT-2250B"])
    message(conn, q["id"], "Anyone know why train C tripped last night?")
    out = options.for_exception(conn, q["id"])
    assert out["applies"] is False and out["why_not"].startswith("the message asks a question"), out["why_not"]
    b = raise_report(conn, "bulletin", "Service bulletin for the fuel nozzles", ["tag:20-TT-2250B"])
    message(conn, b["id"], "Service bulletin attached for the Taurus 60 fuel nozzles. It applies to all three drivers.")
    out = options.for_exception(conn, b["id"])
    assert out["applies"] is False and out["why_not"].startswith("the message passes on a notice"), out["why_not"]
    # a question that asks for work, or a bulletin with something wrong, still gets them
    assert not messages.info_only("Anyone know why 20-K-2300A tripped? Can someone check the discharge temp?")
    assert not messages.info_only("Service bulletin: fuel nozzles on train B leaking, please check")


def test_a_look_is_not_held_on_a_maintenance_crew_it_does_not_use(conn, report_type):
    """Tour E, E2: Dispatch now (to a field operator) read "not ready: Crew: Mechanical maintenance crew (MECH): 8 of 6
    booked today" on simple looks (1203, 1233, 1215, 1216), so Escalate was recommended. A look is the field
    operator's: the fitters' crew is not checked for it, and sending one books none of it."""
    from fuzer.ops import readiness, schedule

    e = raise_report(conn, "seal vent", "20-K-2300B dry gas seal vent past its alarm", ["tag:20-K-2300B"])
    subjects = list(conn.execute("select subjects from exception_record where id = %s", (e["id"],)).fetchone()["subjects"])
    centers = [c["label"] for c in readiness.crew(conn, subjects)["centers"]]
    assert centers, "the compressor's work orders name a work center"
    schedule.set_resource(conn, "FULL", "planner", name="Fitters", kind="crew", capacity=1, work_center=centers[0])
    start = datetime.now(UTC) - timedelta(hours=1)
    job = plan.propose(conn, "maintenance", "Seal change elsewhere", "planner", start, start + timedelta(hours=8),
                       status="scheduled")
    plan.book(conn, job["id"], "planner", "FULL", 1)
    conn.commit()
    try:
        assert not readiness.crew(conn, subjects, e["id"])["ready"]  # the crew is full today
        out = options.for_exception(conn, e["id"])
        d = by_key(out)["dispatch"]
        assert not any(b.startswith("Crew") for b in d["blockers"]), d["blockers"]
        assert "Crew" not in out["reason"] and out["recommended"] != "escalate", out["reason"]
        options.choose(conn, e["id"], "riley", "dispatch")
        conn.commit()
        bar = conn.execute("select id from plan_item where exception_id = %s", (e["id"],)).fetchone()
        assert conn.execute("select 1 from plan_demand where item_id = %s", (bar["id"],)).fetchone() is None
    finally:
        conn.rollback()
        conn.execute("delete from plan_resource where code = 'FULL'")
        conn.commit()


def test_a_message_about_a_tag_the_field_has_a_case_on_links_it_and_is_no_clash(conn, report_type):
    """Tour E, E14: a message repeating a fault already with the field (1204 on 25-XV-4021) showed a simultaneous
    operations clash and recommended Escalate. The field is already on it: Options says so and links that case."""
    first = raise_report(conn, "xv flicker", "25-XV-4021 position indicator flickers", ["tag:25-XV-4021"])
    options.choose(conn, first["id"], "riley", "dispatch")  # to the operator queue: nobody on site yet
    conn.commit()
    again = raise_report(conn, "xv flicker 2", "25-XV-4021 position indicator flickers between open and closed",
                         ["tag:25-XV-4021"])
    message(conn, again["id"], "25-XV-4021 position indicator flickers between open and closed.")
    out = options.for_exception(conn, again["id"])
    held = conn.execute("select item_id from exception_record where id = %s", (first["id"],)).fetchone()["item_id"]
    assert out["field_case"] == {"exception": first["id"], "item_id": held,
                                 "title": "25-XV-4021 position indicator flickers"}, out["field_case"]
    d = by_key(out)["dispatch"]
    assert d["clashes"] == [] and d["ready"] is True, d
    assert out["recommended"] != "escalate", out["reason"]


def test_a_case_never_clashes_with_itself_or_the_visit_it_rides_along_with(conn, report_type):
    """Tour E, D16: 1168's ride along read "clash Sam is also booked on “30-V-2001 level gauge glass is fogged inside”"
    (its own bar), and on Plan the visit it rode along with showed as its clash, twice."""
    e = raise_report(conn, "fogged", "20-TT-2250B local display fogged inside", ["tag:20-TT-2250B"])
    start = (datetime.now(UTC) + timedelta(days=2)).replace(microsecond=0)
    v = plan.propose(conn, "maintenance", "Clean 20-E-2250B", "planner", start, start + timedelta(hours=8),
                     refs=["tag:20-E-2250B"], status="scheduled", crew="sam")
    plan.plan_exception(conn, e["id"], "planner", start, start + timedelta(hours=4), crew="sam")  # its own bar, sam's
    conn.commit()
    w = by_key(options.for_exception(conn, e["id"]))["window"]
    assert w["available"] and w["plan_item"] == v["id"], w
    assert not any("fogged" in c for c in w["clashes"]), w["clashes"]
    options.choose(conn, e["id"], "riley", "window")
    conn.commit()
    bar = conn.execute("select * from plan_item where exception_id = %s and status = 'scheduled'", (e["id"],)).fetchone()
    assert bar["rides_with"] == v["id"]
    rows = {i["id"]: i for i in plan.items(conn, start - timedelta(days=1), start + timedelta(days=1))}
    assert not [c for c in rows[bar["id"]]["clashes"] if c["with"] == v["id"]], rows[bar["id"]]["clashes"]
    assert not [c for c in rows[v["id"]]["clashes"] if c["with"] == bar["id"]], rows[v["id"]]["clashes"]
    clash = next(p for p in plan.prerequisites(conn, bar["id"])["prerequisites"] if p["kind"] == "clash")
    assert clash["satisfied"], clash


def _api(conn):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from fuzer.api import ops as ops_api
    from fuzer.api import workflow as workflow_api

    app = FastAPI()
    app.include_router(ops_api.router)
    app.include_router(workflow_api.router)
    app.dependency_overrides[ops_api.get_conn] = lambda: conn
    return TestClient(app)


def _waiting_on(item: dict) -> list[tuple]:
    return [(s["name"], s["role"], s["assignee"]) for p in item["processes"] for s in p["open"] if s["kind"] == "user"]


def test_an_action_answers_with_the_case_as_it_left_it(conn, report_type):
    """#1403 (B-N15): after Choose who, Send to someone else and Dispatch the case still said "With ops lead queue"
    until a reload. The action's answer carries the case, which the page shows with the confirmation."""
    from fuzer.core import exceptions as port

    e = port.raise_exception(conn, "walkdown_check", "answer 1", "Loose guard on 20-TT-2250B", "olga",
                             refs=["tag:20-TT-2250B"], priority=0.3, role="role:ops_lead")
    conn.commit()
    client = _api(conn)
    before = client.get(f"/work/items/{e['item_id']}").json()
    assert [(r, a) for _, r, a in _waiting_on(before)] == [("ops_lead", None)], _waiting_on(before)
    r = client.post(f"/exceptions/{e['id']}/options/choose", json={"by": "riley", "option": "dispatch", "to": "sam"})
    assert r.status_code == 200, r.text
    now = r.json()["item"]
    assert now["id"] == e["item_id"] and _waiting_on(now) == _waiting_on(client.get(f"/work/items/{e['item_id']}").json())
    assert [a for _, _, a in _waiting_on(now)] == ["sam"], _waiting_on(now)


def test_send_to_someone_else_sends_a_case_waiting_at_to_dispatch(conn, report_type):
    """#1403 (E5): Send to someone else on message case 1203 set the case's queue only. It stayed at To dispatch with
    "No step is open" and its options, and nothing said who had it. It goes out as the event's dispatch now: a step in
    the planner's queue, off To dispatch."""
    from fuzer.core import work
    from fuzer.ops import routing

    work.add_person(conn, "pat", ["maintenance_planner"], "test")
    e = raise_report(conn, "puddle", "20-TT-2250B lube oil console has a small oil puddle", ["tag:20-TT-2250B"])
    message(conn, e["id"], "Small oil puddle under the filter of the lube oil console by 20-TT-2250B")
    item = conn.execute("select item_id from exception_record where id = %s", (e["id"],)).fetchone()["item_id"]
    assert routing.waiting_case(conn, item) and options.for_case(conn, item)["stage"] == "dispatch"
    conn.commit()
    r = _api(conn).post(f"/work/items/{item}/reassign", json={"by": "riley", "to": "role:maintenance_planner",
                                                             "reason": "planner to book it"})
    assert r.status_code == 200, r.text
    assert _waiting_on(r.json()["item"]) == [("Work the case", "maintenance_planner", None)], r.json()["item"]
    assert not routing.waiting_case(conn, item)
    assert options.for_case(conn, item)["stage"] == "desk"
    sent = conn.execute("select data->>'reason' as r from work_event where item_id = %s and kind = 'handed_off' "
                        "order by id desc limit 1", (item,)).fetchone()["r"]
    assert sent == "planner to book it"
    # a case already sent is handed on as before
    r = _api(conn).post(f"/work/items/{item}/reassign", json={"by": "riley", "to": "pat"})
    assert r.status_code == 200 and [a for _, _, a in _waiting_on(r.json()["item"])] == ["pat"], r.text


def _brief(conn, item_id: int, proposal: str) -> None:
    """A specialist brief on the case, as agents.brief keeps it."""
    from psycopg.types.json import Jsonb

    conn.execute("insert into work_event (item_id, kind, actor, element, data) values (%s, 'agent_result', "
                 "'agent:rotating', 'brief', %s)",
                 (item_id, Jsonb({"step": "brief", "data": {"brief": {"brief": {"proposal": {
                     "disposition": proposal, "confidence": 0.6, "why": "surge margin held"}}}}})))
    conn.commit()


def test_a_brief_that_says_keep_on_watch_is_what_options_recommend(conn, report_type):
    """Tour F, F3: 550's brief proposed "Keep on watch" (low risk, margin held), and Options said "Dispatch now …
    waiting leaves the risk high"; 436's brief proposed keeping it on watch and planning the inspection, and Options
    recommended a ride-along. Options follow the brief, with a Keep on watch option."""
    e = raise_report(conn, "anti-surge", "20-K-2300B to watch: recycling on its anti-surge valve", ["tag:20-K-2300B"])
    item = conn.execute("select item_id from exception_record where id = %s", (e["id"],)).fetchone()["item_id"]
    assert "watch" not in by_key(options.for_exception(conn, e["id"]))  # no brief: nothing proposes watching
    _brief(conn, item, "Keep on watch. Refer Train A/B/C load sharing to operations.")
    out = options.for_exception(conn, e["id"])
    k = by_key(out)["watch"]
    assert k["available"] and k["label"] == "Keep on watch" and k["proposed"] is True, k
    assert out["recommended"] == "watch" and out["deciding"] == "brief", out["reason"]
    assert "keeping it on watch" in out["reason"] and "risk high" not in out["reason"], out["reason"]
    chosen = options.choose(conn, e["id"], "riley", "watch")
    conn.commit()
    assert chosen["choice"]["accepted"] is True and chosen["event"]["stage"] != "field", chosen
    assert not conn.execute("select 1 from work_token where item_id = %s and role = 'operator'", (item,)).fetchone()
    # a brief that proposes sending someone keeps the rule's recommendation, with Keep on watch offered beside it
    _brief(conn, item, "Dispatch an operator to check the anti-surge valve positioner.")
    out = options.for_exception(conn, e["id"])
    assert by_key(out)["watch"]["proposed"] is False and out["recommended"] != "watch", out["reason"]


def test_a_leaking_cylinder_valve_is_kept_on_watch_as_the_brief_proposes(conn, report_type):
    """Tour G (F3): Harrier 325, "G1-K-7001 to watch: a leaking cylinder valve", read as a safety report (its title
    says "leaking"), so Shelve said "a safety report can't be shelved" and Keep on watch was never offered, though the
    brief proposed it. A valve leaking inside the machine lets nothing out."""
    e = raise_report(conn, "valve watch", "20-K-2300A to watch: a leaking cylinder valve", ["tag:20-K-2300A"])
    item = conn.execute("select item_id from exception_record where id = %s", (e["id"],)).fetchone()["item_id"]
    _brief(conn, item, "Keep on watch: trend the cylinder 2 discharge temperature and plan the valve change.")
    out = options.for_exception(conn, e["id"])
    k = by_key(out)["watch"]
    assert k["available"] and k["proposed"] is True, k
    assert by_key(out)["shelve"].get("unavailable") != "a safety report can't be shelved", by_key(out)["shelve"]
    if not out["loss"] or not (out["loss"]["oil_bbld"] or out["loss"]["gas_mscfd"]):
        assert out["recommended"] == "watch", out["reason"]


def test_a_gas_smell_is_never_kept_on_watch(conn, report_type):
    e = raise_report(conn, "gas watch", f"Gas smell at the wellhead of {WELLS[2]}", [f"well:{WELLS[2]}"])
    item = conn.execute("select item_id from exception_record where id = %s", (e["id"],)).fetchone()["item_id"]
    _brief(conn, item, "Keep on watch")
    out = options.for_exception(conn, e["id"])
    assert "watch" not in by_key(out) and out["recommended"] != "watch", out["reason"]


def test_a_ride_along_on_a_work_order_nobody_is_named_on_joins_the_order(conn, report_type):
    """Tour F, F5: a ride-along onto the GT B preventive maintenance visit (1232, an SAP order with no person on it)
    went to the operator queue, due when the visit started; the crew doing the order was never told. It joins the
    order: the maintenance planner is asked to add it for the order's crew before the visit, and the visit on the plan
    says what rides along."""
    from fuzer.ops import schedule

    e = raise_report(conn, "door seal", "20-TT-2250B enclosure door seal torn", ["tag:20-TT-2250B"])
    message(conn, e["id"], "#20-TT-2250B enclosure door seal torn at the bottom hinge")
    start = (datetime.now(UTC) + timedelta(days=2)).replace(microsecond=0)
    v = plan.propose(conn, "maintenance", "Preventive maintenance gas turbine driver", "sap", start,
                     start + timedelta(hours=8), refs=["tag:20-E-2250B"], status="scheduled", source="sap",
                     source_key="4000123")
    schedule.set_resource(conn, "MECHX", "planner", name="Mechanical crew", kind="crew", capacity=6, work_center="MECHX")
    conn.execute("insert into plan_demand (item_id, resource, quantity) values (%s, 'MECHX', 2)", (v["id"],))
    conn.commit()
    try:
        w = by_key(options.for_exception(conn, e["id"]))["window"]
        assert w["available"] and w["plan_item"] == v["id"], w
        assert w["order"] == "SAP order 4000123" and w["operator"] == "role:maintenance_planner", w
        assert w["crew_name"] == "Mechanical crew", w
        out = options.choose(conn, e["id"], "riley", "window")
        conn.commit()
        item = out["event"]["item_id"]
        steps = conn.execute("select role, assignee from work_token where item_id = %s and kind = 'user' and "
                             "state in ('ready', 'waiting')", (item,)).fetchall()
        assert [(s["role"], s["assignee"]) for s in steps] == [("maintenance_planner", None)], steps
        ask = conn.execute("select data->>'reason' as r from work_event where item_id = %s and kind = 'handed_off' "
                           "order by id desc limit 1", (item,)).fetchone()["r"]
        assert ask.startswith("Add to SAP order 4000123 “Preventive maintenance gas turbine driver” for Mechanical "
                              "crew on "), ask
        assert ask.endswith(": #20-TT-2250B enclosure door seal torn at the bottom hinge"), ask
        notes = conn.execute("select notes from plan_item where id = %s", (v["id"],)).fetchone()["notes"]
        assert "Rides along: #20-TT-2250B enclosure door seal torn" in notes, notes
        due = conn.execute("select due from work_item where id = %s", (item,)).fetchone()["due"]
        assert due == start + timedelta(hours=8), due  # by the visit's end (tour G3)
        # tour I, I3: with the planner adding it to the order, the choice is made: no Options left recommending it
        after = options.for_exception(conn, e["id"])
        assert after["applies"] is False and after["why_not"].startswith("it is on the plan for "), after
    finally:
        conn.rollback()
        conn.execute("delete from plan_resource where code = 'MECHX'")
        conn.commit()


def test_a_ride_along_goes_only_on_a_visit_whose_crew_does_its_trade(conn, report_type):
    """Tour I, I7: a gauge ask (20-PT-2101B) rode along on a "Mechanical fitters" seal repair order. A visit done by
    its crew takes an ask its crew can do: the instrument crew's later visit, or none."""
    from fuzer.ops import schedule

    e = raise_report(conn, "gauge fogged", "20-TT-2250B local gauge fogged, can't read it", ["tag:20-TT-2250B"])
    start = (datetime.now(UTC) + timedelta(days=2)).replace(microsecond=0)
    seal = plan.propose(conn, "maintenance", "Repair seal on 20-E-2250B", "sap", start, start + timedelta(hours=8),
                        refs=["tag:20-E-2250B"], status="scheduled", source="sap", source_key="4000131")
    schedule.set_resource(conn, "MECHY", "planner", name="Mechanical fitters", kind="crew", capacity=6,
                          work_center="MECHY")
    schedule.set_resource(conn, "INSTY", "planner", name="Instrument technicians", kind="crew", capacity=2,
                          work_center="INSTY")
    conn.execute("insert into plan_demand (item_id, resource, quantity) values (%s, 'MECHY', 2)", (seal["id"],))
    conn.commit()
    try:
        w = by_key(options.for_exception(conn, e["id"]))["window"]
        assert w["available"] is False, w
        assert w["unavailable"] == "Repair seal on 20-E-2250B: its crew, Mechanical fitters, does no instrument work"
        later = start + timedelta(days=3)
        cal = plan.propose(conn, "maintenance", "Calibrate 20-E-2250B instruments", "sap", later,
                           later + timedelta(hours=8), refs=["tag:20-E-2250B"], status="scheduled", source="sap",
                           source_key="4000132")
        conn.execute("insert into plan_demand (item_id, resource, quantity) values (%s, 'INSTY', 1)", (cal["id"],))
        conn.commit()
        w = by_key(options.for_exception(conn, e["id"]))["window"]
        assert w["available"] and w["plan_item"] == cal["id"] and w["crew_name"] == "Instrument technicians", w
        # a job whose words name no trade goes with the fitters' visit, the first
        other = raise_report(conn, "door", "20-TT-2250B enclosure door hinge loose", ["tag:20-TT-2250B"])
        assert by_key(options.for_exception(conn, other["id"]))["window"]["plan_item"] == seal["id"]
    finally:
        conn.rollback()
        conn.execute("delete from plan_resource where code in ('MECHY', 'INSTY')")
        conn.commit()


def test_a_ride_along_after_the_type_wants_it_done_is_not_offered(conn, report_type):
    """Tour I, I7: a visit three weeks out is no ride-along for work its type wants sooner (an SAP priority's hours)."""
    from fuzer.core.exceptions import TYPES, ExceptionType

    TYPES["walkdown_check"] = ExceptionType("walkdown_check", "Walkdown check", audience=("ioc", "field"),
                                            joins=False, due_hours="1:24,2:72")
    try:
        e = conn.execute("update exception_record set evidence = evidence || '{\"priority\": \"2\"}' "
                         "where id = %s returning id",
                         (raise_report(conn, "rusty", "20-TT-2250B bracket rusty", ["tag:20-TT-2250B"])["id"],)
                         ).fetchone()
        start = (datetime.now(UTC) + timedelta(days=20)).replace(microsecond=0)
        plan.propose(conn, "maintenance", "Clean 20-E-2250B", "planner", start, start + timedelta(hours=8),
                     refs=["tag:20-E-2250B"], status="scheduled", crew="sam")
        conn.commit()
        w = by_key(options.for_exception(conn, e["id"]))["window"]
        assert w["available"] is False and w["unavailable"].startswith("the next visit, "), w
        assert "is after it is due" in w["unavailable"], w
    finally:
        TYPES["walkdown_check"] = ExceptionType("walkdown_check", "Walkdown check", audience=("ioc", "field"),
                                                joins=False)


def test_a_ride_along_on_a_visit_under_way_is_due_at_its_end(conn, report_type):
    """Tour G3: 1680 rode along with the crude cooler PM, already under way, and was "overdue 1 min", then escalated:
    it was due when the visit started, which was now. It is due when the visit ends."""
    e = raise_report(conn, "cooler ride", "20-TT-2250B junction box lid missing", ["tag:20-TT-2250B"])
    now = datetime.now(UTC).replace(microsecond=0)
    v = plan.propose(conn, "maintenance", "Preventive maintenance cooler fan", "sap", now - timedelta(hours=2),
                     now + timedelta(hours=30), refs=["tag:20-E-2250B"], status="in_progress", source="sap",
                     source_key="4000124")
    conn.commit()
    try:
        w = by_key(options.for_exception(conn, e["id"]))["window"]
        assert w["available"] and w["plan_item"] == v["id"] and w["order"] == "SAP order 4000124", w
        item = options.choose(conn, e["id"], "riley", "window")["event"]["item_id"]
        conn.commit()
        due = conn.execute("select due from work_item where id = %s", (item,)).fetchone()["due"]
        assert due == now + timedelta(hours=30), due
    finally:
        conn.rollback()
        conn.execute("update plan_item set status = 'cancelled' where id = %s or exception_id = %s", (v["id"], e["id"]))
        conn.commit()


def test_add_to_that_job_joins_the_case_the_field_already_has(conn, report_type):
    """Tour F, F6: 1253 said "The field already has a case on it" and offered no way to add to that job. The event
    joins that case: the field reads it there, and the case it had is merged away."""
    first = raise_report(conn, "xv join", "25-XV-4022 position indicator flickers", ["tag:25-XV-4021"])
    options.choose(conn, first["id"], "riley", "dispatch", to="sam")
    conn.commit()
    again = raise_report(conn, "xv join 2", "25-XV-4022 flickers between open and closed", ["tag:25-XV-4021"])
    old = conn.execute("select item_id from exception_record where id = %s", (again["id"],)).fetchone()["item_id"]
    out = options.for_exception(conn, again["id"])
    assert out["field_case"]["exception"] == first["id"], out["field_case"]
    r = _api(conn).post(f"/exceptions/{again['id']}/join", json={"into": first["id"], "by": "riley"})
    assert r.status_code == 200, r.text
    held = conn.execute("select item_id from exception_record where id = %s", (first["id"],)).fetchone()["item_id"]
    assert r.json()["event"]["joined_to"] == first["id"] and r.json()["item"]["id"] == held, r.json()
    assert conn.execute("select state from work_item where id = %s", (old,)).fetchone()["state"] == "cancelled"
    job = next(j for j in ex.field_jobs(conn, "sam") if j["item_id"] == held)
    assert again["id"] in {s["id"] for s in job["sources"]}, job["sources"]
    # tour G17: the field is asked about the report added too, and the history says what it reported
    assert job["sent"]["reason"].endswith("Also reported: 25-XV-4022 flickers between open and closed."), job["sent"]
    said = [r["t"] for r in conn.execute("select data->>'text' as t from work_event where item_id = %s and "
                                         "kind = 'commented'", (held,))]
    assert any(t.startswith("Merged in: 25-XV-4022 flickers between open and closed") for t in said), said


def test_a_desk_case_on_the_same_asset_does_not_hold_a_dispatch(conn, report_type):
    """#1408 (tour F2): gas smell 1268 "can't go now" because desk case 1169, in the engineer queue with nobody in the
    field, was on the same vessel; Escalate was recommended and Shelve offered. Only work in the field counts."""
    desk = raise_report(conn, "desk on xv", "25-XV-4021 stroke time trending up", ["tag:25-XV-4021"])
    options.choose(conn, desk["id"], "riley", "escalate")  # sent to the engineer: a desk case
    conn.commit()
    gas = raise_report(conn, "gas on xv", "Gas smell at 25-XV-4021", ["tag:25-XV-4021"])
    out = options.for_exception(conn, gas["id"])
    d = by_key(out)["dispatch"]
    assert d["clashes"] == [] and out["field_case"] is None, (d, out["field_case"])
    assert out["recommended"] == "dispatch", out["reason"]
    assert by_key(out)["shelve"]["available"] is False


def test_an_operator_holding_several_looks_is_no_clash_and_one_case_never_clashes_with_itself(conn, report_type):
    """#1408 (tour D16): 14 of 21 Plan items showed a clash, mostly an operator holding two or three looks, and 1168
    clashed with itself. A person on two maintenance jobs at once is still a clash."""
    start = (datetime.now(UTC) + timedelta(days=3)).replace(microsecond=0)
    looks = [raise_report(conn, f"look {i}", f"20-TT-225{i}B local display fogged", [f"tag:20-TT-225{i}B"])
             for i in (0, 1, 2)]
    bars = [plan.plan_exception(conn, e["id"], "planner", start, start + timedelta(hours=4), crew="sam")
            for e in looks]
    again = plan.plan_exception(conn, looks[0]["id"], "planner", start + timedelta(hours=1),
                                start + timedelta(hours=5), crew="sam")  # a second bar of the same case
    jobs = [plan.propose(conn, "maintenance", f"Seal change {x}", "planner", start, start + timedelta(hours=8),
                         status="scheduled", crew="sam") for x in "AB"]
    conn.commit()
    rows = {i["id"]: i for i in plan.items(conn, start - timedelta(days=1), start + timedelta(days=1))}
    for b in [*bars, again]:
        mine = [c for c in rows[b["id"]]["clashes"] if c["with"] in {x["id"] for x in [*bars, again]}]
        assert mine == [], mine
    assert [c["kind"] for c in rows[jobs[0]["id"]]["clashes"] if c["with"] == jobs[1]["id"]] == ["crew"]
    clash = next(p for p in plan.prerequisites(conn, bars[1]["id"])["prerequisites"] if p["kind"] == "clash")
    assert not [d for d in clash["detail"] if "fogged" in d], clash


def test_a_visit_waiting_on_parts_is_not_ready_and_its_ride_alongs_are_one_trip(conn, report_type):
    """Tour G, G14: the crude cooler PM was "Not ready: spares due 14 Dec" on Plan, yet a ride-along onto it read
    ready; and three ride-alongs onto it drew "3 with a clash" against each other, while readiness said no clash.
    Tour H, H14: ride-alongs were still accepted onto it: a visit waiting on its parts takes nothing along."""
    from psycopg.types.json import Jsonb

    po = conn.execute("select fuzer_id from entity_label where label = '4500000010'").fetchone()["fuzer_id"]
    was = conn.execute("select value from golden where fuzer_id = %s and field = 'delivery_date'", (po,)).fetchone()
    due = (datetime.now(UTC) + timedelta(days=30)).date().isoformat()  # after the visit, whenever the test runs
    conn.execute("update golden set value = to_jsonb(%s::text) where fuzer_id = %s and field = 'delivery_date'", (due, po))
    start = (datetime.now(UTC) + timedelta(days=2)).replace(microsecond=0)
    v = plan.propose(conn, "maintenance", "Preventive maintenance crude cooler", "sap", start,
                     start + timedelta(hours=8), refs=["tag:10-E-3001"], status="scheduled", source="sap",
                     source_key="50000292")
    conn.commit()
    try:
        one = raise_report(conn, "cooler a", "10-E-3001 bolt missing on the channel cover", ["tag:10-E-3001"])
        two = raise_report(conn, "cooler b", "10-E-3001 paint blistered on the shell", ["tag:10-E-3001"])
        # tour H, H14: a visit held by its own parts won't go on its day, so nothing is taken along with it
        w = by_key(options.for_exception(conn, one["id"]))["window"]
        assert not w["available"], w
        assert w["unavailable"].startswith("Preventive maintenance crude cooler waits on parts: Bearing set, Kelvion "
                                           "KEL-600"), w
        with pytest.raises(options.OptionsError, match="Ride along with the next visit is not open: Preventive"):
            options.choose(conn, one["id"], "riley", "window")
        conn.rollback()
        # the parts come before the visit: it goes, and what rides along with it is one trip
        soon = (datetime.now(UTC) + timedelta(days=1)).date().isoformat()
        conn.execute("update golden set value = to_jsonb(%s::text) where fuzer_id = %s and field = 'delivery_date'",
                     (soon, po))
        conn.commit()
        w = by_key(options.for_exception(conn, one["id"]))["window"]
        assert w["available"] and w["plan_item"] == v["id"], w
        for e in (one, two):
            options.choose(conn, e["id"], "riley", "window")
            conn.commit()
        bars = conn.execute("select id from plan_item where exception_id = any(%s) and status = 'scheduled'",
                            ([one["id"], two["id"]],)).fetchall()
        assert len(bars) == 2
        rows = {i["id"]: i for i in plan.items(conn, start - timedelta(days=1), start + timedelta(days=1))}
        for b in bars:
            assert rows[b["id"]]["rides_with"] == v["id"]
            assert not [c for c in rows[b["id"]]["clashes"] if c["kind"] != "bundle"], rows[b["id"]]["clashes"]
        assert not [c for c in rows[v["id"]]["clashes"] if c["kind"] != "bundle"], rows[v["id"]]["clashes"]
    finally:
        conn.rollback()
        conn.execute("update golden set value = %s where fuzer_id = %s and field = 'delivery_date'",
                     (Jsonb(was["value"]), po))
        conn.commit()


def test_tour_h_another_cases_look_is_no_visit_and_the_briefs_proposal_is_offered(conn, report_type):
    """Tour H (H4): compressor trip 1393 recommended "Ride along with the next visit: Local display on 20-ZT-2305A
    reads higher than the DCS", another field report's bar on the plan, and its brief proposed "Restart after checks",
    which no option offered. Only planned jobs are visits; Dispatch now asks for what the brief proposes."""
    other = raise_report(conn, "display", "Local display on 20-TT-2250B reads higher than the DCS", ["tag:20-TT-2250B"])
    start = datetime.now(UTC) + timedelta(hours=1)
    plan.propose(conn, plan.LOOK, "Local display on 20-TT-2250B reads higher than the DCS", "ioc", start,
                 start + timedelta(hours=4), refs=["tag:20-TT-2250B"], status="scheduled", crew="role:operator",
                 exception_id=other["id"])
    conn.commit()
    e = raise_report(conn, "seal", "20-TT-2250B enclosure door seal torn", ["tag:20-TT-2250B"])
    out = options.for_exception(conn, e["id"])
    assert by_key(out)["window"]["available"] is False, by_key(out)["window"]

    item = conn.execute("select item_id from exception_record where id = %s", (e["id"],)).fetchone()["item_id"]
    _brief(conn, item, "Restart after checks; reliability to review")
    out = options.for_exception(conn, e["id"])
    d = by_key(out)["dispatch"]
    assert d["proposal"] == "Restart after checks; reliability to review"
    assert d["detail"] == "to a field operator: restart after checks; reliability to review", d["detail"]
    if out["recommended"] == "dispatch":
        assert "specialist brief proposes “Restart after checks; reliability to review”" in out["reason"], out["reason"]
    assert options._ask(conn, e["id"]) == "Restart after checks; reliability to review"


def test_a_pump_off_the_flow_network_carries_its_share_of_its_system_not_every_well_behind_it(conn, report_type):
    """Tour I, H14: Options for 10-P-1001B said "the 174 wells behind 10-P-1001B": the pump is not on the flow network,
    so it stood for its whole system, all of it, though pumps A and C carry the same oil. It now names the flow units it
    is part of and takes one pump's share of the three."""
    pump = raise_report(conn, "pump b", "Oil export pump B sounds rough", ["tag:10-P-1001B"])
    cooler = raise_report(conn, "cooler", "Crude cooler 10-E-3001 cladding loose", ["tag:10-E-3001"])
    p, k = (options.for_exception(conn, e["id"])["if_it_trips"] for e in (pump, cooler))
    assert "behind 10-P-1001B" not in p["basis"] and "the flow units 10-P-1001B is part of" in p["basis"], p["basis"]
    assert p["basis"].endswith("its share of 3 in parallel, if it trips"), p["basis"]
    assert abs(p["oil_bbld"] * 3 - k["oil_bbld"]) <= 1, (p, k)
    assert "behind 10-E-3001" not in k["basis"] and "in parallel" not in k["basis"], k["basis"]


def test_a_field_look_on_the_asset_of_planned_work_is_no_clash_and_a_failed_check_reads_clash(conn, report_type):
    """Tour I, I9: the crude cooler PM read "✗ No clash: at the same time as “10-E-3001 insulation cladding loose”" and
    Plan's "9 with a clash" counted field looks sent to an operator as clashes with the work on the same asset. A look
    needs no isolation and no crew: it clashes with no job. Two jobs on one asset still do, and the line reads Clash."""
    start = (datetime.now(UTC) + timedelta(days=4)).replace(microsecond=0)
    e = raise_report(conn, "cladding", "20-TT-2250B cladding loose", ["tag:20-TT-2250B"])
    look = plan.plan_exception(conn, e["id"], "planner", start, start + timedelta(hours=4), crew="morgan")
    pm = plan.propose(conn, "maintenance", "PM on 20-TT-2250B", "planner", start, start + timedelta(hours=8),
                      refs=["tag:20-TT-2250B"], status="scheduled", crew="role:planner")
    conn.commit()
    rows = {i["id"]: i for i in plan.items(conn, start - timedelta(days=1), start + timedelta(days=1))}
    assert not [c for c in rows[pm["id"]]["clashes"] if c["with"] == look["id"]], rows[pm["id"]]["clashes"]
    assert not [c for c in rows[look["id"]]["clashes"] if c["with"] == pm["id"]], rows[look["id"]]["clashes"]
    clash = next(p for p in plan.prerequisites(conn, pm["id"])["prerequisites"] if p["kind"] == "clash")
    assert not [d for d in clash["detail"] if "cladding" in d] and clash["label"] == "No clash"
    other = plan.propose(conn, "maintenance", "Recalibrate 20-TT-2250B", "planner", start, start + timedelta(hours=2),
                         refs=["tag:20-TT-2250B"], status="scheduled", crew="kai")
    conn.commit()
    clash = next(p for p in plan.prerequisites(conn, pm["id"])["prerequisites"] if p["kind"] == "clash")
    assert not clash["satisfied"] and clash["label"] == "Clash", clash
    assert any("Recalibrate 20-TT-2250B" in d for d in clash["detail"]), clash
    for x in (pm, other):
        plan.update(conn, x["id"], "planner", status="cancelled")
    conn.commit()


def test_options_go_once_a_step_past_the_choice_is_open(conn, report_type):
    """Tour I, I3: 1594 recommended Dispatch now while its open step was Approve proposed action. A case at a desk
    with a step open that is not where its dispatch is decided has no options; the queue's own step keeps them."""
    from fuzer.core import work

    e = raise_report(conn, "past choice", "20-TT-2250B cable tray loose", ["tag:20-TT-2250B"])
    options.choose(conn, e["id"], "riley", "escalate")  # the engineer's Work the case: still the choice
    conn.commit()
    item = conn.execute("select item_id from exception_record where id = %s", (e["id"],)).fetchone()["item_id"]
    assert work.steps_past_dispatch(conn, item) == []
    assert options.for_exception(conn, e["id"])["applies"] is True
    options.choose(conn, e["id"], "riley", "dispatch", to="sam")  # the Field check, handed on to a desk
    work.reassign(conn, item, "riley", "role:ops_lead", "back to the desk to arrange")
    conn.commit()
    assert work.steps_past_dispatch(conn, item) == ["Field check"]
    out = options.for_exception(conn, e["id"])
    assert out["applies"] is False and out["why_not"] == "its step “Field check” is open", out

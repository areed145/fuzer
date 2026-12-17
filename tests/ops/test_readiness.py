"""Ready to dispatch (P5.5, #680): a job's spares from its equipment's BOM, stock and purchase orders, and its crew
from the work center its work orders name, and its permits to work, on Kestrel and Ocant, read from the records and never from the equipment
type."""

from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest
from psycopg.conninfo import make_conninfo
from psycopg.types.json import Jsonb

from fuzer.core import bundles, db, projects, settings
from fuzer.core import pack as packs
from fuzer.ops import readiness

KESTREL = Path(__file__).resolve().parents[2] / "fakeplant" / "bundles" / "kestrel"
NAME = "kestrel_readiness"


@pytest.fixture(scope="module")
def kestrel():
    from fuzer.ops import pipeline
    from fuzer.sources import ingest
    from fuzer.workflow import engine

    mp = pytest.MonkeyPatch()
    with db.connect(autocommit=True, url=make_conninfo(db.database_url(), dbname="postgres")) as a:
        a.execute(f'drop database if exists "{NAME}" with (force)')
        a.execute(f'create database "{NAME}"')
    url = make_conninfo(db.database_url(), dbname=NAME)
    mp.setenv("FUZER_DATABASE_URL", url)
    mp.delenv("FUZER_PROJECT", raising=False)
    packs.clear_cache()
    settings._cache.clear()
    settings._first.clear()
    with db.connect(url=url) as conn:
        db.init_schema(conn)
        first = bundles.init(conn, KESTREL, by="test")
        mp.setenv("FUZER_DATA_DIR", str(first["data"]))
        pack = packs.current_pack(conn)
        ingest.ingest(conn, Path(first["data"]))
        pipeline.rebuild(conn, pack)
        engine.load_defaults(conn)
        conn.commit()
        yield conn, pack
    mp.undo()
    packs.clear_cache()
    settings._cache.clear()
    settings._first.clear()


def reserve(conn, order: str, parts: dict[str, int]) -> str:
    """Parts reserved on SAP order `order` (SAP RESB, as `sap_reservation` maps it): its fuzer id."""
    wo = conn.execute("select fuzer_id from entity_key where kind = 'work_order' and key = %s", (order,)).fetchone()
    for label, quantity in parts.items():
        mat = conn.execute("select fuzer_id from entity_label where label = %s", (label,)).fetchone()["fuzer_id"]
        conn.execute("insert into edge (src, rel, dst, sources, confidence, props) values (%s, 'reserves', %s, "
                     "'{sap}', 1, %s) on conflict do nothing",
                     (wo["fuzer_id"], mat, Jsonb({"quantity": quantity, "status": "open"})))
    return wo["fuzer_id"]


def on_order(conn, e: int, order: str) -> None:
    """Job `e` is done under SAP order `order`: the order's plan item (as plan.sync_work_orders makes it) works it."""
    conn.execute("insert into plan_item (kind, title, source, source_key, start_at, end_at, exception_id, created_by, "
                 "updated_by) values ('maintenance', %s, 'sap', %s, now() + interval '60 days', "
                 "now() + interval '61 days', %s, 'sap', 'sap') on conflict (source, source_key) "
                 "where source_key is not null do update set exception_id = excluded.exception_id",
                 (f"Order {order}", order, e))


def test_a_compressor_short_of_valves_waits_on_its_order_and_its_packing_has_none(kestrel, client):
    from fuzer.graph import queries

    conn, pack = kestrel
    k2001 = queries.resolve_ref(conn, pack, "B1-K-2001")
    reserve(conn, "40007010", {"MAT-K2001-VLV": 4, "MAT-K2001-RNG": 8, "MAT-K2001-PKG": 2})  # the overhaul's parts
    e = job(conn, "K-2001 overhaul", k2001)
    on_order(conn, e, "40007010")
    out = readiness.check(conn, [k2001], e)
    assert out["ready"] is False
    spares = out["checks"][1]
    valves = next(p for p in spares["parts"] if p["label"] == "MAT-K2001-VLV")
    assert (valves["needed"], valves["stock"], valves["short"]) == (4, 2, 2)
    today = datetime.now(ZoneInfo(projects.config(conn, "kestrel")["timezone"])).date()  # the plant's date (#882)
    assert valves["orders"] == [{"po": "4500007101", "quantity": 2, "due": (today + timedelta(days=3)).isoformat()}]
    rings = next(p for p in spares["parts"] if p["label"] == "MAT-K2001-RNG")
    assert rings["short"] == 0  # 8 in stock, 8 needed
    assert any("Compressor valve assembly" in b and "on order (4500007101)" in b for b in out["blockers"])
    assert any("Rod packing set" in b and "nothing on order" in b for b in out["blockers"])
    assert len(spares["parts"]) == 3
    # the plan item doing the order reads the same parts
    item = conn.execute("select id from plan_item where source = 'sap' and source_key = '40007010'").fetchone()["id"]
    assert readiness.check(conn, [k2001], plan_item=item)["checks"][1]["parts"] == spares["parts"]


def test_a_job_with_no_order_has_no_parts_to_wait_on_whatever_its_equipment_holds(kestrel, client):
    """#1391: a look at the compressor listed its BOM's valve assembly short and held the job; only the parts on the
    job's own order count, and a job with none has no parts to check."""
    from fuzer.graph import queries

    conn, pack = kestrel
    k2001 = queries.resolve_ref(conn, pack, "B1-K-2001")  # its BOM: valves short, packing none in stock
    out = readiness.check(conn, [k2001], job(conn, "K-2001 noise", k2001))
    spares = out["checks"][1]
    assert spares["ready"] and spares["checked"] is False and spares["parts"] == []
    assert spares["note"] == "No work order on this job, so no parts to check."
    assert not any(b.startswith("Spares:") for b in out["blockers"])
    assert [c["check"] for c in out["checks"]] == ["field", "spares", "crew", "permits", "simops", "moc"]
    rings = reserve(conn, "40007007", {"MAT-K2001-RNG": 8})  # 8 in stock
    assert readiness.spares(conn, [rings])["ready"] is True
    assert readiness.check(conn, ["fz-nothing-here"])["ready"] is True


@pytest.fixture(autouse=True)
def fresh(request):
    """Each test starts with nothing in the field or on the plan (tests run in random order)."""
    yield
    if "kestrel" in request.fixturenames:
        conn = request.getfixturevalue("kestrel")[0]
        conn.rollback()
        conn.execute("update exception_record set state = 'closed' where state = 'open'")
        conn.execute("update plan_item set status = 'cancelled' where status in ('proposed', 'scheduled', 'in_progress')")
        conn.commit()


@pytest.fixture
def client(kestrel, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from fuzer.api import ops as ops_api
    from fuzer.core.exceptions import TYPES, ExceptionType

    monkeypatch.setitem(TYPES, "walkdown_check", ExceptionType("walkdown_check", "Walkdown check",
                                                               audience=("ioc", "field")))
    app = FastAPI()
    app.include_router(ops_api.router)
    app.dependency_overrides[ops_api.get_conn] = lambda: kestrel[0]
    return TestClient(app)


def job(conn, key: str, subject: str) -> int:
    from fuzer.core.exceptions import raise_exception

    return raise_exception(conn, "walkdown_check", key, f"Look at {key}", "olga", refs=[subject])["id"]


def test_a_blocked_job_goes_only_with_a_reason_and_the_reason_is_on_its_case(kestrel, client):
    from fuzer.core import work
    from fuzer.graph import queries

    conn, pack = kestrel
    work.add_person(conn, "fiona", ["operator"], "test")  # a field operator: her jobs are in the field (#1408)
    reserve(conn, "40007010", {"MAT-K2001-VLV": 4})
    e = job(conn, "K-2001 valves", queries.resolve_ref(conn, pack, "B1-K-2001"))
    on_order(conn, e, "40007010")
    ready = client.get(f"/exceptions/{e}/readiness").json()
    assert ready["ready"] is False and any("on order (4500007101)" in b for b in ready["blockers"])
    r = client.post(f"/exceptions/{e}/dispatch", json={"by": "ioc-ann", "to": "fiona"})
    assert r.status_code == 409 and "Not ready to dispatch: Spares: " in r.text and "Say why" in r.text
    r = client.post(f"/exceptions/{e}/dispatch", json={"by": "ioc-ann", "to": "fiona",
                                                     "override": "inspect only, no parts needed today"})
    assert r.status_code == 200, r.text
    item = r.json()["item_id"]
    said = [c["body"] for c in conn.execute(
        "select data->>'text' as body from work_event where item_id = %s and kind = 'commented'", (item,))]
    assert any(s.startswith("Sent though not ready (Spares: ") and s.endswith("Why: inspect only, no parts needed today")
               for s in said), said
    # the fan is on the same train, whose scrubber trip is bypassed (BYP-KR-031): with the valve job in the field, it
    # waits for a reason too (P3.9 in the SIMOPS check, #707)
    fan = job(conn, "E-2010 belts", queries.resolve_ref(conn, pack, "B1-E-2010"))
    r = client.post(f"/exceptions/{fan}/dispatch", json={"by": "ioc-ann", "to": "fiona"})
    assert r.status_code == 409 and "where a safeguard is bypassed" in r.text and "BYP-KR-031" in r.text
    assert client.post(f"/exceptions/{fan}/dispatch", json={
        "by": "ioc-ann", "to": "fiona", "override": "belts only, valve crew agreed, scrubber level watched"}).status_code == 200


def test_a_job_waits_for_a_free_crew_and_the_blocker_says_how_many_jobs_hold_it(kestrel, client):
    from fuzer.graph import queries

    conn, pack = kestrel
    gen = queries.resolve_ref(conn, pack, "G1-G-7006")  # its work orders go to ELEC, one electrician
    first = job(conn, "G-7006 load test", gen)
    crew = client.get(f"/exceptions/{first}/readiness").json()["checks"][2]
    assert crew["check"] == "crew" and crew["ready"] is True
    [elec] = crew["centers"]
    assert (elec["label"], elec["crew"], elec["busy"]) == ("ELEC", 1, 0)
    assert client.post(f"/exceptions/{first}/dispatch", json={"by": "ioc-ann", "to": "fred"}).status_code == 200
    second = job(conn, "G-7006 batteries", gen)
    out = client.get(f"/exceptions/{second}/readiness").json()
    assert out["ready"] is False
    assert "Crew: Electrical technicians (ELEC): all 1 busy on 1 open job" in \
        out["blockers"]
    assert client.post(f"/exceptions/{second}/dispatch", json={"by": "ioc-ann", "to": "fred"}).status_code == 409
    # readiness is for the send: a look by the operator queue uses no electrician (tour E, E2), and a send to the
    # planner is not held at all, so the dispatch card shows nothing for it
    look = client.get(f"/exceptions/{second}/readiness", params={"to": "role:operator"}).json()
    assert look["ready"] is True and look["holds"] is True and "crew" not in [c["check"] for c in look["checks"]]
    planner = client.get(f"/exceptions/{second}/readiness", params={"to": "role:maintenance_planner"}).json()
    assert planner["ready"] is True and planner["holds"] is False
    # the first one is not held up by itself, and a compressor's mechanical crew (3) still has room
    assert client.get(f"/exceptions/{first}/readiness").json()["checks"][2]["ready"] is True
    k2001 = readiness.crew(conn, [queries.resolve_ref(conn, pack, "B1-K-2001")])
    assert [c["label"] for c in k2001["centers"]] == ["MECH"] and k2001["ready"] is True


def test_a_job_sent_with_a_due_time_is_wanted_back_by_then(kestrel, client):
    """Red team #23: the dispatch says when it is wanted back, and the case's history says it was set."""
    from fuzer.graph import queries

    conn, pack = kestrel
    e = job(conn, "G-7007 meter check", queries.resolve_ref(conn, pack, "G1-G-7007"))
    r = client.post(f"/exceptions/{e}/dispatch", json={"by": "ioc-ann", "to": "fred", "reason": "read the meter",
                                                     "due": "2026-11-12T09:00:00", "override": "fine to go"})
    assert r.status_code == 200, r.text
    changed = conn.execute("select data from work_event where item_id = %s and kind = 'item_changed'",
                           (r.json()["item_id"],)).fetchall()
    assert [c["data"]["due"]["to"][:16] for c in changed] == ["2026-11-12T09:00"]
    assert changed[0]["data"]["reason"] == "wanted back by then when sent"


def test_equipment_no_work_order_names_a_crew_for_is_not_blocked(kestrel):
    out = readiness.crew(kestrel[0], ["fz-nothing-here"])
    assert out["ready"] is True and out["checked"] is False and out["note"].startswith("No work orders")


def test_work_that_needs_a_permit_waits_for_one_in_date_with_its_isolations_in_place(kestrel, client):
    from fuzer.core import settings
    from fuzer.graph import queries

    conn, pack = kestrel
    settings.set(conn, "readiness.permit_types", "upset,iow_breach,walkdown_check", by="test")
    try:
        def permit(tag: str, key: str) -> dict:
            return readiness.permits(conn, [queries.resolve_ref(conn, pack, tag)], job(conn, key, queries.resolve_ref(
                conn, pack, tag)))

        k = permit("B1-K-2001", "K-2001 valves, permit")  # PTW-24101 is issued and in date, one isolation not applied
        assert k["needed"] and not k["ready"] and [p["label"] for p in k["permits"]] == ["PTW-24101"]
        [b] = k["blockers"]
        assert b.startswith("blocked: no valid permit (walkdown_check work on ") and "PTW-24101 isolations not in place" in b
        assert "ISO-24101-3 B1-K-2001 cylinders (planned)" in b and "ISO-24101-1" not in b
        assert permit("G1-G-7006", "G-7006 permit")["ready"]  # issued, in date, breaker locked out and verified
        pump = permit("C1-P-3002B", "P-3002B permit")
        assert not pump["ready"] and "PTW-24102 expired" in pump["blockers"][0]
        fan = permit("B1-E-2010", "E-2010 permit")
        assert not fan["ready"] and fan["blockers"][0].endswith("no permit covers this location")
        sep = permit("A1-V-1001", "V-1001 permit")  # the turnaround's entry permit is only requested
        assert not sep["ready"] and "PTW-24104 requested" in sep["blockers"][0]
        e = job(conn, "K-2001 permit via api", queries.resolve_ref(conn, pack, "B1-K-2001"))
        r = client.post(f"/exceptions/{e}/dispatch", json={"by": "ioc-ann", "to": "fred"})
        assert r.status_code == 409 and "Not ready to dispatch: blocked: no valid permit (walkdown_check" in r.text
    finally:
        settings.reset(conn, "readiness.permit_types", by="test")
    # a work type that needs none still shows the permits, without blocking on them
    out = readiness.permits(conn, [queries.resolve_ref(conn, pack, "B1-K-2001")],
                            job(conn, "K-2001 look only", queries.resolve_ref(conn, pack, "B1-K-2001")))
    assert out["ready"] and not out["needed"] and out["permits"][0]["why_not"].startswith("isolations not in place")


def test_starting_a_job_with_no_valid_permit_is_a_gate_with_its_reason_on_the_case(kestrel, client):
    from fuzer.core import settings
    from fuzer.graph import queries
    from fuzer.ops import exceptions

    conn, pack = kestrel
    settings.set(conn, "readiness.permit_types", "walkdown_check", by="test")
    try:
        e = job(conn, "P-3002B start", queries.resolve_ref(conn, pack, "C1-P-3002B"))  # its permit expired
        why = "no valid permit: PTW-24102 expired, area gas test clear, inspection only"
        assert client.post(f"/exceptions/{e}/dispatch", json={"by": "ioc-ann", "to": "fred", "override": why}).is_success
        [mine] = [j for j in exceptions.field_jobs(conn, "fred") if j["id"] == e]
        assert mine["permit"]["blocked"] and mine["permit"]["blocker"].startswith("blocked: no valid permit")
        assert mine["permit"]["permit"]["label"] == "PTW-24102" and mine["permit"]["permit"]["why_not"] == "expired"
        r = client.post(f"/exceptions/{e}/report", json={"by": "fred", "status": "on_site"})
        assert r.status_code == 400 and "blocked: no valid permit" in r.text and "Say why it starts anyway" in r.text
        from fuzer.core.gates import GateRefused

        with pytest.raises(GateRefused):  # a fixed gate: only a named person starts without a permit
            client.post(f"/exceptions/{e}/report", json={"by": "agent:field", "status": "on_site", "override": "x"})
        conn.rollback()
        r = client.post(f"/exceptions/{e}/report", json={"by": "fred", "status": "on_site",
                                                       "override": "visual check only, nothing opened"})
        assert r.status_code == 200, r.text
        said = [c["body"] for c in conn.execute(
            "select data->>'text' as body from work_event where item_id = %s and kind = 'commented'",
            (r.json()["item_id"],))]
        assert any(s.startswith("Started without a valid permit (blocked: no valid permit") and
                   s.endswith("Why: visual check only, nothing opened") for s in said)
        # with a valid permit and its isolations verified, it just starts
        ok = job(conn, "G-7006 start", queries.resolve_ref(conn, pack, "G1-G-7006"))
        client.post(f"/exceptions/{ok}/dispatch", json={"by": "ioc-ann", "to": "fred", "override": "crew"})
        assert client.post(f"/exceptions/{ok}/report", json={"by": "fred", "status": "on_site"}).status_code == 200
    finally:
        settings.reset(conn, "readiness.permit_types", by="test")


def test_an_operator_takes_a_job_the_ioc_queued_though_it_is_not_ready(kestrel, client):
    """The IOC sent a job short of spares to the operator queue with its reason; an operator taking it from the queue
    is not asked again why it should go: readiness was the sender's call (the persona tour found Take it refused)."""
    from fuzer.core import work
    from fuzer.graph import queries

    conn, pack = kestrel
    work.add_person(conn, "olive", ["operator"], by="test")
    reserve(conn, "40007010", {"MAT-K2001-VLV": 4})
    e = job(conn, "K-2001 queued", queries.resolve_ref(conn, pack, "B1-K-2001"))
    on_order(conn, e, "40007010")
    assert client.get(f"/exceptions/{e}/readiness").json()["ready"] is False
    assert client.post(f"/exceptions/{e}/dispatch", json={"by": "ioc-ann", "to": "role:operator",
                                                        "override": "look only"}).is_success
    r = client.post(f"/exceptions/{e}/dispatch", json={"by": "olive", "to": "olive", "reason": "taken from the queue"})
    assert r.status_code == 200, r.text
    item = r.json()["item_id"]
    held = conn.execute("select assignee from work_token where item_id = %s and kind = 'user' and state in "
                        "('ready', 'waiting')", (item,)).fetchall()
    assert held and all(t["assignee"] == "olive" for t in held), held


def test_hot_work_beside_a_line_break_is_flagged_on_plan_and_at_dispatch(kestrel, client):
    from datetime import UTC, datetime

    from fuzer.graph import queries
    from fuzer.ops import plan

    conn, pack = kestrel
    reboiler, contactor = (queries.resolve_ref(conn, pack, t) for t in ("C1-H-3008", "C1-V-3001"))
    now = datetime.now(UTC)
    burner = plan.propose(conn, "maintenance", "Weld reboiler fire tube support", "planner-pat",
                          now - timedelta(hours=2), now + timedelta(hours=6), refs=[reboiler], status="scheduled")
    manway = plan.propose(conn, "maintenance", "Open contactor manway for tray check", "planner-pat",
                          now - timedelta(hours=1), now + timedelta(hours=5), refs=[contactor], status="scheduled")
    assert burner["area_id"] and burner["area_id"] == manway["area_id"]  # both in the TEG dehydration area
    shown = {i["id"]: i for i in plan.items(conn, subject=None)}
    said = [c["say"] for c in shown[burner["id"]]["clashes"] if c["kind"] == "simops"]
    assert len(said) == 1 and said[0].startswith("Hot work near a line break in ")
    assert "hot work (PTW-24105) for this job and line break (PTW-24106)" in said[0]
    assert [c["with"] for c in shown[manway["id"]]["clashes"] if c["kind"] == "simops"] == [burner["id"]]
    # the IOC sending someone to the reboiler now hears it before they go
    e = job(conn, "Reboiler burner flame-out", reboiler)
    ready = client.get(f"/exceptions/{e}/readiness").json()
    sim = next(c for c in ready["checks"] if c["check"] == "simops")
    # and the reboiler's own bypass (BYP-KR-032) is on the system both jobs share
    assert not sim["ready"] and {c["kind"] for c in sim["conflicts"]} == {"same_asset", "simops", "bypass"}
    assert any("where a safeguard is bypassed" in b and "BYP-KR-032" in b for b in sim["blockers"])
    assert any(b.startswith("Hot work near a line break in ") for b in sim["blockers"])
    assert any("“Weld reboiler fire tube support” is on" in b for b in sim["blockers"])
    r = client.post(f"/exceptions/{e}/dispatch", json={"by": "ioc-ann", "to": "fred"})
    assert r.status_code == 409 and "Simultaneous operations: Hot work near a line break" in r.text


def test_a_job_sent_to_the_field_and_on_the_plan_is_one_clash(kestrel, client):
    """Tour D16: a job in the field that is also a bar on the plan clashed twice, the same line twice on the case."""
    from datetime import UTC, datetime

    from fuzer.core import events
    from fuzer.graph import queries
    from fuzer.ops import plan, simops

    conn, pack = kestrel
    reboiler = queries.resolve_ref(conn, pack, "C1-H-3008")
    first = job(conn, "Reboiler sight glass", reboiler)
    events.publish(conn, "exception.dispatched", f"exception:{first}", {"to": "role:operator"})
    conn.execute("update work_item set role = 'operator' where id = (select item_id from exception_record "
                 "where id = %s)", (first,))  # in the field: the operator queue has it (#1408)
    now = datetime.now(UTC)
    plan.propose(conn, "maintenance", "Look at Reboiler sight glass", "ioc-ann", now - timedelta(hours=1),
                 now + timedelta(hours=4), refs=[reboiler], status="scheduled", exception_id=first)
    out = simops.at_dispatch(conn, [reboiler], job(conn, "Reboiler flame out", reboiler))
    said = out["blockers"]
    # the field has the job on that asset: named once as the field's case, and its bar adds no clash line
    assert len(said) == len(set(said)) and not any("at the same time" in b for b in said), said
    assert [c["exception"] for c in out["field_cases"]] == [first]
    conn.rollback()


def test_a_plan_with_nothing_side_by_side_reads_nothing_more_to_say_so(kestrel):
    """Plan and My work check every plan item for hazards side by side: items apart in time or place cost nothing."""
    from datetime import UTC, datetime

    from fuzer.graph import queries
    from fuzer.ops import plan, simops

    conn, pack = kestrel
    reboiler, contactor = (queries.resolve_ref(conn, pack, t) for t in ("C1-H-3008", "C1-V-3001"))
    now = datetime.now(UTC) + timedelta(days=200)
    plan.propose(conn, "maintenance", "Reboiler burner service", "planner-pat", now, now + timedelta(hours=6),
                 refs=[reboiler], status="scheduled")
    plan.propose(conn, "maintenance", "Contactor tray check", "planner-pat", now + timedelta(days=2),
                 now + timedelta(days=2, hours=6), refs=[contactor], status="scheduled")
    rows = conn.execute("select * from plan_item where start_at >= %s order by start_at, id", (now,)).fetchall()
    assert len(rows) == 2 and rows[0]["area_id"] == rows[1]["area_id"]  # the same area, two days apart
    asked, execute = [], type(conn).execute
    try:
        type(conn).execute = lambda self, *a, **k: asked.append(a[0]) or execute(self, *a, **k)
        assert simops.on_plan(conn, rows) == {}
    finally:
        type(conn).execute = execute
    assert asked == []
    conn.execute("delete from plan_item where id = any(%s)", ([r["id"] for r in rows],))


def test_a_job_handed_over_at_shift_change_stays_with_the_outgoing_operator_until_accepted(kestrel, client):
    from fuzer.graph import queries
    from fuzer.ops import exceptions

    conn, pack = kestrel
    e = job(conn, "K-2001 valve change, shift change", queries.resolve_ref(conn, pack, "B1-K-2001"))
    assert client.post(f"/exceptions/{e}/dispatch", json={"by": "ioc-ann", "to": "fred", "reason": "change the valve",
                                                        "override": "parts on site"}).is_success
    assert client.post(f"/exceptions/{e}/report", json={"by": "fred", "status": "on_site"}).is_success
    r = client.post(f"/exceptions/{e}/handover", json={"by": "gina", "to": "fred", "done": "x", "left": "y"})
    assert r.status_code == 400 and "only whoever has the job" in r.text
    r = client.post(f"/exceptions/{e}/handover", json={"by": "fred", "to": "gina", "done": "isolated and blown down",
                                                     "left": "fit new discharge valve on cylinder 3",
                                                     "unsafe": "cylinder 3 cover is off"})
    assert r.status_code == 200, r.text
    # with gina, at the top, the outgoing note first; still fred's until she accepts it
    [top, *_] = exceptions.field_jobs(conn, "gina")
    assert top["id"] == e and top["handover"]["mine_to_accept"] and top["handover"]["from"] == "fred"
    assert (top["handover"]["done"], top["handover"]["left"], top["handover"]["unsafe"]) == (
        "isolated and blown down", "fit new discharge valve on cylinder 3", "cylinder 3 cover is off")
    assert top["handover"]["permit"]["label"] == "PTW-24101"  # the permit it runs under, as it stood
    [mine] = [j for j in exceptions.field_jobs(conn, "fred") if j["id"] == e]
    assert mine["handover"]["waiting_on"] == "gina" and not mine["queued"]
    # The brief read a page counts from: the same jobs in the same order, without what is looked up per job.
    full, brief = exceptions.field_jobs(conn, "gina"), exceptions.field_jobs(conn, "gina", brief=True)
    assert [(j["id"], j["item_id"], j["queued"], j["label"]) for j in brief] == [
        (j["id"], j["item_id"], j["queued"], j["label"]) for j in full]
    assert brief[0]["handover"]["mine_to_accept"] and "permit" not in brief[0] and "finding" not in brief[0]
    assert len(client.get("/exceptions/field", params={"person": "gina", "brief": True}).json()["jobs"]) == len(full)
    # The full list is looked up for every job at once: the same few queries however many jobs there are.
    asked, run = [], conn.execute
    conn.execute = lambda *a, **k: asked.append(a[0]) or run(*a, **k)
    try:
        assert exceptions.field_jobs(conn, "gina") == full
    finally:
        del conn.execute
    assert len(asked) <= 16, len(asked)
    assert client.post(f"/exceptions/{e}/handover/accept", json={"by": "otto"}).status_code == 400
    accept = {"by": "gina", "client_id": "phone-9"}  # accepted on the phone without signal (P5.17e)
    assert client.post(f"/exceptions/{e}/handover/accept", json=accept).is_success
    assert client.post(f"/exceptions/{e}/handover/accept", json=accept).is_success  # sent again: applied once
    [taken] = [j for j in exceptions.field_jobs(conn, "gina") if j["id"] == e]
    assert taken["handover"] is None and not taken["queued"]
    assert not [j for j in exceptions.field_jobs(conn, "fred") if j["id"] == e]
    item = taken["item_id"]
    said = [c["body"] for c in conn.execute(
        "select data->>'text' as body from work_event where item_id = %s and kind = 'commented' order by id", (item,))]
    assert any(s.startswith("Handover to gina: done: isolated and blown down; left: fit new discharge valve") and
               "unsafe to leave: cylinder 3 cover is off" in s for s in said)
    assert said[-1] == "Accepted the handover from fred"
    # what gina can't finish goes back past fred, who is off shift, to the IOC's queue (#1364)
    assert client.post(f"/exceptions/{e}/report", json={"by": "gina", "status": "could_not_do",
                                                      "note": "wrong valve delivered"}).is_success
    holder = conn.execute("select coalesce((select coalesce(assignee, 'role:' || role) from work_token where item_id = "
                          "%(i)s and kind = 'user' and state in ('ready', 'waiting') limit 1), (select coalesce(assignee, "
                          "'role:' || role) from work_item where id = %(i)s)) as a", {"i": item}).fetchone()["a"]
    assert holder == "role:ops_lead"


def test_the_shift_handover_lists_jobs_in_the_field_and_open_permits_from_the_records(kestrel, client):
    from datetime import UTC, datetime

    from fuzer.graph import queries
    from fuzer.ops import handover

    conn, pack = kestrel
    e = job(conn, "G-7006 load test, at shift change", queries.resolve_ref(conn, pack, "G1-G-7006"))
    client.post(f"/exceptions/{e}/dispatch", json={"by": "ioc-ann", "to": "fred", "override": "crew"})
    client.post(f"/exceptions/{e}/report", json={"by": "fred", "status": "on_site"})
    client.post(f"/exceptions/{e}/handover", json={"by": "fred", "to": "gina", "done": "breaker racked out",
                                                 "left": "run the load test", "unsafe": "panel door open"})
    now = datetime.now(UTC)
    s = handover.facts(conn, now - timedelta(hours=12), now)["sections"]
    [field] = [x for x in s["In the field"] if f"exception:{e}" in x["cites"]]
    assert field["text"].startswith("Look at G-7006 load test, at shift change: fred on site since ")
    assert "handed over to gina, waiting to be accepted (unsafe to leave: panel door open)" in field["text"]
    permits = {x["text"].split()[0]: x["text"] for x in s["Open permits"]}
    assert "PTW-24102" not in permits  # expired
    assert permits["PTW-24101"].startswith("PTW-24101 cold work on ") and \
        "1 of 3 isolations not in place (ISO-24101-3 planned)" in permits["PTW-24101"]
    assert permits["PTW-24103"].endswith("; 1 isolation in place")
    assert all(x["cites"][0].startswith("entity:") for x in s["Open permits"])


def test_the_shift_handover_lists_active_bypasses_from_the_register(kestrel):
    """P5.11e: the incoming lead sees which safeguards are out. BYP-KR-031 (the B1 suction scrubber's trip) is past
    its expiry and says so; BYP-KR-032 is in date under its change; BYP-KR-029, removed, is not listed."""
    from datetime import UTC, datetime

    from fuzer.ops import handover

    conn, _ = kestrel
    now = datetime.now(UTC)
    lines = handover.facts(conn, now - timedelta(hours=12), now)["sections"]["Active bypasses"]
    by = {x["text"].split(":")[0]: x for x in lines}
    assert list(by) == ["BYP-KR-031", "BYP-KR-032"]  # overdue first; the removed one left out
    scrubber = by["BYP-KR-031"]["text"]
    assert " bypassed on B1-V-2005" in scrubber and ", approved by " in scrubber and ", overdue since " in scrubber
    assert ", expires " in by["BYP-KR-032"]["text"] and by["BYP-KR-032"]["text"].endswith(", under MOC-KR-0142")
    assert all(x["cites"][0].startswith("entity:") for x in lines)


def test_the_shift_handover_has_an_empty_bypass_section_with_no_register(kestrel):
    """A bundle with no bypass register gets an empty section, not an error."""
    from datetime import UTC, datetime

    from fuzer.ops import handover

    conn, _ = kestrel
    conn.execute("savepoint no_register")
    try:
        conn.execute("update entity set retired_at = now() where kind = 'bypass'")
        now = datetime.now(UTC)
        assert handover.facts(conn, now - timedelta(hours=12), now)["sections"]["Active bypasses"] == []
    finally:
        conn.execute("rollback to savepoint no_register")


def test_ocant_spares_come_from_its_own_records(ocant_db):
    conn = ocant_db.conn
    short = conn.execute(
        "select b.src from edge b join golden s on s.fuzer_id = b.dst and s.field = 'stock' "
        "where b.rel = 'uses_part' and (s.value #>> '{}')::numeric = 0 limit 1").fetchone()["src"]
    # its BOM is short, but no order of this job reserves it
    assert not any(b.startswith("Spares:") for b in readiness.check(conn, [short])["blockers"])
    order = conn.execute(
        "select b.src from edge b join golden s on s.fuzer_id = b.dst and s.field = 'stock' "
        "where b.rel = 'reserves' and (s.value #>> '{}')::numeric = 0 limit 1").fetchone()["src"]
    parts = readiness.spares(conn, [order])
    assert parts["ready"] is False and parts["checked"]
    ordered = conn.execute("select count(*) as n from entity where kind = 'purchase_order'").fetchone()["n"]
    centers = readiness.crew(conn, [short])["centers"]
    assert centers and {c["label"] for c in centers} <= {"MECH", "INST", "ELEC"} and all(c["crew"] for c in centers)
    held = conn.execute("select c.dst from edge c join entity p on p.fuzer_id = c.src and p.kind = 'permit' "
                        "where c.rel = 'covers' limit 1").fetchone()["dst"]
    assert readiness.permits(conn, [held])["permits"]
    assert ordered > 0


def test_instrument_work_is_checked_against_the_instrument_crew_only(ocant_db):
    """#1365: a drifting level transmitter on a separator listed the mechanical crew's nine jobs as not ready."""
    from fuzer.core.exceptions import TYPES, ExceptionType, raise_exception

    conn = ocant_db.conn
    mech = next((r["src"] for r in conn.execute(
        "select distinct o.dst as src from edge o join edge d on d.src = o.src and d.rel = 'done_by' "
        "join entity_label l on l.fuzer_id = d.dst where o.rel = 'concerns' and l.label = 'MECH' limit 50")
        if {c["label"] for c in readiness.crew(conn, [r["src"]])["centers"]} == {"MECH"}), None)
    assert mech, "an asset whose work orders all go to the mechanical crew"
    TYPES["walkdown_check"] = ExceptionType("walkdown_check", "Walkdown check", audience=("ioc", "field"), joins=False)
    try:
        e = raise_exception(conn, "walkdown_check", "lt drift", "Gauge glass lower than the transmitter: LT drifting",
                            "olga", refs=[mech])
        assert [c["label"] for c in readiness.crew(conn, [mech], e["id"])["centers"]] == ["INST"]
        other = raise_exception(conn, "walkdown_check", "drip", "Small drip from a drain valve", "olga", refs=[mech])
        assert [c["label"] for c in readiness.crew(conn, [mech], other["id"])["centers"]] == ["MECH"]
    finally:
        conn.rollback()
        TYPES.pop("walkdown_check", None)

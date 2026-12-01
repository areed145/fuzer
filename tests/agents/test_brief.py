"""P4.3: the owning specialist's brief on a case, or the reason it has none."""

import os
import tempfile

import pytest

from fuzer.agents import brief
from fuzer.core import db, detectors, settings

BRIEFED = """The compressor is near surge.

```json
{"what_happened": "Stage 1 ran within 4 % of its surge line for most of the week.",
 "evidence": [{"ref": "tag:K-1", "says": "suction flow fell 12 %"}],
 "analysis": [{"method": "surge", "says": "5th percentile margin 3.8 %, near_surge"}],
 "similar": [{"case": "fz-incident-1", "fixed_by": "anti-surge valve recalibrated"}],
 "proposal": {"disposition": "plan an anti-surge valve check", "confidence": 1.4, "why": "margin under 5 %"},
 "could_not_check": ["no OEM map revision date"]}
```"""


@pytest.fixture(scope="module")
def conn():
    os.environ.pop("FUZER_DATABASE_URL", None)
    os.environ.setdefault("FUZER_PGDATA", tempfile.mkdtemp(prefix="fzpg"))
    with db.connect() as c:
        db.reset(c)
        yield c


def _case(conn, type_: str, subject: str) -> int:
    with conn.transaction():
        return conn.execute("insert into work_item (type, title, subjects, created_by) values (%s, %s, %s, 'test') "
                            "returning id", (type_, f"{type_} on {subject}", [subject])).fetchone()["id"]


@pytest.fixture
def classes(monkeypatch):
    known = {"unit-co": "CO", "unit-co2": "CO", "unit-pu": "PU", "unit-ve": "VE", "unit-pu-in": "PU", "unit-pu-out": "PU"}
    monkeypatch.setattr(detectors, "classes_of", lambda conn, units: {u: known[u] for u in units if u in known})


def test_the_owning_pack_briefs_a_new_case_with_its_ledger_and_cost(conn, classes):
    item = _case(conn, "machine_health", "unit-co")
    assert item in brief.pending(conn)
    asked = []

    def ask(q):
        asked.append(q)
        return {"answer": BRIEFED, "usage": {"cost_usd": 0.31, "models": {"m": {}}, "model_calls": 2},
                "specialists": ["maintenance-integrity"], "tools": [{"agent": "maintenance-integrity", "tool": "calc",
                                                                     "args": {"check": "surge"}}]}

    out = brief.prepare(conn, item, ask)
    assert "`compression` skill" in asked[0] and "could_not_check" in asked[0]
    assert out["pack"] == "maintenance-integrity/compression" and not out["over_budget"]
    b = out["brief"]
    assert b["proposal"]["confidence"] == 1.0  # clamped: a confidence is a fraction
    # unit-co has nothing measured, so what the pack cannot run there leads, then what the specialist said
    gaps = b["could_not_check"][:-1]
    assert b["similar"][0]["fixed_by"] and b["could_not_check"][-1] == "no OEM map revision date"
    assert "surge on unit-co: no suction flow or anti-surge valve position measured there" in gaps
    assert all(g in asked[0] for g in gaps)
    assert out["ledger"]["cost_usd"] == 0.31 and "maintenance-integrity/compression" in out["ledger"]["skills"]
    assert item not in brief.pending(conn)
    assert brief.prepare(conn, item, lambda q: pytest.fail("asked twice")) == brief.latest(conn, item)
    from fuzer.agents import ledger
    assert ledger.case_spend(conn, item) == 0.31  # the brief counts toward the case's agent spend


def test_a_missing_brief_says_why(conn, classes):
    vessel = _case(conn, "machine_health", "unit-ve")  # no shipped pack covers pressure vessels
    assert "no specialist pack briefs a machine_health case" in brief.prepare(conn, vessel, ask=None)["missing"]
    pump = _case(conn, "machine_health", "unit-pu")
    assert brief.owner(conn, {"type": "machine_health", "subjects": ["unit-pu"]})["path"] == \
        "maintenance-integrity/pumps-and-drivers"
    assert brief.owner(conn, {"type": "machine_trip", "subjects": ["unit-pu"]}) is None  # it briefs machine health only
    brief._record(conn, {"id": pump}, "system", {"missing": "test"})

    down = _case(conn, "machine_trip", "unit-co")

    def unreachable(q):
        raise RuntimeError("Anthropic authentication failed: Error code: 401 - {'type': 'authentication_error', "
                           "'message': 'invalid x-api-key'}, 'request_id': 'req_011Cha'")
    # the reason is said plainly; the error goes to the server log, never the page (tour G1)
    assert brief.prepare(conn, down, unreachable)["missing"] == "the specialist could not be reached"
    assert brief.view(conn, down)["entry"]["missing"] == "the specialist could not be reached"
    kept = _case(conn, "machine_trip", "unit-co")  # one kept with the error's text before that
    brief._record(conn, {"id": kept}, "agent:x", {"missing": "the pipelines-commercial specialist could not be "
                                                             "reached: ('Anthropic authentication failed: Error code: 401')"})
    assert brief.view(conn, kept)["entry"]["missing"] == "the specialist could not be reached"

    capped = _case(conn, "machine_health", "unit-co")
    settings.set(conn, "agents.case_cap_usd", 0.2, by="test")
    try:
        with conn.transaction():
            conn.execute("insert into work_event (item_id, kind, actor, element, data) values (%s, 'agent_result', "
                         "'agent:x', 's', %s)", (capped, '{"data": {"s": {"ledger": {"cost_usd": 0.25}}}}'))
        assert "reached its cap: $0.25 of $0.20" in brief.prepare(conn, capped, lambda q: pytest.fail("ran"))["missing"]
    finally:
        settings.reset(conn, "agents.case_cap_usd", by="test")


def test_a_brief_the_specialist_could_not_write_is_asked_for_again_until_it_answers(conn, classes):
    """P5.32a (tour H2): pig run 544 read "No brief: the specialist could not be reached" from 04:24, never asked again
    after the key worked and with no way to ask. Now it is pending again once its next try is due (sooner at first),
    a person can ask at once, and the brief that answers replaces it."""
    from datetime import UTC, datetime, timedelta

    from fuzer.workflow import retry

    def down(q):
        raise RuntimeError("Error code: 401 - invalid x-api-key")

    t0 = datetime(2026, 12, 1, 4, 24, tzinfo=UTC)
    case = _case(conn, "machine_trip", "unit-co")
    first = brief.prepare(conn, case, down, now=t0)
    assert first["missing"] == brief.UNREACHED and first["tries"] == 1
    assert case not in brief.pending(conn, now=t0)  # it waits a minute before the next try
    assert case in brief.pending(conn, now=t0 + retry.wait(1))
    second = brief.prepare(conn, case, down, now=t0 + timedelta(minutes=1))
    assert second["tries"] == 2 and second["retry_at"] == (t0 + timedelta(minutes=3)).isoformat()
    v = brief.view(conn, case)
    assert v["entry"]["retrying"] and "401" not in str(v)

    # Try again: due at once, kept as the specialist's entry with who asked, and History reads it once
    asked = brief.retry_now(conn, case, "user:demo", now=t0 + timedelta(minutes=2))
    assert asked["entry"]["asked_by"] == "user:demo" and case in brief.pending(conn, now=t0 + timedelta(minutes=2))
    from fuzer.workflow import engine
    shown = [e for e in engine.item(conn, case)["events"] if e["kind"] == "agent_result"]
    assert len(shown) == 1 and shown[0]["count"] == 3 and shown[0]["actor"].startswith("agent:")

    ok = brief.prepare(conn, case, lambda q: {"answer": BRIEFED, "usage": {}}, now=t0 + timedelta(minutes=3))
    assert ok["brief"]["what_happened"] and case not in brief.pending(conn, now=t0 + timedelta(hours=9))
    with pytest.raises(ValueError):
        brief.retry_now(conn, case, "user:demo")  # a case with its brief has nothing to try again
    kept = _case(conn, "machine_trip", "unit-co")  # kept before tries were: asked again at once
    brief._record(conn, {"id": kept}, "agent:x", {"missing": "the specialist could not be reached"})
    assert kept in brief.pending(conn, now=t0)


def test_a_trip_on_the_pump_at_a_pipelines_origin_station_is_the_pipelines_brief(conn, classes):
    """P4.7a: a pump at the station a pipeline starts from pumps into the line, so its trip is briefed by the
    Pipelines & Commercial hydraulics pack; a pump where a line ends is only a pump, and its trip has no brief."""
    with conn.transaction():
        conn.execute("insert into entity (fuzer_id, kind) values ('stn-in', 'area'), ('stn-out', 'area'), "
                     "('line-1', 'pipeline'), ('unit-pu-in', 'tag'), ('unit-pu-out', 'tag')")
        conn.execute("insert into edge (src, rel, dst, sources, confidence) values "
                     "('line-1', 'starts_at', 'stn-in', '{test}', 1), ('line-1', 'ends_at', 'stn-out', '{test}', 1), "
                     "('unit-pu-in', 'part_of', 'stn-in', '{test}', 1), ('unit-pu-out', 'part_of', 'stn-out', '{test}', 1)")
    trip = lambda unit: brief.owner(conn, {"type": "machine_trip", "subjects": [unit]})
    assert trip("unit-pu-in")["path"] == "pipelines-commercial/hydraulics-and-linepack"
    assert trip("unit-pu-out") is None
    # its machine health is still the pumps pack's
    assert brief.owner(conn, {"type": "machine_health", "subjects": ["unit-pu-in"]})["path"] == \
        "maintenance-integrity/pumps-and-drivers"
    conn.rollback()


def test_a_brief_over_its_budget_says_so_and_types_no_pack_briefs_are_left_alone(conn, classes):
    item = _case(conn, "machine_health", "unit-co")
    out = brief.prepare(conn, item, lambda q: {"answer": "no json here", "usage": {"cost_usd": 0.9}})
    assert out["over_budget"] and out["budget_usd"] == 0.5
    assert "the brief has no proposal" in out["brief"]["could_not_check"]
    other = _case(conn, "source_issue", "unit-co")
    assert other not in brief.pending(conn)


def test_a_brief_is_due_within_the_cadence_of_what_raises_its_type():
    from datetime import timedelta
    assert brief.tier("machine_health") == timedelta(hours=1)  # the hourly machine health screen
    assert brief.tier("machine_trip") == timedelta(minutes=30)  # trips run every 5 minutes; a brief takes 30
    assert brief.tier("no_such_type") == brief.DEFAULT_TIER


def test_the_worker_briefs_pending_cases_when_idle_one_worker_per_case(conn, classes):
    from fuzer.agents import worker

    for i in brief.pending(conn, 100):  # earlier tests' cases are not this test's concern
        brief._record(conn, {"id": i}, "system", {"missing": "test"})
    first, second = _case(conn, "machine_health", "unit-co"), _case(conn, "machine_health", "unit-co")
    ok = lambda q: {"answer": BRIEFED, "usage": {"cost_usd": 0.1}}
    with db.connect() as other:  # another worker is briefing the first case
        other.execute("select pg_advisory_lock(hashtext('agent_brief'), %s::int)", (first,))
        assert brief.next_one(conn, ok)["item_id"] == second
        other.execute("select pg_advisory_unlock(hashtext('agent_brief'), %s::int)", (first,))
    loops = iter([False, True])
    worker.run(lambda: _Same(conn), {}, "w-brief", poll=0, stop=lambda: next(loops), ask=ok)
    assert brief.latest(conn, first)["brief"]["proposal"]["disposition"] == "plan an anti-surge valve check"
    assert brief.next_one(conn, ok) is None
    settings.set(conn, "agents.briefs", False, by="test")
    try:
        third = _case(conn, "machine_health", "unit-co")
        assert worker.idle_brief(conn, ok) is None and brief.latest(conn, third) is None
    finally:
        settings.reset(conn, "agents.briefs", by="test")


class _Same:
    """The test's connection, lent to worker.run, which opens and closes its own."""

    def __init__(self, conn):
        self.conn = conn

    def __enter__(self):
        return self.conn

    def __exit__(self, *exc):
        return False


def test_the_case_shows_its_brief_and_the_person_records_whether_they_followed_it(conn, classes):
    from fastapi.testclient import TestClient

    from fuzer.api import app

    client = TestClient(app)
    item = _case(conn, "machine_health", "unit-co")
    v = client.get(f"/work/items/{item}").json()["brief"]
    assert v["expected"] and v["entry"] is None and v["due"] and v["verdict"] is None  # due, not written yet
    url = f"/work/items/{item}/brief/verdict"
    assert client.post(url, json={"by": "olga", "followed": "yes"}).status_code == 409  # nothing to follow yet
    brief.prepare(conn, item, lambda q: {"answer": BRIEFED, "usage": {"cost_usd": 0.2}})
    assert client.post(url, json={"by": "agent:maintenance-integrity", "followed": "yes"}).status_code == 403
    r = client.post(url, json={"by": "olga", "followed": "partly", "note": "checked the valve first"})
    assert r.status_code == 200, r.text
    v = client.get(f"/work/items/{item}").json()["brief"]
    assert v["entry"]["brief"]["what_happened"].startswith("Stage 1")
    assert v["verdict"]["by"] == "olga" and v["verdict"]["followed"] == "partly"
    assert v["verdict"]["disposition"] == "plan an anti-surge valve check" and v["verdict"]["confidence"] == 1.0
    other = _case(conn, "source_issue", "unit-co")
    assert client.get(f"/work/items/{other}").json()["brief"]["expected"] is False


def test_an_approved_lesson_reaches_the_next_brief_on_any_asset_of_its_class(conn, classes):
    """P6.2b: the approved lesson for the subject's equipment class goes to the specialist and is kept on the brief; a
    rejected or unreviewed one never does."""
    with conn.transaction():
        conn.execute("insert into entity (fuzer_id, kind) values ('unit-co2', 'tag'), ('cls-co', 'equipment_class') "
                     "on conflict do nothing")
        conn.execute("insert into entity_key (fuzer_id, kind, key) values ('cls-co', 'equipment_class', 'ISO14224:CO') "
                     "on conflict do nothing")
        conn.execute("insert into edge (src, rel, dst, sources, confidence) values ('unit-co2', 'classified_as', 'cls-co', "
                     "'{test}', 1)")
        ids = {status: conn.execute(
            "insert into lesson (scope_kind, scope_key, failure_mode, title, draft, status, decided_by) values "
            "('equipment_class', 'ISO14224:CO', %s, %s, %s, %s, 'user:ana') returning id",
            (mode, f"{status} seal lesson", f"- {status}: replace the seal cartridge", status)).fetchone()["id"]
            for status, mode in (("approved", "ELU"), ("rejected", "VIB"), ("suggested", "NOI"))}
    item = _case(conn, "machine_health", "unit-co2")
    asked = []

    def ask(q):
        asked.append(q)
        return {"answer": BRIEFED, "usage": {"cost_usd": 0.1}}

    out = brief.prepare(conn, item, ask)
    assert f"lesson:{ids['approved']} approved seal lesson" in asked[0] and "approved: replace the seal" in asked[0]
    assert "rejected" not in asked[0] and "suggested seal" not in asked[0]
    assert out["lessons"] == [{"id": ids["approved"], "title": "approved seal lesson", "failure_mode": "ELU",
                               "by": "user:ana", "review_overdue": True}]  # approved with no review date


def test_what_a_brief_cannot_settle_is_kept_for_what_would_answer_it(conn, classes):
    """P6.6: the methods its pack can't run for a missing measurement, and a case no pack covers, kept on the case."""
    from fuzer.ops import undetermined

    item = _case(conn, "machine_health", "unit-co")
    brief.prepare(conn, item, lambda q: {"answer": BRIEFED, "usage": {"cost_usd": 0.1}})
    vessel = _case(conn, "machine_health", "unit-ve")
    brief.prepare(conn, vessel, ask=None)
    groups = {g["needs"]["name"]: g for g in undetermined.gather(conn)}
    surge = groups["suction flow or anti-surge valve position measurement"]
    assert surge["needs"]["kind"] == "source" and surge["reasons"].get("no_data")
    assert item in {c["id"] for c in surge["cases"]} and "surge on unit-co" in surge["asked"]
    skill = groups["machine health brief on this equipment"]
    assert skill["needs"]["kind"] == "skill" and vessel in {c["id"] for c in skill["cases"]}
    assert skill["reasons"].get("no_skill")
    # #1384: kept for what would answer them, not printed on the case's history as "Could not check ..." lines
    from fuzer.workflow import work_items

    assert not any(e["kind"] == "undetermined" for e in work_items.item(conn, item)["events"])

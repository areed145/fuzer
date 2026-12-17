"""Re-plan when something breaks (P5.21, ops/replan.py): a trip, a late part or a lapsed permit on planned work is a
plan change for the planner, with each move, the constraint behind it and the KPIs before and after."""

from pathlib import Path

import pytest
import yaml

from fuzer.analysis import trips
from fuzer.core.exceptions import clear_exception, raise_exception
from fuzer.core.findings import DETERMINISTIC, Finding, fact
from fuzer.core.plan import PlanError
from fuzer.ops import disposition, materials, plan, replan, schedule
from fuzer.ops.plan import _when

ROOT = Path(__file__).resolve().parents[2]
TEMPLATE = ROOT / "fakeplant" / "bundles" / "ocant" / "schedules" / "OK-TAR-2026.yaml"


@pytest.fixture(scope="module")
def c(ocant_db):
    conn = ocant_db.conn
    plan.sync_work_orders(conn)
    plan.sync_maintenance_plans(conn)
    schedule.import_template(conn, yaml.safe_load(TEMPLATE.read_text()), "tests")
    conn.commit()
    return conn


def _tag(c, label: str) -> str:
    return c.execute("select fuzer_id from entity_label where label = %s", (label,)).fetchone()["fuzer_id"]


def _trip(c, label: str, at: str) -> dict:
    """A trip as the trip scan raises it (trips.TYPE, its time in `tripped_at`), seeded on `label`."""
    found = Finding("trips.diagnosis", DETERMINISTIC, start=at, data={"tripped_at": at},
                    items=(fact("Train", f"{label}'s train"),))
    x = raise_exception(c, trips.TYPE, f"tests:{label}@{at}", f"{label} tripped {at}: seeded for the plan change",
                        "tests", source="trips", refs=[_tag(c, label)], finding=found)
    c.commit()
    return x


def _late_part(c, order: str, need: str, days_late: int) -> dict:
    """A part on order too late for `order`'s job, as the parts check raises it."""
    found = Finding("materials.parts_not_ready", DETERMINISTIC, start=need, data={"work_order": order, "lines": [
        {"material": "MAT-TEST", "verdict": "late", "need_date": need, "days_late": days_late,
         "earliest_if_ordered_now": None}]}, items=(fact("Work order", order),))
    oid = c.execute("select fuzer_id from entity_key where kind = 'work_order' and key = %s", (order,)).fetchone()
    x = raise_exception(c, materials.TYPE, order, f"{order}: 1 part on order too late", "tests", source="sap",
                        refs=[oid["fuzer_id"]] if oid else [], finding=found)
    c.commit()
    return x


def _change(c, cause: dict) -> dict:
    pc = c.execute("select exception_id from plan_change where key = %s", (f"{cause['type']}:{cause['key']}",)).fetchone()
    return replan.change(c, pc["exception_id"])


def test_a_trip_on_planned_work_is_a_plan_change_with_each_move_and_why(c):
    """20-K-2200B trips the day before its preventive maintenance: the job needs it running, so it moves to after the
    hours a trip is allowed for, and the plan change says so, routed to the planner."""
    trip = _trip(c, "20-K-2200B", "2025-10-24T12:00")
    out = replan.watch(c)
    assert not out["errors"], out
    p = _change(c, trip)
    assert p["say"] == "20-K-2200B tripped" and p["constraint"].startswith("20-K-2200B tripped: down until Sat 25 Oct 12:00")
    [m] = [m for m in p["proposal"]["moves"] if m["order"] == "50000303"]
    assert _when(m["after"]["start"]) == _when("2025-10-25T12:00") and m["hours"] == 12
    assert m["because"] == p["constraint"]
    k = p["proposal"]["kpis"]
    assert set(k["before"]) == {"finish", "deferred_oil", "deferred_unit", "overloads"}
    assert _when(k["after"]["finish"]) > _when(k["before"]["finish"])
    e = c.execute("select * from exception_record where id = %s", (p["exception_id"],)).fetchone()
    assert e["type"] == "plan_change" and e["state"] == "open" and e["title"].startswith("20-K-2200B tripped: ")
    case = c.execute("select role, type from work_item where id = %s", (e["item_id"],)).fetchone()
    assert case["role"] == "maintenance_planner"
    # nothing moved yet: the proposal was read in a savepoint
    assert _when(c.execute("select start_at from plan_item where source = 'sap' and source_key = '50000303'")
                 .fetchone()["start_at"]) == _when("2025-10-25T00:00")
    # once the trip's case is closed, nothing holds the job: the plan change clears
    clear_exception(c, trips.TYPE, trip["key"], "tests", reason="restarted")
    c.commit()
    replan.watch(c)
    assert c.execute("select state from exception_record where id = %s", (p["exception_id"],)).fetchone()["state"] != "open"


def test_work_that_needs_the_machine_down_is_worth_pulling_forward(c):
    tag = _tag(c, "20-K-2200B")
    job = plan.propose(c, "maintenance", "Replace the 20-K-2200B coupling", "tests", "2025-11-03T06:00",
                       "2025-11-03T18:00", refs=[tag], needs_shutdown=True, source="tests", source_key="pull-forward")
    trip = _trip(c, "20-K-2200B", "2025-10-30T06:00")
    d = replan.disruption(c, c.execute("select * from exception_record where id = %s", (trip["id"],)).fetchone())
    assert [x["item_id"] for x in replan.pull_forward(c, d)] == [job["id"]]
    assert not [h for h in replan.hits(c, d) if h["id"] == job["id"]], "work that needs it down isn't held by a trip"
    clear_exception(c, trips.TYPE, trip["key"], "tests", reason="restarted")
    plan.update(c, job["id"], "tests", status="cancelled")
    c.commit()


def test_a_late_part_on_a_turnaround_order_levels_the_schedule_again(c):
    """The 20-K-2200B overhaul's bearings arrive three days after the turnaround needs them: its activities wait for
    them, the schedule is levelled again around them, and each move says why."""
    part = _late_part(c, "50000306", "2026-04-08", 3)
    replan.watch(c)
    p = _change(c, part)["proposal"]
    by = {m["code"]: m for m in p["moves"] if m["code"]}
    assert _when(by["A0100"]["after"]["start"]) >= _when("2026-04-11T00:00")
    assert by["A0100"]["because"] == "parts for 50000306 are late: due Sat 11 Apr"
    # what follows them moves after them, or waits for the crew they now hold
    assert by["A0130"]["because"].startswith(("follows ", "waits for Mechanical fitters"))
    assert "OK-TAR-2026" in p["schedules"]
    assert any(m["order"] == "50000306" and m["because"] == "spans its operations" for m in p["moves"])
    assert _when(p["kpis"]["after"]["finish"]) > _when(p["kpis"]["before"]["finish"])
    clear_exception(c, materials.TYPE, part["key"], "tests", reason="covered")
    replan.watch(c)
    c.commit()


def test_a_day_is_read_as_a_planner_types_it():
    ref = _when("2026-04-08T00:00")
    assert replan._day("12 Apr", ref) == replan._day("Apr 12", ref) == replan._day("2026-04-12", ref) == _when("2026-04-12T00:00")
    assert replan._day("12 April 06:00", ref) == _when("2026-04-12T06:00")
    assert replan._day("2 Jan", ref) == _when("2027-01-02T00:00")  # no year: the next one


def test_a_constraint_typed_in_words_changes_the_proposal(c):
    part = _late_part(c, "50000306", "2026-04-08", 3)
    replan.watch(c)
    pid = c.execute("select exception_id from plan_change where key = %s", (f"{part['type']}:{part['key']}",)).fetchone()["exception_id"]
    first = replan.change(c, pid)
    assert first["constraints"] == [] and len(first["forms"]) == 3

    def start(p, code):
        return _when(next(m for m in p["proposal"]["moves"] if m["code"] == code)["after"]["start"])

    # keep an activity on a day: it starts then, and what follows it moves with it
    p = replan.add_constraint(c, pid, "keep A0200 on 13 Apr", "tests")
    assert start(p, "A0200") == _when("2026-04-13T00:00")
    assert next(m for m in p["proposal"]["moves"] if m["code"] == "A0200")["because"] == "keep A0200 on 13 Apr"
    # no crane work before a day: every lift waits for it, and says so
    p = replan.add_constraint(c, pid, "no crane work before 15 Apr", "tests")
    lifts = [m for m in p["proposal"]["moves"] if m["code"] in ("A0100", "A0130", "A0200", "A0220", "A0500")]
    assert lifts and all(_when(m["after"]["start"]) >= _when("2026-04-15T00:00") for m in lifts)
    assert any(m["because"] == "no crane work before 15 Apr" for m in lifts)
    # a crew held to fewer people: the schedule runs longer
    later = replan.add_constraint(c, pid, "crew MECH max 4", "tests")
    assert _when(later["proposal"]["kpis"]["after"]["finish"]) >= _when(p["proposal"]["kpis"]["after"]["finish"])
    assert [x["text"] for x in later["constraints"]] == ["keep A0200 on 13 Apr", "no crane work before 15 Apr",
                                                         "crew MECH max 4"]
    c.commit()
    # a phrase it can't read says which it can
    with pytest.raises(PlanError, match="keep <job> on 12 Apr; no <crew or resource> work before 10 Apr; crew <crew> max 4"):
        replan.add_constraint(c, pid, "move everything to May", "tests")
    c.rollback()
    with pytest.raises(PlanError, match="nothing on the plan is called A9999"):
        replan.add_constraint(c, pid, "keep A9999 on 13 Apr", "tests")
    c.rollback()
    # taken off again, the proposal is the first one; and none of it touched the plan
    for _ in range(3):
        back = replan.remove_constraint(c, pid, 0, "tests")
    assert back["constraints"] == [] and back["proposal"]["moves"] == first["proposal"]["moves"]
    assert not c.execute("select 1 from plan_resource_capacity where reason like 'Plan change:%'").fetchone()
    clear_exception(c, materials.TYPE, part["key"], "tests", reason="covered")
    replan.watch(c)
    c.commit()


def test_approving_moves_the_plan_queues_sap_for_the_planner_and_drafts_notices(c):
    """The planner approves 20-K-2200B's plan change: the job moves for good and says why, SAP's new dates wait in
    the write-back queue on that planner's own work, and a notice is drafted for the field operator booked on it; a
    person edits it and sends it, and it lands on the moved job's case. The tests run in any order, so the job is put
    back as it was at the end."""
    from fuzer.core import work

    work.add_person(c, "pat", ["maintenance_planner"], "test")
    work.add_person(c, "sam", ["operator"], "test")
    job = c.execute("select * from plan_item where source = 'sap' and source_key = '50000303'").fetchone()
    case = work.open_case(c, "maintenance", job["title"], "tests", assignee="sam")
    c.execute("update plan_item set crew = 'sam', item_id = %s where id = %s", (case["id"], job["id"]))
    c.commit()
    trip = _trip(c, "20-K-2200B", "2025-10-24T12:00")
    try:
        _approve(c, trip, job, case)
    finally:
        c.rollback()
        clear_exception(c, trips.TYPE, trip["key"], "tests", reason="restarted")
        c.execute("update plan_item set start_at = %s, end_at = %s, crew = %s, item_id = %s, moved_by = %s, "
                  "moved_because = null where id = %s",
                  (job["start_at"], job["end_at"], job["crew"], job["item_id"], job["moved_by"], job["id"]))
        replan.watch(c)
        c.commit()


def _approve(c, trip, job, case):
    from fuzer.ops.exceptions import field_jobs

    replan.watch(c)
    pid = _change(c, trip)["exception_id"]
    with pytest.raises(PlanError, match="^Only a maintenance planner approves a plan change$"):
        replan.approve(c, pid, "sam")
    c.rollback()

    p = replan.approve(c, pid, "pat")
    c.commit()
    assert p["state"] == "approved" and p["approved_by"] == "pat" and not p["open"]
    row = c.execute("select * from plan_item where id = %s", (job["id"],)).fetchone()
    assert _when(row["start_at"]) == _when("2025-10-25T12:00") and row["moved_because"] == "20-K-2200B tripped"
    # what a field operator reads on the job, on Coming up and on their field jobs
    [shown] = [i for i in plan.items(c, _when("2025-10-20T00:00"), _when("2025-11-01T00:00")) if i["id"] == job["id"]]
    assert shown["moved_because"] == "20-K-2200B tripped"
    field_jobs(c, "sam")
    # SAP's schedule change waits for this planner, on their own work
    [wb] = p["writebacks"]
    assert wb["record"] == "50000303" and wb["state"] == "awaiting_approval" and wb["approver_role"] == "maintenance_planner"
    w = c.execute("select payload from writeback where id = %s", (wb["id"],)).fetchone()["payload"]
    assert w["action"] == "reschedule" and _when(w["start"]) == _when("2025-10-25T12:00")
    assert c.execute("select assignee from work_item where id = %s", (wb["item_id"],)).fetchone()["assignee"] == "pat"
    # the field operator's notice, edited and sent by a person, goes on the job's case
    [n] = [x for x in p["notices"] if x["to"] == "sam"]
    assert n["audience"] == "field" and n["text"].startswith("20-K-2200B tripped. Your job moved: ")
    with pytest.raises(PlanError, match="named person"):
        replan.send_notice(c, pid, n["n"], "agent:planner")
    c.rollback()
    sent = replan.send_notice(c, pid, n["n"], "pat", "20-K-2200B tripped: your PM moves to Saturday noon.")
    c.commit()
    assert sent["notices"][n["n"]]["sent_by"] == "pat"
    said = c.execute("select data from work_event where item_id = %s and kind = 'commented' order by id desc limit 1",
                     (case["id"],)).fetchone()
    assert said and "Saturday noon" in str(said["data"])
    # the plan change's case is done, and it is not raised again: nothing is held any more
    e = c.execute("select state, item_id from exception_record where id = %s", (pid,)).fetchone()
    assert e["state"] != "open"
    # approving says what the case was, so it asks for no "What it was" (tour G2)
    assert disposition.get(c, e["item_id"])["disposition"] == "done"
    assert e["item_id"] not in [m["id"] for m in disposition.missing(c)]
    replan.watch(c)
    assert c.execute("select state from exception_record where id = %s", (pid,)).fetchone()["state"] != "open"
    # P5.23c: Fuzer's change lists what was done to it, when and by whom, and what approving changed; Revert puts the
    # job back where it was, drops SAP's change not yet sent, and the job's case says so
    p = replan.change(c, pid)
    did = [(h["by"], h["did"]) for h in p["history"]]
    assert did[0][0] == "agent:planner" and did[0][1].startswith("Worked out: ")
    assert did[-2] == ("pat", "Approved: 1 job moved, 1 SAP change queued, 2 notices drafted")
    assert did[-1] == ("pat", "Sent the notice to sam")
    [moved] = [x for x in p["changed"] if x["what"] == "job" and x["id"] == job["id"]]
    assert _when(moved["fields"]["start_at"][0]) == _when(job["start_at"])
    assert moved["fields"]["moved_because"] == [None, "20-K-2200B tripped"]
    r = replan.revert(c, pid, "pat")
    c.commit()
    assert r["state"] == "reverted" and r["history"][-1]["did"].startswith("Reverted: ")
    row = c.execute("select * from plan_item where id = %s", (job["id"],)).fetchone()
    assert _when(row["start_at"]) == _when(job["start_at"]) and row["moved_because"] is None
    assert c.execute("select state from writeback where id = %s", (wb["id"],)).fetchone()["state"] == "rejected"
    said = c.execute("select data from work_event where item_id = %s and kind = 'commented' order by id desc limit 1",
                     (case["id"],)).fetchone()
    assert "Moved back to " in str(said["data"])


def test_auto_assign_proposes_crews_for_unassigned_jobs_with_no_rule_broken_and_the_planner_edits_it(c):
    """Early October's field jobs have no crew: the SAP orders go to the fitters their work center names and the
    statutory inspections to the inspectors, one at a time under the planner's rule, so the second inspection that
    day is left for the planner, who picks the fitters for it. A pick that breaks the rule is shown and can't be
    approved; approve books the rest as proposed."""
    from fuzer.core import work
    from fuzer.ops import plan_rules

    work.add_person(c, "pat", ["maintenance_planner"], "test")
    plan_rules.add(c, "no overlap on NDT", "pat")
    c.commit()
    booked = []
    was = {r["id"]: r["status"] for r in replan.unassigned(c, _when("2025-10-01"), _when("2025-10-20"))}
    try:
        p = replan.auto_assign(c, "pat", "2025-10-01", "2025-10-20")
        c.commit()
        assert p["say"] == "Field jobs with no crew" and p["open"] and p["case"]
        e = c.execute("select type, state, title, item_id from exception_record where id = %s", (p["exception_id"],)).fetchone()
        assert e["type"] == "plan_change" and e["title"].startswith("Crews for ")
        assert c.execute("select role from work_item where id = %s", (e["item_id"],)).fetchone()["role"] == "maintenance_planner"
        lines = {a["item_id"]: a for a in p["proposal"]["assign"]}
        sap = [a for a in lines.values() if a["order"]]
        assert sap and all(a["crew"] == "MECH" and a["because"] == "does SAP work center MECH's orders" for a in sap)
        insp = [a for a in lines.values() if a["kind"] == "inspection"]
        assert len(insp) == 2 and insp[0]["start"] == insp[1]["start"]
        [ndt] = [a for a in insp if a["crew"]]
        [left] = [a for a in insp if not a["crew"]]
        assert ndt["crew"] == "NDT" and ndt["because"] == "does inspection work"
        assert left["because"].startswith("no crew has room: no two jobs on Inspection and NDT technicians at the same time")
        assert not any(a["breaks"] for a in lines.values()), "no rule is broken by the proposal"
        assert not c.execute("select 1 from plan_demand where item_id = any(%s)", (list(lines),)).fetchone(), \
            "nothing is booked until it is approved"
        # a pick that breaks the rule says so and can't be approved
        p = replan.pick(c, p["exception_id"], left["item_id"], "NDT", "pat")
        c.commit()
        [x] = [a for a in p["proposal"]["assign"] if a["item_id"] == left["item_id"]]
        assert x["crew"] == "NDT" and x["picked"] and x["breaks"][0].startswith("no two jobs on Inspection")
        # said as a sentence a planner reads (tour G, G11): the job, the crew it can't go on, and why
        with pytest.raises(PlanError, match="can't be booked on Inspection and NDT technicians: no two jobs on "
                                            "Inspection .* Pick another crew or none$"):
            replan.approve(c, p["exception_id"], "pat")
        c.rollback()
        p = replan.pick(c, p["exception_id"], left["item_id"], "MECH", "pat")
        c.commit()
        [x] = [a for a in p["proposal"]["assign"] if a["item_id"] == left["item_id"]]
        assert x["crew"] == "MECH" and x["because"] == "picked by the planner" and not x["breaks"]
        p = replan.approve(c, p["exception_id"], "pat")
        c.commit()
        booked = [a["item_id"] for a in p["proposal"]["assign"] if a["crew"]]
        assert p["state"] == "approved" and len(booked) == len(lines)
        got = {r["item_id"]: r["resource"] for r in c.execute(
            "select item_id, resource from plan_demand where item_id = any(%s)", (booked,))}
        assert got[left["item_id"]] == "MECH" and got[ndt["item_id"]] == "NDT"
        assert not [r for r in plan_rules.rules(c) if r["breaks"]], "approved, still no rule broken"
        e = c.execute("select state, item_id from exception_record where id = %s", (p["exception_id"],)).fetchone()
        assert e["state"] != "open" and disposition.get(c, e["item_id"])["disposition"] == "done"
        _the_agent_change_lists_its_steps_and_what_it_changed_and_revert_puts_it_back(c, p, was)
        booked = []
    finally:
        c.rollback()
        c.execute("delete from plan_demand where item_id = any(%s)", (booked,))
        for i, status in was.items():
            c.execute("update plan_item set status = %s where id = %s", (status, i))
        c.execute("delete from plan_rule")
        c.commit()


def test_auto_assign_with_nothing_to_assign_says_so_and_makes_no_case(c):
    """Tour G, G10: Auto-assign on Plan's 1-day view made a case "Crews for 0 of 0 field jobs". With no field job
    without a crew on the dates, it says so and makes no case; not told the dates, it looks twelve weeks ahead."""
    from fuzer.core import work

    work.add_person(c, "pat", ["maintenance_planner"], "test")
    c.commit()
    before = c.execute("select count(*) as n from plan_change").fetchone()["n"]
    with pytest.raises(PlanError, match="^Nothing to assign: every field job from Wed 01 Jan to Thu 02 Jan has a crew$"):
        replan.auto_assign(c, "pat", "2020-01-01", "2020-01-02")
    c.rollback()
    assert c.execute("select count(*) as n from plan_change").fetchone()["n"] == before
    assert replan.ASSIGN_DAYS == 84


def test_auto_assign_with_no_crew_for_the_job_left_says_so_and_makes_no_case(c):
    """Tour H, H6: with every crewable job booked, Auto-assign made case 1755 "Crews for 0 of 1 field job". A field job
    no crew can take is not something to assign: it says so, with why, and makes no case."""
    from fuzer.core import work

    work.add_person(c, "pat", ["maintenance_planner"], "test")
    c.execute("insert into plan_item (kind, title, source, start_at, end_at, status, created_by, updated_by) values "
              "('painting', 'Paint the flare stack', 'manual', '2020-03-02', '2020-03-03', 'scheduled', 'test', 'test')")
    c.commit()
    before = c.execute("select count(*) as n from plan_change").fetchone()["n"]
    try:
        with pytest.raises(PlanError, match="^Nothing to assign: no crew can take the field jobs left with none from "
                                            "Mon 02 Mar to Wed 04 Mar \\(Paint the flare stack: no crew's work center "
                                            "or work matches: pick one\\)$"):
            replan.auto_assign(c, "pat", "2020-03-02", "2020-03-04")
        c.rollback()
        assert c.execute("select count(*) as n from plan_change").fetchone()["n"] == before
    finally:
        c.rollback()
        c.execute("delete from plan_item where title = 'Paint the flare stack'")
        c.commit()


def _the_agent_change_lists_its_steps_and_what_it_changed_and_revert_puts_it_back(c, p, was):
    """P5.23c: the auto-assign plan change lists each thing done to it, when and by whom (Fuzer proposing, the
    planner's picks, the approval), and what approving changed: each booking and each job's status. Revert puts those
    back, the plan change says who reverted it, and its case says so."""
    from fuzer.core import work

    did = [(h["by"], h["did"]) for h in p["history"]]
    assert did[0] == ("pat", "Asked for crews on field jobs, Wed 01 Oct to Mon 20 Oct")
    assert did[1][0] == "agent:planner" and did[1][1].startswith("Proposed crews for 4 of 5 field jobs")
    assert [x for x in did if x[1].startswith("Picked Inspection and NDT technicians for Statutory internal inspection")]
    assert [x for x in did if x[1].startswith("Picked Mechanical fitters for Statutory internal inspection")]
    assert did[-1] == ("pat", "Approved: 5 jobs booked") and all(h["at"] for h in p["history"])
    bookings = {(x["id"], x["resource"]): (x["before"], x["after"]) for x in p["changed"] if x["what"] == "booking"}
    assert set(bookings) == {(a["item_id"], a["crew"]) for a in p["proposal"]["assign"]}
    assert all(v == (None, 1) for v in bookings.values())
    jobs = {x["id"]: x["fields"] for x in p["changed"] if x["what"] == "job"}
    assert {i for i, f in jobs.items() if f.get("status") == ["proposed", "scheduled"]} == {
        i for i, s in was.items() if s == "proposed"}
    with pytest.raises(PlanError, match="^Only a maintenance planner reverts a plan change$"):
        work.add_person(c, "sam", ["operator"], "test")
        replan.revert(c, p["exception_id"], "sam")
    c.rollback()
    r = replan.revert(c, p["exception_id"], "pat")
    c.commit()
    assert r["state"] == "reverted" and r["reverted_by"] == "pat" and r["reverted_at"]
    # counted as approving counted it: 5 jobs booked, 5 jobs put back, not a change per field and booking (tour I, G11)
    assert p["put_back"] == "5 jobs" and len(p["changed"]) > 5
    assert r["history"][-1]["did"] == "Reverted: 5 jobs put back"
    # the case's header says it was reverted, not "approved … booked" (tour G, G11), and names no account id
    outcome = c.execute("select outcome from work_item where id = %s", (r["case"],)).fetchone()["outcome"]
    assert outcome == "reverted: 5 jobs put back"
    # and so does its Close-out card, not "approved: N jobs booked" (tour H, G11)
    assert disposition.get(c, r["case"])["note"] == outcome
    assert not c.execute("select 1 from plan_demand where item_id = any(%s)", (list(was),)).fetchone()
    assert {r["id"]: r["status"] for r in c.execute("select id, status from plan_item where id = any(%s)",
                                                    (list(was),))} == was
    said = c.execute("select data from work_event where item_id = %s and kind = 'commented' order by id desc limit 1",
                     (r["case"],)).fetchone()
    assert "5 jobs put back" in str(said["data"])
    with pytest.raises(PlanError, match="only an approved one is reverted"):
        replan.revert(c, p["exception_id"], "pat")
    c.rollback()

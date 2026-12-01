"""Three proposed windows for an outage on Harrier (P5.22c, #1253), approved through a plan change that drafts the
crews' and the customers' notices, from its bundle alone. One story: ask, pick, approve, send, revert."""

import re
from datetime import datetime, timedelta
from itertools import pairwise

import pytest

from fuzer.core import clock, work
from fuzer.core.plan import PlanError
from fuzer.ops import outages, pipeline, replan

pytestmark = pytest.mark.sequence
PIG = "HR-PIG-2027"


@pytest.fixture(scope="module")
def c(harrier_db):
    pipeline.sync_plan(harrier_db)
    work.add_person(harrier_db, "pat", ["maintenance_planner"], "test")
    harrier_db.commit()
    return harrier_db


@pytest.fixture(scope="module")
def asked(c):
    pc = replan.outage_windows(c, PIG, "pat")
    c.commit()
    return pc


def test_an_outage_gets_three_proposed_windows_with_reasons_and_dollar_impact(c, asked):
    p = asked["proposal"]
    assert asked["open"] and asked["say"].startswith("Harrier mainline outage")
    assert len(p["windows"]) == 3 and p["recommended"] == 0 and p["picked"] == 0
    first, *rest = p["windows"]
    # the cheapest window takes the line down with the origin's relief valve test, so both shippers lose those
    # hours once and Prairie Basin is no longer hit twice
    assert first["alongside"] == ["Relief valve bench test"] and first["usd"] < min(w["usd"] for w in rest)
    assert "Prairie Basin Producers" not in {x["customer"] for x in first["customers"] if x["flagged"]}
    assert any(r.startswith("shares its hours with Relief valve bench test") for r in first["reasons"])
    assert p["recommend"].startswith("Costs the customers least ($")
    # each window costs what its contracts lose, and none overlaps another or puts a crew over capacity
    for w in p["windows"]:
        assert w["usd"] > 0 and w["volume_bbl"] > 0 and w["hits"]
        assert "crews within capacity, no rule broken" in w["reasons"]
    spans = sorted((w["start"], w["end"]) for w in p["windows"])
    assert all(a[1] <= b[0] for a, b in pairwise(spans))
    assert rest[0]["reasons"][0] == "as planned"  # among equals, the one nearest the plan
    # the duration read against similar past work: the last planned line shutdown
    assert p["past"] and p["past"][0]["key"] == "HRDT-0001" and p["past"][0]["hours"] == 36
    # Fuzer worked it out, a person asked: who proposed each is on its history
    assert [h["by"] for h in asked["history"]] == ["pat", "agent:planner"]
    assert p["moves"] and all(m["project"] == PIG for m in p["moves"])


def test_the_outage_shows_the_lines_flow_and_pressure_with_its_window_shaded(c, asked):
    """P5.22d: the outage's case trends the line where it takes it down, the origin station and the terminal's receipt,
    opened on their flow and pressure: values up to now, the outage shaded. The time axis runs on past now by as long
    as the outage lasts, at most to its end: one weeks ahead drew weeks of empty chart (tour G/H, G13). What sounded
    around it has happened: no alarm after now (tour H, H11)."""
    from fuzer.analysis import trend_spec
    from fuzer.ops import around

    o = asked["proposal"]["outage"]
    a, b = clock.wall(o["start"]), clock.wall(o["end"])
    start, end = (t.isoformat(timespec="minutes") for t in (a, b))
    got = around.context(c, asked["case"])
    now = clock.now()
    assert [u["label"] for u in got["units"]] == ["HRPT-A1", "HRPT-D1"]
    assert got["window"]["start"] < now.isoformat(timespec="minutes") < got["window"]["end"]
    assert datetime.fromisoformat(got["window"]["end"]) <= min(b, now + (b - a) + timedelta(minutes=1))
    assert all(x["start"] <= clock.now().isoformat(timespec="minutes") for x in got["alarms"])
    trend = around.trend(c, asked["case"])
    [shade] = trend["marks"]
    assert (shade["kind"], shade["start"], shade["end"]) == ("window", start, end)
    assert shade["label"] == o["title"]
    hours = int((datetime.fromisoformat(got["window"]["end"]) - now).total_seconds() // 3600)
    for unit, want in zip(got["units"], ({"Discharge pressure", "Process flow"}, {"Process pressure", "Process flow"})):
        s = trend_spec.spec(c, unit["id"], clock.now().isoformat(timespec="minutes"), hours, hours,
                            focus=trend["focus"], marks=trend["marks"])
        assert {x["label"] for x in s["series"] if x["key"] in s["focus"]} == want
        assert shade in s["marks"]
        # on to the outage's end only when it starts inside the hours shown
        shown = trend_spec.spec(c, unit["id"], clock.now().isoformat(timespec="minutes"), hours, hours,
                                focus=trend["focus"])["time"]["end"]
        assert s["time"]["end"] == (max(end, shown) if start <= shown else shown)
        assert max(t for x in s["series"] for t, _ in x["values"]) <= clock.now().isoformat(timespec="minutes")


def test_the_outage_shows_the_maintenance_history_of_what_its_jobs_work_on(c, asked):
    """P5.22d: beside the windows, each asset the outage's jobs work on with its SAP notifications and work orders and
    its downtime, as its own page lists them; an asset with none is left out."""
    got = {x["label"]: x for x in asked["proposal"]["maintenance"]}
    assert list(got) == ["B1-P-2001A", "D1-FT-4002", "C1-XV-3001"]
    [seal] = got["B1-P-2001A"]["notifications"]
    assert seal["text"] == "Mechanical seal leak on midline pump A" and seal["work_orders"][0]["activity"] == "Replace"
    assert [d["label"] for d in got["C1-XV-3001"]["downtime"]] == ["HRDT-0001"]


def test_another_window_is_picked_only_with_a_reason(c, asked):
    eid = asked["exception_id"]
    with pytest.raises(PlanError, match="say why window 2"):
        replan.pick_window(c, eid, 1, "pat")
    c.rollback()
    got = replan.pick_window(c, eid, 1, "pat", "the ILI contractor is booked elsewhere that week")
    assert got["proposal"]["picked"] == 1
    assert any(h["by"] == "pat" and h["did"].startswith("Picked window 2: the ILI") for h in got["history"])
    got = replan.pick_window(c, eid, 0, "pat")  # back to the recommendation, no reason needed
    c.commit()
    assert got["proposal"]["picked"] == 0


def test_approving_a_window_moves_the_outage_and_drafts_the_crews_and_customers_notices(c, asked):
    eid = asked["exception_id"]
    window = asked["proposal"]["windows"][0]
    got = replan.approve(c, eid, "pat")
    c.commit()
    assert got["state"] == "approved"
    start = c.execute("select start_at from plan_project where code = %s", (PIG,)).fetchone()["start_at"]
    assert clock.wall(start).isoformat() == window["start"]  # the window on the plant's clock (tour G, G8)
    row = c.execute("select min(start_at) as a from plan_item where project = %s", (PIG,)).fetchone()
    assert clock.wall(row["a"]).isoformat() == window["start"]
    customers = {n["name"]: n for n in got["notices"] if n["audience"] == "customer"}
    assert set(customers) == {"Northgate Crude Marketing", "Prairie Basin Producers"}
    assert "HR-TSA-102 (transportation) at A1-FT-1010" in customers["Prairie Basin Producers"]["text"]
    assert {n["to"] for n in got["notices"] if n["audience"] == "crew"} >= {"MECH", "ILI", "OPS"}
    assert all(n["sent_at"] is None for n in got["notices"])  # drafts, for a person to send
    assert got["history"][-1]["did"].startswith("Approved window 1 as recommended: 14 jobs moved")
    choice = c.execute("select chosen, recommended, accepted, by from option_choice where exception_id = %s",
                       (eid,)).fetchone()
    assert dict(choice) == {"chosen": "window 1", "recommended": "window 1", "accepted": True, "by": "pat"}
    # Prairie Basin is now hit once: the mainline outage shares its hours with the relief valve test
    prairie = next(x for x in outages.outages(c)["by_customer"] if x["customer"] == "Prairie Basin Producers")
    assert prairie["times"] == 1 and not prairie["flagged"]
    sent = replan.send_notice(c, eid, customers["Prairie Basin Producers"]["n"], "pat")
    c.commit()
    assert sent["notices"][customers["Prairie Basin Producers"]["n"]]["sent_by"] == "pat"


def test_revert_puts_the_outage_back_where_it_was_planned(c, asked):
    eid = asked["exception_id"]
    got = replan.revert(c, eid, "pat")
    c.commit()
    assert got["state"] == "reverted"
    start = c.execute("select min(start_at) as a from plan_item where project = %s", (PIG,)).fetchone()["a"]
    assert clock.wall(start).isoformat() == asked["proposal"]["outage"]["start"]


def test_a_customer_notice_says_the_windows_own_time_and_volume(c):
    """Tour G, G8 and G12, on the relief valve bench test: the window, the moves and the notices read one clock (the
    plant's, which the notices are written in) and one volume (what each customer's notice says it loses there, which
    the window and the Outages card list per customer). Windows that cost the same say so, and a pipeline with no
    wells defers no oil."""
    from fuzer.ops import at_risk

    key = next(o["key"] for o in outages.outages(c)["outages"] if o["title"] == "Relief valve bench test")
    pc = replan.outage_windows(c, key, "pat")
    c.commit()
    p = pc["proposal"]
    w = p["windows"][0]
    assert not re.search(r"(Z|[+-]\d\d:\d\d)$", w["start"]), "a plan time on the plant's clock carries no offset"
    # midnight at the plant, as the bundle plans it, not 06:00 UTC
    assert pc["start"] == p["outage"]["start"] and pc["start"].endswith("T00:00:00")
    # "What was found" on the case gives the same hour: the finding's window is on the plant's clock too
    found = c.execute("select evidence -> 'finding' as f from exception_record where id = %s",
                      (pc["exception_id"],)).fetchone()["f"]
    assert (found["start"], found["end"]) == (pc["start"][:16], pc["until"][:16])
    # the reasons don't repeat the window's end, which its heading shows
    assert not [r for x in p["windows"] for r in x["reasons"] if r.startswith("done ")]
    # windows that cost the customers the same: the recommendation says so, not "least"
    if len({x["usd"] for x in p["windows"]}) == 1:
        assert p["recommend"].startswith("All 3 cost the customers the same ($") and "nearest the plan" in p["recommend"]
    else:
        assert p["recommend"].startswith("Costs the customers least ($")
    [move] = p["moves"]
    assert move["because"] == "window 1" and move["after"]["start"] == w["start"]
    # a pipeline has no wells: no deferred oil, and the basis doesn't talk about wells
    assert at_risk.windows(c)["plant_wells"] == 0
    assert p["kpis"]["before"]["deferred_oil"] is None and p["kpis"]["after"]["deferred_oil"] is None
    assert "well" not in p["basis"] or p["basis"].startswith("its jobs moved")
    said = {x["customer"]: x["volume_bbl"] for x in w["customers"]}
    assert said and all(v > 0 for v in said.values())
    # each customer's volume is what its contracts lose in the window, as the window's hits say
    for name, vol in said.items():
        assert vol == sum(h["volume_bbl"] for h in w["hits"] if h["customer"] == name)
    got = replan.approve(c, pc["exception_id"], "pat")
    c.commit()
    try:
        notices = {n["name"]: n["text"] for n in got["notices"] if n["audience"] == "customer"}
        assert set(notices) == set(said)
        start, end = (datetime.fromisoformat(w[k]).strftime("%a %d %b %H:%M") for k in ("start", "end"))
        for name, text in notices.items():
            assert f"planned from {start} to {end}." in text, "the notice's time is the window's"
            assert sum(int(v.replace(",", "")) for v in re.findall(r"about ([\d,]+) bbl", text)) == said[name]
        # what the job's field operator reads: why it moved, not the job's own name
        row = c.execute("select moved_because from plan_item where id = %s", (move["item_id"],)).fetchone()
        assert row["moved_because"] == "the planner picked a new window for Relief valve bench test"
        # the history says what approving did, and nothing it didn't
        assert got["history"][-1]["did"] == (f"Approved window 1 as recommended: 1 job moved, "
                                             f"{len(got['notices'])} notices drafted")
        # the Outages card, by customer: what this outage alone takes from each, the same as its notice
        rows = {x["customer"]: x for x in outages.outages(c)["by_customer"]}
        for name, vol in said.items():
            assert rows[name]["lost"][key]["volume_bbl"] == vol
    finally:
        replan.revert(c, pc["exception_id"], "pat")
        c.commit()


def test_an_outage_ending_as_a_contract_starts_still_tells_its_customer(c):
    """Tour H, H7: tank A's seal inspection moved to the days before the marine loading contract starts costs no
    customer anything, and no notice was drafted, so Northgate heard nothing of an outage that ends as its contract
    starts. The window says why it costs nothing, Northgate gets a notice all the same, and Outages by person lists the
    outages no one is booked on rather than nothing."""
    tank = next(o["key"] for o in outages.outages(c)["outages"] if o["title"].startswith("Floating roof"))
    pc = replan.outage_windows(c, tank, "pat")
    c.commit()
    # tour H, H15: its similar past work is the tank's, not the mainline shutdown every window case listed
    assert "HRDT-0001" not in {x["key"] for x in pc["proposal"]["past"]}
    [w] = [x for x in pc["proposal"]["windows"] if x["next_to"]][:1]
    assert w["usd"] == 0 and not w["hits"]
    if w["n"]:
        replan.pick_window(c, pc["exception_id"], w["n"], "pat", "before the marine loading starts")
        c.commit()
    [near] = w["next_to"]
    assert near["contract"] == "HR-TML-201" and near["customer"] == "Northgate Crude Marketing" and near["starts"]
    # tour I, I8: how long after it ends, not "just after" for a contract that starts the next day
    assert any(re.fullmatch(r"HR-TML-201 not running then, but starts .+, \d+ hours? after it ends: "
                            r"Northgate Crude Marketing is told", r) for r in w["reasons"]), w["reasons"]
    got = replan.approve(c, pc["exception_id"], "pat")
    c.commit()
    try:
        [notice] = [n for n in got["notices"] if n["audience"] == "customer"]
        assert notice["name"] == "Northgate Crude Marketing"
        # tour I, I8: a plain sentence, not "Your contracts it takes down the supply of, ..."
        assert re.search(r"HR-TML-201 \(.+\) at F1-FT-6010 starts .+, after the outage ends: no loss if the times "
                         r"hold\.", notice["text"]), notice["text"]
        assert "supply of" not in notice["text"]
        # tour I, H7: Outages by customer still lists it under Northgate, at no loss, and it can be moved again
        got_out = outages.outages(c)
        [north] = [x for x in got_out["by_customer"] if x["customer"] == "Northgate Crude Marketing"]
        assert tank in north["outages"] and north["lost"][tank] == {"volume_bbl": None, "usd": None}
        [o] = [o for o in got_out["outages"] if o["key"] == tank]
        assert not o["hits"] and [h["contract"] for h in o["next_to"]] == ["HR-TML-201"]
        nobody = [p for p in outages.outages(c)["by_person"] if p["who"] is None]
        assert nobody and nobody[0]["name"] == "No one booked" and tank in nobody[0]["outages"]
    finally:
        replan.revert(c, pc["exception_id"], "pat")
        c.commit()

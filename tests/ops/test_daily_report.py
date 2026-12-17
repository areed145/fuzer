"""Daily operations report (#98): facts from the day's records, each cited; a trip day leads with the trip;
late records make a new version with what changed; Claude's draft (a recorded one here) is checked for
uncited lines and numbers not in the records; the reporter step and the tools."""

import re
from datetime import date, timedelta

import pytest

from fuzer.agents import mcp_server, worker
from fuzer.core.pack import load_pack
from fuzer.graph import operations
from fuzer.ops import daily_report
from fuzer.workflow import engine

PACK = load_pack("ocant")
pytestmark = pytest.mark.sequence  # (#137) days closed, then late records make a new version, then the draft and the reporter


@pytest.fixture(scope="module")
def conn(ocant_db):
    c = ocant_db.conn
    engine.load_defaults(c)
    yield c


def test_last_week_every_line_cited_and_matching(conn):
    last = date.fromisoformat(operations.as_of(conn))
    assert last.isoformat() == "2025-12-30"
    assert daily_report.recheck_days(last) == [last - timedelta(days=i) for i in range(7)]
    for day in daily_report.recheck_days(last):
        day = day.isoformat()
        out = daily_report.close_day(conn, PACK, day)
        assert out["version"] == 1 and out["item_id"], out
        r = daily_report.get(conn, day)
        assert r["checks"]["ok"], r["checks"]
        assert r["facts"]["day"] == day
        assert "Headline" in r["facts"]["sections"]
        rec = daily_report._day001(conn, day)
        assert f"Oil {float(rec['oil_bbl']):,.0f} bbl" in r["markdown"] and rec["id"] in r["markdown"]
        assert [line for line in r["markdown"].splitlines() if line.startswith("## ")] == \
            [f"## {n}. {s}" for n, s in enumerate(daily_report.OUTLINE, 1)]
    assert daily_report.close_day(conn, PACK, last.isoformat())["changed"] is False  # nothing new: no new version


def test_a_trip_day_leads_with_the_trip(conn):
    daily_report.close_day(conn, PACK, "2024-11-05")
    report = daily_report.get(conn, "2024-11-05")
    head = report["markdown"].split("## 2.")[0]
    headline = report["facts"]["sections"]["Headline"]
    trip = conn.execute("select fuzer_id from golden where field = 'start' and value #>> '{}' = '2024-11-05T05:30'").fetchone()
    assert "Biggest loss: Process trip, 918 bbl oil, back at 10:30" in head and trip["fuzer_id"] in head
    assert any("Biggest loss: Process trip, 918 bbl oil" in fact["text"] for fact in headline)
    assert any("7-day average" in fact["text"] for fact in report["facts"]["sections"]["Production and deferment"])


def test_efficiency_is_the_registered_metric_for_the_report_day(conn):
    """P7.1b, #1349: the report quotes production efficiency from the metric registry for its own day, the figure
    Daily operations shows beside it, and the day's oil is said against the capacity that efficiency is the ratio to,
    never against the reported potential as well (tour F, A8)."""
    from fuzer.core import metrics

    day = "2025-12-20"
    lines = daily_report.facts(conn, PACK, day)["sections"]["Production and deferment"]
    reg = metrics.value(conn, PACK, "production.efficiency", window="1d", at=date.fromisoformat(day))
    assert reg["value"] is not None and reg["as_of"] == day
    eff = [f for f in lines if "production efficiency" in f["text"]]
    assert len(eff) == 1 and eff[0]["values"]["eff"] == reg["value"] and set(reg["refs"]) <= set(eff[0]["cites"]), eff
    # with the volumes it is the ratio of (#1386), which agree with it
    v = eff[0]["values"]
    assert v["oil"] == reg["parts"]["value"] and v["cap"] == reg["parts"]["of"] and reg["parts"]["unit"] == "bbl"
    assert round(100 * v["oil"] / v["cap"], 1) == pytest.approx(reg["value"], abs=0.1)
    assert f"Oil {v['oil']:,} bbl of the {v['cap']:,} bbl the facility could deliver" in eff[0]["text"]
    # one potential (tour F, A8): the day's oil is said against that capacity only, never the reported potential too
    assert eff[0] is lines[0] and not any("potential" in f["text"] for f in lines), lines
    headline = daily_report.facts(conn, PACK, day)["sections"]["Headline"]
    assert headline[0]["text"] == eff[0]["text"]
    assert metrics.value(conn, PACK, "production.efficiency")["as_of"] != day  # the latest is another period


def test_a_gas_figure_frozen_for_a_week_is_said_not_reported(conn):
    """#1386 (tour C, A8): gas 109,476 Mscf on both days read as a reading. Ocant's daily reports give the same gas
    export and flare every day of late December; lift gas changes. The report says the frozen ones are not reported,
    and the Gas produced and Gas flared stats are unknown with that said, not a total of the stuck figure."""
    from fuzer.core import metrics

    day = "2025-12-30"
    lines = [f["text"] for f in daily_report.facts(conn, PACK, day)["sections"]["Production and deferment"]]
    assert any(t.startswith("Lift gas ") and "Gas export" not in t for t in lines), lines
    assert "Gas export and flare not reported: the same figure on each of the last 14 daily reports" in lines
    for key in ("production.gas", "production.flare"):
        v = metrics.value(conn, PACK, key, window="1d", at=date.fromisoformat(day))
        assert v["unknown"] and v["value"] is None and "the reading looks frozen" in v["note"], v
    assert metrics.value(conn, PACK, "production.oil", window="1d", at=date.fromisoformat(day))["value"] == 46997


def test_late_records_make_a_new_version(conn):
    day = "2025-12-29"
    rec = daily_report._day001(conn, day)
    conn.execute("update golden set value = '7000.0'::jsonb where fuzer_id = %s and field = 'oil_bbl'", (rec["id"],))
    out = daily_report.close_day(conn, PACK, day)
    assert out["version"] == 2 and "Production and deferment" in out["changes"] and "Headline" in out["changes"]
    assert any("Oil 7,000 bbl" in a for a in out["changes"]["Headline"]["added"])
    r = daily_report.get(conn, day)
    assert r["versions"] == [1, 2] and daily_report.get(conn, day, 1)["version"] == 1
    conn.rollback()


def test_a_version_drafted_from_other_facts_is_not_shown(conn):
    """P5.26e, #1367: the latest version, drafted before the day's facts changed (late records, or a change to what
    the facts say, as when "99.8% of potential" became the day's production efficiency), is not shown beside the page's
    figures: the plain draft of the facts now is, naming the version. A read stores nothing."""
    day = "2025-12-28"
    daily_report.close_day(conn, PACK, day)
    assert "stale_of" not in daily_report.get(conn, day, pack=PACK)
    conn.execute("update daily_ops_report set markdown = '- Oil 99.8%% of potential [x]', fingerprint = 'old' "
                 "where day = %s", (day,))
    r = daily_report.get(conn, day, pack=PACK)
    assert r["stale_of"] == r["version"] and "99.8%" not in r["markdown"] and r["drafted_by"] == "template"
    assert r["markdown"] == daily_report.render(daily_report.facts(conn, PACK, day)) and r["checks"]["ok"]
    assert daily_report.get(conn, day)["markdown"].startswith("- Oil 99.8%"), "only a read with the pack checks"
    assert daily_report.get(conn, day, r["version"], PACK)["markdown"].startswith("- Oil 99.8%"), "a named version as kept"
    conn.rollback()


GOOD = """# Daily operations report 2024-11-05

## 1. Headline

- Train C tripped at 05:30 on high scrubber level, losing 918 bbl of oil; it was back at 10:30. [{trip}]

## 2. Production and deferment

- Oil was 44,645 bbl against a potential of 45,563 bbl. [{day}]

## 3. Upsets and events

Nothing to report.
"""


def test_claude_draft_is_checked(conn):
    trip = conn.execute("select fuzer_id from golden where field = 'start' and value #>> '{}' = '2024-11-05T05:30'").fetchone()
    day = daily_report._day001(conn, "2024-11-05")["id"]
    good = GOOD.format(trip=trip["fuzer_id"], day=day)
    seen = {}

    def ask(system, user):
        seen["system"], seen["user"] = system, user
        return {"answer": good, "usage": {"cost_usd": 0.05, "input_tokens": 9000, "output_tokens": 600}}

    out = daily_report.redraft(conn, "2024-11-05", ask=ask, comments="lead with the trip")
    assert out["checks"]["ok"], out["checks"]
    assert "square brackets" in seen["system"] and "lead with the trip" in seen["user"] and trip["fuzer_id"] in seen["user"]
    r = daily_report.get(conn, "2024-11-05")
    assert r["drafted_by"] == "claude" and r["usage"]["cost_usd"] == 0.05 and r["seconds"] is not None

    bad = good + "\n- Production will recover to 7,600 bbl tomorrow.\n- Oil was 6,123 bbl. [fz-made-up-0123456789]\n"
    c = daily_report.check(bad, r and daily_report.latest(conn, "2024-11-05")["facts"])
    assert c["uncited_lines"] == ["- Production will recover to 7,600 bbl tomorrow."]
    assert c["unknown_citations"] == ["fz-made-up-0123456789"] and set(c["unknown_numbers"]) == {"7,600", "6,123"}
    bold = re.sub(r"(?m)^## (\d+\. .+)$", r"**\1**", good)  # headings in bold, as Claude sometimes writes them
    assert bold != good and daily_report.check(bold, daily_report.latest(conn, "2024-11-05")["facts"])["ok"]
    assert daily_report.check("**Oil was fine**", daily_report.latest(conn, "2024-11-05")["facts"])["uncited_lines"]


def test_reporter_step_and_tools(conn, monkeypatch):
    day = "2025-12-28"
    item = daily_report.get(conn, day)["item_id"]
    real = daily_report.draft
    monkeypatch.setattr(daily_report, "draft", lambda f, ask=None, comments=None, model=None: real(
        f, lambda s, u: {"answer": daily_report.render(f), "usage": {"cost_usd": 0.01}}, comments))
    conn.commit()
    ran = 0
    while worker.run_once(conn, {"reporter": daily_report.reporter_agent}) and ran < 20:
        ran += 1
    assert ran >= 7, "the reporter drafted each day's report"
    proc = conn.execute("select data from work_process where item_id = %s", (item,)).fetchone()
    tasks = conn.execute("select t.element from work_token t join work_process p on p.id = t.process_id "
                         "where p.item_id = %s and t.state = 'waiting'", (item,)).fetchall()
    assert "draft" in proc["data"] or any(t["element"] == "review" for t in tasks)
    got = mcp_server.get_daily_ops_report(day)
    assert got["day"] == day and got["markdown"].startswith(f"# Daily operations report {day}")
    assert mcp_server.get_daily_ops_report()["day"] == "2025-12-30"
    from fastapi.testclient import TestClient

    from fuzer import api
    client = TestClient(api.app)
    assert client.get("/reports/daily").json()[0]["day"] == "2025-12-30"
    assert client.get("/reports/daily/1999-01-01").status_code == 404
    assert client.get("/reports/daily/latest").json()["day"] == "2025-12-30"  # #1141: the newest, not a failed query
    assert client.get("/reports/daily/yesterday").status_code == 404

    # #242: the Reports page shows where each day's review stands and reviews it in place
    statuses = {d["day"]: d["status"] for d in client.get("/reports/daily").json()}
    assert statuses[day] == "awaiting review"
    rv = client.get(f"/reports/daily/{day}").json()["review"]
    assert rv["status"] == "awaiting review" and rv["step"]["element"] == "review" and rv["step"]["kind"] == "user"
    task = rv["step"]["id"]
    assert client.post(f"/work/tasks/{task}/claim", json={"by": "olga"}).status_code == 200
    r = client.post(f"/work/tasks/{task}/complete", json={"by": "olga", "data": {
        "review_decision": "revise", "review_comments": "lead with the trip"}})
    assert r.status_code == 200, r.text
    rv = client.get(f"/reports/daily/{day}").json()["review"]
    assert rv["status"] == "sent back" and rv["comments"] == "lead with the trip" and rv["step"]["kind"] == "agent"
    while worker.run_once(conn, {"reporter": daily_report.reporter_agent}):
        pass
    rv = client.get(f"/reports/daily/{day}").json()["review"]
    assert rv["status"] == "awaiting review"
    task = rv["step"]["id"]
    client.post(f"/work/tasks/{task}/claim", json={"by": "olga"}).raise_for_status()
    client.post(f"/work/tasks/{task}/complete", json={"by": "olga", "data": {"review_decision": "publish"}}).raise_for_status()
    rv = client.get(f"/reports/daily/{day}").json()["review"]
    assert rv["status"] == "published" and rv["step"] is None
    assert {d["day"]: d["status"] for d in client.get("/reports/daily").json()}[day] == "published"


def test_comparisons_never_read_as_production_values():
    """A change from yesterday or the 7-day average is phrased as above, below or unchanged (#390)."""
    assert daily_report._vs("yesterday's {prev} bbl", 0.0) == "Oil unchanged from yesterday's {prev} bbl"
    up = daily_report._f(daily_report._vs("the 7-day average of {avg} bbl", 20), [], change=20, avg=7452)
    assert up["text"] == "Oil 20 bbl above the 7-day average of 7,452 bbl"
    down = daily_report._f(daily_report._vs("yesterday's {prev} bbl", -35.5), [], change=35.5, prev=7472.0)
    assert down["text"] == "Oil 35.5 bbl below yesterday's 7,472 bbl"

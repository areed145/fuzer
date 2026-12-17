"""Process values around an event through the (synthetic) time-series provider."""

from datetime import datetime

import pytest

from fuzer.analysis import values
from fuzer.core.pack import load_pack
from fuzer.graph import queries
from fuzer.sources import timeseries

PACK = load_pack("ocant")


@pytest.fixture(scope="module")
def conn(ocant_db):
    c = ocant_db.conn
    yield c


def test_synthetic_values_are_deterministic_and_show_upsets(ocant_data):
    p = timeseries.SyntheticProvider(ocant_data)
    start, end = datetime(2024, 1, 20), datetime(2024, 3, 9)
    point = "OK_GGCP:20-VT-2200B.PV"
    a = p.values(point, "mm/s", start, end, 30, [])
    assert a == p.values(point, "mm/s", start, end, 30, [])
    quiet = [v for t, v in a if t < "2024-02-20"]
    peak = max(v for t, v in a if "2024-03-08T10" <= t <= "2024-03-08T14")
    assert peak > max(quiet) * 1.2  # vibration climbs into the trip


def test_values_around_an_incident(conn):
    inc = next(i for i in queries.incidents(conn, queries.resolve_ref(conn, PACK, "20-K-2200B"))["items"]
               if i["start"] == "2024-03-14")
    out = values.around(conn, inc["id"])
    assert out["upsets"] and out["series"]
    points = {s["point"] for s in out["series"]}
    assert "OK_GGCP:20-VT-2200B.PV" in points  # the unit's own instruments
    assert all(len(s["values"]) == 145 for s in out["series"])  # 72 h at 30 min


def test_unknown_or_unconfigured_provider_is_explicit(monkeypatch):
    monkeypatch.setenv("FUZER_TIMESERIES", "osisoft")
    with pytest.raises(ValueError, match="synthetic, pi, adx or none"):
        timeseries.provider()
    monkeypatch.setenv("FUZER_TIMESERIES", "pi")
    monkeypatch.delenv("FUZER_PI_WEB_API_URL", raising=False)
    with pytest.raises(ValueError, match="pi_web_api connection"):
        timeseries.provider()


def test_values_of_one_timeseries(conn):
    ts = conn.execute("select fuzer_id from entity_key where kind = 'timeseries' and key = 'OK_GGCP:20-VT-2200B.PV'"
                      ).fetchone()["fuzer_id"]
    out = values.around(conn, ts)
    assert [s["point"] for s in out["series"]] == ["OK_GGCP:20-VT-2200B.PV"]
    # centred on the latest incident on the compressor it measures, shaded
    latest = queries.incidents(conn, queries.resolve_ref(conn, PACK, "20-K-2200B"))["items"][0]
    assert out["centre"][:10] == latest["start"] and out["centre"] in out["upsets"]
    week = values.around(conn, ts, "2024-02-03T14:00", hours_before=144, hours_after=24)
    assert week["step_minutes"] == 120 and len(week["series"][0]["values"]) == 85


def test_auto_step():
    assert [timeseries.auto_step(h) for h in (24, 72, 168, 720)] == [10, 30, 120, 360]


def test_direct_points_of_a_tag(conn):
    unit = queries.resolve_ref(conn, PACK, "20-K-2200B")
    vt = queries.resolve_ref(conn, PACK, "20-VT-2200B")
    whole = values.around(conn, unit)
    own = values.around(conn, vt, direct=True)
    assert {s["point"] for s in own["series"]} == {"OK_GGCP:20-VT-2200B.PV"}
    assert len(whole["series"]) > 1
    assert own["upsets"] and own["centre"] in own["upsets"]  # the latest incident on the compressor


def test_window_with_nothing_to_centre_on_follows_the_data_not_the_clock(conn):
    """Synthetic values default to the loaded data's last day, so they line up with its records (#389); a live
    historian still defaults to now."""
    from datetime import date

    from fuzer.graph import operations

    last = operations.data_through(conn)
    assert last == "2025-12-30"
    synthetic, live = type("S", (), {"name": "synthetic"})(), type("P", (), {"name": "pi"})()
    assert values._latest(conn, synthetic, 24) == f"{last}T00:00"  # 48 h before to 24 h after: ends with the last day
    assert values._latest(conn, synthetic, 12) == f"{last}T12:00"
    assert values._latest(conn, live, 24)[:10] == date.today().isoformat()


def test_no_trend_value_is_later_than_now(conn, ocant_data, monkeypatch):
    """#1350: a trend asked for hours past now (a case's window, "Later", the loaded data's last day) ends at now on the
    plant's clock. The provider itself is not capped: detectors read it in data time, which a replay or a rolled-forward
    scenario puts past the wall clock."""
    from datetime import timedelta

    from fuzer.core import clock

    monkeypatch.setattr(clock, "name", lambda: "America/Chicago")  # hours behind UTC: now is the plant's wall clock
    p = timeseries.SyntheticProvider(ocant_data)
    now = clock.now()
    inc = next(i for i in queries.incidents(conn, queries.resolve_ref(conn, PACK, "20-K-2200B"))["items"])
    out = values.around(conn, inc["id"], at=(now + timedelta(hours=3)).isoformat(timespec="minutes"),
                        hours_before=12, hours_after=6, src=p)
    assert out["series"] and out["end"] <= clock.now().isoformat(timespec="minutes")
    assert max(t for s in out["series"] for t, _ in s["values"]) <= clock.now().isoformat(timespec="minutes")


def test_a_live_window_ends_at_now_and_history_keeps_its_own_time(conn, monkeypatch):
    """Tour H (H11): a diagnosis said an anti-surge valve "has read 0% since 12-02 07:30", the next morning: the
    synthetic historian has values for tomorrow, and the tools' window ran to the end of the data's today or past it.
    While the data's today is the plant's today, a window never runs past now; history keeps its own time."""
    from datetime import timedelta

    from fuzer.analysis import calcs, signals
    from fuzer.core import clock
    from fuzer.graph import operations

    monkeypatch.setattr(operations, "as_of", lambda conn: clock.today().isoformat())
    now = clock.now()
    # detectors read the data's whole day (their sweeps and episode keys don't move with the hour); evidence stops at now
    assert calcs.window_of(conn, 1)[1] == datetime.combine(clock.today() + timedelta(days=1), datetime.min.time())
    later = (now + timedelta(hours=20)).isoformat(timespec="minutes")
    assert signals.window(conn, None, later, 1)[1] <= clock.now().isoformat(timespec="minutes")
    assert signals.window(conn, None, None, 1)[1] <= clock.now().isoformat(timespec="minutes")
    _, until = signals.window(conn, (now - timedelta(days=1)).isoformat(timespec="minutes"), None, 14)
    assert until <= clock.now().isoformat(timespec="minutes")
    monkeypatch.setattr(operations, "as_of", lambda conn: "2024-03-14")
    assert calcs.window_of(conn, 1)[1] == datetime(2024, 3, 15)

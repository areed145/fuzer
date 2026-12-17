"""Measurements (#62): well tests, lab results and wall thickness readings land in the measurement
table against the wells, tags and pipelines they were taken on, in stored units, and show up next to
process values (API, troubleshooting brief, MCP)."""


from datetime import date

import pytest
from fastapi.testclient import TestClient

from fuzer.agents import mcp_server
from fuzer.core import units
from fuzer.core.pack import load_pack
from fuzer.graph import measurements, queries
from fuzer.sources import mappings

PACK = load_pack("ocant")


@pytest.fixture(scope="module")
def conn(ocant_db):
    c = ocant_db.conn
    c.stats = ocant_db.built.stats
    yield c


def fid(conn, ref):
    return queries.resolve_ref(conn, PACK, ref)


def test_units_from_reference_data():
    assert round(units.normalise(12.7, "mm")[0], 4) == 0.5 and units.normalise(12.7, "mm")[1] == "in"
    assert units.normalise(6.89, "barg")[1] == "psig" and round(units.normalise(6.89, "barg")[0]) == 100
    assert units.normalise(862, "kg/m3")[1] == "API" and round(units.normalise(862, "kg/m3")[0], 1) == 32.5
    assert units.normalise(-10, "degC") == (14.0, "degF") and units.normalise(0.5, "in") == (0.5, "in")
    assert units.normalise(3, "% vol") == (3, "%") and units.normalise(3, "furlongs") == (3, "furlongs")
    assert units.reading("<5") == (5.0, "<") and units.reading("1,250") == (1250.0, None)
    assert units.reading("n/a") is None and units.reading("") is None


def test_mapping_reads_one_row_into_several_quantities():
    m = mappings.load()[("ec", "well_test")]
    out = m.measure("WT-1", {"well": "OK-J03-02", "test_date": "2025-06-12", "oil_bbld": "41.5",
                             "water_cut_pct": "72", "gor_scf_bbl": "120", "lift_gas_mscfd": "", "whp_psig": "18"}, PACK)
    assert [(x.quantity, x.value, x.unit) for x in out] == [
        ("oil_rate", 41.5, "bbl/d"), ("water_cut", 72.0, "%"), ("gor", 120.0, "scf/bbl"), ("wellhead_pressure", 18.0, "psig")]
    assert out[0].of == [("well", "OK-J03-02")] and out[0].method == "well test" and out[0].record == "ec:well_test:WT-1"

    lab = mappings.load()[("lims", "result")].measure("S1>oil_in_water", {
        "tag": "10-V-2001", "well": "", "sample_point": "water outlet", "sampled_at": "2025-07-01T09:00:00",
        "analyte": "oil_in_water", "result": "<5", "unit": "mg/l", "method": "IR"}, PACK)
    assert [(x.quantity, x.value, x.qualifier, x.unit, x.location) for x in lab] == [
        ("oil_in_water", 5.0, "<", "mg/L", "water outlet")]
    assert lab[0].of[0][0] == "tag"


def test_measurements_land_on_wells_tags_and_pipelines(conn):
    assert conn.stats["measurements"] > 20000 and conn.stats["unresolved_measurements"] == {}
    kinds = {r["kind"] for r in conn.execute("select distinct e.kind from measurement m join entity e using (fuzer_id)")}
    # sales points and manifolds have ratings; the field has its PVT study (#365); loops their dated settings (#358);
    # the platforms have the flare EC allocates to them
    assert kinds == {"well", "tag", "pipeline", "allocation_node", "facility", "control_loop", "area"}
    # Older surveys reported in mm are stored in inches, with what the source said kept.
    old = conn.execute("select value, unit, reported from measurement where quantity = 'wall_thickness' "
                       "and at < '2021-01-01' limit 1").fetchone()
    assert old["unit"] == "in" and old["reported"].endswith(" mm") and 0.2 < old["value"] < 1.2


def test_well_test_history_and_the_planted_stories(conn):
    well = fid(conn, "OK-J03-02")
    out = measurements.for_entity(conn, well)
    by = {s["quantity"]: s for s in out["series"]}
    assert {"oil_rate", "water_cut", "chloride"} <= set(by)
    assert by["oil_rate"]["count"] == 24 and by["oil_rate"]["of"]["id"] == well
    chloride = [v["value"] for v in by["chloride"]["values"]]
    assert sum(chloride[-5:]) / 5 > 1.5 * sum(chloride[:5]) / 5  # formation water after the breakthrough

    # J03's flowline loses wall much faster than the others.
    rates = {}
    for r in conn.execute("select distinct fuzer_id from measurement m join entity e using (fuzer_id) "
                          "where e.kind = 'pipeline'"):
        s = measurements.for_entity(conn, r["fuzer_id"], "wall_thickness")["series"]
        rates[r["fuzer_id"]] = min(x["per_year"] for x in s)
    worst = min(rates, key=rates.get)
    assert rates[worst] < -0.0138 and sorted(rates.values())[1] > -0.0079  # in a year: 0.35 and 0.2 mm
    assert "production flowline" in queries.entity(conn, worst, per_group=1)["golden"]["description"]["value"]
    # After the breakthrough it loses wall faster still: the November follow-up survey is the thinnest yet at every
    # CML, and the loss since the summer survey runs well above the line's long-term rate.
    for s in measurements.for_entity(conn, worst, "wall_thickness")["series"]:
        *_, summer, follow_up = s["values"]
        assert follow_up["at"][:10] == "2025-11-18" and summer["at"][:4] == "2025"
        days = (date.fromisoformat(follow_up["at"][:10]) - date.fromisoformat(summer["at"][:10])).days
        assert (summer["value"] - follow_up["value"]) / days * 365.25 > 1.5 * -s["per_year"]


def test_tag_page_brief_and_mcp(conn):
    sep = fid(conn, "10-V-2001")
    series = measurements.for_entity(conn, sep)["series"]
    assert {(s["quantity"], s["location"]) for s in series} >= {
        ("oil_in_water", "HP separator water outlet"), ("bsw", "HP separator oil outlet"), ("wall_thickness", "CML-01")}
    oiw = next(s for s in series if s["quantity"] == "oil_in_water")
    assert oiw["latest"]["value"] > 30  # up since the breakthrough

    from fuzer import api

    client = TestClient(api.app)
    r = client.get(f"/entities/{sep}/measurements", params={"quantity": "oil_in_water", "since": "2025-01-01"})
    assert r.status_code == 200 and {s["quantity"] for s in r.json()["series"]} == {"oil_in_water"}
    assert all(v["at"] >= "2025-01-01" for v in r.json()["series"][0]["values"])

    from fuzer.agents import assistant

    brief = assistant.brief(conn, PACK, sep)
    assert any(s["quantity"] == "oil_in_water" and len(s["recent"]) == 3 for s in brief["measurements"])
    assert "values" not in brief["measurements"][0]

    got = mcp_server.measurements("OK-J03-02", quantity="water_cut")
    assert got["series"][0]["quantity"] == "water_cut" and got["series"][0]["unit"] == "%"

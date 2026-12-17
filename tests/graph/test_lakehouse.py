"""The register in the Databricks oil & gas data model (graph/lakehouse.py, standards/databricks_oil_gas.yaml)."""

import csv

import yaml

from fuzer.graph import lakehouse
from fuzer.resources import PACKAGE

ONTOLOGY = yaml.safe_load((PACKAGE / "core" / "ontology.yaml").read_text())


def test_every_kind_has_a_table_or_a_reason():
    prof = lakehouse.profile()
    mapped = {k for t in prof["products"].values() for k in t["kind"]}
    assert set(ONTOLOGY["kinds"]) - mapped - set(prof["unmapped"]) == set()
    assert mapped <= set(ONTOLOGY["kinds"]) and set(prof["unmapped"]) <= set(ONTOLOGY["kinds"])
    assert mapped.isdisjoint(prof["unmapped"])


def test_refs_walk_declared_links_to_profiled_tables():
    prof = lakehouse.profile()["products"]
    for name, t in prof.items():
        assert t["fit"] in ("exact", "partial") and (t["fit"] == "exact" or t.get("note")), name
        assert t["key"] not in t.get("columns", {}), name
        for ref, path in t.get("refs", {}).items():
            assert lakehouse.target(ref) in prof, f"{name}.{ref}"
            assert all(step.lstrip("~") in ONTOLOGY["relations"] for step in path), f"{name}.{ref}"


def test_ocant_fills_every_mapped_column_and_key(ocant_db):
    got = lakehouse.check(ocant_db.conn)
    assert got["undeclared"] == []
    tables = {t["table"]: t for t in got["tables"]}
    assert tables["customer_term_contract"]["rows"] == 0  # Ocant exports no contracts; Harrier does
    for t in got["tables"]:
        if not t["rows"]:
            continue
        assert t["filled"][next(iter(t["filled"]))] > 0.9, t["table"]  # the key: every row is named
        assert all(v > 0 for v in t["filled"].values()), (t["table"], t["filled"])
        assert all(v > 0 for v in t["linked"].values()), (t["table"], t["linked"])
        assert 0 < t["coverage"] <= 1
    assert tables["work_order"]["linked"] == {"equipment_id": 1.0, "asset_id": 1.0}
    assert tables["well_test"]["rows"] == got["kinds"][0]["entities"]  # the largest kind on Ocant
    assert 0 < got["entities_in_model"] < got["entities"]
    assert sum(c["cases"] for c in got["cases"]) == ocant_db.conn.execute(
        "select count(*) n from work_item").fetchone()["n"]


def test_export_writes_tables_whose_keys_join(ocant_db, tmp_path):
    written = lakehouse.export(ocant_db.conn, tmp_path)
    assert written["well_test"] > 0 and written["customer_term_contract"] == 0
    ids = {}
    rows = {}
    for name in written:
        with open(tmp_path / f"{name}.csv", encoding="utf-8") as f:
            rows[name] = list(csv.DictReader(f))
        ids[name] = {r[f"{name}_id"] for r in rows[name]}
        assert len(ids[name]) == written[name], name
    for name, t in lakehouse.profile()["products"].items():
        for ref in t.get("refs", {}):
            values = {r[ref] for r in rows[name] if r[ref]}
            assert values <= ids[lakehouse.target(ref)], f"{name}.{ref}"
    downtime = {r["event_number"]: r for r in rows["downtime_event"]}
    assert all(r["start_timestamp"] for r in downtime.values())

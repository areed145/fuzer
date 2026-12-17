"""The source catalog's API (#225), as the Sources page uses it: a new table found, profiled, mapped, previewed,
approved, scheduled and loaded with no repository change; checks that hold a load; mapping drafts with impact,
approval and rollback; rules; health and the alerts it raises to owners; lineage of a golden value."""

import os
import shutil
import tempfile
from pathlib import Path

import pytest

from fuzer.core import db

pytestmark = pytest.mark.sequence


@pytest.fixture(scope="module")
def client(ocant_data):
    from fastapi.testclient import TestClient

    data = Path(tempfile.mkdtemp(prefix="fzcatapi"))
    shutil.copytree(ocant_data, data, dirs_exist_ok=True)
    mp = pytest.MonkeyPatch()
    mp.delenv("FUZER_DATABASE_URL", raising=False)
    mp.setenv("FUZER_PGDATA", os.environ.get("FUZER_PGDATA") or tempfile.mkdtemp(prefix="fzpg"))
    mp.setenv("FUZER_DATA_DIR", str(data))
    with db.connect() as c:
        db.reset(c)
        from fuzer.core import projects
        from fuzer.sources import catalog

        projects.save(c, "ocant", {"pack": "ocant"}, "tests")

        catalog.seed(c)
        c.commit()
    from fuzer import api

    with TestClient(api.app) as cl:
        cl.data = data
        yield cl
    mp.undo()


def ok(r):
    assert r.status_code == 200, r.text
    return r.json()


def test_a_new_source_from_the_api_alone(client):
    cat = ok(client.get("/sources/catalog"))
    sap = next(s for s in cat["systems"] if s["name"] == "sap")
    files = next(c for c in sap["connections"] if c["type"] == "folder")
    assert {d["name"] for d in sap["datasets"]} >= {"sap_equipment", "sap_floc"}
    assert "pi_web_api" in cat["types"]["connections"] and "not_null" in cat["check_kinds"]

    (client.data / "vendor_pumps.csv").write_text("pump_id,tag,make,model,rated_hp\nVP1,20-P-1001A,Acme,AX-1,55\n"
                                                  "VP2,20-P-1001B,Acme,AX-1,-5\n")
    assert "vendor_pumps" in ok(client.get(f"/sources/connections/{files['id']}/discover"))["uncovered"]
    test = ok(client.post(f"/sources/connections/{files['id']}/test"))
    assert test["ok"] and [s["step"] for s in test["steps"]] == ["reach", "list", "read"]
    tested = next(c for s in ok(client.get("/sources/catalog"))["systems"]
                  for c in s["connections"] if c["id"] == files["id"])
    assert tested["last_test"]["ok"] and tested["last_tested_at"]
    ok(client.patch(f"/sources/connections/{files['id']}", json={
        "values": {"config": {"path": str(client.data)}}, "by": "ana", "reason": "explicit source folder",
    }))
    changed = next(c for s in ok(client.get("/sources/catalog"))["systems"]
                   for c in s["connections"] if c["id"] == files["id"])
    assert changed["last_test"] is None and changed["last_tested_at"] is None
    ok(client.patch(f"/sources/connections/{files['id']}", json={
        "values": {"config": files["config"]}, "by": "ana", "reason": "restore project data folder",
    }))

    sug = ok(client.post("/sources/vendor_pumps/suggest", json={"claude": False}))
    loaded = ok(client.post("/sources/vendor_pumps/load", json={"yaml": sug["yaml"], "by": "ana"}))
    assert loaded["loaded"] == ["vendor_pumps"] and loaded["inserted"] == 2

    d = ok(client.get("/sources/datasets/vendor_pumps"))
    assert d["dataset"]["status"] == "active" and len(d["runs"]) == 1 and d["profiles"][0]["rows"] == 2
    assert d["mappings"][0]["current"] and d["mappings"][0]["author"] == "ana"

    assert client.patch("/sources/datasets/vendor_pumps", json={"values": {"schedule": "hourly"}, "by": "ana"}).status_code == 400
    ok(client.patch("/sources/datasets/vendor_pumps", json={"values": {"schedule": "0 * * * *", "owner": "ana"},
                                                             "by": "ana", "reason": "the vendor sends it hourly"}))
    hist = ok(client.get("/sources/datasets/vendor_pumps"))["history"]
    assert hist[0]["new"] == {"schedule": "0 * * * *", "owner": "ana"} and hist[0]["reason"] == "the vendor sends it hourly"

    # a blocking range check holds the next load
    ok(client.post("/sources/datasets/vendor_pumps/checks",
                   json={"kind": "range", "column": "rated_hp", "params": {"min": 0}, "blocking": True, "by": "ana"}))
    held = ok(client.post("/sources/datasets/vendor_pumps/run", params={"full": "true"}))
    assert held["held"] == ["vendor_pumps"]
    chk = ok(client.get("/sources/datasets/vendor_pumps"))["checks"][0]
    assert chk["last_ok"] is False and chk["last_value"] == 1.0

    # a draft mapping: impact, approve, roll back
    text = d["mappings"][0]["yaml"]
    first = d["mappings"][0]["id"]
    draft = ok(client.post("/sources/mappings", json={"yaml": text + "\n# reviewed\n", "by": "ben", "note": "reviewed"}))
    assert draft["status"] == "draft"
    imp = ok(client.post("/sources/impact", json={"version_id": draft["id"]}))
    assert imp["records"] == 2 and imp["fields"]["changed"] == 0
    ok(client.post(f"/sources/mappings/{draft['id']}/approve", json={"by": "ben"}))
    ok(client.post(f"/sources/mappings/{first}/rollback", json={"by": "ben", "reason": "back"}))
    vers = ok(client.get("/sources/datasets/vendor_pumps"))["mappings"]
    assert vers[0]["current"] and vers[0]["parent_id"] == first

    ok(client.post("/sources/datasets/vendor_pumps/pause", json={"by": "ana"}))
    assert ok(client.get("/sources/datasets/vendor_pumps"))["dataset"]["status"] == "paused"
    ok(client.post("/sources/datasets/vendor_pumps/resume", json={"by": "ana"}))
    assert ok(client.get("/sources/audit", params={"object": "check"}))


def test_catalog_view_never_initializes_or_mutates_configuration(client, monkeypatch):
    from fuzer.sources import catalog

    def reject_initialization(*args, **kwargs):
        raise AssertionError("Page viewing must not initialize configuration")

    monkeypatch.setattr(catalog, "ensure", reject_initialization)
    with db.connect() as conn:
        before = conn.execute("select count(*) as n from source_audit").fetchone()["n"]
    assert client.get("/sources/catalog").status_code == 200
    with db.connect() as conn:
        assert conn.execute("select count(*) as n from source_audit").fetchone()["n"] == before


@pytest.mark.parametrize("endpoint", ["datasets/{name}/run", "{name}/load"])
def test_load_entrypoints_share_missing_paused_and_unavailable_semantics(client, endpoint):
    from fuzer.sources import catalog

    def load(name):
        return client.post("/sources/" + endpoint.format(name=name), json={})

    assert load("not_a_dataset").status_code == 404
    with db.connect() as conn:
        d = catalog.dataset(conn, "sap_equipment")
        catalog.update_dataset(conn, "sap_equipment", "test", location="absent_ingestion_parity.csv")
        conn.commit()
        before = len(catalog.runs(conn, "sap_equipment"))
    try:
        unavailable = load("sap_equipment")
        assert unavailable.status_code == 404 and "inspect Sources connection" in unavailable.json()["detail"]
        with db.connect() as conn:
            assert len(catalog.runs(conn, "sap_equipment")) == before
            catalog.pause(conn, "sap_equipment", "test")
            conn.commit()
        result = ok(load("sap_equipment"))
        assert result["paused"] == ["sap_equipment"] and result["loaded"] == [] and result["records"] == 0
    finally:
        with db.connect() as conn:
            catalog.update_dataset(conn, "sap_equipment", "test", location=d["location"])
            catalog.resume(conn, "sap_equipment", "test")
            conn.commit()


@pytest.mark.parametrize("endpoint", ["datasets/{name}/run", "{name}/load"])
def test_load_entrypoints_return_the_shared_result_once_and_propagate_failure(client, endpoint, monkeypatch):
    from fuzer.sources import ingest

    calls = []
    result = {"loaded": [], "held": ["sap_equipment"], "unchanged": [], "paused": [],
              "records": 0, "inserted": 0, "updated": 0, "removed": 0, "unmapped": [],
              "profile_drift": {"sap_equipment": {"changed": True}}}

    def run(conn, data, exports, **kwargs):
        calls.append((exports, kwargs))
        return result

    monkeypatch.setattr(ingest, "ingest", run)
    url = "/sources/" + endpoint.format(name="sap_equipment")
    assert ok(client.post(url, json={})) == result
    assert calls == [(["sap_equipment"], {"trigger": "api", **({"full": False} if endpoint.startswith("datasets/") else {})})]

    def fail(*args, **kwargs):
        calls.append("failed")
        raise RuntimeError("connector read failed")

    monkeypatch.setattr(ingest, "ingest", fail)
    with pytest.raises(RuntimeError, match="connector read failed"):
        client.post(url, json={})
    assert calls[-1] == "failed" and len(calls) == 2  # no hidden execution or retry

def test_rules_health_alerts_and_lineage(client):
    from fuzer.core.pack import load_pack
    from fuzer.ops import pipeline
    from fuzer.sources import alerts, ingest

    with db.connect() as conn:
        ingest.ingest(conn, client.data)
        pipeline.rebuild(conn, load_pack("ocant"))

    r = ok(client.get("/sources/rules"))
    assert any(x["name"] == "sap" and x["rank"] for x in r["ranks"]) and any(x["scope"] == "match" for x in r["rules"])
    ok(client.put("/sources/rules/field/description", json={"config": {"priority": ["review", "maximo", "sap"]}, "by": "ana"}))
    assert client.put("/sources/rules/match/equipment", json={"config": {"auto_accept": 2}, "by": "ana"}).status_code == 400
    ok(client.put("/sources/systems/maximo/rank", json={"rank": 5, "by": "ana"}))

    h = {x["dataset"]: x for x in ok(client.get("/sources/health"))}
    assert h["sap_equipment"]["state"] == "ok" and h["sap_equipment"]["coverage_pct"] is not None
    assert ok(client.get("/sources/matching", params={"source": "sap"}))[0]["stats"]["records"] > 0

    ok(client.patch("/sources/datasets/sap_equipment", json={"values": {"expected_hours": 1}, "by": "ana"}))
    with db.connect() as conn:
        conn.execute("update source_dataset set loaded_at = now() - interval '2 hours' where name = 'sap_equipment'")
        out = alerts.check(conn, ["sap_equipment"])
        conn.commit()
        assert out["opened"] == ["sap_equipment: stale"]
        # a source problem's case runs as queue_item (#509), which keeps what was raised under payload.start
        item = conn.execute("select *, coalesce(payload->'start', payload) as raised from work_item "
                            "where type = 'source_issue' and state = 'open' "
                            "and coalesce(payload->>'dataset', payload->'start'->>'dataset') = 'sap_equipment'").fetchone()
        held = conn.execute("select assignee from work_item where type = 'source_issue' and payload->>'dataset' = "
                            "'vendor_pumps'").fetchone()
        assert held["assignee"] == "ana"  # the held load in the test before went to the dataset's owner
        assert item["role"] == "data_steward" and item["raised"]["dataset"] == "sap_equipment"
        assert conn.execute("select process_key from work_process where item_id = %s",
                            (item["id"],)).fetchone()["process_key"] == "queue_item"  # with the role's SLA
        assert ok(client.get("/sources/datasets/sap_equipment"))["work_items"][0]["id"] == item["id"]
        assert alerts.check(conn, ["sap_equipment"])["opened"] == []  # once per problem
    ok(client.patch("/sources/datasets/sap_equipment", json={"values": {"expected_hours": None}, "by": "ana"}))
    with db.connect() as conn:
        assert alerts.check(conn, ["sap_equipment"])["closed"] == ["sap_equipment: stale"]

    with db.connect() as conn:
        fid = conn.execute("select fuzer_id from golden where field = 'manufacturer' and source = 'sap' limit 1"
                           ).fetchone()["fuzer_id"]
    w = ok(client.get(f"/sources/why/{fid}/manufacturer"))
    assert w["source"] == "sap" and any(a["wins"] and a["run"] for a in w["assertions"])
    assert client.get(f"/sources/why/{fid}/no_such_field").status_code == 404

    from fuzer.agents.capabilities import sources

    assert any(x["dataset"] == "sap_equipment" for x in sources.source_health())
    assert sources.why_value(fid, "manufacturer")["source"] == "sap"


def test_add_a_source_from_another_folder(client, ocant_data, tmp_path):
    """The Add a source flow: a new system, a folder connection to a lake outside the data folder, its tables, a
    preview with a suggested mapping for the system and a date-format hint, then save and load in one step."""
    from fakeplant import schedules

    schedules.write(ocant_data, tmp_path / "lake")
    ok(client.post("/sources/systems", json={"name": "schedule", "values": {"kind": "planning"}, "by": "ana"}))
    c = ok(client.post("/sources/systems/schedule/connections",
                       json={"name": "lake", "type": "folder", "config": {"path": str(tmp_path / "lake")}, "by": "ana"}))
    t = ok(client.get(f"/sources/connections/{c['id']}/tables"))
    assert t["tables"][0] == {"table": "project_schedules", "dataset": None}

    p = ok(client.get(f"/sources/connections/{c['id']}/tables/project_schedules"))
    assert p["connector"] == "delta" and len(p["sample"]) == 8 and p["covered_by"] is None
    assert p["date_hint"]["date_format"] == "%d/%m/%Y"
    assert p["suggested"]["key"] == "activity_id" and "source: schedule" in p["suggested"]["yaml"]
    ok(client.patch("/sources/systems/schedule", json={"values": {"date_format": "%d/%m/%Y"}, "by": "ana"}))
    assert ok(client.get(f"/sources/connections/{c['id']}/tables/project_schedules"))["date_hint"] is None

    bad = client.post(f"/sources/connections/{c['id']}/tables/project_schedules",
                      json={"yaml": p["suggested"]["yaml"].replace("source: schedule", "source: other"), "by": "ana"})
    assert bad.status_code == 400 and "system's name" in bad.json()["detail"]
    out = ok(client.post(f"/sources/connections/{c['id']}/tables/project_schedules",
                         json={"yaml": p["suggested"]["yaml"], "values": {"owner": "ana", "schedule": "0 6 * * *"},
                               "by": "ana"}))
    assert out["load"]["held"] == ["project_schedules"]  # the export repeats one activity id
    assert out["run"]["detail"]["checks"][0]["kind"] == "duplicate keys" and out["health"]["state"] == "held"
    d = ok(client.get("/sources/datasets/project_schedules"))["dataset"]
    assert d["connection_id"] == c["id"] and d["owner"] == "ana" and d["source"] == "schedule"
    assert ok(client.get(f"/sources/connections/{c['id']}/tables"))["tables"][0]["dataset"] == "project_schedules"


def test_a_table_folder_as_the_path_and_undoing_a_dataset(client, ocant_data, tmp_path):
    """A connection pointed at the Delta table folder itself offers that table (never its part files); a dataset
    added by mistake is deleted with its records; a connection in use can't be deleted."""
    from fakeplant import schedules

    schedules.write(ocant_data, tmp_path / "lake")
    ok(client.post("/sources/systems", json={"name": "msproject", "by": "ana"}))
    c = ok(client.post("/sources/systems/msproject/connections", json={
        "name": "table", "type": "folder", "config": {"path": str(tmp_path / "lake" / "project_schedules")}, "by": "ana"}))
    assert ok(client.get(f"/sources/connections/{c['id']}/tables"))["tables"] == [{"table": "project_schedules", "dataset": None}]
    assert ok(client.post(f"/sources/connections/{c['id']}/test"))["ok"]
    p = ok(client.get(f"/sources/connections/{c['id']}/tables/project_schedules"))
    out = ok(client.post(f"/sources/connections/{c['id']}/tables/project_schedules",
                         json={"yaml": p["suggested"]["yaml"].replace("dataset: project_schedules", "dataset: p6_schedules"),
                               "by": "ana"}))
    assert out["dataset"] == "p6_schedules" and out["load"]["held"] == ["p6_schedules"]

    assert client.delete(f"/sources/connections/{c['id']}", params={"by": "ana"}).status_code == 400  # in use
    gone = ok(client.delete("/sources/datasets/p6_schedules", params={"by": "ana", "reason": "added by mistake"}))
    assert gone["deleted"] == "p6_schedules"
    assert client.get("/sources/datasets/p6_schedules").status_code == 404
    with db.connect() as conn:
        assert not conn.execute("select 1 from mapping_version where source = 'msproject'").fetchone()
    ok(client.delete(f"/sources/connections/{c['id']}", params={"by": "ana"}))
    ok(client.delete("/sources/systems/msproject", params={"by": "ana"}))
    assert ok(client.get("/sources/audit", params={"object": "system"}))[0]["action"] == "delete"


def test_what_a_dataset_page_shows(client, ocant_data, tmp_path):
    """The dataset page's extras (#225 UI): suggested checks from the profile, its open work items and review items,
    a readable connection, whether a rebuild is needed; a held-load review item can be answered; a system added
    from the page gets no connection until it needs one; datasets whose data isn't here say so."""
    from fakeplant import schedules

    schedules.write(ocant_data, tmp_path / "lake")
    sys_ = ok(client.post("/sources/systems", json={"name": "plan", "by": "ana"}))
    assert sys_["name"] == "plan"
    cat = ok(client.get("/sources/catalog"))
    plan = next(s for s in cat["systems"] if s["name"] == "plan")
    assert plan["connections"] == []  # no automatic files connection
    files = next(c for s in cat["systems"] if s["name"] == "sap" for c in s["connections"])
    assert files["display"].startswith("project data folder (")
    absent = [d["name"] for s in cat["systems"] for d in s["datasets"] if not d["present"]]
    assert "adx_series" in absent and "sap_equipment" not in absent  # no ADX export in this folder

    c = ok(client.post("/sources/systems/plan/connections",
                       json={"name": "lake", "type": "folder", "config": {"path": str(tmp_path / "lake")}, "by": "ana"}))
    p = ok(client.get(f"/sources/connections/{c['id']}/tables/project_schedules"))
    yaml_text = p["suggested"]["yaml"].replace("dataset: project_schedules", "dataset: plan_schedules")
    ok(client.post(f"/sources/connections/{c['id']}/tables/project_schedules", json={"yaml": yaml_text, "by": "ana"}))
    d = ok(client.get("/sources/datasets/plan_schedules"))
    assert d["connection_display"] == str(tmp_path / "lake")
    assert d["reviews"] and d["reviews"][0]["kind"] == "check"
    assert d["work_items"] and "held" in d["work_items"][0]["title"]
    kinds = {(s["kind"], s["column"]) for s in d["suggested_checks"]}
    assert ("range", "percent_complete") in kinds and ("accepted", "status") in kinds and ("row_count", None) in kinds

    rid = d["reviews"][0]["id"]
    ok(client.post(f"/review/{rid}", json={"decision": "accept", "by": "ana"}))
    assert ok(client.get("/sources/datasets/plan_schedules"))["reviews"] == []
    st = ok(client.get("/sources/status"))
    assert {"needed", "changes", "running"} <= set(st)


def test_column_mapper_api(client):
    """The Mapping tab's column form: a loaded dataset's columns (with samples) beside what its mapping does, and the
    form written back as YAML."""
    from fuzer.sources import ingest

    with db.connect() as conn:
        ingest.ingest(conn, client.data, ["sap_equipment"], full=True)
    text = ok(client.get("/sources/datasets/sap_equipment"))["mappings"][0]["yaml"]
    f = ok(client.post("/sources/mapper/form", json={"yaml": text, "dataset": "sap_equipment"}))
    cols = {c["name"]: c for c in f["columns"]}
    assert "equnr" in cols and cols["equnr"]["field"] is None and f["profile"]["equnr"]["samples"]
    assert f["warnings"] == []  # everything it makes is in the ontology (#241)
    cols["equnr"]["field"] = {"name": "sap_number", "as": None}
    r = ok(client.post("/sources/mapper/yaml", json={"form": f, "yaml": text}))
    out = r["yaml"]
    assert "[sap_number, equnr]" in out and out.startswith("#") and r["warnings"] == []
    f["kind"] = "gadget"
    r = ok(client.post("/sources/mapper/yaml", json={"form": f, "yaml": text}))
    assert any("kind 'gadget' isn't in the ontology" in w for w in r["warnings"])
    bad = client.post("/sources/mapper/yaml", json={"form": {**f, "shape": "nope"}, "yaml": text})
    assert bad.status_code == 400


def test_folder_paths(client, ocant_data, tmp_path, monkeypatch):
    """A relative folder path is found in the data folder, else the repository, else the working folder; a folder
    that isn't there is refused when the connection is saved, and a connection whose folder went away says so."""
    from fakeplant import schedules

    lake = tmp_path / "lake"
    schedules.write(ocant_data, lake)
    monkeypatch.chdir(tmp_path)  # "lake" is relative to the working folder, not the data folder
    ok(client.post("/sources/systems", json={"name": "paths", "by": "ana"}))
    c = ok(client.post("/sources/systems/paths/connections",
                       json={"name": "rel", "type": "folder", "config": {"path": "lake"}, "by": "ana"}))
    assert ok(client.get(f"/sources/connections/{c['id']}/tables"))["tables"][0]["table"] == "project_schedules"
    bad = client.post("/sources/systems/paths/connections",
                      json={"name": "typo", "type": "folder", "config": {"path": "no/such/lake"}, "by": "ana"})
    assert bad.status_code == 400 and "no folder" in bad.json()["detail"]
    shutil.rmtree(lake)
    gone = client.get(f"/sources/connections/{c['id']}/tables")
    assert gone.status_code == 400 and "no folder" in gone.json()["detail"]


def test_a_folder_connection_lists_subfolders_that_hold_tables(client, tmp_path):
    """A folder connection reads only its own folder, so subfolders with tables of their own are listed for the
    wizard to suggest a connection for each (#412); a table folder is a table, not a subfolder."""
    drop = tmp_path / "drop"
    (drop / "incoming").mkdir(parents=True)
    (drop / "incoming" / "contractor_equipment_list.csv").write_text("tag,serial\n10-P-1001A,S1\n")
    (drop / "incoming" / "spares.csv").write_text("part,qty\nA,1\n")
    (drop / "empty").mkdir()
    (drop / "top.csv").write_text("a,b\n1,2\n")
    ok(client.post("/sources/systems", json={"name": "contractor", "by": "ana"}))
    c = ok(client.post("/sources/systems/contractor/connections",
                       json={"name": "drop", "type": "folder", "config": {"path": str(drop)}, "by": "ana"}))
    t = ok(client.get(f"/sources/connections/{c['id']}/tables"))
    assert [x["table"] for x in t["tables"]] == ["top"]
    assert t["subfolders"] == [{"name": "incoming", "path": str(drop / "incoming"), "tables": 2}]

"""The planning system's export in the Ocant data (P5.18): its built-in source loads with the rest, so its projects
are schedules on the integrated plan after any register build, with no source to add first."""

import shutil
import tempfile
from pathlib import Path

import pytest
from fakeplant.common import _write_csv

from fakeplant import schedules
from fuzer.core.pack import load_pack
from fuzer.ops import pipeline, schedule
from fuzer.sources import ingest


@pytest.fixture(scope="module")
def planned(ocant_db):
    """Ocant with its planning system's export beside the rest, as `fakeplant generate` writes it (the plant the
    tests share has none, for the add-a-source walk), loaded through the built-in P6 source and rebuilt."""
    data = Path(tempfile.mkdtemp(prefix="fzp6"))
    shutil.copytree(ocant_db.data, data, dirs_exist_ok=True)
    _write_csv(data / "p6_activities.csv", schedules.export(data))
    conn = ocant_db.conn
    assert ingest.ingest(conn, data, exports=["p6_activities"])["loaded"] == ["p6_activities"]
    pipeline.rebuild(conn, load_pack("ocant"))
    conn.commit()
    return ocant_db


def test_ocant_s_planning_system_schedules_are_on_the_plan(planned):
    conn = planned.conn
    kinds = conn.execute("select count(*) as n from entity where kind = 'activity' and retired_at is null").fetchone()
    assert kinds["n"] >= 20
    out = pipeline.follow_register(conn, load_pack("ocant"))["plan"]["planning_system"]
    assert out["schedules"] >= 2 and out["activities"] >= 10
    codes = {r["code"] for r in conn.execute("select code from plan_project where created_by = 'p6'")}
    assert {"OK-CAP-0142", "OK-CAP-0157"} <= codes
    board = schedule.analyse(conn, "OK-CAP-0157")
    assert len(board["activities"]) == 3 and all(a["start"] for a in board["activities"])
    # the turnaround's activities in the export execute SAP orders, which are their groups on the Gantt
    tar = conn.execute("select count(*) as n from plan_item where project = 'OK-TAR-2026' and source = 'schedule' "
                       "and parent_id is not null").fetchone()
    assert tar["n"] >= 5
    conn.commit()


def test_the_bundle_s_turnaround_template_takes_over_from_the_export(planned):
    """On a fresh database the export reached the plan before the project's bundle was stored, so the turnaround
    was the export's: no logic, no crews. The planners' template takes the code over when it is seeded."""
    import yaml

    from fuzer.resources import BUNDLES

    conn = planned.conn
    pipeline.follow_register(conn, load_pack("ocant"))
    assert conn.execute("select created_by from plan_project where code = 'OK-TAR-2026'").fetchone()["created_by"] == "p6"
    doc = yaml.safe_load((BUNDLES / "ocant" / "schedules" / "OK-TAR-2026.yaml").read_text())
    schedule.import_template(conn, doc, "system")
    assert conn.execute("select created_by from plan_project where code = 'OK-TAR-2026'").fetchone()["created_by"] == "system"
    board = schedule.analyse(conn, "OK-TAR-2026")
    assert len(board["activities"]) >= 20 and any(r["code"] == "BEDS" for r in board["resources"])
    assert "OK-TAR-2026" in schedule.sync_activities(conn)["kept"]  # and the export leaves it to the planners after
    conn.commit()

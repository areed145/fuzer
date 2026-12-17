"""Dagster jobs: real assets, checks and the export sensor, against embedded Postgres."""

import os
import tempfile
from datetime import UTC
from pathlib import Path

import dagster as dg
import pytest

from fakeplant import ocant
from fuzer.core import db
from fuzer.ops import jobs

pytestmark = pytest.mark.sequence  # (#137) the Dagster jobs on one data folder: load, sensor, checks


@pytest.fixture(scope="module")
def fuzer():
    os.environ.pop("FUZER_DATABASE_URL", None)
    os.environ.setdefault("FUZER_PGDATA", tempfile.mkdtemp(prefix="fzpg"))
    data = Path(tempfile.mkdtemp(prefix="fzdata"))
    ocant.generate(data)
    with db.connect() as c:
        db.reset(c)
        from fuzer.core import projects

        projects.save(c, "ocant", {"pack": "ocant"}, "tests")
    return jobs.Fuzer(data_dir=str(data), database_url=db.database_url())


def test_definitions_load():
    defs = jobs.defs
    assert {j.name for j in defs.resolve_all_job_defs()} >= {"refresh_all", "refresh_logs", "claude_reading", "work_tick"}
    claude = next(s for s in defs.schedules if s.job_name == "claude_reading")
    assert claude.default_status == dg.DefaultScheduleStatus.STOPPED  # costs money: opt in
    assert defs.resolve_sensor_def("new_exports").default_status == dg.DefaultSensorStatus.RUNNING


def test_retention_runs_daily_for_every_project_and_is_on_by_default():
    """R.5d: the retention settings are applied by a daily job (core/retention.py, tested in
    tests/core/test_retention.py), running unless someone stops it."""
    retention = next(s for s in jobs.defs.schedules if s.job_name == "retention")
    assert retention.cron_schedule == "15 3 * * *"
    assert retention.default_status == dg.DefaultScheduleStatus.RUNNING


def test_refresh_all_loads_sources_rebuilds_and_checks(fuzer):
    selection = [*jobs.SOURCES, jobs.register]
    checks = [jobs.review_backlog, jobs.orphan_timeseries, jobs.tags_missing_from_sap, jobs.downtime_reason_codes,
              jobs.unmapped_site_codes,
              jobs.document_revisions, jobs.flow_vs_piping]
    result = dg.materialize(selection + checks, resources={"fuzer": fuzer})
    assert result.success

    meta = {e.asset_key.path[-1]: e.materialization.metadata for e in result.get_asset_materialization_events()}
    assert meta["sap_floc"]["records"].value > 0 and meta["oplogs"]["records"].value > 0
    assert meta["register"]["entities"].value > 200

    evals = {e.check_name: e for e in result.get_asset_check_evaluations()}
    assert set(evals) == {"review_backlog", "orphan_timeseries", "tags_missing_from_sap", "downtime_reason_codes",
                          "unmapped_site_codes",
                          "document_revisions", "flow_vs_piping"}
    assert evals["orphan_timeseries"].passed  # every PI point attaches to a tag or well
    assert evals["tags_missing_from_sap"].passed  # every tag in the fake asset has an SAP FLOC
    from fuzer.graph import quality
    with db.connect(url=fuzer.database_url) as conn:
        domain_results = {
            "review_backlog": quality.review_backlog(conn),
            "orphan_timeseries": quality.orphan_timeseries(conn),
            "tags_missing_from_sap": quality.tags_missing_from_sap(conn),
            "downtime_reason_codes": quality.downtime_reason_codes(conn),
            "unmapped_site_codes": quality.unmapped_site_codes(conn),
            "document_revisions": quality.document_revisions(conn),
            "flow_vs_piping": quality.flow_vs_piping(conn),
        }
    assert {name: evaluation.passed for name, evaluation in evals.items()} == {
        name: domain["passed"] for name, domain in domain_results.items()}
    with db.connect(url=fuzer.database_url) as c:
        assert c.execute("select count(*) as n from edge").fetchone()["n"] > 300


def test_sensor_runs_only_changed_exports(fuzer):
    ctx = dg.build_sensor_context(resources={"fuzer": fuzer})
    first = jobs.new_exports(ctx)
    keys = {k.path[-1] for k in first.run_requests[0].asset_selection}
    present = {n for n in jobs.ingest.export_names() if jobs.ingest.dataset(Path(fuzer.data_dir), n)}
    assert keys == present | {"register"}  # first look: everything there is new
    # Dagster indexes the run key and each tag (idx_run_tags) and refuses a row over about 2.7 kB, which a first look
    # at a full bundle's signatures went past on the deployed site.
    req = first.run_requests[0]
    assert all(len(v) < 500 for v in [req.run_key, *req.tags.values()])

    ctx = dg.build_sensor_context(cursor=first.cursor, resources={"fuzer": fuzer})
    assert isinstance(jobs.new_exports(ctx), dg.SkipReason)  # nothing changed

    logs = Path(fuzer.data_dir) / "oplogs.csv"
    logs.write_text(logs.read_text() + "LOG-2025-01-01-99999,2025-01-01T06:00:00,OCANT,OIM,Train A restarted.\n")
    ctx = dg.build_sensor_context(cursor=first.cursor, resources={"fuzer": fuzer})
    third = jobs.new_exports(ctx)
    assert {k.path[-1] for k in third.run_requests[0].asset_selection} == {"oplogs", "register"}


def test_export_signature_is_stable_across_processes(fuzer):
    # Python's hash() is randomised per process; the P&ID signature must not depend on it.
    import subprocess
    import sys
    code = f"from pathlib import Path; from fuzer.ops.jobs import export_signature; print(export_signature(Path({fuzer.data_dir!r}), 'pid_sheets'))"
    runs = {subprocess.check_output([sys.executable, "-c", code], text=True) for _ in range(2)}
    assert len(runs) == 1


def test_check_flags_tag_missing_from_sap(fuzer):
    import json
    af = Path(fuzer.data_dir) / "pi_af.json"
    elements = json.loads(af.read_text())
    elements.append({"path": "OCANT\\Area 20\\20-P-1099A", "template": "Centrifugal Pump", "attributes": []})
    af.write_text(json.dumps(elements))
    result = dg.materialize([*jobs.SOURCES, jobs.register, jobs.tags_missing_from_sap], resources={"fuzer": fuzer},
                            selection=["pi_af", "register"])
    check = result.get_asset_check_evaluations()[0]
    assert not check.passed and check.metadata["count"].value == 1
    assert check.metadata["examples"].value[0] == {"label": "20-P-1099A", "seen_in": ["pi_af"]}


def test_work_tick_job_runs(fuzer):
    result = jobs.work_tick.execute_in_process(resources={"fuzer": fuzer})
    assert result.success


def test_datasets_have_checks_and_their_own_schedules():
    """#225: a source asset and a check per catalog dataset; a dataset's cron is due when a tick falls in the window."""
    from datetime import datetime

    from fuzer.ops import jobs

    assert jobs.SOURCE_CHECKS and len(jobs.SOURCE_CHECKS) == len(jobs.SOURCES)
    names = {s.name for s in jobs.defs.sensors}
    assert {"dataset_schedules", "new_exports"} <= names and "source_health" in {j.name for j in jobs.defs.jobs}
    t = datetime(2025, 1, 1, 9, 59, tzinfo=UTC).timestamp()
    assert jobs.due("0 * * * *", t, t + 120, "UTC") and not jobs.due("0 * * * *", t + 120, t + 180, "UTC")


def test_scheduler_discovery_reports_missing_without_loading_or_blocking_other_assets(fuzer, tmp_path):
    from fuzer.sources import catalog

    with fuzer.connect() as conn:
        before = len(catalog.runs(conn, "sap_equipment"))
    result = dg.materialize([jobs._source_asset("sap_equipment")],
                            resources={"fuzer": jobs.Fuzer(data_dir=str(tmp_path), database_url=fuzer.database_url)},
                            raise_on_error=False)
    assert result.success
    metadata = result.get_asset_materialization_events()[0].materialization.metadata
    assert metadata["missing"].value and not metadata["loaded"].value and metadata["records"].value == 0
    with fuzer.connect() as conn:
        assert len(catalog.runs(conn, "sap_equipment")) == before


def test_source_asset_uses_shared_execution_once_and_propagates_failure(fuzer, monkeypatch):
    calls = []

    def fail(conn, folder, exports, **kwargs):
        calls.append((exports, kwargs))
        raise RuntimeError("load interrupted")

    monkeypatch.setattr(jobs.ingest, "ingest", fail)
    result = dg.materialize([jobs._source_asset("sap_equipment")], resources={"fuzer": fuzer}, raise_on_error=False)
    assert not result.success and result.get_asset_materialization_events() == []
    assert calls == [(["sap_equipment"], {"trigger": "manual", "allow_missing": True})]


def test_runs_execute_in_one_process():
    """A run's steps share its process: a step subprocess per run doubled memory on the deployed instance."""
    for job in jobs.defs.resolve_all_job_defs():
        assert job.executor_def.name == dg.in_process_executor.name, job.name


def _requested(fuzer, job_name: str) -> list[str]:
    from datetime import datetime

    schedule = next(s for s in jobs.schedules if s.job_name == job_name)
    with dg.instance_for_test() as instance, dg.build_schedule_context(
            instance=instance, resources={"fuzer": fuzer},
            scheduled_execution_time=datetime(2026, 1, 1, 2, tzinfo=UTC)) as ctx:
        return [r.tags[jobs.PROJECT_TAG] for r in schedule.evaluate_tick(ctx).run_requests or []]


def test_minute_schedules_start_a_run_only_when_something_is_due(fuzer):
    """Each run is a new Python process: the notify, write-back and studies schedules ask the project first."""
    from fuzer.workflow import notify

    with fuzer.connect() as conn:
        conn.execute("delete from work_notify_cursor")
        conn.commit()
    assert _requested(fuzer, "work_notify") == ["ocant"]  # the first scan sets where notifying starts
    with fuzer.connect() as conn:
        notify.scan(conn)
        assert not notify.pending(conn)
    assert _requested(fuzer, "work_notify") == []
    with fuzer.connect() as conn:
        conn.execute("insert into work_notification (key, person, kind, text, link, channel, delivery) "
                     "values ('t:1', 'ana', 'assigned', 'Yours.', '#/work', 'email', 'queued')")
        conn.commit()
    assert _requested(fuzer, "work_notify") == ["ocant"]  # a message is waiting to be sent
    with fuzer.connect() as conn:
        conn.execute("delete from work_notification where key = 't:1'")
        conn.commit()

    assert _requested(fuzer, "writeback_run") == []
    with fuzer.connect() as conn:
        conn.execute("insert into writeback (system, kind, idem_key, state, drafted_by, due_at) "
                     "values ('sap', 'notification', 't:1', 'approved', 'tests', now() - interval '1 minute')")
        conn.commit()
    assert _requested(fuzer, "writeback_run") == ["ocant"]
    with fuzer.connect() as conn:
        conn.execute("delete from writeback where idem_key = 't:1'")
        conn.commit()

    assert _requested(fuzer, "studies_job") == []
    with fuzer.connect() as conn:
        conn.execute("insert into study (kind, params, created_by) values ('correlate', '{}', 'tests')")
        conn.commit()
    assert _requested(fuzer, "studies_job") == ["ocant"]
    with fuzer.connect() as conn:
        conn.execute("delete from study where created_by = 'tests'")
        conn.commit()
    assert _requested(fuzer, "work_tick") == ["ocant"]  # jobs without a check run every tick


def test_a_failed_due_check_starts_the_run(fuzer):
    def broken(conn):
        raise RuntimeError("no such table")

    assert jobs.has_work(fuzer, "ocant", broken)

"""The nightly run purge (ops/run_purge.py): the scheduler keeps every run and its event log unless Fuzer deletes them."""

import uuid
from datetime import UTC, datetime, timedelta

import dagster as dg
import pytest

from fuzer.ops import jobs, run_purge

S = dg.DagsterRunStatus


@pytest.fixture
def instance():
    with dg.instance_for_test() as instance:
        yield instance


def add(instance, status, n=1):
    """n runs in this status, each with a line in its event log; their updated time is now."""
    ids = []
    for _ in range(n):
        run = instance.add_run(dg.DagsterRun(job_name="work_notify", run_id=str(uuid.uuid4()), status=status))
        instance.report_engine_event("hello", dagster_run=run)
        ids.append(run.run_id)
    return ids


def left(instance) -> dict:
    return {r.run_id: r.status for r in instance.get_runs()}


def test_successful_runs_go_after_their_days_with_their_event_logs(instance):
    ok = add(instance, S.SUCCESS, 3)
    assert run_purge.run(instance, 14, 45, now=datetime.now(UTC) + timedelta(days=13)) == \
        {"succeeded": 0, "failed": 0, "more": False}
    assert len(left(instance)) == 3
    out = run_purge.run(instance, 14, 45, now=datetime.now(UTC) + timedelta(days=15))
    assert out == {"succeeded": 3, "failed": 0, "more": False}
    assert left(instance) == {}
    assert all(not instance.all_logs(run_id) for run_id in ok)  # the event log went with the run


def test_failed_and_canceled_runs_stay_longer(instance):
    add(instance, S.SUCCESS)
    bad = add(instance, S.FAILURE) + add(instance, S.CANCELED)
    out = run_purge.run(instance, 14, 45, now=datetime.now(UTC) + timedelta(days=20))
    assert out == {"succeeded": 1, "failed": 0, "more": False}
    assert set(left(instance)) == set(bad)
    out = run_purge.run(instance, 14, 45, now=datetime.now(UTC) + timedelta(days=46))
    assert out == {"succeeded": 0, "failed": 2, "more": False} and left(instance) == {}


def test_runs_still_queued_or_running_are_never_touched(instance):
    live = [*add(instance, S.STARTING), *add(instance, S.STARTED), *add(instance, S.CANCELING), *add(instance, S.NOT_STARTED)]
    run_purge.run(instance, 1, 1, now=datetime.now(UTC) + timedelta(days=365))
    assert set(left(instance)) == set(live)


def test_zero_days_keeps_every_run(instance):
    add(instance, S.SUCCESS)
    add(instance, S.FAILURE)
    out = run_purge.run(instance, 0, 0, now=datetime.now(UTC) + timedelta(days=365))
    assert out == {"succeeded": 0, "failed": 0, "more": False} and len(left(instance)) == 2


def test_deletes_in_batches_oldest_first(instance):
    ids = add(instance, S.SUCCESS, 7)
    deleted, more = run_purge.purge(instance, run_purge.SUCCEEDED, datetime.now(UTC) + timedelta(days=1), batch=3)
    assert (deleted, more) == (7, False) and left(instance) == {}
    ids = add(instance, S.SUCCESS, 4)
    seen = []
    real = instance.delete_run
    instance.delete_run = lambda run_id: (seen.append(run_id), real(run_id))
    run_purge.purge(instance, run_purge.SUCCEEDED, datetime.now(UTC) + timedelta(days=1), batch=2)
    assert seen == ids


def test_a_pass_stops_at_its_time_budget_and_the_next_carries_on(instance):
    add(instance, S.SUCCESS, 5)
    add(instance, S.FAILURE, 2)
    ticks = iter(range(100))
    clock = ticks.__next__  # one tick a call
    later = datetime.now(UTC) + timedelta(days=60)
    out = run_purge.run(instance, 14, 45, now=later, batch=2, budget_seconds=3, clock=clock)
    assert out["more"] and out["succeeded"] < 5 and out["failed"] == 0
    out = run_purge.run(instance, 14, 45, now=later, batch=2, budget_seconds=1000)
    assert not out["more"] and left(instance) == {}


def test_purge_runs_nightly_once_and_is_on_by_default():
    schedule = next(s for s in jobs.defs.schedules if s.job_name == "run_purge")
    assert schedule.cron_schedule == "45 3 * * *"
    assert schedule.default_status == dg.DefaultScheduleStatus.RUNNING


def test_the_purge_ages_are_settings_with_their_defaults():
    from fuzer.core import settings

    assert settings.get(None, "jobs.keep_succeeded_days") == 14
    assert settings.get(None, "jobs.keep_failed_days") == 45

"""The nightly run purge: Dagster OSS never deletes runs or their event logs (the `retention:` block in the
dagster.yaml `fuzer.cli.deploy` writes only trims schedule and sensor ticks), so at about 1,500 runs a day the
`dagster` schema grew 85 MB a day (2.1 GB of a 2.9 GB database on 30 Nov 2026). Two settings say how long runs stay:

    jobs.keep_succeeded_days   14   successful runs older than this go, with their event logs
    jobs.keep_failed_days      45   failed and canceled runs stay longer, for diagnosing; 0 keeps every one

Runs still queued or running are never touched. `instance.delete_run` removes a run, its tags and its event log,
each run in its own short transaction, oldest first, a batch at a time, so a pass never holds the tables; a pass stops
at its time budget and the next night carries on. Postgres's autovacuum reclaims the space (no VACUUM FULL on the live
database: it locks the tables).
"""

import time
from datetime import UTC, datetime, timedelta

import dagster as dg

S = dg.DagsterRunStatus
SUCCEEDED = [S.SUCCESS]
FAILED = [S.FAILURE, S.CANCELED]
BATCH = 200
BUDGET_SECONDS = 30 * 60


def purge(instance: dg.DagsterInstance, statuses: list, before: datetime, *, batch: int = BATCH,
          deadline: float | None = None, clock=time.monotonic) -> tuple[int, bool]:
    """Delete runs in these statuses last updated before `before`, oldest first, `batch` at a time. Returns how many
    went and whether any are left (the deadline, a `clock()` value, came first)."""
    deleted = 0
    while True:
        runs = instance.get_runs(dg.RunsFilter(statuses=statuses, updated_before=before), limit=batch, ascending=True)
        for run in runs:
            if deadline is not None and clock() >= deadline:
                return deleted, True
            instance.delete_run(run.run_id)
            deleted += 1
        if len(runs) < batch:
            return deleted, False


def run(instance: dg.DagsterInstance, keep_succeeded_days: int, keep_failed_days: int, now: datetime | None = None,
        *, batch: int = BATCH, budget_seconds: float = BUDGET_SECONDS, clock=time.monotonic) -> dict:
    """One pass: successful runs past `keep_succeeded_days`, then failed and canceled ones past `keep_failed_days`
    (0 keeps them), within one time budget. Says how many of each went and whether any are left for the next pass."""
    now = now or datetime.now(UTC)
    deadline = clock() + budget_seconds
    out = {"succeeded": 0, "failed": 0, "more": False}
    for key, statuses, days in (("succeeded", SUCCEEDED, keep_succeeded_days), ("failed", FAILED, keep_failed_days)):
        if days > 0 and not out["more"]:
            out[key], out["more"] = purge(instance, statuses, now - timedelta(days=days), batch=batch,
                                          deadline=deadline, clock=clock)
    return out

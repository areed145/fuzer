"""The service log (Settings > Logs): what the deployment's processes print, kept a day in Postgres with secrets
masked, so an owner or a diagnosing session can read production errors without a shell on the machine."""

import time
from datetime import UTC, datetime, timedelta

import pytest

from fuzer.core import db, service_log


@pytest.fixture
def conn():
    with db.connect(autocommit=True) as c:
        c.execute(f"drop table if exists {service_log.TABLE}")
        service_log._ensure(c)
        yield c
        c.execute(f"drop table if exists {service_log.TABLE}")


def test_secrets_never_reach_the_log():
    secrets = service_log.environment_secrets({"ANTHROPIC_API_KEY": "zzz-very-secret-value", "HOME": "/root",
                                               "FUZER_DATABASE_URL": "postgres://fuzer:pw@db/fuzer"})
    assert "/root" not in secrets
    for line, gone in [
        ("connecting to postgres://fuzer:hunter2@db:5432/fuzer", "hunter2"),
        ("Authorization: Bearer abc.def.ghi", "abc.def.ghi"),
        ("key sk-ant-api03-abcdefghijklmnopqrstuv in use", "abcdefghijklmnop"),
        ('{"password": "letmein", "user": "adam"}', "letmein"),
        ("GET /auth/callback?code=0.AAAbbb&state=x", "0.AAAbbb"),
        ("client_secret=s3cr3t", "s3cr3t"),
        ("the provider said zzz-very-secret-value was refused", "zzz-very-secret-value"),
    ]:
        out = service_log.redact(line, secrets)
        assert gone not in out and service_log.MASK in out, out
    assert service_log.redact("Starting API on port 10000 (input_tokens=5)") == \
        "Starting API on port 10000 (input_tokens=5)"


def test_a_traceback_is_one_error_from_its_first_line_to_its_last():
    level = service_log.Leveller()
    lines = ["INFO:     Started server process [12]",
             "Traceback (most recent call last):",
             '  File "/app/x.py", line 3, in f',
             "    raise ValueError('bad')",
             "ValueError: bad",
             "Starting Dagster daemon",
             'INFO:     10.0.0.1:0 - "GET /work HTTP/1.1" 500 Internal Server Error',
             'INFO:     10.0.0.1:0 - "GET /nope HTTP/1.1" 404 Not Found',
             "2026-12-03 02:00:00 - dagster - WARNING - slow tick"]
    assert [level(x) for x in lines] == ["info", "error", "error", "error", "error", "info", "error", "warning",
                                         "warning"]


def test_lines_are_read_by_level_service_text_and_since_the_last_read(conn):
    now = datetime.now(UTC)
    service_log.write(conn, [(now, "API", "info", "INFO: ok"), (now, "API", "error", "ERROR: boom"),
                             (now, "Dagster daemon", "warning", "WARNING: slow"),
                             (now - timedelta(hours=2), "API", "error", "ERROR: earlier")], "nuc")
    every = service_log.read(conn)
    assert [r["line"] for r in every["lines"]] == ["ERROR: earlier", "WARNING: slow", "ERROR: boom", "INFO: ok"]
    assert every["services"] == ["API", "Dagster daemon"] and every["kept_hours"] == 24
    assert [r["line"] for r in service_log.read(conn, level="error")["lines"]] == ["ERROR: earlier", "ERROR: boom"]
    assert [r["line"] for r in service_log.read(conn, level="warning", minutes=60)["lines"]] == \
        ["WARNING: slow", "ERROR: boom"]
    assert [r["line"] for r in service_log.read(conn, service="Dagster daemon")["lines"]] == ["WARNING: slow"]
    assert [r["line"] for r in service_log.read(conn, text="BOOM")["lines"]] == ["ERROR: boom"]
    assert service_log.read(conn, after=every["latest_id"])["lines"] == []
    with pytest.raises(ValueError):
        service_log.read(conn, level="debug")


def test_only_a_day_is_kept(conn):
    now = datetime.now(UTC)
    service_log.write(conn, [(now - timedelta(hours=25), "API", "info", "old"), (now, "API", "info", "new")], "nuc")
    assert service_log.prune(conn) == 1
    assert [r["line"] for r in service_log.read(conn)["lines"]] == ["new"]


def test_the_writer_stores_lines_in_the_background_and_leaves_out_the_logs_pages_own_reads(conn, monkeypatch):
    monkeypatch.setattr(service_log, "BATCH_SECONDS", 0.05)
    monkeypatch.setenv("FUZER_TEST_TOKEN", "abcdefgh12345678")
    writer = service_log.Writer(lambda: db.connect(autocommit=True), instance="nuc").start()
    writer.put("API", 'INFO:     10.0.0.1:0 - "GET /settings/logs?level=error HTTP/1.1" 200 OK\n')
    writer.put("API", "ERROR: token abcdefgh12345678 refused\n")
    deadline = time.monotonic() + 5
    while not service_log.read(conn)["lines"] and time.monotonic() < deadline:
        time.sleep(0.05)
    writer.close()
    rows = service_log.read(conn)["lines"]
    assert [(r["instance"], r["service"], r["level"], r["line"]) for r in rows] == \
        [("nuc", "API", "error", "ERROR: token *** refused")]

"""The service log, kept in the deployment's Postgres so an owner can read it in the app (Settings > Logs) and a
diagnosing session can fetch it over the API: Fuzer runs on a machine nobody else can open a shell on.

The deploy runtime (cli/deploy.py) reads every line its processes print (the API, the Dagster webserver and daemon
with their runs, the agent workers, and its own) and still prints it, so `docker logs` reads as before. A writer
thread then stores each line here, with secrets taken out first: nothing secret is ever written to the table.

    redact(text, secrets)       the line with credentials, tokens and the deployment's own secret values masked
    Leveller()                  says each line's level (error / warning / info), following a traceback to its end
    Writer(...)                 the background thread that stores lines in batches and drops lines older than KEEP
    read(conn, ...)             the newest lines, filtered by level, service, text and time
    services(conn)              the services with lines in the table

Lines are kept for KEEP (one day) and at most MAX_ROWS of them: this is for seeing what is going wrong now, not an
archive.
"""

import contextlib
import os
import queue
import re
import socket
import threading
import time
from datetime import UTC, datetime, timedelta

TABLE = "fuzer.service_log"
KEEP = timedelta(days=1)
MAX_ROWS = 200_000  # a crash loop printing fast can't fill the database inside the day
MAX_LINE = 4000
LEVELS = ("error", "warning", "info")
PRUNE_SECONDS = 600
BATCH_SECONDS = 1.0
QUEUE_LINES = 20_000  # lines held while the database is out of reach; more are counted and dropped
# The logs page reads itself every few seconds: its own requests are not worth a line each.
QUIET = re.compile(r'"GET /settings/logs[ ?/]')

MASK = "***"
_SECRET_NAME = re.compile(r"(KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|DATABASE_URL|DSN|_PG_URL)", re.IGNORECASE)
_PATTERNS = [
    # user:password@ in a URL (postgres://fuzer:pw@host)
    (re.compile(r"(\b[a-z][a-z0-9+.-]*://[^\s:/@]+:)[^\s@/]+@", re.IGNORECASE), rf"\1{MASK}@"),
    (re.compile(r"(\bBearer\s+)[A-Za-z0-9._~+/=-]+", re.IGNORECASE), rf"\1{MASK}"),
    (re.compile(r"\bsk-[A-Za-z0-9_-]{12,}"), MASK),  # Anthropic and OpenAI keys
    (re.compile(r"\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}"), MASK),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"), MASK),  # a JWT
    # name=value or "name": "value" for a credential-looking name (password=, api_key: , "token": "...", ?code=)
    (re.compile(r"""((?:password|passwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|authorization|"""
                r"""cookie|session|csrf|code)["']?\s*[=:]\s*["']?)[^\s"'&,;}]+""", re.IGNORECASE), rf"\1{MASK}"),
]


def environment_secrets(env=None) -> list[str]:
    """The values of the deployment's secret settings (anything named like a key, token, password or database URL),
    longest first, so a line that prints one in some unexpected shape still has it masked."""
    env = os.environ if env is None else env
    return sorted({v for k, v in env.items() if _SECRET_NAME.search(k) and len(v) >= 8}, key=len, reverse=True)


def redact(text: str, secrets: list[str] = ()) -> str:
    for value in secrets:
        if value in text:
            text = text.replace(value, MASK)
    for pattern, mask in _PATTERNS:
        text = pattern.sub(mask, text)
    return text


_ERROR = re.compile(r"\b(ERROR|CRITICAL|FATAL|Traceback \(most recent call last\)|exited unexpectedly)\b|"
                    r'^[A-Za-z_][\w.]*(Error|Exception|Exit)\b(: |$)|" 5\d\d\b')
_WARNING = re.compile(r"\b(WARNING|WARN|Warning:|DeprecationWarning|UserWarning)\b|" r'" 4\d\d\b')


class Leveller:
    """A line's level. A traceback is one error: its indented frames and its last line (`ValueError: ...`) are errors
    too, so the errors-only view shows the whole of it."""

    def __init__(self):
        self.in_traceback = False

    def __call__(self, line: str) -> str:
        if self.in_traceback:
            if line[:1] in (" ", "\t") or not line.strip():
                return "error"
            self.in_traceback = False
            if re.match(r"^[A-Za-z_][\w.]*(Error|Exception|Exit|Interrupt|Warning)?\b.*", line) and ":" in line[:200]:
                return "error"  # the traceback's last line
        if "Traceback (most recent call last)" in line:
            self.in_traceback = True
            return "error"
        if _ERROR.search(line):
            return "error"
        if _WARNING.search(line):
            return "warning"
        return "info"


class Writer:
    """Takes lines from any thread (`put`, never blocking) and stores them in batches on its own connection. If the
    database can't be reached the lines wait in a bounded queue; the writer tries again and says, once, that it
    failed, on the console only."""

    def __init__(self, connect, echo=None, instance: str | None = None):
        self.connect = connect  # () -> an autocommit connection
        self.echo = echo or (lambda msg: None)
        self.instance = (instance or socket.gethostname())[:63]
        self.secrets = environment_secrets()
        self.lines: queue.Queue = queue.Queue(QUEUE_LINES)
        self.dropped = 0
        self.levellers: dict[str, Leveller] = {}
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self._run, name="service-log", daemon=True)

    def start(self) -> "Writer":
        self.thread.start()
        return self

    def put(self, service: str, line: str) -> None:
        line = line.rstrip("\r\n")
        if not line.strip() or QUIET.search(line):
            return
        leveller = self.levellers.setdefault(service, Leveller())
        level = leveller(line)
        try:
            self.lines.put_nowait((datetime.now(UTC), service, level, redact(line[:MAX_LINE], self.secrets)))
        except queue.Full:
            self.dropped += 1

    def close(self, timeout: float = 5) -> None:
        self.stop.set()
        if self.thread.is_alive():
            self.thread.join(timeout)

    def _batch(self) -> list[tuple]:
        rows = []
        while len(rows) < 1000:
            try:
                rows.append(self.lines.get_nowait())
            except queue.Empty:
                break
        return rows

    def _run(self) -> None:
        conn, failed, pruned, pending = None, False, 0.0, []
        while True:
            stopping = self.stop.wait(BATCH_SECONDS)
            pending += self._batch()
            if self.dropped:
                pending.append((datetime.now(UTC), "Logs", "warning",
                                f"{self.dropped} log lines were dropped while the database was out of reach"))
                self.dropped = 0
            try:
                if conn is None or conn.closed:
                    conn = self.connect()
                    _ensure(conn)
                while pending:
                    write(conn, pending[:1000], self.instance)
                    pending = pending[1000:]
                if time.monotonic() - pruned > PRUNE_SECONDS:
                    prune(conn)
                    pruned = time.monotonic()
                failed = False
            except Exception as e:  # never stop the deployment over its log; keep the lines for the next try
                pending = pending[-QUEUE_LINES:]
                if not failed:
                    self.echo(f"Service log: could not store lines ({type(e).__name__}: {e}); trying again")
                    failed = True
                if conn is not None:
                    with contextlib.suppress(Exception):
                        conn.close()
                conn = None
            if stopping and (not pending or failed):
                break
        if conn is not None:
            conn.close()


def _ensure(conn) -> None:
    conn.execute("create schema if not exists fuzer")
    conn.execute(f"create table if not exists {TABLE} (id bigserial primary key, at timestamptz not null, "
                 "instance text not null, service text not null, level text not null, line text not null)")
    conn.execute(f"create index if not exists service_log_at on {TABLE} (at)")


def write(conn, rows: list[tuple], instance: str) -> None:
    """Store (at, service, level, line) rows, already redacted."""
    with conn.cursor() as cur:
        cur.executemany(f"insert into {TABLE} (at, instance, service, level, line) values (%s, %s, %s, %s, %s)",
                        [(at, instance, service, level, line) for at, service, level, line in rows])


def prune(conn, now: datetime | None = None) -> int:
    """Drop lines older than KEEP, and the oldest past MAX_ROWS."""
    now = now or datetime.now(UTC)
    n = conn.execute(f"delete from {TABLE} where at < %s", (now - KEEP,)).rowcount
    n += conn.execute(f"delete from {TABLE} where id <= (select max(id) from {TABLE}) - %s", (MAX_ROWS,)).rowcount
    return n


def _exists(conn) -> bool:
    return conn.execute("select to_regclass(%s) as t", (TABLE,)).fetchone()["t"] is not None


def read(conn, level: str = "all", service: str | None = None, text: str | None = None, minutes: int | None = None,
         after: int | None = None, limit: int = 500, now: datetime | None = None) -> dict:
    """The newest `limit` lines (newest first) at `level` or worse (`error`, `warning`; `all` for every line), from
    `service`, containing `text` (any case), in the last `minutes`, and after line `after` (to read only what is new
    since the last read)."""
    if level not in ("all", *LEVELS):
        raise ValueError(f"level must be all, {', '.join(LEVELS)}")
    limit = max(1, min(limit, 5000))
    out = {"lines": [], "services": [], "kept_hours": int(KEEP.total_seconds() // 3600), "latest_id": None,
           "first_at": None}
    if not _exists(conn):
        return out
    where, args = ["at >= %s"], [(now or datetime.now(UTC)) - (timedelta(minutes=minutes) if minutes else KEEP)]
    if level != "all":
        where.append("level = any(%s)")
        args.append(list(LEVELS[:LEVELS.index(level) + 1]))
    if service:
        where.append("service = %s")
        args.append(service)
    if text:
        where.append("strpos(lower(line), lower(%s)) > 0")
        args.append(text)
    if after:
        where.append("id > %s")
        args.append(after)
    out["lines"] = conn.execute(
        f"select id, at, instance, service, level, line from {TABLE} where {' and '.join(where)} "
        "order by id desc limit %s", (*args, limit)).fetchall()
    out["services"] = services(conn)
    span = conn.execute(f"select max(id) as latest, min(at) as first from {TABLE}").fetchone()
    out["latest_id"], out["first_at"] = span["latest"], span["first"]
    return out


def services(conn) -> list[str]:
    if not _exists(conn):
        return []
    return [r["service"] for r in conn.execute(f"select distinct service from {TABLE} order by service").fetchall()]

"""Process definitions, forms, and workflow people management."""

import json
from datetime import UTC, datetime, timedelta
from functools import wraps
from pathlib import Path

from psycopg.types.json import Jsonb

from ..core import access
from ..core.work import WorkError as PortError
from . import bpmn

SYSTEM = "system"
ADMIN_ROLE = "workflow_admin"
DEFAULT_OWNER = "engineer"
DEFAULT_SLA = timedelta(days=1)
DUE_SOON = timedelta(hours=24)
DEFINITIONS_DIR = Path(__file__).with_name("definitions")
TASK_KINDS = ("user", "agent", "fix")


class WorkError(PortError):
    status = 400


class NotFound(WorkError):
    status = 404


class Forbidden(WorkError):
    status = 403


class Conflict(WorkError):
    status = 409


class CheckFailed(WorkError):
    status = 422

    def __init__(self, problems: list[bpmn.Problem]):
        self.problems = problems
        super().__init__("; ".join(str(p) for p in problems))


def is_agent(actor: str) -> bool:
    return actor.startswith("agent:")


def utcnow() -> datetime:
    return datetime.now(UTC)


def _op(fn):
    """One transaction per public operation: commit on success, roll back on any error."""
    @wraps(fn)
    def run(conn, *args, **kwargs):
        try:
            from . import roles

            roles.refresh(conn)  # roles are data: the checks and lanes read them
            out = fn(conn, *args, **kwargs)
            conn.commit()
            return out
        except BaseException:
            conn.rollback()
            raise
    return run


# --- definitions --------------------------------------------------------------------------------

_parsed: dict[tuple[str, str], bpmn.Process] = {}


def _definition(conn, definition_id: int) -> bpmn.Process:
    """Parsed once per file content (keyed by its hash, so a reset database can't hand back a stale one)."""
    row = conn.execute("select process_key, md5(xml) as h from work_definition where id = %s", (definition_id,)).fetchone()
    key = (row["h"], row["process_key"])
    if key not in _parsed:
        xml = conn.execute("select xml from work_definition where id = %s", (definition_id,)).fetchone()["xml"]
        _parsed[key] = bpmn.parse(xml)[row["process_key"]]
    return _parsed[key]


def _published(conn, process_key: str) -> dict:
    row = conn.execute("select * from work_definition where process_key = %s and state = 'published' "
                       "order by version desc limit 1", (process_key,)).fetchone()
    if row is None:
        raise NotFound(f"no published process '{process_key}'")
    return row


def _published_keys(conn) -> set[str]:
    return {r["process_key"] for r in conn.execute("select distinct process_key from work_definition where state = 'published'")}


def _event(conn, kind: str, actor: str, item_id=None, process_id=None, token_id=None, definition_id=None,
           element=None, data=None, at=None):
    conn.execute(
        "insert into work_event (item_id, process_id, token_id, definition_id, kind, actor, element, data, at) "
        "values (%s, %s, %s, %s, %s, %s, %s, %s, coalesce(%s, now()))",
        (item_id, process_id, token_id, definition_id, kind, actor, element, Jsonb(data or {}), at))


@_op
def import_bpmn(conn, xml: str, by: str) -> list[dict]:
    """A .bpmn file as new draft versions, one per process in it."""
    try:
        procs = bpmn.parse(xml)
    except ValueError as e:
        raise CheckFailed([bpmn.Problem(None, str(e))]) from e
    if not procs:
        raise CheckFailed([bpmn.Problem(None, "the file has no bpmn:process")])
    out = []
    for key, p in procs.items():
        row = conn.execute(
            """
            insert into work_definition (process_key, version, name, xml, created_by)
            values (%s, coalesce((select max(version) from work_definition where process_key = %s), 0) + 1, %s, %s, %s)
            returning id, process_key, version, name, state
            """, (key, key, p.name, xml, by)).fetchone()
        _event(conn, "imported", by, definition_id=row["id"], data={"process_key": key, "version": row["version"]})
        out.append(row)
    return out

def _problems(conn, row: dict) -> list[bpmn.Problem]:
    return bpmn.check(row["xml"], _published_keys(conn), process_key=row["process_key"])

@_op
def check_definition(conn, definition_id: int, by: str) -> dict:
    """Run the publish checks; a draft with none left becomes `checked`."""
    row = conn.execute("select * from work_definition where id = %s for update", (definition_id,)).fetchone()
    if row is None:
        raise NotFound("unknown definition")
    problems = _problems(conn, row)
    state = row["state"] if row["state"] in ("published", "superseded") else ("checked" if not problems else "draft")
    conn.execute("update work_definition set problems = %s, state = %s where id = %s",
                 (Jsonb([vars(p) for p in problems]), state, definition_id))
    _event(conn, "checked", by, definition_id=definition_id, data={"problems": [str(p) for p in problems]})
    return {"id": definition_id, "state": state, "problems": [vars(p) for p in problems]}

@_op
def publish(conn, definition_id: int, by: str) -> dict:
    """Publish a version: needs the workflow-admin role (or `system`, loading the pack's starting set)
    and no problems. New processes start on it; running ones stay on theirs."""
    if by != SYSTEM:  # the system installs the shipped processes; any other machine is refused (P5.10 fixed gate)
        from ..core import gates

        gates.require_person(conn, "publish", by, ref=f"definition:{definition_id}")
    if by != SYSTEM and ADMIN_ROLE not in roles_of(conn, by):
        raise Forbidden(f"publishing needs the {ADMIN_ROLE} role; {by} doesn't have it")
    row = conn.execute("select * from work_definition where id = %s for update", (definition_id,)).fetchone()
    if row is None:
        raise NotFound("unknown definition")
    if row["state"] == "published":
        return {"id": definition_id, "state": "published", "version": row["version"]}
    if problems := _problems(conn, row):
        conn.rollback()
        conn.execute("update work_definition set problems = %s, state = 'draft' where id = %s",
                     (Jsonb([vars(p) for p in problems]), definition_id))
        _event(conn, "publish_refused", by, definition_id=definition_id, data={"problems": [str(p) for p in problems]})
        conn.commit()
        raise CheckFailed(problems)
    conn.execute("update work_definition set state = 'superseded' where process_key = %s and state = 'published'",
                 (row["process_key"],))
    conn.execute("update work_definition set state = 'published', problems = '[]', published_by = %s, "
                 "published_at = now() where id = %s", (by, definition_id))
    _event(conn, "published", by, definition_id=definition_id,
           data={"process_key": row["process_key"], "version": row["version"]})
    return {"id": definition_id, "state": "published", "version": row["version"]}

def _definition_row(conn, definition_id: int, lock: bool = False) -> dict:
    row = conn.execute(f"select * from work_definition where id = %s{' for update' if lock else ''}",
                       (definition_id,)).fetchone()
    if row is None:
        raise NotFound("unknown definition")
    return row

@_op
def draft(conn, process_key: str, by: str, from_id: int | None = None) -> dict:
    """The version to edit in the modeler: the open draft newer than what is published, else a new draft
    copied from `from_id` (default: the published version)."""
    conn.execute("select pg_advisory_xact_lock(hashtext('work_definition:' || %s))", (process_key,))
    row = conn.execute(
        """
        select id, process_key, version, name, state from work_definition d
        where process_key = %(k)s and state in ('draft', 'checked')
          and version > coalesce((select max(version) from work_definition where process_key = %(k)s
                                  and state in ('published', 'superseded')), 0)
        order by version desc limit 1
        """, {"k": process_key}).fetchone()
    if row and from_id is None:
        return row
    src = _definition_row(conn, from_id) if from_id is not None else _published(conn, process_key)
    if src["process_key"] != process_key:
        raise WorkError(f"definition {from_id} is a version of '{src['process_key']}', not '{process_key}'")
    row = conn.execute(
        """
        insert into work_definition (process_key, version, name, xml, created_by)
        values (%s, (select max(version) from work_definition where process_key = %s) + 1, %s, %s, %s)
        returning id, process_key, version, name, state
        """, (process_key, process_key, src["name"], src["xml"], by)).fetchone()
    _event(conn, "draft_started", by, definition_id=row["id"],
           data={"process_key": process_key, "version": row["version"], "from_version": src["version"]})
    return row

@_op
def save_draft(conn, definition_id: int, xml: str, by: str) -> dict:
    """Save the modeler's diagram over a draft. It goes back to `draft` until checked again; published and
    superseded versions never change."""
    row = _definition_row(conn, definition_id, lock=True)
    if row["state"] not in ("draft", "checked"):
        raise Conflict(f"v{row['version']} is {row['state']} and can't change; start a new draft from it")
    try:
        procs = bpmn.parse(xml)
    except ValueError as e:
        raise CheckFailed([bpmn.Problem(None, str(e))]) from e
    if row["process_key"] not in procs:
        raise CheckFailed([bpmn.Problem(None, f"the diagram has no process '{row['process_key']}'; a process "
                                              "keeps its id across versions (import it as a new process instead)")])
    conn.execute("update work_definition set xml = %s, name = %s, state = 'draft', problems = '[]' where id = %s",
                 (xml, procs[row["process_key"]].name, definition_id))
    _event(conn, "draft_saved", by, definition_id=definition_id,
           data={"process_key": row["process_key"], "version": row["version"]})
    return {"id": definition_id, "process_key": row["process_key"], "version": row["version"], "state": "draft"}

@_op
def discard_draft(conn, definition_id: int, by: str) -> dict:
    """Throw away a draft (workflow-admin role): one left over from a trial, or changes nobody wants. Only a draft or
    checked version newer than anything published goes; published and superseded versions are history and stay."""
    if is_agent(by) or ADMIN_ROLE not in roles_of(conn, by):
        raise Forbidden(f"discarding a draft needs the {ADMIN_ROLE} role; {by} doesn't have it")
    row = _definition_row(conn, definition_id, lock=True)
    if row["state"] not in ("draft", "checked"):
        raise Conflict(f"v{row['version']} is {row['state']}; only a draft can be discarded")
    if conn.execute("select 1 from work_process where definition_id = %s limit 1", (definition_id,)).fetchone():
        raise Conflict(f"v{row['version']} has cases that ran on it, so it stays")
    conn.execute("delete from work_definition where id = %s", (definition_id,))
    _event(conn, "draft_discarded", by, definition_id=definition_id,
           data={"process_key": row["process_key"], "version": row["version"], "name": row["name"]})
    return {"id": definition_id, "process_key": row["process_key"], "version": row["version"], "state": "discarded"}

def compare(conn, definition_id: int, against_id: int | None = None) -> dict:
    """What a version changes against another (default: the published one, or for the published one the
    version it replaced)."""
    row = _definition_row(conn, definition_id)
    if against_id is not None:
        base = _definition_row(conn, against_id)
        if base["process_key"] != row["process_key"]:
            raise WorkError("both versions must be of the same process")
    else:
        base = conn.execute(
            "select * from work_definition where process_key = %(k)s and id <> %(id)s and "
            "(state = 'published' or (%(pub)s and state = 'superseded')) order by version desc limit 1",
            {"k": row["process_key"], "id": definition_id, "pub": row["state"] == "published"}).fetchone()
    against = {k: base[k] for k in ("id", "version", "state")} if base else None
    return {"id": definition_id, "version": row["version"], "against": against,
            "changes": bpmn.diff(base["xml"] if base else None, row["xml"], row["process_key"])}

def monitor(conn, process_key: str, definition_id: int | None = None, days: int = 30,
            now: datetime | None = None) -> dict:
    """Where work is in a process: per element, steps waiting now (and how many are overdue, the oldest)
    and steps finished in the last `days` with their median time; plus processes by version and outcome.
    Boundary timers watching a step aren't counted as work waiting; steps that pass straight through
    (start, gateways, ends) aren't counted as done (the outcomes say how processes ended)."""
    now = now or utcnow()
    since = now - timedelta(days=days)
    args = {"k": process_key, "d": definition_id, "now": now, "since": since}
    rows = conn.execute(
        """
        select t.element, max(t.name) as name,
               count(*) filter (where t.state = 'waiting' and t.attached_to is null) as waiting,
               count(*) filter (where t.state = 'waiting' and t.attached_to is null and t.due_at < %(now)s) as overdue,
               min(t.created_at) filter (where t.state = 'waiting' and t.attached_to is null) as oldest,
               count(*) filter (where t.state = 'done') as done,
               percentile_cont(0.5) within group (order by extract(epoch from t.finished_at - t.created_at))
                 filter (where t.state = 'done') as median_seconds
        from work_token t join work_process p on p.id = t.process_id
        where p.process_key = %(k)s and (%(d)s::bigint is null or p.definition_id = %(d)s)
          and (t.state = 'waiting' or (t.state = 'done' and t.finished_at >= %(since)s and t.kind not in ('auto', 'end')))
        group by t.element
        """, args).fetchall()
    procs = conn.execute(
        """
        select d.id as definition_id, d.version, p.state, p.outcome, count(*) as n
        from work_process p join work_definition d on d.id = p.definition_id
        where p.process_key = %(k)s and (%(d)s::bigint is null or p.definition_id = %(d)s)
          and (p.state = 'running' or p.ended_at >= %(since)s)
        group by d.id, d.version, p.state, p.outcome order by d.version desc, n desc
        """, args).fetchall()
    return {"process_key": process_key, "definition_id": definition_id, "days": days, "at": now,
            "elements": {r.pop("element"): r for r in rows}, "processes": procs}

def roles() -> dict:
    return {"person": sorted(bpmn.PERSON_ROLES), "agent": sorted(bpmn.AGENT_ROLES - bpmn.RETIRED_AGENT_ROLES)}

def export_bpmn(conn, definition_id: int) -> str:
    row = conn.execute("select xml from work_definition where id = %s", (definition_id,)).fetchone()
    if row is None:
        raise NotFound("unknown definition")
    return row["xml"]

def definitions(conn, process_key: str | None = None) -> list[dict]:
    return conn.execute(
        """
        select d.id, d.process_key, d.version, d.name, d.state, d.problems, d.created_by, d.created_at,
               d.published_by, d.published_at,
               (select count(*) from work_process p where p.definition_id = d.id and p.state = 'running') as running
        from work_definition d where %(k)s::text is null or d.process_key = %(k)s
        order by d.process_key, d.version desc
        """, {"k": process_key}).fetchall()

def load_defaults(conn, directory: Path = DEFINITIONS_DIR) -> list[dict]:
    """Import and publish the starting processes (definitions/*.bpmn) the first time each shipped file is seen, and
    their task forms (definitions/*.form) when they differ from the latest version. A shipped file already imported
    once is left alone, so a process published since (an edit, or an operating model rolled out, P8.3) stays live
    across restarts; a changed shipped file is imported and published again."""
    for f in sorted(directory.glob("*.form")):
        schema = json.loads(f.read_text())
        if (current := form(conn, schema["id"])) is None or current["schema"] != schema:
            import_form(conn, schema, SYSTEM)
    out = []
    files = sorted(directory.glob("*.bpmn"))
    # Called processes first, so call activities find them published.
    files.sort(key=lambda f: "callActivity" in f.read_text())
    for f in files:
        xml = f.read_text()
        keys = list(bpmn.parse(xml))
        seen = conn.execute("select count(distinct process_key) as n from work_definition where "
                            "process_key = any(%s) and xml = %s", (keys, xml)).fetchone()["n"]
        if seen == len(keys):
            continue
        for row in import_bpmn(conn, xml, SYSTEM):
            out.append(publish(conn, row["id"], SYSTEM) | {"process_key": row["process_key"]})
    return out

@_op
def import_form(conn, schema: dict, by: str) -> dict:
    """A form-js schema as the next version of the form named by its `id` (the key a userTask's
    fuzer:form names). Bulk actions sit beside it as `fuzer.bulk`: [{label, data, reason_key}]."""
    key = schema.get("id")
    if not key or not isinstance(schema.get("components"), list):
        raise WorkError("a form needs an id and a components list (a form-js schema)")
    row = conn.execute(
        "insert into work_form (key, version, schema, created_by) values "
        "(%s, coalesce((select max(version) from work_form where key = %s), 0) + 1, %s, %s) returning key, version",
        (key, key, Jsonb(schema), by)).fetchone()
    _event(conn, "form_imported", by, data=dict(row))
    return row

def form(conn, key: str) -> dict | None:
    return conn.execute("select key, version, schema, created_by, created_at from work_form where key = %s "
                        "order by version desc limit 1", (key,)).fetchone()

def forms(conn) -> list[dict]:
    return conn.execute("select distinct on (key) key, version, created_by, created_at from work_form "
                        "order by key, version desc").fetchall()

@_op
def set_person(conn, name: str, roles: list[str], by: str = SYSTEM) -> dict:
    if not name.strip() or is_agent(name):
        raise WorkError("a person needs a name (agents aren't people)")
    unknown = set(roles) - bpmn.PERSON_ROLES
    if unknown:
        raise WorkError(f"unknown roles: {', '.join(sorted(unknown))}")
    conn.execute("insert into work_person (name, roles) values (%s, %s) on conflict (name) do update "
                 "set roles = excluded.roles", (name, roles))
    _event(conn, "roles_set", by, data={"person": name, "roles": roles})
    return {"name": name, "roles": roles}

def _project(conn) -> str | None:
    from ..core import projects

    return projects.current(conn)


def _covers(conn, name: str | None = None) -> list[dict]:
    """The overarching people (#497) who cover the project this connection serves (or one of them, by name)."""
    return conn.execute(
        "select name, roles, projects from fuzer.work_person_cover where (cardinality(projects) = 0 or %s = any(projects)) "
        "and (%s::text is null or name = %s) order by name", (_project(conn), name, name)).fetchall()


def covers(conn) -> list[dict]:
    """Every overarching person in the instance, with the projects they cover ([] is every project)."""
    return conn.execute("select name, roles, projects, updated_by, updated_at from fuzer.work_person_cover "
                        "order by name").fetchall()


@_op
def set_cover(conn, name: str, roles: list[str], projects: list[str], by: str = SYSTEM) -> dict:
    """Make `name` an overarching person (#497): `roles` in every project in `projects`, or in every project when it
    is empty (a reliability specialist, a remote monitoring desk). A project's own roster can add more roles there."""
    from ..core import projects as registry

    if not name.strip() or is_agent(name):
        raise WorkError("a person needs a name (agents aren't people)")
    if not roles:
        raise WorkError("an overarching person needs at least one role")
    if unknown := set(roles) - bpmn.PERSON_ROLES:
        raise WorkError(f"unknown roles: {', '.join(sorted(unknown))}")
    if unknown := set(projects) - set(registry.stored(conn)):
        raise WorkError(f"no project {', '.join(sorted(unknown))} in this instance")
    conn.execute("insert into fuzer.work_person_cover (name, roles, projects, updated_by) values (%s, %s, %s, %s) "
                 "on conflict (name) do update set roles = excluded.roles, projects = excluded.projects, "
                 "updated_by = excluded.updated_by, updated_at = now()", (name, roles, sorted(set(projects)), by))
    _event(conn, "cover_set", by, data={"person": name, "roles": roles, "projects": sorted(set(projects))})
    return {"name": name, "roles": roles, "projects": sorted(set(projects))}


@_op
def remove_cover(conn, name: str, by: str = SYSTEM) -> dict:
    """Stop `name` being overarching. What they hold stays with them; a project roster entry, if any, stays too."""
    if conn.execute("delete from fuzer.work_person_cover where name = %s", (name,)).rowcount == 0:
        raise WorkError(f"{name} isn't an overarching person")
    _event(conn, "cover_removed", by, data={"person": name})
    return {"name": name, "removed": True}


@_op
def act_as(conn, roles: list[str], by: str = SYSTEM, token: str = "") -> dict:
    """The demo account picks the human roles this session acts as in this project (#1068); none picked means every
    one. Kept on the session (access.set_acting), so another demo session keeps its own pick."""
    from ..core import db

    name = access.ACTOR_PREFIX + access.DEMO_ID
    known = {r["name"] for r in conn.execute("select name from work_role where kind = 'person'")}
    if unknown := set(roles) - known:
        raise WorkError(f"unknown roles: {', '.join(sorted(unknown))}")
    try:
        acting = access.set_acting(conn, token, db.scope().project, roles)
    except access.AccessError as e:
        raise WorkError(str(e)) from e
    _event(conn, "roles_set", by, data={"person": name, "roles": sorted(set(roles))})
    access.ACTING.set(acting)
    return {"name": name, "roles": roles_of(conn, name), "picked": sorted(set(roles))}


def acting_roles(conn, name: str) -> list[str] | None:
    """The roles the demo account picked to act as in this project (#1068), else None (any other account, or no pick).
    What is its own follows the pick (#1115, #1380): its notices, its steps and its field jobs count only where the step
    (else the case) sits in a picked role's queue, so acting as the ops lead it isn't handed an operator's job."""
    from ..core import db

    if name != access.ACTOR_PREFIX + access.DEMO_ID:
        return None
    picked = (access.ACTING.get() or {}).get(db.scope().project or "")  # this session's pick (act_as)
    return list(picked) if picked else None


def roles_of(conn, name: str) -> list[str]:
    # Owners span all present and future human routing roles, never autonomous-agent identities.
    if name.startswith("user:"):
        account = conn.execute("select owner, enabled from access_account where id = %s", (name[5:],)).fetchone()
        if account and not account["enabled"]:
            return []
        if account and account["owner"]:
            return [r["name"] for r in conn.execute("select name from work_role where kind = 'person' order by name")]
    if name == access.ACTOR_PREFIX + access.DEMO_ID:
        # The demo account can be any role (#1068): every human role until this session picks which to act as
        # (act_as). The pick lives on the session, so outside a request (or before a pick) it is every role.
        from ..core import db

        if picked := (access.ACTING.get() or {}).get(db.scope().project or ""):
            return list(picked)
        if account:
            return [r["name"] for r in conn.execute("select name from work_role where kind = 'person' order by name")]
    return assigned_roles(conn, name)


def assigned_roles(conn, name: str) -> list[str]:
    """The roles `name` was given here: on this project's roster, or as an overarching person who covers it (#497).
    Not the roles an owner or the demo account spans because it may act as anyone (roles_of)."""
    row = conn.execute("select roles from work_person where name = %s", (name,)).fetchone()
    own = list(row["roles"]) if row else []
    for c in _covers(conn, name):  # an overarching person's roles count here too (#497)
        own += [r for r in c["roles"] if r not in own]
    return own

def people(conn) -> list[dict]:
    """This project's roster, and the overarching people who cover it (`covers`: the projects they cover, [] for
    every one; None for someone only on this project's roster). A person on both has both sets of roles. `holding`:
    how many open cases and waiting steps each holds now."""
    rows = conn.execute("select p.name, p.roles, p.away_until, p.delegate, p.note, coalesce(a.owner, false) as owner, "
                        "a.display_name, a.enabled as account_enabled "
                        "from work_person p left join access_account a on p.name = 'user:' || a.id order by p.name").fetchall()
    cover = {c["name"]: c for c in _covers(conn)}
    # What each person holds now (open cases and waiting steps), so whoever dispatches sees who is already busy.
    holding = {r["who"]: r["n"] for r in conn.execute(
        """
        select who, count(distinct item_id)::int as n from (
            select assignee as who, id as item_id from work_item where state = 'open' and assignee is not null
            union all
            select t.assignee, t.item_id from work_token t join work_item i on i.id = t.item_id
            where t.state = 'waiting' and t.assignee is not null and i.state = 'open') x group by who
        """)}
    for row in rows:
        row["holding"] = holding.get(row["name"], 0)
        row["assigned_roles"] = list(row["roles"])
        c = cover.pop(row["name"], None)
        row["covers"], row["cover_roles"] = (c["projects"], c["roles"]) if c else (None, [])
        row["roles"] = roles_of(conn, row["name"]) if row["name"].startswith("user:") or c else row["roles"]
    for name, c in cover.items():
        account = conn.execute("select owner, display_name, enabled from access_account where 'user:' || id = %s",
                               (name,)).fetchone()
        rows.append({"name": name, "roles": roles_of(conn, name), "assigned_roles": [], "away_until": None,
                     "holding": holding.get(name, 0),
                     "delegate": None, "note": None, "owner": bool(account and account["owner"]),
                     "display_name": account and account["display_name"],
                     "account_enabled": account and account["enabled"], "covers": c["projects"],
                     "cover_roles": c["roles"]})
    return sorted(rows, key=lambda r: r["name"])

def person_names(conn) -> dict[str, str]:
    """Each signed-in account's actor ("user:<id>") and the name people know it by, so records that store the actor
    read as a name (opened by, started by, history). Names only: no email, roles or access."""
    return {f"user:{r['id']}": r["display_name"] for r in
            conn.execute("select id, display_name from access_account where display_name <> ''").fetchall()}


def role_summary(conn) -> list[dict]:
    """Each person role (#202): the published processes with steps for it, who holds it and how many
    unclaimed steps and items wait in its queue."""
    used: dict[str, set[str]] = {}
    for r in conn.execute("select id, process_key from work_definition where state = 'published'").fetchall():
        for n in _definition(conn, r["id"]).nodes.values():
            if n.type == "userTask" and n.role:
                used.setdefault(n.role, set()).add(r["process_key"])
    waiting = {r["role"]: r["n"] for r in conn.execute(
        """
        select role, count(*) as n from (
            select role from work_token where state = 'waiting' and kind = any(%(kinds)s) and assignee is null
            union all
            select i.role from work_item i where i.closed_at is null and i.assignee is null
              and not exists (select 1 from work_process p where p.item_id = i.id)
        ) q where role is not null group by role
        """, {"kinds": ["user", "fix"]})}
    holders: dict[str, list[str]] = {}
    for p in people(conn):
        for role in p["roles"]:
            holders.setdefault(role, []).append(p["name"])
    return [{"role": role, "processes": sorted(used.get(role, ())), "people": holders.get(role, []),
             "waiting": waiting.get(role, 0)} for role in sorted(bpmn.PERSON_ROLES)]

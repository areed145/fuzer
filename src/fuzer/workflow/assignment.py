"""Task completion, assignment, escalation, and inbox operations."""

from datetime import datetime, timedelta

from . import bpmn
from . import retry as _retry
from .checklist import PROGRESS_SQL
from .definitions import (
    DEFAULT_SLA,
    DUE_SOON,
    SYSTEM,
    TASK_KINDS,
    Conflict,
    Forbidden,
    NotFound,
    WorkError,
    _definition,
    _event,
    _op,
    acting_roles,
    assigned_roles,
    form,
    is_agent,
    roles_of,
    utcnow,
)
from .runtime import (
    _advance,
    _cancel_boundaries,
    _leave,
    _owner,
    _Run,
    _update,
    guard_agent_data,
)


@_op
def remove_person(conn, name: str, by: str = SYSTEM, now: datetime | None = None) -> dict:
    """Take a person off the roster (#202). Steps they had claimed or been handed go back to their
    role's queue, and so do work items without a process assigned to them."""
    if name.startswith("user:") and conn.execute(
        "select 1 from access_account where id = %s", (name[5:],)).fetchone():
        raise Forbidden("Signed-in accounts are managed in Sign-in & access; remove workflow roles instead")
    if not conn.execute("select 1 from work_person where name = %s", (name,)).fetchone():
        raise NotFound(f"no person '{name}'")
    run = _Run(conn, by, now)
    ids = [r["id"] for r in conn.execute(
        "select id from work_token where state = 'waiting' and kind = any(%s) and assignee = %s order by id",
        (list(TASK_KINDS), name))]
    for token_id in ids:
        proc, t = _locked_task(run, token_id)
        _update(run, t, assignee=None)
        run.event("released", proc, t, reason=f"{name} was removed")
    items = [r["id"] for r in conn.execute(
        """
        update work_item i set assignee = null, updated_at = %s
        where i.closed_at is null and i.assignee = %s and not exists (select 1 from work_process p where p.item_id = i.id)
        returning i.id
        """, (run.now, name))]
    for item_id in items:
        run.event("released", item_id=item_id, reason=f"{name} was removed")
    run.flush()
    conn.execute("delete from work_person where name = %s", (name,))
    _event(conn, "person_removed", by, data={"person": name, "tasks": ids, "items": items}, at=run.now)
    return {"name": name, "released_tasks": ids, "released_items": items}

def _locked_task(run: _Run, token_id: int) -> tuple[dict, dict]:
    t = run.conn.execute("select process_id from work_token where id = %s", (token_id,)).fetchone()
    if t is None:
        raise NotFound("unknown task")
    proc = run.proc(t["process_id"])
    return proc, run.conn.execute("select * from work_token where id = %s", (token_id,)).fetchone()

def _waiting_task(t: dict) -> None:
    if t["state"] != "waiting" or t["kind"] not in TASK_KINDS:
        raise Conflict(f"step '{t['name'] or t['element']}' isn't waiting for anyone (it is {t['state']})")

@_op
def complete(conn, token_id: int, by: str, data: dict | None = None, worker: str | None = None,
             now: datetime | None = None, client_id: str | None = None, at: str | None = None) -> dict:
    """Complete a person's or agent's step with its form data (merged into the process data).

    A completion the phone kept without signal (P5.17e) comes with its `client_id` and the time it was made: it is
    applied once (sent again, it changes nothing), and that time is kept on the event as `made_at`."""
    run = _Run(conn, by, now)
    proc, t = _locked_task(run, token_id)
    client_id = (str(client_id).strip()[:80] or None) if client_id else None
    if client_id and conn.execute("select 1 from work_event where token_id = %s and data->>'client_id' = %s",
                                  (token_id, client_id)).fetchone():
        return {"task_id": token_id, "process_id": proc["id"], "item_id": proc["item_id"],
                "process_state": proc["state"], "repeat": True}
    _waiting_task(t)
    if (t["requires_human"] or _fixed_gate(run, proc, t)) and is_agent(by):
        raise Forbidden(f"step '{t['name'] or t['element']}' needs a person; {by} can't complete it")
    if t["kind"] in ("user", "fix") and t["assignee"] and t["assignee"] != by:
        raise Conflict(f"step '{t['name'] or t['element']}' is claimed by {t['assignee']}")
    if t["kind"] == "agent":
        if is_agent(by) and by != f"agent:{t['role']}":
            raise Forbidden(f"step '{t['name'] or t['element']}' is for agent:{t['role']}, not {by}")
        live = t["claimed_by"] and t["lease_until"] and t["lease_until"] > run.now
        if worker is not None and t["claimed_by"] != worker:
            raise Conflict(f"worker {worker} no longer holds step {token_id} (claimed by {t['claimed_by']})")
        if worker is None and live:
            raise Conflict(f"an agent is working on step '{t['name'] or t['element']}' ({t['claimed_by']})")
    data = dict(data or {})
    guard_agent_data(run, proc, data, f"step '{t['name'] or t['element']}'")
    node = run.defn(proc).nodes[t["element"]]
    if t["kind"] == "agent" and is_agent(by) and (stop := _bypass(run, proc, t, node, by, data)) is not None:
        return stop
    if t["kind"] == "agent" and is_agent(by) and node.attrs.get("gate"):
        if (stop := _gate(run, proc, t, node, by, data)) is not None:
            return stop
    proc["data"].update(data)
    kind = "agent_result" if t["kind"] == "agent" and is_agent(by) else "completed"
    kept = {"client_id": client_id, "made_at": _made_at(run.now, at)} if client_id else {}
    run.event(kind, proc, t, step=t["name"] or t["element"], data=data, decision=data.get("decision"), **kept)
    if t["kind"] == "fix":
        _update(run, t, state="ready", kind="auto", error=None, role=None, due_at=None)
    else:
        _cancel_boundaries(run, t)
        _leave(run, proc, t, run.defn(proc).nodes[t["element"]].outgoing, by=by)
    _advance(run, proc)
    run.flush()
    return {"task_id": token_id, "process_id": proc["id"], "item_id": proc["item_id"], "process_state": proc["state"]}

def _made_at(now: datetime, at: str | None) -> str:
    """When the phone says it was done: its own time, never in the future or more than a week back."""
    try:
        made = datetime.fromisoformat(str(at)) if at else now
    except ValueError:
        made = now
    if made.tzinfo is None:
        made = made.replace(tzinfo=now.tzinfo)
    return min(max(made, now - timedelta(days=7)), now).isoformat()

def _fixed_gate(run: _Run, proc: dict, t: dict) -> str | None:
    node = run.defn(proc).nodes.get(t["element"]) if proc else None
    return node.fixed_gate if node else None

def _gate(run: _Run, proc: dict, t: dict, node, by: str, data: dict) -> dict | None:
    """A confidence gate on an agent step (P5.10, `fuzer:gate`): the agent's result goes ahead when its confidence
    meets the policy's threshold for the case's asset criticality; else (or when it says it could not check
    something) the step stops at a person, its role's queue, with the agent's proposal and the reason. None: go on."""
    from ..core import gates

    item = run.conn.execute("select subjects from work_item where id = %s", (proc["item_id"],)).fetchone()
    subject = (item or {}).get("subjects") or []
    crit = gates.most_critical(gates.criticality(run.conn, s) for s in subject)
    raw = data.get("confidence")
    try:
        confidence = float(raw) if raw is not None else None
    except (TypeError, ValueError):
        confidence = None
    missed = data.get("could_not_check") or []
    out = gates.check(run.conn, node.attrs["gate"], confidence, actor=by, criticality=crit,
                      could_not_check=[missed] if isinstance(missed, str) else list(missed),
                      ref=f"task:{t['id']}", item_id=proc["item_id"])
    if out["proceed"]:
        data["gate"] = {"decision": out["decision_id"], "reason": out["reason"]}
        return None
    return _to_person(run, proc, t, node, data, out["reason"], out["decision_id"])

def _to_person(run: _Run, proc: dict, t: dict, node, data: dict, reason: str, decision: int | None) -> dict:
    """The agent's result stops at a person (its gate's role, or the case owner's) with its proposal and the reason."""
    role = node.attrs.get("gateRole") or node.attrs.get("fallbackRole") or _owner(run, proc)
    _update(run, t, kind="user", role=role, assignee=None, claimed_by=None, lease_until=None, requires_human=True,
            due_at=t["due_at"] or run.now + DEFAULT_SLA)
    run.event("gated", proc, t, step=node.label, proposal=data, reason=reason, decision=decision, to=f"role:{role}")
    run.flush()
    return {"task_id": t["id"], "process_id": proc["id"], "item_id": proc["item_id"], "process_state": proc["state"],
            "gated": True, "reason": reason, "to": f"role:{role}"}

def _bypass(run: _Run, proc: dict, t: dict, node, by: str, data: dict) -> dict | None:
    """The bypass_safeguard gate (P3.9c): an agent's result on a case about equipment whose safeguard is bypassed
    never goes ahead on its own, whatever its confidence: it stops at a person, naming the bypass. None: go on."""
    from ..core import gates

    item = run.conn.execute("select subjects from work_item where id = %s", (proc["item_id"],)).fetchone()
    reason = gates.refuse_on_bypass(run.conn, (item or {}).get("subjects") or [], by,
                                    what=f"The agent's result on step '{t['name'] or t['element']}'",
                                    ref=f"task:{t['id']}", item_id=proc["item_id"])
    if reason is None:
        return None
    decision = run.conn.execute("select max(id) as id from gate_decision where ref = %s", (f"task:{t['id']}",)
                                ).fetchone()["id"]
    return _to_person(run, proc, t, node, data, reason, decision)

@_op
def claim(conn, token_id: int, by: str, now: datetime | None = None) -> dict:
    run = _Run(conn, by, now)
    proc, t = _locked_task(run, token_id)
    _waiting_task(t)
    if t["kind"] == "agent":
        raise Conflict("agent steps are claimed by workers; hand it off to take it over")
    if (t["requires_human"] or _fixed_gate(run, proc, t)) and is_agent(by):
        raise Forbidden(f"step '{t['name'] or t['element']}' needs a person")
    if t["assignee"] and t["assignee"] != by:
        raise Conflict(f"already claimed by {t['assignee']}")
    _update(run, t, assignee=by)
    run.event("claimed", proc, t)
    run.flush()
    return {"task_id": token_id, "assignee": by}

@_op
def release(conn, token_id: int, by: str, now: datetime | None = None) -> dict:
    run = _Run(conn, by, now)
    proc, t = _locked_task(run, token_id)
    _waiting_task(t)
    if t["assignee"] != by:
        raise Conflict(f"only {t['assignee'] or 'whoever claims it'} can release it")
    _update(run, t, assignee=None)
    run.event("released", proc, t)
    run.flush()
    return {"task_id": token_id, "assignee": None}

@_op
def hand_off(conn, token_id: int, by: str, to: str, reason: str | None = None, now: datetime | None = None) -> dict:
    """Give a step to a person (`alice`), a role's queue (`role:ops_lead`) or an agent (`agent:maintenance-integrity`)."""
    run = _Run(conn, by, now)
    proc, t = _locked_task(run, token_id)
    _waiting_task(t)
    before = t["assignee"] or (f"agent:{t['role']}" if t["kind"] == "agent" else f"role:{t['role']}")
    if t["kind"] == "agent" and t["claimed_by"] and t["lease_until"] and t["lease_until"] > run.now:
        raise Conflict(f"an agent is working on it ({t['claimed_by']})")
    n = run.defn(proc).nodes[t["element"]]
    if to.startswith("agent:"):
        role = to.split(":", 1)[1]
        if t["requires_human"] or n.fixed_gate:
            raise Forbidden(f"step '{n.label}' needs a person; it can't go to an agent")
        if role not in bpmn.AGENT_ROLES:
            raise WorkError(f"unknown agent '{role}'")
        if t["kind"] == "fix":
            raise WorkError("a failed step needs a person to fix it")
        _update(run, t, kind="agent", role=role, assignee=None, run_after=run.now, attempts=0, claimed_by=None,
                lease_until=None, error=None)
    else:
        role, person = (to.split(":", 1)[1], None) if to.startswith("role:") else (None, to)
        if role and role not in bpmn.PERSON_ROLES:
            raise WorkError(f"unknown role '{role}'")
        if person:
            from . import roles

            if (cover := roles.covering(conn, person, run.now)) != person:
                run.event("delegated", proc, t, **{"for": person, "to": cover})
                person = cover
        cols = {"assignee": person, "claimed_by": None, "lease_until": None}
        if role:
            cols["role"] = role
        if t["kind"] == "agent":
            cols |= {"kind": "user", "role": role or n.attrs.get("fallbackRole") or _owner(run, proc),
                     "due_at": t["due_at"] or run.now + DEFAULT_SLA}
        _update(run, t, **cols)
    run.event("handed_off", proc, t, **{"from": before, "to": to, "reason": reason})
    run.flush()
    return {"task_id": token_id, "to": to}

def agent_failed(conn, token_id: int, worker: str, error: str, now: datetime | None = None,
                 max_attempts: int = 3, backoff: timedelta = timedelta(seconds=30), hold: bool = False) -> dict:
    """An agent step raised: retry later with backoff, or after `max_attempts` give it to a person. With `hold` (the
    model could not be reached, P5.32a) it stays with its agent and is tried again until the model answers
    (retry.wait). `error` is the plain line a page shows (retry.plain), never the exception."""
    return _agent_failed(conn, token_id, worker, error, now, max_attempts, backoff, hold)

@_op
def _agent_failed(conn, token_id, worker, error, now, max_attempts, backoff, hold=False) -> dict:
    run = _Run(conn, f"agent:{worker}", now)
    proc, t = _locked_task(run, token_id)
    if t["state"] != "waiting" or t["kind"] != "agent" or t["claimed_by"] != worker:
        return {"task_id": token_id, "ignored": True}
    actor = f"agent:{t['role']}"
    if t["attempts"] >= max_attempts and not hold:
        n = run.defn(proc).nodes[t["element"]]
        role = n.attrs.get("fallbackRole") or _owner(run, proc)
        _update(run, t, kind="user", role=role, assignee=None, claimed_by=None, lease_until=None, error=error,
                due_at=run.now + DEFAULT_SLA)
        run.event("handed_off", proc, t, actor=actor, **{"from": actor, "to": f"role:{role}",
                  "reason": f"Fuzer could not do it in {t['attempts']} tries" if error in (_retry.FAILED, _retry.UNREACHED)
                  else error})
        out = {"task_id": token_id, "handed_to": role}
    else:
        retry = run.now + (_retry.wait(t["attempts"]) if hold else backoff * 2 ** (t["attempts"] - 1))
        _update(run, t, claimed_by=None, lease_until=None, run_after=retry, error=error)
        run.event("agent_failed", proc, t, actor=actor, error=error, attempt=t["attempts"], retry_at=retry.isoformat())
        out = {"task_id": token_id, "retry_at": retry}
    run.flush()
    return out

@_op
def retry_agent(conn, token_id: int, by: str, now: datetime | None = None) -> dict:
    """Try again (P5.32a): an agent step waiting to retry runs now; a step its agent gave to a person after failing,
    that nobody has taken, goes back to that agent. Anything else has no agent to ask again."""
    run = _Run(conn, by, now)
    proc, t = _locked_task(run, token_id)
    _waiting_task(t)
    if t["kind"] == "agent":
        if t["claimed_by"] and t["lease_until"] and t["lease_until"] > run.now:
            raise Conflict("the agent is working on it now")
        _update(run, t, run_after=run.now)
        role = t["role"]
    else:
        role = failed_agent(conn, t)
        if role is None or t["assignee"]:
            raise WorkError("this step has no agent to ask again")
        _update(run, t, kind="agent", role=role, assignee=None, run_after=run.now, attempts=0, claimed_by=None,
                lease_until=None, error=None)
    run.event("retried", proc, t, agent=role)
    run.flush()
    return {"task_id": token_id, "agent": role}

def failed_agent(conn, t: dict) -> str | None:
    """The agent a person's step came from when that agent failed it (its own hand-off, with an error kept), else
    None."""
    if t["kind"] == "agent" or not t.get("error"):
        return None
    h = conn.execute("select data->>'from' as src from work_event where token_id = %s and kind = 'handed_off' "
                     "order by id desc limit 1", (t["id"],)).fetchone()
    src = (h or {}).get("src") or ""
    return src.removeprefix("agent:") if src.startswith("agent:") and src.removeprefix("agent:") in bpmn.AGENT_ROLES \
        else None

def requeue_unreached(conn, now: datetime | None = None, limit: int = 100) -> int:
    """Steps an agent gave to a person because the model could not be reached, that nobody has taken, go back to
    their agent (P5.32a): work that failed while a key was bad recovers once it works, with nobody pressing anything."""
    rows = conn.execute("select id, error from work_token where state = 'waiting' and kind in ('user', 'fix') "
                        "and assignee is null and error is not null order by id limit %s", (limit,)).fetchall()
    conn.commit()
    done = 0
    for r in rows:
        if not _retry.unreached(r["error"]):
            continue
        try:
            retry_agent(conn, r["id"], SYSTEM, now)
            done += 1
        except (WorkError, Conflict):
            continue
    return done

# A case whose event the IOC shelved is off every queue until the shelf's date (#1390): the work tick puts it back.
NOT_SHELVED = ("not exists (select 1 from exception_record x where x.item_id = i.id and x.state = 'open' "
               "and x.shelved_until > %(now)s)")

# A row's `handed_reason` is what a person said when they sent it on. The engine's own moves are left out: every row
# put back in its queue repeated "Back to its own queue: overdue work stays with its team, marked escalated" (tour E10),
# and an agent's own hand-off after failing put its error on My work (tour H1).
_TASKS = """
    select t.id as task_id, t.element, t.name, t.kind, t.role, t.assignee, t.requires_human, t.due_at, t.escalated_at,
           t.error, t.created_at, t.due_at < %(now)s as overdue, t.claimed_by, t.lease_until,
           (select data->>'reason' from work_event h where h.token_id = t.id and h.kind = 'handed_off' and h.actor <> 'system'
            and h.actor not like 'agent:%%'
            order by h.id desc limit 1) as handed_reason,
           i.id as item_id, i.type, i.title, i.priority, i.subjects, p.id as process_id, p.process_key, p.definition_id,
           {checklist}
    from work_token t join work_process p on p.id = t.process_id join work_item i on i.id = t.item_id
    where t.state = 'waiting' and t.kind = any(%(kinds)s) and {who} and """ + NOT_SHELVED + """
    order by i.priority desc nulls last, t.due_at nulls last, t.id limit %(limit)s
"""

_ITEMS = """
    select null::bigint as task_id, null as element, i.step as name, 'item' as kind, i.role, i.assignee,
           false as requires_human, i.due as due_at, null::timestamptz as escalated_at, null as error, i.created_at,
           i.due < %(now)s as overdue, null as claimed_by, null::timestamptz as lease_until,
           (select data->>'reason' from work_event h where h.item_id = i.id and h.token_id is null
            and h.kind = 'handed_off' and h.actor <> 'system'
            and h.actor not like 'agent:%%' order by h.id desc limit 1) as handed_reason, i.id as item_id, i.type, i.title, i.priority, i.subjects,
           null::bigint as process_id, null as process_key, null::bigint as definition_id, {checklist}
    from work_item i
    where i.closed_at is null and {who} and not exists (select 1 from work_process p where p.item_id = i.id)
      and """ + NOT_SHELVED + """
    order by i.priority desc nulls last, i.due nulls last, i.id limit %(limit)s
"""

ALL_ROWS = 100_000  # counting every open row; lists still stop at their own limit


_ACTING = object()
# A step (or case) of the person's own counts in the roles they act as, or when it sits in no role's queue (#1380).
OWN_IN_ACTING = "(%(acting)s::text[] is null or {r} is null or {r} = any(%(acting)s))"


def my_work(conn, person: str, roles: list[str] | None = None, limit: int = 200, now: datetime | None = None,
            acting=_ACTING) -> dict:
    """A person's open tasks ('mine': claimed by or assigned to them, or to someone away whom they cover) and their
    roles' queue (unclaimed). `acting`: the roles the demo account acts as (acting_roles, the default), outside which
    its own steps don't count: acting as the ops lead, it isn't shown an operator's job (#1380)."""
    from . import roles as roles_

    now = now or utcnow()
    roles = roles if roles is not None else roles_of(conn, person)
    acting = acting_roles(conn, person) if acting is _ACTING else acting
    covering = roles_.covered_by(conn, person, now)
    # Counted over every open row, listed up to `limit`: a count taken from the listed page read "200
    # unclaimed" when the queue held more.
    args = {"person": person, "people": [person, *covering], "roles": roles, "now": now, "limit": ALL_ROWS,
            "kinds": ["user", "fix"], "acting": acting}
    mine_tasks = "t.assignee = any(%(people)s) and " + OWN_IN_ACTING.format(r="t.role")
    mine_items = "i.assignee = any(%(people)s) and " + OWN_IN_ACTING.format(r="i.role")
    parts = {"mine": (conn.execute(_TASKS.format(checklist=PROGRESS_SQL, who=mine_tasks), args).fetchall(),
                      conn.execute(_ITEMS.format(checklist=PROGRESS_SQL, who=mine_items), args).fetchall()),
             "queue": (conn.execute(_TASKS.format(checklist=PROGRESS_SQL, who="t.assignee is null and t.role = any(%(roles)s)"), args).fetchall(),
                       conn.execute(_ITEMS.format(checklist=PROGRESS_SQL, who="i.assignee is null and i.role = any(%(roles)s)"), args).fetchall())}
    mine, queue = (parts["mine"][0] + parts["mine"][1]), (parts["queue"][0] + parts["queue"][1])
    for r in mine:
        r["covering_for"] = r["assignee"] if r["assignee"] != person else None
    soon = now + DUE_SOON

    def counts(rows):
        return {"total": len(rows), "overdue": sum(bool(r["overdue"]) for r in rows),
                "due_soon": sum(1 for r in rows if r["due_at"] and now <= r["due_at"] < soon)}
    totals = {"mine": counts(mine), "queue": counts(queue)}
    mine, queue = (parts[k][0][:limit] + parts[k][1][:limit] for k in ("mine", "queue"))
    _bulk_labels(conn, mine + queue)
    return {"person": person, "roles": roles, "covering": covering, "mine": mine, "queue": queue,
            "counts": totals}


def _bulk_labels(conn, rows: list[dict]) -> None:
    """Each person step's bulk actions (labels from its form), so the inbox knows which rows can be ticked, and its
    error in plain words."""
    labels: dict[tuple, list[str]] = {}
    for r in rows:
        r["error"] = _retry.plain(r["error"])  # one plain line on My work, never the exception (P5.32a, tour H1)
        key = (r["definition_id"], r["element"])
        if r["kind"] != "user" or r["requires_human"]:
            r["bulk"] = []
            continue
        if key not in labels:
            f = _definition(conn, r["definition_id"]).nodes[r["element"]].attrs.get("form")
            schema = (form(conn, f) or {}).get("schema") or {} if f else {}
            labels[key] = [b["label"] for b in schema.get("fuzer", {}).get("bulk", [])]
        r["bulk"] = labels[key]

def agent_work(conn, role: str, limit: int = 50, now: datetime | None = None) -> list[dict]:
    """Agent steps waiting for an agent role, claimed or not."""
    now = now or utcnow()
    rows = conn.execute(_TASKS.format(checklist=PROGRESS_SQL, who="t.role = %(role)s"),
                        {"role": role, "now": now, "limit": limit, "kinds": ["agent"]}).fetchall()
    return [{**r, "error": _retry.plain(r["error"])} for r in rows]

def agent_inbox(conn, role: str, limit: int = 50, now: datetime | None = None) -> dict:
    """What an agent role has to do: its agent steps, person steps it claimed or was handed (not
    requiresHuman ones, which it can't take), and items without a process in its queue."""
    now = now or utcnow()
    args = {"person": f"agent:{role}", "roles": [role], "now": now, "limit": limit, "kinds": ["user"]}
    return {"agent": role, "steps": agent_work(conn, role, limit, now),
            "tasks": conn.execute(_TASKS.format(checklist=PROGRESS_SQL, who="t.assignee = %(person)s"), args).fetchall(),
            "items": conn.execute(_ITEMS.format(checklist=PROGRESS_SQL, who="(i.assignee = %(person)s or (i.assignee is null and "
                                                   "i.role = any(%(roles)s)))"), args).fetchall()}

def _form_of(conn, t: dict) -> dict | None:
    proc = conn.execute("select definition_id from work_process where id = %s", (t["process_id"],)).fetchone()
    key = _definition(conn, proc["definition_id"]).nodes[t["element"]].attrs.get("form")
    return (form(conn, key) or {"key": key, "version": None, "schema": None}) if key else None

def task(conn, token_id: int, now: datetime | None = None) -> dict:
    """One step as the inbox shows it: the step, its item, the process data (the form's starting values),
    the form-js form and its bulk actions, and the evidence so far: what agents found, messages that
    reached the process, comments, and the entities it is about."""
    now = now or utcnow()
    t = conn.execute(
        """
        select t.id as task_id, t.element, t.name, t.kind, t.state, t.role, t.assignee, t.requires_human, t.due_at,
               t.escalated_at, t.error, t.created_at, t.finished_at, t.finished_by, t.claimed_by, t.lease_until,
               t.attempts, t.run_after, t.due_at < %s as overdue, t.process_id, t.item_id, p.process_key,
               p.definition_id, d.version, p.data
        from work_token t join work_process p on p.id = t.process_id join work_definition d on d.id = p.definition_id
        where t.id = %s
        """, (now, token_id)).fetchone()
    if t is None:
        raise NotFound("unknown task")
    item = conn.execute("select id, type, title, subjects, state, outcome, step, priority, assignee, role, due, "
                        "created_by, source, created_at from work_item where id = %s", (t["item_id"],)).fetchone()
    f = _form_of(conn, {"process_id": t["process_id"], "element": t["element"]})
    events = conn.execute("select id, kind, actor, element, data, at from work_event where item_id = %s "
                          "and kind in ('agent_result', 'message', 'commented') order by id desc", (t["item_id"],)).fetchall()
    subjects = conn.execute(
        "select s.id as fuzer_id, e.kind, l.label from unnest(%s::text[]) with ordinality s(id, n) "
        "left join entity e on e.fuzer_id = s.id left join entity_label l on l.fuzer_id = s.id order by s.n",
        (item["subjects"],)).fetchall()
    task_ = {k: v for k, v in t.items() if k != "data"}
    # what failed, in one plain line, and the agent a person can ask again (P5.32a): never the error or the worker
    task_ |= {"error": _retry.plain(t["error"]), "retry_agent": t["role"] if t["kind"] == "agent" and t["error"]
              else failed_agent(conn, {**t, "id": token_id})}
    return {
        "task": task_, "item": item, "data": t["data"],
        "form": f and {"key": f["key"], "version": f["version"],
                       "schema": f["schema"] and {k: v for k, v in f["schema"].items() if k != "fuzer"}},
        "bulk": ((f or {}).get("schema") or {}).get("fuzer", {}).get("bulk", []),
        "evidence": {"agents": [e for e in events if e["kind"] == "agent_result"],
                     "messages": [e for e in events if e["kind"] == "message"],
                     "comments": [e for e in events if e["kind"] == "commented"],
                     "subjects": subjects},
    }

def bulk_complete(conn, token_ids: list[int], by: str, action: str, reason: str | None = None,
                  now: datetime | None = None) -> dict:
    """Complete several person steps with one of their forms' bulk actions (closing false alarms, say).
    Only actions a step's form declares count, and never on a requiresHuman step: those stay one by one.
    Each step is its own transaction; the ones refused say why."""
    done, refused = [], []
    for tid in token_ids:
        try:
            t = conn.execute("select * from work_token where id = %s", (tid,)).fetchone()
            if t is None:
                raise NotFound("unknown task")
            conn.commit()
            if t["requires_human"]:
                raise Forbidden(f"step '{t['name'] or t['element']}' needs a decision of its own")
            f = _form_of(conn, t) if t["kind"] == "user" else None
            bulk = next((b for b in ((f or {}).get("schema") or {}).get("fuzer", {}).get("bulk", [])
                         if b["label"] == action), None)
            if bulk is None:
                raise WorkError(f"step '{t['name'] or t['element']}' has no bulk action '{action}'")
            data = dict(bulk["data"])
            if reason and bulk.get("reason_key"):
                data[bulk["reason_key"]] = reason
            complete(conn, tid, by, data, now=now)
            done.append(tid)
        except WorkError as e:
            conn.rollback()
            refused.append({"task_id": tid, "error": str(e)})
    return {"done": done, "refused": refused}


def work_across(person: str, allowed: list[str] | None = None) -> list[dict]:
    """A person's Inbox in every project they hold a role in (#497): one entry per project with their roles there,
    their steps and their roles' unclaimed queue. `allowed` limits it to the projects they may open (None: any);
    holding a routing role somewhere never opens a project they aren't granted.

    Only roles they were given count (assigned_roles): an owner or the demo account may act as anyone everywhere, and
    its My work listed every other site's ops lead queue, "and 84 at other sites" (tour D15). What is assigned to them
    by name at another site is still theirs."""
    from ..core import db, projects

    with db.connect() as conn:
        names = [n for n in projects.stored(conn) if allowed is None or n in allowed]
        # The roles the demo account acts as here hold in its other fields too (#1380): acting as an operator, it
        # isn't shown another site's planner and ops lead work.
        here = acting_roles(conn, person)
    out = []
    for name in names:
        with db.connect() as conn, projects.use(conn, name), db.connect() as scoped:
            if not roles_of(scoped, person):  # a disabled account holds nothing
                continue
            acting = acting_roles(scoped, person) or here
            roles = [r for r in assigned_roles(scoped, person) if acting is None or r in acting]
            w = my_work(scoped, person, roles, acting=acting)
            if not roles and not w["mine"]:
                continue
            out.append({"project": name, "roles": roles, "mine": w["mine"], "queue": w["queue"],
                        "counts": w["counts"]})
    return out

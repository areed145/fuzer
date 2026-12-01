"""The Work port: the one way code outside the work engine opens, feeds and closes cases.

Sources, analyses and operations raise work (a source problem, an IOW breach, an upset, the day's report, an
opportunity) without importing the engine, so the engine can sit above them as a shared-core module and a
deployment could hand the same requests to another system (an SAP PM or ServiceNow adapter) instead.

    open_case(conn, type, title, by, ...)                 a work item with no process behind it
    start_or_correlate(conn, process_key, data, by, ...)  start a process, or add evidence to its open one
    close_case(conn, item_id, state, by, reason)          finish or cancel a case
    cancel_case(conn, item_id, by, reason)                cancel a case and any process running it
    agent_steps(conn, role, limit)                        open agent steps for a role (the board reads these)
    dispatch(conn, item_id, by, to, reason)               give a case (or its open person step) to someone
    return_to(conn, item_id, person, fallback, reason)    give back what a person holds to a desk queue
    set_due(conn, item_id, by, due, reason)               move a case's due date (its open person steps' SLA clock)
    attach_process(conn, item_id, process_key, data, by)  put an open case with no process onto a published one
    report_field_step(conn, item_id, person, result, ...) the field's report completes its step in the process
    comment(conn, item_id, by, text)                      add a note to a case's history
    process_routing(conn, process_key)                    each step of the published process: its lane, SLA, escalation
    role_holders(conn, role)                              who on the roster holds a role (its queue reaches them)

Every function takes the caller's connection and writes in its transaction, as the engine always has. The
implementation is the built-in engine unless `use()` names another module with the same functions.
"""

from importlib import import_module
from types import ModuleType

DEFAULT = "fuzer.workflow.engine"
_impl: ModuleType | None = None


class WorkError(Exception):
    """A request the work implementation refused: an unknown process, a missing correlation key, a closed case.
    The engine's own errors are this type, so callers catch it without importing the engine."""


def use(module: str | ModuleType | None) -> None:
    """Choose the implementation: a module (or its dotted name) with this port's functions; None restores the
    built-in engine."""
    global _impl
    _impl = import_module(module) if isinstance(module, str) else module


def _engine() -> ModuleType:
    global _impl
    if _impl is None:
        _impl = import_module(DEFAULT)  # by name: core must not import the engine, which sits above it
    return _impl


def open_case(conn, type: str, title: str, by: str, **fields) -> dict:
    """A new work item (subjects, priority, assignee, role, due, source, payload as keywords); returns its row."""
    return _engine().create_item(conn, type, title, by, **fields)


def start_or_correlate(conn, process_key: str, data: dict, by: str, **fields) -> dict:
    """Start the published `process_key` for this data, or send the data as evidence to the one already open
    for the same correlation key. Returns the engine's result, with `item_id` and `started`."""
    return _engine().start_or_correlate(conn, process_key, data, by=by, **fields)


def attach_process(conn, item_id: int, process_key: str, data: dict, by: str) -> dict | None:
    """Put an open case that has no process onto a published one, keeping who holds it and when it is due; None
    when it is closed or already has a process."""
    return _engine().attach_process(conn, item_id, process_key, data, by)


def close_case(conn, item_id: int, state: str, by: str, reason: str | None = None) -> dict:
    """Move a case to `done` or `cancelled` (or another state the engine allows), with the reason on its history. A
    case with a process has its open steps ended with it."""
    return _engine().close_item(conn, item_id, state, by, reason=reason)


def cancel_case(conn, item_id: int, by: str, reason: str | None = None) -> dict:
    """Cancel a case even while a process runs it (a case merged into another's, say): the process stops with it."""
    return _engine().cancel_item(conn, item_id, by, reason)


def agent_steps(conn, role: str, limit: int = 100) -> list[dict]:
    """Open steps waiting for an agent role, most urgent first."""
    return _engine().agent_work(conn, role, limit=limit)


def dispatch(conn, item_id: int, by: str, to: str, reason: str | None = None) -> dict:
    """Give a case to a person, `role:<role>` or `agent:<role>`: a case without a process directly, a process's
    open person step otherwise (the one due first)."""
    return _engine().dispatch_item(conn, item_id, by, to, reason)


def steps_past_dispatch(conn, item_id: int) -> list[str]:
    """The names of a case's open person steps that are not where its dispatch is decided (work already chosen)."""
    return _engine().steps_past_dispatch(conn, item_id)


def reassign(conn, item_id: int, by: str, to: str, reason: str | None = None) -> dict:
    """Give everything open on a case to a person or `role:<role>`: each open person step, or the case when no
    process runs it."""
    return _engine().reassign_item(conn, item_id, by, to, reason)


def return_to(conn, item_id: int, person: str, fallback: str, reason: str | None = None) -> dict | None:
    """Give back what `person` holds on a case to its step's (or its) desk queue, else `fallback` (the IOC's queue),
    without sending it on to the field. None when nothing on the case is with them."""
    return _engine().return_item(conn, item_id, person, fallback, reason)


def set_due(conn, item_id: int, by: str, due, reason: str | None = None) -> dict:
    """Move a case's due date: a case with a process moves its open person steps' due times."""
    return _engine().set_item(conn, item_id, by, reason=reason, due=due)


def set_priority(conn, item_id: int, by: str, priority: float, reason: str | None = None) -> dict:
    """Change a case's priority (a case with a process: its process data too)."""
    return _engine().set_item(conn, item_id, by, reason=reason, priority=priority)


def report_field_step(conn, item_id: int, person: str, result: str, note: str | None, reason: str,
                      fallback: str) -> dict | None:
    """Complete the field step `person` holds on a case (`done` or `could_not_do`, with their note) and hand the step
    the process returns to to its desk queue, else `fallback`. None when they hold no field step there."""
    return _engine().report_field_step(conn, item_id, person, result, note, reason, fallback)


def take(conn, item_id: int, person: str) -> dict:
    """A person takes a case from its queue: its open person step (or the case, when no process runs it) is theirs."""
    return _engine().take_item(conn, item_id, person)


def complete_step(conn, step_id: int, by: str, data: dict | None = None) -> dict:
    """Complete a person step with its form's data, as the person doing it."""
    return _engine().complete(conn, step_id, by, data)


def add_person(conn, name: str, roles: list[str], by: str) -> dict:
    """Put a person on this project's roster with these routing roles."""
    return _engine().set_person(conn, name, roles, by=by)


def person_roles(conn) -> list[str]:
    """The person roles (queues) work can be routed to: `role:<name>` for each."""
    return _engine().person_roles(conn)


def roles_of(conn, person: str) -> list[str]:
    """The routing roles a person holds (operator, maintenance, ...), so work sent to `role:<role>` reaches them."""
    return _engine().roles_of(conn, person)


def acting_roles(conn, person: str) -> list[str] | None:
    """The roles the demo account picked to act as here, else None: what is its own counts only in those roles."""
    return _engine().acting_roles(conn, person)


def comment(conn, item_id: int, by: str, text: str, attachments: list[dict] | None = None) -> dict:
    """A note on a case's history (what a field operator reported, say), with any photos it carries."""
    return _engine().comment(conn, item_id, by, text, attachments)


def process_routing(conn, process_key: str, data: dict | None = None) -> list[dict] | None:
    """Each step of the published version of `process_key` as it will route (role or agent, SLA, escalation, form),
    so routing can be explained without starting it; `data` works out roles given as expressions (`=role`). None
    when no version is published."""
    return _engine().published_routing(conn, process_key, data)


def role_holders(conn, role: str) -> list[str]:
    """The people whose roles include `role`, so work sent to its queue reaches them."""
    return _engine().role_holders(conn, role)

"""The workflow engine (#97): items, tasks, processes, definitions, forms and people."""

import logging
from datetime import datetime
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import (
    JSONResponse,
    Response,
)
from pydantic import BaseModel, Field

from ..workflow import engine as work
from .deps import get_conn
from .security import AuthenticatedRoute

router = APIRouter(route_class=AuthenticatedRoute)
log = logging.getLogger(__name__)


# --- work engine (#97) ---------------------------------------------------------------------------

def work_error(request, e: work.WorkError):
    body = {"detail": str(e)}
    if isinstance(e, work.CheckFailed):
        body["problems"] = [vars(p) for p in e.problems]
    return JSONResponse(body, status_code=e.status)


class WorkBy(BaseModel):
    by: str


class WorkDefinitionIn(BaseModel):
    xml: str
    by: str


class WorkStart(BaseModel):
    process_key: str
    by: str
    data: dict[str, Any] = {}
    title: str | None = None
    subjects: list[str] | None = None
    priority: float | None = None
    correlation_key: str | None = None
    correlate: bool = False   # send to the open process with the same correlation key instead, if there is one


class WorkComplete(BaseModel):
    by: str
    data: dict[str, Any] = {}
    client_id: str | None = None           # a completion the phone kept offline: applied once (P5.17e)
    at: str | None = None                  # when the phone did it


class WorkHandOff(BaseModel):
    by: str
    to: str                   # a person, role:<role> or agent:<role>
    reason: str | None = None


class WorkComment(BaseModel):
    by: str
    text: str
    attachments: list[dict[str, Any]] = []


class CheckIn(BaseModel):
    text: str
    subjects: list[str] = []


class ChecklistAdd(BaseModel):
    by: str
    items: list[CheckIn] = Field(min_length=1, max_length=30)


class ChecklistChange(BaseModel):
    by: str
    state: Literal["open", "done", "skipped"] | None = None
    note: str | None = None
    text: str | None = None   # a new wording


class WorkTransition(BaseModel):
    by: str
    state: str
    reason: str | None = None


class WorkItemIn(BaseModel):
    type: str
    title: str
    by: str
    subjects: list[str] = []
    priority: float | None = None
    assignee: str | None = None
    role: str | None = None
    due: datetime | None = None
    source: str | None = None
    payload: dict[str, Any] = {}
    checklist: list[str] = Field(default=[], max_length=30)   # what it asks for, one item per line


class DraftConfirm(BaseModel):
    by: str = ""


class WorkMessage(BaseModel):
    name: str
    correlation_key: str
    by: str = work.SYSTEM
    payload: dict[str, Any] = {}
    process_key: str | None = None


class WorkDraft(BaseModel):
    process_key: str
    by: str
    from_id: int | None = None  # copy this version (default: the published one) unless a draft is open


class WorkGenerate(BaseModel):
    description: str = Field(min_length=1, max_length=12000)
    by: str = Field(min_length=1, max_length=200)


class WorkMigrate(BaseModel):
    by: str
    definition_id: int
    mapping: dict[str, str] = {}


class WorkBulk(BaseModel):
    by: str
    task_ids: list[int] = Field(max_length=1000)
    action: str               # the label of a bulk action the tasks' form declares
    reason: str | None = None


class WorkPerson(BaseModel):
    roles: list[str]
    by: str = work.SYSTEM


class WorkCover(BaseModel):
    roles: list[str]
    projects: list[str] = []  # empty: every project
    by: str = work.SYSTEM


@router.get("/work/items")
def work_items(state: str | None = "open", type: str | None = None, assignee: str | None = None,
               role: list[str] | None = Query(None), subject: str | None = None, overdue: bool | None = None,
               q: str | None = None, limit: int = 50, offset: int = 0, conn=Depends(get_conn)):
    """Work items ranked by priority, with filters, the total and how many are overdue or due soon."""
    return work.list_items(conn, None if state == "all" else state, type, assignee, role, subject, overdue, q,
                           min(limit, 1000), offset)


@router.post("/work/items")
def work_item_create(i: WorkItemIn, conn=Depends(get_conn)):
    """A task with an owner, a due date and a history. Asked of a role's queue, it runs as the standard task process
    (the role's SLA and escalation, #509); for a named person it is a plain work item."""
    import secrets

    from ..ops import routing
    from ..workflow import checklist
    row = routing.open_task(conn, i.type, i.title, i.by, key=f"api:{secrets.token_hex(8)}", role=i.role,
                            assignee=i.assignee, data=i.payload, subjects=i.subjects, priority=i.priority, due=i.due,
                            source=i.source)
    if lines := [t for t in i.checklist if t.strip()]:
        checklist.add(conn, row["id"], i.by, [{"text": t} for t in lines])
    return row


@router.get("/work/drafts/{draft_id}")
def work_draft(draft_id: str, conn=Depends(get_conn)):
    """Work the assistant proposed to the person reading it, and what became of it."""
    from ..workflow import work_drafts
    return work_drafts.get(conn, draft_id)


@router.post("/work/drafts/{draft_id}/confirm")
def work_draft_confirm(draft_id: str, m: DraftConfirm, conn=Depends(get_conn)):
    """The person creates the item. Sending this twice gives the same item."""
    from ..workflow import work_drafts
    return work_drafts.confirm(conn, draft_id, m.by)


@router.get("/work/items/{item_id}")
def work_item(item_id: int, conn=Depends(get_conn)):
    """An item with its processes (path taken, open steps), every event in its history, the finding of every
    exception it works (`sources`, P1.1), and whether an agents
    provider is configured: without one no agent worker runs, so an agent step will wait until a person takes it."""
    from ..agents import brief, ledger
    from ..core import llm, settings
    from ..ops import exceptions

    return {**work.item(conn, item_id), "agents_configured": llm.configured("agents"),
            "sources": exceptions.on_case(conn, item_id), "brief": brief.view(conn, item_id),
            "agent_spend": {"usd": ledger.case_spend(conn, item_id), "cap_usd": settings.get(conn, "agents.case_cap_usd")}}


class BriefVerdict(BaseModel):
    by: str
    followed: Literal["yes", "partly", "no"]
    note: str | None = None


@router.post("/work/items/{item_id}/brief/verdict")
def work_item_brief_verdict(item_id: int, v: BriefVerdict, conn=Depends(get_conn)):
    """The person who decided says whether they followed the specialist brief's proposal (P4.3), for Phase 6."""
    from ..agents import brief

    try:
        return brief.verdict(conn, item_id, v.by, v.followed, v.note)
    except brief.VerdictRefused as e:
        raise HTTPException(403, str(e)) from None
    except ValueError as e:
        raise HTTPException(409, str(e)) from None


@router.post("/work/items/{item_id}/brief/retry")
def work_item_brief_retry(item_id: int, b: WorkBy, conn=Depends(get_conn)):
    """Try again (P5.32a): a brief whose specialist could not be reached is asked for at the agent worker's next idle
    moment. Nothing calls a model here."""
    from ..agents import brief

    try:
        return brief.retry_now(conn, item_id, b.by)
    except ValueError as e:
        raise HTTPException(409, str(e)) from None


@router.get("/work/agent-spend")
def work_agent_spend(since: datetime | None = None, until: datetime | None = None, conn=Depends(get_conn)):
    """Agent spend in a window (P4.4), by agent, by work type and by asset, from each agent step's ledger."""
    from ..agents import ledger

    return ledger.spend(conn, since, until)


@router.get("/work/performance/skills")
def work_performance_skills(conn=Depends(get_conn)):
    """How the specialists' skills are performing (P7.4b): per skill, its briefs and their cost per case, how far they
    were followed, its answer ratings and edits; per specialist, its agent steps and cost per case."""
    from ..agents import earning

    return earning.skills(conn)


@router.get("/work/skill-shortfalls")
def work_skill_shortfalls(since: datetime | None = None, conn=Depends(get_conn)):
    """Where each skill fell short (P6.4a): briefs not followed and answers rated not useful, with the cases."""
    from ..agents import shortfalls

    return shortfalls.gather(conn, since.isoformat() if since else None)


@router.get("/work/undetermined")
def work_undetermined(since: datetime | None = None, conn=Depends(get_conn)):
    """What Fuzer couldn't determine (P6.6), beside the shortfalls: grouped by the source, tool or skill that would
    have answered it, the most cases and answers first, then the most value at stake, with the cases."""
    from ..ops import undetermined

    return undetermined.gather(conn, since.isoformat() if since else None)


class SkillDraft(BaseModel):
    skill: str
    playbook: str
    by: str
    cases: list[dict] = Field(default_factory=list)
    questions: list[dict] = Field(default_factory=list)
    note: str | None = None
    replaces: int | None = None


class SkillAct(BaseModel):
    skill: str
    by: str
    version: int | None = None
    note: str | None = None


def _skill_call(fn, *args):
    from ..agents import skill_versions

    try:
        return fn(*args)
    except skill_versions.VersionRefused as e:
        raise HTTPException(403, str(e)) from None
    except ValueError as e:
        raise HTTPException(409, str(e)) from None


@router.get("/work/skills")
def work_skills(conn=Depends(get_conn)):
    """The skills page: every skill with its live version, a draft waiting and its shortfalls since it went live."""
    from ..agents import skill_book

    return skill_book.listing(conn)


@router.get("/work/skills/detail")
def work_skill_detail(skill: str, conn=Depends(get_conn)):
    """One skill: its live playbook, pack, tools, eval questions and shortfalls since its live version."""
    from ..agents import skill_book

    return _skill_call(skill_book.detail, conn, skill)


@router.get("/work/skills/diff")
def work_skill_diff(skill: str, version: int, conn=Depends(get_conn)):
    """A version's playbook against the live one, line by line."""
    from ..agents import skill_book

    return _skill_call(skill_book.diff, conn, skill, version)


@router.get("/work/skills/versions")
def work_skill_versions(skill: str, conn=Depends(get_conn)):
    """Every version of a skill's playbook (P6.4b), newest first, ending with the one shipped."""
    from ..agents import skill_versions

    return _skill_call(skill_versions.history, conn, skill)


@router.post("/work/skills/versions")
def work_skill_draft(d: SkillDraft, conn=Depends(get_conn)):
    from ..agents import skill_versions

    return _skill_call(skill_versions.draft, conn, d.skill, d.playbook, d.by, d.cases, d.questions, d.note, d.replaces)


@router.post("/work/skills/publish")
def work_skill_publish(a: SkillAct, conn=Depends(get_conn)):
    """A person publishes a draft behind the eval gate (P6.4d): the pack's eval and the draft's questions are asked of
    the live version and the draft, and a draft that scores lower is refused (409) with both scores."""
    from ..agents import skill_gate

    if a.version is None:
        raise HTTPException(422, "say which version to publish")
    try:
        return _skill_call(skill_gate.publish, conn, a.skill, a.version, a.by)
    except skill_gate.GateRefused as e:
        raise HTTPException(409, {"refused": str(e), **e.result}) from None
    except skill_gate.Unavailable as e:
        raise HTTPException(503, str(e)) from None


@router.post("/work/skills/rollback")
def work_skill_rollback(a: SkillAct, conn=Depends(get_conn)):
    """One action: the live version is rolled back and the one before it is live again."""
    from ..agents import skill_versions

    return _skill_call(skill_versions.rollback, conn, a.skill, a.by)


@router.post("/work/skills/set-aside")
def work_skill_set_aside(a: SkillAct, conn=Depends(get_conn)):
    """A person turns a draft down; its work for the skill's owner clears."""
    from ..agents import skill_versions

    if a.version is None:
        raise HTTPException(422, "say which version to set aside")
    return _skill_call(skill_versions.set_aside, conn, a.skill, a.version, a.by, a.note)


@router.get("/work/skills/due")
def work_skills_due(conn=Depends(get_conn)):
    """Skills due a drafted change: fallen short often enough since their live version, with no draft waiting."""
    from ..agents import skill_drafts

    return [{k: v for k, v in s.items() if k != "shortfalls"} | {"shortfalls": len(s["shortfalls"])}
            for s in skill_drafts.due(conn)]


@router.post("/work/items/{item_id}/comment")
def work_item_comment(item_id: int, c: WorkComment, conn=Depends(get_conn)):
    return work.comment(conn, item_id, c.by, c.text, c.attachments)


@router.post("/work/items/{item_id}/checklist")
def work_item_checklist_add(item_id: int, c: ChecklistAdd, conn=Depends(get_conn)):
    """Add items to the end of a case's checklist: what it asks for, ticked off as it is done."""
    from ..workflow import checklist
    return checklist.add(conn, item_id, c.by, [i.model_dump() for i in c.items])


@router.post("/work/items/{item_id}/checklist/{check_id}")
def work_item_checklist_change(item_id: int, check_id: int, c: ChecklistChange, conn=Depends(get_conn)):
    """Tick an item done, mark it not needed (with why), open it again, or reword it."""
    from ..workflow import checklist
    row = checklist.edit(conn, item_id, check_id, c.by, c.text) if c.text is not None else None
    if c.state is not None:
        row = checklist.mark(conn, item_id, check_id, c.by, c.state, c.note)
    if row is None:
        raise HTTPException(422, "Say what changes: a state or a new wording")
    return row


class ChecklistSend(BaseModel):
    by: str
    to: str                   # role:<role> for a queue, or a person
    note: str | None = None   # what the new case's holder should know


@router.post("/work/items/{item_id}/checklist/{check_id}/send")
def work_item_checklist_send(item_id: int, check_id: int, c: ChecklistSend, conn=Depends(get_conn)):
    """Send an item as its own case, part of this one: the item is done when that case is done."""
    from ..workflow import checklist
    return checklist.send(conn, item_id, check_id, c.by, c.to, c.note)


@router.delete("/work/items/{item_id}/checklist/{check_id}")
def work_item_checklist_remove(item_id: int, check_id: int, by: str, conn=Depends(get_conn)):
    from ..workflow import checklist
    return checklist.remove(conn, item_id, check_id, by)


@router.post("/work/items/{item_id}/transition")
def work_item_transition(item_id: int, t: WorkTransition, conn=Depends(get_conn)):
    return work.transition(conn, item_id, t.state, t.by, t.reason)


@router.post("/work/items/{item_id}/hand-off")
def work_item_hand_off(item_id: int, h: WorkHandOff, conn=Depends(get_conn)):
    return work.assign_item(conn, item_id, h.by, h.to, h.reason)


@router.get("/work/inbox")
def work_inbox(person: str, role: list[str] | None = Query(None), conn=Depends(get_conn)):
    """A person's tasks ('mine') and their roles' unclaimed queue, with overdue and due-soon counts.
    Roles default to the ones the person holds."""
    return work.my_work(conn, person, role)


@router.get("/work/home")
def work_home(person: str, mark: bool = False, conn=Depends(get_conn)):
    """What changed on a person's work lately (P5.1): the last day, or back to their last look; `mark` records it."""
    out = work.home(conn, person, mark)
    conn.commit()
    return out


class Watch(BaseModel):
    person: str
    ref: str          # an asset's fuzer id, or case:<id>
    on: bool = True


@router.get("/work/watch")
def work_watching(person: str, conn=Depends(get_conn)):
    """What a person watches (P5.1b)."""
    return work.watching(conn, person)


@router.post("/work/watch")
def work_watch(body: Watch, conn=Depends(get_conn)):
    """Watch an asset or a case, or stop (P5.1b): its changes show on Home under Watching, never assigned."""
    try:
        out = work.watch(conn, body.person, body.ref, body.on)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    conn.commit()
    return out


class SavedView(BaseModel):
    person: str
    role: str
    name: str
    list: str
    filters: dict[str, str] = {}


@router.get("/work/views")
def work_views(person: str, conn=Depends(get_conn)):
    """All work views saved for the person's roles (P5.1c)."""
    return work.views(conn, person)


@router.post("/work/views")
def work_save_view(body: SavedView, conn=Depends(get_conn)):
    """Save All work's filters as a named view for a role the person holds (P5.1c)."""
    try:
        out = work.save_view(conn, body.person, body.role, body.name, body.list, body.filters)
    except PermissionError as e:
        raise HTTPException(403, str(e)) from e
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    conn.commit()
    return out


@router.delete("/work/views/{view_id}")
def work_remove_view(view_id: int, person: str, conn=Depends(get_conn)):
    try:
        work.remove_view(conn, person, view_id)
    except PermissionError as e:
        raise HTTPException(403, str(e)) from e
    except LookupError as e:
        raise HTTPException(404, str(e)) from e
    conn.commit()
    return {"removed": view_id}


class NotificationsRead(BaseModel):
    person: str
    ids: list[int] | None = None   # None: all of theirs


@router.get("/work/notifications")
def work_notifications(person: str, conn=Depends(get_conn)):
    """What a person has been told (P5.2, #604): work sent, handed back, escalated or assigned to them, and steps
    coming due, newest first, each with a link to the case. Makes any that are due first."""
    from ..workflow import notify

    notify.scan(conn)
    return notify.mine(conn, person)


@router.post("/work/notifications/read")
def work_notifications_read(r: NotificationsRead, conn=Depends(get_conn)):
    from ..workflow import notify

    return notify.mark_read(conn, r.person, r.ids)


class NotifyPreference(BaseModel):
    by: str
    channel: str = "in_app"         # in_app, email, teams, slack
    address: str | None = None      # email address; env:NAME holding the Teams or Slack webhook URL
    quiet_from: str | None = None   # HH:MM in the project's timezone
    quiet_to: str | None = None


@router.get("/work/people/{name}/notify")
def work_notify_preference(name: str, conn=Depends(get_conn)):
    """How a person is told about work (P5.2b, #606)."""
    from ..workflow import notify

    return notify.preference(conn, name)


@router.put("/work/people/{name}/notify")
def work_notify_preference_set(name: str, p: NotifyPreference, conn=Depends(get_conn)):
    from ..workflow import notify

    return notify.set_preference(conn, name, p.channel, p.address, p.quiet_from, p.quiet_to, p.by)


@router.get("/work/items/{item_id}/gates")
def work_item_gates(item_id: int, conn=Depends(get_conn)):
    """Every gate decision on a case (P5.10): why it did or didn't stop for a person."""
    from ..core import gates

    return gates.decisions(conn, item_id)


@router.get("/work/items/{item_id}/around")
def work_item_around(item_id: int, conn=Depends(get_conn)):
    """The alarms that sounded and the operator log entries written about the case's event, around its window
    (P3.5a): shown beside the exceptions that joined it."""
    from ..core.shared_reads import shared
    from ..ops import around

    # Computed from the historian: everyone opening the case at once shares one computation (#1069).
    return shared(conn, "around", (item_id,), lambda: around.context(conn, item_id))


@router.get("/work/items/{item_id}/safeguards")
def work_item_safeguards(item_id: int, conn=Depends(get_conn)):
    """The safeguard bypasses in place on the system the case is about, and the open changes on it (P3.9b): the
    banner at the top of its evidence."""
    from ..ops import safeguards

    return safeguards.on_case(conn, item_id)


@router.get("/work/inbox/fields")
def work_inbox_fields(person: str):
    """A person's Inbox in every field (project) they hold a role in and may open (#497): the overarching view for
    specialists and monitoring staff whose work cuts across fields."""
    from ..core import access, db
    from .security import current

    allowed = None
    if (who := current.get()) is not None:
        with db.connect() as conn:
            allowed = access.projects_for(conn, who)
    return work.work_across(person, allowed)


@router.get("/work/covers")
def work_covers(conn=Depends(get_conn)):
    """The overarching people in this instance, with the fields they cover ([] is every field)."""
    return work.covers(conn)


@router.put("/work/people/{name}/cover")
def work_person_cover(name: str, c: WorkCover, conn=Depends(get_conn)):
    """Make someone overarching (#497): their roles count in every field they cover, on top of each field's roster."""
    return work.set_cover(conn, name, c.roles, c.projects, c.by)


@router.delete("/work/people/{name}/cover")
def work_person_cover_remove(name: str, by: str = work.SYSTEM, conn=Depends(get_conn)):
    return work.remove_cover(conn, name, by)


@router.get("/work/agents/{role}")
def work_agent_queue(role: str, conn=Depends(get_conn)):
    return work.agent_work(conn, role)


@router.get("/work/tasks/{task_id}")
def work_task(task_id: int, conn=Depends(get_conn)):
    """One step with its item, process data, form-js form, bulk actions and evidence, and every exception its case
    works (`sources`: one event reported by several systems, #464)."""
    from ..ops import exceptions

    out = work.task(conn, task_id)
    if isinstance(out, dict) and out.get("item"):
        out["sources"] = exceptions.on_case(conn, out["item"]["id"])
    return out


@router.post("/work/tasks/bulk-complete")
def work_bulk_complete(b: WorkBulk, conn=Depends(get_conn)):
    """Complete several steps with a bulk action their form declares (never requiresHuman steps)."""
    return work.bulk_complete(conn, b.task_ids, b.by, b.action, b.reason)


@router.post("/work/tasks/{task_id}/claim")
def work_claim(task_id: int, b: WorkBy, conn=Depends(get_conn)):
    return work.claim(conn, task_id, b.by)


@router.post("/work/tasks/{task_id}/release")
def work_release(task_id: int, b: WorkBy, conn=Depends(get_conn)):
    return work.release(conn, task_id, b.by)


@router.post("/work/tasks/{task_id}/complete")
def work_complete(task_id: int, c: WorkComplete, conn=Depends(get_conn)):
    """Complete a step with its form data. A requiresHuman step refuses agents (403). A source close-out's step is
    decided by approving or sending back its update (409 while it is still a draft, #1145)."""
    from ..core.exceptions import ExceptionError
    from ..ops import closeout

    try:
        closeout.step_decided(conn, task_id)
    except ExceptionError as e:
        raise HTTPException(409, str(e)) from e
    return work.complete(conn, task_id, c.by, c.data, client_id=c.client_id, at=c.at)


@router.post("/work/tasks/{task_id}/retry")
def work_task_retry(task_id: int, b: WorkBy, conn=Depends(get_conn)):
    """Try again (P5.32a): an agent step that failed runs again now, or goes back to the agent that gave it to a
    person after failing, if nobody has taken it."""
    return work.retry_agent(conn, task_id, b.by)


@router.post("/work/tasks/{task_id}/hand-off")
def work_task_hand_off(task_id: int, h: WorkHandOff, conn=Depends(get_conn)):
    return work.hand_off(conn, task_id, h.by, h.to, h.reason)


@router.post("/work/processes")
def work_start(s: WorkStart, conn=Depends(get_conn)):
    """Start a published process on a new work item (or, with `correlate`, add to the open one)."""
    if s.correlate:
        return work.start_or_correlate(conn, s.process_key, s.data, s.by, title=s.title, subjects=s.subjects,
                                       priority=s.priority)
    return work.start(conn, s.process_key, s.data, s.by, s.title, s.subjects, s.priority, s.correlation_key)


@router.get("/work/processes/{process_id}")
def work_process(process_id: int, conn=Depends(get_conn)):
    return work.process(conn, process_id)


@router.post("/work/processes/{process_id}/migrate")
def work_migrate(process_id: int, m: WorkMigrate, conn=Depends(get_conn)):
    """Move one running process to another published version (explicit, per process)."""
    return work.migrate(conn, process_id, m.definition_id, m.by, m.mapping)


@router.post("/work/processes/{process_id}/cancel")
def work_cancel(process_id: int, t: WorkTransition, conn=Depends(get_conn)):
    return work.cancel(conn, process_id, t.by, t.reason)


@router.post("/work/messages")
def work_message(m: WorkMessage, conn=Depends(get_conn)):
    """Send a message (new evidence, a notification raised, a comment) to the open process with its correlation key."""
    return work.send_message(conn, m.name, m.correlation_key, m.payload, m.by, m.process_key)


@router.get("/work/definitions")
def work_definitions(process_key: str | None = None, conn=Depends(get_conn)):
    return work.definitions(conn, process_key)


@router.post("/work/definitions")
def work_definition_import(d: WorkDefinitionIn, conn=Depends(get_conn)):
    """Import a .bpmn file as draft versions (one per process in it)."""
    return work.import_bpmn(conn, d.xml, d.by)


@router.post("/work/definitions/draft")
def work_definition_draft(d: WorkDraft, conn=Depends(get_conn)):
    """The draft to edit in the modeler: the open one, or a new one copied from a version."""
    return work.draft(conn, d.process_key, d.by, d.from_id)


@router.put("/work/definitions/{definition_id}")
def work_definition_save(definition_id: int, d: WorkDefinitionIn, conn=Depends(get_conn)):
    """Save the modeler's diagram over a draft (published versions never change)."""
    return work.save_draft(conn, definition_id, d.xml, d.by)


@router.delete("/work/definitions/{definition_id}")
def work_definition_discard(definition_id: int, by: str, conn=Depends(get_conn)):
    """Discard a draft (workflow_admin role); published and superseded versions stay."""
    return work.discard_draft(conn, definition_id, by)


@router.post("/work/definitions/{definition_id}/generate")
def work_definition_generate(definition_id: int, d: WorkGenerate, conn=Depends(get_conn)):
    """Propose BPMN for review without writing any definition or starting work."""
    from ..agents import workflow
    from ..core import llm
    from ..workflow.canvas import compile_bpmn
    if not d.description.strip() or not d.by.strip():
        raise HTTPException(400, "a description and person are required")
    row = work._definition_row(conn, definition_id)
    if row["state"] not in ("draft", "checked"):
        raise work.Conflict("start a new draft before generating a workflow")
    published = work._published_keys(conn)
    context = {"process_key": row["process_key"], "name": row["name"], "roles": work.roles(),
               "forms": [f["key"] for f in work.forms(conn)],
               "processes": sorted(published - {row["process_key"]})}
    conn.commit()  # don't hold a database transaction while the agent runs
    try:
        draft = workflow.generate(d.description.strip(), context)
        xml = compile_bpmn(draft, row["process_key"], row["name"] or row["process_key"])
    except workflow.Unavailable as e:
        raise HTTPException(503, str(e)) from e
    except ValueError as e:
        raise HTTPException(422, "The agent returned an invalid draft. Try a more specific description.") from e
    except Exception as e:
        if not isinstance(e, llm.provider_errors("agents")):
            raise
        status = getattr(e, "status_code", None)
        code = getattr(e, "code", None)
        request_id = getattr(e, "request_id", None)
        log.warning("Workflow drafting provider error: status=%s code=%s request_id=%s",
                    status, code, request_id)
        if status in (401, 403):
            detail = "The Agents provider rejected its credentials. Check the provider API key and permissions in Settings."
        elif status == 404:
            detail = "The Agents provider could not find the configured model or endpoint. Check provider, model and base URL in Settings."
        elif status == 429:
            detail = "The Agents provider rate limit or quota was reached. Check the provider account before retrying."
        elif status == 400:
            detail = "The Agents provider rejected the draft request. Check that the configured model supports tool calling."
        else:
            detail = "The Agents provider is unavailable. Check its configuration and try again later."
        raise HTTPException(503, detail) from e
    return {"xml": xml, "problems": [vars(p) for p in work._problems(conn, {**row, "xml": xml})],
            "steps": len(draft.steps), "connections": len(draft.connections)}


@router.get("/work/definitions/{definition_id}/compare")
def work_definition_compare(definition_id: int, against: int | None = None, conn=Depends(get_conn)):
    """Elements added, removed or changed against another version (default: the published one)."""
    return work.compare(conn, definition_id, against)


@router.get("/work/monitor/{process_key}")
def work_monitor(process_key: str, definition_id: int | None = None, days: int = 30, conn=Depends(get_conn)):
    """Steps waiting and finished at each element of a process, for the diagram overlay."""
    return work.monitor(conn, process_key, definition_id, min(max(days, 1), 365))


@router.get("/work/roles")
def work_roles():
    """The person roles and agent roles a process may name."""
    return work.roles()


@router.post("/work/definitions/{definition_id}/check")
def work_definition_check(definition_id: int, b: WorkBy, conn=Depends(get_conn)):
    return work.check_definition(conn, definition_id, b.by)


@router.post("/work/definitions/{definition_id}/publish")
def work_definition_publish(definition_id: int, b: WorkBy, conn=Depends(get_conn)):
    """Publish a version (workflow_admin role). Refused with 422 and each problem's element if a check fails."""
    return work.publish(conn, definition_id, b.by)


@router.get("/work/definitions/{definition_id}/bpmn")
def work_definition_export(definition_id: int, conn=Depends(get_conn)):
    return Response(work.export_bpmn(conn, definition_id), media_type="application/xml")


@router.get("/work/forms")
def work_forms(conn=Depends(get_conn)):
    return work.forms(conn)


@router.get("/work/forms/{key}")
def work_form(key: str, conn=Depends(get_conn)):
    if (f := work.form(conn, key)) is None:
        raise HTTPException(404, f"no form '{key}'")
    return f


@router.post("/work/forms")
def work_form_import(schema: dict[str, Any], by: str, conn=Depends(get_conn)):
    """A form-js schema as the next version of the form its `id` names."""
    return work.import_form(conn, schema, by)


@router.get("/work/people")
def work_people(conn=Depends(get_conn)):
    return work.people(conn)


@router.get("/work/names")
def work_names(conn=Depends(get_conn)):
    """Accounts' display names by actor, for showing who opened, started or did something."""
    return work.person_names(conn)


@router.put("/work/people/{name}")
def work_person(name: str, p: WorkPerson, conn=Depends(get_conn)):
    return work.set_person(conn, name, p.roles, p.by)


@router.put("/work/me/roles")
def work_act_as(p: WorkPerson, request: Request, conn=Depends(get_conn)):
    """The demo account picks which human roles it acts as in this project (#1068): an empty list is every role.
    Other accounts get their roles from the roster, which an administrator keeps."""
    from ..core import access
    from . import security

    person = security.current.get()
    if person is None or person.id != access.DEMO_ID:
        raise HTTPException(403, "Only the demo account picks its own roles; an administrator sets yours on Users.")
    return work.act_as(conn, p.roles, person.actor, token=request.cookies.get(security.cookie_name("session"), ""))


@router.delete("/work/people/{name}")
def work_person_remove(name: str, by: str = work.SYSTEM, conn=Depends(get_conn)):
    """Take a person off the roster; what they had claimed goes back to its role's queue."""
    return work.remove_person(conn, name, by)


@router.get("/work/roles/summary")
def work_role_summary(conn=Depends(get_conn)):
    """Each person role: the processes with steps for it, who holds it and what waits in its queue."""
    return work.role_summary(conn)


@router.post("/work/tick")
def work_tick(conn=Depends(get_conn)):
    """Fire due timers and escalate overdue tasks now (the Dagster schedule does this every few minutes), and draft
    the shift handover when a shift change has passed."""
    from ..ops import handover, messages

    messages.hold_hours(conn)  # a hazard report's steps are due its report's hour, then escalate (tour H3)
    out = work.tick(conn)
    drafted = handover.at_shift_change(conn)
    conn.commit()
    return {**out, "handover": drafted["id"] if drafted else None}



# --- roles, routing and escalation; cases; process statistics ----------------------------------------

class RoleIn(BaseModel):
    by: str
    kind: str | None = None
    description: str | None = None
    default_sla: str | None = None
    escalate_to: str | None = None
    assignment: str | None = None


class AwayIn(BaseModel):
    by: str
    until: datetime | None = None
    delegate: str | None = None
    note: str | None = None


class ItemChange(BaseModel):
    by: str
    reason: str | None = None
    priority: float | None = None
    due: datetime | None = None


class ItemReassign(BaseModel):
    by: str
    to: str
    reason: str | None = None


def _role_error(fn, *args, **kwargs):
    from ..workflow import roles

    try:
        out = fn(*args, **kwargs)
    except roles.RoleError as e:
        raise HTTPException(400, str(e)) from e
    return out


@router.get("/work/roles/catalog")
def work_roles_catalog(conn=Depends(get_conn)):
    """Every role (person and agent): description, default SLA, where overdue steps go, how steps are assigned,
    members (and who's away), the processes that use it, and what waits in its queue."""
    from ..workflow import roles

    out = roles.listing(conn, work.utcnow())
    conn.commit()
    return out


@router.put("/work/roles/{name}")
def work_role_set(name: str, r: RoleIn, conn=Depends(get_conn)):
    from ..workflow import roles

    values = {k: v for k, v in r.model_dump(exclude={"by"}).items() if v is not None or k in r.model_fields_set}
    out = _role_error(roles.set_role, conn, name, r.by, **values)
    conn.commit()
    return out


@router.delete("/work/roles/{name}")
def work_role_delete(name: str, by: str, conn=Depends(get_conn)):
    from ..workflow import roles

    out = _role_error(roles.delete_role, conn, name, by)
    conn.commit()
    return out


@router.put("/work/people/{name}/away")
def work_person_away(name: str, a: AwayIn, conn=Depends(get_conn)):
    """Away until a time, with who covers (until empty: back)."""
    from ..workflow import roles

    out = _role_error(roles.set_away, conn, name, a.by, a.until, a.delegate, a.note)
    conn.commit()
    return out


@router.get("/work/workload")
def work_workload(conn=Depends(get_conn)):
    """Steps per person and per role queue (overdue, escalated), who's away, agent queues and recent agent failures."""
    from ..workflow import roles

    return roles.workload(conn, work.utcnow())


@router.get("/work/stats")
def work_stats(days: int = 30, conn=Depends(get_conn)):
    """Per published process: running, waiting and overdue steps, finished, cycle time, SLA breaches."""
    from ..workflow import roles

    return roles.process_stats(conn, work.utcnow(), min(max(days, 1), 365))


@router.get("/work/instances")
def work_instances(process_key: str, state: str | None = "running", limit: int = 200, conn=Depends(get_conn)):
    """A process's instances with their open steps (who has them, due, overdue, escalated) and age."""
    from ..workflow import roles

    return roles.instances(conn, process_key, work.utcnow(), None if state == "all" else state, min(limit, 1000))


@router.post("/work/items/{item_id}/set")
def work_item_set(item_id: int, c: ItemChange, conn=Depends(get_conn)):
    """Change a case's priority or due date (a running process: its open steps' due times)."""
    return work.set_item(conn, item_id, c.by, c.reason, c.priority, c.due)


@router.post("/work/items/{item_id}/reassign")
def work_item_reassign(item_id: int, r: ItemReassign, conn=Depends(get_conn)):
    """Give everything open on a case to a person or a role's queue (role:<role>); a case still at To dispatch is
    dispatched to them. Answers with the case as it now stands (`item`), which the page shows at once (P5.29d)."""
    from ..ops import exceptions
    from .ops import _exception_call

    out = _exception_call(conn, exceptions.send_case, item_id, r.by, r.to, r.reason)
    return {**out, "item": work.item(conn, item_id)}


@router.get("/work/definitions/{definition_id}/routing")
def work_routing(definition_id: int, conn=Depends(get_conn)):
    """Each step of a process version as it routes: role, SLA (step or role default), escalation chain, assignment."""
    from ..workflow import roles

    return roles.routing(conn, definition_id)

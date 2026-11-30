"""The operations assistant behind the API: one team per server process, and each question run as a
background job the web page polls for progress (the tools each agent is calling) and then the answer.
Conversations are kept in Postgres (history.PostgresHistory, #93): each question gets a fresh session on
its conversation id and the history is loaded from the database, so a follow-up works after a restart.
Answers are saved in assistant_answer so engineers can rate them.
"""

import asyncio
import hashlib
import json
import logging
import re
import time
import uuid

from ..core import db, llm, settings
from ..ops import undetermined
from .capabilities import ASKER

_team = None
_purged_at = 0.0
_jobs: dict[str, dict] = {}
_tasks: set[asyncio.Task] = set()
MAX_JOBS = 200


log = logging.getLogger(__name__)

# A failed model call is shown to the person who asked in plain words; the exception itself goes to the server log.
_FAILURES = (
    (re.compile(r"(?i)invalidauth|authentication_error|invalid x-api-key|\b401\b|permission_error|\b403\b"),
     "Ops IQ can't reach its AI model: the service's key was not accepted. Ask an administrator to check the AI "
     "provider key on Settings."),
    (re.compile(r"(?i)credit balance|billing|quota"),
     "Ops IQ can't reach its AI model: the AI provider account is out of credit. Ask an administrator to check it."),
    (re.compile(r"(?i)rate.?limit|\b429\b|overloaded|\b529\b|\b50[0234]\b|timed? ?out|connection|unavailable"),
     "The AI model is busy or unreachable right now. Try again in a minute."),
)
FAILED = "Ops IQ couldn't answer this question. Try again, and report it if it keeps happening."


def failure_message(error: BaseException | str) -> str:
    """What the person who asked sees when the model call fails: no exception names, codes or request ids."""
    text = error if isinstance(error, str) else " ".join(
        f"{type(e).__name__} {e}" for e in _chain(error))
    return next((said for pattern, said in _FAILURES if pattern.search(text)), FAILED)


def _chain(error: BaseException):
    seen = set()
    while error is not None and id(error) not in seen:
        seen.add(id(error))
        yield error
        error = error.__cause__ or error.__context__


class Unavailable(RuntimeError):
    pass


class Busy(RuntimeError):
    pass


def team():
    global _team
    if _team is None:
        from . import team as make_team
        from .history import PostgresHistory

        if not llm.configured("agents", person=True):  # a person asks: the monthly budget doesn't stop them
            raise Unavailable("Configure the agents provider API key to use the operations assistant.")
        _team = make_team(history=PostgresHistory())
    return _team


def start(question: str, conversation_id: str | None = None, by: str = "anonymous",
          images: list[tuple[str, bytes]] | None = None, item_id: int | None = None, subject: str | None = None) -> dict:
    """Start answering in the background; returns the job id and conversation id at once. `images`
    (media type, bytes) go to the configured provider with the question. A new conversation opened from a case
    (`item_id`) or an asset (`subject`) records it, and its first question carries that context (P4.5a); a follow-up
    has it in the history. Raises context.Unknown for a case or asset that does not exist."""
    from . import ask, context, history

    if sum(j["status"] == "running" for j in _jobs.values()) >= settings.get(None, "assistant.concurrent_questions"):
        raise Busy("The assistant is answering another question. Wait for it to finish and try again.")
    agent = team()
    with db.connect() as conn:
        _purge(conn)
        sent = question
        if not history.exists(conn, conversation_id):
            ctx = context.about(conn, item_id, subject)
            sent = context.framed(question, ctx)
            conversation_id = uuid.uuid4().hex
            history.ensure(conn, conversation_id, by, question, (ctx or {}).get("item_id"), (ctx or {}).get("subject"))
            conn.commit()
    session = agent.create_session(session_id=conversation_id)
    job_id = uuid.uuid4().hex[:16]
    job = {"id": job_id, "conversation_id": conversation_id, "status": "running", "by_user": by,
           "question": question + (f" [{len(images)} image(s) attached]" if images else ""),
           "images": [hashlib.sha256(data).hexdigest() for _, data in images or []],
           "trace": [], "answer": None, "error": None}
    _jobs[job_id] = job
    while len(_jobs) > MAX_JOBS:
        finished = next((key for key, value in _jobs.items() if value["status"] != "running"), None)
        if finished is None:
            break
        _jobs.pop(finished)

    async def run():
        from ..core import usage

        ASKER.set(by)  # this task's own context: what the assistant drafts belongs to who asked
        usage._person.set(True)  # and a person is waiting on it, so the monthly cap on automated use doesn't apply
        try:
            async with asyncio.timeout(settings.get(None, "assistant.timeout_seconds")):
                out = await ask(sent, agent, session, job["trace"], images)
            job.update(status="done", answer=out["answer"], usage=out["usage"], seconds=out["seconds"],
                       specialists=out["specialists"], tools=out["tools"], recalled=out["recalled"])
        except TimeoutError:
            job.update(status="error", error="This question exceeded the time limit. Try a narrower question or time window.")
        except Exception as e:  # shown on the page in plain words; the conversation can carry on
            log.exception("assistant job %s failed", job_id)
            job.update(status="error", error=failure_message(e))
        _save(job, by)

    task = asyncio.get_running_loop().create_task(run())
    _tasks.add(task)
    task.add_done_callback(_tasks.discard)
    return {"job_id": job_id, "conversation_id": conversation_id}


def _purge(conn) -> None:
    """Drop conversations past assistant.retention_days, at most once an hour."""
    global _purged_at
    if time.time() - _purged_at > 3600:
        _purged_at = time.time()
        from .history import purge

        purge(conn, settings.get(conn, "assistant.retention_days"))


def _save(job: dict, by: str) -> None:
    with db.connect() as conn:
        conn.execute(
            """
            insert into assistant_answer (id, conversation_id, question, answer, error, specialists, tools, usage,
                                          seconds, by_user, images, recalled)
            values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) on conflict (id) do nothing
            """,
            (job["id"], job["conversation_id"], job["question"], job.get("answer"), job.get("error"),
             job.get("specialists") or [], json.dumps(job.get("tools") or []), json.dumps(job.get("usage") or {}),
             job.get("seconds"), by, job["images"], job.get("recalled") or []),
        )
        for t in job.get("tools") or []:  # what a tool said can't be said, kept for what would answer it (P6.6)
            if t.get("undetermined"):
                undetermined.keep(conn, [t["undetermined"]], f"agent:{t['agent']}", answer=job["id"])
        conn.commit()


def status(job_id: str) -> dict | None:
    """Where a job is: the steps so far (which agent called which tool), then the answer."""
    job = _jobs.get(job_id)
    if job is None:
        return _saved(job_id)
    steps = [{"agent": t["agent"], "tool": t["tool"], "args": t["args"]} for t in job["trace"] if t["kind"] == "tool"]
    calls = sum(1 for t in job["trace"] if t["kind"] == "model")
    return {k: job.get(k) for k in ("id", "conversation_id", "question", "status", "answer", "error", "usage",
                                    "seconds", "specialists", "recalled")} | {"steps": steps, "model_calls": calls}


def owner(job_id: str) -> dict | None:
    job = _jobs.get(job_id)
    return {"by_user": job["by_user"]} if job else None


def _shown(error: str | None) -> str | None:
    """A saved error as the page shows it: answers saved before plain messages kept the raw exception text."""
    if not error or not re.match(r"[A-Za-z_][\w.]*(Error|Exception|Exceeded): ", error):
        return error
    return failure_message(error)


def _saved(job_id: str) -> dict | None:
    """A finished job from assistant_answer (after a restart the in-memory job is gone)."""
    with db.connect() as conn:
        a = conn.execute("select * from assistant_answer where id = %s", (job_id,)).fetchone()
    if a is None:
        return None
    steps = [{"agent": t["agent"], "tool": t["tool"], "args": t.get("args") or {}} for t in a["tools"] or []]
    return {"id": a["id"], "conversation_id": a["conversation_id"], "question": a["question"],
            "status": "error" if a["error"] else "done", "answer": a["answer"],
            "error": _shown(a["error"]),
            "usage": a["usage"], "seconds": float(a["seconds"]) if a["seconds"] is not None else None,
            "specialists": a["specialists"], "recalled": a["recalled"], "steps": steps, "model_calls": (a["usage"] or {}).get("model_calls", 0)}

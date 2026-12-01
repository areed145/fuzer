"""The agent brief on a case (P4.3): before a person opens a case, the specialist whose pack owns it reads it.

A pack owns a case when the case's work type is one the pack `briefs` and one of the case's subjects is of a class the
pack covers (ISO 14224, or a unit kind such as a well, a pipeline or a contract; a unit at a station a pipeline or one
of its segments starts from, such as its pump, is on that pipeline), unless the asset's bundle marks the pack not
applicable. The pack's agent writes the brief: what happened in plain words, the evidence, what the standard analysis
shows, similar past cases and what fixed them, a proposed disposition with its confidence, and what it could not check,
led by the methods its pack cannot run on the case's subjects because a measurement it needs is not on the register
there (P4.1b). Those, and what a tool the specialist called said it could not say (a source not loaded), are kept as
what the brief could not determine (P6.6). The approved lessons for the subjects' equipment model or class go to the
specialist with the case and are kept on the brief (P6.2b); a suggested or rejected lesson never does. The brief
proposes; a person decides (the gate policy, P5.10, always stops an agent's proposed disposition at a person).

A brief is kept on the case as an `agent_result` event for the step `brief`, with its ledger (P4.4), so its cost
counts toward the case's agent spend and it shows in the agent work card. A case that gets no brief records why in
the same place: no pack owns it, the case's agent spend reached its cap, or the specialist could not be reached. One
that could not be reached is asked for again, sooner at first and then every half hour at most, until the specialist
answers (workflow/retry.py, P5.32a); a person can ask for it again at once (`retry_now`, Try again on the case).

It is due within the case's cadence tier: the cadence of the detector that raises its work type (30 minutes for
one that runs every 5 or 30 minutes, an hour, 6 hours or a day), 6 hours when no detector raises it. A brief may cost up to `agents.brief_cap_usd`; one that costs
more is kept and says so.

    owner(conn, item)            the pack that briefs this case, or None
    due(item)                    when its brief is due
    prepare(conn, item_id, ask)  write the brief, or record why there is none; returns what was recorded
    latest(conn, item_id)        the case's brief, or its reason for having none
    pending(conn)                open cases with no brief yet, or whose specialist could not be reached and is due a
                                 try again, oldest first
    retry_now(conn, item_id, by) Try again: a brief that could not be reached is asked for at once
    next_one(conn, ask)          write the oldest pending brief, one worker per case; None when there is none
    view(conn, item_id)          what the case page shows: whether one is expected, when it is due, the brief or why
                                 there is none, and the person's verdict on it
    verdict(conn, item_id, by, followed, note)
                                 a person records whether they followed the proposal (yes, partly, no); for Phase 6

The agent worker writes briefs when it has no agent step to run (`agents.briefs`, on by default), so steps a
process is waiting on go first and briefs fill the idle time; the per-brief budget and the case cap bound the spend.
"""

import json
import logging
import re
from datetime import datetime, timedelta

from psycopg.types.json import Jsonb

from ..core import detectors, settings
from ..graph import lessons as lessons_
from ..ops import undetermined
from ..workflow import retry
from . import ledger, on_a_case, packs

STEP = "brief"
SECTIONS = ("what_happened", "evidence", "analysis", "similar", "proposal", "could_not_check")
TIERS = {"5min": timedelta(minutes=30), "30min": timedelta(minutes=30), "hourly": timedelta(hours=1),
         "6h": timedelta(hours=6), "daily": timedelta(days=1)}
DEFAULT_TIER = timedelta(hours=6)
_JSON = re.compile(r"```json\s*(\{.*?\})\s*```", re.DOTALL)
log = logging.getLogger(__name__)
# why a case has no brief when its specialist's model call failed: the error goes to the server log, never the page
UNREACHED = "the specialist could not be reached"


# A unit at a station a pipeline or one of its segments starts from pumps into that line, so it is on the line for a
# pack's classes: a trip on the origin or a midline station's pump is the pipeline's as well as the pump's (P4.7a).
_ON_A_LINE = """
select 1 from edge u join edge s on s.dst = u.dst and s.rel = 'starts_at' and s.valid_to is null
join entity l on l.fuzer_id = s.src and l.kind in ('pipeline', 'pipeline_segment') and l.merged_into is null
     and l.retired_at is null
where u.src = any(%s) and u.rel = 'part_of' and u.valid_to is null limit 1
"""


def owner(conn, item: dict) -> dict | None:
    """The pack whose `briefs` include the case's type and whose classes include one of its subjects' classes (a
    subject at a station a pipeline or its segment starts from is on that pipeline too), leaving out a pack this
    asset's bundle marks not applicable."""
    from ..core import projects
    from ..core.pack import resolve

    subjects = item.get("subjects") or []
    classes = set(detectors.classes_of(conn, subjects).values())
    if subjects and conn.execute(_ON_A_LINE, (list(subjects),)).fetchone():
        classes.add("pipeline")
    try:
        exempt = packs.not_applicable().get(resolve(conn).name, {})
    except projects.ProjectError:
        exempt = {}
    for path in packs.shipped():
        if path in exempt:
            continue
        p = packs.load(path)
        if item["type"] in (p.get("briefs") or ()) and classes & set(p.get("classes") or ()):
            return p
    return None


def tier(work_type: str) -> timedelta:
    """The case type's cadence tier: the shortest cadence of the detectors that raise it."""
    found = [TIERS[d.cadence] for d in detectors.registry().values() if work_type in d.raises and d.cadence in TIERS]
    return min(found, default=DEFAULT_TIER)


def due(item: dict) -> datetime:
    return item["created_at"] + tier(item["type"])


def prompt(item: dict, pack: dict, gaps: list[str] = (), lessons: list[dict] = ()) -> str:
    cannot = ("The register shows what its methods cannot run on these subjects; put each under could_not_check: "
              + "; ".join(gaps) + ".\n") if gaps else ""
    learned = ("Reviewed lessons for this equipment, approved by its engineer; when one applies, cite it as "
               "lesson:<id> under similar with what it says fixed the problem:\n"
               + "".join(f"- lesson:{x['id']} {x['title']}{' (past its review date)' if x.get('review_overdue') else ''}: "
                         f"{' '.join(str(x['text'] or '').split())[:600]}\n"
                         for x in lessons)) if lessons else ""
    return (
        f"Brief case {item['id']} ({item['type']}): {item['title']}. Subjects: {', '.join(item['subjects']) or 'none'}.\n"
        f"What raised it: {json.dumps(item.get('payload') or {}, default=str)[:4000]}\n"
        f"Ask the {pack['owner']} specialist to load the `{pack['path'].rsplit('/', 1)[-1]}` skill and brief the person "
        "who will decide this case, before they open it. Use the skill's checks and cite each record and method used. "
        "Find similar past cases on the same unit or class and what fixed them. Propose a disposition for the person "
        "to decide; take no action. Say plainly what could not be checked and why. " + on_a_case() + "\n"
        + learned + cannot +
        "End with one ```json block with these keys: what_happened (plain words, two or three sentences), "
        "evidence (list of {ref, says}), analysis (list of {method, says}), similar (list of {case, fixed_by}), "
        "proposal ({disposition, confidence between 0 and 1, why}), could_not_check (list of strings).")


def parse(answer: str) -> dict:
    """The brief's sections from the answer's last JSON block; a section the agent left out is named as missing."""
    blocks = _JSON.findall(answer or "")
    try:
        raw = json.loads(blocks[-1]) if blocks else {}
    except json.JSONDecodeError:
        raw = {}
    brief = {k: raw.get(k) for k in SECTIONS}
    missing = [k for k in SECTIONS if raw.get(k) in (None, "", [], {})]
    if missing and "could_not_check" not in missing:
        brief["could_not_check"] = [*(brief["could_not_check"] or []),
                                   *(f"the brief has no {k.replace('_', ' ')}" for k in missing)]
    elif missing:
        brief["could_not_check"] = [f"the brief has no {k.replace('_', ' ')}" for k in missing if k != "could_not_check"]
    p = brief.get("proposal") or {}
    if isinstance(p, dict) and p.get("confidence") is not None:
        try:
            p["confidence"] = max(0.0, min(1.0, float(p["confidence"])))
        except (TypeError, ValueError):
            p["confidence"] = None
    return brief


def with_gaps(brief: dict, gaps: list[str]) -> dict:
    """The methods the register shows the pack cannot run on the case's subjects lead could_not_check, whatever the
    agent wrote (P4.1b)."""
    said = [c for c in brief.get("could_not_check") or [] if c not in gaps]
    return {**brief, "could_not_check": [*gaps, *said]} if gaps else brief


def _record(conn, item: dict, actor: str, entry: dict) -> dict:
    conn.commit()  # end the reads before it, so the record below commits as its own unit of work
    with conn.transaction():
        conn.execute("insert into work_event (item_id, kind, actor, element, data) values (%s, 'agent_result', %s, "
                     "%s, %s)", (item["id"], actor, STEP, Jsonb({"data": {STEP: entry}, "step": STEP})))
    return entry


def _undetermined(conn, item: dict, actor: str, notes: list[dict]) -> None:
    """What the brief can't settle on the case, kept for what would answer it (P6.6), as its own unit of work."""
    if not notes:
        return
    with conn.transaction():
        undetermined.keep(conn, notes, actor, item_id=item["id"], value_usd=undetermined.at_stake(conn, item["id"]))
    conn.commit()


def latest(conn, item_id: int) -> dict | None:
    r = conn.execute("select data -> 'data' -> %s as entry from work_event where item_id = %s and kind = 'agent_result' "
                     "and element = %s order by id desc limit 1", (STEP, item_id, STEP)).fetchone()
    return r["entry"] if r else None


def prepare(conn, item_id: int, ask=None, now: datetime | None = None) -> dict:
    """Write the case's brief, or record why it has none. `ask(question) -> {answer, usage, ...}` defaults to the
    operations assistant. A case that already has a brief keeps it."""
    if (had := latest(conn, item_id)) is not None and not unreached(had):
        return had
    item = dict(conn.execute("select * from work_item where id = %s", (item_id,)).fetchone())
    conn.commit()  # end the read before the model call
    now = now or datetime.now(item["created_at"].tzinfo)
    when = {"due": due(item).isoformat(), "at": now.isoformat()}
    pack = owner(conn, item)
    if pack is None:
        why = f"no specialist pack briefs a {item['type']} case on these subjects' equipment classes"
        out = _record(conn, item, "system", {"missing": why, **when})
        if item["type"] in briefed_types():  # a type some pack briefs, on equipment none covers
            _undetermined(conn, item, "system", [undetermined.note(
                f"Brief this {item['type'].replace('_', ' ')} case", "no_skill", "skill",
                f"{item['type'].replace('_', ' ')} brief on this equipment", why, "brief")])
        return out
    actor = f"agent:{pack['owner']}"
    cap = float(settings.get(conn, "agents.case_cap_usd") or 0)
    if cap and (spent := ledger.case_spend(conn, item_id)) >= cap:
        return _record(conn, item, actor, {"missing": f"agent spend on this case reached its cap: ${spent:.2f} of "
                                                      f"${cap:.2f} (setting agents.case_cap_usd)", **when})
    if ask is None:
        from . import ask_sync as ask
    cannot = packs.cannot(conn, pack, item.get("subjects") or [])
    gaps = [c["line"] for c in cannot]
    _undetermined(conn, item, actor, [undetermined.note(
        f"{c['method']} on {c['asset']}", "no_data", "source", f"{' or '.join(c['missing'])} measurement", c["line"],
        pack["path"]) for c in cannot])
    learned = lessons_.approved_for(conn, item.get("subjects") or [])
    conn.commit()
    try:
        answer = ask(prompt(item, pack, gaps, learned))
    except Exception:  # the case still needs a person; the reason goes on it in plain words (tour G1)
        log.exception("the %s specialist could not brief case %s", pack["owner"], item_id)
        # and it is asked again, sooner at first, until it answers (P5.32a)
        tries = int((had or {}).get("tries") or 0) + 1
        return _record(conn, item, actor, {"missing": UNREACHED, "tries": tries,
                                           "retry_at": (now + retry.wait(tries)).isoformat(), **when})
    led = ledger.record(pack["owner"], answer)
    # what a tool it called said it can't say (a source not loaded) is kept on the case too (P6.6)
    _undetermined(conn, item, actor, [t["undetermined"] for t in answer.get("tools") or [] if t.get("undetermined")])
    budget = float(settings.get(conn, "agents.brief_cap_usd") or 0)
    return _record(conn, item, actor, {
        "pack": pack["path"], "brief": with_gaps(parse(answer["answer"]), gaps), "answer": answer["answer"],
        "usage": answer.get("usage") or {}, "ledger": led, "budget_usd": budget,
        "over_budget": bool(budget) and led["cost_usd"] > budget, "late": now > due(item),
        "lessons": [{"id": x["id"], "title": x["title"], "failure_mode": x["failure_mode"], "by": x["decided_by"],
                     "review_overdue": x["review_overdue"]}
                    for x in learned], **when})


def briefed_types() -> set[str]:
    """The work types some pack briefs, read from the packs' manifests alone: every case page asks (#1069)."""
    from ..core import yamlfiles

    return {t for path in packs.shipped()
            for t in ((yamlfiles.load(packs.SKILLS / path / packs.MANIFEST) or {}).get("briefs") or ())}


def unreached(entry: dict | None) -> bool:
    """A brief that is missing because its specialist could not be reached: it is asked for again (P5.32a)."""
    return bool(entry) and "brief" not in entry and "could not be reached" in str(entry.get("missing") or "")


def pending(conn, limit: int = 20, now: datetime | None = None) -> list[int]:
    """Open cases of a type some pack briefs with no brief and no recorded reason for none, then those whose
    specialist could not be reached once their next try is due (one kept before tries were, at once), oldest
    first."""
    return [r["id"] for r in conn.execute(
        "select i.id from work_item i left join lateral (select e.data -> 'data' -> %(step)s as entry from work_event e "
        "where e.item_id = i.id and e.kind = 'agent_result' and e.element = %(step)s order by e.id desc limit 1) b "
        "on true where i.state = 'open' and i.type = any(%(types)s) and (b.entry is null or (not b.entry ? 'brief' "
        "and b.entry ->> 'missing' like '%%could not be reached%%' "
        "and coalesce((b.entry ->> 'retry_at')::timestamptz, '-infinity') <= %(now)s)) "
        "order by i.created_at, i.id limit %(limit)s",
        {"step": STEP, "types": sorted(briefed_types()), "now": now or datetime.now().astimezone(), "limit": limit})]


def retry_now(conn, item_id: int, by: str, now: datetime | None = None) -> dict:
    """Try again (P5.32a): a brief whose specialist could not be reached is asked for at the worker's next idle
    moment. A case with a brief, or with another reason for none, keeps it."""
    entry = latest(conn, item_id)
    if not unreached(entry):
        raise ValueError("this case's brief is not waiting to be tried again")
    was = conn.execute("select actor from work_event where item_id = %s and kind = 'agent_result' and element = %s "
                       "order by id desc limit 1", (item_id, STEP)).fetchone()
    now = now or datetime.now().astimezone()
    # kept as the specialist's, with who asked: History reads it as the brief still missing, once
    _record(conn, {"id": item_id}, was["actor"], {**entry, "missing": UNREACHED, "retry_at": now.isoformat(),
                                                   "asked_by": by})
    return view(conn, item_id)


def next_one(conn, ask=None, now: datetime | None = None) -> dict | None:
    """Write the oldest pending brief; None when no case needs one. A case another worker is briefing is skipped."""
    for item_id in pending(conn, now=now):
        got = conn.execute("select pg_try_advisory_lock(hashtext('agent_brief'), %s::int) as ok", (item_id,)).fetchone()
        conn.commit()
        if not got["ok"]:
            continue
        try:
            return {"item_id": item_id, **prepare(conn, item_id, ask, now)}
        finally:
            conn.execute("select pg_advisory_unlock(hashtext('agent_brief'), %s::int)", (item_id,))
            conn.commit()
    return None


FOLLOWED = ("yes", "partly", "no")
VERDICT = "brief_verdict"


class VerdictRefused(PermissionError):
    status = 403


def view(conn, item_id: int) -> dict:
    item = conn.execute("select id, type, state, created_at from work_item where id = %s", (item_id,)).fetchone()
    entry = latest(conn, item_id)
    v = conn.execute("select actor, at, data from work_event where item_id = %s and kind = %s order by id desc limit 1",
                     (item_id, VERDICT)).fetchone()
    if unreached(entry):  # kept with the error's text before tour G1; asked again, which a person can do now
        entry = {**entry, "missing": UNREACHED, "retrying": item["state"] == "open"}
    return {"expected": item["type"] in briefed_types() or entry is not None, "due": due(dict(item)).isoformat(),
            "entry": entry, "verdict": {"by": v["actor"], "at": v["at"].isoformat(), **v["data"]} if v else None}


def verdict(conn, item_id: int, by: str, followed: str, note: str | None = None) -> dict:
    """A named person says whether they followed the brief's proposal. Agents and systems cannot (D8, P4.4)."""
    from ..core import gates

    if gates.machine(by):
        raise VerdictRefused(f"{by} is not a person: only the person who decided records whether they followed the brief")
    if followed not in FOLLOWED:
        raise ValueError(f"followed must be one of {', '.join(FOLLOWED)}")
    entry = latest(conn, item_id)
    if not entry or "brief" not in entry:
        raise ValueError("this case has no brief to follow")
    proposal = entry["brief"].get("proposal") or {}
    data = {"followed": followed, "note": note, "disposition": proposal.get("disposition"),
            "confidence": proposal.get("confidence"), "pack": entry.get("pack")}
    with conn.transaction():
        conn.execute("insert into work_event (item_id, kind, actor, element, data) values (%s, %s, %s, %s, %s)",
                     (item_id, VERDICT, by, STEP, Jsonb(data)))
    return {"by": by, **data}

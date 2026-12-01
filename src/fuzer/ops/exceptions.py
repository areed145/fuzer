"""The built-in exception implementation behind fuzer.core.exceptions: one `exception_record` per open condition,
matched to entities, routed to a case through the Work port, and published on the event outbox.

    raise_(conn, type, key, title, by, refs=..., priority=..., value_usd=..., finding=..., source=..., assignee=...)
    clear(conn, type, key, by, reason)
    split(conn, exception_id, by)   take one that joined another's case back out to a case of its own
    join(conn, exception_id, into, by)  the reverse: bring one with its own case into another's, cancelling its own
    reconcile(conn)          close the ones whose case finished and their bars on the plan, unshelve expired ones
                             (the work tick runs it)
    shelve(conn, exception_id, by, reason, until) / unshelve(...)  set a standing condition aside, with an expiry
    match(conn, refs)        -> (fuzer ids, refs that matched nothing)
    listing(conn, ...)       what the IOC (or the field) sees

States: open (the condition holds), cleared (it went away) and closed (its case finished while it held; the next
raise opens a new exception and a new case, so a closed case never hides a condition that came back).

A close-out holds (#1379): a raiser that passes a `signal` (what the condition looks like: a machine's status and
flags) keeps a closed exception closed while its raises carry the same signal, counting them without a case. A
different signal reopens the closed exception and its case, rather than opening a fresh one. A case closed before any
raise carried a signal holds on the first one (#1389). The hold ends when the condition clears (`clear` makes the
closed exception `cleared`), and a later raise opens as usual.

One event, one case (#464): a new exception about the same asset as an open one from another source (the same
entity, or one sharing the equipment or unit it is part of), raised within `exceptions.join_hours` of it, joins that
one's case instead of opening another. The first is the host (`joined_to` null); the others point at it and share its
case, so the IOC triages, dispatches and closes once. Exceptions lists the host with every source under it.
"""

import re
from datetime import datetime

from psycopg.types.json import Jsonb

from ..core import clock, events, findings, gates, work
from ..core.exceptions import TYPES, ExceptionError, ExceptionType
from .routing import TO_DISPATCH

OPEN = "open"


KIND_FIELDS = ("label", "role", "process", "case_type", "audience", "close_case_on_clear", "description", "joins")


def types(conn) -> dict[str, ExceptionType]:
    """Every exception type: the ones a deployment defined as data (exception_kind, for other systems' exceptions)
    and the ones modules declare in code, which win on a clash."""
    from ..core import exceptions as port

    port.load()
    data = {r["name"]: ExceptionType(r["name"], r["label"], role=r["role"], process=r["process"],
                                     case_type=r["case_type"], audience=tuple(r["audience"]),
                                     close_case_on_clear=r["close_case_on_clear"], description=r["description"] or "",
                                     joins=r.get("joins", True), due_hours=r.get("due_hours"))
            for r in conn.execute("select * from exception_kind")}
    return {**data, **TYPES}


# The kinds of work no exception raises: cases a module opens itself (routing.open_task). Labelled here, once, beside
# the exception types' own labels, so every page reads one name for each kind of work (#1358).
CASE_LABELS = {"writeback": "Write-back", "sap_order": "SAP order", "shift_handover": "Shift handover",
               "source_closeout": "Close-out for the source", "field_check": "Field check",
               "source_correction": "Source correction", "recheck": "Did the fix hold", "task": "Task"}


def work_labels(conn) -> dict[str, str]:
    """Each kind of work's one label: the exception types' and the case types'."""
    return {**CASE_LABELS, **{n: t.label for n, t in types(conn).items()}}


def work_label(labels: dict[str, str], kind: str) -> str:
    """A kind's label, or its name as words for a kind nothing labels."""
    return labels.get(kind) or kind.replace("_", " ").capitalize()


def _type(conn, name: str) -> ExceptionType:
    t = TYPES.get(name) or types(conn).get(name)
    if t is None:
        raise ExceptionError(f"no exception type {name}; declare it with exception_type() or define it as data")
    return t


def match(conn, refs) -> tuple[list[str], list[str]]:
    """Resolve references to Fuzer IDs: a Fuzer ID itself, `kind:key` through entity_key, `source/key` through
    the crosswalk. Returns (matched ids in first-seen order, refs that matched nothing)."""
    ids, unmatched = [], []
    for ref in dict.fromkeys(r for r in refs or () if r):
        found = [r["fuzer_id"] for r in conn.execute(
            """
            select fuzer_id from entity where fuzer_id = %(r)s and retired_at is null
            union select fuzer_id from entity_key where kind || ':' || key = %(r)s
            union select fuzer_id from crosswalk where source || '/' || source_key = %(r)s
            """, {"r": ref})]
        if not found:  # a name a steward recorded for an entity (#476)
            from ..sources import aliases

            found = aliases.lookup(conn, ref)
        if found:
            ids += [f for f in sorted(found) if f not in ids]
        else:
            unmatched.append(ref)
    return ids, unmatched


def resolve_ref(conn, exception_id: int, ref: str, fuzer_id: str, by: str, remember: bool = True,
                reason: str | None = None) -> dict:
    """A person says which asset an unmatched ref meant (#476): it becomes a subject of the exception (and of its
    case), and with `remember` the ref's value is recorded as an alias, so the next one matches on its own. An
    exception no case works yet joins the open case about that asset, as one raised matched would have."""
    from ..sources import aliases

    row = _row(conn, exception_id, lock=True)
    if ref not in (row["unmatched"] or []):
        raise ExceptionError(f"{ref} is not an unmatched ref of exception {exception_id}")
    if not conn.execute("select 1 from entity where fuzer_id = %s and retired_at is null", (fuzer_id,)).fetchone():
        raise ExceptionError(f"no entity {fuzer_id}")
    subjects = list(dict.fromkeys([*row["subjects"], fuzer_id]))
    unmatched = [u for u in row["unmatched"] if u != ref]
    resolved = {"ref": ref, "fuzer_id": fuzer_id, "by": by, "remembered": remember,
                "at": conn.execute("select now() as t").fetchone()["t"].isoformat()}
    conn.execute("update exception_record set subjects = %s, unmatched = %s, evidence = jsonb_set(evidence, "
                 "'{resolved}', coalesce(evidence->'resolved', '[]') || %s), updated_at = now() where id = %s",
                 (subjects, unmatched, Jsonb([resolved]), exception_id))
    if remember:
        aliases.add(conn, ref, fuzer_id, by, source=row["source"], reason=reason or f"resolved on exception {exception_id}")
    from . import routing

    waiting = routing.waiting_case(conn, row["item_id"])
    t = types(conn).get(row["type"])
    host = (_host(conn, t, row["type"], row["key"], subjects)
            if t and not row["joined_to"] and (waiting or not row["item_id"]) else None)
    if host and host["id"] != row["id"]:  # no one was sent yet: it joins the open case about that asset
        conn.execute("update exception_record set joined_to = %s, item_id = %s where id = %s",
                     (host["id"], host["item_id"], exception_id))
        if waiting:
            work.cancel_case(conn, row["item_id"], by, reason=f"Joined case {host['item_id']}: the same event")
        _joined(conn, t, _row(conn, exception_id), host, by, unmatched)
    elif row["item_id"]:
        conn.execute("update work_item set subjects = (select array_agg(distinct s) from unnest(subjects || %s) s), "
                     "updated_at = now() where id = %s", ([fuzer_id], row["item_id"]))
        work.comment(conn, row["item_id"], by, f"Matched {ref} to {fuzer_id}" + (" (remembered)" if remember else ""))
    row = _row(conn, exception_id)
    events.publish(conn, "exception.updated", f"exception:{row['id']}", {**_payload(row), "resolved": resolved})
    return row


def ref_forms(conn, per_kind: int = 1) -> list[dict]:
    """The reference forms `match` resolves, each with an example from this register, so another system knows what
    to send: a key kind (`tag:20-K-2100B`), a source's own key (`sap/10004711`), or a Fuzer ID. Most entities first."""
    keys = conn.execute(
        """
        select kind, count(distinct fuzer_id) as entities, min(kind || ':' || key) as example
        from entity_key where kind <> 'tag_noarea' group by kind order by count(distinct fuzer_id) desc, kind
        """).fetchall()
    sources = conn.execute(
        """
        select source || '/' as form, count(*) as entities, min(source || '/' || source_key) as example
        from crosswalk group by source order by count(*) desc, source
        """).fetchall()
    fid = conn.execute("select min(fuzer_id) as f, count(*) as n from entity where retired_at is null").fetchone()
    return ([{"form": f"{k['kind']}:<key>", "example": k["example"], "entities": k["entities"]} for k in keys]
            + [{"form": f"{r['form']}<source key>", "example": r["example"], "entities": r["entities"]} for r in sources]
            + ([{"form": "Fuzer ID", "example": fid["f"], "entities": fid["n"]}] if fid["f"] else []))


def _unmatched_note(conn, unmatched: list[str]) -> str | None:
    """What a sender is told when refs matched nothing: which, and the forms that would have, with examples."""
    if not unmatched:
        return None
    forms = ", ".join(f["example"] for f in ref_forms(conn)[:4])
    return (f"{len(unmatched)} ref{'s' if len(unmatched) > 1 else ''} matched nothing in the register "
            f"({', '.join(unmatched[:5])}); refs look like {forms or 'kind:key, source/key or a Fuzer ID'}")


def _payload(row: dict, t: ExceptionType | None = None) -> dict:
    keep = ("id", "type", "key", "title", "source", "state", "priority", "value_usd", "subjects", "unmatched",
            "item_id", "raised_count", "joined_to", "need")
    out = {k: row.get(k) for k in keep}
    t = t or TYPES.get(row["type"])  # its declaring module may not be loaded in this process (the work tick)
    out["audience"] = list(t.audience) if t else []
    return out


def _case(conn, t: ExceptionType, row: dict, by: str, assignee: str | None, role: str | None) -> int | None:
    """Open the case that works it, through the one front door for work (routing.route, #509)."""
    from . import routing

    return routing.route(conn, row, by, assignee=assignee, role=role)


def _close_if_case_finished(conn, row: dict | None) -> dict | None:
    if row and row["item_id"]:
        item = conn.execute("select state from work_item where id = %s", (row["item_id"],)).fetchone()
        if item and item["state"] in ("done", "cancelled"):
            conn.execute("update exception_record set state = 'closed', closed_at = now(), updated_at = now() "
                         "where id = %s", (row["id"],))
            from . import plan
            plan.finish_closed_work(conn, [row["id"]])
            return None
    return row


def anchors(conn, ids: list[str]) -> set[str]:
    """What an exception's subjects stand for on the plant: each subject, the tag a point is the series of, the tag
    equipment is installed at, and what those are part of (a transmitter's compressor, a choke's well), up to three
    links. Areas and the facility are left out, or everything in one area would be one event."""
    return set().union(*anchor_map(conn, ids).values()) if ids else set()


def anchor_map(conn, ids: list[str]) -> dict[str, set[str]]:
    """`anchors` for each of `ids` on its own, in one query: what a point or a log entry's mention stands for, to
    compare with an event's (`around`)."""
    if not ids:
        return {}
    out: dict[str, set[str]] = {i: set() for i in ids}
    for r in conn.execute(
        """
        with recursive up (seed, id, depth) as (
            select s, s, 0 from unnest(%s::text[]) s
            union
            select up.seed, case when e.rel = 'has_timeseries' then e.src else e.dst end, up.depth + 1
            from up join edge e on (e.rel = 'has_timeseries' and e.dst = up.id)
                                or (e.rel in ('part_of', 'installed_at') and e.src = up.id and e.valid_to is null)
            where up.depth < 3)
        select distinct up.seed, up.id from up join entity x on x.fuzer_id = up.id
        where x.kind not in ('area', 'facility', 'site', 'field')
        """, (list(ids),)):
        out[r["seed"]].add(r["id"])
    return out


def _host(conn, t: ExceptionType, type: str, key: str, subjects: list[str]) -> dict | None:
    """The open exception whose case a new one joins (#464): from another type or key, about an asset this one
    shares (see `anchors`), its case still open, seen within `exceptions.join_hours`. The most valuable, then the
    oldest. None when this type doesn't join, joining is off, or nothing matches."""
    from ..core import settings

    hours = settings.get(conn, "exceptions.join_hours")
    if not (t.joins and hours and subjects):
        return None
    mine = anchors(conn, subjects)
    # A type that runs its own workflow (an upset's triage, diagnosis and notification) doesn't disappear into a case
    # a plain queue works (a machine health alert on the same turbine): it opens its own case, which alerts raised
    # later join. It still joins a case another workflow runs (#1150).
    joinable = [n for n, k in types(conn).items() if k.joins and (k.process or not t.process)]
    for h in conn.execute(
        """
        select e.* from exception_record e join work_item w on w.id = e.item_id
        where e.state = 'open' and e.joined_to is null and w.state not in ('done', 'cancelled')
          and not (e.type = %s and e.key = %s) and e.type = any(%s) and cardinality(e.subjects) > 0
          and e.last_seen >= now() - make_interval(hours => %s)
          -- one whose case still waits to be sent hosts nothing yet: the case that is worked takes the waiting
          -- ones in (_adopt), when it opens or when the IOC sends one (step 4)
          and w.step is distinct from %s
        order by e.value_usd desc nulls last, e.first_seen
        """, (type, key, joinable, hours, TO_DISPATCH)).fetchall():
        if mine & anchors(conn, h["subjects"]):
            return h
    return None


def _adopt(conn, row: dict, by: str) -> int:
    """A case just opened for `row`: open exceptions about the same asset from other sources that no case works yet
    (an SAP notification waiting to be dispatched) join it, so the event is one row and one case (#464)."""
    from ..core import settings

    t = types(conn).get(row["type"])
    hours = settings.get(conn, "exceptions.join_hours")
    if not (row["item_id"] and hours and row["subjects"] and (t is None or t.joins)):
        return 0
    mine = anchors(conn, row["subjects"])
    joinable = [n for n, k in types(conn).items() if k.joins]
    n = 0
    for o in conn.execute(
        """
        select * from exception_record where state = 'open' and joined_to is null and id <> %s
          and (item_id is null or exists (select 1 from work_item w where w.id = item_id and w.step = %s
                                          and w.closed_at is null))
          and type = any(%s) and cardinality(subjects) > 0 and last_seen >= now() - make_interval(hours => %s)
          and not exists (select 1 from plan_item p where p.exception_id = exception_record.id
                          and p.status in ('proposed', 'scheduled', 'in_progress'))
        order by first_seen
        """, (row["id"], TO_DISPATCH, joinable, hours)).fetchall():
        if mine & anchors(conn, o["subjects"]):
            conn.execute("update exception_record set joined_to = %s, item_id = %s, updated_at = now() where id = %s",
                         (row["id"], row["item_id"], o["id"]))
            if o["item_id"]:  # the case it waited in since it arrived: it is this case now
                work.cancel_case(conn, o["item_id"], by, reason=f"Joined case {row['item_id']}: the same event")
            work.comment(conn, row["item_id"], by, f"Also reported: {_label(conn, o['type'])} from {o['source']}: "
                                                   f"{o['title']}")
            conn.execute("update exception_record set value_usd = greatest(value_usd, %s), "
                         "priority = greatest(priority, %s) where id = %s", (o["value_usd"], o["priority"], row["id"]))
            n += 1
    return n


def _label(conn, type: str) -> str:
    t = types(conn).get(type)
    return t.label if t else type.replace("_", " ")


def _joined(conn, t: ExceptionType, row: dict, host: dict, by: str, unmatched: list[str]) -> dict:
    """A new exception that joined `host`'s case: noted on the case's history, the host carrying the larger value."""
    work.comment(conn, host["item_id"], by, f"Also reported: {_label(conn, row['type'])} from {row['source']}: "
                                            f"{row['title']}")
    conn.execute("update exception_record set value_usd = greatest(value_usd, %s), priority = greatest(priority, %s), "
                 "updated_at = now() where id = %s", (row["value_usd"], row["priority"], host["id"]))
    events.publish(conn, "exception.raised", f"exception:{row['id']}", {**_payload(row, t), "joined": host["id"]})
    return {**row, "raised": True, "joined": host["id"], "unmatched_note": _unmatched_note(conn, unmatched)}


def split(conn, exception_id: int, by: str, reason: str | None = None) -> dict:
    """Take an exception that joined another's case back out (the IOC says it is a different event): it gets a case of
    its own, routed as its type routes, and both cases' histories say so."""
    row = _row(conn, exception_id, lock=True)
    if row["state"] != OPEN or not row["joined_to"]:
        raise ExceptionError(f"exception {exception_id} isn't part of another's case")
    t = types(conn).get(row["type"]) or ExceptionType(row["type"], row["type"])
    old = row["item_id"]
    row = conn.execute("update exception_record set joined_to = null, item_id = null, updated_at = now() "
                       "where id = %s returning *", (exception_id,)).fetchone()
    item_id = _case(conn, t, row, by, None, None)
    if item_id:
        row = conn.execute("update exception_record set item_id = %s where id = %s returning *",
                           (item_id, exception_id)).fetchone()
    if old:
        work.comment(conn, old, by, f"Split out: {_label(conn, row['type'])}: {row['title']}"
                                    + (f" ({reason})" if reason else "") + (f", now case {item_id}" if item_id else ""))
    events.publish(conn, "exception.split", f"exception:{row['id']}", {**_payload(row, t), "by": by, "reason": reason,
                                                                       "from_case": old})
    return row


def join(conn, exception_id: int, into: int, by: str, reason: str | None = None) -> dict:
    """The reverse of `split`: the IOC says an exception with a case of its own is part of the same event as `into`
    (a cascade the automatic join missed). It and everything on its case join `into`'s case, the case it had is
    cancelled, and both histories say so: one case to triage, one dispatch, one close-out."""
    row = _row(conn, exception_id, lock=True)
    host = _row(conn, into, lock=True)
    if host["joined_to"]:
        host = _row(conn, host["joined_to"], lock=True)
    if row["state"] != OPEN:
        raise ExceptionError(f"exception {exception_id} is {row['state']}, not open")
    if host["state"] != OPEN or not host["item_id"]:
        raise ExceptionError(f"exception {host['id']} has no open case to join")
    item = conn.execute("select state from work_item where id = %s", (host["item_id"],)).fetchone()
    if not item or item["state"] in ("done", "cancelled"):
        raise ExceptionError(f"case {host['item_id']} is closed")
    old = row["item_id"]
    if old == host["item_id"] or row["id"] == host["id"]:
        raise ExceptionError(f"exception {exception_id} is already on case {host['item_id']}")
    moved = conn.execute(
        "update exception_record set joined_to = %s, item_id = %s, updated_at = now() "
        "where id <> %s and (id = %s or joined_to = %s or (%s::bigint is not null and item_id = %s)) returning id",
        (host["id"], host["item_id"], host["id"], row["id"], row["id"], old, old)).fetchall()
    conn.execute("update exception_record set value_usd = greatest(value_usd, %s), priority = greatest(priority, %s), "
                 "updated_at = now() where id = %s", (row["value_usd"], row["priority"], host["id"]))
    row = _row(conn, exception_id)
    t = types(conn).get(row["type"])
    # what it reported, not "Reported in a message from messages" (tour G17)
    note = (f"Merged in: {row['title']}"
            + (f" ({reason})" if reason else "") + (f", was case {old}" if old else ""))
    work.comment(conn, host["item_id"], by, note)
    if old:
        work.cancel_case(conn, old, by, reason=f"Merged into case {host['item_id']}" + (f": {reason}" if reason else ""))
    events.publish(conn, "exception.joined", f"exception:{row['id']}", {**_payload(row, t), "by": by, "reason": reason,
                                                                        "from_case": old, "moved": len(moved)})
    return row


def _promote(conn, host: dict) -> None:
    """A host that cleared hands its case to the oldest exception still open on it, so the event stays one row."""
    heir = conn.execute("select id from exception_record where joined_to = %s and state = 'open' "
                        "order by first_seen limit 1", (host["id"],)).fetchone()
    if heir:
        conn.execute("update exception_record set joined_to = null where id = %s", (heir["id"],))
        conn.execute("update exception_record set joined_to = %s where (joined_to = %s or id = %s) and id <> %s",
                     (heir["id"], host["id"], host["id"], heir["id"]))


def _findings(conn, rows: list[dict]) -> list[dict]:
    """Each exception's finding as every reader gets it (core.findings.shown), its assets named."""
    ids = list(dict.fromkeys(x for r in rows for x in findings.asset_ids(r["evidence"])))
    names = {a["fuzer_id"]: a["label"] for a in _assets(conn, ids) if a["label"]}
    return [findings.shown(r["evidence"], r["source"], r["subjects"], r["value_usd"], names) for r in rows]


def on_case(conn, item_id: int) -> list[dict]:
    """Every exception a case works, the host first, each with its finding: the task page's sources."""
    rows = conn.execute("select * from exception_record where item_id = %s order by joined_to nulls first, first_seen",
                        (item_id,)).fetchall()
    return [{**{k: r[k] for k in ("id", "type", "key", "title", "source", "state", "value_usd", "first_seen",
                                  "last_seen", "joined_to", "subjects", "shelved_until")},
             "label": _label(conn, r["type"]), "finding": f}
            for r, f in zip(rows, _going(conn, rows, _findings(conn, rows)), strict=True)]


def _going(conn, rows: list[dict], found: list[dict]) -> list[dict]:
    """An upset's finding says whether it is still going as the upset reads now, not as it read when it was handed
    off: a case read "still going" a day after its upset ended (tour H, H11)."""
    ids = {r["key"].removeprefix("upset:"): i for i, r in enumerate(rows)
           if (r["key"] or "").startswith("upset:") and r["key"][6:].isdigit()}
    if not ids:
        return found
    for u in conn.execute('select id, "end" from upset where id = any(%s)', ([int(k) for k in ids],)):
        f = found[ids[str(u["id"])]]
        if u["end"] is None:
            continue
        f["end"] = f.get("end") or u["end"].isoformat(timespec="minutes")
        f["items"] = [{**i, "value": False} if i.get("label") == "Still going" else i for i in f["items"]]
    return found


def raise_(conn, type: str, key: str, title: str, by: str, refs=(), priority: float | None = None,
           value_usd: float | None = None, finding: findings.Finding | None = None, source: str | None = None,
           assignee: str | None = None, role: str | None = None, first_role: str | None = None,
           mute: str | None = None, signal: str | None = None) -> dict:
    """Open an exception of `type` for `key`, or update the open one, from a finding (the contract in
    core.findings; with none, a bare one from the source that says only who raised it). `first_role` sends the case
    it opens there instead of its type's role, and still joins an open case; `mute` (the reason) counts and keeps a
    new condition with no case (a provider set so, P3.8b). With `signal`, a person's close-out holds (`_held`)."""
    t = _type(conn, type)
    evidence = (finding or findings.external(source or by)).evidence()
    if not key:
        raise ExceptionError("an exception needs a key: the source's own identity for the condition")
    subjects, unmatched = match(conn, refs)
    current = _close_if_case_finished(conn, conn.execute(
        "select * from exception_record where type = %s and key = %s and state = %s for update",
        (type, key, OPEN)).fetchone())
    if current is None and signal is not None:
        current = _held(conn, type, key, signal, by)
    if current:
        evidence = _first_found(current["evidence"], evidence)
        if current["state"] != OPEN:  # held: the same condition its close-out answered, counted with no case
            row = conn.execute("update exception_record set raised_count = raised_count + 1, last_seen = now(), "
                               "evidence = evidence || %s, updated_at = now() where id = %s returning *",
                               (Jsonb(evidence), current["id"])).fetchone()
            return {**row, "raised": False, "held": True, "unmatched_note": _unmatched_note(conn, unmatched)}
    if current:
        row = conn.execute(
            """
            update exception_record set title = %s, priority = coalesce(%s, priority),
                value_usd = coalesce(%s, value_usd), evidence = evidence || %s,
                subjects = array(select distinct unnest(subjects || %s::text[])),
                unmatched = array(select distinct unnest(unmatched || %s::text[])),
                raised_count = raised_count + 1, last_seen = now(), updated_at = now(), signal = coalesce(%s, signal)
            where id = %s returning *
            """, (title, priority, value_usd, Jsonb(evidence), subjects, unmatched, signal, current["id"])).fetchone()
        if title != current["title"] and row.get("item_id"):
            # the case took the exception's title when it opened: a source that rewords the title rewords its case,
            # unless a person has since retitled it
            conn.execute("update work_item set title = %s where id = %s and title = %s and closed_at is null",
                         (title, row["item_id"], current["title"]))
        if t.process and not row["joined_to"]:  # new evidence for the process already working it
            _case(conn, t, {**row, "evidence": evidence}, by, assignee, role)
        return {**row, "raised": False, "unmatched_note": _unmatched_note(conn, unmatched)}
    if not (assignee or role):  # planned work or a shutdown on the asset explains it: counted, no case (P3.5b)
        from . import suppression

        if suppression.applies(conn, t) and (w := suppression.covering(conn, subjects, suppression._at(evidence))):
            return suppression.record(conn, w, type, key, title, source or by, subjects, evidence, value_usd)
        if mute:
            w = {"kind": "muted", "id": 0, "reason": mute, "until": None}
            return suppression.record(conn, w, type, key, title, source or by, subjects, evidence, value_usd)
    from . import routing

    host = _host(conn, t, type, key, subjects) if not (assignee or role) else None
    row = conn.execute(
        """
        insert into exception_record (type, key, title, source, priority, value_usd, subjects, unmatched, evidence,
                                      joined_to, item_id, need, signal)
        values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) returning *
        """, (type, key, title, source or by, priority, value_usd, subjects, unmatched, Jsonb(evidence),
              host["id"] if host else None, host["item_id"] if host else None, t.need, signal)).fetchone()
    if host:
        return _joined(conn, t, row, host, by, unmatched)
    # The work engine runs each operation as its own transaction: a case that can't open rolls this insert back
    # with it, and one that opens commits it.
    item_id = _case(conn, t, row, by, assignee, role or (first_role if not assignee else None))
    if item_id:
        row = conn.execute("update exception_record set item_id = %s where id = %s returning *",
                           (item_id, row["id"])).fetchone()
        if not (assignee or role) and not routing.waiting_case(conn, item_id):  # a worked case takes in the waiting
            _adopt(conn, row, by)
    case = conn.execute("select assignee, role from work_item where id = %s", (item_id,)).fetchone() if item_id else None
    events.publish(conn, "exception.raised", f"exception:{row['id']}", {**_payload(row, t), **(case or {})})
    return {**row, "raised": True, "unmatched_note": _unmatched_note(conn, unmatched)}


def _first_found(old: dict | None, new: dict) -> dict:
    """New evidence for a condition already raised, still saying when it was first found (#1384): a later raise's
    finding starts at its own scan, and the case opened on the first would read "found this on Nov 21" under "opened
    Nov 14", its trend and alarms moved to the last scan."""
    was, now = ((old or {}).get("finding") or {}).get("start"), (new.get("finding") or {}).get("start")
    first, latest = clock.wall(was), clock.wall(now)
    if first and latest and first < latest:
        return {**new, "finding": {**new["finding"], "start": was}}
    return new


def _holding(conn, type: str, key: str) -> dict | None:
    """The closed exception of `type` and `key` whose close-out holds: the latest for the key, closed when a person
    finished its case, the condition not cleared since (a clear makes it `cleared`). Its signal may be none: a case
    closed before any raise carried one (#1389)."""
    row = conn.execute("select * from exception_record where type = %s and key = %s order by id desc limit 1 "
                       "for update", (type, key)).fetchone()
    return row if row and row["state"] == "closed" and row["item_id"] else None


def _held(conn, type: str, key: str, signal: str, by: str) -> dict | None:
    """A raise carrying `signal` with no exception open (#1379): the closed exception whose close-out still holds, as
    it is while the signal is the same, or reopened with its case when the signal changed, so the condition comes
    back to the case that worked it rather than a fresh one. None when nothing holds."""
    row = _holding(conn, type, key)
    if row is None or row["signal"] == signal:
        return row
    if row["signal"] is None:  # closed before its raises carried a signal: what it looks like now is what was closed
        return conn.execute("update exception_record set signal = %s, updated_at = now() where id = %s returning *",
                            (signal, row["id"])).fetchone()
    was = row["signal"]
    row = conn.execute("update exception_record set state = 'open', closed_at = null, updated_at = now() "
                       "where id = %s returning *", (row["id"],)).fetchone()
    item = conn.execute("select state from work_item where id = %s", (row["item_id"],)).fetchone()
    if item and item["state"] in ("done", "cancelled"):
        work.close_case(conn, row["item_id"], "open", by, reason=f"Came back changed: was {was}, now {signal}")
    events.publish(conn, "exception.reopened", f"exception:{row['id']}", {**_payload(row), "signal": signal})
    return row


def reopen_with_case(conn, item_id: int) -> list[dict]:
    """A closed case opened again (a repeat, a fix that did not hold): the events it closed open with it, so the case
    is worked like any open one, with its options (#1400). Not one whose condition cleared, nor one whose type and key
    another open event now holds."""
    rows = conn.execute(
        """
        update exception_record e set state = 'open', closed_at = null, updated_at = now()
        where e.item_id = %s and e.state = 'closed'
          and not exists (select 1 from exception_record o where o.type = e.type and o.key = e.key and o.state = 'open')
        returning *
        """, (item_id,)).fetchall()
    for row in rows:
        events.publish(conn, "exception.reopened", f"exception:{row['id']}", _payload(row))
    return rows


def clear(conn, type: str, key: str, by: str, reason: str | None = None, closeout: str | None = None,
          about: list[str] | None = None) -> dict | None:
    """The condition went away: the open exception clears, and its case closes as its type says. `about`: the refs the
    answer that cleared it settled on (a steward's chosen entity), which the exception and its case are about from now,
    not every candidate the question listed (tour I, H12)."""
    t = _type(conn, type)
    row = conn.execute("select * from exception_record where type = %s and key = %s and state = %s for update",
                       (type, key, OPEN)).fetchone()
    if row is None:
        # the condition a close-out answered went away: the hold ends, for a type whose raises carry a signal
        held = _holding(conn, type, key)
        if held and (held["signal"] is not None or conn.execute(
                "select 1 from exception_record where type = %s and signal is not null limit 1", (type,)).fetchone()):
            conn.execute("update exception_record set state = 'cleared', updated_at = now() where id = %s",
                         (held["id"],))
        return None
    if about and (chosen := match(conn, about)[0]):
        conn.execute("update exception_record set subjects = %s where id = %s", (chosen, row["id"]))
        if row["item_id"] and not row["joined_to"]:
            conn.execute("update work_item set subjects = %s where id = %s", (chosen, row["item_id"]))
    row = conn.execute("update exception_record set state = 'cleared', closed_at = now(), updated_at = now() "
                       "where id = %s returning *", (row["id"],)).fetchone()
    # The case is the event's: it stays open while another source on it still holds (#464)
    shared = conn.execute("select 1 from exception_record where item_id = %s and state = 'open' and id <> %s limit 1",
                          (row["item_id"], row["id"])).fetchone() if row["item_id"] else None
    if shared and not row["joined_to"]:
        _promote(conn, row)
    from . import routing

    waiting = routing.waiting_case(conn, row["item_id"])  # nobody was sent: nothing is left to review on it
    if row["item_id"] and (t.close_case_on_clear or waiting) and not t.process and not shared:
        from ..core import gates

        item = conn.execute("select state, type from work_item where id = %s", (row["item_id"],)).fetchone()
        if item and item["state"] not in ("done", "cancelled"):
            if item["type"] in gates.safety_case_types(conn) and gates.machine(by):
                # a safety or environmental case is closed by a person (P5.10 fixed gate): it stays open, saying so
                work.comment(conn, row["item_id"], by, f"The condition cleared ({reason or 'cleared'}). A safety or "
                             "environmental case is closed by a person: check it and close it.")
            else:
                work.close_case(conn, row["item_id"], "done", by, reason=reason or "the condition cleared")
                if closeout:
                    from . import disposition

                    disposition.record_known(conn, row["item_id"], by, closeout, note=reason)
    from . import plan
    plan.finish_closed_work(conn, [row["id"]], by)
    events.publish(conn, "exception.cleared", f"exception:{row['id']}", {**_payload(row, t), "reason": reason})
    return row


def reconcile(conn) -> dict:
    """Close open exceptions whose case finished (a person closed it, its process ended). If the condition
    still holds, its next raise opens a new exception and case, unless a signal holds the close-out (`_held`). Shelved ones whose expiry passed go back on the list."""
    rows = conn.execute(
        """
        update exception_record e set state = 'closed', closed_at = now(), updated_at = now()
        from work_item w where w.id = e.item_id and e.state = 'open' and w.state in ('done', 'cancelled')
        returning e.*
        """).fetchall()
    for row in rows:
        events.publish(conn, "exception.closed", f"exception:{row['id']}", _payload(row))
    from . import plan
    finished = plan.finish_closed_work(conn)  # every bar whose work is over, older ones included
    return {"closed": len(rows), "plan_done": len(finished), "unshelved": len(unshelve_expired(conn)),
            "cases_opened": open_missing_cases(conn)}


def open_missing_cases(conn, by: str = "fuzer") -> int:
    """Open the case of each open event that arrived before every need had its case (step 4 of docs/work-model.md):
    it waits at To dispatch, as one raised now would."""
    from . import routing

    n = 0
    for row in conn.execute("select * from exception_record where state = 'open' and item_id is null "
                            "and joined_to is null order by id for update skip locked").fetchall():
        item_id = routing.open_waiting(conn, row, by)
        conn.execute("update exception_record set item_id = %s, updated_at = now() where id = %s", (item_id, row["id"]))
        n += 1
    return n


def shelve(conn, exception_id: int, by: str, reason: str, until) -> dict:
    """Set a standing condition aside (P3.5c, #694): off the open list, with a reason, until `until`. New raises still
    add their evidence; when the expiry passes the work tick puts it back. Never a safety case type (`gates`): an
    integrity window breach stays in front of the IOC."""
    from datetime import datetime, timedelta

    from ..core import gates, settings

    row = _row(conn, exception_id, lock=True)
    if row["joined_to"]:
        row = _row(conn, row["joined_to"], lock=True)  # the event is one row: its host is what leaves the list
    if row["state"] != OPEN:
        raise ExceptionError(f"exception {row['id']} is {row['state']}, not open")
    if row["type"] in gates.safety_case_types(conn):
        raise ExceptionError(f"{_label(conn, row['type'])} is a safety case type: it can't be shelved")
    if not (reason or "").strip():
        raise ExceptionError("shelving needs a reason")
    at = until if isinstance(until, datetime) else datetime.fromisoformat(str(until))
    at = clock.aware(at)
    now = conn.execute("select now() as t").fetchone()["t"]
    days = settings.get(conn, "exceptions.max_shelve_days")
    if at <= now:
        raise ExceptionError("shelving needs an expiry in the future")
    if at > now + timedelta(days=days):
        raise ExceptionError(f"shelving is for at most {days} days (exceptions.max_shelve_days)")
    row = conn.execute("update exception_record set shelved_until = %s, shelved_by = %s, shelved_reason = %s, "
                       "updated_at = now() where id = %s returning *", (at, by, reason.strip(), row["id"])).fetchone()
    if row["item_id"]:
        work.comment(conn, row["item_id"], by, f"Shelved until {at:%Y-%m-%d %H:%M} UTC: {reason.strip()}")
    events.publish(conn, "exception.shelved", f"exception:{row['id']}",
                   {**_payload(row), "by": by, "reason": row["shelved_reason"], "until": at.isoformat()})
    return row


def unshelve(conn, exception_id: int, by: str, why: str = "taken off the shelf") -> dict:
    """Put a shelved exception back on the open list now."""
    row = _row(conn, exception_id, lock=True)
    if row["joined_to"]:
        row = _row(conn, row["joined_to"], lock=True)
    if row["shelved_until"] is None:
        raise ExceptionError(f"exception {row['id']} isn't shelved")
    return _unshelved(conn, row, by, why)


def _unshelved(conn, row: dict, by: str, why: str) -> dict:
    row = conn.execute("update exception_record set shelved_until = null, updated_at = now() where id = %s "
                       "returning *", (row["id"],)).fetchone()
    if row["item_id"]:
        work.comment(conn, row["item_id"], by, f"Back on the list: {why} (it was shelved: {row['shelved_reason']})")
    events.publish(conn, "exception.unshelved", f"exception:{row['id']}", {**_payload(row), "by": by, "why": why})
    return row


def unshelve_expired(conn) -> list[dict]:
    """Every shelved exception whose expiry passed, back on the open list (the work tick, through `reconcile`)."""
    return [_unshelved(conn, r, "system", "its shelving expired") for r in conn.execute(
        "select * from exception_record where shelved_until is not null and shelved_until <= now() for update").fetchall()]


def listing(conn, state: str | None = OPEN, type: str | None = None, subject: str | None = None,
            audience: str | None = None, limit: int = 200, closed_since=None) -> list[dict]:
    """Exceptions, most valuable then newest first, with the case that works them and who has it, and when it is
    planned if the IOC put it on the integrated plan instead of working it now. One event is one row (#464): the
    exceptions that joined its case are under it in `joined`, their assets in its `subjects`. `closed_since` keeps
    the ones closed or cleared from then on, as the work board's last column shows what the shift finished."""
    names = [n for n, t in types(conn).items() if audience is None or audience in t.audience]
    rows = conn.execute(
        """
        select e.*, w.state as case_state, w.assignee, w.role, w.step as case_step,
               e.raised_count + coalesce((select sum(j.raised_count) from exception_record j where j.joined_to = e.id), 0)::int as reports,
               """ + BACK_FROM_FIELD + """,
               (select json_build_object('id', p.id, 'start_at', p.start_at, 'end_at', p.end_at, 'crew', p.crew)
                from plan_item p where p.exception_id = e.id and p.status in ('proposed', 'scheduled', 'in_progress')
                order by p.start_at limit 1) as planned,
               coalesce((select json_agg(json_build_object('id', j.id, 'type', j.type, 'key', j.key, 'title', j.title,
                                                           'source', j.source, 'state', j.state, 'value_usd', j.value_usd,
                                                           'subjects', j.subjects, 'first_seen', j.first_seen,
                                                           'message', j.evidence->'message')
                                         order by j.first_seen)
                         from exception_record j where j.joined_to = e.id), '[]') as joined
        from exception_record e
        left join work_item w on w.id = e.item_id
        where e.joined_to is null
          and (%(state)s::text is null or e.state = %(state)s
               or (%(state)s = 'shelved' and e.state = 'open' and e.shelved_until > now()))
          and (%(state)s::text is distinct from 'open' or e.shelved_until is null or e.shelved_until <= now())
          and (%(type)s::text is null or e.type = %(type)s
               or exists (select 1 from exception_record j where j.joined_to = e.id and j.type = %(type)s))
          and (%(subject)s::text is null or %(subject)s = any(e.subjects)
               or exists (select 1 from exception_record j where j.joined_to = e.id and %(subject)s = any(j.subjects)))
          and (%(all)s or e.type = any(%(types)s))
          and (%(closed_since)s::timestamptz is null or e.closed_at >= %(closed_since)s)
        order by e.value_usd desc nulls last, e.priority desc nulls last, e.last_seen desc limit %(limit)s
        """, {"state": state, "type": type, "subject": subject, "all": audience is None, "types": names,
              "limit": limit, "closed_since": closed_since}).fetchall()
    field_people = operators(conn)
    for r in rows:
        if r["joined"]:
            labels = {n: t.label for n, t in types(conn).items()}
            for j in r["joined"]:
                j["label"] = labels.get(j["type"], j["type"].replace("_", " "))
            r["subjects"] = list(dict.fromkeys(r["subjects"] + [x for j in r["joined"] for x in j["subjects"]]))
        r["stage"] = stage(r, field_people)
    return rows


# ---- one definition of where an event stands: every page counts and filters by it ---------------------------------

STAGES = ("dispatch", "planned", "field", "back", "desk", "closed")


OPERATOR_ROLE = "operator"
IOC_QUEUE = "role:ops_lead"  # where the field's Done and Could not do go, unless the step they return to has a queue

# Back from the field: the case's latest hand-on was the field's report returning it to the IOC. Said by the hand-on,
# not by who holds it, so a case sent out again is with the field once more (#1364); taking it from a queue (a
# hand-off to oneself with no reason) isn't a hand-on. Every page that decides a stage selects it.
BACK_FROM_FIELD = """coalesce((select h.data->>'reason' from work_event h where h.item_id = e.item_id
    and h.kind = 'handed_off' and not (h.data->>'to' = h.actor and h.data->>'reason' is null)
    order by h.id desc limit 1) like 'Back from the field%%', false) as back_from_field"""


def operators(conn) -> set[str]:
    """The people who work in the field: those holding the operator role."""
    return set(work.role_holders(conn, OPERATOR_ROLE))


def stage(r: dict, field_people: set[str], now: datetime | None = None) -> str:
    """Where an event stands, the one place it is decided; All work's views and Home's tiles count by it.
    `dispatch`: open, raised and given to nobody, nor planned for a later day. `planned`: put on the plan for a later
    day (it comes back to dispatch on its day). `back`: its case's latest hand-on returned it from the field
    (`BACK_FROM_FIELD`), so a case sent out again follows that dispatch (#1364). `field`: its case is held
    by a field operator or the operator queue, or the field said they are on site. `desk`: any other open case.
    `closed`: no longer open."""
    if r["state"] != OPEN:
        return "closed"
    if not r["item_id"] or r.get("case_step") == TO_DISPATCH:  # its case waits for the IOC to send it
        start = (r.get("planned") or {}).get("start_at")
        if start:
            day_end = datetime.combine(clock.today(), datetime.max.time(), tzinfo=clock.zone())
            when = datetime.fromisoformat(start) if isinstance(start, str) else start
            if clock.aware(when) > day_end:
                return "planned"
        return "dispatch"
    if r.get("back_from_field") and r.get("case_state") not in ("done", "cancelled"):
        return "back"
    reports = ((r.get("evidence") or {}).get("field") or []) if isinstance(r.get("evidence"), dict) else []
    last = reports[-1] if reports else None
    if r.get("role") == "operator" or (r.get("assignee") in field_people) or (last and last.get("status") == "on_site"):
        return "field"
    return "desk"





# ---- the IOC dispatching and the field reporting back -------------------------------------------------------------

FIELD_STATUSES = ("on_site", "done", "could_not_do", "note")

def _row(conn, exception_id: int, lock: bool = False) -> dict:
    row = conn.execute("select * from exception_record where id = %s" + (" for update" if lock else ""),
                       (exception_id,)).fetchone()
    if row is None:
        raise ExceptionError(f"no exception {exception_id}")
    return row


def _due(conn, row: dict):
    """When a dispatched exception is due, by its type's due policy (routing.due: SAP priority hours, #494)."""
    from . import routing

    return routing.due(conn, row)


def dispatch(conn, exception_id: int, by: str, to: str, reason: str | None = None, *, override: str | None = None,
             blockers: list[str] | None = None, planned: bool = False) -> dict:
    """Send an exception to someone (a person, `role:<role>`): open its case for them if it has none, else hand
    its case (or the case's open person step) to them. Publishes exception.dispatched. Dispatching is a fixed gate
    (P5.10): only a named person dispatches. `planned`: released from the plan, whose bar already holds its booking."""
    from ..core import gates

    gates.require_person(conn, "field_dispatch", by, ref=f"exception:{exception_id}")
    row = _row(conn, exception_id, lock=True)
    if row["joined_to"]:  # part of another's case: the event is dispatched once, through its host
        return dispatch(conn, row["joined_to"], by, to, reason, override=override, blockers=blockers, planned=planned)
    if row["state"] != OPEN:
        raise ExceptionError(f"exception {exception_id} is {row['state']}")
    t = types(conn).get(row["type"]) or ExceptionType(row["type"], row["type"])
    from . import routing

    if row["item_id"] and not routing.waiting_case(conn, row["item_id"]):
        work.dispatch(conn, row["item_id"], by, to, reason)
    else:  # sends the case it waited in since it arrived (step 4), or opens one for an event that had none
        item_id = routing.route(conn, row, by, to=to, reason=reason)
        conn.execute("update exception_record set item_id = %s, updated_at = now() where id = %s", (item_id, row["id"]))
        _adopt(conn, _row(conn, exception_id), by)
        from . import plan
        plan.link_case(conn, row["id"], item_id)  # a bar it was planned as is now this case's job
    row = _row(conn, exception_id)
    if not planned and (to == f"role:{OPERATOR_ROLE}" or to in operators(conn)):  # to the field now: their time (step 3)
        from . import plan
        plan.book_dispatch(conn, row["id"], row["item_id"], to, by)
    from . import messages

    # a hazard report stays due an hour from its report, whoever it goes to or takes it (tour G6, H3)
    messages.hold_hour(conn, row["id"], row["item_id"])
    if override:  # sent though not ready (P5.5): what blocked it and why it went anyway, on the case's history
        work.comment(conn, row["item_id"], by, f"Sent though not ready ({'; '.join(blockers or [])}). Why: {override}")
    events.publish(conn, "exception.dispatched", f"exception:{row['id']}", {**_payload(row, t), "to": to, "by": by,
                                                                            "reason": reason, "override": override})
    return row


def send_case(conn, item_id: int, by: str, to: str, reason: str | None = None) -> dict:
    """A case's Send to someone else. A case still waiting at To dispatch goes out as its event's dispatch, so it
    leaves To dispatch with a step for whoever it went to (P5.29d, #1403): handed over as a bare case, 1203 stayed at
    To dispatch with "No step is open" and its options, and nothing on the page said who had it. Any other case hands
    everything open on it to them."""
    from . import routing

    if not to.startswith("agent:") and routing.waiting_case(conn, item_id):
        row = conn.execute("select id from exception_record where item_id = %s and state = %s and joined_to is null "
                           "order by id limit 1", (item_id, OPEN)).fetchone()
        if row:
            dispatch(conn, row["id"], by, to, reason)
            return {"item_id": item_id, "to": to}
    return work.reassign(conn, item_id, by, to, reason)


PHOTO_TYPES = ("image/jpeg", "image/png", "image/webp")
PHOTO_MAX = 2_000_000  # bytes, after the phone resized it
PHOTOS_MAX = 4


def _reading(reading: dict | None) -> dict | None:
    """A reading the field took: a number with its unit, and what it was of."""
    if not reading:
        return None
    try:
        value = float(reading.get("value"))
    except (TypeError, ValueError):
        raise ExceptionError("a reading needs a number") from None
    unit = str(reading.get("unit") or "").strip()
    if not unit or len(unit) > 20:
        raise ExceptionError("a reading needs its unit (°F, psig, in/s...)")
    what = str(reading.get("what") or "").strip()[:80] or None
    return {"value": value, "unit": unit, "what": what}


def reading_text(r: dict) -> str:
    v = f"{r['value']:g}"
    return f"{r['what']} {v} {r['unit']}" if r.get("what") else f"{v} {r['unit']}"


def _photos(photos) -> list[tuple[str, bytes]]:
    """Photos as data URLs (data:image/jpeg;base64,...), checked for type and size."""
    import base64

    out = []
    for p in list(photos or [])[:PHOTOS_MAX + 1]:
        head, _, body = str(p).partition(",")
        mime = head.removeprefix("data:").removesuffix(";base64")
        if not head.startswith("data:") or mime not in PHOTO_TYPES:
            raise ExceptionError("a photo must be a JPEG, PNG or WebP image")
        try:
            data = base64.b64decode(body, validate=True)
        except ValueError:
            raise ExceptionError("a photo could not be read") from None
        if len(data) > PHOTO_MAX:
            raise ExceptionError(f"a photo is too large ({len(data) // 1000} kB, at most {PHOTO_MAX // 1000} kB)")
        out.append((mime, data))
    if len(out) > PHOTOS_MAX:
        raise ExceptionError(f"at most {PHOTOS_MAX} photos on one report")
    return out


def photo(conn, exception_id: int, photo_id: int) -> dict:
    row = conn.execute("select mime, data from field_photo where id = %s and exception_id = %s",
                       (photo_id, exception_id)).fetchone()
    if row is None:
        raise ExceptionError(f"no photo {photo_id} on exception {exception_id}")
    return row


def _when(conn, at) -> tuple[str, bool]:
    """When a report was made: the phone's time for one sent later (P5.3c), never in the future or more than a week
    back; else now. Also whether it was made well before it arrived."""
    from datetime import datetime, timedelta

    now = conn.execute("select now() as t").fetchone()["t"]
    if not at:
        return now.isoformat(), False
    try:
        made = datetime.fromisoformat(str(at))
    except ValueError:
        raise ExceptionError("the report's time is not a date and time") from None
    if made.tzinfo is None:
        made = made.replace(tzinfo=now.tzinfo)
    made = min(max(made, now - timedelta(days=7)), now)
    return made.isoformat(), now - made > timedelta(minutes=2)


def report(conn, exception_id: int, by: str, status: str, note: str | None = None, *, reading: dict | None = None,
           photos=(), client_id: str | None = None, at: str | None = None, override: str | None = None,
           permit_in_hand: bool | None = None) -> dict:
    """What a field operator says back: on site, done, could not do (with why) or a note. Kept on the exception's
    evidence (`field`) and its case's history, and published as exception.reported for the IOC. `done` on a case
    without a process closes it. `done` on a process case, or `could_not_do` on any, hands what was sent to them
    back to whoever sent it (the IOC's step goes back to its queue), so the IOC decides what happens next.
    A report can carry a reading (a number with its unit) and photos (P5.3b), which the IOC sees with it.
    A report the phone kept while it had no signal (P5.3c) comes with its `client_id` and the time it was made: it is
    applied once (a resend changes nothing) and keeps that time.
    "On site" starts the work: on a job whose work type needs a permit to work and has no valid one (P5.11a), it is
    refused unless the person says why it starts anyway (`override`), a fixed human gate kept on the case. Where it
    needs a permit and no permit records are loaded (#742), nothing is refused: whether the person confirmed a permit
    in hand (`permit_in_hand`) is kept on the case."""
    if status not in FIELD_STATUSES:
        raise ExceptionError(f"status must be one of {FIELD_STATUSES}")
    if status in ("could_not_do", "note") and not (note or "").strip():
        raise ExceptionError("say why (or what) in the note")
    measured, pictures = _reading(reading), _photos(photos)
    client_id = (str(client_id).strip()[:80] or None) if client_id else None
    row = _row(conn, exception_id, lock=True)
    if row["joined_to"]:  # the field reports on the event, which its host carries
        return report(conn, row["joined_to"], by, status, note, reading=reading, photos=photos, client_id=client_id,
                      at=at, override=override, permit_in_hand=permit_in_hand)
    if client_id and any(f.get("client_id") == client_id for f in (row["evidence"] or {}).get("field") or []):
        return row  # already here: the phone sent it again after losing the answer
    unpermitted, unchecked = None, False
    if status == "on_site":
        from . import readiness

        permit = readiness.permits(conn, list(row["subjects"] or []), row["id"])
        unchecked = bool(permit.get("confirm"))
        if not permit["ready"]:
            override = (override or "").strip()
            if not override:
                raise ExceptionError(f"{permit['blockers'][0]}. Say why it starts anyway.")
            gates.require_person(conn, "field_start_without_permit", by, item_id=row["item_id"],
                                 ref=f"exception:{row['id']}")
            unpermitted = permit["blockers"][0]
    made, late = _when(conn, at)
    entry = {"at": made, "by": by, "status": status, "note": note}
    if unpermitted:
        entry["without_permit"] = {"blocker": unpermitted, "why": override}
    if unchecked:
        entry["permit_in_hand"] = bool(permit_in_hand)
    if client_id:
        entry["client_id"] = client_id
    if late:
        entry["received_at"] = conn.execute("select now() as t").fetchone()["t"].isoformat()
    if measured:
        entry["reading"] = measured
    if pictures:
        entry["photos"] = [conn.execute("insert into field_photo (exception_id, by, mime, data) values (%s, %s, %s, %s) "
                                        "returning id", (exception_id, by, m, d)).fetchone()["id"] for m, d in pictures]
    conn.execute("update exception_record set evidence = jsonb_set(evidence, '{field}', "
                 "coalesce(evidence->'field', '[]') || %s), updated_at = now() where id = %s",
                 (Jsonb([entry]), exception_id))
    if row["item_id"]:
        said = {"on_site": "On site", "done": "Done", "could_not_do": "Could not do", "note": "Note"}[status]
        extra = [reading_text(measured)] if measured else []
        if pictures:
            extra.append(f"{len(pictures)} photo{'s' if len(pictures) > 1 else ''}")
        if late:
            extra.append(f"made {made[:16].replace('T', ' ')}, sent when back in signal")
        text = f"Field: {said}" + (f": {note}" if note else "") + (f" ({'; '.join(extra)})" if extra else "")
        work.comment(conn, row["item_id"], by, text, [
            {"kind": "photo", "exception_id": exception_id, "photo_id": i} for i in entry.get("photos", [])])
        if unpermitted:
            work.comment(conn, row["item_id"], by, f"Started without a valid permit ({unpermitted}). Why: {override}")
        if unchecked:
            work.comment(conn, row["item_id"], by, "Permit in hand: confirmed on site (no permit records to check)"
                         if permit_in_hand else "Permit in hand: not confirmed on site (no permit records to check)")
        from . import routing

        # a queue_item case (#509) is a plain queue case run as a process, which the field's report finishes
        has_process = conn.execute("select 1 from work_process where item_id = %s and process_key <> %s",
                                   (row["item_id"], routing.QUEUE_PROCESS)).fetchone()
        state = conn.execute("select state from work_item where id = %s", (row["item_id"],)).fetchone()["state"]
        if status in ("done", "could_not_do") and state not in ("done", "cancelled"):
            # The field's part is over: the job leaves the field operator for the IOC's queue, never a person who
            # may be off shift, nor the operator queue for the next operator to take blind (#1364). A process with
            # a field step of its own (the upset's Field check) has it completed with what they found, and the step
            # it returns to goes to that step's own queue. Done comes back too (#1115): the IOC closes it out,
            # saying what it was, so the field's work is counted.
            told = (note or "").strip() or latest_said([*((row["evidence"] or {}).get("field") or []), entry])
            back = f"Back from the field: {said.lower()}" + (f": {told[:140]}" if told else "")
            # a field step of the case's process (an upset's, or queue_item's since #1145) takes the report
            if not work.report_field_step(conn, row["item_id"], by, status, note, back, IOC_QUEUE):
                sent = _dispatcher(conn, row["item_id"], by)
                if status == "done" and not has_process and not (sent and not gates.machine(sent["by"])):
                    # nobody sent it (raised straight into the field's queue): the field's Done closes it
                    work.close_case(conn, row["item_id"], "done", by, reason=note or "done in the field")
                    if _close_if_case_finished(conn, row) is None:  # closed with its case now, not at the next tick
                        events.publish(conn, "exception.closed", f"exception:{row['id']}",
                                       _payload(_row(conn, exception_id)))
                else:  # back to the IOC: never a fresh field check
                    work.return_to(conn, row["item_id"], by, IOC_QUEUE, back)
            from . import messages

            messages.hold_hour(conn, row["id"], row["item_id"])  # back with the IOC, still the report's hour (H3)
    if status == "done":
        from . import plan

        plan.finish_field_job(conn, exception_id, by)  # the field job is over, whenever the IOC closes the case
    row = _row(conn, exception_id)
    from . import closeout

    closeout.on_field_report(conn, row, by, status, note)  # the system that raised it hears what the field did (#466)
    events.publish(conn, "exception.reported", f"exception:{row['id']}", {**_payload(row), **entry})
    return row


def latest_said(field: list[dict]) -> str:
    """What the field last said in words or a reading (#1385): a Done whose reading came in a note before it reads
    with that reading, not a bare "done"."""
    for f in reversed(field):
        parts = [x for x in ((f.get("note") or "").strip(), reading_text(f["reading"]) if f.get("reading") else "") if x]
        if parts:
            return "; ".join(parts)
    return ""


def _dispatcher(conn, item_id: int, person: str) -> dict | None:
    """Who sent this case to `person`, or to the queue they took it from: the latest hand-off by someone else, or the
    case opened for them. Not whoever raised it into a queue, often a source or detector rather than the IOC."""
    return conn.execute("select actor as by from work_event where item_id = %(i)s and actor <> %(p)s and ("
                        "(kind = 'handed_off' and (data->>'to' = %(p)s or data->>'to' like 'role:%%')) "
                        "or (kind = 'created' and data->>'assignee' = %(p)s)) "
                        "order by id desc limit 1", {"i": item_id, "p": person}).fetchone()


def _assets(conn, ids: list[str]) -> list[dict]:
    """Each subject with its label, kind and a location: its own, else the nearest located thing it is part of, with
    that place's name (`site`) and whether it stands in water (`offshore`: a road map has no directions to a jacket).
    Equipment reads as the tag it is installed at and its description ("20-K-2100B 1st stage compressor"), not its
    serial number, since that is what an operator finds on site."""
    if not ids:
        return []
    rows = conn.execute(
        """
        with recursive up (start, fuzer_id, depth) as (
            select s, s, 0 from unnest(%s::text[]) s
            union all
            select up.start, e.dst, up.depth + 1 from up join edge e on e.src = up.fuzer_id and e.rel = 'part_of'
            where up.depth < 5)
        select distinct on (s.id) s.id as fuzer_id, coalesce(t.label || coalesce(' ' || (d.value #>> '{}'), ''),
               l.label) as label, en.kind, g.cy as lat, g.cx as lon,
               (select gn.value #>> '{}' from up u2 join golden gn on gn.fuzer_id = u2.fuzer_id
                where u2.start = s.id and gn.field = 'gis_name' order by u2.depth limit 1) as site,
               exists (select 1 from up u3 join golden w on w.fuzer_id = u3.fuzer_id
                       where u3.start = s.id and w.field in ('water_depth_ft', 'water_depth_m')
                         and jsonb_typeof(w.value) = 'number' and (w.value #>> '{}')::float > 0) as offshore
        from unnest(%s::text[]) with ordinality s (id, n)
        left join entity_label l on l.fuzer_id = s.id
        left join entity en on en.fuzer_id = s.id
        left join golden d on d.fuzer_id = s.id and d.field = 'description'
        left join lateral (select tl.label from edge x join entity_label tl on tl.fuzer_id = x.dst
                           where x.src = s.id and x.rel = 'installed_at' and x.valid_to is null
                           order by tl.label limit 1) t on en.kind = 'equipment'
        left join up on up.start = s.id
        left join geo_index g on g.fuzer_id = up.fuzer_id
        order by s.id, g.fuzer_id is null, up.depth
        """, (ids, ids)).fetchall()
    order = {f: i for i, f in enumerate(ids)}
    return sorted(rows, key=lambda r: order[r["fuzer_id"]])


def field_jobs(conn, person: str, brief: bool = False) -> list[dict]:
    """The open exceptions whose case is with this person (the case, or its open person step), then the ones waiting
    unclaimed in the operator queue when they hold that role (`queued`, for them to take), each escalated first, then
    by priority, then due (#1364, tour I, H3): a gas smell past its hour is not under a process upset. Each comes with where to go, what
    was seen, what happened at the asset lately and the field log. `brief` leaves out everything looked up per job
    (assets, findings, history, permit), for a reader that only counts and names them."""
    rows = conn.execute(
        """
        select e.*, w.state as case_state, w.assignee, w.role, coalesce(t.due_at, w.due) as due,
               -- the case's priority, as it sorts and as its case page says (a hazard's High is set on the case)
               coalesce(w.priority, e.priority) as priority, t.escalated_at,
               e.raised_count + coalesce((select sum(j.raised_count) from exception_record j where j.joined_to = e.id), 0)::int as reports,
               t.id as task_id, t.name as task_name, t.role as task_role, p.data->>'field_ask' as ask,
               -- a planned job a plan change moved says why (P5.21c): "20-K-2200B tripped"
               (select j.moved_because from plan_item j where j.item_id = w.id and j.moved_because is not null
                order by j.updated_at desc limit 1) as moved_because,
               not (coalesce(t.assignee = %(p)s, false) or (t.id is null and coalesce(w.assignee = %(p)s, false)))
                 as queued
        from exception_record e join work_item w on w.id = e.item_id
        left join lateral (select id, name, due_at, assignee, role, escalated_at from work_token
                           where item_id = w.id and kind = 'user' and state in ('ready', 'waiting')
                           order by due_at nulls last, id limit 1) t on true
        left join work_process p on p.id = (select process_id from work_token where id = t.id)
        where e.state = 'open' and e.joined_to is null and w.state not in ('done', 'cancelled')
          -- a job they reported done is the IOC's to close, not still theirs to do (red team #30)
          and not coalesce(e.evidence->'field'->-1->>'status' = 'done' and e.evidence->'field'->-1->>'by' = %(p)s, false)
          and (t.assignee = %(p)s or (t.id is null and w.assignee = %(p)s)
               -- the field's queue only: what came back to the IOC's queue is not a field job (#1364)
               or (%(field)s and t.id is not null and t.assignee is null and t.role = %(op)s)
               or (%(field)s and t.id is null and w.assignee is null and w.role = %(op)s)
               or (e.evidence->'handover'->>'to' = %(p)s and e.evidence->'handover'->>'accepted_at' is null))
          -- acting as some roles (the demo account), only the jobs in those roles' queues (#1380): an operator's
          -- job is not the ops lead's
          and (%(acting)s::text[] is null or coalesce(t.role, w.role) is null
               or coalesce(t.role, w.role) = any(%(acting)s))
        order by coalesce(e.evidence->'handover'->>'to' = %(p)s and e.evidence->'handover'->>'accepted_at' is null,
                          false) desc,
                 coalesce(t.assignee = %(p)s, false) or (t.id is null and coalesce(w.assignee = %(p)s, false)) desc,
                 t.escalated_at is not null desc,  -- an escalated job leads the queue it stays in (tour I, H3)
                 coalesce(w.priority, e.priority) desc nulls last, coalesce(t.due_at, w.due) nulls last,
                 e.value_usd desc nulls last
        """, {"p": person, "field": OPERATOR_ROLE in (roles := work.roles_of(conn, person)),
              "op": OPERATOR_ROLE, "acting": work.acting_roles(conn, person)}).fetchall()
    out, known = [], types(conn)
    if brief:
        return [{**r, "label": known[r["type"]].label if r["type"] in known else r["type"].replace("_", " "),
                 "handover": _handover_for(r, person)} for r in rows]
    # Everything below is looked up for all the jobs at once: someone holding every role has a hundred of them, and
    # a dozen queries each took half a minute on the deployed server.
    from . import readiness

    ids, items = [r["id"] for r in rows], sorted({r["item_id"] for r in rows})
    cases: dict[int, list[dict]] = {}
    for x in conn.execute("select * from exception_record where item_id = any(%s) "
                          "order by item_id, joined_to nulls first, first_seen", (items,)):
        cases.setdefault(x["item_id"], []).append(x)
    subjects = {r["id"]: list(dict.fromkeys(x for src in cases.get(r["item_id"], []) for x in src["subjects"]))
                or r["subjects"] for r in rows}
    named = _assets(conn, list(dict.fromkeys(
        [x for ss in subjects.values() for x in ss]
        + [x for r in rows for src in [r, *cases.get(r["item_id"], [])] for x in findings.asset_ids(src["evidence"])])))
    asset = {a["fuzer_id"]: a for a in named}
    names = {a["fuzer_id"]: a["label"] for a in named if a["label"]}

    def finding(x: dict) -> dict:
        return findings.shown(x["evidence"], x["source"], x["subjects"], x["value_usd"], names)

    def label(type: str) -> str:
        return known[type].label if type in known else type.replace("_", " ")

    history: dict[int, list[dict]] = {}
    for h in conn.execute(
            """
            select e.id as job, h.id, h.title, h.state, h.first_seen from exception_record e
            cross join lateral (select id, title, state, first_seen from exception_record h
                                where h.id <> e.id and h.subjects && e.subjects and h.item_id is distinct from e.item_id
                                  and h.first_seen > now() - interval '90 days'
                                order by h.first_seen desc limit 5) h
            where e.id = any(%s) order by e.id, h.first_seen desc
            """, (ids,)):
        history.setdefault(h.pop("job"), []).append(h)
    # Who sent each job to this person (the latest hand-off to them or a queue they took it from, else the case
    # being opened for them or that queue), and who sent a process to the field (the step with the field ask)
    sent = {x.pop("item_id"): x for x in conn.execute(
        """
        select distinct on (item_id) item_id, actor as by, at, data->>'reason' as reason from work_event
        where item_id = any(%(i)s) and ((kind = 'handed_off' and actor <> %(p)s
                                         and (data->>'to' = %(p)s or data->>'to' like 'role:%%'))
                                        or (kind = 'created' and (data->>'assignee' = %(p)s
                                            or (actor <> %(p)s and actor not like 'agent:%%'))))
        order by item_id, id desc
        """, {"i": items, "p": person})}
    asked = {x.pop("item_id"): x for x in conn.execute(
        "select distinct on (item_id) item_id, actor as by, at from work_event where item_id = any(%s) "
        "and kind = 'completed' and coalesce(data->'data'->>'field_ask', '') <> '' order by item_id, id desc",
        ([r["item_id"] for r in rows if r["ask"] and r["task_role"] == "operator"],))}
    places = readiness.locations_many(conn, subjects)
    permits = readiness.permits_many(conn, {r["id"]: (r["type"], subjects[r["id"]]) for r in rows}, places)
    mocs = readiness.mocs_many(conn, places)
    for r in rows:
        # Their own step (a Field check, in the operator role) can be opened; another role's step handed to them
        # (an engineer's Triage) can't: they report back from here and it returns to whoever sent it.
        r["own_step"] = bool(r["task_id"]) and r["task_role"] in roles
        by = sent.get(r["item_id"])
        if r["ask"] and r["task_role"] == "operator":  # what the IOC asked when it sent the process to the field
            by = {**(asked.get(r["item_id"]) or {"by": None, "at": None}), "reason": r["ask"]}
        on_this = cases.get(r["item_id"], [])
        # a report added to this job with Add to that job is part of what the field is asked (tour G17)
        also = [x["title"] for x in on_this if x["id"] != r["id"] and x["joined_to"] == r["id"]]
        if by and also:
            by = {**by, "reason": f"{by['reason'] or ''} Also reported: {'; '.join(also)}.".strip()}
        sources = [{**{k: x[k] for k in ("id", "type", "key", "title", "source", "state", "value_usd", "first_seen",
                                         "last_seen", "joined_to", "subjects")},
                    "label": label(x["type"]), "finding": finding(x)} for x in on_this]
        shown = {x["id"]: finding(x) for x in on_this if x["state"] == "open"}
        # The checks before the work (a compressor trip's restart checklist), from every source on the case
        checklist = list(dict.fromkeys(c for f in shown.values() for c in f["checks"]))
        out.append({**r, "label": label(r["type"]), "assets": [asset[s] for s in _last_first(subjects[r["id"]])],
                    "checklist": checklist,
                    "sources": sources if len(sources) > 1 else [],
                    "finding": shown.get(r["id"]) or finding(r), "history": history.get(r["id"], []),
                    "field": r["evidence"].get("field", []),
                    "sent": by, "permit": _permit_shown(permits[r["id"]]),
                    "warnings": mocs[r["id"]]["warnings"],
                    "handover": _handover_for(r, person)})
    return out



def _last_first(ids: list[str]) -> list[str]:
    """Each id once, in the order `_assets` gives them: by where each last appears."""
    order = {f: i for i, f in enumerate(ids)}
    return sorted(order, key=order.__getitem__)


def _handover_for(row: dict, person: str) -> dict | None:
    """A handover of this job still waiting to be accepted (P5.11c), as the person sees it: theirs to accept, or
    theirs, handed over and still with them until it is."""
    h = (row.get("evidence") or {}).get("handover")
    if not h or h.get("accepted_at"):
        return None
    return {**h, "mine_to_accept": h.get("to") == person, "waiting_on": h.get("to") if h.get("from") == person else None}


def _holder(conn, row: dict) -> str | None:
    """Who has a job now: its case's open person step's assignee, else the case's."""
    step = conn.execute("select assignee from work_token where item_id = %s and kind = 'user' "
                        "and state in ('ready', 'waiting') order by due_at nulls last, id limit 1",
                        (row["item_id"],)).fetchone()
    if step and step["assignee"]:
        return step["assignee"]
    item = conn.execute("select assignee from work_item where id = %s", (row["item_id"],)).fetchone()
    return item and item["assignee"]


def hand_over(conn, exception_id: int, by: str, to: str, done: str, left: str, unsafe: str | None = None) -> dict:
    """Hand a job in progress to someone on the incoming crew (P5.11c): what was done, what is left and anything
    unsafe to leave, with the permit and isolations it runs under as they stand. It stays with `by` until `to`
    accepts it; it shows at the top of `to`'s jobs meanwhile."""
    from ..core import gates

    gates.require_person(conn, "field_dispatch", by, ref=f"exception:{exception_id}", what="handing a job over")
    done, left, unsafe = (done or "").strip(), (left or "").strip(), (unsafe or "").strip() or None
    if not done or not left:
        raise ExceptionError("say what was done and what is left")
    to = (to or "").strip()
    if not to or to == by or to.startswith(("role:", "agent:")):
        raise ExceptionError("hand it to a person on the incoming crew")
    row = _row(conn, exception_id, lock=True)
    if row["joined_to"]:
        return hand_over(conn, row["joined_to"], by, to, done, left, unsafe)
    if row["state"] != OPEN or not row["item_id"]:
        raise ExceptionError(f"exception {exception_id} is not a job in the field")
    if _holder(conn, row) != by:
        raise ExceptionError("only whoever has the job hands it over")
    permit = _permit(conn, list(row["subjects"] or []), row["id"])
    h = {"from": by, "to": to, "at": conn.execute("select now() as t").fetchone()["t"].isoformat(), "done": done,
         "left": left, "unsafe": unsafe, "permit": permit and permit["permit"], "accepted_at": None}
    conn.execute("update exception_record set evidence = jsonb_set(evidence, '{handover}', %s), updated_at = now() "
                 "where id = %s", (Jsonb(h), row["id"]))
    work.comment(conn, row["item_id"], by, f"Handover to {to}: done: {done}; left: {left}"
                 + (f"; unsafe to leave: {unsafe}" if unsafe else "") + ". Stays with " + by + " until accepted.")
    events.publish(conn, "exception.handover", f"exception:{row['id']}", {**_payload(row), "from": by, "to": to})
    return _row(conn, row["id"])


def accept_handover(conn, exception_id: int, by: str, client_id: str | None = None) -> dict:
    """The incoming person takes the job handed to them (P5.11c): it moves to them, and who and when is kept.
    Accepted on a phone without signal (P5.17e), it comes with a `client_id` and is applied once."""
    row = _row(conn, exception_id, lock=True)
    if row["joined_to"]:
        return accept_handover(conn, row["joined_to"], by, client_id)
    h = (row["evidence"] or {}).get("handover")
    client_id = (str(client_id).strip()[:80] or None) if client_id else None
    if h and client_id and h.get("client_id") == client_id:
        return row  # already accepted: the phone sent it again after losing the answer
    if not h or h.get("accepted_at"):
        raise ExceptionError("nothing is waiting to be handed over on this job")
    if h["to"] != by:
        raise ExceptionError(f"this handover is for {h['to']}")
    work.dispatch(conn, row["item_id"], h["from"], by, f"handover: {h['left']}")
    h = {**h, "accepted_at": conn.execute("select now() as t").fetchone()["t"].isoformat(),
         **({"client_id": client_id} if client_id else {})}
    conn.execute("update exception_record set evidence = jsonb_set(evidence, '{handover}', %s) "
                 "|| jsonb_build_object('handovers', coalesce(evidence->'handovers', '[]') || %s), updated_at = now() "
                 "where id = %s", (Jsonb(h), Jsonb([h]), row["id"]))
    work.comment(conn, row["item_id"], by, f"Accepted the handover from {h['from']}")
    events.publish(conn, "exception.handover_accepted", f"exception:{row['id']}",
                   {**_payload(row), "from": h["from"], "to": by})
    return _row(conn, row["id"])


def _warnings(conn, subjects: list[str], exception_id: int) -> list[str]:
    """What the person doing the job should know before starting that never holds it: an open MOC on the equipment."""
    from . import readiness

    return readiness.mocs(conn, subjects, exception_id)["warnings"]


def _permit(conn, subjects: list[str], exception_id: int) -> dict | None:
    """The permit to work a field job runs under (P5.11a): the valid one, else the nearest, with its isolations, and
    whether starting is blocked. None when no permit records are loaded."""
    from . import readiness

    return _permit_shown(readiness.permits(conn, subjects, exception_id))


def _permit_shown(p: dict) -> dict | None:
    if not p["checked"]:  # no permit records: only work that needs a permit asks for one in hand (#742)
        return {"needed": True, "blocked": False, "blocker": None, "unchecked": True, "permit": None,
                "note": p["warnings"][0]} if p.get("confirm") else None
    shown = next((x for x in p["permits"] if x["valid"]), p["permits"][0] if p["permits"] else None)
    return {"needed": p["needed"], "blocked": not p["ready"], "blocker": p["blockers"][0] if p["blockers"] else None,
            "permit": shown and {k: shown[k] for k in ("label", "type", "state", "valid_from", "valid_to", "work",
                                                       "location_label", "valid", "why_not", "isolations")}}


# ---- exception types as data: other systems' exceptions without code ------------------------------------------

def define(conn, name: str, by: str, label: str, role: str | None = None, process: str | None = None,
           case_type: str | None = None, audience=("ioc",), close_case_on_clear: bool = True,
           description: str | None = None, joins: bool = True, source_system: str | None = None,
           due_hours: str | None = None) -> dict:
    """Define (or change) an exception type as data, so another system (SAP notifications, SCADA alarms, a
    reporting app) can raise it over the API. Types modules declare in code can't be redefined here.
    `source_system` is the system whose source pack brought it (#465): that system's webhook may raise it.
    `due_hours` is its due policy, priority to hours (`1:24,2:72`): a dispatched case is due that long after it was
    raised, by the priority its evidence gives (#509)."""
    from ..core.exceptions import AUDIENCES

    if not re.fullmatch(r"[a-z][a-z0-9_]{1,62}", name or ""):
        raise ExceptionError("a type name is lower case letters, digits and _ (sap_notification, say)")
    if name in TYPES:
        raise ExceptionError(f"{name} is declared in code ({TYPES[name].label}); it can't be redefined as data")
    if bad := set(audience) - set(AUDIENCES):
        raise ExceptionError(f"audience must be among {AUDIENCES}, not {sorted(bad)}")
    if not (label or "").strip():
        raise ExceptionError("a type needs a label")
    due_hours = (due_hours or "").strip() or None
    if due_hours and not re.fullmatch(r"\s*[^:,\s]+\s*:\s*\d+(\.\d+)?\s*(,\s*[^:,\s]+\s*:\s*\d+(\.\d+)?\s*)*", due_hours):
        raise ExceptionError("due hours map a priority to hours, comma separated: 1:24,2:72")
    if role:  # a queue nobody can be in would hold its cases where no Inbox shows them
        queue = role.removeprefix("role:")
        known = work.person_roles(conn)
        if queue not in known:
            raise ExceptionError(f"no role queue '{queue}'; pick one of {', '.join(known)} (or add the role on Teams)")
        role = f"role:{queue}"
    return conn.execute(
        """
        insert into exception_kind (name, label, role, process, case_type, audience, close_case_on_clear, description,
                                    updated_by, joins, source_system, due_hours)
        values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
        on conflict (name) do update set label = excluded.label, role = excluded.role, process = excluded.process,
            case_type = excluded.case_type, audience = excluded.audience,
            close_case_on_clear = excluded.close_case_on_clear, description = excluded.description, joins = excluded.joins,
            source_system = coalesce(excluded.source_system, exception_kind.source_system), due_hours = excluded.due_hours,
            updated_by = excluded.updated_by, updated_at = now()
        returning *
        """, (name, label.strip(), role or None, process or None, case_type or None, list(audience), close_case_on_clear,
              description, by, joins, source_system or None, due_hours)).fetchone()


def undefine(conn, name: str) -> bool:
    """Remove a type defined as data; refused while any exception of it is open."""
    if conn.execute("select 1 from exception_record where type = %s and state = 'open' limit 1", (name,)).fetchone():
        raise ExceptionError(f"{name} has open exceptions; clear them first")
    return conn.execute("delete from exception_kind where name = %s", (name,)).rowcount > 0


def _open_counts(conn) -> dict[str, int]:
    return {r["type"]: r["n"] for r in conn.execute(
        "select type, count(*) as n from exception_record where state = 'open' group by type")}


def type_listing(conn) -> list[dict]:
    """Every type, where it is defined (code or data), the system that brought it, and how many of it are open."""
    open_n = _open_counts(conn)
    brought = {r["name"]: r["source_system"] for r in conn.execute("select name, source_system from exception_kind")}
    return [{"name": n, "label": t.label, "role": t.role, "process": t.process, "case_type": t.case_type,
             "audience": list(t.audience), "close_case_on_clear": t.close_case_on_clear, "description": t.description,
             "joins": t.joins, "source_system": None if n in TYPES else brought.get(n),
             "defined_in": "code" if n in TYPES else "data", "open": open_n.get(n, 0)}
            for n, t in sorted(types(conn).items())]


def defined_types(conn, source_system: str | None = None) -> list[dict]:
    """Types defined as data (all, or the ones a system's pack brought), with how many of each are open."""
    open_n = _open_counts(conn)
    return [{**dict(r), "audience": list(r["audience"]), "open": open_n.get(r["name"], 0)} for r in conn.execute(
        "select * from exception_kind where %(s)s::text is null or source_system = %(s)s order by name",
        {"s": source_system})]


def open_keys(conn, type: str, rule: str | None = None) -> set[str]:
    """Keys of a type's open exceptions; with `rule`, only the ones that source rule raised (evidence.rule)."""
    return {r["key"] for r in conn.execute(
        "select key from exception_record where type = %(t)s and state = 'open' "
        "and (%(r)s::text is null or evidence->>'rule' = %(r)s)", {"t": type, "r": rule})}


@events.subscriber("exception.dispatched")
def tell_who_was_sent(conn, event: dict) -> None:
    """Post a dispatch to the alert webhook (Teams / Slack), naming who was sent, so a field operator hears of it
    without watching the app."""
    from ..sources import alerts

    e = event["payload"]
    who = e.get("to") or ""
    alerts.post(f"Dispatched to {who.removeprefix('role:')}: {e.get('title')}"
                + (f" ({e['reason']})" if e.get("reason") else ""))

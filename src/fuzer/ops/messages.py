"""Free-text messages become matched work (P2.8, #1254): mail to the IOC mailbox, radio calls the control room typed in,
Teams posts and a field operator's note from the phone. Each is read once, into one of three outcomes:

    case      it names an entity the register knows, for certain: a `message_report` exception about that entity, with
              the message as its evidence and a short summary of it as its title, routed like any other. A message
              is its own work: it opens its own case and never joins an older one about the same asset, where its
              news would read as a second report under someone else's title (#1363). The case waits at To dispatch
              for the IOC to send it, so To dispatch counts it (#1385)
    steward   it names nothing for certain (a short tag in several areas, a tag the register lacks, only a place, or
              nothing at all): a question in the data steward's queue, who says which entity it is about (a case
              follows) or that it needs no work. A safety report (gas, a smell, fire, smoke, a leak, an injury) is
              also a case at once, about nothing yet, at To dispatch for the IOC; the steward's answer settles what
              that same case is about, so it keeps its age (#1408)
    handled   it asks for nothing ("thanks", an out-of-office reply), or only says what was done ("swapped 10-P-1001A to
              C, A is isolated") with nothing wrong in it: kept, with no case (a log entry)

    read_new(conn, pack)                 every loaded message not read yet (after each register build)
    receive(conn, pack, by, text)        a note posted from the phone, read the same way
    sync_answers(conn)                   steward answers to message questions: a case, or handled
    answer_of(conn, review_item_id)      the case a steward's answer opened and what it is about, for the line that
                                         confirms it
    change_entities(conn, id, ids, by)   a message case matched to the wrong entity: what it is about, changed (#1382)
    read(text, pack, register, subject)  the reading itself, without a database (what the eval scores)
    reader(conn, pack)                   the pack and register a reading takes

Matching is the operator log reader's: the tags, wells and aliases (the pack's and those a steward recorded) that
`core.nel` finds in free text, checked against the register the log reader loads (`graph.llm_links`). It is
deterministic and calls no model. A match below `messages.min_confidence` goes to the steward.
"""

import re
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta

from psycopg.types.json import Jsonb

from ..core import nel, settings, wording, work
from ..core.exceptions import exception_type, match, raise_exception
from ..core.findings import EXTERNAL, Finding, at, fact
from ..graph.data_work import MESSAGES as SOURCE

MESSAGE_REPORT = exception_type(
    "message_report", "Reported in a message", audience=("ioc", "field"), joins=False,
    description="A message to the IOC (mail, radio, Teams or a field note) about an entity in the register.").name
REVIEW_KIND = "message"
CHANNELS = {"mailbox": "IOC mailbox", "radio": "Radio call", "teams": "Teams post", "phone": "Field note"}
PLACES = ("area", "facility")  # a place is not an entity to work on: a message naming only one goes to the steward
HOW = {"tag_grammar": "tag", "well_grammar": "well", "alias": "alias", "short": "tag without its area"}
# A message made only of these words asks for nothing.
ACK = frozenset({"thanks", "thank", "you", "ta", "cheers", "ok", "okay", "k", "noted", "received", "copy", "that",
                 "roger", "will", "do", "got", "it", "great", "good", "morning", "afternoon", "evening", "all", "sounds",
                 "understood", "acknowledged", "ack", "sure", "fine", "perfect", "much", "many", "np", "no", "worries",
                 "yes", "appreciated"})
AUTO_REPLY = re.compile(r"\b(out of (the )?office|automatic reply|auto-?reply|on (annual )?leave until)\b",
                        re.IGNORECASE)
# A message that only says what was done is a log entry: an operating move made, and nothing wrong or asked in it.
DONE = re.compile(r"\b(swapped|changed over|switched (over|to)|(de-?)?isolated|drained|purged|lined up|started up|"
                  r"restarted|returned to service|back in service|back online|put (back )?(in|on)to service|"
                  r"handed over|completed|finished)\b", re.IGNORECASE)
CONCERN = re.compile(r"\?|\b(please|can (you|someone|we|anyone)|could (you|someone)|needs?|needed|check|look at|"
                     r"have a look|urgent|asap|help|leak\w*|weep\w*|drip\w*|nois\w*|rattl\w*|grind\w*|vibrat\w*|"
                     r"trip\w*|alarm\w*|smell\w*|hot|overheat\w*|high|low|drop\w*|falling|rising|erratic|drift\w*|"
                     r"stuck|stick\w*|fail\w*|fault\w*|broke\w*|crack\w*|damage\w*|cavitat\w*|bypass\w*|gas|fire|"
                     r"spill\w*|zero|wrong|problem|issue|not)\b", re.IGNORECASE)
LOG_ONLY = "log only: it says what was done and asks for nothing"
# A message that says what happened is already over, and one that asks for something or says it is still wrong.
OVER = re.compile(r"\b(closed again|(is |are )?back (to normal|in service|online|on line)|returned to normal|"
                  r"cleared( again)?|reset (and|ok)|recovered|restored|normal again|stable again|for info(rmation)?|"
                  r"fyi|no action (needed|required))\b", re.IGNORECASE)
# What asks for work, or says something is still wrong: a message with any of it is never information only.
WORK = re.compile(r"\b(please|can (you|someone|we|anyone)|could (you|someone)|needs?|needed|check|look at|"
                  r"have a look|urgent|asap|help|still|keeps?|leak\w*|weep\w*|drip\w*|smell\w*|"
                  r"fire|smoke|h2s)\b", re.IGNORECASE)
# A question that asks to be told something ("Anyone know why train C tripped last night?"), not for work in the field.
QUESTION = re.compile(r"^(?=.*\?\s*$).*\b(any ?one know|do we know|who knows|any idea|why (did|was|is|has))\b",
                      re.IGNORECASE | re.DOTALL)
# A notice passed on for information: a vendor's service bulletin, an advisory, a service letter.
NOTICE = re.compile(r"\b(service |technical |safety )?(bulletin|advisory|service letter|product notice)\b",
                    re.IGNORECASE)
# A hazard to people in what was reported: gas escaping, H2S, fire or smoke. Never a low risk, whatever the asset.
HAZARD = re.compile(r"(?i)\b(h2s|hydrogen sul[pf]hide|smoke|flames?|explosion|lel)\b"
                    r"|\bfire\b(?!\s*(water|pump|main|hydrant))|gas (smell|leak|release|escap\w*|detector|alarm)"
                    r"|smell(s|ing|ed)? (of )?gas|(leaking|escaping) gas")
# A safety report: a hazard to people, a smell, a leak or someone hurt. It reaches the IOC at once, whether or not it
# names an entity, and is never shelved (#1408). A leak inside a machine is not one: a compressor's leaking cylinder
# valve, or a valve leaking by, lets nothing out (tour G, F3: machine health on G1-K-7001 read as a safety report).
INSIDE = r"(?![\s-]+(by|past|through)\b)(?!\s+(cylinder|suction|discharge|compressor|check|internal)\s+valves?\b)"
SAFETY = re.compile(HAZARD.pattern + r"|(?i:\b(smell\w*|odou?r\w*|leak\w*" + INSIDE
                    + r"|injur\w*|hurt|casualt\w*)\b)")
GREETING = re.compile(r"^((good )?(morning|afternoon|evening)|hi|hello|hey|dear)\b[^,.:;!]{0,30}[,.:;!]\s*",
                      re.IGNORECASE)


class MessageError(ValueError):
    """A message the reader can't take: no text, an unknown channel."""


@dataclass
class Reading:
    outcome: str                                         # case, steward or handled
    refs: list[str] = field(default_factory=list)        # what a case is about, the first named first
    candidates: list[str] = field(default_factory=list)  # what the steward chooses among
    confidence: float | None = None
    why: str = ""                                        # how it was matched, or why a person must say
    chosen_by: str | None = None                         # the steward who said which entity, when one did


def _noise(text: str, subject: str | None) -> bool:
    if AUTO_REPLY.search(f"{subject or ''} {text}"):
        return True
    words = re.findall(r"[a-z']+", text.lower())
    return all(w in ACK for w in words)


def _log_only(text: str, subject: str | None) -> bool:
    """Whether a message only says what was done: an operating move, with nothing wrong or asked in it."""
    return bool(DONE.search(text)) and not CONCERN.search(f"{subject or ''} {text}")


def info_only(text: str) -> str | None:
    """Why a message asks for no field work, though it opened a case; None when it may. It only says what happened and
    that it is over ("bypass opened during the restart, closed again at 09:10", #1381), it asks a question to be
    answered ("Anyone know why train C tripped?"), or it passes on a notice (a vendor's service bulletin) (#1390). A
    message that also asks for work or says something is still wrong is none of these."""
    if WORK.search(text):
        return None
    if QUESTION.search(text):
        return "the message asks a question, not for field work"
    if NOTICE.search(text):
        return "the message passes on a notice for information"
    if OVER.search(text) and "?" not in text:
        return "the message says what happened and that it is over"
    return None


def safety(text: str | None) -> str | None:
    """What makes a message a safety report, in its own words ("smells of gas", "leak"); None when nothing does."""
    m = SAFETY.search(text or "")
    return m.group(0).lower() if m else None


def text_of(conn, exception_id: int) -> str | None:
    """The text of the message an exception came from; None for one raised another way."""
    row = conn.execute("select text from message where exception_id = %s order by received_at limit 1",
                       (exception_id,)).fetchone()
    return row["text"] if row else None


def read(text: str, pack, register, subject: str | None = None, min_confidence: float = 0.8) -> Reading:
    """What a message is about, from its text alone: the entities it names, or why a person must say."""
    found = nel.find_mentions(text, pack)
    if not found and _noise(text, subject):
        return Reading("handled", why="asks for nothing")
    sure: list[tuple[str, float, str]] = []      # (ref, confidence, how it was found)
    unsure: list[str] = []                       # why each other mention is not enough
    candidates: list[str] = []
    for m in found:
        if m.kind == "tag_noarea":  # "K-2300A": the area it is in, when only one has it
            keys = register.by_short.get(m.key, [])
            if len(keys) == 1:
                sure.append((f"tag:{keys[0]}", m.confidence, f"“{m.text}”, {HOW['short']}"))
            elif keys:
                unsure.append(f"“{m.text}” is in {len(keys)} areas")
                candidates += [f"tag:{k}" for k in keys]
            else:
                unsure.append(f"“{m.text}” is not in the register")
        elif m.kind in PLACES:
            candidates.append(f"{m.kind}:{m.key}")
        elif m.kind in ("tag", "well", "area") and (m.kind, m.key) not in register.known:
            unsure.append(f"“{m.text}” is not in the register")
        else:
            sure.append((f"{m.kind}:{m.key}", m.confidence, f"“{m.text}”, {HOW.get(m.method, m.method)}"))
    refs = list(dict.fromkeys(r for r, _, _ in sure))
    confidence = min((c for _, c, _ in sure), default=None)
    if _log_only(text, subject):  # kept with what it names, for the log: no case and no question
        return Reading("handled", refs=refs, confidence=confidence, why=LOG_ONLY)
    if refs and not unsure and confidence is not None and confidence >= min_confidence:
        return Reading("case", refs=refs, confidence=confidence, why="; ".join(dict.fromkeys(h for _, _, h in sure)))
    if not unsure:
        unsure.append(f"matched only by {sure[0][2]}" if sure
                      else "names only a place" if candidates else "names no tag, well or alias in the register")
    return Reading("steward", candidates=list(dict.fromkeys([*refs, *candidates])), confidence=confidence,
                   why="; ".join(unsure))


# ---- with the database ---------------------------------------------------------------------------------------------

def reader(conn, pack) -> tuple:
    """What a reading needs from the database: the pack with the names a steward recorded laid over its own aliases,
    and the register as the operator log reader loads it."""
    from ..graph import llm_links
    from ..sources import aliases

    return aliases.apply(conn, pack), llm_links.load_register(conn)


def _when(v) -> str:
    return v.isoformat(timespec="minutes") if isinstance(v, datetime) else str(v)


def _message(m: dict) -> dict:
    """The message as its case and its question show it: received at the plant's wall-clock time."""
    return {"id": m["id"], "channel": m["channel"], "channel_label": CHANNELS[m["channel"]], "sender": m["sender"],
            "subject": m.get("subject") or None, "text": m["text"], "received_at": _when(m["received_at"])}


def _sender_name(conn, sender: str) -> str:
    """Who sent a message, as a name: a note sent from the app keeps the account's actor, which reads as the account's
    name; any other sender is as the source gave it."""
    if sender.startswith("user:") and (row := conn.execute(
            "select display_name from access_account where id = %s and display_name <> ''", (sender[5:],)).fetchone()):
        return row["display_name"]
    return wording.say(sender) or sender


def _short(text: str, n: int = 120) -> str:
    return wording.clip(text, n)


def title(text: str, n: int = 72) -> str:
    """A message's case title: a short summary, the whole message being first on the case. Its first sentence without
    the greeting, cut at a clause, else a word, to `n` characters: "Morning IOC, 20-K-2200B vibration has crept up since
    the night shift, about 6 mm/s on the local gauge now. ..." is "20-K-2200B vibration has crept up since the night
    shift"."""
    text = " ".join(text.split())
    said = GREETING.sub("", text) or text
    first = re.split(r"(?<=[.!?])\s+", said, maxsplit=1)[0].rstrip(".!")
    if len(first) > n and (cut := first.rfind(",", 0, n)) >= 25:
        first = first[:cut]
    first = _short(first, n)
    return first[:1].upper() + first[1:]


def _finding(m: dict, reading: Reading) -> Finding:
    return Finding("messages.reader", EXTERNAL, method="The tags, wells and aliases a message names",
                   start=_when(m["received_at"]), confidence=reading.confidence, data={"message": _message(m)}, items=(
                       fact("Channel", CHANNELS[m["channel"]]), fact("From", m["sender"]),
                       fact("Subject", m.get("subject")), fact("Message", m["text"]),
                       at("Received", m["received_at"]),
                       # who chose it is an actor, which a page names (#1383): never "Matched by chosen by user:demo";
                       # a message matched to nothing yet says nothing of how ("Matched by not yet, names no tag ...",
                       # tour G, C8): the data steward is matching it
                       fact("Chosen by", reading.chosen_by) if reading.chosen_by
                       else fact("Matched by", reading.why) if reading.refs else None))


# A hazard to people is taken within the hour of its report: every step of its case is due then, the report, the
# dispatch, the take and the IOC's close after the field's Done alike, and past it the step is overdue and escalates
# (tour G6, H3: the hour restarted at each step, and back from the field the IOC got 8 h).
HAZARD_DUE = timedelta(hours=1)
HAZARD_PRIORITY = 0.9  # High
HAZARD_REASON = "a hazard to people: due an hour from the report"
SYSTEM = "system"  # Fuzer's own rule, as the history names it


def hazard(conn, exception_id: int) -> bool:
    """Whether the message an exception came from reports a hazard to people (gas, H2S, fire, smoke)."""
    return bool(HAZARD.search(text_of(conn, exception_id) or ""))


def deadline(conn, exception_id: int, text: str | None = None) -> datetime | None:
    """When a hazard report's case is due, at every step: an hour from when the report reached Fuzer. None for any
    other exception. `text`: the message's, before it is kept."""
    if not HAZARD.search(text if text is not None else text_of(conn, exception_id) or ""):
        return None
    row = conn.execute("select first_seen from exception_record where id = %s", (exception_id,)).fetchone()
    return row["first_seen"] + HAZARD_DUE if row and row["first_seen"] else None


def hold_hour(conn, exception_id: int, item_id: int | None, text: str | None = None) -> bool:
    """Keep a hazard report's open case due at its `deadline` and High (`HAZARD_PRIORITY`): a step that opened since (a
    dispatch, a take, the IOC's close once the field is back) gets the report's hour, not its role's SLA counted from
    now, and one raised before the rule, or set lower since, is High again (tour I, H3: 1678 never got High). A step
    already escalated keeps what its escalation gave it. True when it moved a due date or the priority. The move is
    Fuzer's rule, whoever's action opened the step: the history read "messages changed due" (tour I, I2)."""
    when = deadline(conn, exception_id, text)
    if when is None or not item_id:
        return False
    low = conn.execute("select 1 from work_item where id = %s and closed_at is null and coalesce(priority, 0) < %s",
                       (item_id, HAZARD_PRIORITY)).fetchone()
    if low:
        work.set_priority(conn, item_id, SYSTEM, HAZARD_PRIORITY, "a hazard to people is High")
        conn.execute("update exception_record set priority = greatest(coalesce(priority, 0), %s) where id = %s",
                     (HAZARD_PRIORITY, exception_id))
    off = conn.execute(
        """
        select 1 from work_item i where i.id = %(i)s and i.closed_at is null and (
            exists (select 1 from work_token t where t.item_id = i.id and t.state = 'waiting' and t.kind in ('user', 'fix')
                    and t.escalated_at is null and t.due_at is distinct from %(w)s)
            or (not exists (select 1 from work_process p where p.item_id = i.id and p.state = 'running')
                and i.due is distinct from %(w)s))
        """, {"i": item_id, "w": when}).fetchone()
    if not off:
        return bool(low)
    work.set_due(conn, item_id, SYSTEM, when, HAZARD_REASON)
    return True


def hold_hours(conn) -> int:
    """Every open hazard report's case held to its report's hour (`hold_hour`), run by the work tick before it
    escalates, so one opened before this rule, or a step opened since, is due then and escalates once it passes
    (tour H3: gas smells sat in the operator queue 4.5 h, still "due in 4 h"). Returns how many moved."""
    rows = conn.execute(
        "select e.id, e.item_id, m.text from exception_record e join message m on m.exception_id = e.id "
        "where e.state = 'open' and e.type = %s and e.item_id is not null and e.joined_to is null",
        (MESSAGE_REPORT,)).fetchall()
    return sum(hold_hour(conn, r["id"], r["item_id"], r["text"] or "") for r in rows)


def _raise_case(conn, m: dict, reading: Reading, by: str) -> dict:
    """The case a message opens. A hazard to people is High priority and due an hour from the report, not "due in
    8 h" with no priority (tour G6); every later step keeps that hour (`hold_hour`)."""
    danger = bool(HAZARD.search(m["text"]))
    ex = raise_exception(conn, MESSAGE_REPORT, m["id"], title(m["text"]), by, refs=reading.refs, source=SOURCE,
                         finding=_finding(m, reading), priority=HAZARD_PRIORITY if danger else None)
    if danger:
        hold_hour(conn, ex["id"], ex.get("item_id"), m["text"])
    return ex


# Words a name in the register never starts or ends with: a phrase searched for a proposal is trimmed of them.
_FILLER = {"a", "an", "the", "on", "in", "at", "of", "to", "for", "is", "are", "was", "it", "its", "and", "or", "near",
           "by", "from", "with", "again", "now", "this", "that", "there", "here", "has", "have", "looks", "very"}
PROPOSE_WORDS = 5   # the longest phrase searched for
PROPOSE_MOST = 6    # a phrase that finds more than this names a class of things, not the one meant
PROPOSE_TRIES = 24  # phrases searched at most, longest first, so a long message stays quick


def propose(conn, pack, text: str) -> tuple[list[str], str | None]:
    """What a message that names no tag, well or alias is likely about, for the steward to confirm (tour H, H12):
    the longest run of its words the register search finds a few entities work can be about for ("first stage
    scrubber level" finds the 1st stage scrubber level transmitters), and that phrase; ([], None) when none does. It
    proposes, never matches: the steward chooses."""
    from ..graph.queries.records import search

    words = re.findall(r"[A-Za-z0-9][\w/-]*", text or "")
    tries = 0
    for n in range(min(PROPOSE_WORDS, len(words)), 1, -1):
        for i in range(len(words) - n + 1):
            run = words[i:i + n]
            if run[0].lower() in _FILLER or run[-1].lower() in _FILLER:
                continue
            tries += 1
            if tries > PROPOSE_TRIES:
                return [], None
            phrase = " ".join(run)
            hits = search(conn, pack, phrase, "work", PROPOSE_MOST + 1)
            if 0 < len(hits) <= PROPOSE_MOST:
                return [h["fuzer_id"] for h in hits], phrase
    return [], None


# The letter of one of a set (pump C, train B): a capital letter on its own after the first word, or after "train"
_LETTER = re.compile(r"(?<!^)(?<![.!?]\s)\b([A-H])\b(?![-'’])|\btrain\s+([a-hA-H])\b")


def narrow(conn, ids: list[str], text: str) -> list[str]:
    """Of the entities a message's words find, the ones the letter it names picks out (tour I, H12): "oil export pump
    C" finds pumps A, B and C, and C is the one meant; "first stage scrubber train B" keeps the B scrubber and its
    tags. An entity is picked when a name of it (its tag, the tag it is at, its description) ends in that letter. All
    of them when the message names no letter or none ends in it."""
    from ..graph.queries.records import names

    letters = {(m.group(1) or m.group(2)).upper() for m in _LETTER.finditer(text or "")}
    if not letters or len(ids) < 2:
        return ids
    got = names(conn, ids)

    def ends(name: str | None) -> bool:
        name = (name or "").strip()
        return len(name) > 1 and name[-1].upper() in letters and not name[-2].isalpha()

    kept = [i for i in ids if any(ends((got.get(i) or {}).get(k)) for k in ("label", "at", "description"))]
    return kept or ids


def _ask_steward(conn, m: dict, reading: Reading, pack=None) -> int:
    ids, _ = match(conn, reading.candidates)
    why = reading.why
    if not ids and pack is not None:  # named nothing: what the register search finds for its words, proposed
        ids, phrase = propose(conn, pack, m["text"])
        if phrase:
            why = f"{why}; the register search for “{phrase}” finds these"
    ids = narrow(conn, ids, m["text"])
    labels = {r["fuzer_id"]: r["label"] for r in conn.execute(
        "select fuzer_id, label from entity_label where fuzer_id = any(%s)", (ids,))}
    payload = {"message": {**_message(m), "sender_name": _sender_name(conn, m["sender"])}, "why": why, "question": f"Which entity is this about? {_short(m['text'], 80)}",
               "title": title(m["text"]),  # the case's title is what was said, like any message's case (tour F, C8)
               "candidates": [{"fuzer_id": i, "label": labels.get(i)} for i in ids]}
    return conn.execute(
        "insert into review_item (kind, subject, payload) values (%s, %s, %s) "
        "on conflict (kind, subject) do update set payload = excluded.payload returning id",
        (REVIEW_KIND, m["id"], Jsonb(payload))).fetchone()["id"]


def _take(conn, pack, register, m: dict, by: str, propose_now: bool = True) -> dict:
    """Read one message, act on what it says and keep it with its outcome. `propose_now` false leaves the register
    search for a message that names nothing to `propose_later`."""
    if m["channel"] not in CHANNELS:
        raise MessageError(f"a message's channel is one of {', '.join(CHANNELS)}, not {m['channel']!r}")
    if not (m.get("text") or "").strip():
        raise MessageError("a message needs its text")
    if not m.get("received_at"):
        raise MessageError("a message needs the time it was received")
    reading = read(m["text"], pack, register, m.get("subject"), float(settings.get(conn, "messages.min_confidence")))
    exception_id = review_id = item_id = None
    if reading.outcome == "case":
        ex = _raise_case(conn, m, reading, by)
        exception_id, item_id = ex["id"], ex.get("item_id")
    elif reading.outcome == "steward":
        if safety(m["text"]):  # the IOC has it at once, about nothing yet; the steward's answer settles the entity
            ex = _raise_case(conn, m, Reading("case", why=f"not yet, {reading.why}"), by)
            exception_id, item_id = ex["id"], ex.get("item_id")
        review_id = _ask_steward(conn, m, reading, pack if propose_now else None)
    row = conn.execute(
        """
        insert into message (id, channel, sender, subject, text, received_at, outcome, refs, confidence, why,
                             exception_id, review_item_id)
        values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) returning *
        """, (m["id"], m["channel"], m["sender"], m.get("subject") or None, m["text"], m["received_at"],
              reading.outcome, reading.refs, reading.confidence, reading.why, exception_id, review_id)).fetchone()
    return {**row, "candidates": reading.candidates, "item_id": item_id}


def _steward_work(conn) -> None:
    from ..graph import data_work

    data_work.sync(conn)  # each new question is a case in the steward's queue


def read_new(conn, pack, by: str = SOURCE) -> dict:
    """Read every loaded message not read yet. Returns how many went each way. The caller commits."""
    pending = conn.execute(
        """
        select r.source_key as id, r.payload from source_record r
        where r.source = %s and r.record_type = 'message' and not exists (select 1 from message m where m.id = r.source_key)
        order by r.payload->>'received_at', r.source_key
        """, (SOURCE,)).fetchall()
    out = {"case": 0, "steward": 0, "handled": 0, "refused": 0}
    if not pending:
        return out
    pack, register = reader(conn, pack)
    for r in pending:
        p = r["payload"]
        try:  # a refused message is checked before anything is written (the work engine commits each case it opens)
            got = _take(conn, pack, register, {"id": r["id"], "channel": p.get("channel"),
                                               "sender": p.get("sender") or "unknown", "subject": p.get("subject"),
                                               "text": p.get("text"), "received_at": p.get("received_at")}, by)
        except MessageError:
            out["refused"] += 1
            continue
        out[got["outcome"]] += 1
    if out["steward"]:
        _steward_work(conn)
    return out


def receive(conn, pack, by: str, text: str, channel: str = "phone", later: bool = False) -> dict:
    """A note a person sent from the phone (or another channel), read as a loaded message is. Returns the message with
    its outcome and the case it opened (`item_id`). The caller commits. `later`: a note that names nothing is answered
    at once and its register search and the steward's case wait for `propose_later`, run after the reply (tour I, I6:
    "Sending…" for 12 s on an untagged note)."""
    from ..core import clock

    m = {"id": f"note-{uuid.uuid4().hex[:12]}", "channel": channel, "sender": by, "subject": None,
         "text": (text or "").strip(), "received_at": clock.now().isoformat(timespec="seconds")}
    got = _take(conn, *reader(conn, pack), m, by, propose_now=not later)
    if got["outcome"] == "steward" and not later:
        _steward_work(conn)
    return {**got, "said": _said(conn, got)}


def propose_later(message_id: str, pack) -> None:
    """What `receive(later=True)` left, on its own connection after the reply: the register search's proposal for a
    note that names nothing (narrowed by the letter it names), on its question, then the steward's case for it."""
    import logging

    from ..core import db

    try:
        with db.connect() as conn:
            q = conn.execute("select q.id, q.payload, m.text from message m join review_item q on q.id = m.review_item_id "
                             "where m.id = %s and q.status = 'open'", (message_id,)).fetchone()
            if q and not (q["payload"] or {}).get("candidates"):
                pack, _ = reader(conn, pack)
                ids, phrase = propose(conn, pack, q["text"])
                if phrase:
                    ids = narrow(conn, ids, q["text"])
                    labels = {r["fuzer_id"]: r["label"] for r in conn.execute(
                        "select fuzer_id, label from entity_label where fuzer_id = any(%s)", (ids,))}
                    p = q["payload"]
                    p = {**p, "why": f"{p.get('why')}; the register search for “{phrase}” finds these",
                         "candidates": [{"fuzer_id": i, "label": labels.get(i)} for i in ids]}
                    conn.execute("update review_item set payload = %s where id = %s", (Jsonb(p), q["id"]))
            _steward_work(conn)
            conn.commit()
    except Exception as e:  # the note is kept and answered already: the steward still sees it, unproposed
        logging.getLogger(__name__).warning("proposing for message %s failed: %s", message_id, e)


def _said(conn, m: dict) -> str:
    """What became of a note, in the one line the person who sent it reads."""
    if m["outcome"] == "case":
        ids, _ = match(conn, m["refs"])
        names = [x["label"] for x in _named(conn, ids)]
        case = f"case {m['item_id']}" if m.get("item_id") else "a case"
        return f"Sent to the IOC as {case} about {', '.join(names) or ', '.join(m['refs'])}."
    if m["outcome"] == "steward" and m.get("item_id"):
        return f"Sent to the IOC as case {m['item_id']}. The data steward says which entity it is about: {m['why']}."
    if m["outcome"] == "steward":
        # the steward has it, not the IOC (tour G15)
        return f"Sent to the data steward to say which entity it is about: {m['why']}."
    if m["why"] == LOG_ONLY:
        return "Kept in the log. It says what was done and asks for nothing, so no case was opened."
    return "Kept. It asks for no work, so no case was opened."


def sync_answers(conn, by: str = SOURCE) -> dict:
    """Steward answers to message questions: an entity chosen opens the case about it, or says what a safety report's
    case, open since the message came, is about (`change_entities`: it keeps its age and whoever has it); no work
    needed leaves the message handled (a safety report's case stays the IOC's to close). Run after each answer, and after each register build. Who answered, and when, stays on the
    question (review_item), which the audit record reads."""
    out = {"case": 0, "handled": 0}
    for r in conn.execute(
            """
            select m.*, q.decision, q.decided_by from message m join review_item q on q.id = m.review_item_id
            where m.outcome = 'steward' and q.status = 'decided'
            """).fetchall():
        d = r["decision"] or {}
        value = d.get("value") if d.get("decision") == "choose" else None
        chosen = [value] if isinstance(value, str) else list(value or [])  # one entity, or several (#1382)
        if chosen and r["exception_id"]:  # a safety report: its case is the IOC's already
            if conn.execute("select 1 from exception_record where id = %s and state = 'open'",
                            (r["exception_id"],)).fetchone():
                change_entities(conn, r["exception_id"], chosen, r["decided_by"] or by)
            conn.execute("update message set outcome = 'case', refs = %s, why = %s where id = %s",
                         (chosen, f"chosen by {r['decided_by']}", r["id"]))
            out["case"] += 1
        elif chosen:
            reading = Reading("case", refs=chosen, why=f"chosen by {r['decided_by']}", chosen_by=r["decided_by"])
            ex = _raise_case(conn, dict(r), reading, r["decided_by"] or by)
            conn.execute("update message set outcome = 'case', refs = %s, why = %s, exception_id = %s where id = %s",
                         (chosen, reading.why, ex["id"], r["id"]))
            out["case"] += 1
        else:
            conn.execute("update message set outcome = 'handled', why = %s where id = %s",
                         (f"no work needed, said {r['decided_by']}", r["id"]))
            out["handled"] += 1
    return out


def answer_of(conn, review_item_id: int) -> dict:
    """What a steward's answer to a message question did, once `sync_answers` has run: the case it opened (None for
    no work) and the entities that case is about, each with its label, so the line that confirms it links both."""
    row = conn.execute("select e.item_id, e.subjects from message m join exception_record e on e.id = m.exception_id "
                       "where m.review_item_id = %s", (review_item_id,)).fetchone()
    return {"case": row["item_id"] if row else None, "about": _named(conn, list(row["subjects"] or []) if row else [])}


def _named(conn, ids: list[str]) -> list[dict]:
    """Each entity with what people call it (records.called): equipment by its tag, never "S/N 76031"."""
    from ..graph.queries.records import called

    names = called(conn, ids)
    return [{"fuzer_id": i, "label": names[i]} for i in ids]


def change_entities(conn, exception_id: int, ids: list[str], by: str) -> dict:
    """A message case matched to the wrong entity, by the reader or a steward (#1382): it is about `ids` now. The
    case keeps its history and whoever has it; the message, the event and the case all say the new entities, and the
    case's history says what it was about before. Returns the case and what it is about."""
    from ..core import events, work

    row = conn.execute("select e.id, e.item_id, e.state, e.subjects, m.id as message from exception_record e "
                       "join message m on m.exception_id = e.id where e.id = %s for update of e", (exception_id,)).fetchone()
    if row is None:
        raise MessageError(f"no message case for exception {exception_id}")
    if row["state"] != "open":
        raise MessageError(f"the case is {row['state']}: what it is about can't change now")
    from ..graph.hierarchy import work_entities

    try:
        ids = work_entities(conn, ids)
    except ValueError as e:
        raise MessageError(str(e)) from e
    before = _named(conn, list(row["subjects"] or []))
    after = _named(conn, ids)
    if set(ids) == set(row["subjects"] or []):  # the same again changes nothing: no "from X to X" (tour H, H12)
        return {"case": row["item_id"], "about": after}
    conn.execute("update exception_record set subjects = %s, unmatched = '{}', updated_at = now() where id = %s",
                 (ids, exception_id))
    conn.execute("update message set refs = %s, why = %s where id = %s", (ids, f"changed by {by}", row["message"]))
    if row["item_id"]:
        conn.execute("update work_item set subjects = %s, updated_at = now() where id = %s", (ids, row["item_id"]))
        say = lambda xs: ", ".join(x["label"] for x in xs) or "nothing"
        work.comment(conn, row["item_id"], by, f"Changed what it is about from {say(before)} to {say(after)}")
    events.publish(conn, "exception.updated", f"exception:{exception_id}",
                   {"id": exception_id, "item_id": row["item_id"], "subjects": ids, "by": by})
    return {"case": row["item_id"], "about": after}

"""Free-text messages become matched work (P2.8, #1254). The recorded Ocant messages (fakeplant/messages.py: mail, radio
calls, Teams posts and field notes) are read against Ocant's register and scored: which entity each case is about, that
the ones naming nothing for certain reach the data steward instead, and that "thanks" opens nothing. A steward's answer
makes the case; a field operator's note from the phone goes through the same reader and becomes routed work."""

from datetime import UTC, datetime

import pytest
from fastapi.testclient import TestClient

from fakeplant import messages as recorded
from fuzer.core import work
from fuzer.core.pack import load_pack
from fuzer.graph import review
from fuzer.graph.llm_links import Register
from fuzer.ops import exceptions as engine
from fuzer.ops import messages

pytestmark = pytest.mark.sequence

KNOWN_MISSES = {"MSG-0023"}  # "lift gas header" is the pack's name for GGCP's header; the call is about ST1's


def _register() -> Register:
    reg = Register()
    for key in ("20-K-2200B", "10-PT-2001", "20-PT-2001", "20-V-2001"):
        reg.known[("tag", key)] = ""
        reg.by_short.setdefault(key.split("-", 1)[1], []).append(key)
    reg.known[("area", "OCANT-72")] = ""
    return reg


def test_the_reader_needs_no_database_and_no_model():
    pack, reg = load_pack("ocant"), _register()
    assert messages.read("20-K-2200B vibration up", pack, reg).refs == ["tag:20-K-2200B"]
    assert messages.read("K-2200B vibration up", pack, reg).refs == ["tag:20-K-2200B"]  # one area has it
    short = messages.read("PT-2001 erratic", pack, reg)
    assert short.outcome == "steward" and short.candidates == ["tag:10-PT-2001", "tag:20-PT-2001"]
    assert messages.read("inlet separator carrying over", pack, reg).refs == ["tag:20-V-2001"]  # the pack's alias
    assert messages.read("20-P-9999 noisy", pack, reg).why == "“20-P-9999” is not in the register"
    assert messages.read("crane on J12 down", pack, reg).candidates == ["area:OCANT-72"]  # only a place
    assert messages.read("Thanks, received.", pack, reg).outcome == "handled"
    assert messages.read("noted", pack, reg, subject="Automatic reply: Out of office").outcome == "handled"
    # only says what was done, with nothing wrong or asked in it: a log entry, kept with what it names (#1363)
    logged = messages.read("Swapped 20-K-2200B to standby, isolated and drained.", pack, reg)
    assert (logged.outcome, logged.refs, logged.why) == ("handled", ["tag:20-K-2200B"], messages.LOG_ONLY)
    for news in ("20-K-2200B tripped, restarted and running", "Swapped 20-K-2200B, can you check the seal?",
                 "20-K-2200B isolated, gas smell at the flange"):
        assert messages.read(news, pack, reg).outcome == "case", news
    # an alias alone is 0.8 sure: a deployment that wants more asks the steward
    assert messages.read("inlet separator carrying over", pack, reg, min_confidence=0.9).outcome == "steward"


@pytest.fixture(scope="module")
def read(ocant_db):
    conn = ocant_db.conn
    assert conn.execute("select count(*) as n from source_record where source = 'messages'").fetchone()["n"] == len(
        recorded.MESSAGES)  # the export loaded with Ocant's others
    out = messages.read_new(conn, load_pack("ocant"))
    conn.commit()
    return conn, out


def _id(conn, ref: str) -> str:
    ids, _ = engine.match(conn, [ref])
    assert len(ids) == 1, ref
    return ids[0]


def test_the_recorded_ocant_messages_are_matched_and_scored(read):
    conn, out = read
    got = {r["id"]: r for r in conn.execute("select * from message where id like 'MSG-%'")}
    assert set(got) == set(recorded.ANSWERS)
    cases = [i for i, r in got.items() if r["outcome"] == "case"]
    right = [i for i in cases if recorded.ANSWERS[i][0] == "case"
             and _id(conn, got[i]["refs"][0]) == _id(conn, recorded.ANSWERS[i][1])]
    assert set(cases) - set(right) == KNOWN_MISSES
    assert (len(right), len(cases)) == (10, 11)  # precision 10/11 = 0.91, as docs/eval-results.md records
    wanted = {i for i, a in recorded.ANSWERS.items() if a[0] == "case"}
    assert set(right) == wanted - KNOWN_MISSES  # recall 10/11 too
    for kind in ("steward", "handled"):
        assert {i for i, r in got.items() if r["outcome"] == kind} == {
            i for i, a in recorded.ANSWERS.items() if a[0] == kind}
    assert out == {"case": 11, "steward": 8, "handled": 4, "refused": 0}


def test_a_case_shows_the_message_as_its_source(read):
    conn, _ = read
    from fuzer.ops import worklist

    ex = conn.execute("select * from exception_record where type = 'message_report' and key = 'MSG-0002'").fetchone()
    assert ex["source"] == "messages" and ex["subjects"] == [_id(conn, "tag:10-P-1001B")]
    assert ex["item_id"]  # routed: a case in the ops lead's queue, or the open case about the pump it joined
    m = ex["evidence"]["message"]
    assert (m["channel_label"], m["sender"]) == ("Radio call", "PP CRO") and m["text"].startswith("Field op reports")
    labels = {i["label"]: i["value"] for i in ex["evidence"]["finding"]["items"]}
    assert labels["Channel"] == "Radio call" and labels["From"] == "PP CRO" and "10-P-1001B" in labels["Matched by"]
    rows = worklist.rows(conn, kind="message_report")["rows"]
    row = next(r for r in rows if r["key"] == "MSG-0002" or any(j["key"] == "MSG-0002" for j in r.get("joined") or []))
    assert row["kind_label"] == "Reported in a message" or row["joined"]


def test_a_case_is_titled_by_a_short_summary_of_its_message():
    assert messages.title("Morning IOC, 20-K-2200B vibration has crept up since the night shift, about 6 mm/s on the "
                          "local gauge now. Can someone have it looked at before it trips again?") == \
        "20-K-2200B vibration has crept up since the night shift"
    assert messages.title("Swapped 10-P-1001A to 10-P-1001C for the seal job, A is isolated and drained.") == \
        "Swapped 10-P-1001A to 10-P-1001C for the seal job"
    assert messages.title("pump B noisy") == "Pump B noisy"


def test_a_message_opens_its_own_case_and_never_joins_an_older_one(read):
    """A field note about a machine with a case open on it already (a trip two days ago) is its own case, titled by
    what it says, not a second report under the trip's title (#1363, tour N1)."""
    conn, _ = read
    pack = load_pack("ocant")
    first = messages.receive(conn, pack, "femi", "20-K-2300A tripped on high discharge temp, restarted, running")
    then = messages.receive(conn, pack, "femi", "20-K-2300A lube oil pressure dropping, 28 psig, was 35")
    assert first["outcome"] == then["outcome"] == "case" and first["item_id"] and then["item_id"]
    assert then["item_id"] != first["item_id"]
    ex = conn.execute("select * from exception_record where id = %s", (then["exception_id"],)).fetchone()
    assert ex["joined_to"] is None and ex["title"] == "20-K-2300A lube oil pressure dropping, 28 psig, was 35"
    assert conn.execute("select title from work_item where id = %s", (then["item_id"],)).fetchone()["title"] == ex["title"]
    assert then["said"] == f"Sent to the IOC as case {then['item_id']} about 20-K-2300A."  # the phone links it
    conn.rollback()


def test_a_message_case_closes_as_log_only_and_no_other_case_does(read):
    conn, _ = read
    from fuzer.ops import disposition

    pack = load_pack("ocant")
    note = messages.receive(conn, pack, "femi", "Put 20-K-2300A on load, running fine")
    assert note["outcome"] == "case"  # nothing in the reader says it is only news: the IOC closes it as log only
    form = disposition.form(conn, pack, note["item_id"])
    assert form["message"] and form["vocabulary"]["dispositions"]["log_only"] == "Log only, no action"
    row = disposition.record(conn, pack, note["item_id"], "ana", "log_only")
    assert row["disposition"] == "log_only" and row["recheck_at"] is None
    other = conn.execute("select item_id from exception_record where type <> 'message_report' and item_id is not null "
                         "and state = 'open' limit 1").fetchone()["item_id"]
    assert not disposition.form(conn, pack, other)["message"]
    with pytest.raises(ValueError, match="log only is for a message"):
        disposition.record(conn, pack, other, "ana", "log_only")
    conn.rollback()


def test_noise_opens_nothing_and_reading_again_reads_nothing_new(read):
    conn, _ = read
    for i in ("MSG-0010", "MSG-0013", "MSG-0019", "MSG-0021"):
        m = conn.execute("select * from message where id = %s", (i,)).fetchone()
        assert m["outcome"] == "handled" and m["exception_id"] is None and m["review_item_id"] is None
        assert not conn.execute("select 1 from exception_record where key = %s", (i,)).fetchone()
    assert messages.read_new(conn, load_pack("ocant")) == {"case": 0, "steward": 0, "handled": 0, "refused": 0}
    conn.commit()


def test_a_steward_question_carries_the_message_and_its_answer_makes_the_case(read):
    conn, _ = read
    q = conn.execute("select * from review_item where kind = 'message' and subject = 'MSG-0007'").fetchone()
    assert q["payload"]["message"]["text"].startswith("PT-2001") and len(q["payload"]["candidates"]) == 5
    work = conn.execute("select * from exception_record where type = 'message_to_match' and key = 'message:MSG-0007' "
                        "and state = 'open'").fetchone()
    assert work and work["title"] == messages.title(q["payload"]["message"]["text"])  # what was said (tour F, C8)

    chosen = _id(conn, "tag:30-PT-2001")  # the ST1 CRO called it: ST1's separator
    review.decide(conn, q["id"], "choose", chosen, "ana")
    with pytest.raises(review.ReviewError):
        review.decide(conn, conn.execute("select id from review_item where kind = 'message' and subject = 'MSG-0016'")
                      .fetchone()["id"], "accept", None, "ana")
    noise = conn.execute("select id from review_item where kind = 'message' and subject = 'MSG-0017'").fetchone()["id"]
    review.decide(conn, noise, "reject", None, "ana")
    assert messages.sync_answers(conn) == {"case": 1, "handled": 1}
    conn.commit()
    m = conn.execute("select * from message where id = 'MSG-0007'").fetchone()
    assert m["outcome"] == "case" and m["refs"] == [chosen] and m["why"] == "chosen by ana"
    ex = conn.execute("select * from exception_record where id = %s", (m["exception_id"],)).fetchone()
    assert ex["type"] == "message_report" and ex["subjects"] == [chosen] and ex["item_id"] and ex["joined_to"] is None
    answer = messages.answer_of(conn, q["id"])  # the steward's confirmation links the case and the tag (#1382)
    assert answer["case"] == ex["item_id"] and answer["about"] == [{"fuzer_id": chosen, "label": "30-PT-2001"}]
    # who chose it is kept as their actor, for the page to name (#1383): never "Matched by chosen by user:demo"
    items = {i["label"]: i["value"] for i in ex["evidence"]["finding"]["items"]}
    assert items["Chosen by"] == "ana" and "Matched by" not in items
    asked = conn.execute("select x.state, x.subjects, w.subjects as case_subjects from exception_record x "
                         "join work_item w on w.id = x.item_id where x.type = 'message_to_match' and x.key = "
                         "'message:MSG-0007'").fetchone()
    assert asked["state"] == "cleared"  # the steward's case closed
    # about the entity chosen, not the five candidates it asked about (tour I, H12)
    assert asked["subjects"] == [chosen] and asked["case_subjects"] == [chosen], asked
    assert conn.execute("select outcome from message where id = 'MSG-0017'").fetchone()["outcome"] == "handled"
    # each steward case closes as what the answer was (tour D11): a choice "Matched", no work "No work needed"
    closed = {r["key"]: r["disposition"] for r in conn.execute(
        "select x.key, d.disposition from exception_record x join case_disposition d on d.item_id = x.item_id "
        "where x.type = 'message_to_match' and x.key in ('message:MSG-0007', 'message:MSG-0017')")}
    assert closed == {"message:MSG-0007": "matched", "message:MSG-0017": "no_work"}, closed


def test_each_message_on_all_work_shows_its_source_and_state(read):
    """A message's case and its question for the steward are rows on All work with the message as their source (its
    channel and sender) and where each stands: a case to dispatch, a question with the steward, an answered one
    closed. A message that asked for nothing is kept as handled, with no row."""
    conn, _ = read
    from fuzer.ops import worklist

    rows = {r["key"]: r for r in worklist.rows(conn, state="all", source="messages", limit=10000)["rows"]}
    case, asked, answered = rows["MSG-0002"], rows["message:MSG-0020"], rows["message:MSG-0007"]
    for r in (case, asked, answered):
        m = r["evidence"]["message"]
        assert r["source"] == "messages" and m["channel_label"] and m["sender"], r["key"]
    assert (case["kind"], case["state"], case["stage"]) == ("message_report", "open", "dispatch")
    assert (asked["kind"], asked["state"], asked["queue"]) == ("message_to_match", "open", "data_steward")
    assert asked["evidence"]["message"]["id"] == "MSG-0020"
    assert (answered["state"], answered["stage"]) == ("closed", "closed")
    assert not {"MSG-0010", "MSG-0013", "MSG-0019", "MSG-0021"} & set(rows)  # handled: kept, with no case


def test_a_message_is_matched_only_to_what_work_can_be_about(read):
    """The steward's choices for a message are the entities work can be about, each with its kind, description and
    place; a log entry or a work order is refused on the server (#1368, tour N9: a log entry was accepted as the
    asset)."""
    conn, _ = read
    from fuzer import api
    from fuzer.graph import queries
    from fuzer.graph.hierarchy import WORK_KINDS

    qid = conn.execute("select id from review_item where kind = 'message' and subject = 'MSG-0020'").fetchone()["id"]
    [item] = queries.reviews(conn, kind="message", item=qid)
    cands = item["payload"]["candidates"]
    assert len(cands) == 5 and item["payload"]["kinds"] == list(WORK_KINDS)
    assert all(c["kind"] == "tag" and c["label"].endswith("V-2002") and c["parent_label"] for c in cands), cands
    assert len({c["parent_label"] for c in cands}) == 5  # five areas: the place tells them apart
    place = conn.execute("select id from review_item where kind = 'message' and subject = 'MSG-0009'").fetchone()["id"]
    assert queries.reviews(conn, kind="message", item=place)[0]["payload"]["candidates"] == []  # an area is no asset
    record = conn.execute("select fuzer_id, kind from entity where kind <> all(%s) and kind not in ('area', 'facility') "
                          "and merged_into is null and retired_at is null order by kind limit 1",
                          (list(WORK_KINDS),)).fetchone()
    with pytest.raises(review.ReviewError, match=f"not a {record['kind'].replace('_', ' ')}"):
        review.decide(conn, qid, "choose", record["fuzer_id"], "ana")
    conn.rollback()
    with TestClient(api.app) as client:
        r = client.post(f"/review/{qid}", json={"decision": "choose", "value": record["fuzer_id"], "by": "ana"})
        assert r.status_code == 400 and "work is about a" in r.text
    assert conn.execute("select status from review_item where id = %s", (qid,)).fetchone()["status"] == "open"


def test_a_field_operators_note_from_the_phone_becomes_routed_work(read):
    conn, _ = read
    from fuzer import api

    with TestClient(api.app) as client:
        r = client.post("/messages", json={"by": "femi", "text": "20-K-2100C seal gas vent flow high, smells of gas"})
        assert r.status_code == 200, r.text
        note = r.json()
        assert note["outcome"] == "case" and note["channel"] == "phone" and note["sender"] == "femi"
        assert note["said"] == f"Sent to the IOC as case {note['item_id']} about 20-K-2100C.", note["said"]
        vague = client.post("/messages", json={"by": "femi", "text": "Something rattling near the stairs"}).json()
        assert vague["outcome"] == "steward" and vague["review_item_id"]
        # the steward has it, not the IOC (tour G15)
        assert vague["said"].startswith("Sent to the data steward to say which entity it is about: "), vague["said"]
        assert client.post("/messages", json={"by": "femi", "text": "   "}).status_code == 400
    ex = conn.execute("select * from exception_record where id = %s", (note["exception_id"],)).fetchone()
    assert ex["subjects"] == [_id(conn, "tag:20-K-2100C")] and ex["item_id"]
    assert ex["evidence"]["message"]["channel_label"] == "Field note"
    # tour E (C8): the steward's question names who sent it, never "Field note from user:demo"
    demo = messages.receive(conn, load_pack("ocant"), "user:demo", "Something dripping by the stairs")
    asked = conn.execute("select * from exception_record where type = 'message_to_match' and key = %s",
                         (f"message:{demo['id']}",)).fetchone()
    # tour F (C8): its title is what was said; who sent it is on its card, never "Which entity is this about? ..."
    assert asked["title"] == "Something dripping by the stairs", asked["title"]
    conn.rollback()


def test_the_reader_eval_scores_what_docs_eval_results_records(read, ocant_db):
    """`fuzer eval --messages`: the same reading, scored against the answer key the generator wrote, and the run
    recorded in evals/runs/ (docs/eval-results.md) is what the reader does now."""
    from fuzer.evals import message_eval, runs

    conn, _ = read
    res = message_eval.run(conn, load_pack("ocant"), "ocant", ocant_db.data)
    assert res["passes"] and (res["right"], res["cases"], res["precision"]) == (10, 11, 0.909)
    assert res["wrong"] == ["MSG-0023: case tag:20-PT-3003, not case tag:30-PT-3003"]
    assert res["to_steward"] == res["noise_handled"] == 1.0
    [last] = [r for r in runs.load() if r["kind"] == "messages" and r["bundle"] == "ocant"][-1:]
    assert {k: last[k] for k in runs.MESSAGES} == {k: res[k] for k in runs.MESSAGES}


def test_a_wrong_match_is_changed_on_the_message_case(read):
    """#1382 (tour C6): a message matched to the wrong entity couldn't be redone; "Correct it" changed only the
    close-out reason. Change the entities on the case: the event, the case and the message say the new ones, the
    history says the old, and a record or an unknown case is refused."""
    conn, _ = read
    from fuzer import api

    with TestClient(api.app) as client:
        note = client.post("/messages", json={"by": "femi", "text": "20-K-2100C seal oil pot level low"}).json()
        right = [_id(conn, "tag:20-K-2100B"), _id(conn, "tag:20-K-2100A")]
        r = client.post(f"/exceptions/{note['exception_id']}/message/entities", json={"by": "ana", "fuzer_ids": right})
        assert r.status_code == 200, r.text
        out = r.json()
        # the case as it now stands comes with the answer, so the page names the new entities at once (#1403)
        assert out.pop("item")["subjects"] == right
        assert out == {"case": note["item_id"], "about": [{"fuzer_id": right[0], "label": "20-K-2100B"},
                                                          {"fuzer_id": right[1], "label": "20-K-2100A"}]}
        record = conn.execute("select fuzer_id from entity where kind = 'work_order' limit 1").fetchone()
        if record:
            bad = client.post(f"/exceptions/{note['exception_id']}/message/entities",
                              json={"by": "ana", "fuzer_ids": [record["fuzer_id"]]})
            assert bad.status_code == 400 and "work is about a" in bad.text
        assert client.post("/exceptions/999999/message/entities",
                           json={"by": "ana", "fuzer_ids": right}).status_code == 404
    ex = conn.execute("select subjects from exception_record where id = %s", (note["exception_id"],)).fetchone()
    assert ex["subjects"] == right
    case = conn.execute("select subjects from work_item where id = %s", (note["item_id"],)).fetchone()
    assert case["subjects"] == right
    said = [r["t"] for r in conn.execute("select data->>'text' as t from work_event where item_id = %s and kind = "
                                         "'commented'", (note["item_id"],))]
    assert "Changed what it is about from 20-K-2100C to 20-K-2100B, 20-K-2100A" in said, said
    m = conn.execute("select refs, why from message where exception_id = %s", (note["exception_id"],)).fetchone()
    assert (m["refs"], m["why"]) == (right, "changed by ana")
    conn.rollback()


def test_a_steward_can_say_a_message_is_about_several_entities(read):
    """#1382 (tour C9): "It applies to all three gas turbine drivers" could be matched to only one."""
    conn, _ = read
    qid = conn.execute("select id from review_item where kind = 'message' and status = 'open' "
                       "order by id limit 1").fetchone()["id"]
    three = [_id(conn, f"tag:20-GT-2000{x}") for x in "ABC"]
    review.decide(conn, qid, "choose", three, "ana")
    messages.sync_answers(conn)
    answer = messages.answer_of(conn, qid)
    assert answer["case"] and [a["label"] for a in answer["about"]] == ["20-GT-2000A", "20-GT-2000B", "20-GT-2000C"]
    conn.rollback()


def test_the_picker_search_counts_what_it_does_not_show_and_takes_a_trailing_hyphen(read):
    """#1382 (tour C9): "20-P-" found nothing while "20-P" worked, and the picker stopped at 12 with no "more"."""
    conn, _ = read
    from fuzer.graph import queries

    pack = load_pack("ocant")
    typed = queries.search(conn, pack, "20-P-", "tag,equipment", 12, total=True)
    bare = queries.search(conn, pack, "20-P", "tag,equipment", 12, total=True)
    assert typed == bare and len(bare["hits"]) == 12 and bare["total"] > 12
    assert queries.search(conn, pack, "-", None, 5)  # nothing but a separator is still a search


def test_the_picker_lists_each_thing_once(read):
    """Tour E (C9): one vessel was listed three ways in Change the entity: its tag, the equipment installed at it, and
    a second system's record of that equipment the matcher left for a steward. What work can be about lists it once."""
    conn, _ = read
    from fuzer.graph import queries

    pack = load_pack("ocant")
    every = queries.search(conn, pack, "suction scrubber", "tag,equipment", 500)
    once = queries.search(conn, pack, "suction scrubber", "work", 500)
    ids = {h["fuzer_id"] for h in once}
    installed = conn.execute("select src, dst from edge where rel = 'installed_at' and valid_to is null "
                             "and src = any(%s) and dst = any(%s)",
                             ([h["fuzer_id"] for h in every], [h["fuzer_id"] for h in every])).fetchall()
    assert installed, "the register has a scrubber listed as its tag and as its equipment"
    assert not any(r["src"] in ids and r["dst"] in ids for r in installed)
    for r in installed:  # one of the two stays
        assert r["src"] in ids or r["dst"] in ids
    assert len(once) < len(every)
    paired = conn.execute(
        """
        select array_agg(distinct c.fuzer_id) as ids from review_item i
        cross join lateral unnest(string_to_array(i.subject, '|')) r
        join crosswalk c on c.source || ':' || c.record_type || ':' || c.source_key = r
        where i.kind = 'match' and i.status = 'open' group by i.id
        """).fetchall()
    assert not any(len(set(p["ids"]) & ids) > 1 for p in paired)
    counted = queries.search(conn, pack, "suction scrubber", "work", 12, total=True)
    assert counted["total"] == len(once) and counted["hits"] == once[:12]


def test_the_picker_lists_a_pump_once_as_its_tag(read):
    """Tour F (C9): "Oil Export Pump" listed pump C twice, as "S/N 69001 · Equipment" (the scrapped pump JDE still
    lists) and as the equipment installed at 10-P-1001C, while a vessel came as its tag. What work can be about is in
    the plant, each thing once, by the tag it is installed at."""
    conn, _ = read
    from fuzer.graph import queries

    pack = load_pack("ocant")
    hits = queries.search(conn, pack, "Oil Export Pump", "work", 12)
    labels = [h["label"] for h in hits]
    assert {"10-P-1001A", "10-P-1001B", "10-P-1001C"} <= set(labels), labels
    assert not [h for h in hits if h["kind"] == "equipment"], hits  # each installed pump is its tag
    assert "S/N 69001" not in labels and len(labels) == len(set(labels)), labels
    assert queries.search(conn, pack, "10-P-1001C", "work", 12)[0]["kind"] == "tag"
    # the plain search still finds the scrapped pump: only the picker for work leaves it out
    assert "S/N 69001" in [h["label"] for h in queries.search(conn, pack, "Oil Export Pump", "equipment", 50)]


def test_no_work_needed_closes_its_case_at_once_and_says_so(read):
    """Tour F7: No work needed took 4 to 6 s and the case still said Open, with the data steward queue, until a reload.
    The answer closes its own case without refreshing every other question, and answers with the case as it stands."""
    conn, _ = read
    from fuzer import api

    demo = messages.receive(conn, load_pack("ocant"), "user:demo", "Something squeaking by the laydown area")
    conn.commit()
    qid = demo["review_item_id"]
    case = conn.execute("select item_id from exception_record where type = 'message_to_match' and key = %s",
                        (f"message:{demo['id']}",)).fetchone()["item_id"]
    others = conn.execute("select id, updated_at from exception_record where type = 'message_to_match' and state = "
                          "'open' and item_id <> %s", (case,)).fetchall()
    with TestClient(api.app) as client:
        r = client.post(f"/review/{qid}", json={"decision": "reject", "by": "ana"})
        assert r.status_code == 200, r.text
        item = r.json()["item"]
    assert item["id"] == case and item["state"] == "done" and item["closed_at"], item
    assert conn.execute("select disposition from case_disposition where item_id = %s",
                        (case,)).fetchone()["disposition"] == "no_work"
    # the other open questions were not touched by this answer
    for o in others:
        assert conn.execute("select updated_at from exception_record where id = %s",
                            (o["id"],)).fetchone()["updated_at"] == o["updated_at"]
    conn.rollback()


def test_a_steward_choice_kept_before_it_was_a_fact_reads_as_one(read):
    """Tour D8: cases a steward placed before #1383 kept "Matched by: chosen by user:demo", printed on the page as
    "Matched by chosen by user:demo". The schema rewrites them to the "Chosen by" fact every new case carries."""
    from psycopg.types.json import Jsonb

    from fuzer.resources import PACKAGE

    conn, _ = read
    evidence = {"finding": {"v": 1, "origin": "external", "detector": "messages.reader", "items": [
        {"kind": "text", "label": "Message", "value": "Anyone know why train C tripped last night?"},
        {"kind": "text", "label": "Matched by", "value": "chosen by user:demo"}]}}
    ex = conn.execute("insert into exception_record (type, key, title, source, evidence) values "
                      "('message_report', 'MSG-legacy', 'Train C', 'messages', %s) returning id", (Jsonb(evidence),)
                      ).fetchone()["id"]
    sql = (PACKAGE / "ops" / "schema.sql").read_text()
    start = sql.index("update exception_record e set evidence")
    conn.execute(sql[start:sql.index(";", start) + 1])
    items = conn.execute("select evidence from exception_record where id = %s", (ex,)).fetchone()["evidence"]
    assert items["finding"]["items"][1] == {"kind": "text", "label": "Chosen by", "value": "user:demo"}
    assert items["finding"]["items"][0]["label"] == "Message"
    conn.rollback()


def test_what_a_message_case_is_about_reads_equipment_by_its_tag(read):
    """Tour D8: changing a case to three machines wrote "S/N 76031, S/N 80853, S/N 85143" on its history."""
    conn, _ = read
    from fuzer import api

    machines = [r["src"] for r in conn.execute(
        "select x.src from edge x join entity e on e.fuzer_id = x.src join entity_label t on t.fuzer_id = x.dst "
        "where x.rel = 'installed_at' and x.valid_to is null and e.kind = 'equipment' and t.label like '20-GT-2000%%' "
        "order by t.label limit 3")]
    assert machines
    with TestClient(api.app) as client:
        note = client.post("/messages", json={"by": "femi", "text": "20-K-2100C seal oil pot level low"}).json()
        r = client.post(f"/exceptions/{note['exception_id']}/message/entities", json={"by": "ana", "fuzer_ids": machines})
        assert r.status_code == 200, r.text
    about = [a["label"] for a in r.json()["about"]]
    assert all(a.startswith("20-GT-2000") and "S/N" not in a for a in about), about
    said = [x["t"] for x in conn.execute("select data->>'text' as t from work_event where item_id = %s and kind = "
                                         "'commented'", (note["item_id"],))]
    assert any("20-GT-2000" in t for t in said) and not any("S/N" in t for t in said), said
    conn.rollback()


def test_a_safety_report_with_no_tag_reaches_the_ioc_at_once_and_keeps_its_age(read):
    """#1408 (tour F1): "Test separator area smells of gas near the drain" named no tag, waited four hours in the
    steward's queue unseen by the IOC, and its case read "3m" once matched. A safety report is a case at To dispatch
    at once, about nothing yet; the steward's answer says what that same case is about."""
    conn, _ = read
    from fuzer.ops import worklist

    pack, reg = load_pack("ocant"), _register()
    assert messages.safety("Test separator area smells of gas near the drain") == "smells of gas"
    assert messages.safety("Something rattling near the stairs") is None
    assert messages.safety("Lift gas header pressure dropping on GGCP") is None  # gas the product, not a report
    assert messages.read("Test separator area smells of gas near the drain", pack, reg).outcome == "steward"

    note = messages.receive(conn, pack, "femi", "Test separator area smells of gas near the drain, nothing on the "
                                                "detectors.")
    assert note["outcome"] == "steward" and note["review_item_id"] and note["item_id"] and note["exception_id"]
    assert note["said"].startswith(f"Sent to the IOC as case {note['item_id']}. The data steward says"), note["said"]
    ex = conn.execute("select * from exception_record where id = %s", (note["exception_id"],)).fetchone()
    assert ex["type"] == "message_report" and ex["subjects"] == [] and ex["state"] == "open"
    assert ex["title"] == "Test separator area smells of gas near the drain"
    waiting = worklist.rows(conn, kind="message_report", stage="dispatch")["rows"]
    assert any(r["item_id"] == note["item_id"] for r in waiting)  # on the ops lead's My work, To dispatch
    from fuzer.ops import options

    offered = options.for_case(conn, note["item_id"])  # the IOC can send it before anyone says where it is
    assert offered["applies"] and offered["recommended"] == "dispatch", offered.get("why_not")
    shelve = next(o for o in offered["options"] if o["key"] == "shelve")
    assert shelve["available"] is False and shelve["unavailable"] == "a safety report can't be shelved"
    opened = conn.execute("select created_at from work_item where id = %s", (note["item_id"],)).fetchone()["created_at"]
    # tour G6: a gas smell is High and due within the hour, not "due in 8 h" with no priority, and sent to the field it
    # stays due within the hour, so nobody taking it escalates it
    case = conn.execute("select priority, due from work_item where id = %s", (note["item_id"],)).fetchone()
    assert case["priority"] == messages.HAZARD_PRIORITY, case
    assert case["due"] <= datetime.now(UTC) + messages.HAZARD_DUE, case
    # and it leads the IOC's My work while undispatched, the To dispatch list's row, not only a count behind the chip
    from fuzer.workflow import engine as flow

    flow.set_person(conn, "ivy", ["ops_lead"])
    waiting = worklist.figures(conn, "ivy")["waiting_on_you"]
    pinned = waiting["first"]
    hazards = [r["item_id"] for r in pinned if messages.hazard(conn, conn.execute(
        "select id from exception_record where item_id = %s", (r["item_id"],)).fetchone()["id"])]
    assert note["item_id"] in hazards and [r["item_id"] for r in pinned[:len(hazards)]] == hazards  # hazards lead
    row = next(r for r in pinned if r["item_id"] == note["item_id"])
    assert row["title"] == ex["title"] and row["priority"] == messages.HAZARD_PRIORITY
    cased = worklist.rows(conn, stage="dispatch", limit=100000)["rows"]
    assert len(pinned) == sum(1 for r in cased if r.get("item_id"))  # every case To dispatch counts is listed (H8)
    options.choose(conn, note["exception_id"], "riley", "dispatch")
    pinned = worklist.figures(conn, "ivy")["waiting_on_you"]["first"]
    assert note["item_id"] not in [r["item_id"] for r in pinned]  # sent: off the top, on its way
    sent = conn.execute("select due, role from work_item where id = %s", (note["item_id"],)).fetchone()
    assert sent["role"] == "operator" and sent["due"] <= datetime.now(UTC) + messages.HAZARD_DUE, sent

    vessel = _id(conn, "tag:10-V-2003")
    review.decide(conn, note["review_item_id"], "choose", vessel, "ana")
    assert messages.sync_answers(conn)["case"] >= 1
    m = conn.execute("select * from message where id = %s", (note["id"],)).fetchone()
    assert (m["outcome"], m["refs"], m["exception_id"]) == ("case", [vessel], note["exception_id"])
    case = conn.execute("select subjects, created_at from work_item where id = %s", (note["item_id"],)).fetchone()
    assert case["subjects"] == [vessel] and case["created_at"] == opened  # the same case, as old as the message
    assert conn.execute("select count(*) as n from exception_record where type = 'message_report' and key = %s",
                        (note["id"],)).fetchone()["n"] == 1
    assert messages.answer_of(conn, note["review_item_id"])["case"] == note["item_id"]
    conn.rollback()


def test_a_gas_smell_is_due_an_hour_from_its_report_at_every_step_and_escalates_once_it_passes(read):
    """Tour H3 (G6): the hour restarted at every step (9:03 reported, 9:10 at dispatch, 9:56 at take), back from the
    field the IOC got 8 h, and tour G's gas smells sat untaken in the operator queue 4.5 h, "due in 4 h", with nothing
    escalating and nowhere near the top of the ops lead's My work."""
    conn, _ = read
    from datetime import timedelta

    from fuzer.ops import options, worklist
    from fuzer.workflow import engine as flow

    flow.set_person(conn, "ivy", ["ops_lead"])
    flow.set_person(conn, "femi", ["operator"])
    pack = load_pack("ocant")
    note = messages.receive(conn, pack, "femi", "Strong smell of gas near the glycol regeneration skid, east side")
    eid, item = note["exception_id"], note["item_id"]
    hour = messages.deadline(conn, eid)
    first_seen = conn.execute("select first_seen from exception_record where id = %s", (eid,)).fetchone()["first_seen"]
    assert hour == first_seen + messages.HAZARD_DUE

    def due() -> set:
        return {r["due_at"] for r in conn.execute("select due_at from work_token where item_id = %s and state = "
                                                   "'waiting' and kind = 'user'", (item,))} or {
            conn.execute("select due from work_item where id = %s", (item,)).fetchone()["due"]}

    assert due() == {hour}  # reported
    # the Options say so: done by the hour, and the risk of waiting high, not "Risk medium, Done by 12:04 PM" (H13)
    offered = options.for_exception(conn, eid)
    d = next(o for o in offered["options"] if o["key"] == "dispatch")
    assert datetime.fromisoformat(d["by"]) <= hour and d["risk"]["level"] == "High", d
    assert d["ask"] == messages.text_of(conn, eid)  # the form starts with what was reported (H13)
    options.choose(conn, eid, "ivy", "dispatch")
    assert due() == {hour}  # dispatched to the operator queue
    engine.dispatch(conn, eid, "femi", "femi", "taken from the queue")
    assert due() == {hour}  # taken
    engine.report(conn, eid, "femi", "on_site")
    engine.report(conn, eid, "femi", "done", "No gas on the detector, a loose flange tightened")
    assert conn.execute("select role from work_token where item_id = %s and state = 'waiting' and kind = 'user'",
                        (item,)).fetchone()["role"] == "ops_lead"
    assert due() == {hour}  # back with the IOC: still the report's hour, not 8 h

    # one reported before this rule (tour G's 1678, 1681): untaken in the operator queue, due 4 h on, 2 h after its
    # report. The work tick holds it to its hour and escalates it, and it leads the ops lead's My work
    old = messages.receive(conn, pack, "femi", "Gas smell at the produced water drain pit on the cellar deck")
    options.choose(conn, old["exception_id"], "ivy", "dispatch")
    conn.execute("update exception_record set first_seen = now() - interval '2 hours' where id = %s",
                 (old["exception_id"],))
    conn.execute("update work_token set due_at = now() + interval '4 hours' where item_id = %s and state = 'waiting'",
                 (old["item_id"],))
    # tour I, H3: tour G's 1678 never got High
    conn.execute("update work_item set priority = null where id = %s", (old["item_id"],))
    conn.commit()
    assert messages.hold_hours(conn) >= 1
    assert conn.execute("select priority from work_item where id = %s", (old["item_id"],)).fetchone()["priority"] \
        == messages.HAZARD_PRIORITY
    assert messages.hold_hours(conn) == 0  # held once: nothing moves again
    flow.tick(conn)
    step = conn.execute("select role, due_at, escalated_at from work_token where item_id = %s and state = 'waiting' "
                        "and kind = 'user'", (old["item_id"],)).fetchone()
    assert step["role"] == "operator" and step["escalated_at"] is not None, step  # escalated, still the field's
    assert step["due_at"] <= datetime.now(UTC) - timedelta(minutes=59)
    # the history names the deadline missed and Fuzer, not the role's 8 h and "messages" (tour I, I2)
    up = conn.execute("select data from work_event where item_id = %s and kind = 'escalated' order by id desc limit 1",
                      (old["item_id"],)).fetchone()["data"]
    assert up["due_why"] == messages.HAZARD_REASON and "within" not in up["why"], up
    assert messages.HAZARD_REASON in up["why"]
    actors = {r["actor"] for r in conn.execute("select actor from work_event where item_id = %s and kind = "
                                                "'item_changed'", (old["item_id"],))}
    assert actors == {"system"}, actors
    # tour I, H3: in the operator queue it leads, marked High, over a process upset ranked higher by its value
    upset = engine.raise_(conn, "machine_trip", "H3 upset", "Step change on 20-GT-2000A", "agent:sre",
                          refs=["tag:20-GT-2000A"], priority=50000.0, role="operator")
    conn.commit()
    queued = [j for j in engine.field_jobs(conn, "femi", brief=True) if j["queued"]]
    assert queued[0]["item_id"] == old["item_id"] and queued[0]["priority"] == messages.HAZARD_PRIORITY, queued[:2]
    assert upset["item_id"] in {j["item_id"] for j in queued}
    work.cancel_case(conn, upset["item_id"], "ivy", "test over")
    conn.execute("update exception_record set state = 'closed' where id = %s", (upset["id"],))
    waiting = worklist.figures(conn, "ivy")["waiting_on_you"]
    first = [r["item_id"] for r in waiting["first"]]
    assert old["item_id"] in first, first
    assert waiting["total"] == waiting["to_dispatch"] + waiting["my_work"]
    assert waiting["my_work"] >= waiting["assigned"] + waiting["unclaimed"] + 1
    for n in (note, old):  # closed again, so no later test counts them
        work.cancel_case(conn, n["item_id"], "ivy", "test over")
        conn.execute("update exception_record set state = 'closed' where id = %s", (n["exception_id"],))
    conn.commit()


def test_the_picker_reads_a_name_written_either_way(read):
    """Tour G (G16): the steward searched "first stage" and "knock out" and found nothing: the register writes
    "1st Stage" and "Knock-out"."""
    conn, _ = read
    from fuzer.graph import queries

    pack = load_pack("ocant")
    said = lambda h: f"{h['label']} {h.get('description') or ''}".lower()
    first = queries.search(conn, pack, "first stage scrubber", None, 20)
    assert first and all("1st stage" in said(h) or "first stage" in said(h) for h in first), first
    assert {h["fuzer_id"] for h in first} == {h["fuzer_id"] for h in queries.search(conn, pack, "1st stage scrubber",
                                                                                     None, 20)}
    knock = queries.search(conn, pack, "knock out", None, 20)
    assert any("knock-out" in said(h) for h in knock), knock


def test_a_safety_report_matched_to_nothing_says_nothing_of_how_and_a_leak_inside_a_machine_is_not_one(read):
    """Tour G (C8, F3): a gas smell naming no tag read "Matched by not yet, names no tag, well or alias in the
    register" on its case; and machine health on a compressor's leaking cylinder valve read as a safety report, so its
    Options never offered the brief's Keep on watch."""
    conn, _ = read
    pack = load_pack("ocant")
    note = messages.receive(conn, pack, "femi", "Smell of gas by the produced water drain pit on the cellar deck")
    items = conn.execute("select evidence->'finding'->'items' as i from exception_record where id = %s",
                         (note["exception_id"],)).fetchone()["i"]
    assert not any(i["label"] == "Matched by" for i in items), items
    assert messages.safety("G1-K-7001 to watch: a leaking cylinder valve") is None
    assert messages.safety("Discharge valve leaking by on the standby pump") is None
    assert messages.safety("Oil leak at the pump's drain plug") == "leak"
    conn.rollback()


def test_a_message_closed_as_a_duplicate_shows_on_the_case_it_duplicates(read):
    """Tour G (F9 still there): gas smell 1716, closed as a duplicate of gas smell 1681 once 1681 was sent to a person,
    left nothing on 1681. The original's history carries the duplicate's words and its number."""
    conn, _ = read
    from fuzer.ops import disposition, options
    from fuzer.workflow import engine as flow

    pack = load_pack("ocant")
    flow.set_person(conn, "riley", ["ops_lead"])
    flow.set_person(conn, "sam", ["operator"])
    first = messages.receive(conn, pack, "femi", "Strong gas smell by the 10-V-2003 drain")
    options.choose(conn, first["exception_id"], "riley", "dispatch", to="sam")
    again = messages.receive(conn, pack, "kai", "Smells of gas down by the test separator")
    assert disposition.form(conn, pack, again["item_id"])["message"]
    disposition.record(conn, pack, again["item_id"], "riley", "duplicate", duplicate_of=first["item_id"])
    said = [e["data"]["text"] for e in conn.execute(
        "select data from work_event where item_id = %s and kind = 'commented'", (first["item_id"],))]
    assert f"Also reported in case {again['item_id']}, closed as a duplicate of this one: Smells of gas down by the " \
           "test separator" in said, said
    conn.rollback()


def test_tour_h_the_steward_sees_a_proposal_the_ioc_case_and_no_change_to_the_same_entity(read):
    """Tour H (H12): re-picking the entity a case is already about logged "Changed what it is about from 20-LT-2101A to
    20-LT-2101A"; a vague note got no proposal, only "names no tag, well or alias"; the steward's copy of a gas smell
    didn't link the IOC's case and No work needed said "kept with no case"; "oil export pump C" listed the pump third,
    after its flow and power tags, and pumps A and B pressure tags with it."""
    conn, _ = read
    from fuzer import api
    from fuzer.graph import queries

    pack = load_pack("ocant")
    with TestClient(api.app) as client:
        note = client.post("/messages", json={"by": "femi", "text": "20-K-2100C seal oil pot level low"}).json()
        same = [_id(conn, "tag:20-K-2100C")]
        r = client.post(f"/exceptions/{note['exception_id']}/message/entities", json={"by": "ana", "fuzer_ids": same})
        assert r.status_code == 200, r.text
    said = [r["t"] for r in conn.execute("select data->>'text' as t from work_event where item_id = %s and kind = "
                                         "'commented'", (note["item_id"],))]
    assert not any(t.startswith("Changed what it is about") for t in said), said

    vague = messages.receive(conn, pack, "femi", "the first stage scrubber level glass on train A is dirty again")
    assert vague["outcome"] == "steward" and not vague["item_id"]
    q = queries.reviews(conn, kind="message", item=vague["review_item_id"])[0]["payload"]
    assert q["candidates"] and all("1st stage" in f"{c['label']} {c['description'] or ''}".lower()
                                   for c in q["candidates"]), q["candidates"]
    assert "the register search for “first stage scrubber level" in q["why"] and q["case"] is None, q["why"]
    assert "register search" not in vague["said"]  # the sender reads where it went, not the steward's lead

    gas = messages.receive(conn, pack, "femi", "Strong smell of gas near the glycol regeneration skid, east side")
    asked = queries.reviews(conn, kind="message", item=gas["review_item_id"])[0]["payload"]
    assert gas["item_id"] and asked["case"] == gas["item_id"]

    hits = queries.search(conn, pack, "oil export pump C", "work", 12)
    assert hits[0]["label"] == "10-P-1001C", [h["label"] for h in hits]
    assert not any(h["label"].endswith(("1001A", "1001B", "1011A", "1011B")) for h in hits), [h["label"] for h in hits]
    conn.rollback()


def test_tour_i_a_letter_narrows_a_proposal_and_a_note_naming_nothing_is_answered_at_once(read):
    """Tour I (H12, I6): "oil export pump C ..." proposed pumps A, B and C, raw register hits not narrowed by the C,
    and an untagged note showed "Sending..." for 10-12 s while the register was searched. The letter picks out pump C,
    and the reply comes before the search, which follows on its own."""
    conn, _ = read
    from fuzer import api
    from fuzer.graph import queries

    pack = load_pack("ocant")
    pump = messages.receive(conn, pack, "femi", "oil export pump C outboard bearing feels hot to the touch")
    q = queries.reviews(conn, kind="message", item=pump["review_item_id"])[0]["payload"]
    labels = [c["label"] for c in q["candidates"]]
    assert "10-P-1001C" in labels and not any(x.endswith(("1001A", "1001B")) for x in labels), labels
    # no letter named, or none that ends a candidate: every hit stays
    ids = [_id(conn, "tag:10-P-1001A"), _id(conn, "tag:10-P-1001B")]
    assert messages.narrow(conn, ids, "A pump is noisy near the export header") == ids
    assert messages.narrow(conn, ids, "export pump B is noisy") == ids[1:]
    assert messages.narrow(conn, ids, "pump on train b is noisy") == ids[1:]
    conn.rollback()

    # answered before the search: the question waits for it, and the steward's case with it
    quick = messages.receive(conn, pack, "femi", "oil export pump C suction strainer dirty", later=True)
    assert quick["outcome"] == "steward" and quick["said"].startswith("Sent to the data steward"), quick
    assert not queries.reviews(conn, kind="message", item=quick["review_item_id"])[0]["payload"]["candidates"]
    conn.rollback()

    with TestClient(api.app) as client:
        note = client.post("/messages", json={"by": "femi", "text": "oil export pump C coupling guard rattles"}).json()
    assert note["outcome"] == "steward" and note["said"].startswith("Sent to the data steward"), note
    # the reply did not wait on the register search: it is on the question once the background task ran
    q = queries.reviews(conn, kind="message", item=note["review_item_id"])[0]["payload"]
    assert [c["label"] for c in q["candidates"]][:1] == ["10-P-1001C"], q["candidates"]
    assert "the register search for" in q["why"], q["why"]
    asked = conn.execute("select state from exception_record where type = 'message_to_match' and key = %s",
                         (f"message:{note['id']}",)).fetchone()
    assert asked and asked["state"] == "open"  # the steward's case, made after the reply

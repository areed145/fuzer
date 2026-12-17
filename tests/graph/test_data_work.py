"""P2.3: every open question about the register is a case in the data steward's queue, in the same work engine as
the IOC's, and answering it closes the case."""

import pytest

from fuzer.graph import data_work
from fuzer.ops import routing

pytestmark = pytest.mark.sequence


def _open(conn) -> dict[str, dict]:
    return {r["key"]: r for r in conn.execute(
        "select x.*, w.state as case_state, w.assignee, w.role from exception_record x "
        "left join work_item w on w.id = x.item_id where x.type = any(%s) and x.state = 'open'",
        ([t.name for t in data_work.TYPES.values()],))}


def test_every_open_question_is_a_case_in_the_stewards_queue(ocant_db):
    conn = ocant_db.conn
    questions = {f"{r['kind']}:{r['subject']}": r for r in conn.execute(
        "select kind, subject from review_item where status = 'open'")}
    assert questions, "the Ocant build leaves questions for the steward"
    work = _open(conn)
    assert set(work) == set(questions)
    for x in work.values():
        assert x["item_id"] and x["case_state"] == "open" and "data_steward" in (x["role"] or x["assignee"] or ""), x
        assert "fz-" not in x["title"], x["title"]  # a steward reads words, not ids
    # The match questions name both records and the tag they share.
    match = next(x for k, x in work.items() if k.startswith("match:"))
    assert match["title"].startswith("Same item? ") and " at " in match["title"]
    # Its evidence links to the question, opened on it on Master data, and says what was scored.
    item = conn.execute("select id from review_item where kind = 'match' and subject = %s",
                        (match["key"].removeprefix("match:"),)).fetchone()["id"]
    items = {i["label"]: i for i in match["evidence"]["finding"]["items"]}
    assert items["Answer"] == {"label": "Answer", "kind": "page", "text": "Answer it on Master data",
                               "value": f"#/masterdata?tab=questions&kind=match&item={item}"}
    assert items["Match score"]["kind"] == "number"
    conn.rollback()


def test_the_types_are_on_routing_with_the_stewards_role(ocant_db):
    conn = ocant_db.conn
    routes = {r["type"]: r for r in routing.routes(conn)}
    for name, label, _ in data_work.KINDS.values():
        assert routes[name]["label"] == label
    conn.rollback()


def test_answering_closes_the_case_and_a_rebuild_does_not_bring_it_back(ocant_db):
    from fastapi.testclient import TestClient

    from fuzer import api
    from fuzer.core.pack import load_pack
    from fuzer.ops import pipeline

    conn = ocant_db.conn
    item = conn.execute("select id, kind, subject from review_item where status = 'open' and kind = 'conflict' "
                        "order by id limit 1").fetchone()
    key = f"conflict:{item['subject']}"
    case = _open(conn)[key]["item_id"]
    conn.rollback()
    with TestClient(api.app) as client:
        assert client.post(f"/review/{item['id']}", json={"decision": "accept", "by": "ana"}).status_code == 200
    x = conn.execute("select state from exception_record where type = 'conflicting_sources' and key = %s", (key,)).fetchone()
    assert x["state"] != "open"
    assert conn.execute("select state from work_item where id = %s", (case,)).fetchone()["state"] != "open"
    # the answer says what it was: the closed case doesn't ask for a close-out again (#1145)
    closeout = conn.execute("select disposition, note from case_disposition where item_id = %s", (case,)).fetchone()
    assert closeout["disposition"] == "data_problem" and "answered by" in closeout["note"]
    pipeline.rebuild(conn, load_pack("ocant"))
    assert key not in _open(conn)
    assert sum(1 for k in _open(conn) if k == key) == 0
    conn.commit()


def test_a_drawing_line_question_is_about_the_two_items_it_would_join():
    """A line only one drawing shows names its two ends, so the steward's case shows on both (#747)."""
    p = {"sheet": "S-1", "from": "10-V-2004", "to": "10-P-1001A", "line": "16\"-P-10950-A1A"}
    assert data_work.refs("pid_connection", p) == ["tag:10-V-2004", "tag:10-P-1001A"]
    assert data_work.refs("pid_connection", {**p, "from": None}) == ["tag:10-P-1001A"]  # the other end unread


def test_a_drawing_question_reads_as_a_short_title_and_keeps_the_question_as_evidence():
    """A list row says the tag and what disagrees; the whole question, with its values, is one tap away."""
    asked = "S-1 shows 20-PT-2201B on 20-K-2200B, but sap has it under 20-V-2201B. Which is right, the drawing or the register?"
    p = {"check": "placement", "sheet": "S-1", "tag": "20-PT-2201B", "drawn_on": "20-K-2200B", "question": asked,
         "register": [{"sources": ["sap"], "parent": "20-V-2201B"}]}
    assert data_work.title("pid_mismatch", "S-1:20-PT-2201B", p) == "20-PT-2201B: drawing and SAP disagree on where it sits"
    titles = {check: data_work.title("pid_mismatch", "x", {**p, "check": check, "tag": tag})
              for check, tag in (("alarm", "20-TT-2150C"), ("alarm_unset", "20-LT-2400"), ("twin", "A>B"), ("flow", "A>B"))}
    assert titles == {"alarm": "20-TT-2150C: drawing and configured alarm disagree on limits",
                      "alarm_unset": "20-LT-2400: alarm limits on the drawing are not configured",
                      "twin": "A to B: DEXPI file and scan of S-1 differ",
                      "flow": "A to B: flow network and drawings disagree"}
    assert all(len(t) <= 70 and "?" not in t for t in titles.values())
    items = {i.label: i.value for i in data_work.finding(7, "pid_mismatch", p).items}
    assert items["Question"] == asked
    # A question recorded before checks were named still shows what was asked.
    assert data_work.title("pid_mismatch", "x", {"question": asked}) == asked

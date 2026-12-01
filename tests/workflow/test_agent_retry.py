"""P5.32a (#1445): which failures are worth waiting out, how long to wait, and the one line a page shows."""

from datetime import timedelta

from fuzer.workflow import retry


class _Status(Exception):
    def __init__(self, status):
        super().__init__(f"status {status}")
        self.status_code = status


def test_a_model_that_could_not_be_reached_is_worth_waiting_out():
    assert retry.unreachable(_Status(401)) and retry.unreachable(_Status(529)) and retry.unreachable(_Status(429))
    assert not retry.unreachable(_Status(400)) and not retry.unreachable(KeyError("draft"))
    try:  # wrapped by an agent framework: the cause still says so
        try:
            raise _Status(503)
        except _Status as inner:
            raise RuntimeError("the agent run failed") from inner
    except RuntimeError as e:
        assert retry.unreachable(e)
    assert retry.unreachable(RuntimeError("Error code: 401 - {'message': 'invalid x-api-key'}"))


def test_the_wait_doubles_from_a_minute_to_half_an_hour():
    assert [retry.wait(n) for n in (1, 2, 3)] == [timedelta(minutes=1), timedelta(minutes=2), timedelta(minutes=4)]
    assert retry.wait(9) == retry.CAP == timedelta(minutes=30)


def test_a_kept_error_reads_in_one_plain_line():
    raw = ("AuthenticationError: Error code: 401 - {'type': 'error', 'error': {'type': 'authentication_error', "
           "'message': 'invalid x-api-key'}, 'request_id': 'req_011ChaaWkXyNDq7Z7wnMNEWA'}")
    assert retry.plain(raw) == "the model could not be reached"
    assert retry.plain("KeyError: 'draft'") == retry.plain("refused: agents can't set triage") == retry.FAILED
    capped = "agent spend on this case reached its cap: $1.20 of $1.00 (setting agents.case_cap_usd)"
    assert retry.plain(capped) == capped and retry.plain(None) is None
    assert retry.reason(f"agent reporter failed 3 times; last error: {raw}") == "Fuzer could not do it in 3 tries"
    assert retry.reason("Back from the field: done") == "Back from the field: done"

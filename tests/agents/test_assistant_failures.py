"""A failed model call reaches the person who asked in plain words, never as an exception's text."""

import pytest

from fuzer.agents import service


class ChatClientInvalidAuthException(Exception):
    pass


@pytest.mark.parametrize("error, says", [
    (ChatClientInvalidAuthException("<class 'AnthropicClient'> service failed to complete the prompt: Error code: 401 - "
                                    "{'type': 'error', 'error': {'type': 'authentication_error', 'message': 'invalid "
                                    "x-api-key'}, 'request_id': 'req_1'}"), "key was not accepted"),
    (RuntimeError("Error code: 400 - Your credit balance is too low"), "out of credit"),
    (RuntimeError("Error code: 529 - overloaded_error"), "Try again in a minute"),
    (KeyError("tool"), "couldn't answer"),
])
def test_failure_message_is_plain(error, says):
    shown = service.failure_message(error)
    assert says in shown
    for raw in ("Exception", "Error code", "req_", "x-api-key", "401"):
        assert raw not in shown


def test_failure_message_reads_the_cause():
    try:
        try:
            raise ChatClientInvalidAuthException("invalid x-api-key")
        except Exception as e:
            raise RuntimeError("agent failed") from e
    except RuntimeError as wrapped:
        assert "key was not accepted" in service.failure_message(wrapped)


def test_saved_raw_error_is_shown_plain_and_plain_text_kept():
    raw = "ChatClientInvalidAuthException: Error code: 401 - invalid x-api-key"
    assert "key was not accepted" in service._shown(raw)
    timeout = "This question exceeded the time limit. Try a narrower question or time window."
    assert service._shown(timeout) == timeout
    assert service._shown(None) is None

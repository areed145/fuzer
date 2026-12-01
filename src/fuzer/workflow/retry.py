"""Agent work that failed retries on its own and reads plain (P5.32a, #1445).

One rule for every piece of work an agent does for a case (a workflow's agent step, a specialist brief): when the
model could not be reached (a bad or expired key, an outage, a rate limit), the work is not given up on. It waits and
is tried again, sooner at first and then every `CAP` at most, until the model answers; a person can ask for it again
at once (Try again). What a page says is one plain line, never the error, its status code, request id or the worker
that ran it: the error itself goes to the server log.

Work that failed for another reason keeps the engine's rule: a few tries with backoff, then a person takes it.

    unreachable(error)       whether an exception means the model could not be reached (it is worth waiting)
    wait(tries)              how long to wait before the next try after `tries` failed ones
    plain(text)              a kept error as the one line a page shows (older rows kept the exception's text)
    unreached(text)          whether a kept error says the model could not be reached
"""

import re
from datetime import timedelta

UNREACHED = "the model could not be reached"
FAILED = "the agent could not finish it"
FIRST = timedelta(minutes=1)
CAP = timedelta(minutes=30)

# What a provider's error says when the model could not be reached, also as rows kept it before this rule
# ("AuthenticationError: Error code: 401 - {...'invalid x-api-key'...}", tour H1).
_UNREACHED = re.compile(
    r"could not be reached|Authentication|PermissionDenied|RateLimit|Overloaded|InternalServerError|APIConnection"
    r"|APITimeout|Connection error|timed out|Error code: (?:401|403|408|409|429|5\d\d)|invalid x-api-key"
    r"|authentication_error|overloaded_error|rate_limit_error|api_error", re.IGNORECASE)
_TRANSIENT_STATUS = {401, 403, 408, 409, 429}


def _chain(error: BaseException):
    seen = set()
    while error is not None and id(error) not in seen:
        seen.add(id(error))
        yield error
        error = error.__cause__ or error.__context__


def unreachable(error: BaseException) -> bool:
    """A provider error that a later try may not get (no answer, a timeout, a key refused, a rate limit, an outage),
    anywhere in the exception's chain, or one an agent framework passed on in its words."""
    for e in _chain(error):
        status = getattr(e, "status_code", None)
        if isinstance(status, int) and (status in _TRANSIENT_STATUS or status >= 500):
            return True
        if type(e).__name__ in ("APIConnectionError", "APITimeoutError", "ConnectError", "ConnectTimeout",
                                "ReadTimeout", "TimeoutException"):
            return True
        if _UNREACHED.search(f"{type(e).__name__}: {e}"):
            return True
    return False


def wait(tries: int) -> timedelta:
    """1 minute after the first failed try, then doubling, never more than CAP."""
    return min(CAP, FIRST * 2 ** max(0, tries - 1))


def unreached(text: str | None) -> bool:
    return bool(text) and bool(_UNREACHED.search(str(text)))


def plain(text: str | None) -> str | None:
    """A kept error in plain words: a model that could not be reached says so; any other exception's text (a type
    name and colon, a status code, braces) says the agent could not finish it; a sentence Fuzer wrote is kept."""
    if not text:
        return text
    if unreached(text):
        return UNREACHED
    if re.match(r"^[A-Z]\w*(Error|Exception)\b|^refused: |[{}]", str(text)):
        return FAILED
    return text


def reason(text: str | None) -> str | None:
    """A hand-off's kept reason without the error it carried or the agent's name ("agent reporter failed 3 times; last
    error: ...", "the agent failed 3 times", tour I, H9): "Fuzer could not do it in 3 tries"."""
    if not text:
        return text
    head = text.split("; last error:", 1)[0]
    return re.sub(r"^(?:agent [\w-]+|the agent) failed (\d+) times$", r"Fuzer could not do it in \1 tries", head)

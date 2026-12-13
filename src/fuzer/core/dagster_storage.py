"""Where Dagster keeps its runs, events and schedules in a deployment: the deployment's own Postgres, schema `dagster`.

`fuzer.cli.deploy` writes a dagster.yaml that reads the storage URL from FUZER_DAGSTER_PG_URL, and sets that variable
for the processes it starts. A process it didn't start (a script run in the container, a one-off maintenance pass)
has only FUZER_DATABASE_URL, so opening the instance failed with "FUZER_DAGSTER_PG_URL is not set" (#1455).
`ensure_env` derives it the same way deploy does.
"""

import os
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

SCHEMA = "dagster"
URL_ENV = "FUZER_DAGSTER_PG_URL"


def url(database_url: str) -> str:
    """FUZER_DATABASE_URL as Dagster's SQLAlchemy URL, searching only the Dagster schema. The driver is pinned to
    psycopg2 (which dagster-postgres is written for): SQLAlchemy 2.1 picks psycopg 3 for a bare postgresql://, and
    Dagster's NOTIFY statements fail under psycopg 3's server-side parameters."""
    parts = urlsplit(database_url)
    scheme = "postgresql+psycopg2" if parts.scheme in ("postgres", "postgresql") or parts.scheme.startswith(
        "postgresql+") else parts.scheme
    query = dict(parse_qsl(parts.query))
    query["options"] = " ".join(filter(None, [f"-csearch_path={SCHEMA}", query.get("options")]))
    return urlunsplit((scheme, parts.netloc, parts.path, urlencode(query), parts.fragment))


def ensure_env() -> None:
    """Set FUZER_DAGSTER_PG_URL from FUZER_DATABASE_URL when this process wasn't given it; leave a set one alone."""
    if not os.environ.get(URL_ENV) and (database_url := os.environ.get("FUZER_DATABASE_URL")):
        os.environ[URL_ENV] = url(database_url)

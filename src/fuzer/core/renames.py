"""Rename a project in a database that already holds it: its name, and every word of it in what Fuzer has stored.

A shipped bundle that was renamed says what it was called (`renamed_from` in bundle.yaml), and a deploy that finds the
old project rewrites the database once before it loads the bundle (cli/demo_seed.py), so its register, cases,
settings and reviewer decisions carry over under the new name.

The old name is replaced as a word in three spellings (`old`, `Old`, `OLD`) in every text, JSON and array column
of every schema but Dagster's, so tags such as OLD-20-K2200B, paths such as data/old and the project's row all
move together. "As a word": not after a letter and not before one of the same case, so OLD_J07 and fz-old change
and a word that merely contains the letters doesn't. Foreign keys are dropped for the rewrite and put back after,
since a key and the rows that point at it change in the same statement order. One transaction: all or nothing.

    rename(conn, "old", "new")   {"rows": 14898, "columns": 28}
"""

SKIP_SCHEMAS = ("pg_catalog", "information_schema", "pg_toast", "dagster")
TYPES = ("text", "character varying", "jsonb", "json", "ARRAY")


def spellings(old: str, new: str) -> list[tuple[str, str, str]]:
    """(pattern, replacement, the letters that may not follow) for the lower, title and upper case of the name."""
    return [(o, n, after) for o, n, after in ((old.lower(), new.lower(), "a-z"),
                                              (old.title(), new.title(), "a-z"),
                                              (old.upper(), new.upper(), "A-Z"))]


def _pattern(o: str, after: str) -> str:
    return f"(?<![A-Za-z]){o}(?![{after}])"


def _holds(column: str, old: str, new: str) -> str:
    """SQL: `column` holds a spelling of `old` as a word."""
    return " or ".join(f"{column}::text ~ '{_pattern(o, after)}'" for o, _, after in spellings(old, new))


def _replaced(column: str, old: str, new: str) -> str:
    """SQL for `column` as text with each spelling of `old` replaced as a word."""
    expr = f"{column}::text"
    for o, n, after in spellings(old, new):
        expr = f"regexp_replace({expr}, '{_pattern(o, after)}', '{n}', 'g')"
    return expr


def _columns(conn) -> list[dict]:
    return conn.execute(
        """select c.table_schema, c.table_name, c.column_name,
                  format_type(a.atttypid, a.atttypmod) as type
             from information_schema.columns c
             join information_schema.tables t using (table_schema, table_name)
             join pg_attribute a on a.attrelid = format('%%I.%%I', c.table_schema, c.table_name)::regclass
                                and a.attname = c.column_name
            where t.table_type = 'BASE TABLE' and c.is_generated = 'NEVER'
              and c.table_schema <> all(%s) and c.table_schema not like 'pg_%%'
              and c.data_type = any(%s)
              and (c.data_type <> 'ARRAY' or c.udt_name in ('_text', '_varchar'))
            order by 1, 2, 3""", (list(SKIP_SCHEMAS), list(TYPES))).fetchall()


def _foreign_keys(conn) -> list[dict]:
    return conn.execute(
        """select format('%%I.%%I', n.nspname, t.relname) as tbl, c.conname, pg_get_constraintdef(c.oid) as def
             from pg_constraint c
             join pg_class t on t.oid = c.conrelid
             join pg_namespace n on n.oid = t.relnamespace
            where c.contype = 'f' and n.nspname <> all(%s) and n.nspname not like 'pg_%%'""",
        (list(SKIP_SCHEMAS),)).fetchall()


def rename(conn, old: str, new: str) -> dict:
    """Rewrite `old` to `new` everywhere Fuzer stores text (see the module). Commits; rolls back on failure."""
    if not (old.isidentifier() and new.isidentifier() and old.isascii() and new.isascii()):
        raise ValueError(f"project names to rename must be plain words ({old!r}, {new!r})")
    try:
        keys = _foreign_keys(conn)
        for k in keys:
            conn.execute(f'alter table {k["tbl"]} drop constraint "{k["conname"]}"')
        rows = columns = 0
        for c in _columns(conn):
            col = '"' + c["column_name"].replace('"', '""') + '"'
            tbl = f'"{c["table_schema"]}"."{c["table_name"]}"'
            n = conn.execute(f"update {tbl} set {col} = ({_replaced(col, old, new)})::{c['type']} "
                             f"where {_holds(col, old, new)}").rowcount
            if n:
                rows, columns = rows + n, columns + 1
        for k in keys:
            conn.execute(f'alter table {k["tbl"]} add constraint "{k["conname"]}" {k["def"]}')
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {"rows": rows, "columns": columns}

"""The register in the Databricks oil & gas data model (standards/databricks_oil_gas.yaml): how much of the model the
register fills (`check`) and the register written as the model's tables (`export`), one CSV per table, for a
Databricks job to load. Reads only.

Each table's rows are the live entities of its kinds; <table>_id is the Fuzer ID, so a row can be traced back and the
foreign keys between exported tables join. A foreign key is found by walking the profile's path of link types from
the entity; the first entity reached whose kind feeds the target table is used. Columns the profile doesn't name are
left out of the file (they load as null)."""

import csv
import json
from collections import defaultdict
from functools import cache
from pathlib import Path

import yaml

from ..resources import STANDARDS

PROFILE = STANDARDS / "databricks_oil_gas.yaml"


@cache
def profile() -> dict:
    """The profile, each table's kinds as a list."""
    p = yaml.safe_load(PROFILE.read_text())
    for t in p["products"].values():
        t["kind"] = [t["kind"]] if isinstance(t["kind"], str) else list(t["kind"])
    return p


def target(ref: str) -> str:
    """The table a foreign key column points at, by the model's naming (parent_asset_id -> asset)."""
    return ref.removeprefix("parent_").removesuffix("_id")


def _register(conn, kinds: set[str], fields: set[str]) -> tuple[dict, dict, dict]:
    """Live entities of these kinds: id -> kind, id -> label, id -> {field: golden value}."""
    rows = conn.execute(
        "select e.fuzer_id, e.kind, l.label from entity e left join entity_label l using (fuzer_id) "
        "where e.merged_into is null and e.retired_at is null and e.kind = any(%s)", (sorted(kinds),)).fetchall()
    kind = {r["fuzer_id"]: r["kind"] for r in rows}
    label = {r["fuzer_id"]: r["label"] for r in rows}
    values: dict[str, dict] = defaultdict(dict)
    for r in conn.execute("select g.fuzer_id, g.field, g.value from golden g join entity e using (fuzer_id) "
                          "where e.merged_into is null and e.retired_at is null and e.kind = any(%s) "
                          "and g.field = any(%s)", (sorted(kinds), sorted(fields))).fetchall():
        values[r["fuzer_id"]][r["field"]] = r["value"]
    return kind, label, values


def _links(conn, rels: set[str]) -> tuple[dict, dict]:
    """Current links of these types, both ways: (src, rel) -> [dst] and (dst, rel) -> [src]."""
    out, back = defaultdict(list), defaultdict(list)
    for r in conn.execute("select src, rel, dst from edge where rel = any(%s) and valid_to is null "
                          "order by src, rel, dst", (sorted(rels),)).fetchall():
        out[(r["src"], r["rel"])].append(r["dst"])
        back[(r["dst"], r["rel"])].append(r["src"])
    return out, back


def _walk(start: str, path: list[str], out: dict, back: dict) -> list[str]:
    here = [start]
    for step in path:
        rel, links = (step[1:], back) if step.startswith("~") else (step, out)
        here = [n for h in here for n in links.get((h, rel), [])]
    return here


def _text(value) -> str | None:
    if value is None or isinstance(value, str):
        return value
    return json.dumps(value) if isinstance(value, dict | list) else str(value)


def tables(conn) -> dict[str, list[dict]]:
    """Every table of the profile, as the rows the register gives it (column -> value)."""
    p = profile()["products"]
    kinds = {k for t in p.values() for k in t["kind"]}
    fields = {f for t in p.values() for f in t.get("columns", {}).values()}
    rels = {s.lstrip("~") for t in p.values() for path in t.get("refs", {}).values() for s in path}
    kind_of, label, values = _register(conn, kinds, fields)
    out, back = _links(conn, rels)
    by_kind: dict[str, list[str]] = defaultdict(list)
    for fid, k in sorted(kind_of.items()):
        by_kind[k].append(fid)
    result = {}
    for name, t in p.items():
        rows = []
        for k in t["kind"]:
            for fid in by_kind.get(k, []):
                row = {f"{name}_id": fid, t["key"]: label.get(fid)}
                if name == "asset":
                    row["asset_type"] = k
                row.update({col: _text(values[fid].get(field)) for col, field in t.get("columns", {}).items()})
                row.update(t.get("constants", {}))
                for ref, path in t.get("refs", {}).items():
                    wanted = set(p[target(ref)]["kind"]) if target(ref) in p else set()
                    row[ref] = next((n for n in _walk(fid, path, out, back) if kind_of.get(n) in wanted), None)
                rows.append(row)
        result[name] = rows
    return result


def check(conn) -> dict:
    """How much of the model the register fills: per table its rows, the share of the model's columns the profile
    maps, the share of rows with a value in each mapped column and with each foreign key found; the register's kinds
    with the table they go to (or why none); per case type, how many cases are about an entity the model has a table
    for (so the case could be filed against a model row); and the model's operations tables Fuzer has nothing for."""
    prof = profile()
    got = tables(conn)
    products = []
    for name, t in prof["products"].items():
        rows = got[name]
        n = len(rows)

        def share(col, rows=rows, n=n):
            return round(sum(r.get(col) is not None for r in rows) / n, 3) if n else None
        fill = {c: share(c) for c in [t["key"], *t.get("columns", {})]}
        refs = {c: share(c) for c in t.get("refs", {})}
        mapped = 1 + len(fill) + len(t.get("constants", {})) + len(refs) + (name == "asset")
        products.append({
            "table": name, "domain": t["domain"], "kinds": t["kind"], "fit": t["fit"], "note": t.get("note"),
            "rows": n, "columns_in_model": t["width"], "columns_mapped": mapped,
            "coverage": round(mapped / t["width"], 3), "filled": fill, "linked": refs,
        })
    counts = {r["kind"]: r["n"] for r in conn.execute(
        "select kind, count(*) n from entity where merged_into is null and retired_at is null group by kind")}
    to = defaultdict(list)
    for name, t in prof["products"].items():
        for k in t["kind"]:
            to[k].append(name)
    kinds = [{"kind": k, "entities": n, "tables": to.get(k, []), "unmapped": prof["unmapped"].get(k)}
             for k, n in sorted(counts.items(), key=lambda kv: -kv[1])]
    total = sum(counts.values())
    cases = conn.execute(
        """select w.type, count(*) as cases, count(*) filter (where cardinality(w.subjects) > 0) as with_subject,
                  count(*) filter (where exists (select 1 from entity e where e.fuzer_id = any(w.subjects)
                                                 and e.kind = any(%s))) as in_model
           from work_item w group by w.type order by count(*) desc, w.type""", (sorted(to),)).fetchall()
    in_model = sum(n for k, n in counts.items() if k in to)
    return {
        "model": prof["model"], "tables": products, "kinds": kinds,
        "entities": total, "entities_in_model": in_model,
        "cases": [dict(r) for r in cases],
        "undeclared": sorted(k for k in counts if k not in to and k not in prof["unmapped"]),
        "missing": [{"table": t, "why": why} for t, why in prof["missing"].items()],
    }


def export(conn, folder: Path) -> dict[str, int]:
    """Write each table as <table>.csv in the folder (made if needed); returns the rows written per table."""
    folder.mkdir(parents=True, exist_ok=True)
    written = {}
    for name, rows in tables(conn).items():
        columns = list(dict.fromkeys(c for r in rows for c in r)) or [f"{name}_id"]
        with open(folder / f"{name}.csv", "w", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, fieldnames=columns)
            w.writeheader()
            w.writerows(rows)
        written[name] = len(rows)
    return written

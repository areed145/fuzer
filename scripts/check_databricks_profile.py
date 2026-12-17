"""Check Fuzer's Databricks oil & gas profile against a checkout of the model.

    python scripts/check_databricks_profile.py <lakehouse-industry-data-models checkout>

Every table, column, width and foreign key named in src/fuzer/standards/databricks_oil_gas.yaml must exist in the
model's v1 MVM model CSV, with the same width, and each ref must be a foreign key to the table its name says. The model's files are
not copied into Fuzer (their licence covers use with Databricks), so this runs against a checkout, not in CI.
Standard library and PyYAML only."""

import csv
import sys
from collections import defaultdict
from pathlib import Path

import yaml

PROFILE = Path(__file__).resolve().parents[1] / "src" / "fuzer" / "standards" / "databricks_oil_gas.yaml"
CSV = "data-models/oil_gas/v1/mvm/docs/oil_gas_model_v1_mvm.csv"


def main(checkout: str) -> int:
    with open(Path(checkout) / CSV, encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    cols, fks, domains = defaultdict(set), {}, {}
    for r in rows:
        cols[r["product"]].add(r["column_name"])
        domains[r["product"]] = r["domain"]
        if r["foreign_key_to"]:
            fks[(r["product"], r["column_name"])] = r["foreign_key_to"].split(".")[1]
    profile = yaml.safe_load(PROFILE.read_text())
    errors = []
    for name, p in profile["products"].items():
        if name not in cols:
            errors.append(f"{name}: no such table")
            continue
        if p["domain"] != domains[name]:
            errors.append(f"{name}: domain is {domains[name]}, not {p['domain']}")
        if p["width"] != len(cols[name]):
            errors.append(f"{name}: width is {len(cols[name])}, not {p['width']}")
        named = [p["key"], *p.get("columns", {}), *p.get("constants", {}), *p.get("refs", {})]
        errors += [f"{name}.{c}: no such column" for c in named if c not in cols[name]]
        for ref in p.get("refs", {}):
            target = ref.removeprefix("parent_").removesuffix("_id")
            if fks.get((name, ref)) != target:
                errors.append(f"{name}.{ref}: points at {fks.get((name, ref))}, not {target}")
    errors += [f"missing {m}: no such table" for m in profile["missing"] if m not in cols]
    print("\n".join(errors) or f"{len(profile['products'])} tables match the model")
    return 1 if errors else 0


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    sys.exit(main(sys.argv[1]))

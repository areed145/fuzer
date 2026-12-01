"""Reading a report (docs/reports.md): a definition from `core/reports`, for a scope (an entity in the register) and a
named window, answered one panel at a time from the application's own model, the metric registry, trend specs and
the Work list, so a figure on a report is the figure everywhere else.

    view(conn, pack, key, scope, window, at)                 the definition, the scope, the window, the scopes to pick
                                                              from, the entities each repeat row draws for and the
                                                              rows whose `requires` measure is unknown, with why
    panel_data(conn, pack, key, panel_id, scope, window, at)  one panel's result: the envelope and its type's fields
    panel_type(name)                                          register fn(conn, pack, report, panel, scope, window)
    default_scope(conn, pack, report)                         the scope a report opens on when its link names none
    default_at(conn, report)                                  the day its window ends on when the link names none

A panel type's function gets the definition, the panel, the scope as {id, label, kind} and the resolved window
(`core/windows.resolve`) and returns its own fields; the envelope (title, as_of, note, scoped, refs, href) is filled
here. The modules in `DECLARED_IN` register types: this one registers stat, trend, figure, table and cases; the
commentary registers note (ops/report_notes) and summary (agents/report_summary).
"""

import re
from collections.abc import Callable
from datetime import date
from importlib import import_module
from urllib.parse import urlencode

from ..core import metrics, reports, windows
from ..core.reports import ReportError

DECLARED_IN = ("fuzer.ops.report_pages", "fuzer.ops.report_notes", "fuzer.agents.report_summary")
_TYPES: dict[str, Callable] = {}
SCOPES = 300
FIGURE_ROWS = 12
# A measure's grain and the Work list filter that shows the same rows.
LIST_FILTER = {"queue": "queue", "type": "kind"}
# The page a row set's table opens from its title: the list the same rows come from.
ROWSET_PAGE = {"downtime.events": "/downtime", "downtime.open": "/downtime", "incidents": "/incidents",
               "cases.open": "/list", "plan.lines": "/plan", "permits.open": "/browse?kind=permit",
               "bypasses.active": "/browse?kind=bypass"}


def panel_type(name: str):
    """Register the function that answers a panel type."""
    def wrap(fn: Callable) -> Callable:
        _TYPES[name] = fn
        return fn
    return wrap


def types() -> dict[str, Callable]:
    for module in DECLARED_IN:
        import_module(module)
    return dict(_TYPES)


def _ref(conn, fid: str) -> dict | None:
    row = conn.execute(
        "select n.fuzer_id as id, n.kind, coalesce(l.label, n.fuzer_id) as label from entity n "
        "left join entity_label l on l.fuzer_id = n.fuzer_id where n.fuzer_id = %s and n.merged_into is null", (fid,)
    ).fetchone()
    return dict(row) if row else None


PLACES = ("facility", "area")  # kinds that are a scope only with something in them


def scopes(conn, kinds: list[str]) -> list[dict]:
    """The entities a report can be scoped to, by kind in the definition's order, then by name. A facility or area
    with nothing in it is left out: the sales points the allocation network names (a terminal, another company's gas
    plant) are facilities of no report's (tour G, G18)."""
    from ..graph.hierarchy import CONTAINMENT

    rows = conn.execute(
        "select n.fuzer_id as id, n.kind, coalesce(l.label, n.fuzer_id) as label from entity n "
        "left join entity_label l on l.fuzer_id = n.fuzer_id "
        "where n.kind = any(%s) and n.merged_into is null and n.retired_at is null "
        "  and (n.kind <> all(%s) or exists (select 1 from edge x where x.dst = n.fuzer_id and x.rel = any(%s) "
        "                                    and x.valid_to is null)) "
        "order by array_position(%s::text[], n.kind::text), 3 limit %s",
        (kinds, list(PLACES), list(CONTAINMENT), kinds, SCOPES)).fetchall()
    return [dict(r) for r in rows]


def _scope(conn, d: dict, scope: str | None, also: str | None = None, pack=None) -> dict:
    if scope:
        ref = _ref(conn, scope)
        if ref is None:
            raise ReportError(f"no entity {scope}")
        if ref["kind"] not in d["scope"]["kinds"] and ref["kind"] != also:
            raise ReportError(f"{d['title']} is for a {' or '.join(d['scope']['kinds'])}, not a {ref['kind']}")
        return ref
    # the project's own facility first, where the report takes facilities, else the first by name
    first = scopes(conn, d["scope"]["kinds"][:1])
    own = next((s for s in first if s["kind"] == "facility" and s["label"] == getattr(pack, "facility", None)), None)
    return own or (first[0] if first else {"id": None, "label": "Everything", "kind": None})


def default_scope(conn, pack, d: dict) -> dict:
    """The scope a report opens on when its link names none: the project's own facility, else the first by name."""
    return _scope(conn, d, None, pack=pack)


def default_at(conn, d: dict) -> str:
    """The day a report's window ends on when its link names none: today, or the last production day."""
    day = metrics.cutoff_day(conn, "production_day") if d["window"].get("at") == "production_day" else None
    return windows.resolve(d["window"]["default"], day)["at"]


def _window(d: dict, window: str | None, at, conn=None) -> dict:
    window = window or d["window"]["default"]
    if window not in d["window"]["options"]:
        raise ReportError(f"{d['title']} reads {', '.join(d['window']['options'])}, not {window}")
    # A report that ends on the last production day (Daily operations) reads every panel for that day, as if named.
    if at is None and d["window"].get("at") == "production_day" and conn is not None:
        return {**windows.resolve(window, metrics.cutoff_day(conn, "production_day")), "asked": True,
                "ends": "production_day"}
    # `asked`: the day was named in the link; without it each measure reads its own latest day (a production day)
    return {**windows.resolve(window, at), "asked": at is not None}


def _at(w: dict) -> date | None:
    """The day to read measures for: the one asked for, else None so each reads its own latest."""
    return date.fromisoformat(w["at"]) if w.get("asked") else None


def definition(conn, pack, key: str) -> dict:
    """Any report's checked definition: the platform's, the pack's, or a custom one (ops/custom_reports)."""
    from . import custom_reports

    return custom_reports.definition(conn, pack, key)


def view(conn, pack, key: str, scope: str | None = None, window: str | None = None, at=None,
         draft: dict | None = None) -> dict:
    """The report for a scope and window: its definition, what they resolve to, the scopes it can take and, for each
    repeat row, the entities beneath the scope it draws for (by name, capped). `draft`: a checked definition being
    edited, drawn in place of the saved one."""
    from ..graph import hierarchy

    d = draft or definition(conn, pack, key)
    ref = _scope(conn, d, scope, pack=pack)
    w = _window(d, window, at, conn)
    repeats = {}
    for r in d["rows"]:
        if rep := r.get("repeat"):
            tree = hierarchy.subtree(conn, ref["id"]) if ref["id"] else {}
            kids = sorted(({"id": i, "label": n["label"], "kind": n["kind"]} for i, n in tree.items()
                           if n["kind"] == rep["kind"]), key=lambda x: x["label"])
            repeats[r["id"]] = kids[:rep["limit"]]
    choices = scopes(conn, d["scope"]["kinds"])
    choices.sort(key=lambda c: c["id"] != ref["id"])  # the one shown first
    return {"definition": d, "scope": ref, "window": w, "repeats": repeats, "scopes": choices,
            "unknown": _unknown_rows(conn, pack, d, ref, w)}


def _unknown_rows(conn, pack, d: dict, scope: dict, w: dict) -> list[dict]:
    """The rows whose `requires` measure is unknown for this scope and window, grouped by why (no business plan
    loaded): [{rows: [row ids], note}]. The page says the note once, in place of those rows, not as empty panels."""
    said: dict[str, str] = {}
    for need in dict.fromkeys(r["requires"] for r in d["rows"] if r.get("requires")):
        m = _value(conn, pack, need, scope, w)
        if m["unknown"]:
            note = m["note"] or "unknown"
            said[need] = note[:1].upper() + note[1:]
    out: dict[str, dict] = {}
    for r in d["rows"]:
        if note := said.get(r.get("requires")):
            out.setdefault(note, {"rows": [], "note": note})["rows"].append(r["id"])
    return list(out.values())


def panel_data(conn, pack, key: str, panel_id: str, scope: str | None = None, window: str | None = None,
               at=None, draft: dict | None = None, history: bool = True) -> dict:
    """One panel's result: what every panel carries, then its type's own fields; `error` when it couldn't be read.
    `draft`: a checked definition being edited, read in place of the saved one (a panel not saved yet). `history`:
    False reads a stat without its sparkline (the AI note asking whether its figures moved)."""
    d = draft or definition(conn, pack, key)
    panel = next((p for p in reports.panels(d) if p["id"] == panel_id), None)
    if panel is None:
        raise ReportError(f"{d['title']} has no panel {panel_id}")
    if not history:
        panel = {**panel, "history": False}
    # a repeat row's panels are read for each entity it draws for, of the repeat's kind
    row = next(r for r in d["rows"] if r["id"] == panel["row"])
    ref = _scope(conn, d, scope, (row.get("repeat") or {}).get("kind"), pack)
    w = _window(d, window, at, conn)
    out = {"id": panel_id, "type": panel["type"], "title": panel.get("title") or "", "scope": ref, "window": w,
           "as_of": None, "note": None, "scoped": ref["id"] is None, "refs": [], "href": None}
    fn = types().get(panel["type"])
    if fn is None:
        return {**out, "error": f"{panel['type']} panels aren't available yet"}
    try:
        fields = fn(conn, pack, d, panel, ref, w) or {}
    except (metrics.MetricError, ValueError) as e:
        return {**out, "error": str(e)}
    return {**out, **fields, "title": panel.get("title") or fields.get("title") or out["title"]}


# --- the engine's panels ---------------------------------------------------------------------------------------------

def _value(conn, pack, key: str, scope: dict, w: dict, grain: str | None = None, history: bool = False) -> dict:
    m = metrics.registry()[key]
    at = _at(w) if m.dated or m.windowed else None  # a windowed measure ends on the day the link names, if it names one
    return metrics.value(conn, pack, key, scope=scope["id"], window=w["key"], at=at, grain=grain, history=history)


def _scoped(scope: dict, m: dict) -> bool:
    return scope["id"] is None or m.get("scope") == scope["id"]


def _note(scope: dict, m: dict) -> str | None:
    """What a figure leaves out: why it is empty, and the scope or period it is for when not the report's."""
    whole = not _scoped(scope, m)
    period = m["period"] if m.get("window") is None and m.get("period") not in (None, "now") else None
    own = (m.get("note") or "").strip()
    if whole and "whole register" in own.lower():  # the measure already says so: say only its period
        own = own.replace(metrics.WHOLE, "").strip(" ;")
    said = ("Whole register" if whole else "") + (f", {period}" if whole and period else period.capitalize() if period else "")
    return "; ".join(p for p in (own, said) if p) or None


def _list_href(f: dict) -> str:
    return "/list?" + urlencode({k: ("true" if v is True else v) for k, v in f.items() if v not in (None, False, "")})


def _row_href(key: str, grain: str, value: str, scope: dict) -> str:
    if grain == "dataset":  # the dataset's own page on Sources: its runs for a held load, else its quality
        return "/sources?" + urlencode({"view": "dataset", "name": value,
                                        "tab": "runs" if key == "sources.held_loads" else "quality"})
    if grain in LIST_FILTER and key.startswith("work."):
        return _list_href({LIST_FILTER[grain]: value, "within": scope["id"],
                           **({"state": "all"} if key in ("work.arrivals", "work.closed") else {})})
    return f"/metrics/{key}?" + urlencode({"grain": grain})


def source(records: str) -> str:
    """What a measure is read from, in a few words for the line under its figure: its declaration's `records` up to
    the first detail ("downtime records (start, cause...) and what each affects" reads "downtime records")."""
    return re.split(r" \(| and |, ", records or "", maxsplit=1)[0].strip()


@panel_type("stat")
def stat(conn, pack, d, panel, scope, w) -> dict:
    # history: false for a measure too slow to read once per sparkline point (a stat without its sparkline)
    m = _value(conn, pack, panel["measure"], scope, w, history=panel.get("history", True))
    past = m.get("history") or []
    previous, before_unknown = m.get("previous"), m.get("previous_unknown", False)
    if previous is None and not before_unknown and len(past) >= 2 \
            and str(past[-1]["at"])[:10] == str(m.get("as_of") or "")[:10]:
        previous = past[-2]["value"]
    return {"title": m["label"], "measure": m["key"], "value": m["value"], "unknown": m["unknown"], "unit": m["unit"],
            "target": m["target"], "better": m["better"], "previous": previous,
            # the volumes a ratio is of, where the measure says them: the tile states them under a bare 100% (#1396)
            "parts": m.get("parts"),
            "previous_unknown": before_unknown or None, "history": past, "as_of": m.get("as_of"),
            "source": source(m["records"]), "note": _note(scope, m), "scoped": _scoped(scope, m), "refs": m["refs"],
            "href": f"/metrics/{m['key']}"}


@panel_type("trend")
def trend(conn, pack, d, panel, scope, w) -> dict:
    from ..analysis import trend_spec

    spec = trend_spec.from_measures(conn, pack, panel["measures"], scope["id"], w["key"], _at(w))
    whole = [e for e in spec.get("errors") or [] if "whole register" in e]
    return {"title": spec.get("title"), "spec": spec, "scoped": scope["id"] is None or not whole,
            "note": "; ".join((["Whole register"] if whole else []) + [e for e in spec.get("errors") or [] if e not in whole])
            or None, "as_of": spec["time"]["end"],
            "href": f"/metrics/{panel['measures'][0]}"}


def _grain_rows(conn, pack, panel, scope, w) -> tuple[dict, list[dict]]:
    m = _value(conn, pack, panel["measure"], scope, w, grain=panel["grain"])
    rows = sorted(m["rows"], key=lambda r: -(r["value"] or 0))[: panel.get("limit", FIGURE_ROWS)]
    return m, [{"key": r["key"], "label": r["label"], "value": r["value"], "refs": r.get("refs") or [],
                "href": _row_href(m["key"], panel["grain"], r["key"], scope)} for r in rows]


def _figure(chart: str, rows: list[dict], unit: str) -> dict:
    """A server-built chart of rows by a grain: bars, a pareto with its running share, or one bar of shares."""
    labels, values = [r["label"] for r in rows], [r["value"] for r in rows]
    hover = f"%{{y}}: %{{x}} {unit}<extra></extra>"
    if chart == "share":
        data = [{"type": "bar", "orientation": "h", "name": r["label"], "y": [""], "x": [r["value"]],
                 "hovertemplate": f"{r['label']}: %{{x}} {unit}<extra></extra>"} for r in rows]
        return {"data": data, "layout": {"barmode": "stack", "showlegend": True, "yaxis": {"visible": False}}}
    data = [{"type": "bar", "orientation": "h", "y": labels[::-1], "x": values[::-1], "name": unit,
             "hovertemplate": hover}]
    if chart == "pareto" and sum(values):
        total, run, cum = sum(values), 0, []
        for v in values:
            run += v
            cum.append(round(100 * run / total, 1))
        data.append({"type": "scatter", "mode": "lines+markers", "y": labels[::-1], "x": cum[::-1], "xaxis": "x2",
                     "name": "cumulative %", "hovertemplate": "%{y}: %{x}% of the total<extra></extra>"})
    layout = {"showlegend": chart == "pareto", "height": 122 + 34 * max(len(rows), 2), "bargap": 0.35,
              "margin": {"t": 40, "r": 16, "b": 36, "l": 8},  # room for the full-screen button
              "yaxis": {"automargin": True}, "xaxis": {"title": {"text": unit}},
              **({"xaxis2": {"overlaying": "x", "side": "top", "range": [0, 100], "ticksuffix": "%"}}
                 if chart == "pareto" else {})}
    return {"data": data, "layout": layout}


@panel_type("figure")
def figure(conn, pack, d, panel, scope, w) -> dict:
    m, rows = _grain_rows(conn, pack, panel, scope, w)
    return {"title": f"{m['label']} by {panel['grain']}", "figure": _figure(panel.get("chart", "bar"), rows, m["unit"]),
            "rows": rows, "unit": m["unit"], "as_of": m.get("as_of"), "note": _note(scope, m),
            "scoped": _scoped(scope, m), "refs": m["refs"], "href": f"/metrics/{m['key']}?grain={panel['grain']}"}


@panel_type("table")
def table(conn, pack, d, panel, scope, w) -> dict:
    if panel.get("rows"):
        out = import_module("fuzer.core.rowsets").read(conn, pack, panel["rows"], scope["id"], w["key"], _at(w),
                                                    panel.get("limit", 20))
        return {"title": out.get("label"), "columns": out["columns"], "rows": out["rows"], "total": out["total"],
                "note": out.get("note"), "unknown": out.get("unknown", False), "scoped": out.get("scoped", False),
                "href": ROWSET_PAGE.get(panel["rows"])}
    if panel.get("measures"):
        return _measures_table(conn, pack, panel, scope, w)
    m, rows = _grain_rows(conn, pack, panel, scope, w)
    return {"title": f"{m['label']} by {panel['grain']}",
            "columns": [{"key": "label", "label": panel["grain"].capitalize()},
                        {"key": "value", "label": m["label"], "unit": m["unit"], "align": "end"}],
            "rows": [{"key": r["key"], "cells": {"label": r["label"], "value": r["value"]}, "href": r["href"]}
                     for r in rows],
            "total": len(m["rows"]), "as_of": m.get("as_of"), "note": _note(scope, m), "scoped": _scoped(scope, m),
            "refs": m["refs"], "href": f"/metrics/{m['key']}?grain={panel['grain']}"}


@panel_type("cases")
def cases(conn, pack, d, panel, scope, w) -> dict:
    from . import worklist

    f = {**panel.get("filter", {}), "within": scope["id"]}
    out = worklist.rows(conn, **{k: v for k, v in f.items() if v is not None}, limit=panel.get("limit", 10))
    rows = out["rows"]
    named = {x for r in rows for x in (r.get("facility"), r.get("area"), r.get("asset"), *(r.get("subjects") or []))}
    labels = {k: v for k, v in out["labels"].items() if k in named}
    return {"cases": rows, "total": out["total"], "overdue": out["facets"].get("overdue", 0), "labels": labels,
            "scoped": True, "as_of": w["at"], "href": _list_href(f),
            "refs": [f"case:{r['item_id']}" for r in rows if r.get("item_id")]}


def _measures_table(conn, pack, panel, scope, w) -> dict:
    """Several measures cut by one grain: a row per grain value (in the first measure's order), a column per measure."""
    grain = panel["grain"]
    ms = [_value(conn, pack, k, scope, w, grain=grain) for k in panel["measures"]]
    first = ms[0]
    cells: dict[str, dict] = {}
    for i, m in enumerate(ms):
        for r in m["rows"]:
            row = cells.setdefault(r["key"], {"label": r["label"]})
            row[f"m{i}"] = r["value"]
    # the worst first where the first measure has a better direction (the steward's lowest scores), else the largest
    worst_first = first.get("better") == "higher"
    order = [r["key"] for r in sorted(first["rows"], key=lambda r: (r["value"] or 0) * (1 if worst_first else -1))]
    order += sorted(k for k in cells if k not in order)
    limit = panel.get("limit", FIGURE_ROWS)
    whole = [m for m in ms if not _scoped(scope, m)]
    notes = [n for n in dict.fromkeys((m.get("note") or "").replace(metrics.WHOLE, "")
                                      .strip(" ;") for m in ms) if n]
    return {"title": f"{' and '.join(m['label'] for m in ms)} by {grain}",
            "columns": [{"key": "label", "label": grain.capitalize()},
                        *({"key": f"m{i}", "label": m["label"], "unit": m["unit"], "align": "end"} for i, m in enumerate(ms))],
            "rows": [{"key": k, "cells": cells[k], "href": _row_href(first["key"], grain, k, scope)} for k in order[:limit]],
            "total": len(order), "as_of": first.get("as_of"), "scoped": not whole,
            "note": "; ".join((["Whole register"] if whole else []) + notes) or None,
            "refs": sorted({x for m in ms for x in m["refs"]}), "href": f"/metrics/{first['key']}?grain={grain}"}


@panel_type("narrative")
def narrative(conn, pack, d, panel, scope, w) -> dict:
    """The daily report for the window's last day: its narrative, review and checks are read by the page from the
    daily report's own routes; this says which day and where its review stands."""
    from . import daily_report

    day = w["at"]
    listed = next((r for r in daily_report.days(conn, 400) if str(r["day"]) == day), None)
    if listed is None:
        return {"title": "Daily report", "day": day, "status": None, "scoped": True,
                # what a reader can act on, not the developer command that closes a day (tour D6)
                "note": "Not closed yet: the daily close drafts this day's report for the ops lead to review.",
                "as_of": day}
    return {"title": "Daily report", "day": day, "status": listed["status"], "version": listed["version"],
            "ok": listed["ok"], "as_of": day, "scoped": True,
            "href": f"/cases/{listed['item_id']}" if listed.get("item_id") else None}


@panel_type("view")
def view_panel(conn, pack, d, panel, scope, w) -> dict:
    """One of the plant's own analyses (reports.VIEWS): the page draws it from its own read, for the whole register
    over its own period, whatever the report's scope and window."""
    return {"title": reports.VIEWS[panel["view"]], "view": panel["view"], "scoped": scope["id"] is None,
            "note": None if scope["id"] is None else "Whole register, over its own period"}

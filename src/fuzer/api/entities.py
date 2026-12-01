"""Entities and what hangs off them: values, limits, events, maps, drawings, documents, downtime, incidents."""

from datetime import date
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from fastapi.responses import (
    FileResponse,
)
from pydantic import BaseModel

from ..graph import edges, knowledge, queries
from . import deps
from .deps import get_conn
from .security import AuthenticatedRoute

router = APIRouter(route_class=AuthenticatedRoute)


@router.get("/entities")
def search(q: str = "", kind: str | None = None, limit: int = 50, total: bool = False, conn=Depends(get_conn)):
    """Entities matching `q`; with `total`, {hits, total} so a picker can say how many it is not showing (#1382)."""
    return queries.search(conn, deps.pack(), q, kind, limit, total)


@router.get("/entities/names")
def entity_names(id: list[str] = Query(default=[], max_length=200), conn=Depends(get_conn)):
    """What to call entities cited in text: each id's label and description. Unknown ids are left out."""
    return queries.names(conn, id)


@router.get("/entities/{fuzer_id}")
def entity(fuzer_id: str, as_of: date | None = None, per_group: int = 100, conn=Depends(get_conn)):
    if (ent := queries.entity(conn, fuzer_id, as_of, min(per_group, 1000), deps.pack())) is None:
        raise HTTPException(404, "unknown fuzer_id")
    return ent


@router.get("/entities/{fuzer_id}/hierarchy")
def entity_hierarchy(fuzer_id: str, levels: int = Query(2, ge=1, le=3), conn=Depends(get_conn)):
    """Where it sits (the chain above it) and what sits in it, `levels` deep, each node with the open work about it or
    anything in it and how many things in it are down now."""
    from ..ops import beneath

    if conn.execute("select 1 from entity where fuzer_id = %s", (fuzer_id,)).fetchone() is None:
        raise HTTPException(404, "unknown fuzer_id")
    return beneath.view(conn, fuzer_id, levels)


@router.get("/entities/{fuzer_id}/tabs")
def entity_tabs(fuzer_id: str, conn=Depends(get_conn)):
    """What each of an entity page's tabs holds, counting everything beneath it, so an empty tab is left off."""
    from ..ops import beneath

    if not (out := beneath.tabs(conn, fuzer_id)):
        raise HTTPException(404, "unknown fuzer_id")
    return out


@router.get("/entities/{fuzer_id}/summary")
def entity_summary(fuzer_id: str, conn=Depends(get_conn)):
    """The kept summary of this entity and everything beneath it, with whether it is past agents.summary_hours, and
    whether a new one can be written here (a provider is set up). Reading never calls a model."""
    from ..agents import summary
    from ..core import llm

    return {"summary": summary.latest(conn, fuzer_id), "can_write": llm.has_credentials("agents")}


@router.post("/entities/{fuzer_id}/summary/generate")
def entity_summary_generate(fuzer_id: str, by: str = "anonymous", conn=Depends(get_conn)):
    """Write a new summary, unless the kept one is still fresh (then that one comes back and nothing is called).
    Needs AI access: one short call on agents.summary_model."""
    from ..agents import summary
    from ..core import llm, usage

    if (kept := summary.fresh(conn, fuzer_id)) is not None:
        return {"summary": kept, "written": False}
    if not llm.configured("agents", person=True):
        raise HTTPException(503, "No AI provider is set up here, so a summary can't be written.")
    try:
        with usage.person():
            out = summary.write(conn, fuzer_id, by)
    except (RuntimeError, *llm.provider_errors("agents")) as e:
        raise HTTPException(502, llm.failed("The summary can't be written", e)) from None
    if out is None:
        raise HTTPException(404, "unknown fuzer_id")
    return {"summary": out, "written": True}


@router.get("/entities/{fuzer_id}/members")
def entity_members(fuzer_id: str, kind: str | None = None, limit: int = 100, offset: int = 0,
                   conn=Depends(get_conn)):
    """Members of a class (including subtypes) or instances of a model."""
    return queries.members(conn, fuzer_id, kind, min(limit, 1000), offset)


@router.get("/entities/{fuzer_id}/maintenance")
def entity_maintenance(fuzer_id: str, since: str | None = None, limit: int = 50, conn=Depends(get_conn)):
    """Notifications and work orders for a tag, equipment, model or class, with failure-mode counts."""
    return queries.maintenance(conn, fuzer_id, since, min(limit, 500))


@router.get("/entities/{fuzer_id}/history")
def entity_history(fuzer_id: str, limit: int = 50, conn=Depends(get_conn)):
    """How the source records behind this entity changed over time."""
    return queries.record_history(conn, deps.pack(), fuzer_id, min(limit, 500))


@router.get("/entities/{fuzer_id}/lineage")
def entity_lineage(fuzer_id: str, conn=Depends(get_conn)):
    """Where this entity's values came from (#875): its systems and records, the rule behind each value, reviewer
    choices, merges and splits, and the work and write-backs that touched it."""
    from ..graph import lineage

    if (out := lineage.lineage(conn, fuzer_id)) is None:
        raise HTTPException(404, "unknown fuzer_id")
    return out


@router.get("/entities/{fuzer_id}/spares")
def entity_spares(fuzer_id: str, conn=Depends(get_conn)):
    """Spare parts (SAP materials from equipment BOMs) with stock and the manual sections naming them."""
    return queries.spares(conn, fuzer_id)


@router.get("/entities/{fuzer_id}/context")
def entity_context(fuzer_id: str, conn=Depends(get_conn)):
    """What is known about the asset this entity is or belongs to, what is missing and what each gap prevents
    (P2.5); null for something that is not part of an asset."""
    from ..analysis import completeness
    from ..core import pack as packs
    from ..core.jsonsafe import plain

    out = completeness.of_asset(conn, fuzer_id, packs.current_pack(conn))
    if out:
        case = conn.execute("select item_id from exception_record where type = %s and key = %s and state = 'open'",
                            (completeness.TYPE.name, out["fuzer_id"])).fetchone()
        out["item_id"] = case["item_id"] if case else None
    return plain(out)


class PlacementAnswer(BaseModel):
    rel: str  # part_of, shown_on or applies_to
    target: str
    accept: bool
    by: str
    reason: str | None = None


@router.post("/entities/{fuzer_id}/placement")
def entity_placement(fuzer_id: str, body: PlacementAnswer, conn=Depends(get_conn)):
    """A steward's answer to a suggestion on the asset's context panel (P2.1d): accepted, it is linked now and by
    every rebuild after; rejected, it is never suggested or applied again."""
    from ..graph import placement

    if body.rel not in ("part_of", "shown_on", "applies_to"):
        raise HTTPException(400, "rel is part_of, shown_on or applies_to")
    for x in (fuzer_id, body.target):
        if not conn.execute("select 1 from entity where fuzer_id = %s and merged_into is null", (x,)).fetchone():
            raise HTTPException(404, f"no entity {x}")
    out = placement.decide(conn, fuzer_id, body.rel, body.target, body.accept, body.by, body.reason)
    conn.commit()
    return out


@router.get("/entities/{fuzer_id}/values")
def entity_values(fuzer_id: str, at: str | None = None, hours_before: int = 48, hours_after: int = 24,
                  direct: bool = False, conn=Depends(get_conn)):
    """Process values on a unit (or an incident's unit), or of one timeseries, around a time, from the
    time-series provider. `direct`: only the entity's own points, not its instruments'."""
    from ..analysis import values

    return values.around(conn, fuzer_id, at, min(hours_before, 24 * 30), min(hours_after, 24 * 30),
                         direct=direct, pack=deps.pack())


# The widest trend window: 30 days each side of the moment asked about. The event lanes drawn under a trend cover the
# same window, so the timeline accepts as much (a case whose evidence spans two months asked for 60 days and got a 400).
TREND_SIDE_MAX_HOURS = 24 * 30


@router.get("/entities/{fuzer_id}/trend-view")
def entity_trend_view(fuzer_id: str, at: str | None = None, hours_before: int = 48, hours_after: int = 24,
                      conn=Depends(get_conn)):
    """An entity's process values grouped by its equipment class's trend template (P5.12): each group a panel, each
    trace a measurement role on the unit or a neighbour, with the roles it expects and lacks."""
    from ..analysis import trend_view

    return trend_view.view(conn, fuzer_id, at, min(hours_before, TREND_SIDE_MAX_HOURS), min(hours_after, TREND_SIDE_MAX_HOURS),
                           pack=deps.pack())


@router.get("/entities/{fuzer_id}/trend-spec")
def entity_trend_spec(fuzer_id: str, at: str | None = None, hours_before: int = 48, hours_after: int = 24,
                      focus: str | None = None, case: int | None = None, compare: str | None = None,
                      conn=Depends(get_conn)):
    """An entity's trend as a spec, the one config every chart over time draws: its template's panels, every series
    worded with its unit and limits, the marks on the chart and the event lanes under it. `focus` (comma-separated
    series keys, points or roles) opens it on those series; `case` opens it on what the case's event was seen on,
    with the event shaded and its start marked (`ops.around.trend`). `compare` ("1d", "7d", "28d", "incidents") adds
    each series' values over the same hours earlier, or around the unit's past incidents, lined up on this window."""
    from ..analysis import trend_spec
    from ..ops import around

    keys = focus.split(",") if focus else []
    context = around.trend(conn, case) if case is not None else None
    return trend_spec.spec(conn, fuzer_id, at, min(hours_before, TREND_SIDE_MAX_HOURS),
                           min(hours_after, TREND_SIDE_MAX_HOURS), focus=[*keys, *(context or {}).get("focus", [])] or None,
                           marks=(context or {}).get("marks"), compare=compare, pack=deps.pack())


@router.get("/entities/{fuzer_id}/timeline")
def entity_timeline(fuzer_id: str, start: str, end: str, conn=Depends(get_conn)):
    """What happened on an entity's unit in a window, one lane per kind (P5.13a): alarms, operator log, cases,
    notifications and work orders, downtime and incidents, each event with the record it came from."""
    from datetime import datetime, timedelta

    from ..ops import timeline

    try:
        a, b = datetime.fromisoformat(start), datetime.fromisoformat(end)
    except ValueError as e:
        raise HTTPException(400, "start and end are ISO times") from e
    if b - a > timedelta(hours=2 * TREND_SIDE_MAX_HOURS, minutes=1):
        raise HTTPException(400, f"a timeline window is at most {2 * TREND_SIDE_MAX_HOURS // 24} days")
    out = timeline.lanes(conn, fuzer_id, start, end)
    if out.get("error") == "unknown entity":
        raise HTTPException(404, f"no entity {fuzer_id}")
    if "error" in out:
        raise HTTPException(400, out["error"])
    return out


@router.get("/entities/{fuzer_id}/limits")
def entity_limits(fuzer_id: str, at: str | None = None, conn=Depends(get_conn)):
    """Operating limits on a point or on every point of a unit: alarm limits by source, IOWs, the learned
    normal range, checks that fail and the latest excursions (#101)."""
    from ..analysis import limits
    return limits.for_entity(conn, deps.pack(), fuzer_id, at)


@router.get("/limits/issues")
def limit_issues(conn=Depends(get_conn)):
    """Limits that look wrong or are missing across the asset (#101)."""
    from ..analysis import limits
    return limits.issues(conn, deps.pack())


@router.get("/entities/{fuzer_id}/measurements/spec")
def entity_measurements_spec(fuzer_id: str, conn=Depends(get_conn)):
    """An entity's landed readings over their whole history as a trend spec: a panel per quantity and location."""
    from ..analysis import trend_spec
    from ..graph import measurements
    return trend_spec.from_measurements(measurements.for_entity(conn, fuzer_id))


@router.get("/entities/{fuzer_id}/measurements")
def entity_measurements(fuzer_id: str, quantity: str | None = None, since: str | None = None,
                        until: str | None = None, conn=Depends(get_conn)):
    """Landed measurements (well tests, lab results, wall thickness) on an entity, per quantity and location."""
    from ..graph import measurements
    return measurements.for_entity(conn, fuzer_id, quantity, since, until)


@router.get("/entities/{fuzer_id}/curves")
def entity_curves(fuzer_id: str, conn=Depends(get_conn)):
    """The OEM curves for an equipment model, or for the model of an equipment item or tag."""
    from ..sources import curves
    model = curves.model_of(conn, fuzer_id)
    return (curves.for_model(conn, model) if model else None) or {"model_id": model, "series": {},
                                                                  "waiting": curves.waiting(conn, model) if model else []}


@router.get("/entities/{fuzer_id}/trace")
def trace(fuzer_id: str, rel: str = "flows_to", direction: Literal["up", "down"] = "up",
          as_of: date | None = None, depth: int = 10, conn=Depends(get_conn)):
    return edges.trace(conn, fuzer_id, rel, direction, as_of, depth)


@router.get("/events")
def all_events(since: str | None = None, until: str | None = None, type: str | None = None, limit: int = 100,
               conn=Depends(get_conn)):
    return queries.events(conn, None, since, until, type, min(limit, 1000))


@router.get("/entities/{fuzer_id}/events")
def entity_events(fuzer_id: str, since: str | None = None, until: str | None = None, type: str | None = None,
                  limit: int = 100, conn=Depends(get_conn)):
    return queries.events(conn, fuzer_id, since, until, type, min(limit, 1000))


@router.get("/map")
def map_features(bbox: str | None = Query(None, description="min lon,min lat,max lon,max lat"),
                 kind: list[str] | None = Query(None), limit: int = 20000, conn=Depends(get_conn)):
    """Everything with a location, as GeoJSON (facilities, pipelines, wells, ...)."""
    from ..graph import spatial

    box = tuple(float(x) for x in bbox.split(",")) if bbox else None
    if box is not None and len(box) != 4:
        raise HTTPException(400, "bbox is min lon,min lat,max lon,max lat")
    return spatial.features(conn, box, kind, min(limit, 50000))


@router.get("/mapkit/token")
def mapkit_token(response: Response):
    """A short-lived Apple MapKit JS token for the maps, or {"token": null} when MapKit is not set up (the maps then
    use free tiles). The signing key stays on the server."""
    from ..core import mapkit

    response.headers["Cache-Control"] = "no-store"
    try:
        return mapkit.token()
    except mapkit.MapKitError as e:
        raise HTTPException(503, str(e)) from None


@router.get("/entities/{fuzer_id}/map")
def entity_map(fuzer_id: str, conn=Depends(get_conn)):
    """An entity's location and the located things linked to it, as GeoJSON (`focus` is the place shown). An entity
    with located things beneath it (a facility, an area) shows them all and the pipelines between them."""
    from ..graph import hierarchy, spatial

    beneath = hierarchy.subtree(conn, fuzer_id)
    if beneath:
        out = spatial.among(conn, [fuzer_id, *beneath])
        if len(out["features"]) > 1:
            own = any(f["id"] == fuzer_id for f in out["features"])
            return {**out, "focus": fuzer_id if own else None}
    return spatial.around(conn, fuzer_id)


@router.get("/entities/{fuzer_id}/along")
def entity_along(fuzer_id: str, conn=Depends(get_conn)):
    """What is along a pipeline or one of its segments, by station: its segments and the features an in-line
    inspection found on it (#61)."""
    from ..graph import positions

    return positions.along(conn, fuzer_id)


@router.get("/entities/{fuzer_id}/depths")
def entity_depths(fuzer_id: str, conn=Depends(get_conn)):
    """A well's trajectory from its directional survey, and its completion components by measured and true vertical
    depth (#61)."""
    from ..graph import positions

    return positions.well(conn, fuzer_id)


@router.get("/entities/{fuzer_id}/drawings")
def entity_drawings(fuzer_id: str, conn=Depends(get_conn)):
    """The P&ID sheets that show an entity, and the entity ids to highlight on them."""
    return queries.drawings_for(conn, fuzer_id)


@router.get("/documents/{fuzer_id}/drawing")
def document_drawing(fuzer_id: str, conn=Depends(get_conn)):
    """A P&ID drawing with what was read from it placed on the sheet (tags, line numbers, piping)."""
    from ..analysis import limits

    d = queries.drawing(conn, fuzer_id)
    if d is None:
        raise HTTPException(404, "no drawing for this document")
    return {**d, "checks": d["checks"] + limits.drawing_checks(conn, d["sheet"], deps.pack())}


@router.get("/documents/{fuzer_id}/image", include_in_schema=False)
def document_image(fuzer_id: str, conn=Depends(get_conn)):
    """The scanned drawing behind a P&ID document, if there is one."""
    row = conn.execute(
        """
        select r.payload->>'image_path' as path
        from crosswalk c join source_record r using (source, record_type, source_key)
        where c.fuzer_id = %s and c.source = 'pid' and r.payload ? 'image_path'
        """,
        (fuzer_id,),
    ).fetchone()
    if not row or not Path(row["path"]).is_file():
        raise HTTPException(404, "no image for this document")
    return FileResponse(row["path"], media_type="image/png")


@router.get("/downtime")
def all_downtime(since: str | None = None, until: str | None = None, limit: int = 50, planned: bool | None = None,
                 conn=Depends(get_conn)):
    return queries.downtime(conn, None, since, until, min(limit, 1000), planned)


@router.get("/downtime/ranking")
def downtime_ranking(by: Literal["tag", "class", "reason"] = "tag", since: str | None = None,
                     until: str | None = None, limit: int = 20, planned: bool | None = None, conn=Depends(get_conn)):
    return queries.downtime_ranking(conn, by, since, until, min(limit, 200), planned)


@router.get("/downtime/monthly")
def downtime_monthly(since: str | None = None, until: str | None = None, conn=Depends(get_conn)):
    """Lost oil per month, planned and unplanned apart (#1078)."""
    return queries.downtime_monthly(conn, since, until)


@router.get("/downtime/reason-checks")
def downtime_reason_checks(limit: int = 100, conn=Depends(get_conn)):
    return queries.downtime_reason_checks(conn, min(limit, 1000))


@router.get("/entities/{fuzer_id}/downtime")
def entity_downtime(fuzer_id: str, since: str | None = None, until: str | None = None, limit: int = 50,
                    conn=Depends(get_conn)):
    return queries.downtime(conn, fuzer_id, since, until, min(limit, 1000))


@router.get("/entities/{fuzer_id}/status")
def entity_status(fuzer_id: str, conn=Depends(get_conn)):
    """How the entity is doing right now: open work on it, the alarms sounding on it, its newest downtime and incident,
    a well's latest test. Open work and alarms are read as the 3D scene's status reads them (ops/status_now.py)."""
    from ..ops import exceptions, status_now
    return {"open_work": len(exceptions.listing(conn, subject=fuzer_id, limit=1000)),
            "alarms": len(status_now.alarms(conn, [fuzer_id]).get(fuzer_id, [])), **queries.status(conn, fuzer_id)}


@router.get("/entities/{fuzer_id}/profile")
def entity_profile(fuzer_id: str, conn=Depends(get_conn)):
    """What the asset is: maker, model and serial of the unit there now, its class, criticality, model and location."""
    return queries.profile(conn, fuzer_id)


@router.get("/incidents")
def all_incidents(since: str | None = None, until: str | None = None, limit: int = 50, conn=Depends(get_conn)):
    return queries.incidents(conn, None, since, until, min(limit, 1000))


@router.get("/upsets")
def all_upsets(status: str | None = "detected", kind: str | None = "process", limit: int = 50,
               conn=Depends(get_conn)):
    """Newest upsets, detected by default."""
    from ..ops import sre
    return sre.upsets(conn, status=status, kind=kind, limit=min(limit, 1000))


@router.get("/entities/{fuzer_id}/incidents")
def entity_incidents(fuzer_id: str, since: str | None = None, until: str | None = None, limit: int = 50,
                     conn=Depends(get_conn)):
    return queries.incidents(conn, fuzer_id, since, until, min(limit, 1000))


@router.get("/entities/{fuzer_id}/conversations")
def entity_conversations(fuzer_id: str, limit: int = 20, conn=Depends(get_conn)):
    """The chat threads about this asset (P5.8b): summary, fix and the link back to Teams."""
    return queries.conversations(conn, fuzer_id, min(limit, 100))


@router.get("/incidents/flare")
def incidents_flare(days: int = 365, conn=Depends(get_conn)):
    """The daily flare against its baseline and each flare episode with the records around it (#351)."""
    from ..analysis import flare_review
    return flare_review.review(conn, days=max(7, min(days, 1825)))


@router.get("/incidents/repeats")
def incident_repeats(days: int = 730, conn=Depends(get_conn)):
    """Repeat incidents per unit and the age of open linked corrective work (#350); linked work is a proxy."""
    from ..analysis import incident_followup
    return incident_followup.repeats(conn, days=max(30, min(days, 1825)))


@router.get("/incidents/{fuzer_id}/timeline")
def incident_timeline(fuzer_id: str, conn=Depends(get_conn)):
    return queries.incident_timeline(conn, fuzer_id)


@router.get("/incidents/{fuzer_id}/reading")
def incident_reading(fuzer_id: str, limit: int = 5, conn=Depends(get_conn)):
    """Document sections in scope of the incident's unit that cover its failure modes."""
    return knowledge.for_incident(conn, fuzer_id, min(limit, 50))


@router.get("/incidents/{fuzer_id}/similar")
def similar_incidents(fuzer_id: str, limit: int = 10, conn=Depends(get_conn)):
    return queries.similar_incidents(conn, fuzer_id, min(limit, 100))


@router.get("/documents/{fuzer_id}/file", include_in_schema=False)
def document_file(fuzer_id: str, conn=Depends(get_conn)):
    """The file behind a document (manual, guide, procedure): PDF, Markdown or text."""
    row = conn.execute(
        """
        select r.payload->>'file_path' as path
        from crosswalk c join source_record r using (source, record_type, source_key)
        where c.fuzer_id = %s and c.source = 'edms' and c.record_type = 'document'
        """,
        (fuzer_id,),
    ).fetchone()
    if not row or not row["path"] or not Path(row["path"]).is_file():
        raise HTTPException(404, "no file for this document")
    media = {".pdf": "application/pdf", ".md": "text/markdown; charset=utf-8"}.get(Path(row["path"]).suffix.lower(),
                                                                                 "text/plain; charset=utf-8")
    return FileResponse(row["path"], media_type=media)


@router.get("/knowledge/search")
def knowledge_search(q: str, ref: str | None = None, limit: int = 10, include_superseded: bool = False,
                     failure_mode: list[str] = Query(default=[]), conn=Depends(get_conn)):
    """Cited passages from manuals, guides, procedures and past incidents, optionally scoped to an
    entity (a Fuzer ID or any tag / well name) and what it relates to."""
    fid = queries.resolve_ref(conn, deps.pack(), ref) if ref else None
    if ref and not fid:
        raise HTTPException(404, f"nothing found for {ref!r}")
    return knowledge.search(conn, q, fid, min(limit, 50), include_superseded, failure_mode)


@router.get("/entities/{fuzer_id}/documents")
def entity_documents(fuzer_id: str, beneath: bool = False, conn=Depends(get_conn)):
    """The documents in this entity's scope, closest first; with `beneath`, then those that apply to anything in it."""
    own = knowledge.documents_for(conn, fuzer_id)
    return own + knowledge.documents_beneath(conn, fuzer_id) if beneath else own

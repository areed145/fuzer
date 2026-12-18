"""Who Cloudflare Access signed in, and owner-managed application access."""

import logging
from dataclasses import asdict
from datetime import UTC, datetime, timedelta
from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field

from ..core import access, clock, db, projects
from .security import assertion, csrf_check, identify

router = APIRouter(prefix="/auth")
log = logging.getLogger(__name__)


def _owner(request):
    person = identify(request)
    if person is None or not person.owner or not person.enabled:
        raise HTTPException(403, "Only an owner can manage sign-in access")
    return person


def _owner_or_inspector(request):
    """An owner, or the demo account reading an owner's page without changing it (#1068)."""
    person = identify(request)
    if person is not None and person.enabled and person.inspect and not person.owner:
        return person
    return _owner(request)


@router.get("/me")
def me(request: Request):
    if access.mode() == "local":
        identify(request)
        with db.connect() as conn:
            return {"mode": "local", "configured": True, "user": None,
                    "project": projects.current(conn), "projects": projects.stored(conn)}
    if not access.configured():
        return {"mode": "cloudflare", "configured": False, "user": None}
    token = assertion(request)
    with db.connect() as conn:
        try:
            person = access.authenticate(conn, token) if token else None
        except access.Unreachable as e:
            raise HTTPException(503, str(e)) from e
        except access.AccessError:
            person = None
        visible = access.projects_for(conn, person) if person else []
        here = projects.current(conn)
        needs_owner = not access.has_owner(conn)
    return {"mode": "cloudflare", "configured": True, "project": here,
            "user": None if person is None else {
                **asdict(person), "actor": person.actor, "permissions": sorted(person.permissions),
                "projects": visible, "acting_here": person.acting.get(db.scope().project or "", [])},
            "needs_owner": needs_owner, "logout": LOGOUT}


# Cloudflare Access ends its own session here, on the application's domain; Fuzer keeps none past it.
LOGOUT = "/cdn-cgi/access/logout"


@router.post("/logout")
def logout(request: Request):
    person = identify(request)
    if person:
        csrf_check(request, person)
        with db.connect() as conn:
            conn.execute("delete from access_session where token_hash = %s", (access.digest(assertion(request)),))
            access.event(conn, person.actor, "signed_out")
            conn.commit()
    return {"ok": True, "logout": LOGOUT}


class Setup(BaseModel):
    token: str = Field(min_length=32, max_length=512)


@router.post("/bootstrap")
def bootstrap(body: Setup, request: Request):
    person = identify(request)
    if person is None:
        raise HTTPException(400, "Owner setup requires Cloudflare Access sign-in")
    csrf_check(request, person)
    try:
        with db.connect() as conn:
            access.bootstrap(conn, person, body.token)
    except access.AccessError as e:
        raise HTTPException(403, str(e)) from e
    return {"ok": True}


@router.get("/access")
def administration(request: Request):
    """Accounts and application roles, for an owner. An inspector (the demo account) reads the same page with the
    sign-in identities (emails) left out."""
    person = identify(request)
    if person is not None and person.enabled and person.inspect and not person.owner:
        with db.connect() as conn:
            return {"accounts": [{**a, "tenant_id": "", "object_id": ""} for a in access.accounts(conn)],
                    "roles": conn.execute("select * from access_role order by name").fetchall(),
                    "permissions": access.PERMISSIONS}
    _owner(request)
    with db.connect() as conn:
        return {"accounts": access.accounts(conn),
                "roles": conn.execute("select * from access_role order by name").fetchall(),
                "permissions": access.PERMISSIONS}


class AccountUpdate(BaseModel):
    enabled: bool
    owner: bool = False
    roles: list[str] = Field(max_length=100)


@router.put("/accounts/{account_id}")
def account_update(account_id: str, body: AccountUpdate, request: Request):
    person = _owner(request)
    csrf_check(request, person)
    try:
        with db.connect() as conn:
            access.update_account(conn, person, account_id, **body.model_dump())
    except access.AccessError as e:
        raise HTTPException(400, str(e)) from e
    return {"ok": True}


class RoleUpdate(BaseModel):
    description: str = Field(min_length=1, max_length=500)
    permissions: list[str] = Field(max_length=20)


@router.put("/roles/{name}")
def role_update(name: str, body: RoleUpdate, request: Request):
    person = _owner(request)
    csrf_check(request, person)
    try:
        with db.connect() as conn:
            access.set_role(conn, person, name, **body.model_dump())
    except access.AccessError as e:
        raise HTTPException(400, str(e)) from e
    return {"ok": True}


class ProjectRoles(BaseModel):
    roles: list[str] = Field(max_length=100)


@router.put("/accounts/{account_id}/projects/{project}")
def project_roles_update(account_id: str, project: str, body: ProjectRoles, request: Request):
    """An account's application roles in one project (owners only; owners already span every project)."""
    person = _owner(request)
    csrf_check(request, person)
    try:
        with db.connect() as conn:
            access.set_project_roles(conn, person, account_id, project, body.roles)
    except access.AccessError as e:
        raise HTTPException(400, str(e)) from e
    return {"ok": True}


class AreaGrants(BaseModel):
    areas: list[str] = Field(max_length=500)


@router.put("/accounts/{account_id}/projects/{project}/areas")
def areas_update(account_id: str, project: str, body: AreaGrants, request: Request):
    """Narrow an account to areas of one project's register (owners only; an empty list gives back the whole
    project). Reading is never narrowed; acting on work outside the areas is refused at the server (D7)."""
    person = _owner(request)
    csrf_check(request, person)
    with db.connect() as conn:
        try:
            scope = projects.scope(conn, project)
        except projects.ProjectError as e:
            raise HTTPException(404, str(e)) from None
    try:
        with db.use(scope), db.connect() as conn:
            access.set_areas(conn, person, account_id, project, body.areas)
    except access.AccessError as e:
        raise HTTPException(400, str(e)) from e
    return {"ok": True}


class Groups(BaseModel):
    groups: list[str] = Field(max_length=100)


@router.put("/accounts/{account_id}/projects/{project}/groups")
def groups_update(account_id: str, project: str, body: Groups, request: Request):
    """Put an account in groups in one project (owners only); a group sees the document classes restricted to it."""
    person = _owner(request)
    csrf_check(request, person)
    try:
        with db.connect() as conn:
            projects.scope(conn, project)
            access.set_groups(conn, person, account_id, project, body.groups)
    except projects.ProjectError as e:
        raise HTTPException(404, str(e)) from None
    except access.AccessError as e:
        raise HTTPException(400, str(e)) from e
    return {"ok": True}


def _document_scope(project: str):
    with db.connect() as conn:
        try:
            return projects.scope(conn, project)
        except projects.ProjectError as e:
            raise HTTPException(404, str(e)) from None


@router.get("/projects/{project}/document-groups")
def document_groups(project: str, request: Request):
    """The document classes restricted to a group in one project, and every class its register holds with how
    many documents (owners; the demo account reads it)."""
    _owner_or_inspector(request)
    with db.use(_document_scope(project)), db.connect() as conn:
        classes = conn.execute(
            "select g.value #>> '{}' as doc_type, count(*) as documents from golden g "
            "join entity e on e.fuzer_id = g.fuzer_id and e.kind = 'document' and e.merged_into is null "
            "where g.field = 'doc_type' group by 1 order by 1").fetchall()
        return {"restricted": access.document_groups(conn, project), "classes": classes}


class DocumentGroups(BaseModel):
    restricted: dict[str, str] = Field(max_length=200)


@router.put("/projects/{project}/document-groups")
def document_groups_update(project: str, body: DocumentGroups, request: Request):
    """Restrict document classes in one project to groups (owners only); a class left out is open again."""
    person = _owner(request)
    csrf_check(request, person)
    _document_scope(project)
    try:
        with db.connect() as conn:
            access.set_document_groups(conn, person, project, body.restricted)
    except access.AccessError as e:
        raise HTTPException(400, str(e)) from e
    return {"ok": True}


@router.get("/audit")
def audit_export(request: Request, project: str | None = None, since: datetime | None = None,
                 until: datetime | None = None, format: Literal["json", "csv"] = "json",
                 limit: int = Query(10000, ge=1, le=100000)):
    """One project's audit record for a window (owners only; default the last 30 days of the request's project).
    The export itself is recorded."""
    from ..core import audit

    person = _owner(request)
    until = _aware(until) or datetime.now(UTC)
    since = _aware(since) or until - timedelta(days=30)
    with db.connect() as conn:
        project = project or projects.current(conn)
        try:
            scope = projects.scope(conn, project)
        except projects.ProjectError as e:
            raise HTTPException(404, str(e)) from None
    with db.use(scope), db.connect() as conn:
        try:
            rows = audit.record(conn, project, since, until, limit)
        except audit.AuditError as e:
            raise HTTPException(400, str(e)) from None
        access.event(conn, person.actor, "audit_exported", project=project, since=since.isoformat(),
                     until=until.isoformat(), rows=len(rows), format=format)
        conn.commit()
    if format == "csv":
        name = f"fuzer-audit-{project}-{since:%Y%m%d}-{until:%Y%m%d}.csv"
        return Response(audit.to_csv(rows), media_type="text/csv",
                        headers={"Content-Disposition": f'attachment; filename="{name}"'})
    return {"project": project, "since": since, "until": until, "rows": rows}


@router.get("/audit/coverage")
def audit_coverage(request: Request, project: str | None = None):
    """Which records the audit reads, which keep every change, and which are left out and why (owners; the demo
    account reads it)."""
    from ..core import audit

    _owner_or_inspector(request)
    with db.connect() as conn:
        try:
            scope = projects.scope(conn, project or projects.current(conn))
        except projects.ProjectError as e:
            raise HTTPException(404, str(e)) from None
    from ..core import retention

    with db.use(scope), db.connect() as conn:
        return {**audit.coverage(conn), "retention": retention.policy(conn)}


def _aware(value: datetime | None) -> datetime | None:
    return clock.aware(value) if value is not None else None

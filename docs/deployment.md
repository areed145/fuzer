# Deployment and settings

## Guided setup and readiness

Open **Sources > Source readiness** with configure permission to connect, test,
ingest, monitor freshness and recover failed loads. The existing dataset list owns readiness;
Systems & connections owns deliberate tests, and Jobs owns scheduler/run diagnostics.
**Settings -> Readiness** owns deployment/sign-in references, application defaults,
optional AI/limits and restart requirements. Tower and Settings link to these destinations without duplicating
configuration. Refresh reads existing configuration and
diagnostics only; it does not call AI, test credentials, load data or restart processes.
Readers retain browser Appearance settings but cannot retrieve facility configuration.

**Configuration** is the existing audited settings editor, with effective project/global/legacy
environment/default provenance. Legacy source-seeding settings remain compatible for old integrations,
but their duplicate UI editors are retired: use **Sources -> Systems & connections** for endpoints
and secret references. Deliberate connection tests contact the service, may read sample rows and
store their outcome; a test is not a load or freshness check. Editing a connection invalidates its
previous test. Changing a deployment secret also requires retesting, since Fuzer cannot observe
external credential rotation.

Settings marked **next use** apply to subsequent reads after cache refresh, not already-running
work. **Restart** settings require the affected API/agent or scheduler process to restart.
This screen does not track applied runtime generations or offer hosting restart/secret management.
Public origin, Microsoft app registration, database connectivity and secret values remain deployment
operator responsibilities. Credential presence does not verify login, provider reachability, model
access or a spending ceiling. Keep provider-side budgets as well as application limits.

The browser admits at most two API requests at a time and shares identical in-flight read-only
requests within the same session. Waiting is bounded (32 requests, 30 seconds); overflow or timeout
is shown as an actionable error. Server admission remains four concurrent requests by default,
shared across tabs/visitors, and rejects overload with 429 and Retry-After. Requests are never
automatically replayed: especially do not retry mutations or paid calls after an uncertain result.

Running Fuzer, its configuration and how it performs at size.

## Configuration

`.env` holds the database, project, secrets and deployment trust/bootstrap configuration
(Microsoft application registration and the canonical public URL). Operational tunables are
settings: change them on the Settings page or with `fuzer settings set <key> <value>`.
A project's value beats the global one, which beats the default. [Settings](settings.md) lists them all.

Reference: [command line](cli.md), [database schema](schema.md).

## Render

`render.yaml` configures the **existing Ocant test deployment**, keeping the
`fuzer` web service and `fuzer-db` database names. Sync that Blueprint rather
than creating a second service/database. The default `Dockerfile` builds the
React UI and generates all synthetic Ocant exports, drawings, documents and the
process model **inside the image**. The data therefore survives container
replacement; generating files only in a Render shell does not.

The service uses a paid 2 GB plan for the API, Dagster webserver/daemon and agent
worker, and **no persistent disk**. Review billing before syncing. Every start writes
`DAGSTER_HOME=/var/lib/fuzer/dagster/dagster.yaml` (on the container's own, throwaway
filesystem) so Dagster's run, event and schedule storage lives in `fuzer-db` (schema
`dagster`): the API, webserver, daemon and every run process share it. Run output
(compute logs) is not kept; it goes to the service log. Sensor and schedule
ticks are purged after 14 days (skipped sensor ticks after 3). The Jobs page reads
that same instance, including daemon heartbeats.
Dagster's port 3000 listens on loopback only; Render exposes only the API on
`$PORT`. The supervisor logs child output to Render, propagates shutdown, and
exits if any required child dies so Render restarts the whole runtime.
The Jobs page only offers an external Dagster link when `FUZER_DAGSTER_URL` is
configured with a browser-accessible URL; it never exposes the server's loopback
address to remote users.

### Reading the service log

The supervisor reads every line its processes print (stdout and stderr of the API, the Dagster webserver and daemon
with their runs, the agent workers, and its own, including the traceback if it stops) and still prints it, so the
host's console log (`docker logs`) is unchanged. Each line is also stored in `fuzer.service_log` with its service,
level and instance, after masking credentials: URL passwords, bearer tokens, API keys, `password=`/`token=`-style
values and the literal value of every secret-named environment variable. Lines are kept one day (at most 200,000).

Administrators read it at **Settings > Logs** (live every 3 s, filter to errors, warnings and errors, a service, a
window or text). A session diagnosing the live site, signed in as an administrator or the demo account, reads the
same lines from `GET /settings/logs?level=error&minutes=60` (also `service`, `q`, `after=<id>` for only newer
lines, `limit` up to 5000). Only the deploy runtime (`python -m fuzer.cli.deploy`, the image's command) records
lines; `fuzer up` on a laptop does not.

### Zero-downtime deploys

The service has no disk, so Render deploys without dropping the site: it starts the
new instance, waits for `/health`, moves traffic to it, then stops the old one. A
persistent disk would force Render to stop the old instance first (about a minute
down on every merge), so keep anything a later instance needs in `fuzer-db`:

- Dagster's runs, events and schedules: schema `dagster`.
- When an instance was told to stop, so a run a deploy cut short isn't reported as a failure: `fuzer.deploy_stop` (`fuzer.ops.stops`).
- Earlier builds' files, so a page opened before a deploy still loads its parts: `fuzer.kept_asset`, gzipped, dropped a week after no build names them (`fuzer.core.kept_assets`).

For a few minutes both instances run. The new one serves pages as soon as it has
seeded, but it holds the Dagster daemon and the agent workers until the old one has
stopped (an advisory lock the running instance holds for its lifetime,
`fuzer.cli.deploy.take_over`), so no schedule fires twice and the runs it ends at
startup are really orphaned. Do not scale to more than one instance: the lock keeps
the scheduled work on one, but the startup seeding and the Dagster webserver assume
one.

### Initial load and upgrades

Startup applies schema migrations, then loads Ocant if the register is empty,
even when the API has already created its tables. A database marker and advisory
lock make interrupted loads retryable and completed loads one-time. A built Ocant
register keeps its settings and reviewer decisions, and every deploy brings it up
to date: startup registers new built-in mappings, never over a person's edit,
loads exports that changed in the image, and rebuilds if anything did. This runs
before the API starts, so a deploy that changes data takes longer to come up. A
failure here is logged as `Data refresh failed` and the service starts on the
register it has; it isn't retried, so inspect Sources, then redeploy or run
`fuzer ingest` deliberately. The previous instance keeps serving until this finishes. A new image can change document text, and with a key
the startup readers then pay to read those sections. Other
assets or unidentified pre-existing source data cause a clear startup failure:
there is **no automatic reset**, on first boot or on subsequent redeploys.
Zero-record ingestion is an error, not a successful bootstrap.

For an existing dashboard-managed service, remove any custom Docker Command
override so the image runs `python -m fuzer.cli.deploy --bundle /app/fakeplant/bundles/ocant`, detach any persistent
disk (it forces downtime on every deploy), and set these environment values (or sync the Blueprint):

| Variable | Value |
|---|---|
| `FUZER_DATABASE_URL` | Existing `fuzer-db` internal connection string (injected by Blueprint) |
| `DAGSTER_HOME` | `/var/lib/fuzer/dagster` |
| `FUZER_GITHUB_ISSUES_TOKEN` | Optional: a fine-grained GitHub token for this repository with Issues: read and write. With it, a crash in any process (supervisor, API, workers, Dagster), a 500 and a failed Dagster run open an `auto-report` issue, deduplicated by fingerprint (`fuzer.core.bugreports`) |
| `FUZER_GITHUB_ISSUES_REPO` | The repository those issues go to, as `owner/name` |
| `FUZER_FRAMED_BY` | Optional: the origin of one other site, such as `https://conn.example.net`, whose pages may show Fuzer in a frame. Fuzer then leaves its own menu out there. Without it only Fuzer itself can. Sign-in works in the frame when both are under one domain |
| `MAPKIT_TEAM_ID` | Optional: your Apple Developer Team ID. With all three `MAPKIT_*` set, every map draws on Apple Maps (MapKit JS); without them the maps use Google's public roadmap, satellite and terrain tiles (`fuzer.core.mapkit`) |
| `MAPKIT_KEY_ID` | The Key ID of a key created under Certificates, Identifiers & Profiles → Keys with MapKit JS enabled |
| `MAPKIT_PRIVATE_KEY` | That key's `.p8` file contents. The server signs 30-minute tokens with it, bound to `FUZER_PUBLIC_URL`; the key never reaches the browser |

### Jobs on their own service (optional)

By default one service runs everything (`FUZER_ROLE` unset, or `all`), so every scheduled run shares the web
service's CPU with page requests. To keep them apart, run the same image twice against the same database:

| Service | `FUZER_ROLE` | Runs |
|---|---|---|
| Web service | `web` | The API and the Dagster webserver behind "Open in Dagster" |
| Background worker | `worker` | The Dagster daemon, every run it starts, the agent workers and the startup readings |

Both need `FUZER_DATABASE_URL` and the same provider keys. Dagster's run, event and schedule storage is in
Postgres, so the Jobs page and run history work from either service. Run output (compute logs) goes to the log of
the service that ran it, the worker. Both
services seed at start, one after the other (an advisory lock).

Remove stale `FUZER_PROJECT`, `FUZER_PACK`, `FUZER_DATA_DIR`, `FUZER_TIMESERIES` or other asset-specific
overrides: each deploy registers the `--bundle` facility as the database's first project from its seed bundle,
and its pack, exports folder and time-series provider come from the project (P1.6). A leftover
`FUZER_DATA_DIR` still overrides the first project's folder, with a deprecation warning in the log. Deploy the merged
revision from the branch Render actually tracks. Once it starts, `/health`
should report `{"ok":true,"pack":"ocant"}` and, after approved sign-in, `/stats` should have nonzero records
and entities. The logs should show `OCANT sample loaded` on the first empty load,
and on later starts `already initialized` followed by `Data refreshed` or `Data unchanged`. Jobs should show a live daemon. Source
timestamps are historic demo data, so freshness warnings are not live plant
outages. Do not use `fakeplant demo`, `fuzer reset` or `up --fresh` as a startup
command. If a test database truly needs wiping, verify its Render identity and
reset it explicitly once, outside normal startup.

### Credentials and scheduled costs

Set `ANTHROPIC_API_KEY` as a **secret environment variable** on the Render service
and redeploy. The Blueprint prompts for it (`sync: false`) but does not store its
value in Git. Alternatively, create a Render environment group such as
`fuzer-secrets`, add the key there, and link the group to this service; avoid a
duplicate service-level key overriding the group's value. All children inherit
the same environment. Without a key, the API and Dagster start, but Ask is
unavailable and the agent worker is explicitly not started.

Credentials are not encrypted DB values: source connections and secret settings
store **references**, such as `env:FUZER_PI_PASSWORD`, `env:FUZER_ADX_TOKEN` and
`env:FUZER_ALERT_WEBHOOK`. Configure actual values in Render's secret environment
or linked group; do not paste them into SQL, source YAML or committed `.env`
files. Sources -> connections shows `resolves` and supports connection tests.
Settings edits models, limits, schedules and secret references, not the Anthropic
key itself. Local reference/configuration rows can be recreated on Render, but
local `.env` values do not transfer with the database. Synthetic Ocant needs no
PI or ADX credentials.

Dagster starts the repository's default schedules and sensors, and the worker
runs workflow agent steps against the same Postgres. With a key, scheduled
Claude reading/diagnosis/reporting can incur charges. Review caps/models in
Settings and schedules in Jobs before leaving it running. After loading, startup
reads uncached logs, drawings, document sections and datasheets for each project
in the background, then rebuilds with the results. This can incur charges on the
first start with a configured provider; unchanged cached inputs are not read
again on redeploy. Without a configured provider, startup reports what remains
unread and makes no model calls. Cached readings left unapplied by an interrupted
start are rebuilt without reading them again. Reader failures are logged, not
retried automatically; inspect recorded readings before a deliberate retry.
The API does not wait for these reads. This is fictional test data, not a live facility.

### Microsoft sign-in and first owner

The default mode is **fail-closed Microsoft sign-in**. A missing application registration
leaves the login page available with an explanatory setup message, but blocks data and
execution APIs. `/health` is public and is not an authentication-readiness check.

The deployment owner performs this setup once; visitors need no API key or CLI:

1. Register a **Web** application in Microsoft Entra, choosing **Accounts in any organizational
   directory and personal Microsoft accounts** (`AzureADandPersonalMicrosoftAccount`).
   Fuzer uses the `common` authority, authorization code flow, PKCE and nonce/state validation
   through MSAL. It requests sign-in scopes only, not Microsoft Graph access.
   Registering the app requires access to an Entra tenant; this does not mean users need a
   corporate Microsoft account. Check Microsoft's current tenant-creation eligibility if
   you do not already have a tenant.
2. Set `FUZER_PUBLIC_URL` to the exact HTTPS origin of the existing Render service, with no
   trailing path. Register that origin plus `/auth/callback` as the Web redirect URI.
   Set `FUZER_MICROSOFT_CLIENT_ID` to the application ID and
   `FUZER_MICROSOFT_CLIENT_SECRET` to the secret **value**, in Render's secret settings.
   Do not enable implicit grants or put credentials in the repository/browser.
3. Keep `FUZER_AUTH_MODE=microsoft`. The Blueprint generates a random
   `FUZER_OWNER_BOOTSTRAP_TOKEN`; for an existing dashboard-managed service, configure
   a cryptographically random secret at least 32 characters long. Never share it in chat.
4. Sign in with the Microsoft account that should own Fuzer. On the approval page, enter
   the owner setup code from Render. Only someone who both signs in and possesses that
   secret can become the initial owner. The transaction refuses bootstrap once any owner
   exists. Remove the bootstrap secret after setup.
5. In **Settings -> Users -> Accounts & access**, approve additional accounts after their first sign-in and
   assign application roles. Add a second trusted owner for recovery. No account is
   automatically approved based on email, name, domain, or being the first visitor.
   Microsoft controls password/passkey/Authenticator behavior; Fuzer does not collect
   passwords or require a particular Microsoft MFA policy.

### Passkey sign-in through Cloudflare Access

On fuzer.kk6gpv.net, Fuzer signs in the way the other kk6gpv.net sites do: with a passkey (Face ID, Touch ID, or a
phone's passkey by QR code) through Cloudflare Access and Pocket ID. Fuzer never sees the passkey; Access does the
login and hands Fuzer a signed token.

1. In Cloudflare Zero Trust, add `fuzer.kk6gpv.net/auth/passkey` as a destination of an Access application (on
   kk6gpv.net, the **Site sign-in** app). Only that path is guarded; the rest of Fuzer stays behind its own session.
2. Set `FUZER_ACCESS_TEAM_DOMAIN` (e.g. `kk6gpv.cloudflareaccess.com`) and `FUZER_ACCESS_AUD` (that application's
   audience tag, which is not a secret). The sign-in page then shows **Sign in with a passkey**, which opens
   `/auth/passkey`. Fuzer checks the token's signature against the team's published keys, its audience, issuer and
   expiry, and starts its own session for the account with the email Access verified.
3. A new email gets a new account that waits for an owner's approval, like a new Microsoft account. To keep an
   existing Microsoft account (owner status, roles, history), sign in with Microsoft and then choose **Sign in with a
   passkey from now on** in the account menu: one browser proves both, so the passkey joins that account. A passkey
   account nobody has approved yet gives way to it. Nothing is ever linked by email or name alone.
4. Without the Microsoft variables (removed, or `FUZER_MICROSOFT_CLIENT_ID` set empty) the passkey is the only
   sign-in. Opening Fuzer then goes straight through Access, which lets a browser already signed in to another
   kk6gpv.net site pass without a prompt. The sign-in page shows only after signing out or when a sign-in fails; the
   demo account's form is there, at `/#/?signin=out`.
5. If Microsoft is off before the owner linked their passkey, nothing is lost: open Fuzer with the passkey once (the
   account waits for approval), then run `fuzer owner-passkey` on the server (on kk6gpv.net,
   `docker exec web-fuzer-1 fuzer owner-passkey`). It moves the one Microsoft owner's account, with its access and
   history, to that passkey. It refuses if there is more than one Microsoft owner, or if an owner already uses a
   passkey; `--email` picks the account when several are waiting.

### Demo account (optional)

For demonstrations and automated checks of a live deployment (for example a Claude
session testing the site), Fuzer has one non-Microsoft account, **Demo account**
(audit actor `user:demo`). It is off unless the deployment holds `FUZER_DEMO_TOKEN`,
a cryptographically random secret of at least 32 characters, set in Render's secret
settings and never in the repository or chat. Microsoft stays the sign-in for people.

- `POST /auth/demo` with `{"token": "<FUZER_DEMO_TOKEN>"}` returns a normal session
  cookie and CSRF value; a wrong token is refused and leaves no account or session.
  `scripts/demo_login.py` does this and saves a Playwright storage state for screenshots.
- While it is on, the sign-in page also takes the username `demo` and password `demo`
  (`POST /auth/password`), so the site can be shown and checked without Microsoft. Set
  `FUZER_DEMO_PASSWORD` to use another password. Both sign-ins open the same account.
- The first sign-in creates the account enabled with the `operator` and `ai_user` roles in the
  projects named by `FUZER_DEMO_PROJECTS` (comma-separated; default every project the
  database holds, which on the demo deployment are Ocant, Kestrel and Harrier).
  It cannot open other projects unless an owner grants them.
- It can go anywhere and change no configuration. It opens every page, including
  Sources, Ontology, Jobs, Settings and Users, and those pages say "View only". It can
  never be an owner or hold `configure`, whatever roles an owner gives it, so the
  server refuses any change to users, settings, systems, connections or routing. A data
  steward's day-to-day fixes are the exception: it can rerun or load a dataset, profile
  it, add a suggested check, pause or resume it, test a connection, approve, discard or
  roll back a mapping version, rematch and rebuild (`STEWARD_ACTIONS` in
  `api/security.py`), so the data steward's jobs can be shown end to end. The Users page
  shows it accounts without their Microsoft identifiers. It holds `ai_user` too, so a
  demonstration can ask IQ (each question is a paid model call); an account made before
  this gets it once on its next sign-in, and an owner can take it away on Users.
- It can be any role. It holds every human workflow role, so My work shows every
  queue, until someone picks one under **Acting as** in the sidebar (an operator, the
  ops lead, a data steward). The pick is kept on that sign-in's session, per project, so
  two people demonstrating at once each keep their own role, queue and Tower
  (`PUT /work/me/roles`, demo account only; an empty list is every role again). What is
  its own follows the pick: acting as the ops lead it isn't shown an operator's field job,
  and the pick holds in its other fields' lists too.
- A lead covers for another lead: a case in a lead's queue (the ops lead's, or one a site
  has other queues escalate to) that another person holds can be acted on by anyone holding
  that role, so the IOC lead on shift can close out a job that came back from the field
  to another lead. A job in the field stays with whoever is doing it.
- Every sign-in and action is recorded as `user:demo`. Its sessions last at most
  12 hours. An owner can disable it on Users; removing `FUZER_DEMO_TOKEN` ends its
  live sessions as well as further sign-ins.

Accounts are bound to Microsoft's validated tenant ID and object ID, not mutable email
addresses or display names. An owner has every application permission and all current
and future **human** workflow roles, without impersonating an automated agent.
Application roles (`reader`, `operator`, `administrator`, `ai_user`, plus owner-defined
roles) are separate from extensible routing roles in **Users -> Workflow assignments & routing**. New application
roles combine registered permissions; new permission types require an explicit server
policy and tests. Only owners can grant application access or create owners; the last
enabled owner cannot be removed. Disabling an account revokes its sessions.
Configuration administrators may manage workflow routing without granting application access.
Assign human workflow roles directly from the signed-in account using its stable roster identity;
legacy names remain separate and must not be matched by display name. Disabling an account preserves
saved assignments but removes effective workflow access; use workload/coverage for deliberate handoff.
Work context means presentation focus, never a permission or routing change. Context selection and
Home personalization are deferred; there is no separate editable persona registry.

Signed-in approved users operate the **shared** synthetic facility, not isolated per-user
plant copies. Assistant conversations, uploaded images, questions and answers are scoped
to their creator, including continuation, retrieval and deletion. Deliberately learned
facility memory (including **Yes & share learning** ratings), workflow history and charts remain shared product evidence; do not
use this demonstrator for sensitive information.

Server checks cover all data/execution routes, including administrative GET previews,
provider-backed previews, mutations and workflow-role checks. Audit actors come from
the server session, not a browser-supplied `by`. Sessions use hashed opaque tokens in
Postgres with absolute expiry, Secure/HttpOnly/SameSite cookies, revocation and CSRF
confirmation for mutations and paid GET previews. No provider tokens are persisted.

**Bounds:** the single-instance API limits simultaneous authenticated requests and
32 MB request bodies (the existing four 5 MB images plus base64/JSON overhead).
HTTP route database connections have a 30-second statement timeout. Settings control API concurrency,
assistant question concurrency/time limits and session lifetime. Assistant input/output
and reader token limits remain in force; scheduled diagnosis retains its existing spend
caps. AI permission permits charges, not unlimited anonymous access. These controls are
resource bounds, **not a hard cumulative dollar budget**; use provider-side spend limits
for an account-wide ceiling, including scheduled/background work.

Remote HTTP MCP is intentionally refused in Microsoft mode: no second unauthenticated
execution surface is published. Trusted in-process agents and local stdio MCP keep working.
HTTP MCP is restricted to explicit local mode and loopback; supporting remote authenticated
MCP later requires its own validated authorization design, not an open bind.

For trusted development only, explicitly set `FUZER_AUTH_MODE=local` and bind to loopback.
That mode retains attribution-only names, rejects non-loopback HTTP requests and is
refused on Render. It is not a production fallback. Public API documentation endpoints
are disabled; reference documentation is shipped separately.

Repository changes, opening a PR and merging do not themselves verify a live Render
deployment. Before sharing a deployed revision, verify fresh-session login and approval,
owner administration, desktop/mobile Ocant navigation, and rejected unauthorized writes.

### Deploying and rolling back at a shift-safe time

A deploy restarts the service, and startup can take minutes when the deploy changes data (see Initial load and
upgrades). The board and the phones are unavailable while it does. So a deploy the IOC depends on goes out between
shifts, and a bad one is rolled back the same way.

1. **Agree a window with the IOC lead.** Use a gap between shifts, after the handover is acknowledged. Check the Jobs
   page first: let a running `refresh_all` or `day_close` finish, since a deploy interrupts it.
2. **Check the deploy before the window.** CI is green on `main`, and Settings > Onboarding shows the Go live step
   complete (or `uv run fuzer onboarding`). Note the commit that is live now, from the service's Events tab: it is
   what a rollback returns to.
3. **Deploy.** Render deploys `main` when it changes. To hold a change for the window, turn off auto-deploy on the
   service and use Manual Deploy, then Deploy latest commit, in the window.
4. **Confirm it is up.** The startup log says `already initialized; keeping settings and reviewer decisions`, not a fresh load. Then
   check `/health`, sign in, open the Board and one dispatched job on a phone. If startup logged `Data refresh failed`,
   the service is running on the register it had: open Sources before deciding to roll back.
5. **Roll back if it isn't right.** In the service's Events tab, choose the deploy noted in step 2 and Rollback. A
   rollback redeploys the earlier image only; it does not roll back the database. The earlier image re-applies its
   own schema on start, which only adds what is missing, so tables and columns the newer image added stay and are
   ignored. Decisions recorded since the deploy are kept. If the bad deploy damaged data rather than code, restore
   instead (Restoring at a shift-safe time, below).
6. **Tell the incoming shift** what changed, or that it was rolled back, in the handover notes.

## Backup and restore

Everything a shift would miss lives in `fuzer-db`:

- every project's schema (`public` for the first project, `proj_<name>` for the others), with its register, cases, work, decisions and readings;
- the shared `fuzer` schema, with accounts, grants, settings and access events;
- the `dagster` schema, with run history and schedules.

The service has no disk. The synthetic exports come with the image. So a recovery is a database recovery.

### What Render keeps

| What | Kept | How it is restored |
|---|---|---|
| Point-in-time recovery of `fuzer-db` | Last 3 days on a Hobby workspace, 7 on Pro or higher. None on the Free database plan. | Render creates a **new** database as it was at a time you pick, at least 10 minutes ago. The original is left as it is. |
| Logical exports of `fuzer-db` | 7 days. Made on demand from the database's Recovery page, never automatically. | `pg_restore` into an **empty** database. |

Nothing is copied off Render. A copy older than 7 days, or one that survives losing the Render account, would need a scheduled `pg_dump` to outside storage. That is a paid service and isn't set up.

### What a restore loses

A restore loses everything written after the restore point:

- decisions, case notes and closed work;
- settings changes, sign-ins and grant changes;
- Dagster run history.

Before you retire the original database, export its audit record since the restore point. That list is what the shift has to redo:

```bash
FUZER_DATABASE_URL='<original database external URL>' \
  uv run fuzer audit export --since <restore point, UTC> --format csv --out lost-since-restore.csv
```

Rows marked `latest only` show a record's latest state, not every change to it ([the audit record](ot-security.md)).

### Restoring at a shift-safe time

1. **Agree a window with the IOC lead.** Use a gap between shifts. Tell the outgoing shift that the board is about to go stale, and tell them when to stop recording decisions.
2. **Pick the restore point.** Choose the last time before the bad deploy, bad import or lost data. Render's Events tab and the audit record of the current database show when that happened.
3. **Create the recovery database.** In Render, open `fuzer-db`, then Recovery, then Restore, and choose the point. Keep the existing settings so the plan and allow list match.
4. **Check the recovery database before switching.** Run the commands below against its external URL. `fuzer projects list` should name every project. The audit record should end just before the restore point:

   ```bash
   FUZER_DATABASE_URL='<recovery database external URL>' uv run fuzer projects list
   FUZER_DATABASE_URL='<recovery database external URL>' \
     uv run fuzer audit export --since <restore point minus a day> --format csv | tail -5
   ```

5. **Export what will be lost** from the original database (the command above).
6. **Switch the service.** Set `FUZER_DATABASE_URL` on the `fuzer` web service to the recovery database's *internal* URL, then redeploy. `render.yaml` reads the URL from the database named `fuzer-db`. Until `fromDatabase.name` is changed to the recovery database in a merged PR, a Blueprint sync points the service back at the original. Don't sync in between.
7. **Confirm the service is back.** The startup log should show `already initialized`, not a fresh load. Then check `/health`, sign-in, and the Board for the last decision before the restore point.
8. **Hand over.** Give the shift `lost-since-restore.csv` to redo. Suspend the original database, and delete it once the shift has finished with it.

To restore from a logical export instead, create an empty Postgres 16 database and run `pg_restore --no-owner -d '<its external URL>' <export folder>`. Then carry on from step 4. Never restore an export into a database that already holds Fuzer data.

### Rehearsal

A local rehearsal on 13 Nov 2026 used Postgres 16 and the Ocant register (117 tables in `public`, 286,126 rows):

1. Recorded a settings change as `user:ioc-lead`.
2. Took a `pg_dump -Fd` backup (5.2 MB, under a second).
3. Recorded a second change.
4. Restored into an empty database with `pg_restore --no-owner` (about a second).

Row counts in `public` matched. The restored `fuzer` schema had every row from before the backup and none from after it. On the restored database, `fuzer audit export` showed the first change and not the second. On the original, the same export over the window since the backup listed exactly the second change, which is the one a restore would lose. `fuzer projects list` worked on the restored database.

A rehearsal of point-in-time recovery on Render itself hasn't been run. The recovery database is billed while it exists.

## What a pilot site provides for its historian (PL.2)

The PI Web API and ADX connectors are proven on recorded responses (R.2, [Time series](timeseries.md)). Reading a
site's own historian needs these from the site, agreed before the pilot starts:

| Item | PI Web API | Azure Data Explorer |
|---|---|---|
| Account | A read-only account (Basic, or Kerberos through a gateway) with read on the PI Data Archive points and the AF database. No write, no admin. | An Entra ID app or user with the database Viewer role only. A token is stored as a secret reference (`env:NAME`), never in settings. |
| Address | The PI Web API URL (`https://<host>/piwebapi`) and, if self-signed, its certificate to trust. | The cluster URI (`https://<cluster>.<region>.kusto.windows.net`). |
| Where the data is | The Data Archive server name and the AF server and database names. | The database name, the series catalog table (default `SeriesCatalog`: SeriesId, PiPoint, Description, Units, ValuesTable) and the values table (SeriesId, Timestamp, Value). |
| Network path | HTTPS from the Fuzer service to the PI Web API host, through the site's DMZ or a read-only replica (the zones in [OT security](ot-security.md)). Nothing reaches into the control network. | HTTPS from the Fuzer service to the cluster. |
| Limits | The server's page and batch limits, if lowered from the defaults (Fuzer pages 1000 points and batches 500 requests). | Any request throttling policy on the database (Fuzer does not retry a throttled query). |
| A file export of the same server | The point list and AF tree as files, once, so the live load can be compared with them. | The series catalog as a file, once. |

With these, add the connection on Sources and run its test (or `uv run fuzer sources test <id>`). Each step (reach,
authenticate, list, read) says in plain words what failed and what to ask the site for.

## Performance

Ocant is the only supported synthetic project and test fixture. Use
`uv run fuzer bench` to measure the current build on your environment.

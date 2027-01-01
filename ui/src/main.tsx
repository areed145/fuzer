import "./styles.css";
import { entityTotal } from "./figures";
import { count } from "./format";
import "./styles/shell.css";
import "./styles/shared.css";
import "./styles/workflows.css";
import "./styles/ios.css";
import { Badge as UIBadge, ErrorText, watchScrollers } from "./ui";
import { StrictMode, Suspense, lazy, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { href, useAsync, useRoute } from "./lib";
import { api } from "./api";
import { setPeopleNames, setWorkKinds } from "./wording";
import { AskPage } from "./pages/Ask";
import { RegulatoryPage } from "./pages/RegulatoryReports";
import { SettingsPage } from "./pages/Settings";
import { SourcesPage } from "./pages/sources";
import { StudiesPage } from "./pages/Studies";
import { Entity } from "./pages/Entity";
import { DowntimePage } from "./pages/Downtime";
import { IncidentsPage } from "./pages/Incidents";
import { LessonsPage } from "./pages/Lessons";
import { SkillsPage } from "./pages/Skills";
import { KnowledgePage } from "./pages/Knowledge";
import { EvalsPage } from "./pages/Evals";
import { Search } from "./pages/Search";
import { InboxPage } from "./pages/workflows/Inbox";
import { WorkListPage } from "./pages/WorkList";
import { BoardPage } from "./pages/Board";
import { workHref, type WorkList } from "./pageTabs";
import { PerformancePage } from "./pages/Performance";
import { MetricsPage } from "./pages/Metrics";
import { HandoverPage } from "./pages/Handover";
import { MasterDataPage } from "./pages/masterdata";
import { PlanPage } from "./pages/Plan";
import { TaskPage } from "./pages/workflows/Task";
import { CasePage } from "./pages/workflows/Cases";
import { TeamsPage } from "./pages/workflows/Teams";
import { AreaNavigation, BackButton, Sidebar } from "./nav";
import { startAppHistory } from "./appHistory";
import { startIos } from "./ios";
import { lockPageZoom } from "./zoomLock";
import { DrawingFullscreen } from "./DrawingFullscreen";
import { DocumentFullscreen } from "./DocumentViewer";
import { JobsPage, JobRunPage } from "./pages/Jobs";
import { HomePage } from "./pages/Home";
import { InvestigationPage } from "./pages/Investigation";
import { DemoPage } from "./pages/Demo";
import type { JobsHealth } from "./api";
import { useAppData } from "./useAppData";
import { AppErrorBoundary } from "./AppErrorBoundary";
import { Button, DialogHost, EmptyState, PageHeader, PageNote } from "./ui";
import { Status } from "./lib";
import "./theme";
import { AuthGate, useConfigures, useViewOnly } from "./Auth";
import { startOutbox } from "./fieldOffline";
import "./styles/field-mode.css";

/** Pages that change configuration, where the demo account looks but can't change (#1068). */
/* How wide the page may grow on a wide monitor: boards, lists, maps and diagrams use the whole screen; a case, a task,
   a form or an answer stays at reading width; everything else stops at a desk width. */
const WIDE_SECTIONS = new Set(["list", "board", "ranked", "map", "network", "ontology", "plan", "3d", "downtime", "routing", "performance"]);
const READING_SECTIONS = new Set(["ask", "investigate", "demo", "settings", "users", "access", "handover", "lessons"]);
function pageWidth(section: string, path: string[]): "wide" | "reading" | undefined {
  if (WIDE_SECTIONS.has(section) || ((section === "processes" || section === "workflows") && path[1] && path[1] !== "forms")
    || (section === "reports" && path[1])) return "wide";
  if (READING_SECTIONS.has(section) || (section === "cases" && path[1]) || (section === "inbox" && path[1] === "task")
    || ((section === "processes" || section === "workflows") && path[1] === "forms")) return "reading";
  return undefined;
}
const VIEW_ONLY_SECTIONS = new Set(["sources", "ontology", "jobs", "settings", "users", "access", "processes", "workflows", "routing"]);
import { UsersPage } from "./pages/Users";
import { RoutingPage } from "./pages/Routing";

// Graph views pull in Cytoscape; load them only when opened.
const Ontology = lazy(() => import("./pages/Ontology").then((m) => ({ default: m.Ontology })));
const Network = lazy(() => import("./pages/Network").then((m) => ({ default: m.Network })));
const Scene = lazy(() => import("./pages/Scene").then((m) => ({ default: m.Scene })));
// The map pulls in Leaflet; load it only when opened.
const MapPage = lazy(() => import("./pages/MapPage").then((m) => ({ default: m.MapPage })));
// The modeler pages pull in bpmn-js's modeler and the form-js editor; load them only when opened.
const ProcessesPage = lazy(() => import("./pages/Processes").then((m) => ({ default: m.ProcessesPage })));
const ProcessPage = lazy(() => import("./pages/Processes").then((m) => ({ default: m.ProcessPage })));
const ReportPage = lazy(() => import("./pages/ReportPage").then((m) => ({ default: m.ReportPage })));
const ReportsGallery = lazy(() => import("./pages/ReportPage").then((m) => ({ default: m.ReportsGallery })));
const FormPage = lazy(() => import("./pages/Processes").then((m) => ({ default: m.FormPage })));

function App() {
  const { path, query } = useRoute();
  const routeKey = path.join("/");
  const previousRoute = useRef(routeKey);
  const { stats, demo, inbox, figures, jobsHealth, declared, rebuilding } = useAppData();
  // Records keep who acted as an actor ("user:9abd…"); every page shows the account's name instead.
  const names = useAsync(() => api.workNames(), []);
  if (names.data) setPeopleNames(names.data);
  const kinds = useAsync(() => api.workKinds(), []);
  if (kinds.data) setWorkKinds(kinds.data);
  void declared.data;

  const s = stats.data;
  const section = path[0] ?? "";
  const viewOnly = useViewOnly();
  const configures = useConfigures();
  const navSection = !section && query.has("q") ? "browse" : section;
  // What waits on you: the List's Waiting on me, counted by the server over the List's own rows.
  const work = figures.data?.waiting_on_you?.total ?? 0;
  // The old Work pages' links (#/work, #/work/item/3, #/work/processes/upset, #/work/forms/x) still land right.
  useEffect(() => {
    if (section === "access") {
      location.replace(href("/users", Object.fromEntries(query.entries())));
      return;
    }
    // The daily report is Daily operations' narrative now, and the regulatory reports a page of their own; Scorecard's
    // charts moved into the reports they belong to. Old links land on the same day, report or period.
    if (section === "reports" && !path[1] && query.has("day")) {
      const day = query.get("day");
      location.replace(href("/reports/operations", day ? { at: day } : {}));
      return;
    }
    if (section === "reports" && !path[1] && query.has("report")) {
      location.replace(href("/regulatory", { report: query.get("report") ?? "" }));
      return;
    }
    if (section === "scorecard") {
      const days = query.get("days"), until = query.get("until");
      location.replace(href("/reports/production", {
        ...(days && ["7", "30", "90"].includes(days) ? { window: `${days}d` } : {}), ...(until ? { at: until } : {}) }));
      return;
    }
    // Its charts moved to Home; old links land there.
    if (section === "analytics") {
      location.replace(href("/"));
      return;
    }
    if (section === "settings" && query.get("view") === "people") {
      location.replace(href("/users", { view: "workflow" }));
      return;
    }
    // All work is one list now: Exceptions' views and the Cases list are its filters, and their links land on the
    // same work. With no view an old Exceptions link opens all the open work.
    if (section === "exceptions" || (section === "cases" && !path[1])) {
      const { list, state, ...rest } = Object.fromEntries(query.entries());
      const view = (section === "cases" ? (state === "closed" ? "closed" : "progress") : list || "open") as WorkList;
      const kept = section === "exceptions" && state ? (["closed", "cleared"].includes(state) ? { state: "closed" }
        : state === "any" || state === "" ? { state: "all" } : {}) : {};
      location.replace(workHref(view, { ...rest, ...kept }));
      return;
    }
    // Turnaround is a window on the Plan now (#554): the revision opens beside the timeline.
    if (section === "turnaround") {
      location.replace(`#/plan?revision=${encodeURIComponent(query.get("revision") ?? "")}`);
      return;
    }
    // Data review is the Questions tab of Master data now (#505, P2.3); its links land on the same kind.
    if (section === "review") {
      location.replace(href("/masterdata", { tab: "questions", ...Object.fromEntries(query.entries()) }));
      return;
    }
    // The 3D view has its own tab now; a link to the Network page's old 3D mode opens it with the same view.
    if (section === "network" && query.get("view") === "3d") {
      location.replace(href("/3d", Object.fromEntries([...query.entries()].filter(([k]) => k !== "view"))));
      return;
    }
    // My jobs is part of My work (#503), and the List's old Waiting on me is My work too (#1345): one page.
    if (section === "field" || (section === "list" && query.get("waiting_on") === "me")) {
      location.replace(href("/inbox"));
      return;
    }
    if (section !== "work") return;
    const task = query.get("task");
    const to = path[1] === "item" && path[2] ? `/cases/${path[2]}`
      : path[1] === "processes" ? `/workflows${path[2] ? `/${path[2]}` : ""}`
      : path[1] === "forms" && path[2] ? `/workflows/forms/${path[2]}`
      : task ? `/inbox/task/${task}` : null;
    if (!to) { location.replace(href("/inbox")); return; }
    location.replace(href(to, Object.fromEntries([...query.entries()].filter(([k]) => k !== "task" && k !== "tab"))));
  }, [section, path, query]);

  return (
    <div className="app">
      <a className="skip-link" href="#main-content" onClick={(e) => { e.preventDefault(); document.getElementById("main-content")?.focus(); }}>Skip to content</a>
      <Sidebar
        demoEnabled={demo.data?.enabled === true}
        section={navSection}
        path={path}
        badges={{ work }}
        status={
          <>
            {s && (
              <div className="facts" title={`${count(entityTotal(s))} entities, ${count(s.edges)} links, ${count(s.records)} source records`}>
                <strong>{s.facility}</strong>
              </div>
            )}
            {rebuilding && <UIBadge tone="warn">Updating…</UIBadge>}
            {configures && <HealthIndicator health={jobsHealth.data} rebuildError={s?.rebuild.last?.error} />}
            {stats.error && <ErrorText inline>API not reachable</ErrorText>}
            {demo.error && section !== "demo" && section !== "investigate" &&
              <Status error={`Demo availability: ${demo.error}`} onRetry={demo.reload} />}
          </>
        }
      />
      <main id="main-content" tabIndex={-1} data-width={pageWidth(section, path)}>
        <BackButton path={path} className="page-back" />
        <AreaNavigation section={navSection} query={query} demoEnabled={demo.data?.enabled === true} roles={inbox.data?.roles} />
        <PageNote.Provider value={viewOnly && VIEW_ONLY_SECTIONS.has(section)
          ? <p className="notice view-only" role="note">{section === "sources"
            ? "Demo account: you can rerun a load, profile it, add a check and approve a mapping here. Systems, connections and settings are view only."
            : "View only: the demo account can look at this page but can't change it."}</p> : null}>
        <Suspense fallback={<div className="status" role="status" aria-live="polite">Loading…</div>}>
          {section === "" && query.has("q") ? (
            <Search query={query} stats={s} />
          ) : section === "" ? (
            <HomePage stats={s} statsLoading={stats.loading} statsError={stats.error} inbox={inbox} figures={figures} jobsHealth={jobsHealth} />
          ) : section === "demo" || (section === "investigate" && path[1] === "ocant") ? (
            !demo.data || demo.error ? <section><PageHeader>Demo</PageHeader>
              <Status of={demo} />
              <a href={href("/")}>Return home</a></section>
              : !demo.data.enabled ? <section><PageHeader>Demo</PageHeader>
                <div role="status"><EmptyState title="Demo is disabled">An administrator has hidden onboarding for this application.
                  Your existing tools and permissions are unchanged.</EmptyState></div>
                <Button onClick={demo.reload}>Check again</Button>{" "}<a href={href("/")}>Return home</a></section>
                : section === "investigate" ? <InvestigationPage query={query} />
                  : <DemoPage query={query} stats={s} />
          ) : section === "browse" ? (
            <Search query={query} stats={s} />
          ) : section === "e" && path[1] ? (
            <Entity id={path[1]} tab={query.get("tab") ?? ""} />
          ) : section === "ask" ? (
            <AskPage query={query} />
          ) : section === "ontology" ? (
            <Ontology query={query} />
          ) : section === "network" ? (
            <Network query={query} />
          ) : section === "3d" ? (
            <Scene query={query} />
          ) : section === "map" ? (
            <MapPage />
          ) : section === "downtime" ? (
            <DowntimePage />
          ) : section === "incidents" ? (
            <IncidentsPage />
          ) : section === "skills" ? (
            <SkillsPage query={query} />
          ) : section === "knowledge" ? (
            <KnowledgePage query={query} />
          ) : section === "evals" ? (
            <EvalsPage query={query} />
          ) : section === "lessons" ? (
            <LessonsPage query={query} />
          ) : section === "inbox" && path[1] === "task" && path[2] ? (
            <TaskPage key={`${path[2]}:${query.get("demo")}`} id={Number(path[2])} demo={query.get("demo") === "workflow"} />
          ) : section === "inbox" || section === "work" ? (
            <InboxPage />
          ) : section === "performance" ? (
            <PerformancePage query={query} />
          ) : section === "list" ? (
            <WorkListPage query={query} />
          ) : section === "board" ? (
            <WorkListPage query={query} board />
          ) : section === "ranked" ? (
            <BoardPage query={query} />
          ) : section === "masterdata" ? (
            <MasterDataPage query={query} />
          ) : section === "handover" ? (
            <HandoverPage query={query} />
          ) : section === "plan" ? (
            <PlanPage query={query} />
          ) : section === "cases" && path[1] ? (
            <CasePage key={path[1]} id={Number(path[1])} demo={query.get("demo") === "workflow"} closing={query.get("close") === "1"} />
          ) : (section === "processes" || section === "workflows") && path[1] === "forms" && path[2] ? (
            <FormPage key={path[2]} formKey={path[2]} query={query} />
          ) : (section === "processes" || section === "workflows") && path[1] ? (
            <ProcessPage key={path[1]} processKey={path[1]} query={query} />
          ) : section === "processes" || section === "workflows" ? (
            <ProcessesPage />
          ) : section === "teams" ? (
            <TeamsPage query={query} />
          ) : section === "metrics" ? (
            <MetricsPage metricKey={path[1]} query={query} />
          ) : section === "reports" && path[1] ? (
            <ReportPage key={path[1]} reportKey={path[1]} />
          ) : section === "regulatory" ? (
            <RegulatoryPage query={query} />
          ) : section === "reports" ? (
            <ReportsGallery />
          ) : section === "studies" ? (
            <StudiesPage query={query} />
          ) : section === "jobs" && path[1] === "run" && path[2] ? (
            <JobRunPage key={path[2]} id={path[2]} />
          ) : section === "jobs" ? (
            <JobsPage />
          ) : section === "sources" ? (
            <SourcesPage query={query} />
          ) : section === "settings" ? (
            <SettingsPage query={query} />
          ) : section === "users" || section === "access" ? (
            <UsersPage query={query} />
          ) : section === "routing" ? (
            <RoutingPage query={query} />
          ) : section === "exceptions" || section === "cases" || section === "field" || section === "turnaround" || section === "review" ? (
            null  /* redirecting to All work, My work, Plan or Master data */
          ) : (
            <EmptyState title="Page not found"><a href={href("/")}>Return home</a> or use the navigation to choose a page.</EmptyState>
          )}
          <RouteFocus routeKey={routeKey} previousRoute={previousRoute} />
        </Suspense>
        </PageNote.Provider>
      </main>
      {query.get("drawing") && (
        <DrawingFullscreen id={query.get("drawing")!} ring={(query.get("ring") ?? "").split(",").filter(Boolean)} />
      )}
      {query.get("doc") && <DocumentFullscreen id={query.get("doc")!} />}
    </div>
  );
}

function RouteFocus({ routeKey, previousRoute }: {
  routeKey: string; previousRoute: { current: string };
}) {
  useEffect(() => {
    if (previousRoute.current === routeKey) return;
    previousRoute.current = routeKey;
    const sidebar = document.getElementById("sidebar");
    const menu = document.querySelector(".menu-button");
    if (sidebar?.classList.contains("open") || document.activeElement === menu) return;
    const heading = document.querySelector<HTMLElement>("#main-content h1");
    (heading ?? document.getElementById("main-content"))?.focus({ preventScroll: true });
  }, [routeKey, previousRoute]);
  return null;
}

/** Green / amber / red from the Dagster jobs and the last register update, linking to the Jobs page. */
function HealthIndicator({ health, rebuildError }: { health?: JobsHealth; rebuildError?: string }) {
  if (!health && !rebuildError) return null;
  const level = rebuildError ? "red" : health?.level ?? "unknown";
  const parts = [rebuildError && "last update failed", health?.available && health.summary].filter(Boolean);
  // Say the same thing as the Jobs page when the scheduler can't be read (#325), not "no history yet".
  const text = parts.join("; ") || (health && !health.available ? "Scheduler history unavailable" : "Jobs: no history yet");
  return (
    <a className={`health health-${level}`} href={href("/jobs")} title={rebuildError ?? undefined}>
      <i className="dot" aria-hidden="true" />
      <span>{text.charAt(0).toUpperCase() + text.slice(1)}</span>
    </a>
  );
}

// Inside another site's page (FUZER_FRAMED_BY), that site has the menu, so Fuzer leaves its own out (shell.css).
if (window.self !== window.top) document.documentElement.classList.add("framed");
// Before the first render, so a cold launch of the installed app resumes on the last page (P5.14a).
startIos();
watchScrollers();
startAppHistory();
lockPageZoom();
// One sender for reports kept without signal (P5.17a), from whichever page is open.
startOutbox();
// The offline shell (P5.14d): the installed app opens without signal. Only on a secure origin, as browsers require.
if ("serviceWorker" in navigator && (location.protocol === "https:" || ["localhost", "127.0.0.1"].includes(location.hostname)))
  navigator.serviceWorker.register("/sw.js").catch(() => undefined);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AppErrorBoundary><AuthGate><App /></AuthGate><DialogHost /></AppErrorBoundary>
  </StrictMode>,
);

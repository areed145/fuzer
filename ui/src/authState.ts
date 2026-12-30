export interface SignedInUser {
  id: string;
  actor: string;
  display_name: string;
  enabled: boolean;
  owner: boolean;
  roles: string[];
  permissions: string[];
  csrf: string;
  projects?: string[];
  /** Reads every configuration page without being able to change it (the demo account). */
  inspect?: boolean;
  /** The roles this demo session acts as in this project (none: every role); kept per session. */
  acting_here?: string[];
  /** When this session ends (its set lifetime): the page warns before. */
  session_ends?: string | null;
  /** Signs in with a passkey (Cloudflare Access) rather than Microsoft. */
  passkey?: boolean;
}

export interface AuthSession {
  mode: "local" | "microsoft";
  configured: boolean;
  user: SignedInUser | null;
  needs_owner?: boolean;
  /** The sign-in page offers a passkey (Cloudflare Access) and/or Microsoft. */
  passkey_sign_in?: boolean;
  microsoft_sign_in?: boolean;
  /** The sign-in page offers the demo account's username and password. */
  demo_sign_in?: boolean;
  /** The project this session's requests run for, and (local mode) the projects this instance holds. */
  project?: string | null;
  projects?: string[];
}

let csrf = "";
let checked = false;
let waiting: (() => void)[] = [];
export const getCsrf = () => csrf;
/** The session check's answer: the CSRF token writes carry ("" for none), and the end of any write's wait for it. */
export const setCsrf = (value: string) => {
  csrf = value;
  checked = true;
  const ready = waiting;
  waiting = [];
  ready.forEach((go) => go());
};
/** A page opened on the kept session (Auth.tsx, warm) shows before the session check answers, and a write it makes
 * at once (a report's note written unasked) went without the token and was refused "Session confirmation is missing"
 * (tour H10). A write waits for the first check, at most `ms`; after it, at once. */
export const sessionChecked = (ms = 8_000): Promise<void> => checked ? Promise.resolve()
  : new Promise((go) => { waiting.push(go); setTimeout(go, ms); });

/** The project the person picked; requests carry it as X-Fuzer-Project and the server checks access to it.
 * Empty: the server's own project. Kept per browser so a reload stays in the same project. */
const PROJECT_KEY = "fuzer.project";
let project = "";
try {
  project = localStorage.getItem(PROJECT_KEY) ?? "";
} catch {
  console.warn("Fuzer project choice storage is unavailable; it lasts for this visit only.");
}
export const getProject = () => project;
/** A same-origin link the browser opens itself (no headers): it names the project in the query instead. */
export const projectUrl = (path: string) =>
  project ? `${path}${path.includes("?") ? "&" : "?"}fuzer_project=${encodeURIComponent(project)}` : path;

/** Switch project: every view, cache and session check starts again in the new one. */
/** Work in another project; `to` is where to land there (its home by default). */
export function switchProject(next: string, to = "#/") {
  project = next;
  try {
    if (next) localStorage.setItem(PROJECT_KEY, next);
    else localStorage.removeItem(PROJECT_KEY);
  } catch {
    console.warn("Fuzer project choice could not be saved in browser storage.");
  }
  window.location.hash = to;
  window.location.reload();
}

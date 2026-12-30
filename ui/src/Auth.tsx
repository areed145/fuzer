import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "./api";
import type { AuthSession } from "./authState";
import { getCsrf, getProject, setCsrf } from "./authState";
import { setTrustedPerson } from "./identityStore";
import { Logo } from "./brand";
import { useRoute, errorMessage, useAction } from "./lib";
import { ActionStatus, Badge, Button, ButtonLink, Card, ErrorText, Field, Input, PageHeader, Line, Notice, Heading } from "./ui";
import { forgetKept, outboxSession, unreachable } from "./fieldOffline";
import { when } from "./format";
import "./styles/auth.css";

/** How long before a session's end the page warns (tour I, I11: it ended mid-job with no warning). */
const WARN_MS = 10 * 60_000;

/** The last admitted session, kept on the phone (P5.14d) so the installed app still opens with no signal, to the jobs
 * and outbox kept there (P5.3c). It grants nothing: the server checks every request when the signal returns, the CSRF
 * token is never kept, and it's dropped when the server says the session has ended or isn't admitted. */
const KEPT = "fuzer.session.kept";
type Kept = AuthSession & { kept_at: string };
function keep(session: AuthSession | null) {
  try {
    if (session) localStorage.setItem(KEPT, JSON.stringify({ ...session, user: session.user && { ...session.user, csrf: "" },
      kept_at: new Date().toISOString() }));
    else localStorage.removeItem(KEPT);
  } catch { /* private mode */ }
}
function kept(): Kept | null {
  try { return JSON.parse(localStorage.getItem(KEPT) ?? "null") as Kept | null; } catch { return null; }
}
/** A session the server admitted within the last twelve hours opens the app at once, while the check runs: the page
 * and its kept answers (snapshot.ts) show in the first second instead of after the check. It grants nothing, as above:
 * the server checks every read, writes wait for the check's CSRF token, and an ended session swaps to sign-in. */
const WARM_MS = 12 * 3_600_000;
function warm(): Kept | null {
  const k = kept();
  if (!k || !(Date.now() - Date.parse(k.kept_at) < WARM_MS)) return null;
  const admits = k.mode === "local" || !!k.user?.enabled && (k.user.owner || k.user.permissions.includes("read"));
  // Picked another project since (the field switcher reloads the page): its access is the server's to say.
  const picked = getProject();
  if (!admits || picked && picked !== (k.project ?? "")) return null;
  if (k.mode === "microsoft") setTrustedPerson(k.user?.actor ?? "");
  outboxSession(k.user?.actor ?? "", false);  // held until the check says the session is live
  return k;
}

/** With a passkey as the only sign-in, Fuzer opens as the other kk6gpv.net sites do: straight through Cloudflare
 * Access, which lets a browser already signed in there pass without a prompt. Once per half minute at most, so a
 * browser that refuses Fuzer's cookie lands on the sign-in page instead of going round. */
const PASSED = "fuzer.passkey.at";
const passkeyOnly = (session: AuthSession | null) => !!session?.passkey_sign_in && session.microsoft_sign_in === false;
function throughAccess(path: string): boolean {
  try {
    if (Date.now() - Number(sessionStorage.getItem(PASSED) ?? 0) < 30_000) return false;
    sessionStorage.setItem(PASSED, String(Date.now()));
  } catch { return false; }
  location.replace(path);
  return true;
}
const returning = (path: string) => location.hash.startsWith("#/") && !/[?&]signin=/.test(location.hash)
  ? `${path}?return_to=${encodeURIComponent(location.hash)}` : path;

const AuthContext = createContext<AuthSession | null>(null);
export const useAuth = () => useContext(AuthContext);
export const refreshAccess = () => window.dispatchEvent(new Event("fuzer:access-changed"));
/** Whether this person's pages show what `permission` covers. The demo account sees configuration too (it goes
 * anywhere), though the server refuses its changes there: see useViewOnly. */
export function usePermission(permission: string) {
  const session = useAuth();
  return !session || session.mode === "local" || !!session.user?.enabled &&
    (session.user.owner || session.user.permissions.includes(permission) || permission === "configure" && !!session.user.inspect);
}
/** True for an account that can look at configuration but not change it (the demo account). */
export function useViewOnly() {
  const user = useAuth()?.user;
  return !!user?.enabled && !!user.inspect && !user.owner && !user.permissions.includes("configure");
}
/** True for an account that can change configuration, not only look at it: the people who can act on Jobs, so the
 * only ones shown its system alerts (#1358). */
export function useConfigures() {
  const configure = usePermission("configure");
  const viewOnly = useViewOnly();
  return configure && !viewOnly;
}

export function AuthGate({ children }: { children: ReactNode }) {
  const { query } = useRoute();
  const [session, setSession] = useState<AuthSession | null>(warm);
  const [error, setError] = useState("");
  const [ended, setEnded] = useState(false);
  const [checking, setChecking] = useState(false);
  const [revision, setRevision] = useState(0);
  const [setupCode, setSetupCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  /** When the server can't be reached and the app runs on the session kept at this time. */
  const [offline, setOffline] = useState("");
  const reload = () => { setChecking(true); setRevision((value) => value + 1); };
  // The session ended under the page: say so at once and keep what waits to send, rather than the next action failing.
  const expired = () => {
    outboxSession("", false);  // held, not dropped: it sends after the same account signs in again
    admittedOnce.current = false;  // Reload sign-in then shows the sign-in, not this again
    keep(null);
    setSession(null);
    setCsrf("");
    setEnded(true);
    setError("Your session has ended. Reload sign-in to continue. Your saved work is kept.");
  };
  const admittedOnce = useRef(false);
  // Opening the page goes through Access by itself; coming back to a tab that signed out or ended doesn't.
  const opening = useRef(true);
  // The first check usually answers in a moment: showing the sign-in card for it, then swapping in the app, moved the
  // whole page as it opened (#1069). The card shows only when the check is slow.
  const [slowCheck, setSlowCheck] = useState(false);
  useEffect(() => { const t = setTimeout(() => setSlowCheck(true), 800); return () => clearTimeout(t); }, []);
  useEffect(() => {
    let active = true;
    api.authSession().then((value) => {
      if (!active) return;
      // signed in a moment ago and now not: the session ended (its time ran out), not a first visit
      if (admittedOnce.current && value.mode === "microsoft" && !value.user) { expired(); return; }
      if (opening.current && !value.user && passkeyOnly(value) && !/[?&]signin=/.test(location.hash)
        && throughAccess(returning("/auth/passkey"))) return;
      opening.current = false;
      setCsrf(value.user?.csrf ?? "");
      if (value.mode === "microsoft") setTrustedPerson(value.user?.actor ?? "");
      setSession(value); setError(""); setEnded(false); setOffline("");
      const admits = value.mode === "local" || !!value.user?.enabled && (value.user.owner || value.user.permissions.includes("read"));
      admittedOnce.current = admits;
      keep(admits ? value : null);
      outboxSession(value.user?.actor ?? "", admits);
    }).catch((failure: Error) => {
      setCsrf(getCsrf());  // no token to wait for: writes waiting on the check go on (and are refused as before)
      if (!active) return;
      const last = unreachable(failure) ? kept() : null;
      if (last) { setSession(last); setError(""); setOffline(last.kept_at); outboxSession(last.user?.actor ?? "", false); }
      else setError(failure.message);
    })
      .finally(() => { if (active) setChecking(false); });
    return () => { active = false; };
  }, [revision]);
  useEffect(() => {
    window.addEventListener("fuzer:unauthorized", expired);
    window.addEventListener("fuzer:access-changed", reload);
    window.addEventListener("online", reload);  // the signal is back: check the session with the server again
    const refresh = () => { if (document.visibilityState === "visible") reload(); };
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("fuzer:unauthorized", expired);
      window.removeEventListener("fuzer:access-changed", reload);
      window.removeEventListener("online", reload);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);

  // A session has a set lifetime (access.session_hours): warn before it ends, and at its end ask the server, which
  // says it ended. Not on the phone's kept session with no signal: the field keeps working from what it kept.
  const ends = offline ? null : session?.user?.session_ends ?? null;
  const [ending, setEnding] = useState(false);
  useEffect(() => {
    setEnding(false);
    if (!ends) return;
    const left = Date.parse(ends) - Date.now();
    const warn = window.setTimeout(() => setEnding(true), Math.max(0, left - WARN_MS));
    const end = window.setTimeout(reload, Math.max(0, left) + 1_000);
    return () => { window.clearTimeout(warn); window.clearTimeout(end); };
  }, [ends]);

  const pending = session?.user;
  const signInParam = query.get("signin");
  const signInResult = signInParam === "out" ? null : signInParam;  // signed out on purpose: the plain sign-in page
  const admitted = session?.mode === "local" || !!session?.user?.enabled && (session.user.owner || session.user.permissions.includes("read"));
  // One heading per state, so the page says what happened before it says what to do.
  const state = admitted ? "admitted" : ended ? "ended" : error ? "check-failed" : !session ? "checking"
    : !session.configured ? "unconfigured" : pending ? session.needs_owner ? "first-owner" : pending.enabled ? "no-read" : "pending"
    : signInResult ? "sign-in-failed" : "sign-in";
  const shown = useRef<string | null>(null);
  useEffect(() => {  // a changed state moves focus to its heading; finishing the first check keeps the browser's focus
    if (shown.current !== null && shown.current !== "checking" && shown.current !== state && state !== "admitted") {
      document.querySelector<HTMLElement>(".auth-page h1")?.focus();
    }
    shown.current = state;
  }, [state]);

  if (admitted) {
    return <AuthContext.Provider value={session}>
      {error && <Notice role="alert">Access could not be refreshed: {error}{" "}
        <Button onClick={reload}>Reload access</Button></Notice>}
      {ending && ends && <Notice role="alert">Your session ends {when(ends)}. Finish what you are doing, then sign in
        again; your saved work is kept.</Notice>}
      {offline && <div role="status" className="notice offline-notice">No signal. Showing what this phone kept; reports wait
        in the outbox and send when the signal returns.{" "}<Button onClick={reload} disabled={checking}>{checking ? "Checking..." : "Try again"}</Button></div>}
      {children}
    </AuthContext.Provider>;
  }
  const heading = {
    ended: "Your session has ended", "check-failed": "Sign-in could not be checked", checking: "Checking your session",
    unconfigured: "Sign-in is not available yet", "first-owner": "Set up the first owner",
    "no-read": "Your account needs application access", pending: "Your account is ready for approval",
    "sign-in-failed": signInResult === "unavailable" ? "Microsoft sign-in is unreachable" : "Sign-in did not complete",
    "sign-in": "Sign in", admitted: "",
  }[state];
  if (state === "checking" && !slowCheck) return null;
  const check = (label: string) => <Button onClick={reload} disabled={checking}>{checking ? "Checking..." : label}</Button>;
  // A passkey through Cloudflare Access, as the other kk6gpv.net sites sign in; Microsoft while it's still set up.
  const passkey = !!session?.passkey_sign_in;
  const microsoftOn = session?.microsoft_sign_in ?? !passkey;
  const passkeyButton = passkey && <ButtonLink variant={session?.demo_sign_in ? "secondary" : "primary"}
    className="auth-wide" href={returning("/auth/passkey")}><PasskeyMark />Sign in with a passkey</ButtonLink>;
  const microsoft = microsoftOn && <ButtonLink variant={session?.demo_sign_in || passkey ? "secondary" : "primary"}
    className="auth-wide" href={returning("/auth/login")}><MicrosoftMark />Continue with Microsoft</ButtonLink>;
  return (
    <main className="auth-page" id="main-content">
      <Logo />
      <Card>
        <PageHeader record>{heading}</PageHeader>
        {ended ? <div role="alert"><p>{error}</p>{check("Reload sign-in")}</div>
          : error ? <div role="alert">
            <p>The sign-in service did not answer: {error}. Nothing was changed. Try again; if this continues,
              the deployment owner should check that the service is running.</p>
            {check("Reload sign-in")}
          </div>
          : !session ? <p role="status">Checking your session...</p>
          : !session.configured ? <div role="alert">
            <p>Sign-in has not been configured by the deployment owner. No API key or command-line setup is needed by visitors.</p>
            {check("Check again")}
          </div>
          : pending ? <>
            <Badge tone="warn">{pending.enabled ? "Signed in · no read access" : "Signed in · account not enabled"}</Badge>
            <p>Signed in as <strong>{pending.display_name}</strong>. {state === "first-owner"
              ? "No owner has been set up for this deployment yet, so nobody can approve accounts."
              : pending.enabled
              ? "Your account is enabled, but its application roles do not include read access. Ask an owner to review your application roles."
              : "Ask an owner to enable your account and assign application access. A not-enabled account may be awaiting approval or deliberately disabled."}
              {" "}An owner grants access after you sign in.</p>
            <ol aria-label="Access next steps">
              <li>Sign-in is complete for this account.</li>
              <li>{state === "first-owner" ? "The deployment owner enters the setup code below. Anyone else waits for them to finish."
                : pending.enabled ? "An owner must assign an application role with read permission."
                : "An owner must review account approval and application roles in Settings → Users."}</li>
              <li>{state === "first-owner" ? "Once an owner exists, they approve other accounts in Settings → Users."
                : "Check again after the owner saves access. Your original destination is kept."}</li>
            </ol>
            {session.needs_owner && <form onSubmit={async (event) => {
              event.preventDefault(); setBusy(true); setActionError("");
              try { await api.bootstrapOwner(setupCode); setSetupCode(""); reload(); }
              catch (failure) { setActionError(errorMessage(failure)); }
              finally { setBusy(false); }
            }}>
              <Heading>Deployment owner setup</Heading>
              <p>Only the deployment owner should use the setup code configured in the hosting provider's secret settings.
                This binds owner access to this account; it is not first-visitor registration.</p>
              <Field label="Owner setup code"><Input type="password" autoComplete="off" value={setupCode}
                onChange={(event) => setSetupCode(event.target.value)} required minLength={32} maxLength={512} /></Field>
              <Button type="submit" disabled={busy || setupCode.length < 32}>{busy ? "Confirming..." : "Set up owner access"}</Button>
            </form>}
            {pending.passkey && microsoftOn && !session.needs_owner && <p>Already use Fuzer with Microsoft? Continue with
              Microsoft, then sign in with a passkey once more: the passkey joins that account.</p>}
            <Line>
              {check(pending.enabled ? "Check access" : "Check approval")}
              {pending.passkey && microsoftOn && !session.needs_owner && microsoft}
              <SignOut />
            </Line>
          </> : <>
            {signInResult && <p role="alert">{signInResult === "unavailable"
              ? "Microsoft sign-in is temporarily unreachable. Try again shortly."
              : `Sign-in ${signInResult === "expired" ? "expired" : "could not be completed"}. Try again${passkey ? "" : "; you can choose a different Microsoft account"}.`}
              {" "}If this continues, contact the deployment owner to check {microsoftOn ? "the application registration" : "Cloudflare Access"}.</p>}
            {session.demo_sign_in && <>
              <PasswordSignIn onSignedIn={reload} />
              <div className="auth-or" aria-hidden="true">or</div>
            </>}
            {passkeyButton}
            {microsoft}
          </>}
        <ActionStatus busy={busy ? "Setting up owner access..." : null} error={actionError} />
      </Card>
      <Badge tone="warn">Synthetic Ocant data</Badge>
    </main>
  );
}

/** The demo account's username and password, the sign-in for showing the deployment and checking it. */
function PasswordSignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const { busy, error, run } = useAction();
  return <form className="auth-form" onSubmit={(event) => {
    event.preventDefault();
    void run("sign-in", () => api.passwordSignIn(username, password), onSignedIn);
  }}>
    <Field label="Username" width="full"><Input name="username" autoComplete="username" autoCapitalize="none"
      spellCheck={false} value={username} onChange={(event) => setUsername(event.target.value)} required maxLength={128} /></Field>
    <Field label="Password" width="full"><Input name="password" type="password" autoComplete="current-password"
      value={password} onChange={(event) => setPassword(event.target.value)} required maxLength={512} /></Field>
    <ErrorText>{error}</ErrorText>
    <Button type="submit" variant="primary" className="auth-wide" disabled={!!busy || !username || !password}>
      {busy ? "Signing in..." : "Sign in"}</Button>
  </form>;
}

/** A key: the passkey sign-in (Face ID, Touch ID or a phone's passkey through Cloudflare Access). */
function PasskeyMark() {
  return <svg className="auth-ms auth-key" viewBox="0 0 24 24" aria-hidden="true">
    <circle cx="8" cy="15" r="4" /><path d="M10.8 12.2 20 3M16 7l3 3M14 9l2 2" />
  </svg>;
}

/** Microsoft's four-square mark, in its own colours as its sign-in buttons show it. */
function MicrosoftMark() {
  return <svg className="auth-ms" viewBox="0 0 21 21" aria-hidden="true">
    <path className="r" d="M0 0h10v10H0z" /><path className="g" d="M11 0h10v10H11z" />
    <path className="b" d="M0 11h10v10H0z" /><path className="y" d="M11 11h10v10H11z" />
  </svg>;
}

export function SignOut() {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return <>
    <Button size="sm" disabled={busy} onClick={async () => {
      setBusy(true); setError("");
      try { await api.signOut(); keep(null); await forgetKept(); location.hash = "#/?signin=out"; location.reload(); }
      catch (failure) { setError(errorMessage(failure)); setBusy(false); }
    }}>{busy ? "Signing out..." : "Sign out"}</Button>
    {error && <span role="alert">{error}</span>}
  </>;
}

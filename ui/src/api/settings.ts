import { request } from "./transport";

export interface SettingRow {
  key: string;
  group: string;
  type: "int" | "float" | "bool" | "str" | "choice" | "secret";
  description: string;
  default: unknown;
  global: unknown;
  project: unknown;
  value: unknown;
  from: "default" | "global" | "project" | "environment";
  environment?: string | null;
  updated_by: string | null;
  updated_at: string | null;
  min?: number;
  max?: number;
  choices?: string[];
  restart: boolean;
  scopes: string[];
  resolves?: boolean;
}

export interface SettingChange {
  scope: string;
  old: unknown;
  new: unknown;
  by: string;
  reason: string | null;
  at: string;
}

export type SettingScope = "global" | "project";

/** The gate policy (P5.10): fixed gates, never configurable, and each confidence gate's thresholds (null: always a
 * person) by asset criticality. */
export interface GatePolicy {
  fixed: { kind: string; label: string }[];
  safety_case_types: string[];
  confidence: { kind: string; label: string; default: number | null; by_criticality: Record<string, number | null>;
    updated_by: string | null; updated_at: string | null }[];
}

/** The onboarding journey (P8.4): each step a new asset goes through, ready, blocked or to do, and what each gap
 * prevents. */
export interface OnboardingStep {
  key: string;
  title: string;
  status: "ready" | "blocked" | "to do";
  summary: string;
  gaps: { what: string; prevents: string; link: string | null }[];
  link: string | null;
  command?: string;
  never_loaded?: string[];
}

export interface Onboarding {
  project: string | null;
  steps: OnboardingStep[];
  ready: number;
  blocked: number;
  to_do: number;
}

/** Conformance (P8.2): each asset against its operating model, and its work in practice. */
export interface StandingDeviation {
  part: string;
  key: string;
  change: "changed" | "added" | "missing";
  reason: string | null;
  owner: string | null;
  review_by: string | null;
  overdue: boolean;
  named: boolean;
}

export interface Standing {
  project: string;
  error?: string;
  note?: string;
  model?: string | null;
  version?: number;
  current?: boolean | null;
  applied?: boolean;
  deviations?: StandingDeviation[];
  unnamed?: number;
  overdue?: number;
  verdict?: "standard" | "justified" | "drifted" | "no_model";
  practice?: {
    days: number;
    sla: { on_time: number; late: number; open_past_due: number; due: number; met_pct: number | null };
    overrides: { sent_not_ready: number; started_without_permit: number; total: number };
    skipped: number;
    rounds: { rounds: number; done: number; partly_done: number; missed: number; done_pct: number | null };
  };
}

export interface Conformance {
  days: number;
  projects: Standing[];
  left_out: string[];
  current: { model: string; version: number };
}

export interface ModelVersion {
  name: string;
  version: number;
  base_version?: number;
  state: "proposed" | "approved" | "rejected" | "published";
  summary: string;
  changes?: { part: string; key: string; change: string }[];
  proposed_by: string;
  proposed_at?: string;
  test_run?: { project: string; at: string; problems: string[];
    summary: { cases: number; process_changed: number; met_before: number; met_after: number } } | null;
  reviewed_by?: string | null;
  review_note?: string | null;
  published_by?: string | null;
}

export interface ModelRollout {
  id: number;
  project: string;
  name: string;
  version: number;
  from_name: string;
  from_version: number;
  state: "live" | "superseded" | "rolled_back";
  by: string;
  at: string;
  rolled_back_by?: string | null;
  rollback_reason?: string | null;
}

export interface ModelVersions {
  versions: ModelVersion[];
  latest: number;
  rollouts: ModelRollout[];
}

/** Model usage (Settings > AI usage): every provider call the application made, with tokens and estimated cost. */
export interface UsageGroup {
  key: string;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  last_at: string;
}

export interface AiUsage {
  days: number;
  total: { calls: number; input_tokens: number; output_tokens: number; cache_read_tokens: number;
    cache_write_tokens: number; cost_usd: number; unpriced: boolean; last_at: string | null };
  by_feature: UsageGroup[];
  by_model: UsageGroup[];
  by_project: UsageGroup[];
  daily: { day: string; feature: string; calls: number; cost_usd: number }[];
  recent: { at: string; project: string | null; feature: string; model: string; input_tokens: number;
    output_tokens: number; cost_usd: number; batch: boolean }[];
  budget: { month: string; cap_usd: number; spent_usd: number; alert_pct: number; reached: boolean };
}

export type LogLevel = "error" | "warning" | "info";
export interface ServiceLogs {
  lines: { id: number; at: string; instance: string; service: string; level: LogLevel; line: string }[];
  services: string[];
  kept_hours: number;
  latest_id: number | null;
  first_at: string | null;
}

export const settingsApi = {
  serviceLogs: (f: { level?: string; service?: string; q?: string; minutes?: number }) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(f)) if (v) p.set(k, String(v));
    return request<ServiceLogs>("GET", `/settings/logs?${p}`);
  },
  aiUsage: (days = 30) => request<AiUsage>("GET", `/settings/ai-usage?days=${days}`),
  onboarding: () => request<Onboarding>("GET", "/onboarding"),
  conformance: (days = 28) => request<Conformance>("GET", `/standards/conformance?days=${days}`),
  modelVersions: () => request<ModelVersions>("GET", "/standards/versions"),
  proposeModelChange: (body: { changes?: Record<string, Record<string, unknown>>; summary: string; by: string;
    promote?: { part: string; key: string; project?: string } }) =>
    request<ModelVersion>("POST", "/standards/versions", undefined, body),
  testRunModelChange: (version: number) =>
    request<NonNullable<ModelVersion["test_run"]>>("POST", `/standards/versions/${version}/test-run`, undefined, {}),
  reviewModelChange: (version: number, approve: boolean, note: string, by: string) =>
    request<ModelVersion>("POST", `/standards/versions/${version}/review`, undefined, { approve, note, by }),
  publishModelChange: (version: number, by: string) =>
    request<ModelVersion>("POST", `/standards/versions/${version}/publish`, undefined, { by }),
  rolloutModel: (project: string, version: number, by: string) =>
    request<ModelRollout>("POST", "/standards/rollouts", undefined, { project, version, by }),
  rollbackModel: (project: string, reason: string, by: string) =>
    request<{ project: string; to: { name: string; version: number } }>("POST",
      `/standards/rollouts/${encodeURIComponent(project)}/rollback`, undefined, { reason, by }),
  gatePolicy: () => request<GatePolicy>("GET", "/settings/gates"),
  setGate: (kind: string, by: string, def: number | null, byCriticality: Record<string, number | null>) =>
    request<GatePolicy["confidence"][number]>("PUT", `/settings/gates/${kind}`, undefined,
      { by, default: def, by_criticality: byCriticality }),
  settings: (project?: string) =>
    request<{ project: string | null; projects: string[]; settings: SettingRow[];
      deployment?: { mode: string; configured: boolean; team?: string; bootstrap_present: boolean } }>("GET", "/settings", { project }),
  setSetting: (key: string, value: unknown, scope: SettingScope, project: string | null, by: string, reason: string) =>
    request<unknown>("PUT", `/settings/${encodeURIComponent(key)}`, undefined, { value, scope, project, by, reason }),
  resetSetting: (key: string, scope: SettingScope, project: string | null, by: string, reason: string) =>
    request<unknown>("POST", `/settings/${encodeURIComponent(key)}/reset`, undefined, { scope, project, by, reason }),
  settingHistory: (key: string) => request<SettingChange[]>("GET", `/settings/${encodeURIComponent(key)}/history`),
};

export interface DetectorParam {
  key: string;
  description: string;
  type: SettingRow["type"];
  value: unknown;
  default: unknown;
  from: SettingRow["from"];
  updated_by: string | null;
  updated_at: string | null;
  min?: number;
  max?: number;
  by_class: boolean;
  classes: { qualifier: string; value: unknown; updated_by: string; updated_at: string }[];
}

export interface DetectorRow {
  name: string;
  title: string;
  kind_label: string;
  cadence_label: string;
  raises: string[];
  about: string;
  on: boolean;
  switched: { value: unknown; updated_by: string; updated_at: string } | null;
  applicable: boolean;
  note: string | null;
  last_run: { status: "ran" | "not_applicable" | "failed" | "off"; note: string | null; found: number | null; at: string } | null;
  score: {
    recall: number | null; precision: number | null; false_alarms_per_week: number | null; since: string; until: string;
    /** An agentic detector's score in shadow, per bundle: the share of its proposals matching what no rule caught. */
    shadow?: { bundle: string; matched: number | null; precision: number | null; recall?: number | null; proposals: number;
      passes?: boolean | null; windows?: number; model: string | null }[];
    /** A statistical detector scored on replay on each bundle (the slow-drift detector): recall of the slow upsets. */
    bundles?: { bundle: string; recall: number | null; precision: number | null; false_alarms_per_week: number | null;
      passes: boolean | null; since: string; until: string }[];
  } | null;
  eval: string | null;
  settings: DetectorParam[];
  closeouts: DetectorCloseouts;
  version?: number;
}

/** How the cases a detector or provider raised were closed out (P3.8b). */
export interface Closeouts {
  cases: number; closed: number; real: number; false_alarm: number;
  confirmed_rate: number | null; false_alarm_rate: number | null;
}

/** A registered detector's close-outs, with duplicates counted as noise beside false alarms, and per equipment class
 * (P6.3a). */
export interface DetectorTally extends Closeouts {
  duplicate: number; data_problem: number; noise: number; noise_rate: number | null;
}
export interface DetectorCloseouts extends DetectorTally {
  by_class: (DetectorTally & { class: string })[];
}

export type Trust = "route" | "triage" | "mute";

export interface ProviderRow {
  system: string; name: string; label: string; type: string; enabled: boolean;
  trust: { class: string; trust: Trust; reason: string; updated_by: string; updated_at: string }[];
  closeouts: Closeouts;
}

export interface EquipmentClass { code: string; name: string; units: number }

/** A quieter value proposed for a noisy detector, replayed on its closed cases (P6.3). */
export interface TuningProposal {
  id: number; item_id: number | null; title: string; detector: string; param: string; class: string | null;
  current: number; proposed: number; cases: number; windows: number; noise_rate: number;
  before: { noise: number; real: number }; after: { noise: number; real: number }; missed: number[];
}

/** A watch proposal (P3.3) with a person's verdict on it (P3.4). */
export interface WatchProposal {
  id: number; subject: string | null; start: string | null; end: string | null; since: string; until: string;
  why: string; ruled_out: string | null; cited: boolean; model: string | null; run_at: string; area_name: string | null;
  verdict: "confirmed" | "rejected" | null; verdict_by: string | null; verdict_at: string | null;
  pattern: string | null; event_kind: string | null;
}

/** A rule drafted from a pattern of confirmed proposals, scored on replay where the asset has a fake plant's events. */
export interface PromotedRule {
  id: number; pattern: string; status: "draft" | "published" | "retired";
  spec: { role: string; class: string; direction: "high" | "low"; z: number; minutes: number; baseline_days: number };
  examples: { id: number; start: string | null; end: string | null; shift_z: number | null }[];
  score: { recall: number | null; precision: number | null; false_alarms_per_week: number | null; events: number;
    detected: number; since: string; until: string; kinds: string[] } | null;
  drafted_by: string; drafted_at: string; published_by: string | null; published_at: string | null;
  retired_by: string | null; retired_at: string | null; reason: string | null;
}

export interface WatchPattern {
  pattern: string; role: string; class: string; direction: "high" | "low"; confirmed: number; needed: number;
  ready: boolean; smallest_z: number | null; shortest_minutes: number | null; rule: PromotedRule | null;
}

/** The watch in live mode (P3.11d): what it raised for triage, confirmed real, and closed out as false alarms. */
export interface WatchLiveScore { raised: number; confirmed: number; false_alarms: number; precision: number | null }
export interface Promotions {
  proposals: WatchProposal[]; patterns: WatchPattern[]; rules: PromotedRule[]; unreviewed: number; live?: WatchLiveScore;
}

export const detectionApi = {
  promotions: () => request<Promotions>("GET", "/settings/detection/promotions"),
  judgeProposal: (id: number, real: boolean, by: string) =>
    request<WatchProposal>("PUT", `/settings/detection/proposals/${id}/verdict`, undefined, { real, by }),
  draftRule: (pattern: string, by: string) =>
    request<PromotedRule>("POST", `/settings/detection/patterns/${encodeURIComponent(pattern)}/draft`, undefined, { by }),
  publishRule: (id: number, by: string, reason: string) =>
    request<PromotedRule>("PUT", `/settings/detection/rules/${id}/publish`, undefined, { by, reason }),
  retireRule: (id: number, by: string, reason: string) =>
    request<PromotedRule>("PUT", `/settings/detection/rules/${id}/retire`, undefined, { by, reason }),
  detectors: () =>
    request<{ project: string | null; classes: EquipmentClass[]; detectors: DetectorRow[]; providers: ProviderRow[];
      trust_levels: Record<Trust, string> }>("GET", "/settings/detectors"),
  setProviderTrust: (system: string, name: string, trust: Trust, cls: string | null, by: string, reason: string) =>
    request<unknown>("PUT", `/settings/providers/${encodeURIComponent(system)}/${encodeURIComponent(name)}/trust`, undefined,
      { trust, class: cls, by, reason }),
  switchDetector: (name: string, on: boolean, by: string, reason: string) =>
    request<unknown>("PUT", `/settings/detectors/${encodeURIComponent(name)}/on`, undefined, { on, by, reason }),
  tuningProposals: () => request<TuningProposal[]>("GET", "/settings/detectors/tuning"),
  acceptTuning: (id: number, by: string, note?: string) =>
    request<unknown>("POST", `/settings/detectors/tuning/${id}/accept`, undefined, { by, note: note ?? null }),
  setTuningAside: (id: number, by: string, reason: string) =>
    request<unknown>("POST", `/settings/detectors/tuning/${id}/set-aside`, undefined, { by, reason }),
  tuneDetector: (name: string, key: string, change: { value?: unknown; class?: string | null; reset?: boolean }, by: string, reason: string) =>
    request<unknown>("PUT", `/settings/detectors/${encodeURIComponent(name)}/params/${encodeURIComponent(key)}`, undefined,
      { ...change, by, reason }),
};

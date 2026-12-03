import { useState } from "react";
import { when } from "../format";
import { api, type LogLevel } from "../api";
import { Status, useAsync, useLive } from "../lib";
import { Badge, Button, Checkbox, Empty, Heading, Input, Line, Select, Table, Tabs, Text } from "../ui";

const LEVELS = [{ key: "", label: "All" }, { key: "warning", label: "Warnings" }, { key: "error", label: "Errors" }];
const WINDOWS = [[15, "Last 15 minutes"], [60, "Last hour"], [360, "Last 6 hours"], [0, "Last day"]] as const;
const TONE: Record<LogLevel, "danger" | "warn" | "muted"> = { error: "danger", warning: "warn", info: "muted" };
const LIVE_MS = 3000;

/** What the deployment's processes printed (the API, Dagster and its runs, the agent workers), newest first, with
 * secrets masked. Followed live every few seconds while the page is in view. Administrators only. */
export function ServiceLogs({ query }: { query: URLSearchParams }) {
  const [level, setLevel] = useState(query.get("level") ?? "");
  const [service, setService] = useState(query.get("service") ?? "");
  const [text, setText] = useState(query.get("q") ?? "");
  const [minutes, setMinutes] = useState(Number(query.get("minutes") ?? 0));
  const [live, setLive] = useState(true);
  const q = text.trim();
  const logs = useAsync(() => api.serviceLogs({ level, service, q, minutes }), [level, service, q, minutes]);
  useLive(live ? [logs.reload] : [], LIVE_MS);
  const d = logs.data;
  return <div>
    <Heading>Logs</Heading>
    <Tabs label="Level" small items={LEVELS.map((l) => ({ key: l.key, label: l.label, current: level === l.key,
      onSelect: () => setLevel(l.key) }))} />
    <Line small wrap>
      <Select aria-label="Service" value={service} onChange={(e) => setService(e.target.value)}>
        <option value="">Every service</option>
        {d?.services.map((s) => <option key={s} value={s}>{s}</option>)}
      </Select>
      <Select aria-label="Window" value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
        {WINDOWS.map(([m, label]) => <option key={m} value={m}>{label}</option>)}
      </Select>
      <Input aria-label="Search the log" placeholder="search" value={text} onChange={(e) => setText(e.target.value)} />
      <Checkbox checked={live} onChange={setLive}>Live</Checkbox>
      <Button disabled={logs.loading} onClick={logs.reload}>Refresh</Button>
    </Line>
    <Status of={logs} />
    {d && (d.lines.length === 0
      ? <Empty>{d.latest_id === null ? "Nothing recorded yet. Lines are kept once the deployment restarts on this version."
        : "No lines match."}</Empty>
      : <Table density="compact">
        <thead><tr><th>When</th><th>Service</th><th>Level</th><th>Line</th></tr></thead>
        <tbody>{d.lines.map((r) => <tr key={r.id}>
          <td><Text small>{when(r.at, "", true)}</Text></td>
          <td><Text small>{r.service}</Text></td>
          <td><Badge tone={TONE[r.level]}>{r.level}</Badge></td>
          <td><Text mono small>{r.line}</Text></td>
        </tr>)}</tbody>
      </Table>)}
  </div>;
}

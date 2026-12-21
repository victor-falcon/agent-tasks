import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DataPaths } from "./paths.ts";
import { pidAlive } from "./runner-lock.ts";
import { writeJsonAtomic } from "./store.ts";

// A dashboard (`agent-tasks top`) open in a Herdr terminal leaves
// `state/dashboards/<pid>.json` while it runs, with that terminal. A runner
// outside Herdr (a systemd service, say) has no terminal of its own to open
// runs under: it opens them under the dashboard's instead, so they show up in
// the dashboard's space, nested under it, as they did when the runner ran in
// that tab.

export interface DashboardTerminal {
  pid: number;
  /** `$HC_TERMINAL_ID` of the dashboard's terminal. */
  terminal: string;
  started_at: string;
}

function dashboardsDir(paths: DataPaths): string {
  return join(paths.stateDir, "dashboards");
}

/** Records the dashboard's terminal; the returned function removes the record. */
export function registerDashboardTerminal(paths: DataPaths, entry: DashboardTerminal): () => void {
  const file = join(dashboardsDir(paths), `${entry.pid}.json`);
  try {
    writeJsonAtomic(file, entry);
  } catch {
    // Only where runs open depends on it: the dashboard works without it.
    return () => {};
  }
  return () => rmSync(file, { force: true });
}

/**
 * The terminal of the most recently opened dashboard that is still running,
 * or null. Records of dashboards that are gone are removed.
 */
export function liveDashboardTerminal(paths: DataPaths, alive: (pid: number) => boolean = pidAlive): string | null {
  const dir = dashboardsDir(paths);
  if (!existsSync(dir)) return null;
  let best: DashboardTerminal | null = null;
  for (const name of readdirSync(dir)) {
    if (!/^\d+\.json$/.test(name)) continue;
    const file = join(dir, name);
    let entry: DashboardTerminal;
    try {
      entry = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue; // being written
    }
    if (!Number.isInteger(entry?.pid) || typeof entry.terminal !== "string" || entry.terminal === "" || !alive(entry.pid)) {
      rmSync(file, { force: true });
      continue;
    }
    if (!best || String(entry.started_at) > String(best.started_at)) best = entry;
  }
  return best?.terminal ?? null;
}

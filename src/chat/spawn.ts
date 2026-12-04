import { AgentTasksError } from "../errors.ts";

// Running a command without blocking the event loop (the runner's ticks go on
// meanwhile), in its own process group so that a timeout or the runner
// stopping kills what it started too. Its output is read as it comes, and
// once it has exited a child it left behind holding the pipes can't keep the
// caller waiting.

/** After SIGTERM, how long the group has before SIGKILL. */
const KILL_GRACE_MS = 5000;
/** After the command exits, how long to wait for the end of its output. */
const OUTPUT_GRACE_MS = 2000;

export interface SpawnRequest {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  /** Kills the command (the runner stopping). */
  signal: AbortSignal;
}

export interface SpawnResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
}

function collect(stream: ReadableStream<Uint8Array>): { done: Promise<void>; text(): string } {
  const chunks: Uint8Array[] = [];
  const done = (async () => {
    for await (const chunk of stream) chunks.push(chunk);
  })().catch(() => {});
  return { done, text: () => Buffer.concat(chunks).toString("utf8") };
}

export async function spawnAsync(req: SpawnRequest): Promise<SpawnResult> {
  let proc;
  try {
    proc = Bun.spawn(req.argv, { cwd: req.cwd, env: req.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  } catch (err) {
    throw new AgentTasksError("chat_agent", `could not run ${req.argv[0]}: ${(err as Error).message}`);
  }
  const out = collect(proc.stdout);
  const err = collect(proc.stderr);
  let timedOut = false;
  let aborted = false;
  let escalate: ReturnType<typeof setTimeout> | undefined;
  const kill = () => {
    killGroup(proc.pid, "SIGTERM");
    escalate ??= setTimeout(() => killGroup(proc.pid, "SIGKILL"), KILL_GRACE_MS);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, req.timeoutMs);
  const onAbort = () => {
    aborted = true;
    kill();
  };
  req.signal.addEventListener("abort", onAbort, { once: true });
  if (req.signal.aborted) onAbort();
  try {
    const code = await proc.exited;
    // Killed: make sure nothing of the group is left.
    if (timedOut || aborted) killGroup(proc.pid, "SIGKILL");
    await Promise.race([Promise.all([out.done, err.done]), Bun.sleep(OUTPUT_GRACE_MS)]);
    return { code, stdout: out.text(), stderr: err.text(), timedOut, aborted };
  } finally {
    clearTimeout(timer);
    clearTimeout(escalate);
    req.signal.removeEventListener("abort", onAbort);
  }
}

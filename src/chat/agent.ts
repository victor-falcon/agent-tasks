import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { ResolvedAgent } from "../config.ts";
import { AgentTasksError } from "../errors.ts";
import { type Env, homeDir } from "../paths.ts";
import type { TelegramMessage } from "../telegram/index.ts";
import type { ReplyContext } from "./state.ts";

// The chat's agent: a headless Claude Code session (`claude -p`) per
// conversation, resumed for each next message. What it is told (the system
// prompt, the first turn's list of tasks, what a message replies to) and how
// it runs.

/** A turn that takes longer is killed and reported as failed. */
export const AGENT_TIMEOUT_MS = 20 * 60_000;

/**
 * Where every conversation runs: ~/Projects when it exists, else the home
 * folder. `claude --resume` finds a session by its folder, so it never changes.
 */
export function chatWorkdir(env: Env): string {
  const home = homeDir(env);
  const projects = join(home, "Projects");
  return existsSync(projects) ? projects : home;
}

export function systemPrompt(channelLabel: string, workdir: string): string {
  return `You are talking with the user through Telegram, in their "${channelLabel}" chat, instead of at their terminal. Treat it as a normal Claude Code conversation: they ask, you answer or do the work, they follow up. The conversation runs in ${workdir}, where their projects are; work anywhere on their machine as needed.

Context you may need:
- They also use Telegram for their scheduled agent-tasks: runs post reports to these chats. When they talk about one of them (even loosely, e.g. "the task that promotes Big Year"), use the agent-tasks CLI: \`agent-tasks list\`, \`agent-tasks show <task-id> --instructions\`, \`agent-tasks runs <task-id>\`, \`agent-tasks log <run_ref>\`, \`agent-tasks edit\`, \`agent-tasks add\`. If you took a message to be about a task, say which.
- They can't see your terminal: don't run anything detached, don't open new windows, and don't wait on them mid-turn. If something needs their decision, finish your turn with the question.

Your final message of each turn is sent to them on Telegram as is. So:
- Spanish, concise, like a chat: lead with the answer or what you did. Longer only when the content needs it.
- Telegram HTML only: <b>, <i>, <code>, <pre>, <a href="...">. No Markdown, no headings, no tables, no other tags. Escape &, < and > in plain text as &amp; &lt; &gt;.
- Nothing else in that final message: no preamble, no "here is the answer".
`;
}

/** The words of a message: its text, or the caption of a photo or file. */
export function messageText(msg: TelegramMessage): string {
  return msg.text ?? msg.caption ?? "";
}

/** The file id of the image in a message (the largest photo size, or an image sent as a file), or null. */
export function imageFileId(msg: TelegramMessage): string | null {
  if (msg.photo && msg.photo.length > 0) return msg.photo.at(-1)!.file_id;
  if (msg.document?.mime_type?.startsWith("image/")) return msg.document.file_id;
  return null;
}

/** Text or an image: something to answer. */
export function isActionable(msg: TelegramMessage): boolean {
  return messageText(msg) !== "" || imageFileId(msg) !== null;
}

export interface PromptInput {
  text: string;
  image: string | null;
  replyTo: ReplyContext | null;
  /** The first turn of a conversation gets the list of tasks: `id: title (folder)` lines. */
  tasks: string | null;
}

/** The turn's prompt, as the old telegram-listen composed it. */
export function composePrompt(input: PromptInput): string {
  const parts: string[] = [];
  if (input.tasks !== null) parts.push(`(New conversation. Their scheduled agent-tasks, id: title (folder):\n${input.tasks})\n\n`);
  if (input.replyTo) {
    const who = input.replyTo.from_bot ? "your earlier answer" : "a message";
    const source = input.replyTo.run_ref ? `, posted by the agent-tasks run ${input.replyTo.run_ref}` : "";
    parts.push(`(They are replying to ${who}${source}:\n«${(input.replyTo.text || "(no text)").slice(0, 1500)}»)\n\n`);
  }
  parts.push(input.text || "(no text: only the attached image)");
  if (input.image) parts.push(`\n\n(They attached an image, saved at ${input.image}. Read it before answering: it is part of what they are telling you.)`);
  return parts.join("");
}

/**
 * This environment without what would make claude use an API key or think it
 * runs inside another Claude Code session; ~/.local/bin on the PATH (where
 * claude and agent-tasks usually live).
 */
export function agentEnv(env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || key === "ANTHROPIC_API_KEY" || key === "CLAUDECODE" || key.startsWith("CLAUDE_CODE_")) continue;
    out[key] = value;
  }
  const localBin = join(homeDir(env), ".local", "bin");
  const path = (out.PATH ?? "").split(delimiter).filter(Boolean);
  if (!path.includes(localBin)) out.PATH = [localBin, ...path].join(delimiter);
  return out;
}

/** The command line of one turn: the config's agent, with `claude -p`'s flags. */
export function agentArgv(agent: ResolvedAgent, system: string, prompt: string, sessionId: string | null): string[] {
  const flags = ["-p", "--output-format", "json", "--dangerously-skip-permissions", "--append-system-prompt", system];
  if (sessionId) flags.push("--resume", sessionId);
  flags.push(prompt);
  if (agent.shell) return ["/bin/sh", "-c", `${agent.command} "$@"`, "agent", ...agent.args, ...flags];
  return [agent.command, ...agent.args, ...flags];
}

export interface SpawnRequest {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  /** Kills the agent (the runner stopping). */
  signal: AbortSignal;
}

export interface SpawnResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

export type SpawnAgent = (req: SpawnRequest) => Promise<SpawnResult>;

/** Runs the agent without blocking the event loop (the runner's ticks go on meanwhile). */
export const spawnAgent: SpawnAgent = async (req) => {
  let proc;
  try {
    proc = Bun.spawn(req.argv, { cwd: req.cwd, env: req.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (err) {
    throw new AgentTasksError("chat_agent", `could not run ${req.argv[0]}: ${(err as Error).message}`);
  }
  let timedOut = false;
  let aborted = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, req.timeoutMs);
  const onAbort = () => {
    aborted = true;
    proc.kill();
  };
  req.signal.addEventListener("abort", onAbort, { once: true });
  if (req.signal.aborted) onAbort();
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr, timedOut, aborted };
  } finally {
    clearTimeout(timer);
    req.signal.removeEventListener("abort", onAbort);
  }
};

/** The end of a long text, for an error message. */
const tail = (text: string) => text.trim().slice(-300);

/** The answer and session of `claude -p --output-format json`'s output; throws what went wrong. */
export function parseAgentOutput(result: SpawnResult): { answer: string; sessionId: string | null } {
  if (result.aborted) throw new AgentTasksError("chat_agent", "the runner stopped while the agent was working");
  if (result.timedOut) throw new AgentTasksError("chat_agent", `the agent took more than ${AGENT_TIMEOUT_MS / 60_000} min and was stopped`);
  let out: { result?: unknown; session_id?: unknown; is_error?: unknown };
  try {
    out = JSON.parse(result.stdout) as typeof out;
  } catch {
    throw new AgentTasksError("chat_agent", `the agent exited with ${result.code}: ${tail(result.stderr || result.stdout) || "no output"}`);
  }
  if (out.is_error) throw new AgentTasksError("chat_agent", `the agent failed: ${tail(String(out.result ?? ""))}`);
  return { answer: typeof out.result === "string" ? out.result.trim() : "", sessionId: typeof out.session_id === "string" ? out.session_id : null };
}

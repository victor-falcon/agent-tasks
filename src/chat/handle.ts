import { writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import type { ResolvedAgent } from "../config.ts";
import { AgentTasksError } from "../errors.ts";
import type { DataPaths } from "../paths.ts";
import { listTasks } from "../store.ts";
import { escapeHtml, findSent, sendToChannel, type TelegramBot, type TelegramConfig, type TelegramDeps, type TelegramMessage } from "../telegram/index.ts";
import { AGENT_TIMEOUT_MS, agentArgv, composePrompt, imageFileId, messageText, parseAgentOutput, type SpawnAgent, sessionNotFound, systemPrompt } from "./agent.ts";
import { type ChatMessage, type ChatMessagePatch, type Conversation, ensureChatDir, recordMessage, type ReplyContext, resolveConversation, saveTurn } from "./state.ts";

// Answering one message of a channel (it already got its 👀): "typing…"
// while the agent works, the answer as a reply (👍), or 😢 and "No pude
// responder" when it fails. The listener calls it one message at a time per
// channel; `chat replay` calls it for one message.

/** A line for runner.log (and the screen): never more of the message than a short preview, never the token. */
export interface ChatLogLine {
  at: Date;
  /** Null for the listener's own lines (connected, polling failed…). */
  channel: string | null;
  message: string;
  level: "info" | "error";
}

export interface ChatDeps {
  paths: DataPaths;
  telegram: TelegramConfig;
  /** For `sendToChannel` (the answers are recorded like any message the bot sends). */
  telegramDeps: TelegramDeps;
  bot: TelegramBot;
  /** The config's agent: its command runs `claude -p`. */
  agent: ResolvedAgent;
  workdir: string;
  /** The agent's environment (see `agentEnv`). */
  agentEnv: Record<string, string>;
  now(): Date;
  spawn: SpawnAgent;
  /** Aborted when the runner stops: a working agent is killed. */
  signal: AbortSignal;
  log(line: ChatLogLine): void;
  typingEveryMs?: number;
  agentTimeoutMs?: number;
}

/** The start of a message for a log line: one line, at most 40 characters. */
export function preview(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 40 ? `${flat.slice(0, 39)}…` : flat;
}

const seconds = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, "0")}s`);

/** What a message replies to: the quoted text, and the run that posted it when known. */
export function replyContext(paths: DataPaths, chatId: number, msg: TelegramMessage): ReplyContext | null {
  const reply = msg.reply_to_message;
  if (!reply) return null;
  let runRef: string | null = null;
  try {
    runRef = findSent(paths, chatId, reply.message_id)?.run_ref ?? null;
  } catch {
    runRef = null; // an unreadable record only loses the run's name
  }
  return { message_id: reply.message_id, from_bot: reply.from?.is_bot === true, run_ref: runRef, text: messageText(reply) };
}

/** `id: title (folder)` per task, for a conversation's first turn. */
function tasksOverview(paths: DataPaths): string {
  try {
    const tasks = listTasks(paths).items;
    return tasks.length === 0 ? "(none)" : tasks.map((t) => `- ${t.id}: ${t.title} (${t.cwd})`).join("\n");
  } catch (err) {
    return `(could not list them: ${(err as Error).message})`;
  }
}

/** A reaction is a nicety: never fail on it. */
export async function react(bot: TelegramBot, chatId: number, messageId: number, emoji: string): Promise<void> {
  await bot.setReaction(chatId, messageId, emoji).catch(() => {});
}

/** "typing…" now and every few seconds until the returned function is called. */
function startTyping(deps: ChatDeps, chatId: number): () => void {
  const send = () => void deps.bot.sendTyping(chatId).catch(() => {});
  send();
  const timer = setInterval(send, deps.typingEveryMs ?? 5000);
  return () => clearInterval(timer);
}

async function saveImage(deps: ChatDeps, channel: string, chatId: number, msg: TelegramMessage): Promise<string | null> {
  const fileId = imageFileId(msg);
  if (!fileId) return null;
  const { path, bytes } = await deps.bot.downloadFile(fileId);
  const dest = join(ensureChatDir(deps.paths, "inbox"), `${channel}_${chatId < 0 ? "m" : ""}${Math.abs(chatId)}_${msg.message_id}${extname(path) || ".jpg"}`);
  writeFileSync(dest, bytes, { mode: 0o600 });
  return dest;
}

/** Records a change of the message; the state file failing must not stop the answer. */
function record(deps: ChatDeps, channel: string, patch: ChatMessagePatch): void {
  try {
    recordMessage(deps.paths, patch);
  } catch (err) {
    deps.log({ at: deps.now(), channel, level: "error", message: `could not record message ${patch.message_id}: ${(err as Error).message}` });
  }
}

/** One turn of the agent; a session claude no longer has is replaced by a new conversation. */
async function runTurn(deps: ChatDeps, channel: string, conversation: Conversation | null, prompt: (first: boolean) => string, mid: number): Promise<{ answer: string; session: string | null; resumed: Conversation | null }> {
  const label = deps.telegram.channels[channel]?.label ?? channel;
  const timeoutMs = deps.agentTimeoutMs ?? AGENT_TIMEOUT_MS;
  const run = (sessionId: string | null) =>
    deps.spawn({ argv: agentArgv(deps.agent, systemPrompt(label, deps.workdir), prompt(sessionId === null), sessionId), cwd: deps.workdir, env: deps.agentEnv, timeoutMs, signal: deps.signal });
  let resumed = conversation;
  let result = await run(conversation?.session_id ?? null);
  if (conversation && sessionNotFound(result)) {
    deps.log({ at: deps.now(), channel, level: "info", message: `message ${mid}: session ${conversation.session_id.slice(0, 8)} is gone; opening a new conversation` });
    resumed = null;
    result = await run(null);
  }
  const { answer, sessionId } = parseAgentOutput(result, timeoutMs);
  return { answer, session: sessionId ?? resumed?.session_id ?? null, resumed };
}

/**
 * Answers one message (already recorded as queued). Never throws: a failure is
 * reported in the chat, in runner.log and in messages.jsonl.
 */
export async function handleMessage(deps: ChatDeps, channel: string, msg: TelegramMessage): Promise<ChatMessage["status"]> {
  const chatId = msg.chat.id;
  const mid = msg.message_id;
  const key = { chat_id: chatId, message_id: mid };
  const started = deps.now();
  if (deps.signal.aborted) {
    // The runner stopped before its turn: no agent and no "No pude responder" per message, just 😢.
    const error = `the runner stopped before answering it (replay it with agent-tasks chat replay ${mid})`;
    record(deps, channel, { ...key, status: "failed", updated_at: started.toISOString(), finished_at: started.toISOString(), error });
    deps.log({ at: started, channel, level: "error", message: `message ${mid} failed: ${error}` });
    await react(deps.bot, chatId, mid, "😢");
    return "failed";
  }
  const stopTyping = startTyping(deps, chatId);
  try {
    const image = await saveImage(deps, channel, chatId, msg);
    const { conversation, expired } = resolveConversation(deps.paths, channel, started);
    if (expired) deps.log({ at: started, channel, level: "info", message: `conversation closed after ${Math.round((started.getTime() - Date.parse(expired.last_at)) / 60_000)} min idle` });
    const replyTo = replyContext(deps.paths, chatId, msg);
    record(deps, channel, { ...key, status: "working", updated_at: started.toISOString(), started_at: started.toISOString(), image, reply_to: replyTo, session_id: conversation?.session_id ?? null, new_conversation: conversation === null });
    deps.log({ at: started, channel, level: "info", message: `message ${mid} ${conversation ? `continues the conversation (${conversation.session_id.slice(0, 8)})` : "opens a new conversation"}` });

    const prompt = (first: boolean) => composePrompt({ text: messageText(msg), image, replyTo, tasks: first ? tasksOverview(deps.paths) : null });
    const turn = await runTurn(deps, channel, conversation, prompt, mid);
    const answeredAt = deps.now();
    if (turn.session) saveTurn(deps.paths, channel, turn.resumed, turn.session, answeredAt);
    const answer = turn.answer || "<i>(el agente terminó sin respuesta)</i>";
    // Kept before sending: if Telegram fails now, the answer is still in `chat status`, and replaying
    // would run the agent (and what it did) again.
    record(deps, channel, { ...key, session_id: turn.session, new_conversation: turn.resumed === null, answer });

    let sent;
    try {
      sent = await sendToChannel(deps.telegram, deps.paths, { channel, text: answer, html: true, replyTo: mid, runRef: null, by: "chat", at: answeredAt }, deps.telegramDeps);
    } catch (err) {
      throw new AgentTasksError("chat_send", `the agent answered, but sending it failed (${(err as Error).message}); the answer is in agent-tasks chat status --json`);
    }
    await react(deps.bot, chatId, mid, "👍");
    const duration = answeredAt.getTime() - started.getTime();
    record(deps, channel, { ...key, status: "answered", updated_at: answeredAt.toISOString(), finished_at: answeredAt.toISOString(), duration_ms: duration, answer_message_ids: sent.message_ids, error: null });
    deps.log({ at: answeredAt, channel, level: "info", message: `message ${mid} answered in ${seconds(duration)}${sent.plain_fallback ? " (as plain text: Telegram refused the HTML)" : ""}` });
    return "answered";
  } catch (err) {
    const failedAt = deps.now();
    const error = err instanceof AgentTasksError ? err.message : String((err as Error)?.message ?? err);
    record(deps, channel, { ...key, status: "failed", updated_at: failedAt.toISOString(), finished_at: failedAt.toISOString(), duration_ms: failedAt.getTime() - started.getTime(), error });
    deps.log({ at: failedAt, channel, level: "error", message: `message ${mid} failed: ${error}` });
    await react(deps.bot, chatId, mid, "😢");
    await deps.bot.sendMessage(chatId, `⚠️ No pude responder: <code>${escapeHtml(error.slice(0, 800))}</code>`, { html: true, replyTo: mid }).catch((e: unknown) => {
      deps.log({ at: deps.now(), channel, level: "error", message: `could not report the failure of message ${mid}: ${(e as Error).message}` });
    });
    return "failed";
  } finally {
    stopTyping();
  }
}

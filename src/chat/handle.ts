import { mkdirSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import type { ResolvedAgent } from "../config.ts";
import { AgentTasksError } from "../errors.ts";
import type { DataPaths } from "../paths.ts";
import { listTasks } from "../store.ts";
import { escapeHtml, findSent, sendToChannel, type TelegramBot, type TelegramConfig, type TelegramDeps, type TelegramMessage } from "../telegram/index.ts";
import { AGENT_TIMEOUT_MS, agentArgv, composePrompt, imageFileId, messageText, parseAgentOutput, type SpawnAgent, systemPrompt } from "./agent.ts";
import { type ChatMessage, closeConversation, inboxDir, openConversation, readConversations, recordMessage, type ReplyContext, saveTurn } from "./state.ts";

// Answering one message of a channel: 👀, "typing…" while the agent works,
// the answer as a reply (👍), or 😢 and "No pude responder" when it fails.
// The listener calls it one message at a time per channel; `chat replay`
// calls it for one message.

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
export function replyContext(deps: Pick<ChatDeps, "paths">, chatId: number, msg: TelegramMessage): ReplyContext | null {
  const reply = msg.reply_to_message;
  if (!reply) return null;
  let runRef: string | null = null;
  try {
    runRef = findSent(deps.paths, chatId, reply.message_id)?.run_ref ?? null;
  } catch {
    runRef = null;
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
async function react(deps: ChatDeps, chatId: number, messageId: number, emoji: string): Promise<void> {
  await deps.bot.setReaction(chatId, messageId, emoji).catch(() => {});
}

async function saveImage(deps: ChatDeps, channel: string, chatId: number, msg: TelegramMessage): Promise<string | null> {
  const fileId = imageFileId(msg);
  if (!fileId) return null;
  const { path, bytes } = await deps.bot.downloadFile(fileId);
  const dir = inboxDir(deps.paths);
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, `${channel}_${chatId < 0 ? "m" : ""}${Math.abs(chatId)}_${msg.message_id}${extname(path) || ".jpg"}`);
  writeFileSync(dest, bytes);
  return dest;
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
  await react(deps, chatId, mid, "👀");
  const typing = setInterval(() => void deps.bot.sendTyping(chatId).catch(() => {}), deps.typingEveryMs ?? 5000);
  void deps.bot.sendTyping(chatId).catch(() => {});
  try {
    if (deps.signal.aborted) throw new AgentTasksError("chat_agent", "the runner stopped before answering it");
    const image = await saveImage(deps, channel, chatId, msg);

    const stored = readConversations(deps.paths)[channel];
    let conversation = openConversation(deps.paths, channel, started);
    if (stored && !conversation) {
      closeConversation(deps.paths, channel);
      deps.log({ at: started, channel, level: "info", message: `conversation closed after ${Math.round((started.getTime() - Date.parse(stored.last_at)) / 60_000)} min idle` });
      conversation = null;
    }
    const sessionId = conversation?.session_id ?? null;
    const replyTo = replyContext(deps, chatId, msg);
    recordMessage(deps.paths, { ...key, status: "working", updated_at: started.toISOString(), started_at: started.toISOString(), image, reply_to: replyTo, session_id: sessionId, new_conversation: sessionId === null });
    deps.log({ at: started, channel, level: "info", message: `message ${mid} ${sessionId ? `continues the conversation (${sessionId.slice(0, 8)})` : "opens a new conversation"}` });

    const label = deps.telegram.channels[channel]?.label ?? channel;
    const prompt = composePrompt({ text: messageText(msg), image, replyTo, tasks: sessionId ? null : tasksOverview(deps.paths) });
    const result = await deps.spawn({
      argv: agentArgv(deps.agent, systemPrompt(label, deps.workdir), prompt, sessionId),
      cwd: deps.workdir,
      env: deps.agentEnv,
      timeoutMs: deps.agentTimeoutMs ?? AGENT_TIMEOUT_MS,
      signal: deps.signal,
    });
    const { answer, sessionId: newSession } = parseAgentOutput(result);
    const answeredAt = deps.now();
    const session = newSession ?? sessionId;
    if (session) saveTurn(deps.paths, channel, conversation, session, answeredAt);

    const text = answer || "<i>(el agente terminó sin respuesta)</i>";
    const sent = await sendToChannel(deps.telegram, deps.paths, { channel, text, html: true, replyTo: mid, runRef: null, by: "chat", at: answeredAt }, deps.telegramDeps);
    await react(deps, chatId, mid, "👍");
    const duration = answeredAt.getTime() - started.getTime();
    recordMessage(deps.paths, { ...key, status: "answered", updated_at: answeredAt.toISOString(), finished_at: answeredAt.toISOString(), duration_ms: duration, session_id: session, answer: text, answer_message_ids: sent.message_ids, error: null });
    deps.log({ at: answeredAt, channel, level: "info", message: `message ${mid} answered in ${seconds(duration)}${sent.plain_fallback ? " (as plain text: Telegram refused the HTML)" : ""}` });
    return "answered";
  } catch (err) {
    const failedAt = deps.now();
    const error = err instanceof AgentTasksError ? err.message : String((err as Error)?.message ?? err);
    recordMessage(deps.paths, { ...key, status: "failed", updated_at: failedAt.toISOString(), finished_at: failedAt.toISOString(), duration_ms: failedAt.getTime() - started.getTime(), error });
    deps.log({ at: failedAt, channel, level: "error", message: `message ${mid} failed: ${error}` });
    await react(deps, chatId, mid, "😢");
    await deps.bot.sendMessage(chatId, `⚠️ No pude responder: <code>${escapeHtml(error).slice(0, 800)}</code>`, { html: true, replyTo: mid }).catch((e: unknown) => {
      deps.log({ at: deps.now(), channel, level: "error", message: `could not report the failure of message ${mid}: ${(e as Error).message}` });
    });
    return "failed";
  } finally {
    clearInterval(typing);
  }
}

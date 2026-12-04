import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DataPaths } from "../paths.ts";
import { pidAlive } from "../runner-lock.ts";
import { writeJsonAtomic } from "../store.ts";

// The chat listener's state, in the data folder (state/chat/), as plain files
// any process can read: `chat status`, the dashboard. The listener (inside
// the runner) writes them; `chat close` and `chat replay` write some too.
//
//   offset              the next Telegram update to ask for
//   listener.json       the listener: pid, last poll, last error, the bot's username
//   conversations.json  the open conversation of each channel (its Claude session)
//   messages.jsonl      every message from the owner and how it went, as patches
//   inbox/              the images he sent

/** A conversation is closed after this long without a message; the next one opens a new session. */
export const IDLE_CLOSE_MS = 45 * 60_000;

type StatePaths = Pick<DataPaths, "stateDir">;

export function chatDir(paths: StatePaths): string {
  return join(paths.stateDir, "chat");
}

/** Creates state/chat/, readable only by the user: it holds the messages, answers and images. */
export function ensureChatDir(paths: StatePaths, sub?: string): string {
  const dir = sub ? join(chatDir(paths), sub) : chatDir(paths);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function inboxDir(paths: StatePaths): string {
  return join(chatDir(paths), "inbox");
}

const file = (paths: StatePaths, name: string) => join(chatDir(paths), name);

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Offset
// ---------------------------------------------------------------------------

export function readOffset(paths: StatePaths): number | null {
  try {
    const n = Number(readFileSync(file(paths, "offset"), "utf8").trim());
    return Number.isSafeInteger(n) ? n : null;
  } catch {
    return null;
  }
}

export function writeOffset(paths: StatePaths, offset: number): void {
  ensureChatDir(paths);
  writeFileSync(file(paths, "offset"), `${offset}\n`);
}

// ---------------------------------------------------------------------------
// The listener
// ---------------------------------------------------------------------------

export interface ListenerStatus {
  pid: number;
  started_at: string;
  /** Set when it stopped cleanly. */
  stopped_at: string | null;
  /** The last poll that Telegram answered. */
  last_poll_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  /** Another client polls the same bot (409 Conflict): this one is backing off. */
  conflict: boolean;
  bot_username: string | null;
  /** The channels it listens on. */
  channels: string[];
}

export function readListenerStatus(paths: StatePaths): ListenerStatus | null {
  return readJson<ListenerStatus>(file(paths, "listener.json"));
}

export function writeListenerStatus(paths: StatePaths, status: ListenerStatus): void {
  ensureChatDir(paths);
  writeJsonAtomic(file(paths, "listener.json"), status);
}

/** Whether a listener is running: it has not stopped and its process (the runner) is alive. */
export function listenerAlive(status: ListenerStatus | null, alive: (pid: number) => boolean = pidAlive): boolean {
  return status !== null && status.stopped_at === null && alive(status.pid);
}

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

export interface Conversation {
  /** The Claude session the next message resumes. */
  session_id: string;
  started_at: string;
  /** The last message answered. */
  last_at: string;
  /** Messages answered in it. */
  messages: number;
}

export type Conversations = Record<string, Conversation>;

export function readConversations(paths: StatePaths): Conversations {
  return readJson<Conversations>(file(paths, "conversations.json")) ?? {};
}

export function writeConversations(paths: StatePaths, conversations: Conversations): void {
  ensureChatDir(paths);
  writeJsonAtomic(file(paths, "conversations.json"), conversations);
}

/** When a conversation closes by itself if no message comes. */
export function closesAt(conversation: Conversation): Date {
  return new Date(Date.parse(conversation.last_at) + IDLE_CLOSE_MS);
}

/** Not idle for too long at `now`. */
export function isOpen(conversation: Conversation | undefined, now: Date): conversation is Conversation {
  return conversation !== undefined && Boolean(conversation.session_id) && closesAt(conversation).getTime() > now.getTime();
}

/**
 * The conversation of a channel that the next message continues, or null.
 * One left idle too long is closed here, and returned as `expired`.
 */
export function resolveConversation(paths: StatePaths, channel: string, now: Date): { conversation: Conversation | null; expired: Conversation | null } {
  const stored = readConversations(paths)[channel];
  if (isOpen(stored, now)) return { conversation: stored, expired: null };
  if (stored) closeConversation(paths, channel);
  return { conversation: null, expired: stored ?? null };
}

/** Closes a channel's conversation (the next message opens a new one). Returns the one closed, if any. */
export function closeConversation(paths: StatePaths, channel: string): Conversation | null {
  const all = readConversations(paths);
  const closed = all[channel] ?? null;
  if (!closed) return null;
  delete all[channel];
  writeConversations(paths, all);
  return closed;
}

/**
 * Saves a turn's session. When the conversation was closed meanwhile (`chat
 * close` while the agent worked), the turn does not open it again: the next
 * message starts afresh, as closing promised.
 */
export function saveTurn(paths: StatePaths, channel: string, previous: Conversation | null, sessionId: string, at: Date): void {
  const all = readConversations(paths);
  const current = all[channel];
  if (previous && current?.started_at !== previous.started_at) return;
  // Without a previous one, this turn's session becomes the channel's conversation (also over one a
  // replay opened meanwhile: the latest turn wins).
  all[channel] = { session_id: sessionId, started_at: previous?.started_at ?? at.toISOString(), last_at: at.toISOString(), messages: (previous?.messages ?? 0) + 1 };
  writeConversations(paths, all);
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export type ChatMessageStatus = "queued" | "working" | "answered" | "failed" | "ignored";

/** What the message replies to, as told to the agent. */
export interface ReplyContext {
  message_id: number;
  /** The bot wrote it (an earlier answer, a run's report). */
  from_bot: boolean;
  /** The run that posted it, when the record of sent messages knows. */
  run_ref: string | null;
  text: string;
}

export interface ChatMessage {
  channel: string;
  chat_id: number;
  message_id: number;
  status: ChatMessageStatus;
  /** When Telegram got it. */
  sent_at: string | null;
  received_at: string;
  updated_at: string;
  text: string;
  /** The image he attached, saved in inbox/. */
  image: string | null;
  reply_to: ReplyContext | null;
  /** Answered again with `chat replay`. */
  replay: boolean;
  session_id: string | null;
  /** The message opened a new conversation. */
  new_conversation: boolean | null;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  answer: string | null;
  answer_message_ids: number[];
  error: string | null;
  /** Why it was ignored (`too_old`). */
  reason: string | null;
}

export type ChatMessagePatch = Pick<ChatMessage, "chat_id" | "message_id"> & Partial<ChatMessage>;

export function messagesFile(paths: StatePaths): string {
  return file(paths, "messages.jsonl");
}

/** Appends a change of a message (its first line has every field). */
export function recordMessage(paths: StatePaths, patch: ChatMessagePatch): void {
  ensureChatDir(paths);
  appendFileSync(messagesFile(paths), `${JSON.stringify(patch)}\n`, { mode: 0o600 });
}

/** A fresh message record, before its first patch. */
export function newMessage(fields: Pick<ChatMessage, "channel" | "chat_id" | "message_id" | "status" | "received_at" | "text"> & Partial<ChatMessage>): ChatMessage {
  return {
    sent_at: null,
    updated_at: fields.received_at,
    image: null,
    reply_to: null,
    replay: false,
    session_id: null,
    new_conversation: null,
    started_at: null,
    finished_at: null,
    duration_ms: null,
    answer: null,
    answer_message_ids: [],
    error: null,
    reason: null,
    ...fields,
  };
}

/** Every message, each with its patches applied, in the order they were first seen. A replay starts a fresh record. */
export function readMessages(paths: StatePaths): ChatMessage[] {
  const path = messagesFile(paths);
  if (!existsSync(path)) return [];
  const byKey = new Map<string, ChatMessage>();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let patch: ChatMessagePatch;
    try {
      patch = JSON.parse(line) as ChatMessagePatch;
    } catch {
      continue; // a line cut by a crash
    }
    const key = `${patch.chat_id}/${patch.message_id}`;
    const current = byKey.get(key);
    if (current && !(patch.replay && patch.status === "queued")) Object.assign(current, patch);
    else {
      byKey.delete(key); // a replay moves it to the end
      byKey.set(key, patch as ChatMessage);
    }
  }
  return [...byKey.values()];
}

export function findMessage(paths: StatePaths, chatId: number, messageId: number): ChatMessage | null {
  return readMessages(paths).findLast((m) => m.chat_id === chatId && m.message_id === messageId) ?? null;
}

/**
 * Marks as failed the messages a previous listener left queued or working
 * (the runner was killed, or the machine went down): Telegram won't send them
 * again, so `chat replay` is the way to answer them. Returns them.
 */
export function failUnfinished(paths: StatePaths, at: Date, error: string): ChatMessage[] {
  const unfinished = readMessages(paths).filter((m) => m.status === "queued" || m.status === "working");
  for (const m of unfinished) recordMessage(paths, { chat_id: m.chat_id, message_id: m.message_id, status: "failed", updated_at: at.toISOString(), finished_at: at.toISOString(), error });
  return unfinished;
}

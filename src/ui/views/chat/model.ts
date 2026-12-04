import { existsSync } from "node:fs";
import { type ChatMessage, type ChatMessageStatus, closesAt, type Conversation, type Conversations, isOpen, type ListenerStatus, listenerAlive, readConversations, readListenerStatus, readMessages } from "../../../chat/state.ts";
import type { ResolvedAgent } from "../../../config.ts";
import type { Context } from "../../../context.ts";
import type { Color } from "../../../output/style.ts";
import { absoluteTimeWithSeconds, agendaTime, clockTime, formatSpan, relativeTime } from "../../../output/time.ts";
import { parseRunRef } from "../../../slot.ts";
import { runPath } from "../../../store.ts";
import type { TelegramConfig } from "../../../telegram/index.ts";
import type { Segment } from "../../components/cells.ts";
import { matchesQuery } from "../../components/filter.ts";

// What the Chat tab shows, as plain data so it is tested without a renderer:
// the chat listener the runner runs (doc/roadmap/chat.md) as it left its
// state in state/chat/ (listener.json, conversations.json, messages.jsonl),
// each channel's conversation, the messages newest first with their channel
// filter, one message in full, the tab's badge, and the commands its actions
// run (`agent-tasks chat replay|close`, `claude --resume`).

// ---------------------------------------------------------------------------
// The snapshot
// ---------------------------------------------------------------------------

/**
 * Where the listener stands: `not_configured` (no `telegram` section),
 * `disabled` (`listen: false`, or no `owner_id`: the runner does not start
 * it), `alive`, or `stopped` (it should run, but no runner runs it).
 */
export type ListenerState = "not_configured" | "disabled" | "alive" | "stopped";

export interface ChatSnapshot {
  telegram: TelegramConfig | null;
  listener: ListenerStatus | null;
  state: ListenerState;
  conversations: Conversations;
  /** Every message, oldest first (as readMessages gives them). */
  messages: ChatMessage[];
}

export function listenerState(telegram: TelegramConfig | null, listener: ListenerStatus | null, alive: boolean): ListenerState {
  if (!telegram) return "not_configured";
  // A listener that runs is shown as running, whatever the config says now (the runner read it at start).
  if (alive) return "alive";
  if (telegram.listen === false || telegram.owner_id === undefined) return "disabled";
  return "stopped";
}

/** The chat state as the listener (another process) left it. */
export function readChat(ctx: Context): ChatSnapshot {
  const telegram = ctx.config.config.telegram ?? null;
  const listener = readListenerStatus(ctx.paths);
  return { telegram, listener, state: listenerState(telegram, listener, listenerAlive(listener)), conversations: readConversations(ctx.paths), messages: readMessages(ctx.paths) };
}

// ---------------------------------------------------------------------------
// The listener
// ---------------------------------------------------------------------------

const label = (text: string): Segment => ({ text: text.padEnd(10), color: "dim" });

/** The Listener block: state, bot, last poll, last error, since when; or how to set it up. */
export function listenerLines(s: ChatSnapshot, tz: string, now: Date): Segment[][] {
  const at = (iso: string) => `${agendaTime(new Date(iso), tz, now)} (${relativeTime(new Date(iso), now)})`;
  const l = s.listener;
  switch (s.state) {
    case "not_configured":
      return [
        [{ text: "○ ", color: "dim" }, { text: "not configured", color: "bold" }],
        [{ text: "Add a " }, { text: "telegram", color: "cyan" }, { text: " section to the config (token, channels, owner_id) and restart " }, { text: "agent-tasks runner", color: "cyan" }, { text: ":" }],
        [{ text: "it then answers your messages in the bot's chats. See doc/roadmap/chat.md.", color: "dim" }],
      ];
    case "disabled": {
      const why = s.telegram?.listen === false ? "telegram.listen is false" : "telegram.owner_id is not set";
      return [[{ text: "○ ", color: "dim" }, { text: "disabled", color: "bold" }, { text: ` · ${why}: the runner does not listen for messages`, color: "dim" }]];
    }
    case "stopped": {
      const lines: Segment[][] = [[{ text: "✕ ", color: "red" }, { text: "not running", color: "bold" }, { text: " · it runs inside ", color: "dim" }, { text: "agent-tasks runner", color: "cyan" }]];
      if (l?.stopped_at) lines.push([label("stopped"), { text: at(l.stopped_at) }]);
      else if (l) lines.push([label("last seen"), { text: `pid ${l.pid} is gone${l.last_poll_at ? ` · last poll ${at(l.last_poll_at)}` : ""}` }]);
      return lines;
    }
    case "alive": {
      const lines: Segment[][] = [[{ text: "● ", color: l!.conflict ? "yellow" : "green" }, { text: "listening", color: "bold" }, { text: ` · in the runner (pid ${l!.pid})` }, ...(l!.bot_username ? [{ text: ` as @${l!.bot_username}`, color: "cyan" as const }] : [])]];
      lines.push([label("last poll"), { text: l!.last_poll_at ? at(l!.last_poll_at) : "none yet" }]);
      if (l!.last_error) lines.push([label("error"), { text: `${l!.conflict ? "⚠ " : ""}${l!.last_error}`, color: l!.conflict ? "yellow" : "red" }, ...(l!.last_error_at ? [{ text: ` (${relativeTime(new Date(l!.last_error_at), now)})`, color: "dim" as const }] : [])]);
      lines.push([label("since"), { text: at(l!.started_at) }]);
      return lines;
    }
  }
}

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------

export interface ChannelRow {
  name: string;
  label: string | null;
  /** Its open conversation, or null (the next message opens one). */
  conversation: Conversation | null;
  /** When it closes by itself if no message comes. */
  closesAt: Date | null;
  queued: number;
  working: number;
}

/** Every channel: the config's, and any a conversation or a message names (one removed from the config since). */
export function channelNames(s: Pick<ChatSnapshot, "telegram" | "conversations" | "messages">): string[] {
  return [...new Set([...Object.keys(s.telegram?.channels ?? {}), ...Object.keys(s.conversations), ...s.messages.map((m) => m.channel)])].sort();
}

export function channelRows(s: ChatSnapshot, now: Date): ChannelRow[] {
  return channelNames(s).map((name) => {
    const stored = s.conversations[name];
    const open = isOpen(stored, now) ? stored : null;
    const mine = s.messages.filter((m) => m.channel === name);
    return {
      name,
      label: s.telegram?.channels[name]?.label ?? null,
      conversation: open,
      closesAt: open ? closesAt(open) : null,
      queued: mine.filter((m) => m.status === "queued").length,
      working: mine.filter((m) => m.status === "working").length,
    };
  });
}

/** `important (Importante)`. */
export function channelTitle(c: Pick<ChannelRow, "name" | "label">): string {
  return c.label && c.label !== c.name ? `${c.name} (${c.label})` : c.name;
}

/** A channel per line: its conversation (session, started, last message, closes in) and what waits in it. */
export function channelLines(rows: readonly ChannelRow[], tz: string, now: Date): Segment[][] {
  if (rows.length === 0) return [[{ text: "no channels", color: "dim" }]];
  const width = Math.max(...rows.map((c) => Bun.stringWidth(channelTitle(c))));
  return rows.map((c) => {
    const name: Segment = { text: channelTitle(c).padEnd(width), color: "bold" };
    const waiting: Segment[] = [
      ...(c.working > 0 ? [{ text: `  ${c.working} working`, color: "cyan" as const }] : []),
      ...(c.queued > 0 ? [{ text: `  ${c.queued} queued`, color: "yellow" as const }] : []),
    ];
    const conv = c.conversation;
    if (!conv) return [name, { text: "  no open conversation", color: "dim" }, ...waiting];
    return [
      name,
      { text: "  ● ", color: "green" },
      { text: `session ${shortSession(conv.session_id)}` },
      { text: ` · since ${clockTime(new Date(conv.started_at), tz)} · ${conv.messages} ${conv.messages === 1 ? "message" : "messages"} · last ${relativeTime(new Date(conv.last_at), now)} · closes in ${formatSpan(c.closesAt!.getTime() - now.getTime())}`, color: "dim" },
      ...waiting,
    ];
  });
}

/** The first 8 characters of a session id (as `chat` logs it). */
export const shortSession = (id: string) => id.slice(0, 8);

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/** The list keeps the newest messages only: messages.jsonl only grows. */
export const MESSAGE_LIMIT = 500;

/** A message's identity: its chat and its id in that chat (a replay is the same message). */
export const messageKey = (m: Pick<ChatMessage, "chat_id" | "message_id">) => `${m.chat_id}/${m.message_id}`;

const ROW_PREFIX = "msg:";
export const rowKey = (m: Pick<ChatMessage, "chat_id" | "message_id">) => `${ROW_PREFIX}${messageKey(m)}`;
export const keyOfRow = (row: string) => row.slice(ROW_PREFIX.length);

export function findByKey(messages: readonly ChatMessage[], key: string): ChatMessage | null {
  return messages.findLast((m) => messageKey(m) === key) ?? null;
}

export interface MessagesFilter {
  /** A channel's name, or "all". */
  channel: string;
  /** The `/` filter bar's text over channel, status, text and answer. */
  text: string;
}

export const DEFAULT_MESSAGES_FILTER: MessagesFilter = { channel: "all", text: "" };

/** `f`: all, then each channel, then all again. */
export function nextChannel(current: string, channels: readonly string[]): string {
  const all = ["all", ...channels];
  return all[(all.indexOf(current) + 1) % all.length]!;
}

/** The messages shown, newest first. */
export function visibleMessages(messages: readonly ChatMessage[], filter: MessagesFilter): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = messages.length - 1; i >= 0 && out.length < MESSAGE_LIMIT; i--) {
    const m = messages[i]!;
    if (filter.channel !== "all" && m.channel !== filter.channel) continue;
    if (!matchesQuery(filter.text, [m.channel, m.status, m.text, m.answer, m.error, String(m.message_id)])) continue;
    out.push(m);
  }
  return out;
}

export const STATUS_COLORS: Record<ChatMessageStatus, Color> = { queued: "yellow", working: "cyan", answered: "green", failed: "red", ignored: "dim" };
const STATUS_MARKS: Record<ChatMessageStatus, string> = { queued: "◌", working: "▶", answered: "■", failed: "✕", ignored: "○" };

/** `working 1m` (ticking), `answered`, `failed`… */
export function statusText(m: ChatMessage, now: Date): string {
  if (m.status === "working") return `working ${formatSpan(now.getTime() - Date.parse(m.started_at ?? m.updated_at))}`;
  if (m.status === "ignored" && m.reason === "too_old") return "ignored (old)";
  return m.status;
}

/** One line of a long text: its lines joined, spaces collapsed. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** What the message says, in one line: its text, with 🖼 for an image (a reply is marked ↩). */
export function messagePreview(m: ChatMessage): string {
  const parts = [m.reply_to ? "↩" : "", m.image ? "🖼" : "", oneLine(m.text) || (m.image ? "(image)" : "(no text)")];
  return parts.filter((p) => p !== "").join(" ");
}

/** The answer or the error, in one line. */
export function outcomePreview(m: ChatMessage): Segment {
  if (m.status === "failed") return { text: oneLine(m.error ?? "failed"), color: "red" };
  if (m.answer) return { text: oneLine(htmlToText(m.answer)), color: "dim" };
  return { text: "" };
}

/** How long it took (answered or failed), or "". */
export function durationText(m: ChatMessage): string {
  if (m.duration_ms !== null) return formatSpan(m.duration_ms);
  if (m.started_at && m.finished_at) return formatSpan(Date.parse(m.finished_at) - Date.parse(m.started_at));
  return "";
}

/** The list's cells: time, channel, status, the message, how long, the answer. */
export function messageCells(m: ChatMessage, tz: string, now: Date): Segment[] {
  const color = STATUS_COLORS[m.status];
  return [
    { text: agendaTime(new Date(m.received_at), tz, now), color: "dim" },
    { text: m.channel },
    { text: `${STATUS_MARKS[m.status]} ${statusText(m, now)}${m.replay ? " ↻" : ""}`, color },
    { text: truncateChars(messagePreview(m), 48) },
    { text: durationText(m), color: "dim" },
    outcomePreview(m),
  ];
}

function truncateChars(text: string, max: number): string {
  return Bun.stringWidth(text) <= max ? text : `${[...text].slice(0, max - 1).join("")}…`;
}

/** Counts of messages waiting or being answered. */
export function pendingCounts(messages: readonly ChatMessage[]): { queued: number; working: number } {
  let queued = 0;
  let working = 0;
  for (const m of messages) {
    if (m.status === "queued") queued++;
    else if (m.status === "working") working++;
  }
  return { queued, working };
}

/** The line above the list: the channel filter, and the counts. */
export function chipSegments(filter: MessagesFilter, shown: number, total: number, key: string): Segment[] {
  return [
    { text: `channel: ${filter.channel}`, color: filter.channel === "all" ? undefined : "yellow" },
    { text: key ? ` (${key})` : "", color: "dim" },
    { text: `  ·  ${shown === total ? `${total}` : `${shown} of ${total}`} ${total === 1 ? "message" : "messages"}${total > MESSAGE_LIMIT && shown === MESSAGE_LIMIT ? " (the newest)" : ""}`, color: "dim" },
  ];
}

// ---------------------------------------------------------------------------
// The tab's badge
// ---------------------------------------------------------------------------

/** `!` when the listener should run and does not, or another client polls the bot; else the messages being answered (`●2`). */
export function chatBadge(s: Pick<ChatSnapshot, "state" | "listener" | "messages">): string | null {
  if (s.state === "stopped") return "!";
  if (s.state === "alive" && s.listener?.conflict) return "!";
  const { queued, working } = pendingCounts(s.messages);
  return queued + working > 0 ? `●${queued + working}` : null;
}

// ---------------------------------------------------------------------------
// One message
// ---------------------------------------------------------------------------

/** Telegram HTML (what the agent answers in) as plain text: tags dropped, entities read. */
export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * Telegram HTML as Markdown, for the `<markdown>` renderer: <b>, <i>, <u>,
 * <s>, <code>, <pre> and <a href> become their Markdown; other tags are
 * dropped; entities are read.
 */
export function htmlToMarkdown(html: string): string {
  const unescape = (t: string) => t.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  return unescape(
    html
      .replace(/<pre>\s*<code(?:\s+class="language-([\w+-]+)")?>([\s\S]*?)<\/code>\s*<\/pre>/gi, (_m, lang: string | undefined, code: string) => `\n\`\`\`${lang ?? ""}\n${code.replace(/\n$/, "")}\n\`\`\`\n`)
      .replace(/<pre>([\s\S]*?)<\/pre>/gi, (_m, code: string) => `\n\`\`\`\n${code.replace(/\n$/, "")}\n\`\`\`\n`)
      .replace(/<code>([\s\S]*?)<\/code>/gi, "`$1`")
      .replace(/<(b|strong)>([\s\S]*?)<\/\1>/gi, "**$2**")
      .replace(/<(i|em)>([\s\S]*?)<\/\1>/gi, "_$2_")
      .replace(/<(s|strike|del)>([\s\S]*?)<\/\1>/gi, "~~$2~~")
      .replace(/<a\s+href="([^"]*)"\s*>([\s\S]*?)<\/a>/gi, "[$2]($1)")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  );
}

/** Whether a run of this ref has a file (the reply's run can be opened). */
export function runExists(ctx: Context, ref: string): boolean {
  try {
    const { taskId, slot } = parseRunRef(ref);
    return existsSync(runPath(ctx.paths, taskId, slot));
  } catch {
    return false;
  }
}

/** The session to resume for a message: its own, else its channel's open conversation. */
export function sessionOf(m: ChatMessage, s: Pick<ChatSnapshot, "conversations">, now: Date): string | null {
  if (m.session_id) return m.session_id;
  const c = s.conversations[m.channel];
  return isOpen(c, now) ? c.session_id : null;
}

/** The facts of a message, a line each: label, value. */
export function messageFacts(m: ChatMessage, opts: { tz: string; now: Date; runExists: boolean; channelLabel: string | null; openKey: string }): Segment[][] {
  const at = (iso: string | null) => (iso ? absoluteTimeWithSeconds(new Date(iso), opts.tz, opts.now) : "–");
  const lines: Segment[][] = [];
  lines.push([label("status"), { text: statusText(m, opts.now), color: STATUS_COLORS[m.status] }, ...(m.replay ? [{ text: " · replayed (chat replay)", color: "dim" as const }] : [])]);
  lines.push([label("channel"), { text: channelTitle({ name: m.channel, label: opts.channelLabel }) }, { text: ` · chat ${m.chat_id} · message ${m.message_id}`, color: "dim" }]);
  if (m.sent_at) lines.push([label("sent"), { text: at(m.sent_at) }]);
  lines.push([label("received"), { text: at(m.received_at) }]);
  if (m.started_at) lines.push([label("started"), { text: at(m.started_at) }]);
  if (m.finished_at) lines.push([label("finished"), { text: at(m.finished_at) }, ...(durationText(m) ? [{ text: ` · took ${durationText(m)}`, color: "dim" as const }] : [])]);
  if (m.session_id)
    lines.push([label("session"), { text: m.session_id }, ...(m.new_conversation === true ? [{ text: " · opened a new conversation", color: "dim" as const }] : m.new_conversation === false ? [{ text: " · continued the conversation", color: "dim" as const }] : [])]);
  if (m.image) lines.push([label("image"), { text: m.image }]);
  if (m.reason) lines.push([label("ignored"), { text: m.reason === "too_old" ? "too old when first seen (sent while nothing listened)" : m.reason }]);
  if (m.reply_to) {
    const r = m.reply_to;
    const who = r.from_bot ? "the bot" : "a person";
    lines.push([
      label("reply to"),
      { text: `message ${r.message_id} by ${who}` },
      ...(r.run_ref ? [{ text: " · posted by run " }, { text: r.run_ref, color: "cyan" as const }, { text: opts.runExists ? ` (${opts.openKey} opens it)` : " (its file is gone)", color: "dim" as const }] : []),
    ]);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/** Statuses `chat replay` is offered for: the message got no answer. */
export const REPLAYABLE: readonly ChatMessageStatus[] = ["failed", "ignored"];

export function replayArgs(m: Pick<ChatMessage, "message_id" | "channel">): string[] {
  return ["chat", "replay", String(m.message_id), "--channel", m.channel];
}

export function closeArgs(channel: string): string[] {
  return ["chat", "close", "--channel", channel];
}

/**
 * `claude --resume <session>` with the config's agent (as the listener runs
 * it: an agent with `shell` goes through /bin/sh, so an alias or a wrapper
 * works), interactive this time.
 */
export function resumeArgv(agent: ResolvedAgent, sessionId: string): string[] {
  if (agent.shell) return ["/bin/sh", "-c", `${agent.command} "$@"`, "agent", ...agent.args, "--resume", sessionId];
  return [agent.command, ...agent.args, "--resume", sessionId];
}

/**
 * The resume, ready to hand the terminal to: in the chat's folder (where
 * `claude --resume` finds the session), without what would make claude use an
 * API key or think it runs inside another session (as the listener runs it).
 */
export function resumeCommand(agent: ResolvedAgent, sessionId: string, workdir: string): string[] {
  const script = 'unset ANTHROPIC_API_KEY CLAUDECODE; for v in $(env | sed -n "s/^\\(CLAUDE_CODE_[A-Za-z0-9_]*\\)=.*/\\1/p"); do unset "$v"; done; cd "$1" || exit; shift; exec "$@"';
  return ["/bin/sh", "-c", script, "agent-tasks-resume", workdir, ...resumeArgv(agent, sessionId)];
}

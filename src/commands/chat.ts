import { parseCommandArgs } from "../args.ts";
import { agentEnv, chatWorkdir, isActionable, messageText, spawnAgent } from "../chat/agent.ts";
import { type ChatDeps, handleMessage, preview, react } from "../chat/handle.ts";
import { type ChatMessage, closeConversation, closesAt, findMessage, isOpen, listenerAlive, newMessage, readConversations, readListenerStatus, readMessages, recordMessage } from "../chat/state.ts";
import { type Context, output } from "../context.ts";
import { AgentTasksError, UsageError } from "../errors.ts";
import { clockTimeWithSeconds, formatSpan, relativeTime } from "../output/time.ts";
import { defaultTelegramDeps, requireChannel, requireTelegram, type TelegramConfig, type TelegramMessage, telegramBot } from "../telegram/index.ts";
import { systemTimezone } from "../time.ts";
import type { Command } from "./types.ts";

// `agent-tasks chat …`: the Telegram chat the runner answers (doc/roadmap/chat.md).
// `status` and `close` read and write state/chat/; `replay` answers one message
// again, in this process. On a client they are forwarded to the hub.

const timezone = (ctx: Context) => ctx.config.config.timezone ?? systemTimezone();

function statusLine(m: ChatMessage): string {
  switch (m.status) {
    case "answered":
      return `answered${m.duration_ms !== null ? ` in ${formatSpan(m.duration_ms)}` : ""}`;
    case "failed":
      return `failed: ${m.error ?? "?"}`;
    case "ignored":
      return `ignored (${m.reason === "too_old" ? "too old" : (m.reason ?? "?")})`;
    default:
      return m.status;
  }
}

const status: Command = {
  name: "chat status",
  summary: "Show the Telegram chat listener, its conversations and recent messages",
  usage: `Usage: agent-tasks chat status [--limit <n>]

Whether the chat listener is running (it runs inside "agent-tasks runner"
when the config has a \`telegram\` section), its last poll and last error;
each channel's conversation (its Claude session and when it closes for
being idle); and the latest messages with how they went (queued, working,
answered, failed, ignored). Exits with 1 when no listener is running.

Options:
  --limit <n>  How many recent messages to show (default 10)`,
  run(ctx, args) {
    const { values } = parseCommandArgs(args, { limit: { type: "string" } }, { maxPositionals: 0 });
    const limit = values.limit === undefined ? 10 : Number(values.limit);
    if (!Number.isSafeInteger(limit) || limit < 0) throw new UsageError(`--limit needs a number (got "${values.limit}")`);
    const telegram = ctx.config.config.telegram;
    const listener = readListenerStatus(ctx.paths);
    const alive = listenerAlive(listener);
    const stored = readConversations(ctx.paths);
    const names = [...new Set([...Object.keys(telegram?.channels ?? {}), ...Object.keys(stored)])].sort();
    const conversations = names.map((channel) => {
      const c = stored[channel];
      const open = isOpen(c, ctx.now);
      return {
        channel,
        label: telegram?.channels[channel]?.label ?? null,
        open,
        session_id: open ? c.session_id : null,
        started_at: open ? c.started_at : null,
        last_at: open ? c.last_at : null,
        messages: open ? c.messages : 0,
        closes_at: open ? closesAt(c).toISOString() : null,
        closes_in_ms: open ? closesAt(c).getTime() - ctx.now.getTime() : null,
      };
    });
    const all = readMessages(ctx.paths);
    const messages = limit === 0 ? [] : all.slice(-limit);
    const data = { listener: listener ? { ...listener, alive } : null, alive, conversations, messages };

    output(ctx, data, () => {
      const tz = timezone(ctx);
      const lines: string[] = [];
      if (alive) {
        const poll = listener!.last_poll_at ? `last poll ${relativeTime(new Date(listener!.last_poll_at), ctx.now)}` : "no poll yet";
        lines.push(`● Chat listener running in the runner (pid ${listener!.pid})${listener!.bot_username ? ` as @${listener!.bot_username}` : ""} · ${poll}`);
      } else {
        lines.push(`✕ No chat listener is running.${telegram ? ' It runs inside "agent-tasks runner" (unless telegram.listen is false).' : " It needs a `telegram` section in the config."}`);
      }
      if (alive && listener!.last_error) lines.push(`  ⚠ ${listener!.last_error} (since ${clockTimeWithSeconds(new Date(listener!.last_error_at ?? listener!.started_at), tz)})`);
      if (conversations.length > 0) {
        lines.push("", "Conversations");
        const width = Math.max(...conversations.map((c) => `${c.channel}${c.label ? ` (${c.label})` : ""}`.length));
        for (const c of conversations) {
          const name = `${c.channel}${c.label ? ` (${c.label})` : ""}`.padEnd(width);
          lines.push(
            c.open
              ? `  ${name}  open since ${clockTimeWithSeconds(new Date(c.started_at!), tz)} · ${c.messages} ${c.messages === 1 ? "message" : "messages"} · closes in ${formatSpan(c.closes_in_ms!)} if idle · session ${c.session_id}`
              : `  ${name}  none (the next message opens one)`,
          );
        }
      }
      lines.push("", messages.length > 0 ? "Recent messages" : "No messages yet.");
      for (const m of messages) {
        lines.push(`  ${clockTimeWithSeconds(new Date(m.received_at), tz)}  ${m.channel}  #${m.message_id}${m.replay ? " (replay)" : ""}  ${statusLine(m)}${m.text ? `  "${preview(m.text)}"` : m.image ? "  (image)" : ""}`);
      }
      return lines.join("\n");
    });
    return alive ? 0 : 1;
  },
};

const close: Command = {
  name: "chat close",
  summary: "Close a channel's chat conversation (the next message starts a new one)",
  usage: `Usage: agent-tasks chat close [--channel <name>]

Closes the conversation of a channel, or of every channel without
--channel: the next message there opens a new Claude session instead of
continuing the current one. A conversation also closes by itself after 45
minutes without messages. A turn in progress still gets its answer.

Options:
  --channel <name>  A channel from telegram.channels`,
  run(ctx, args) {
    const { values } = parseCommandArgs(args, { channel: { type: "string" } }, { maxPositionals: 0 });
    const telegram = ctx.config.config.telegram;
    if (values.channel !== undefined) requireChannel(telegram, values.channel);
    const channels = values.channel !== undefined ? [values.channel] : Object.keys(readConversations(ctx.paths));
    const closed = channels.flatMap((channel) => {
      const c = closeConversation(ctx.paths, channel);
      return c && isOpen(c, ctx.now) ? [{ channel, session_id: c.session_id, started_at: c.started_at, messages: c.messages }] : [];
    });
    output(ctx, { closed }, () => {
      if (closed.length === 0) return values.channel ? `No open conversation in ${values.channel}.` : "No open conversation.";
      return closed.map((c) => `Closed the conversation of ${c.channel} (${c.messages} ${c.messages === 1 ? "message" : "messages"}, session ${c.session_id}).`).join("\n");
    });
  },
};

/** The message as Telegram has it now: forwarded to the same chat, read from the copy, the copy deleted. */
async function fetchMessage(ctx: Context, deps: Pick<ChatDeps, "bot">, chatId: number, messageId: number): Promise<TelegramMessage> {
  let copy: TelegramMessage;
  try {
    copy = await deps.bot.forwardMessage(chatId, chatId, messageId);
  } catch (err) {
    throw new AgentTasksError("chat_replay", `could not read message ${messageId} (Telegram cannot forward it: ${(err as Error).message})`);
  }
  await deps.bot.deleteMessage(chatId, copy.message_id).catch((err: unknown) => {
    ctx.stderr.write(`agent-tasks: warning: could not delete the forwarded copy ${copy.message_id}: ${(err as Error).message}\n`);
  });
  const { forward_origin: _o, forward_from: _f, forward_date: _d, forward_sender_name: _n, reply_to_message: _r, ...msg } = copy;
  // A forward carries neither the original id nor what it replied to.
  return { ...msg, message_id: messageId, chat: { ...copy.chat, id: chatId } };
}

/** The channel to replay in: --channel, else the one the message was seen in, else the default one. */
function replayChannel(ctx: Context, telegram: TelegramConfig, messageId: number, channel: string | undefined): string {
  if (channel !== undefined) {
    requireChannel(telegram, channel);
    return channel;
  }
  // Message ids are per chat: the same id may have been seen in two channels.
  const seen = new Set(readMessages(ctx.paths).filter((m) => m.message_id === messageId && telegram.channels[m.channel]?.chat_id === m.chat_id).map((m) => m.channel));
  if (seen.size > 1) throw new UsageError(`message ${messageId} was seen in ${[...seen].sort().join(" and ")}: say which with --channel`);
  return [...seen][0] ?? telegram.default_channel;
}

const replay: Command = {
  name: "chat replay",
  summary: "Answer a chat message again (one already consumed by the listener)",
  usage: `Usage: agent-tasks chat replay <message_id> [--channel <name>]

Answers one message of a channel again, in this process, as the listener
would: in the channel's conversation, with 👀, "typing…" and the answer as a
reply. Telegram can't re-read a consumed message, so it is forwarded to the
same chat, read from the copy, and the copy deleted at once (what it replied
to is lost). Use it for a message that failed, was ignored as too old, or
was sent while nothing listened.

Without --channel: the channel the message was seen in, else
telegram.default_channel. Runs beside the runner's listener: avoid replaying
while the listener answers in the same channel.

Arguments:
  <message_id>  The message's id in the chat (see agent-tasks chat status)

Options:
  --channel <name>  A channel from telegram.channels`,
  async run(ctx, args) {
    const { values, positionals } = parseCommandArgs(args, { channel: { type: "string" } }, { minPositionals: 1, maxPositionals: 1 });
    if (!/^[1-9]\d*$/.test(positionals[0]!)) throw new UsageError(`<message_id> must be a message id (got "${positionals[0]}")`);
    const messageId = Number(positionals[0]);
    const telegram = requireTelegram(ctx.config.config);
    const channel = replayChannel(ctx, telegram, messageId, values.channel);
    const chatId = telegram.channels[channel]!.chat_id;
    const telegramDeps = defaultTelegramDeps(ctx.env, { tokenCache: new Map() });
    const bot = telegramBot(telegram, telegramDeps);
    const workdir = chatWorkdir(ctx.env);
    const deps: ChatDeps = {
      paths: ctx.paths,
      telegram,
      telegramDeps,
      bot,
      agent: ctx.resolveFor({ cwd: workdir }).agent,
      workdir,
      agentEnv: agentEnv(ctx.env),
      now: () => new Date(),
      spawn: spawnAgent,
      signal: new AbortController().signal,
      log: (line) => {
        if (!ctx.json) ctx.stderr.write(`${line.level === "error" ? "⚠" : "✉"} ${line.message}\n`);
      },
    };

    const msg = await fetchMessage(ctx, deps, chatId, messageId);
    if (!isActionable(msg)) throw new AgentTasksError("chat_replay", `message ${messageId} has no text, caption or image`);
    recordMessage(ctx.paths, newMessage({ channel, chat_id: chatId, message_id: messageId, status: "queued", received_at: deps.now().toISOString(), text: messageText(msg), replay: true }));
    await react(bot, chatId, messageId, "👀");
    const outcome = await handleMessage(deps, channel, msg);
    const record = findMessage(ctx.paths, chatId, messageId);
    output(ctx, { channel, message_id: messageId, status: outcome, message: record }, () =>
      outcome === "answered" ? `Answered message ${messageId} in ${channel}.` : `Could not answer message ${messageId} in ${channel}: ${record?.error ?? "?"}`,
    );
    return outcome === "answered" ? 0 : 1;
  },
};

export const chatCommands: Command[] = [close, replay, status];

import type { ResolvedAgent } from "../config.ts";
import { AgentTasksError } from "../errors.ts";
import type { DataPaths, Env } from "../paths.ts";
import { describeTokenSource, loadToken, TelegramApiError, TelegramBot, type TelegramConfig, type TelegramDeps, type TelegramMessage, tokenFromPass } from "../telegram/index.ts";
import { agentEnv, imageFileId, isActionable, messageText, type SpawnAgent, spawnAgent } from "./agent.ts";
import { type ChatDeps, type ChatLogLine, handleMessage, preview, react } from "./handle.ts";
import { spawnAsync } from "./spawn.ts";
import { failUnfinished, type ListenerStatus, newMessage, readOffset, recordMessage, writeListenerStatus, writeOffset } from "./state.ts";

// The chat listener (doc/roadmap/chat.md): inside `agent-tasks runner`, it
// long-polls the bot for the owner's messages in every channel and answers
// each with a Claude session per channel. It runs beside the tick loop and
// never blocks it: polling and the agent are asynchronous. Messages of one
// channel are answered one at a time, in order; channels run in parallel.

/** Messages older than this when first seen (sent while nothing listened) are acknowledged, not answered. */
export const MAX_AGE_MS = 30 * 60_000;
/** How long one `getUpdates` waits for a message, in seconds. */
export const POLL_TIMEOUT_SEC = 50;
/** After a 409 Conflict (another client polls this bot), wait this long before trying again. */
export const CONFLICT_BACKOFF_MS = 60_000;
/** After any other error, wait this long, doubling up to `MAX_BACKOFF_MS`. */
const FIRST_BACKOFF_MS = 10_000;
/** Stopping waits at most this long for the channels' last Telegram calls (a killed agent's 😢). */
const STOP_GRACE_MS = 15_000;
const MAX_BACKOFF_MS = 5 * 60_000;

export interface ListenerDeps {
  paths: DataPaths;
  telegram: TelegramConfig;
  telegramDeps: TelegramDeps;
  agent: ResolvedAgent;
  workdir: string;
  env: Env;
  now(): Date;
  /** Waits `ms`, returning early when `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  pid: number;
  log(line: ChatLogLine): void;
  spawn?: SpawnAgent;
  pollTimeoutSec?: number;
  typingEveryMs?: number;
  agentTimeoutMs?: number;
}

/** The channel a chat id belongs to. */
function channelOf(telegram: TelegramConfig, chatId: number): string | null {
  return Object.entries(telegram.channels).find(([, c]) => c.chat_id === chatId)?.[0] ?? null;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class ChatListener {
  private readonly controller = new AbortController();
  /** The tail of each channel's queue: the next message waits for it. */
  private readonly queues = new Map<string, Promise<void>>();
  private readonly status: ListenerStatus;
  private loop: Promise<void> | null = null;
  /**
   * Chat ids a channel's group moved to when Telegram made it a supergroup
   * (e.g. after making the bot an admin): followed until the runner restarts.
   */
  private readonly migrated = new Map<number, string>();
  /** Ignored senders and chats already reported, so a chatty group is one log line, not one per message. */
  private readonly reported = new Set<string>();

  constructor(private readonly deps: ListenerDeps) {
    this.status = {
      pid: deps.pid,
      started_at: deps.now().toISOString(),
      stopped_at: null,
      last_poll_at: null,
      last_error: null,
      last_error_at: null,
      conflict: false,
      bot_username: null,
      channels: Object.keys(deps.telegram.channels),
    };
  }

  private get signal(): AbortSignal {
    return this.controller.signal;
  }

  private log(channel: string | null, message: string, level: ChatLogLine["level"] = "info"): void {
    this.deps.log({ at: this.deps.now(), channel, message, level });
  }

  private saveStatus(): void {
    try {
      writeListenerStatus(this.deps.paths, this.status);
    } catch {
      // The status file is for `chat status` and the dashboard: the listener goes on without it.
    }
  }

  /** Records an error once per distinct text, so a lasting outage is one line and not one per retry. */
  private fail(message: string, conflict = false): void {
    const changed = this.status.last_error !== message;
    this.status.last_error = message;
    this.status.last_error_at = this.deps.now().toISOString();
    this.status.conflict = conflict;
    this.saveStatus();
    if (changed) this.log(null, message, "error");
  }

  /** Starts polling; returns at once. */
  start(): void {
    this.saveStatus();
    try {
      for (const m of failUnfinished(this.deps.paths, this.deps.now(), "the runner stopped before answering it")) {
        this.log(m.channel, `message ${m.message_id} was left ${m.status} by the last runner; marked failed (replay it with agent-tasks chat replay ${m.message_id})`, "error");
      }
    } catch (err) {
      this.fail(`could not read state/chat/messages.jsonl: ${errorText(err)}`);
    }
    this.loop = this.run().catch((err) => {
      this.status.stopped_at = this.deps.now().toISOString();
      this.fail(`the listener stopped: ${errorText(err)}`);
    });
  }

  /**
   * Stops: aborts the poll and kills a working agent (its message is reported
   * as failed, so it can be replayed). Settles once every queue is done.
   */
  async stop(): Promise<void> {
    this.controller.abort();
    await this.loop;
    // Bounded: the runner releases its lock after this, even if Telegram is unreachable.
    await Promise.race([Promise.all(this.queues.values()), Bun.sleep(STOP_GRACE_MS)]);
    this.status.stopped_at = this.deps.now().toISOString();
    this.saveStatus();
  }

  /** The bot, once the token is read and Telegram says who it is (retried until it works or the runner stops). */
  private async connect(): Promise<TelegramBot | null> {
    let backoff = FIRST_BACKOFF_MS;
    while (!this.signal.aborted) {
      try {
        const token = await this.readToken();
        // sendToChannel (the answers) finds it here instead of running pass again.
        this.deps.telegramDeps.tokenCache?.set(JSON.stringify(this.deps.telegram.token), token);
        const bot = new TelegramBot(token, { apiBase: this.deps.telegramDeps.apiBase, fetch: this.deps.telegramDeps.fetch, timeoutMs: this.deps.telegramDeps.timeoutMs });
        const me = await bot.getMe();
        this.status.bot_username = me.username ?? null;
        this.saveStatus();
        const names = Object.entries(this.deps.telegram.channels).map(([name, c]) => (c.label ? `${name} (${c.label})` : name));
        this.log(null, `listening as @${me.username ?? "?"} on ${names.join(", ")}`);
        return bot;
      } catch (err) {
        const where = err instanceof AgentTasksError && err.code === "telegram_token" ? ` (${describeTokenSource(this.deps.telegram.token)})` : "";
        this.fail(`${errorText(err)}${where}; retrying`);
        await this.deps.sleep(backoff, this.signal);
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      }
    }
    return null;
  }

  /** The token; `pass` runs asynchronously (a locked GPG agent must not hold up the ticks). */
  private async readToken(): Promise<string> {
    const source = this.deps.telegram.token;
    if (!("pass" in source)) return loadToken(source, this.deps.telegramDeps.env, this.deps.telegramDeps.exec);
    const env = Object.fromEntries(Object.entries(this.deps.telegramDeps.env).filter((e): e is [string, string] => e[1] !== undefined));
    let result;
    try {
      result = await spawnAsync({ argv: ["pass", "show", source.pass], cwd: "/", env, timeoutMs: 30_000, signal: this.signal });
    } catch (err) {
      throw new AgentTasksError("telegram_token", `could not run pass to read the Telegram token: ${errorText(err)}`);
    }
    return tokenFromPass(source, result);
  }

  private async run(): Promise<void> {
    const bot = await this.connect();
    if (!bot) return;
    let offset = readOffset(this.deps.paths);
    let backoff = FIRST_BACKOFF_MS;
    while (!this.signal.aborted) {
      let updates;
      try {
        updates = await bot.getUpdates(offset, this.deps.pollTimeoutSec ?? POLL_TIMEOUT_SEC, this.signal);
      } catch (err) {
        if (this.signal.aborted) break;
        if (err instanceof TelegramApiError && err.errorCode === 409) {
          this.fail("another client is polling this bot (409 Conflict: is the old telegram-listen service still running?); trying again every minute", true);
          await this.deps.sleep(CONFLICT_BACKOFF_MS, this.signal);
        } else {
          this.fail(`polling failed: ${errorText(err)}; retrying`);
          await this.deps.sleep(backoff, this.signal);
          backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
        }
        continue;
      }
      backoff = FIRST_BACKOFF_MS;
      if (this.status.last_error) this.log(null, "polling works again");
      Object.assign(this.status, { last_poll_at: this.deps.now().toISOString(), last_error: null, last_error_at: null, conflict: false });
      this.saveStatus();
      for (const update of updates) {
        offset = update.update_id + 1;
        try {
          writeOffset(this.deps.paths, offset);
        } catch (err) {
          this.fail(`could not save the offset: ${errorText(err)}`);
        }
        if (!update.message) continue;
        try {
          this.receive(bot, update.message);
        } catch (err) {
          this.fail(`could not take message ${update.message.message_id}: ${errorText(err)}`);
        }
      }
    }
  }

  /** Filters a message and queues it in its channel. */
  private receive(bot: TelegramBot, msg: TelegramMessage): void {
    if (this.followMigration(msg)) return;
    const channel = this.channelOf(msg.chat.id);
    if (!channel) {
      if (isActionable(msg)) {
        const where = `chat ${msg.chat.id}${msg.chat.title ? ` (${msg.chat.title})` : ""}`;
        this.reportOnce(`chat:${msg.chat.id}`, null, `message ${msg.message_id} in ${where} ignored: that chat is not in telegram.channels (add it as a channel to talk there)`);
      }
      return;
    }
    if (msg.from?.id !== this.deps.telegram.owner_id) {
      if (isActionable(msg)) {
        const who = msg.from ? `user ${msg.from.id}${msg.from.username ? ` (@${msg.from.username})` : ""}` : "an anonymous sender";
        this.reportOnce(`from:${channel}:${msg.from?.id ?? "none"}`, channel, `message ${msg.message_id} from ${who} ignored: only telegram.owner_id (${this.deps.telegram.owner_id}) is answered`);
      }
      return;
    }
    if (!isActionable(msg)) return;
    const now = this.deps.now();
    const text = messageText(msg);
    const base = newMessage({ channel, chat_id: msg.chat.id, message_id: msg.message_id, status: "queued", received_at: now.toISOString(), text, sent_at: msg.date ? new Date(msg.date * 1000).toISOString() : null });
    if (msg.date !== undefined && now.getTime() - msg.date * 1000 > MAX_AGE_MS) {
      recordMessage(this.deps.paths, { ...base, status: "ignored", reason: "too_old" });
      this.log(channel, `message ${msg.message_id} is older than ${MAX_AGE_MS / 60_000} min; ignored (replay it with agent-tasks chat replay ${msg.message_id})`);
      return;
    }
    recordMessage(this.deps.paths, base);
    this.log(channel, `message ${msg.message_id} received${text ? `: "${preview(text)}"` : ""}${imageFileId(msg) ? " (image)" : ""}`);
    void react(bot, msg.chat.id, msg.message_id, "👀");
    const previous = this.queues.get(channel) ?? Promise.resolve();
    // handleMessage reports its own failures; the catch keeps one unexpected throw from stopping the channel's queue.
    const next = previous.then(() => handleMessage(this.chatDeps(bot), channel, msg)).then(
      () => {},
      (err: unknown) => this.log(channel, `message ${msg.message_id}: ${errorText(err)}`, "error"),
    );
    this.queues.set(channel, next);
  }

  /** The channel a chat id belongs to, following a group that became a supergroup. */
  private channelOf(chatId: number): string | null {
    return channelOf(this.deps.telegram, chatId) ?? this.migrated.get(chatId) ?? null;
  }

  /** Logs an ignored message once per `key` (sender or chat) for the runner's life. */
  private reportOnce(key: string, channel: string | null, message: string): void {
    if (this.reported.has(key)) return;
    this.reported.add(key);
    this.log(channel, message);
  }

  /**
   * Telegram's service messages when a group becomes a supergroup (it gets a
   * new chat id): `migrate_to_chat_id` in the old chat, `migrate_from_chat_id`
   * in the new one. The listener follows the new id until the runner restarts
   * and says, as an error line in runner.log, which id to put in the config.
   * True when `msg` is one of them.
   */
  private followMigration(msg: TelegramMessage): boolean {
    const to = typeof msg.migrate_to_chat_id === "number" ? { from: msg.chat.id, to: msg.migrate_to_chat_id } : null;
    const from = typeof msg.migrate_from_chat_id === "number" ? { from: msg.migrate_from_chat_id, to: msg.chat.id } : null;
    const move = to ?? from;
    if (!move) return false;
    const channel = this.channelOf(move.from);
    if (channel && !this.migrated.has(move.to)) {
      this.migrated.set(move.to, channel);
      this.log(channel, `Telegram made this channel's group a supergroup with the new chat id ${move.to}; listening there until the runner restarts. Set telegram.channels.${channel}.chat_id to ${move.to} in the config (sending to the old id fails)`, "error");
    }
    return true;
  }

  private chatDeps(bot: TelegramBot): ChatDeps {
    const d = this.deps;
    return {
      paths: d.paths,
      telegram: d.telegram,
      telegramDeps: d.telegramDeps,
      bot,
      agent: d.agent,
      workdir: d.workdir,
      agentEnv: agentEnv(d.env),
      now: d.now,
      spawn: d.spawn ?? spawnAgent,
      signal: this.signal,
      log: d.log,
      typingEveryMs: d.typingEveryMs,
      agentTimeoutMs: d.agentTimeoutMs,
    };
  }
}

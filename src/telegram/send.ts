import { AgentTasksError } from "../errors.ts";
import { exec } from "../launcher.ts";
import type { DataPaths, Env } from "../paths.ts";
import { chunks, stripHtml, TelegramApiError, TelegramBot } from "./api.ts";
import { type Exec, loadToken, requireChannel, type TelegramConfig } from "./config.ts";
import { recordSent, type SentMessage } from "./sent.ts";

// Sending to a channel: what `agent-tasks send` and the `telegram` notifier
// share. Loads the token, splits long text, falls back to plain text when
// Telegram refuses the HTML, and records each message sent.

export interface TelegramDeps {
  env: Env;
  /** Runs `pass` for the token. */
  exec: Exec;
  fetch?: typeof fetch;
  /** `$AGENT_TASKS_TELEGRAM_API` points the client at another API (a fake one, in QA). */
  apiBase?: string;
  /** Per API call; 30s by default. */
  timeoutMs?: number;
  /**
   * Tokens already read, by source: a long-lived process (the runner) reads
   * `pass` once instead of on every notification. Only successes are kept.
   */
  tokenCache?: Map<string, string>;
}

/** The real dependencies. */
export function defaultTelegramDeps(env: Env, opts: Pick<TelegramDeps, "timeoutMs" | "tokenCache"> = {}): TelegramDeps {
  return { env, exec, apiBase: env.AGENT_TASKS_TELEGRAM_API || undefined, ...opts };
}

/** The `telegram` section, or an error saying it is missing. */
export function requireTelegram(config: { telegram?: TelegramConfig }): TelegramConfig {
  if (!config.telegram) throw new AgentTasksError("telegram_not_configured", "Telegram is not configured: add a `telegram` section to the config (see doc/roadmap/user-config.md)");
  return config.telegram;
}

/** A bot for the configured token. */
export function telegramBot(telegram: TelegramConfig, deps: TelegramDeps): TelegramBot {
  const key = JSON.stringify(telegram.token);
  let token = deps.tokenCache?.get(key);
  if (token === undefined) {
    token = loadToken(telegram.token, deps.env, deps.exec);
    deps.tokenCache?.set(key, token);
  }
  return new TelegramBot(token, { apiBase: deps.apiBase, fetch: deps.fetch, timeoutMs: deps.timeoutMs });
}

export interface ChannelMessage {
  channel: string;
  text: string;
  html?: boolean;
  replyTo?: number;
  runRef?: string | null;
  by: SentMessage["by"];
  /** When it is sent (the command's clock). */
  at: Date;
}

export interface ChannelSendResult {
  channel: string;
  chat_id: number;
  message_ids: number[];
  /** Telegram refused the HTML, so (some of) the text went as plain text. */
  plain_fallback: boolean;
  /** The messages went out but could not be recorded (so a reply to them can't be traced to the run). */
  record_error: string | null;
}

/**
 * Sends `text` to a channel, in as many messages as it takes. Only the first
 * one is a reply. Each message sent is recorded (state/chat/sent.jsonl); a
 * failure to record is reported in the result, never as a failed send (the
 * message is out: sending it again would duplicate it).
 */
export async function sendToChannel(telegram: TelegramConfig, paths: Pick<DataPaths, "stateDir">, msg: ChannelMessage, deps: TelegramDeps): Promise<ChannelSendResult> {
  requireChannel(telegram, msg.channel);
  const chatId = telegram.channels[msg.channel]!.chat_id;
  const pieces = chunks(msg.text, undefined, { html: msg.html });
  if (pieces.length === 0) throw new AgentTasksError("empty_message", "the message is empty");
  const bot = telegramBot(telegram, deps);
  const result: ChannelSendResult = { channel: msg.channel, chat_id: chatId, message_ids: [], plain_fallback: false, record_error: null };
  for (const [i, piece] of pieces.entries()) {
    const replyTo = i === 0 ? msg.replyTo : undefined;
    let sent;
    try {
      sent = await bot.sendMessage(chatId, piece, { html: msg.html, replyTo });
    } catch (err) {
      if (!(msg.html && err instanceof TelegramApiError && err.badEntities)) throw partialError(err, result);
      result.plain_fallback = true;
      sent = await bot.sendMessage(chatId, stripHtml(piece), { replyTo }).catch((e: unknown) => Promise.reject(partialError(e, result)));
    }
    result.message_ids.push(sent.message_id);
    try {
      recordSent(paths, { at: msg.at.toISOString(), channel: msg.channel, chat_id: sent.chat?.id ?? chatId, message_id: sent.message_id, run_ref: msg.runRef ?? null, by: msg.by });
    } catch (err) {
      result.record_error ??= (err as Error).message;
    }
  }
  return result;
}

/** A failure after some pieces went out says which, so nobody resends the whole text blindly. */
function partialError(err: unknown, result: ChannelSendResult): unknown {
  if (result.message_ids.length === 0 || !(err instanceof AgentTasksError)) return err;
  return new AgentTasksError(err.code, `${err.message} (after ${result.message_ids.length} of the message's parts were sent: ${result.message_ids.join(", ")})`);
}

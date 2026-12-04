import { AgentTasksError } from "../errors.ts";
import { exec } from "../launcher.ts";
import type { DataPaths, Env } from "../paths.ts";
import { chunks, stripHtml, TelegramApiError, TelegramBot } from "./api.ts";
import { type Exec, loadToken, requireChannel, type TelegramConfig } from "./config.ts";
import { recordSent, type SentMessage } from "./sent.ts";

export * from "./api.ts";
export * from "./config.ts";
export * from "./sent.ts";

// Sending to a channel: what `agent-tasks send` and the `telegram` notifier
// share. Loads the token, splits long text, falls back to plain text when
// Telegram refuses the HTML, and records each message sent.

export interface TelegramDeps {
  env: Env;
  /** Runs `pass` for the token. */
  exec: Exec;
  fetch?: typeof fetch;
  apiBase?: string;
}

/** The real dependencies. `$AGENT_TASKS_TELEGRAM_API` points the client at another API (a fake one, in QA). */
export function defaultTelegramDeps(env: Env): TelegramDeps {
  return { env, exec, apiBase: env.AGENT_TASKS_TELEGRAM_API || undefined };
}

/** The `telegram` section, or an error saying it is missing. */
export function requireTelegram(config: { telegram?: TelegramConfig }): TelegramConfig {
  if (!config.telegram) throw new AgentTasksError("telegram_not_configured", "Telegram is not configured: add a `telegram` section to the config (see doc/roadmap/user-config.md)");
  return config.telegram;
}

/** A bot for the configured token. */
export function telegramBot(telegram: TelegramConfig, deps: TelegramDeps): TelegramBot {
  return new TelegramBot(loadToken(telegram.token, deps.env, deps.exec), { apiBase: deps.apiBase, fetch: deps.fetch });
}

export interface ChannelMessage {
  channel: string;
  text: string;
  html?: boolean;
  replyTo?: number;
  runRef?: string | null;
  by: SentMessage["by"];
}

export interface ChannelSendResult {
  channel: string;
  chat_id: number;
  message_ids: number[];
  /** Telegram refused the HTML, so (some of) the text went as plain text. */
  plain_fallback: boolean;
}

/**
 * Sends `text` to a channel, in as many messages as it takes. Only the first
 * one is a reply. Each message sent is recorded (state/chat/sent.jsonl).
 */
export async function sendToChannel(
  telegram: TelegramConfig,
  paths: Pick<DataPaths, "stateDir">,
  msg: ChannelMessage,
  deps: TelegramDeps,
  now: () => Date = () => new Date(),
): Promise<ChannelSendResult> {
  requireChannel(telegram, msg.channel);
  const chatId = telegram.channels[msg.channel]!.chat_id;
  const pieces = chunks(msg.text);
  if (pieces.length === 0) throw new AgentTasksError("empty_message", "the message is empty");
  const bot = telegramBot(telegram, deps);
  const result: ChannelSendResult = { channel: msg.channel, chat_id: chatId, message_ids: [], plain_fallback: false };
  for (const [i, piece] of pieces.entries()) {
    const replyTo = i === 0 ? msg.replyTo : undefined;
    let sent;
    try {
      sent = await bot.sendMessage(chatId, piece, { html: msg.html, replyTo });
    } catch (err) {
      if (!(msg.html && err instanceof TelegramApiError && err.badEntities)) throw err;
      result.plain_fallback = true;
      sent = await bot.sendMessage(chatId, stripHtml(piece), { replyTo });
    }
    result.message_ids.push(sent.message_id);
    recordSent(paths, { at: now().toISOString(), channel: msg.channel, chat_id: sent.chat?.id ?? chatId, message_id: sent.message_id, run_ref: msg.runRef ?? null, by: msg.by });
  }
  return result;
}

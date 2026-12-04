import { AgentTasksError } from "../errors.ts";
import type { exec } from "../launcher.ts";
import type { Env } from "../paths.ts";
import { Checker, checkChannelName, checkString, checkUnknownKeys, isObject } from "../schema.ts";

// The `telegram` section of config.json (doc/roadmap/user-config.md): the
// bot's token, who owns it and the chats it writes to, by name ("channels").

/** Where the bot token comes from: the first line of a `pass` entry, or an environment variable. */
export type TokenSource = { pass: string } | { env: string };

export interface TelegramChannel {
  chat_id: number;
  /** A name to show for the chat (e.g. its title in Telegram). */
  label?: string;
}

export interface TelegramConfig {
  token: TokenSource;
  /** The Telegram user id of the bot's owner. */
  owner_id?: number;
  channels: Record<string, TelegramChannel>;
  /** The channel a message goes to when nothing else picks one. */
  default_channel: string;
  /** The runner answers the owner's messages in every channel (doc/roadmap/chat.md); true when unset. */
  listen?: boolean;
}

const TELEGRAM_FIELDS = ["token", "owner_id", "channels", "default_channel", "listen"] as const;

function checkToken(c: Checker, value: unknown): void {
  const shape = 'must be { "pass": "<pass entry>" } or { "env": "<VARIABLE>" }';
  if (!isObject(value)) {
    c.fail(shape);
    return;
  }
  const keys = Object.keys(value);
  if (keys.length !== 1 || (keys[0] !== "pass" && keys[0] !== "env")) {
    c.fail(shape);
    return;
  }
  if (value.env !== undefined && (typeof value.env !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value.env))) c.at("env").fail("must be an environment variable name");
  else checkString(c.at(keys[0]!), value[keys[0]!]);
}

/** Problems with the `telegram` section, prefixed with their path. */
export function telegramErrors(value: unknown): string[] {
  const c = new Checker("telegram");
  if (value === undefined) return [];
  if (!isObject(value)) {
    c.fail("must be an object");
    return c.errors;
  }
  checkUnknownKeys(c, value, TELEGRAM_FIELDS);
  checkToken(c.at("token"), value.token);
  if (value.owner_id !== undefined && !Number.isSafeInteger(value.owner_id)) c.at("owner_id").fail("must be a Telegram user id (an integer)");
  if (value.listen !== undefined && typeof value.listen !== "boolean") c.at("listen").fail("must be true or false");
  const channels = value.channels;
  if (!isObject(channels) || Object.keys(channels).length === 0) {
    c.at("channels").fail('must name at least one chat, e.g. { "log": { "chat_id": -1001234567890 } }');
  } else {
    for (const [name, channel] of Object.entries(channels)) {
      const ch = c.at("channels").at(name);
      checkChannelName(ch, name);
      if (!isObject(channel)) {
        ch.fail('must be { "chat_id": <id>, "label": "<name>" }');
        continue;
      }
      checkUnknownKeys(ch, channel, ["chat_id", "label"]);
      if (!Number.isSafeInteger(channel.chat_id)) ch.at("chat_id").fail("must be a Telegram chat id (an integer)");
      checkString(ch.at("label"), channel.label, { optional: true });
    }
  }
  if (typeof value.default_channel !== "string") c.at("default_channel").fail("must name one of `channels`");
  else if (isObject(channels) && Object.keys(channels).length > 0 && !Object.hasOwn(channels, value.default_channel)) c.at("default_channel").fail(unknownChannelMessage(value.default_channel, Object.keys(channels)));
  return c.errors;
}

function unknownChannelMessage(name: string, known: string[]): string {
  return `unknown channel "${name}" (known: ${known.sort().join(", ")})`;
}

/**
 * A channel name used outside the `telegram` section (a task's, a profile's,
 * a notifier's): it must be one of `telegram.channels`. Null when it is.
 */
export function unknownChannelError(telegram: TelegramConfig | undefined, name: string): string | null {
  if (!telegram) return `channel "${name}" needs a \`telegram\` section in the config`;
  if (Object.hasOwn(telegram.channels, name)) return null;
  return unknownChannelMessage(name, Object.keys(telegram.channels));
}

/** Config validation of a channel reference: fails `c` when `channel` is a string naming no channel. */
export function checkChannelRef(c: Checker, telegram: TelegramConfig | undefined, channel: unknown): void {
  if (typeof channel !== "string") return;
  const problem = unknownChannelError(telegram, channel);
  if (problem) c.fail(problem);
}

/** Throws unless `name` is one of the channels (a missing `telegram` section included). */
export function requireChannel(telegram: TelegramConfig | undefined, name: string): void {
  const problem = unknownChannelError(telegram, name);
  if (problem) throw new AgentTasksError("unknown_channel", problem);
}

/** Runs a command; the launcher's `exec` by default (replaceable in tests). */
export type Exec = typeof exec;

/**
 * The bot token. Never printed, logged or put in an error message: errors say
 * where it was looked for, not what was found.
 */
export function loadToken(source: TokenSource, env: Env, run: Exec): string {
  if ("env" in source) {
    const token = env[source.env]?.trim();
    if (!token) throw new AgentTasksError("telegram_token", `the Telegram token is not set: $${source.env} is empty`);
    return token;
  }
  let result;
  try {
    result = run(["pass", "show", source.pass], { env, timeoutMs: 30_000 });
  } catch (err) {
    throw new AgentTasksError("telegram_token", `could not run pass to read the Telegram token: ${(err as Error).message}`);
  }
  return tokenFromPass(source, result);
}

/** The token in `pass show`'s output, or an error that says why not (never with stdout: it holds the secret). */
export function tokenFromPass(source: { pass: string }, result: { code: number | null; stdout: string; stderr: string }): string {
  // stdout holds the secret: only stderr may be shown.
  const token = result.code === 0 ? result.stdout.split("\n")[0]?.trim() : "";
  if (!token) {
    const why = result.code !== 0 ? `pass exited with ${result.code}${result.stderr.trim() ? `: ${result.stderr.trim().split("\n").at(-1)}` : ""}` : "its first line is empty";
    throw new AgentTasksError("telegram_token", `could not read the Telegram token from pass entry ${source.pass} (${why})`);
  }
  return token;
}

/** Where the token comes from, for messages: `pass entry telegram/bot` or `$TELEGRAM_TOKEN`. */
export function describeTokenSource(source: TokenSource): string {
  return "env" in source ? `$${source.env}` : `pass entry ${source.pass}`;
}

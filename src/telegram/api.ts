import { AgentTasksError } from "../errors.ts";

// A small Telegram Bot API client (https://core.telegram.org/bots/api), with
// `fetch`. The API base and `fetch` are injectable, so tests talk to a fake
// server and never to Telegram. The token is part of every URL: it is never
// put in an error message.

export const TELEGRAM_API = "https://api.telegram.org";

/** Telegram's limit for one message's text. */
export const TELEGRAM_LIMIT = 4096;

export interface TelegramMessage {
  message_id: number;
  chat: { id: number; title?: string; username?: string; first_name?: string };
  date?: number;
  text?: string;
  [key: string]: unknown;
}

export interface BotOptions {
  /** `https://api.telegram.org` unless a test (or $AGENT_TASKS_TELEGRAM_API) points elsewhere. */
  apiBase?: string;
  fetch?: typeof fetch;
  /** Per call, in milliseconds. */
  timeoutMs?: number;
}

/** Telegram answered `ok: false`: `description` is its reason, e.g. "Bad Request: can't parse entities…". */
export class TelegramApiError extends AgentTasksError {
  constructor(
    readonly method: string,
    readonly description: string,
    readonly errorCode: number | null,
  ) {
    super("telegram", `Telegram refused ${method}: ${description}`);
  }

  /** The text is not valid Telegram HTML. */
  get badEntities(): boolean {
    return /can't parse entities/i.test(this.description);
  }
}

export interface SendOptions {
  /** Telegram HTML (`parse_mode: HTML`). */
  html?: boolean;
  /** Send as a reply to this message of the same chat (still sent if it is gone). */
  replyTo?: number;
}

export class TelegramBot {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(token: string, opts: BotOptions = {}) {
    this.base = `${(opts.apiBase ?? TELEGRAM_API).replace(/\/+$/, "")}/bot${token}`;
    this.fetchImpl = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  /** Calls a Bot API method with JSON parameters and returns its `result`. */
  async call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.base}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      // A fetch error can quote the URL, and the URL holds the token: keep only its kind.
      const kind = err instanceof Error && err.name === "TimeoutError" ? "timed out" : "failed";
      throw new AgentTasksError("telegram", `the Telegram API call ${method} ${kind} (network)`);
    }
    let body: { ok?: boolean; result?: T; description?: string; error_code?: number };
    try {
      body = (await response.json()) as typeof body;
    } catch {
      throw new AgentTasksError("telegram", `the Telegram API answered ${method} with HTTP ${response.status} and no JSON`);
    }
    if (!body.ok) throw new TelegramApiError(method, body.description ?? `HTTP ${response.status}`, body.error_code ?? null);
    return body.result as T;
  }

  /** Sends one message (at most `TELEGRAM_LIMIT` characters; see `chunks`). */
  sendMessage(chatId: number, text: string, opts: SendOptions = {}): Promise<TelegramMessage> {
    const params: Record<string, unknown> = { chat_id: chatId, text, link_preview_options: { is_disabled: true } };
    if (opts.html) params.parse_mode = "HTML";
    if (opts.replyTo !== undefined) params.reply_parameters = { message_id: opts.replyTo, allow_sending_without_reply: true };
    return this.call<TelegramMessage>("sendMessage", params);
  }
}

/** Telegram HTML as plain text: tags dropped, the three escapes undone. */
export function stripHtml(html: string): string {
  return html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

/** Escapes text for Telegram HTML. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Splits a long text at paragraph breaks, else line breaks, else anywhere, so
 * each piece fits one message. The margin leaves room for what Telegram adds.
 * With `html`, a cut never falls inside a tag or an entity; a tag left open
 * across pieces (a long <pre>) still makes that piece go as plain text.
 */
export function chunks(text: string, limit = TELEGRAM_LIMIT - 96, { html = false } = {}): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n\n", limit);
    if (cut < limit / 2) cut = rest.lastIndexOf("\n", limit);
    if (cut < limit / 2) cut = limit;
    if (html) cut = outsideMarkup(rest, cut);
    // Never cut a surrogate pair (an emoji) in half.
    if (/[\uD800-\uDBFF]/.test(rest[cut - 1] ?? "")) cut--;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  out.push(rest);
  return out.filter((c) => c.trim() !== "");
}

/** Moves a cut back to the start of the tag (`<b`) or entity (`&am`) it would split. */
function outsideMarkup(text: string, cut: number): number {
  const before = text.slice(0, cut);
  const tag = before.lastIndexOf("<");
  if (tag > before.lastIndexOf(">") && tag > 0) cut = tag;
  const entity = text.slice(0, cut).lastIndexOf("&");
  if (entity > 0 && cut - entity <= 10 && !text.slice(entity, cut).includes(";") && /^&#?\w*$/.test(text.slice(entity, cut))) cut = entity;
  return cut;
}

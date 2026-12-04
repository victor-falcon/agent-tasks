import type { Context } from "../context.ts";
import { AgentTasksError } from "../errors.ts";
import { defaultTelegramDeps, escapeHtml, requireTelegram, sendToChannel } from "../telegram/index.ts";
import type { Notification, NotifierDeps, TelegramNotifierConfig } from "./types.ts";

// The `telegram` notifier: the notification as a Telegram message, to the
// notifier's channel (`telegram.default_channel` when unset), through the
// same client as `agent-tasks send`.

/** The message: the title in bold, then the message (when it says more than the title). */
export function telegramNotificationText(n: Notification): string {
  const title = `<b>${escapeHtml(n.title)}</b>`;
  return n.message && n.message !== n.title ? `${title}\n${escapeHtml(n.message)}` : title;
}

export async function sendTelegram(config: TelegramNotifierConfig, n: Notification, ctx: Context, deps: NotifierDeps): Promise<void> {
  const telegram = requireTelegram(ctx.config.config);
  const result = await sendToChannel(
    telegram,
    ctx.paths,
    // A notification about one run is a message about that run: a reply to it reaches the run.
    { channel: config.channel ?? telegram.default_channel, text: telegramNotificationText(n), html: true, runRef: n.run_refs.length === 1 ? n.run_refs[0] : null, by: "notifier", at: ctx.now },
    deps.telegram ?? defaultTelegramDeps(deps.env),
  );
  if (result.record_error) throw new AgentTasksError("notifier", `sent, but could not record it in state/chat/sent.jsonl: ${result.record_error}`);
}

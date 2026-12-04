import { parseCommandArgs } from "../args.ts";
import { type Context, output } from "../context.ts";
import { UsageError } from "../errors.ts";
import { findTask } from "../execution.ts";
import { readStdin } from "../input.ts";
import { parseRunRef } from "../slot.ts";
import { defaultTelegramDeps, requireChannel, requireTelegram, sendToChannel, type TelegramConfig, unknownChannelError } from "../telegram/index.ts";
import type { Command } from "./types.ts";

export const SEND_OPTIONS = {
  channel: { type: "string" },
  html: { type: "boolean" },
  "reply-to": { type: "string" },
} as const;

/** The message: the arguments, or stdin when there are none. */
export async function readMessage(positionals: readonly string[]): Promise<string> {
  if (positionals.length > 0) return positionals.join(" ");
  if (process.stdin.isTTY) throw new UsageError("nothing to send: give the text as arguments or on stdin");
  return await readStdin();
}

export function parseReplyTo(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(value)) throw new UsageError(`--reply-to needs a message id (got "${value}")`);
  return Number(value);
}

/** The run this is ($AGENT_TASKS_RUN) and its task's id, when it names one. */
function currentRun(ctx: Context): { runRef: string; taskId: string } | null {
  const runRef = ctx.env.AGENT_TASKS_RUN;
  if (!runRef) return null;
  try {
    return { runRef, taskId: parseRunRef(runRef).taskId };
  } catch {
    ctx.stderr.write(`agent-tasks: warning: $AGENT_TASKS_RUN is not a run ref ("${runRef}"); sending to the default channel\n`);
    return null;
  }
}

/**
 * The channel when `--channel` is not given: the resolved `channel` of the
 * run's task, else `telegram.default_channel`. A task's channel that is no
 * longer in the config falls back to the default (with a warning): the run's
 * report must not be lost to a renamed channel.
 */
function channelFor(ctx: Context, telegram: TelegramConfig, taskId: string | null): string {
  if (!taskId) return telegram.default_channel;
  const task = findTask(ctx, taskId)?.task;
  if (!task) {
    ctx.stderr.write(`agent-tasks: warning: task ${taskId} (from $AGENT_TASKS_RUN) not found; sending to the default channel\n`);
    return telegram.default_channel;
  }
  const channel = ctx.resolveFor(task).channel ?? telegram.default_channel;
  if (unknownChannelError(telegram, channel)) {
    ctx.stderr.write(`agent-tasks: warning: task ${taskId}'s channel "${channel}" is not in telegram.channels; sending to "${telegram.default_channel}" (fix it with agent-tasks edit ${taskId} --channel <name>)\n`);
    return telegram.default_channel;
  }
  return channel;
}

const send: Command = {
  name: "send",
  summary: "Send a message to a Telegram channel (from a run: the task's channel)",
  usage: `Usage: agent-tasks send [--channel <name>] [--html] [--reply-to <message_id>] [text…]
       echo "text" | agent-tasks send [options]

Sends a message through the Telegram bot in the config's \`telegram\`
section. The text comes from the arguments or, without any, from stdin.
Text longer than one Telegram message is split at paragraph or line breaks.

From a run ($AGENT_TASKS_RUN set), the message goes to the task's
\`channel\` (task > profile > defaults.channel > telegram.default_channel)
and is recorded as sent from that run, so a reply to it can be traced back to
the run. Otherwise it goes to telegram.default_channel. On a client, the hub
sends it (only the hub holds the token).

Options:
  --channel <name>         A channel from telegram.channels
  --html                   Telegram HTML: <b>, <i>, <code>, <pre>, <a href>;
                           escape & < > as &amp; &lt; &gt;. When Telegram
                           can't parse it, the text is sent as plain text
                           (tags removed) and a warning says so.
  --reply-to <message_id>  Send as a reply to this message of the channel

With --json, prints the channel, the chat id and the ids of the messages sent.`,
  async run(ctx, args) {
    const { values, positionals } = parseCommandArgs(args, SEND_OPTIONS);
    const replyTo = parseReplyTo(values["reply-to"]);
    const telegram = requireTelegram(ctx.config.config);
    if (values.channel !== undefined) requireChannel(telegram, values.channel);
    const text = (await readMessage(positionals)).trim();
    if (!text) throw new UsageError("the message is empty");

    const run = currentRun(ctx);
    const channel = values.channel ?? channelFor(ctx, telegram, run?.taskId ?? null);
    const result = await sendToChannel(
      telegram,
      ctx.paths,
      { channel, text, html: values.html === true, replyTo, runRef: run?.runRef ?? null, by: "send", at: ctx.now },
      defaultTelegramDeps(ctx.env),
    );
    if (result.plain_fallback) ctx.stderr.write("agent-tasks: warning: Telegram could not parse the HTML; sent as plain text (tags removed)\n");
    if (result.record_error) ctx.stderr.write(`agent-tasks: warning: sent, but not recorded in state/chat/sent.jsonl (a reply can't be traced to the run): ${result.record_error}\n`);
    const label = telegram.channels[channel]?.label;
    output(ctx, result, () => {
      const n = result.message_ids.length;
      return `Sent to ${channel}${label ? ` (${label})` : ""}: ${n === 1 ? "message" : `${n} messages`} ${result.message_ids.join(", ")}.`;
    });
  },
};

export default send;

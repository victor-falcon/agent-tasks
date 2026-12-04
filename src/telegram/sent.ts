import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DataPaths } from "../paths.ts";

// Every message the bot sent, one JSON line each, in the data folder
// (state/chat/sent.jsonl). A reply in Telegram names the message it answers,
// so this is how a reply is traced back to the run (and channel) it is about.

export interface SentMessage {
  at: string;
  channel: string;
  chat_id: number;
  message_id: number;
  /** The run the message was sent from ($AGENT_TASKS_RUN), or null. */
  run_ref: string | null;
  /** Who sent it: `agent-tasks send`, a notifier, or the chat listener (its answers). */
  by: "send" | "notifier" | "chat";
}

export function sentMessagesFile(paths: Pick<DataPaths, "stateDir">): string {
  return join(paths.stateDir, "chat", "sent.jsonl");
}

export function recordSent(paths: Pick<DataPaths, "stateDir">, message: SentMessage): void {
  const file = sentMessagesFile(paths);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(message)}\n`);
}

/** Every recorded message, oldest first; unreadable lines are skipped. */
export function readSent(paths: Pick<DataPaths, "stateDir">): SentMessage[] {
  const file = sentMessagesFile(paths);
  if (!existsSync(file)) return [];
  const out: SentMessage[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as SentMessage);
    } catch {
      // A line cut by a crash: the others are still good.
    }
  }
  return out;
}

/** The recorded message with this id in this chat, or null. */
export function findSent(paths: Pick<DataPaths, "stateDir">, chatId: number, messageId: number): SentMessage | null {
  return readSent(paths).findLast((m) => m.chat_id === chatId && m.message_id === messageId) ?? null;
}

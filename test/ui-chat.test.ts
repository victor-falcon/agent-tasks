import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { newMessage, recordMessage, writeConversations, writeListenerStatus, type ChatMessage, type ListenerStatus } from "../src/chat/state.ts";
import { commands } from "../src/commands/index.ts";
import { createContext } from "../src/context.ts";
import { writeRun } from "../src/store.ts";
import {
  channelLines,
  channelRows,
  chatBadge,
  htmlToMarkdown,
  htmlToText,
  listenerLines,
  listenerState,
  messageCells,
  messageFacts,
  nextChannel,
  readChat,
  replayArgs,
  resumeArgv,
  sessionOf,
  visibleMessages,
} from "../src/ui/views/chat/model.ts";
import type { Segment } from "../src/ui/components/cells.ts";
import { FIXTURE_TZ } from "./fixtures/views.ts";
import { makeTempHome, type TempHome } from "./helpers.ts";
import { settle, type Started, startApp } from "./ui-harness.ts";

// The Chat tab: the listener's state as the runner leaves it in state/chat/,
// each channel's conversation, the messages and their filter, one message
// in full, the badge (model), and the tab and the message view on the test
// renderer (actions through the fake command runner, resume through the
// fake spawn).

const NOW = new Date("2026-11-17T10:02:00+01:00");
const MIN = 60_000;
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * MIN).toISOString();
const sink = { write: () => {} };

const IMPORTANT = -1002;
const LOG = -1001;
const TELEGRAM = {
  token: { env: "TG_TOKEN" },
  owner_id: 42,
  channels: { log: { chat_id: LOG, label: "FalClaude" }, important: { chat_id: IMPORTANT, label: "Falcode Important" } },
  default_channel: "log",
};

let home: TempHome;
let app: Started | null = null;
beforeEach(() => {
  home = makeTempHome();
  home.writeConfig({ timezone: FIXTURE_TZ, telegram: TELEGRAM });
});
afterEach(() => {
  app?.stop();
  app = null;
  home.cleanup();
});

const ctx = () => createContext({ now: NOW, json: false, env: home.env, cwd: home.root, stdout: sink, stderr: sink, commands });
const text = (lines: Segment[][]) => lines.map((l) => l.map((s) => s.text).join("")).join("\n");

function listener(extra: Partial<ListenerStatus> = {}): ListenerStatus {
  return { pid: process.pid, started_at: ago(90), stopped_at: null, last_poll_at: ago(0.5), last_error: null, last_error_at: null, conflict: false, bot_username: "falbot", channels: ["important", "log"], ...extra };
}

function message(id: number, fields: Partial<ChatMessage> = {}): ChatMessage {
  return newMessage({ channel: "important", chat_id: IMPORTANT, message_id: id, status: "answered", received_at: ago(10), text: `message ${id}`, ...fields });
}

/** A day of chat: an answered message replying to a run's report, a working one, a failed one in log, an ignored one. */
function writeChat(): void {
  writeListenerStatus(home.paths, listener());
  writeConversations(home.paths, { important: { session_id: "6f1c2a9e-1111-2222-3333-444455556666", started_at: ago(30), last_at: ago(5), messages: 3 } });
  recordMessage(home.paths, message(810, { status: "ignored", reason: "too_old", received_at: ago(50), text: "¿sigue en pie?" }));
  recordMessage(home.paths, message(811, { channel: "log", chat_id: LOG, status: "failed", received_at: ago(20), started_at: ago(20), finished_at: ago(19), duration_ms: 60_000, error: "the agent exited with 1: boom", text: "reinicia el deploy" }));
  recordMessage(
    home.paths,
    message(812, {
      received_at: ago(6),
      started_at: ago(6),
      finished_at: ago(5),
      duration_ms: 43_000,
      session_id: "6f1c2a9e-1111-2222-3333-444455556666",
      new_conversation: false,
      text: "¿cómo fue el deploy de ayer?\nY el de hoy",
      reply_to: { message_id: 700, from_bot: true, run_ref: "sentry-summary/20261117T080000Z", text: "Sentry: 3 new issues" },
      answer: "<b>Bien</b>: sin errores &amp; rápido. Ver <code>deploy.log</code>.",
    }),
  );
  recordMessage(home.paths, message(813, { status: "working", received_at: ago(2), started_at: ago(2), text: "", image: "/data/state/chat/inbox/813.jpg" }));
}

describe("listener (model)", () => {
  test("not configured, disabled, stopped and alive", () => {
    expect(listenerState(null, null, false)).toBe("not_configured");
    expect(listenerState({ ...TELEGRAM, listen: false } as never, null, false)).toBe("disabled");
    expect(listenerState({ ...TELEGRAM, owner_id: undefined } as never, null, false)).toBe("disabled");
    expect(listenerState(TELEGRAM as never, null, false)).toBe("stopped");
    expect(listenerState(TELEGRAM as never, listener(), true)).toBe("alive");
  });

  test("no telegram section: a hint on how to set it up", () => {
    home.writeConfig({ timezone: FIXTURE_TZ });
    const s = readChat(ctx());
    expect(s.state).toBe("not_configured");
    expect(text(listenerLines(s, FIXTURE_TZ, NOW))).toContain("Add a telegram section to the config");
  });

  test("alive: bot, last poll, since; the 409 conflict as a warning", () => {
    writeListenerStatus(home.paths, listener());
    let s = readChat(ctx());
    expect(s.state).toBe("alive");
    const lines = text(listenerLines(s, FIXTURE_TZ, NOW));
    expect(lines).toContain(`● listening · in the runner (pid ${process.pid}) as @falbot`);
    expect(lines).toContain("last poll 10:01 (now)");
    expect(lines).toContain("since     08:32 (2h ago)");
    expect(chatBadge(s)).toBeNull();

    writeListenerStatus(home.paths, listener({ conflict: true, last_error: "another client is polling this bot (409 Conflict)", last_error_at: ago(3) }));
    s = readChat(ctx());
    expect(text(listenerLines(s, FIXTURE_TZ, NOW))).toContain("error     ⚠ another client is polling this bot (409 Conflict) (3m ago)");
    expect(chatBadge(s)).toBe("!");
  });

  test("stopped: a clean stop, a dead pid; the badge warns", () => {
    writeListenerStatus(home.paths, listener({ stopped_at: ago(15) }));
    let s = readChat(ctx());
    expect(s.state).toBe("stopped");
    expect(text(listenerLines(s, FIXTURE_TZ, NOW))).toContain("stopped   09:47 (15m ago)");
    expect(chatBadge(s)).toBe("!");
    writeListenerStatus(home.paths, listener({ pid: 2 ** 22 + 1 }));
    s = readChat(ctx());
    expect(s.state).toBe("stopped");
    expect(text(listenerLines(s, FIXTURE_TZ, NOW))).toContain(`pid ${2 ** 22 + 1} is gone`);
  });
});

describe("channels and messages (model)", () => {
  test("each channel: its open conversation and what waits in it", () => {
    writeChat();
    const s = readChat(ctx());
    const rows = channelRows(s, NOW);
    expect(rows.map((r) => [r.name, r.conversation?.messages ?? null, r.working, r.queued])).toEqual([
      ["important", 3, 1, 0],
      ["log", null, 0, 0],
    ]);
    const lines = text(channelLines(rows, FIXTURE_TZ, NOW)).split("\n");
    expect(lines[0]).toBe("important (Falcode Important)  ● session 6f1c2a9e · since 09:32 · 3 messages · last 5m ago · closes in 40m  1 working");
    expect(lines[1]).toBe("log (FalClaude)                no open conversation");
  });

  test("a conversation idle for 45 minutes is closed", () => {
    writeConversations(home.paths, { log: { session_id: "s", started_at: ago(120), last_at: ago(46), messages: 1 } });
    expect(channelRows(readChat(ctx()), NOW).find((r) => r.name === "log")!.conversation).toBeNull();
  });

  test("newest first, by channel (f cycles), and the text filter", () => {
    writeChat();
    const { messages } = readChat(ctx());
    expect(visibleMessages(messages, { channel: "all", text: "" }).map((m) => m.message_id)).toEqual([813, 812, 811, 810]);
    expect(visibleMessages(messages, { channel: "log", text: "" }).map((m) => m.message_id)).toEqual([811]);
    expect(visibleMessages(messages, { channel: "all", text: "deploy" }).map((m) => m.message_id)).toEqual([812, 811]);
    expect(visibleMessages(messages, { channel: "all", text: "failed" }).map((m) => m.message_id)).toEqual([811]);
    expect(nextChannel("all", ["important", "log"])).toBe("important");
    expect(nextChannel("log", ["important", "log"])).toBe("all");
  });

  test("cells: time, channel, status (working ticks), text (image, reply), took, answer or error", () => {
    writeChat();
    const { messages } = readChat(ctx());
    const cells = (id: number) => messageCells(messages.find((m) => m.message_id === id)!, FIXTURE_TZ, NOW);
    expect(cells(813).map((c) => c.text)).toEqual(["10:00", "important", "▶ working 2m", "🖼 (image)", "", ""]);
    expect(cells(813)[2]!.color).toBe("cyan");
    expect(cells(812).map((c) => c.text)).toEqual(["09:56", "important", "■ answered", "↩ ¿cómo fue el deploy de ayer? Y el de hoy", "43s", "Bien: sin errores & rápido. Ver deploy.log."]);
    expect(cells(811)[5]).toEqual({ text: "the agent exited with 1: boom", color: "red" });
    expect(cells(810)[2]!.text).toBe("○ ignored (old)");
  });

  test("badge: the messages being answered", () => {
    writeChat();
    expect(chatBadge(readChat(ctx()))).toBe("●1");
  });
});

describe("one message (model)", () => {
  test("facts: status, channel, times, session, the reply's run", () => {
    writeChat();
    const s = readChat(ctx());
    const m = s.messages.find((x) => x.message_id === 812)!;
    const lines = text(messageFacts(m, { tz: FIXTURE_TZ, now: NOW, runExists: true, channelLabel: "Falcode Important", openKey: "o" }));
    expect(lines).toContain("channel   important (Falcode Important) · chat -1002 · message 812");
    expect(lines).toContain("finished  Nov 17 09:57:00 · took 43s");
    expect(lines).toContain("session   6f1c2a9e-1111-2222-3333-444455556666 · continued the conversation");
    expect(lines).toContain("reply to  message 700 by the bot · posted by run sentry-summary/20261117T080000Z (o opens it)");
  });

  test("Telegram HTML as Markdown and as text", () => {
    expect(htmlToMarkdown('<b>Hecho</b> &amp; <i>listo</i>: <code>x &lt; y_z</code> <a href="https://e.x/a_b">link</a> 2*3_4')).toBe("**Hecho** & _listo_: `x < y_z` [link](https://e.x/a_b) 2\\*3\\_4");
    expect(htmlToMarkdown("<pre>line 1\nline 2</pre>")).toBe("\n```\nline 1\nline 2\n```\n");
    expect(htmlToMarkdown('<pre><code class="language-ts">const a = 1;\n</code></pre>after')).toBe("\n```ts\nconst a = 1;\n```\nafter");
    expect(htmlToMarkdown("<blockquote>q</blockquote> <u>u</u>")).toBe("q u");
    expect(htmlToText("<b>a</b> &lt;b&gt;")).toBe("a <b>");
  });

  test("the session to resume: the message's, else the channel's open conversation", () => {
    writeChat();
    const s = readChat(ctx());
    expect(sessionOf(s.messages.find((m) => m.message_id === 813)!, s, NOW)).toBe("6f1c2a9e-1111-2222-3333-444455556666");
    expect(sessionOf(s.messages.find((m) => m.message_id === 811)!, s, NOW)).toBeNull();
  });

  test("commands: replay, resume (an agent with shell goes through sh)", () => {
    expect(replayArgs({ message_id: 811, channel: "log" })).toEqual(["chat", "replay", "811", "--channel", "log"]);
    expect(resumeArgv({ command: "claude", args: ["--model", "opus"], shell: false }, "s1")).toEqual(["claude", "--model", "opus", "--resume", "s1"]);
    expect(resumeArgv({ command: "clc", args: [], shell: true }, "s1")).toEqual(["/bin/sh", "-c", 'clc "$@"', "agent", "--resume", "s1"]);
  });

  test("messages.jsonl is parsed again only when it changed", () => {
    writeChat();
    const cache = { stamp: "", messages: [] as ChatMessage[] };
    const first = readChat(ctx(), cache).messages;
    expect(readChat(ctx(), cache).messages).toBe(first);
    recordMessage(home.paths, message(900));
    expect(readChat(ctx(), cache).messages.map((m) => m.message_id)).toContain(900);
  });

  test("a listener that has not polled for minutes is flagged", () => {
    writeListenerStatus(home.paths, listener({ last_poll_at: ago(10) }));
    expect(text(listenerLines(readChat(ctx()), FIXTURE_TZ, NOW))).toContain("⚠ no answer from Telegram for 10m");
  });
});

describe("Chat tab (renderer)", () => {
  async function openChat(opts: Parameters<typeof startApp>[2] = {}): Promise<Started> {
    app = await startApp(home, NOW, opts);
    app.handle.app.ui.setTab("chat");
    await app.screen();
    return app;
  }

  test("5 opens it: the listener, the channels, the messages newest first, the badge", async () => {
    writeChat();
    const { screen, press } = await openChat();
    await press("1", "5");
    const s = await screen();
    expect(s).toContain("5 Chat ●1");
    expect(s).toContain("● listening · in the runner");
    expect(s).toContain("important (Falcode Important)  ● session 6f1c2a9e");
    expect(s).toContain("channel: all (f)  ·  4 messages");
    const rows = s.split("\n").filter((l) => /^.{0,3}\d\d:\d\d  /.test(l));
    expect(rows.map((r) => /(working|answered|failed|ignored)/.exec(r)![1])).toEqual(["working", "answered", "failed", "ignored"]);
  });

  test("not configured: the hint", async () => {
    home.writeConfig({ timezone: FIXTURE_TZ });
    const { screen } = await openChat();
    const s = await screen();
    expect(s).toContain("not configured");
    expect(s).toContain("no messages");
  });

  test("f filters by channel; r replays a failed message after asking; a refuses without a session", async () => {
    writeChat();
    const { screen, press, calls } = await openChat();
    await press("f", "f");
    let s = await screen();
    expect(s).toContain("channel: log (f)  ·  1 of 4 messages");
    await press("a");
    expect(await screen()).toContain("no Claude session to resume");
    await press("<Esc>", "r");
    s = await screen();
    expect(s).toContain("Answer message 811 again?");
    await press("y");
    await settle();
    expect(calls.map((c) => c.args)).toEqual([["chat", "replay", "811", "--channel", "log"]]);
  });

  test("r refuses an answered message; c closes the channel's conversation after asking", async () => {
    writeChat();
    const { screen, press, calls } = await openChat();
    await press("j", "r");
    expect(await screen()).toContain("only a failed or ignored message can be replayed (this one is answered)");
    await press("<Esc>", "c");
    expect(await screen()).toContain("Close the conversation of important?");
    await press("y");
    await settle();
    expect(calls.map((c) => c.args)).toEqual([["chat", "close", "--channel", "important"]]);
  });

  test("a resumes the session in the chat's folder, without CLAUDECODE; asking first while the channel is answering", async () => {
    writeChat();
    const spawned: { argv: string[]; cwd?: string; env?: Record<string, string> }[] = [];
    home.env.CLAUDECODE = "1";
    const { press, screen } = await openChat({ spawn: async (argv, where) => (spawned.push({ argv, ...where }), 0) });
    // 813 is working in important: ask first.
    await press("a");
    expect(await screen()).toContain("Resume the session of important now?");
    await press("y");
    await settle();
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.argv.slice(-2)).toEqual(["--resume", "6f1c2a9e-1111-2222-3333-444455556666"]);
    expect(spawned[0]!.cwd).toBe(home.root);
    expect(spawned[0]!.env?.CLAUDECODE).toBeUndefined();
    expect(spawned[0]!.env?.HOME).toBe(home.root);
  });

  test("c with no message and every channel says what to do", async () => {
    writeListenerStatus(home.paths, listener());
    const { press, screen } = await openChat();
    await press("c");
    expect(await screen()).toContain("no channel to close");
  });

  test("Enter opens the message: facts, text, quote, answer; o opens the run it replied to; Esc back", async () => {
    writeChat();
    writeRun(home.paths, { schema: 1, task_id: "sentry-summary", slot: "2026-11-17T08:00:00Z", status: "succeeded", reason: null, attempts: [] } as never);
    const { screen, press } = await openChat();
    await press("j", "<CR>");
    let s = await screen();
    expect(s).toContain("Message 812 · important");
    expect(s).toContain("reply to  message 700 by the bot · posted by run sentry-summary/20261117T080000Z (o opens it)");
    expect(s).toContain("Sentry: 3 new issues");
    expect(s).toContain("¿cómo fue el deploy de ayer?");
    expect(s).toContain("Answer");
    expect(s).toContain("Bien");
    await press("o");
    s = await screen();
    expect(s).toContain("sentry-summary/20261117T080000Z");
    await press("<Esc>", "<Esc>");
    expect(await screen()).toContain("channel: all (f)");
  });
});

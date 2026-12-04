import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentArgv, agentEnv, composePrompt, type SpawnRequest, type SpawnResult } from "../src/chat/agent.ts";
import type { ChatLogLine } from "../src/chat/handle.ts";
import { ChatListener, CONFLICT_BACKOFF_MS, type ListenerDeps } from "../src/chat/listener.ts";
import { spawnAsync } from "../src/chat/spawn.ts";
import { IDLE_CLOSE_MS, newMessage, readConversations, readListenerStatus, readMessages, readOffset, recordMessage, writeConversations } from "../src/chat/state.ts";
import { commands } from "../src/commands/index.ts";
import { createContext } from "../src/context.ts";
import { runRunner } from "../src/runner.ts";
import { runnerLogPath } from "../src/runner-lock.ts";
import { readSent, recordSent, telegramErrors } from "../src/telegram/index.ts";
import { waitFor } from "./exec-helpers.ts";
import { makeTask, makeTempHome, runCli, type TempHome } from "./helpers.ts";
import { type FakeTelegram, startFakeTelegram } from "./telegram-fake.ts";

setDefaultTimeout(20_000);

const TOKEN = "123:secret-token";
const OWNER = 42;
const LOG_CHAT = -1001;
const IMPORTANT_CHAT = -1002;
const TELEGRAM = {
  token: { env: "TG_TOKEN" },
  owner_id: OWNER,
  channels: { log: { chat_id: LOG_CHAT, label: "FalClaude" }, important: { chat_id: IMPORTANT_CHAT, label: "Falcode Important" } },
  default_channel: "log",
};
const MIN = 60_000;

let home: TempHome;
let fake: FakeTelegram;
beforeEach(() => {
  home = makeTempHome();
  fake = startFakeTelegram();
  Object.assign(home.env, { TG_TOKEN: TOKEN, AGENT_TASKS_TELEGRAM_API: fake.url });
});
afterEach(() => {
  fake.stop();
  home.cleanup();
});

/** What `claude -p --output-format json` prints. */
const claudeJson = (result: string, session = "sess-1", isError = false) => JSON.stringify({ type: "result", subtype: "success", is_error: isError, result, session_id: session });
const done = (stdout: string): SpawnResult => ({ code: 0, stdout, stderr: "", timedOut: false, aborted: false });

interface Harness {
  listener: ChatListener;
  lines: ChatLogLine[];
  spawns: SpawnRequest[];
  sleeps: number[];
  advance(ms: number): void;
  now(): Date;
  /** A message from someone (the owner by default) in a chat, sent now. */
  push(chat: number, text: string, extra?: Record<string, any>): Record<string, any>;
  stop(): Promise<void>;
}

let nextMessageId = 1;

function harness(opts: { spawn?: (req: SpawnRequest, i: number) => Promise<SpawnResult>; telegram?: Record<string, unknown> } = {}): Harness {
  let clock = Date.now();
  const lines: ChatLogLine[] = [];
  const spawns: SpawnRequest[] = [];
  const sleeps: number[] = [];
  const deps: ListenerDeps = {
    paths: home.paths,
    telegram: { ...TELEGRAM, ...opts.telegram } as never,
    telegramDeps: { env: home.env, exec: () => ({ argv: [], code: 1, stdout: "", stderr: "" }), apiBase: fake.url, tokenCache: new Map() },
    agent: { command: "claude", args: [], shell: false },
    workdir: home.root,
    env: home.env,
    now: () => new Date(clock),
    async sleep(ms) {
      sleeps.push(ms);
      await Bun.sleep(5);
    },
    pid: process.pid,
    log: (line) => lines.push(line),
    pollTimeoutSec: 1,
    typingEveryMs: 20,
    spawn: async (req) => {
      spawns.push(req);
      return opts.spawn ? opts.spawn(req, spawns.length - 1) : done(claudeJson(`Hola <b>${spawns.length}</b>`));
    },
  };
  const listener = new ChatListener(deps);
  listener.start();
  return {
    listener,
    lines,
    spawns,
    sleeps,
    advance: (ms) => void (clock += ms),
    now: () => new Date(clock),
    push: (chat, text, extra = {}) => fake.push({ message_id: nextMessageId++, chat: { id: chat }, from: { id: OWNER }, date: Math.floor(clock / 1000), text, ...extra }),
    stop: () => listener.stop(),
  };
}

const statusOf = (id: number) => readMessages(home.paths).find((m) => m.message_id === id)?.status;
const settledMsg = (id: number) => () => {
  const m = readMessages(home.paths).find((x) => x.message_id === id);
  return m && (m.status === "answered" || m.status === "failed" || m.status === "ignored") ? m : null;
};
const callsFor = (method: string, messageId?: number) => fake.calls.filter((c) => c.method === method && (messageId === undefined || c.params.message_id === messageId || c.params.reply_parameters?.message_id === messageId));
const reactions = (messageId: number) => callsFor("setMessageReaction", messageId).map((c) => c.params.reaction[0]?.emoji);
const promptOf = (req: SpawnRequest) => req.argv.at(-1)!;

describe("config", () => {
  test("telegram.listen is a boolean", () => {
    expect(telegramErrors({ ...TELEGRAM, listen: false })).toEqual([]);
    expect(telegramErrors({ ...TELEGRAM, listen: "no" })).toEqual(["telegram.listen: must be true or false"]);
  });
});

describe("the agent", () => {
  test("the config's agent with claude -p's flags; --resume continues a session", () => {
    expect(agentArgv({ command: "claude", args: ["--model", "opus"], shell: false }, "SYS", "hi", null)).toEqual(["claude", "--model", "opus", "-p", "--output-format", "json", "--dangerously-skip-permissions", "--append-system-prompt", "SYS", "hi"]);
    expect(agentArgv({ command: "claude", args: [], shell: false }, "SYS", "hi", "s1")).toContain("--resume");
    expect(agentArgv({ command: "my-claude", args: [], shell: true }, "SYS", "hi", null).slice(0, 3)).toEqual(["/bin/sh", "-c", 'my-claude "$@"']);
  });

  test("a clean environment: no API key, no parent Claude Code session", () => {
    const env = agentEnv({ HOME: "/h", PATH: "/usr/bin", ANTHROPIC_API_KEY: "k", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", KEEP: "y" });
    expect(env).toEqual({ HOME: "/h", PATH: "/h/.local/bin:/usr/bin", KEEP: "y" });
  });

  test("the prompt: tasks on the first turn, what it replies to, the image", () => {
    const prompt = composePrompt({ text: "¿y esto?", image: "/tmp/x.jpg", replyTo: { message_id: 1, from_bot: true, run_ref: "demo/20261117T080000Z", text: "Report" }, tasks: "- demo: Demo (~/x)" });
    expect(prompt).toContain("(New conversation. Their scheduled agent-tasks, id: title (folder):\n- demo: Demo (~/x))");
    expect(prompt).toContain("(They are replying to your earlier answer, posted by the agent-tasks run demo/20261117T080000Z:\n«Report»)");
    expect(prompt).toContain("¿y esto?\n\n(They attached an image, saved at /tmp/x.jpg.");
  });
});

describe("spawning", () => {
  test("a timeout kills the whole group, even a child that holds the output open", async () => {
    const started = Date.now();
    const result = await spawnAsync({ argv: ["/bin/sh", "-c", "echo partial; sleep 30 & sleep 30"], cwd: home.root, env: { PATH: process.env.PATH! }, timeoutMs: 200, signal: new AbortController().signal });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result).toMatchObject({ timedOut: true, aborted: false, stdout: "partial\n" });
  });

  test("a background child left holding the pipes doesn't keep the answer waiting", async () => {
    const started = Date.now();
    const result = await spawnAsync({ argv: ["/bin/sh", "-c", "(sleep 30 &) ; echo '{\"result\":\"ok\"}'"], cwd: home.root, env: { PATH: process.env.PATH! }, timeoutMs: 10_000, signal: new AbortController().signal });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result).toMatchObject({ code: 0, timedOut: false, stdout: '{"result":"ok"}\n' });
  });
});

describe("the listener", () => {
  test("answers the owner: 👀, typing, the answer as a reply, 👍; state on disk", async () => {
    home.writeTask(makeTask({ id: "demo", title: "Demo task" }));
    const h = harness();
    const msg = h.push(IMPORTANT_CHAT, "hola");
    const record = await waitFor(settledMsg(msg.message_id), "the answer");
    await h.stop();

    expect(record).toMatchObject({ channel: "important", status: "answered", text: "hola", new_conversation: true, session_id: "sess-1", answer: "Hola <b>1</b>" });
    expect(reactions(msg.message_id)).toEqual(["👀", "👍"]);
    expect(callsFor("sendChatAction").length).toBeGreaterThan(0);
    const answer = callsFor("sendMessage", msg.message_id)[0]!.params;
    expect(answer).toMatchObject({ chat_id: IMPORTANT_CHAT, text: "Hola <b>1</b>", parse_mode: "HTML" });
    // The answer is recorded, so a reply to it is traced back.
    expect(readSent(home.paths)).toEqual([expect.objectContaining({ channel: "important", message_id: record.answer_message_ids[0], by: "chat", run_ref: null })]);
    // Claude: new session, in the workdir, told the channel's label and the tasks.
    const req = h.spawns[0]!;
    expect(req.cwd).toBe(home.root);
    expect(req.argv).not.toContain("--resume");
    expect(req.argv[req.argv.indexOf("--append-system-prompt") + 1]).toContain('in their "Falcode Important" chat');
    expect(promptOf(req)).toContain("- demo: Demo task (");
    expect(readConversations(home.paths).important).toMatchObject({ session_id: "sess-1", messages: 1 });
    expect(readOffset(home.paths)).toBeGreaterThan(0);
    const status = readListenerStatus(home.paths)!;
    expect(status).toMatchObject({ pid: process.pid, bot_username: "fake_bot", last_error: null, channels: ["log", "important"] });
    expect(status.last_poll_at).not.toBeNull();
    expect(status.stopped_at).not.toBeNull();
    // Log lines: a preview, never the token.
    const text = h.lines.map((l) => `${l.channel ?? "-"} ${l.message}`);
    expect(text).toContain(`important message ${msg.message_id} received: "hola"`);
    expect(text.some((l) => l.startsWith(`important message ${msg.message_id} answered in `))).toBe(true);
    expect(text.join("\n")).not.toContain(TOKEN);
  });

  test("only the owner, only the channels, only text or images; old messages are acknowledged and ignored", async () => {
    const h = harness();
    const stranger = h.push(LOG_CHAT, "hi", { from: { id: 7 } });
    const otherChat = h.push(-999, "hi");
    const sticker = fake.push({ message_id: nextMessageId++, chat: { id: LOG_CHAT }, from: { id: OWNER }, sticker: {} });
    const old = h.push(LOG_CHAT, "old", { date: Math.floor((h.now().getTime() - 31 * MIN) / 1000) });
    const fresh = h.push(LOG_CHAT, "fresh");
    await waitFor(settledMsg(fresh.message_id), "the fresh message");
    await h.stop();
    expect(h.spawns).toHaveLength(1);
    expect(statusOf(old.message_id)).toBe("ignored");
    expect(readMessages(home.paths).map((m) => m.message_id)).toEqual([old.message_id, fresh.message_id]);
    for (const m of [stranger, otherChat, sticker, old]) expect(reactions(m.message_id)).toEqual([]);
    // A stranger or a chat that is no channel is said in runner.log (once each), not dropped in silence.
    const text = h.lines.map((l) => `${l.channel ?? "-"} ${l.message}`);
    expect(text).toContain(`log message ${stranger.message_id} from user 7 ignored: only telegram.owner_id (${OWNER}) is answered`);
    expect(text).toContain(`- message ${otherChat.message_id} in chat -999 ignored: that chat is not in telegram.channels (add it as a channel to talk there)`);
    // The offset went past all of them: none comes back after a restart.
    expect(readOffset(home.paths)).toBe(Math.max(...fake.calls.filter((c) => c.method === "getUpdates").map((c) => c.params.offset ?? 0)));
  });

  test("ignored senders and chats are reported once each", async () => {
    const h = harness();
    h.push(-999, "uno");
    h.push(-999, "dos");
    h.push(LOG_CHAT, "a", { from: { id: 7 } });
    h.push(LOG_CHAT, "b", { from: { id: 7 } });
    const fresh = h.push(LOG_CHAT, "fresh");
    await waitFor(settledMsg(fresh.message_id), "the fresh message");
    await h.stop();
    expect(h.lines.filter((l) => l.message.includes("in chat -999 ignored"))).toHaveLength(1);
    expect(h.lines.filter((l) => l.message.includes("from user 7 ignored"))).toHaveLength(1);
  });

  test("a channel's group that becomes a supergroup is followed to its new chat id", async () => {
    const NEW_CHAT = -1009999;
    const h = harness();
    // What Telegram sends when the group is upgraded: a service message in each chat.
    fake.push({ message_id: nextMessageId++, chat: { id: IMPORTANT_CHAT, type: "group" }, from: { id: OWNER }, migrate_to_chat_id: NEW_CHAT });
    fake.push({ message_id: 1, chat: { id: NEW_CHAT, type: "supergroup" }, from: { id: OWNER }, migrate_from_chat_id: IMPORTANT_CHAT });
    const msg = h.push(NEW_CHAT, "¿sigues ahí?");
    const record = await waitFor(settledMsg(msg.message_id), "the message in the supergroup");
    await h.stop();
    expect(record).toMatchObject({ channel: "important", chat_id: NEW_CHAT, status: "answered" });
    const warnings = h.lines.filter((l) => l.level === "error" && l.message.includes("supergroup"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ channel: "important" });
    expect(warnings[0]!.message).toContain(`Set telegram.channels.important.chat_id to ${NEW_CHAT}`);
    expect(h.spawns).toHaveLength(1);
  });

  test("a conversation per channel: resumed, closed after 45 min idle", async () => {
    let n = 0;
    const h = harness({ spawn: async () => done(claudeJson("ok", `sess-${++n}`)) });
    const first = h.push(IMPORTANT_CHAT, "uno");
    await waitFor(settledMsg(first.message_id), "first");
    h.advance(10 * MIN);
    const second = h.push(IMPORTANT_CHAT, "dos");
    await waitFor(settledMsg(second.message_id), "second");
    h.advance(IDLE_CLOSE_MS + MIN);
    const third = h.push(IMPORTANT_CHAT, "tres");
    await waitFor(settledMsg(third.message_id), "third");
    const other = h.push(LOG_CHAT, "otro canal");
    await waitFor(settledMsg(other.message_id), "other channel");
    await h.stop();

    const resumed = h.spawns.map((r) => (r.argv.includes("--resume") ? r.argv[r.argv.indexOf("--resume") + 1] : null));
    expect(resumed).toEqual([null, "sess-1", null, null]);
    expect(promptOf(h.spawns[1]!)).not.toContain("New conversation");
    expect(h.lines.some((l) => l.channel === "important" && /conversation closed after 46 min idle/.test(l.message))).toBe(true);
    expect(readConversations(home.paths)).toMatchObject({ important: { session_id: "sess-3", messages: 1 }, log: { session_id: "sess-4" } });
  });

  test("one message at a time per channel, in order; channels in parallel", async () => {
    const gates: (() => void)[] = [];
    const h = harness({ spawn: (req) => new Promise((resolve) => gates.push(() => resolve(done(claudeJson(`re: ${promptOf(req).slice(-1)}`))))) });
    const a1 = h.push(IMPORTANT_CHAT, "a1");
    const a2 = h.push(IMPORTANT_CHAT, "a2");
    const b1 = h.push(LOG_CHAT, "b1");
    await waitFor(() => h.spawns.length === 2, "both channels working");
    expect(h.spawns.map((r) => promptOf(r).slice(-2)).sort()).toEqual(["a1", "b1"]);
    expect(statusOf(a2.message_id)).toBe("queued");
    gates.shift()!();
    gates.shift()!();
    await waitFor(() => h.spawns.length === 3, "the second message of the channel");
    expect(promptOf(h.spawns[2]!).slice(-2)).toBe("a2");
    gates.shift()!();
    await waitFor(settledMsg(a2.message_id), "a2");
    await h.stop();
    expect([a1, a2, b1].map((m) => statusOf(m.message_id))).toEqual(["answered", "answered", "answered"]);
  });

  test("a reply to a run's report says which run; an image is downloaded and named", async () => {
    recordSent(home.paths, { at: new Date().toISOString(), channel: "log", chat_id: LOG_CHAT, message_id: 9000, run_ref: "demo/20261117T080000Z", by: "send" });
    fake.file("photo-big", "photos/file_1.png", new Uint8Array([1, 2, 3]));
    const h = harness();
    const msg = h.push(LOG_CHAT, "", { text: undefined, caption: "¿qué es esto?", photo: [{ file_id: "photo-small" }, { file_id: "photo-big" }], reply_to_message: { message_id: 9000, chat: { id: LOG_CHAT }, from: { id: 1, is_bot: true }, text: "Weekly report" } });
    const record = await waitFor(settledMsg(msg.message_id), "the answer");
    await h.stop();
    expect(record.reply_to).toEqual({ message_id: 9000, from_bot: true, run_ref: "demo/20261117T080000Z", text: "Weekly report" });
    expect(record.image).toBe(join(home.paths.stateDir, "chat", "inbox", `log_m1001_${msg.message_id}.png`));
    expect(readFileSync(record.image!)).toEqual(Buffer.from([1, 2, 3]));
    const prompt = promptOf(h.spawns[0]!);
    expect(prompt).toContain("(They are replying to your earlier answer, posted by the agent-tasks run demo/20261117T080000Z:\n«Weekly report»)");
    expect(prompt).toContain(`¿qué es esto?\n\n(They attached an image, saved at ${record.image}.`);
  });

  test("a failure: 😢 and “No pude responder” in the chat, failed on disk", async () => {
    const h = harness({ spawn: async () => done(claudeJson("API Error: overloaded", "sess-x", true)) });
    const msg = h.push(LOG_CHAT, "hola");
    const record = await waitFor(settledMsg(msg.message_id), "the failure");
    await h.stop();
    expect(record).toMatchObject({ status: "failed", error: "the agent failed: API Error: overloaded" });
    expect(reactions(msg.message_id)).toEqual(["👀", "😢"]);
    expect(callsFor("sendMessage", msg.message_id).map((c) => c.params.text)).toEqual(["⚠️ No pude responder: <code>the agent failed: API Error: overloaded</code>"]);
    expect(readConversations(home.paths)).toEqual({});
    expect(h.lines.find((l) => l.level === "error")?.message).toBe(`message ${msg.message_id} failed: the agent failed: API Error: overloaded`);
  });

  test("output that isn't claude's JSON fails with the end of stderr", async () => {
    const h = harness({ spawn: async () => ({ code: 127, stdout: "", stderr: "claude: command not found", timedOut: false, aborted: false }) });
    const msg = h.push(LOG_CHAT, "hola");
    expect((await waitFor(settledMsg(msg.message_id), "the failure")).error).toBe("the agent exited with 127: claude: command not found");
    await h.stop();
  });

  test("409 Conflict: one warning, backs off a minute, recovers", async () => {
    fake.conflict = true;
    const h = harness();
    await waitFor(() => h.sleeps.length >= 3, "a few back-offs");
    expect(readListenerStatus(home.paths)).toMatchObject({ conflict: true, last_error: expect.stringContaining("409 Conflict") });
    fake.conflict = false;
    const msg = h.push(LOG_CHAT, "hola");
    await waitFor(settledMsg(msg.message_id), "the answer after the conflict");
    await h.stop();
    expect(new Set(h.sleeps)).toEqual(new Set([CONFLICT_BACKOFF_MS]));
    expect(h.lines.filter((l) => l.message.includes("409"))).toHaveLength(1);
    expect(h.lines.some((l) => l.message === "polling works again")).toBe(true);
    expect(readListenerStatus(home.paths)).toMatchObject({ conflict: false, last_error: null });
  });

  test("stopping kills a working agent and fails what is queued, so they can be replayed", async () => {
    const h = harness({ spawn: (req) => new Promise((resolve) => req.signal.addEventListener("abort", () => resolve({ code: null, stdout: "", stderr: "", timedOut: false, aborted: true }))) });
    const working = h.push(LOG_CHAT, "uno");
    const queued = h.push(LOG_CHAT, "dos");
    await waitFor(() => statusOf(working.message_id) === "working" && statusOf(queued.message_id) === "queued", "one working, one queued");
    await h.stop();
    expect(readMessages(home.paths).map((m) => [m.status, m.error])).toEqual([
      ["failed", "the runner stopped while the agent was working"],
      ["failed", `the runner stopped before answering it (replay it with agent-tasks chat replay ${queued.message_id})`],
    ]);
    expect(h.spawns).toHaveLength(1);
    // The killed one is told; the one that never started only gets 😢.
    expect(reactions(working.message_id)).toEqual(["👀", "😢"]);
    expect(callsFor("sendMessage", working.message_id)).toHaveLength(1);
    expect(reactions(queued.message_id)).toEqual(["👀", "😢"]);
    expect(callsFor("sendMessage", queued.message_id)).toEqual([]);
  });

  test("messages a killed runner left queued or working are marked failed on start", async () => {
    const at = new Date().toISOString();
    recordMessage(home.paths, newMessage({ channel: "log", chat_id: LOG_CHAT, message_id: 5, status: "working", received_at: at, text: "a medias" }));
    const h = harness();
    await waitFor(() => readListenerStatus(home.paths)?.bot_username, "the listener connected");
    await h.stop();
    expect(readMessages(home.paths)[0]).toMatchObject({ status: "failed", error: "the runner stopped before answering it" });
    expect(h.lines[0]).toMatchObject({ channel: "log", level: "error", message: "message 5 was left working by the last runner; marked failed (replay it with agent-tasks chat replay 5)" });
  });

  test("a session claude no longer has: the message opens a new conversation instead", async () => {
    const at = new Date().toISOString();
    writeConversations(home.paths, { log: { session_id: "gone-session", started_at: at, last_at: at, messages: 4 } });
    const h = harness({ spawn: async (req) => (req.argv.includes("--resume") ? { code: 1, stdout: "", stderr: "No conversation found with session ID: gone-session", timedOut: false, aborted: false } : done(claudeJson("nuevo", "sess-new"))) });
    const msg = h.push(LOG_CHAT, "hola");
    const record = await waitFor(settledMsg(msg.message_id), "the answer");
    await h.stop();
    expect(record).toMatchObject({ status: "answered", session_id: "sess-new", new_conversation: true });
    expect(promptOf(h.spawns[1]!)).toContain("New conversation");
    expect(readConversations(home.paths).log).toMatchObject({ session_id: "sess-new", messages: 1 });
  });

  test("Telegram failing to take the answer: the answer is kept, and the failure says where", async () => {
    const h = harness({ spawn: async () => done(claudeJson("Hecho: <b>x</b>")) });
    fake.failRepliesTo = nextMessageId;
    const msg = h.push(LOG_CHAT, "hazlo");
    const record = await waitFor(settledMsg(msg.message_id), "the failure");
    await h.stop();
    expect(record).toMatchObject({ status: "failed", answer: "Hecho: <b>x</b>", session_id: "sess-1" });
    expect(record.error).toBe("the agent answered, but sending it failed (Telegram refused sendMessage: Internal Server Error); the answer is in agent-tasks chat status --json");
    expect(readConversations(home.paths).log?.session_id).toBe("sess-1");
  });

  test("a reply to a run's report says which run; an image is downloaded and named", async () => {
    recordSent(home.paths, { at: new Date().toISOString(), channel: "log", chat_id: LOG_CHAT, message_id: 9000, run_ref: "demo/20261117T080000Z", by: "send" });
    fake.file("photo-big", "photos/file_1.png", new Uint8Array([1, 2, 3]));
    const h = harness();
    const msg = h.push(LOG_CHAT, "", { text: undefined, caption: "¿qué es esto?", photo: [{ file_id: "photo-small" }, { file_id: "photo-big" }], reply_to_message: { message_id: 9000, chat: { id: LOG_CHAT }, from: { id: 1, is_bot: true }, text: "Weekly report" } });
    const record = await waitFor(settledMsg(msg.message_id), "the answer");
    await h.stop();
    expect(record.reply_to).toEqual({ message_id: 9000, from_bot: true, run_ref: "demo/20261117T080000Z", text: "Weekly report" });
    expect(record.image).toBe(join(home.paths.stateDir, "chat", "inbox", `log_m1001_${msg.message_id}.png`));
    expect(readFileSync(record.image!)).toEqual(Buffer.from([1, 2, 3]));
    const prompt = promptOf(h.spawns[0]!);
    expect(prompt).toContain("(They are replying to your earlier answer, posted by the agent-tasks run demo/20261117T080000Z:\n«Weekly report»)");
    expect(prompt).toContain(`¿qué es esto?\n\n(They attached an image, saved at ${record.image}.`);
  });

  test("a failure: 😢 and “No pude responder” in the chat, failed on disk", async () => {
    const h = harness({ spawn: async () => done(claudeJson("API Error: overloaded", "sess-x", true)) });
    const msg = h.push(LOG_CHAT, "hola");
    const record = await waitFor(settledMsg(msg.message_id), "the failure");
    await h.stop();
    expect(record).toMatchObject({ status: "failed", error: "the agent failed: API Error: overloaded" });
    expect(reactions(msg.message_id)).toEqual(["👀", "😢"]);
    expect(callsFor("sendMessage", msg.message_id).map((c) => c.params.text)).toEqual(["⚠️ No pude responder: <code>the agent failed: API Error: overloaded</code>"]);
    expect(readConversations(home.paths)).toEqual({});
    expect(h.lines.find((l) => l.level === "error")?.message).toBe(`message ${msg.message_id} failed: the agent failed: API Error: overloaded`);
  });

  test("output that isn't claude's JSON fails with the end of stderr", async () => {
    const h = harness({ spawn: async () => ({ code: 127, stdout: "", stderr: "claude: command not found", timedOut: false, aborted: false }) });
    const msg = h.push(LOG_CHAT, "hola");
    expect((await waitFor(settledMsg(msg.message_id), "the failure")).error).toBe("the agent exited with 127: claude: command not found");
    await h.stop();
  });

  test("409 Conflict: one warning, backs off a minute, recovers", async () => {
    fake.conflict = true;
    const h = harness();
    await waitFor(() => h.sleeps.length >= 3, "a few back-offs");
    expect(readListenerStatus(home.paths)).toMatchObject({ conflict: true, last_error: expect.stringContaining("409 Conflict") });
    fake.conflict = false;
    const msg = h.push(LOG_CHAT, "hola");
    await waitFor(settledMsg(msg.message_id), "the answer after the conflict");
    await h.stop();
    expect(new Set(h.sleeps)).toEqual(new Set([CONFLICT_BACKOFF_MS]));
    expect(h.lines.filter((l) => l.message.includes("409"))).toHaveLength(1);
    expect(h.lines.some((l) => l.message === "polling works again")).toBe(true);
    expect(readListenerStatus(home.paths)).toMatchObject({ conflict: false, last_error: null });
  });

  test("stopping kills a working agent and fails what is queued, so they can be replayed", async () => {
    const h = harness({ spawn: (req) => new Promise((resolve) => req.signal.addEventListener("abort", () => resolve({ code: null, stdout: "", stderr: "", timedOut: false, aborted: true }))) });
    const working = h.push(LOG_CHAT, "uno");
    const queued = h.push(LOG_CHAT, "dos");
    await waitFor(() => statusOf(working.message_id) === "working" && statusOf(queued.message_id) === "queued", "one working, one queued");
    await h.stop();
    expect(readMessages(home.paths).map((m) => [m.status, m.error])).toEqual([
      ["failed", "the runner stopped while the agent was working"],
      ["failed", `the runner stopped before answering it (replay it with agent-tasks chat replay ${queued.message_id})`],
    ]);
    expect(h.spawns).toHaveLength(1);
    // The killed one is told; the one that never started only gets 😢.
    expect(reactions(working.message_id)).toEqual(["👀", "😢"]);
    expect(callsFor("sendMessage", working.message_id)).toHaveLength(1);
    expect(reactions(queued.message_id)).toEqual(["👀", "😢"]);
    expect(callsFor("sendMessage", queued.message_id)).toEqual([]);
  });

  test("messages a killed runner left queued or working are marked failed on start", async () => {
    const at = new Date().toISOString();
    recordMessage(home.paths, newMessage({ channel: "log", chat_id: LOG_CHAT, message_id: 5, status: "working", received_at: at, text: "a medias" }));
    const h = harness();
    await waitFor(() => readListenerStatus(home.paths)?.bot_username, "the listener connected");
    await h.stop();
    expect(readMessages(home.paths)[0]).toMatchObject({ status: "failed", error: "the runner stopped before answering it" });
    expect(h.lines[0]).toMatchObject({ channel: "log", level: "error", message: "message 5 was left working by the last runner; marked failed (replay it with agent-tasks chat replay 5)" });
  });

  test("a session claude no longer has: the message opens a new conversation instead", async () => {
    const at = new Date().toISOString();
    writeConversations(home.paths, { log: { session_id: "gone-session", started_at: at, last_at: at, messages: 4 } });
    const h = harness({ spawn: async (req) => (req.argv.includes("--resume") ? { code: 1, stdout: "", stderr: "No conversation found with session ID: gone-session", timedOut: false, aborted: false } : done(claudeJson("nuevo", "sess-new"))) });
    const msg = h.push(LOG_CHAT, "hola");
    const record = await waitFor(settledMsg(msg.message_id), "the answer");
    await h.stop();
    expect(record).toMatchObject({ status: "answered", session_id: "sess-new", new_conversation: true });
    expect(promptOf(h.spawns[1]!)).toContain("New conversation");
    expect(readConversations(home.paths).log).toMatchObject({ session_id: "sess-new", messages: 1 });
  });

  test("Telegram failing to take the answer: the answer is kept, and the failure says where", async () => {
    fake.rejectHtmlContaining = "Hola";
    const h = harness({ spawn: async () => done(claudeJson("Hola <b>x</b>")) });
    // Plain text is refused too: make the fallback fail by stopping the server mid-way is overkill;
    // instead the HTML fallback succeeds, so check that path, then a hard failure below.
    const ok = h.push(LOG_CHAT, "uno");
    expect(await waitFor(settledMsg(ok.message_id), "the answer")).toMatchObject({ status: "answered" });
    expect(callsFor("sendMessage", ok.message_id).map((c) => [c.params.parse_mode ?? "plain", c.params.text])).toEqual([["HTML", "Hola <b>x</b>"], ["plain", "Hola x"]]);
    await h.stop();
  });
});

describe("in the runner", () => {
  async function runFor(opts: { once?: boolean; config?: Record<string, unknown> }, until: () => boolean): Promise<string> {
    home.writeConfig({ timezone: "UTC", notifiers: [], telegram: TELEGRAM, ...opts.config });
    const controller = new AbortController();
    let text = "";
    const stdout = { write: (t: string) => void (text += t), isTTY: false };
    const ctx = (now: Date) => createContext({ now, json: false, env: home.env, cwd: home.root, stdout, stderr: stdout, commands });
    const finished = runRunner(ctx(new Date()), { every: "5m", once: opts.once ?? false, quiet: false }, {
      now: () => new Date(),
      sleep: async (ms, signal) => {
        await waitFor(() => until() || signal.aborted, "the condition", 10_000).catch(() => {});
        controller.abort();
      },
      context: ctx,
      signal: controller.signal,
      stdout,
      pid: process.pid,
      tick: (c) => ({ at: c.now.toISOString(), mode: "runner", events: [], errors: [] }),
      notifierDeps: { env: home.env, platform: "linux", exec: (argv) => ({ argv, code: 0, stdout: "", stderr: "" }) },
      chat: { pollTimeoutSec: 1, workdir: home.root, spawn: async () => done(claudeJson("¡Hecho!")) },
    });
    await finished;
    return text;
  }

  test("listens beside the loop; its lines go to the screen and runner.log", async () => {
    const msg = fake.push({ message_id: 77, chat: { id: LOG_CHAT }, from: { id: OWNER }, text: "¿estás?" });
    const out = await runFor({}, () => statusOf(msg.message_id) === "answered");
    expect(out).toContain("✉ chat · listening as @fake_bot on log (FalClaude), important (Falcode Important)");
    expect(out).toContain('✉ chat log · message 77 received: "¿estás?"');
    expect(out).toMatch(/✉ chat log · message 77 answered in \d+s/);
    const log = readFileSync(runnerLogPath(home.paths), "utf8");
    expect(log).toContain('✉ chat log · message 77 received: "¿estás?"');
    expect(readListenerStatus(home.paths)?.stopped_at).not.toBeNull();
  });

  test("not with --once, nor with telegram.listen false, nor without owner_id (a warning)", async () => {
    await runFor({ once: true }, () => true);
    await runFor({ config: { telegram: { ...TELEGRAM, listen: false } } }, () => true);
    expect(readListenerStatus(home.paths)).toBeNull();
    const { owner_id: _, ...noOwner } = TELEGRAM;
    const out = await runFor({ config: { telegram: noOwner } }, () => true);
    expect(out).toContain("⚠ telegram.owner_id is not set: not listening for chat messages");
    expect(fake.calls.filter((c) => c.method === "getUpdates")).toEqual([]);
  });
});

describe("agent-tasks chat", () => {
  beforeEach(() => home.writeConfig({ timezone: "UTC", telegram: TELEGRAM }));

  test("status: no listener, conversations, recent messages; --json", async () => {
    const now = new Date();
    writeConversations(home.paths, { important: { session_id: "sess-9", started_at: new Date(now.getTime() - 20 * MIN).toISOString(), last_at: new Date(now.getTime() - 5 * MIN).toISOString(), messages: 3 } });
    const h = harness();
    const msg = h.push(IMPORTANT_CHAT, "una pregunta larga que no cabe entera en la vista previa del log");
    await waitFor(settledMsg(msg.message_id), "the answer");
    await h.stop();

    const r = await runCli(["chat", "status"], home);
    expect(r.code).toBe(1); // the listener stopped
    expect(r.stdout).toContain("✕ No chat listener is running.");
    expect(r.stdout).toMatch(/important \(Falcode Important\)\s+open since .* · 4 messages · closes in 4\dm if idle · session sess-1/);
    expect(r.stdout).toMatch(/log \(FalClaude\)\s+none \(the next message opens one\)/);
    expect(r.stdout).toMatch(new RegExp(`important  #${msg.message_id}  answered in \\d+s  "una pregunta larga que no cabe entera e…"`));

    const json = (await runCli(["chat", "status", "--json"], home)).json();
    expect(json.alive).toBe(false);
    expect(json.listener).toMatchObject({ bot_username: "fake_bot", alive: false });
    expect(json.conversations.find((c: any) => c.channel === "important")).toMatchObject({ open: true, session_id: "sess-1", messages: 4 });
    expect(json.messages.at(-1)).toMatchObject({ message_id: msg.message_id, status: "answered" });
  });

  test("close: one channel or all; the next message opens a new conversation", async () => {
    const at = new Date().toISOString();
    writeConversations(home.paths, { important: { session_id: "s1", started_at: at, last_at: at, messages: 2 }, log: { session_id: "s2", started_at: at, last_at: at, messages: 1 } });
    let r = await runCli(["chat", "close", "--channel", "important"], home);
    expect(r.stdout).toBe("Closed the conversation of important (2 messages, session s1).\n");
    expect(Object.keys(readConversations(home.paths))).toEqual(["log"]);
    r = await runCli(["chat", "close", "--channel", "important"], home);
    expect(r.stdout).toBe("No open conversation in important.\n");
    r = await runCli(["chat", "close", "--json"], home);
    expect(r.json().closed).toEqual([{ channel: "log", session_id: "s2", started_at: at, messages: 1 }]);
    expect(readConversations(home.paths)).toEqual({});
    expect((await runCli(["chat", "close", "--channel", "nope"], home)).stderr).toContain('unknown channel "nope"');
  });

  test("replay: forwards to read the message, deletes the copy, answers it with a fake claude", async () => {
    const bin = join(home.root, "bin");
    mkdirSync(bin, { recursive: true });
    const claude = join(bin, "fake-claude");
    writeFileSync(claude, `#!/bin/sh\nprintf '%s' '${claudeJson("Repetido", "sess-r")}'\n`);
    chmodSync(claude, 0o755);
    home.writeConfig({ timezone: "UTC", telegram: TELEGRAM, agent: claude });
    const original = fake.push({ message_id: 555, chat: { id: IMPORTANT_CHAT }, from: { id: OWNER }, text: "otra vez" });

    const r = await runCli(["chat", "replay", "555", "--channel", "important"], home);
    expect(r.stderr).toMatch(/^✉ message 555 opens a new conversation\n✉ message 555 answered in \d+s\n$/);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("Answered message 555 in important.\n");
    const forward = callsFor("forwardMessage")[0]!.params;
    expect(forward).toMatchObject({ chat_id: IMPORTANT_CHAT, from_chat_id: IMPORTANT_CHAT, message_id: original.message_id });
    expect(callsFor("deleteMessage")).toHaveLength(1);
    expect(callsFor("sendMessage", 555).map((c) => c.params.text)).toEqual(["Repetido"]);
    expect(readMessages(home.paths).at(-1)).toMatchObject({ message_id: 555, replay: true, status: "answered", session_id: "sess-r", text: "otra vez" });
    expect(readConversations(home.paths).important?.session_id).toBe("sess-r");

    const missing = await runCli(["chat", "replay", "999"], home);
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toContain("could not read message 999");
    expect(existsSync(join(home.paths.stateDir, "chat", "conversations.json"))).toBe(true);
  });
});

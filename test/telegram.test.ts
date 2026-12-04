import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { commands } from "../src/commands/index.ts";
import { configErrors, type LoadedConfig, resolveFor } from "../src/config.ts";
import { createContext } from "../src/context.ts";
import { newRun } from "../src/execution.ts";
import { dispatchNotifications, type NotifierDeps } from "../src/notifiers/index.ts";
import { claimRun } from "../src/store.ts";
import { chunks, loadToken, TelegramBot, readSent, stripHtml, telegramErrors, TELEGRAM_LIMIT } from "../src/telegram/index.ts";
import { makeSetup } from "./client-setup.ts";
import { makeTask, makeTempHome, runCli, type TempHome } from "./helpers.ts";
import { type FakeTelegram, startFakeTelegram } from "./telegram-fake.ts";

const TOKEN = "123:secret-token";
const TELEGRAM = {
  token: { env: "TG_TOKEN" },
  owner_id: 42,
  channels: { log: { chat_id: -1001, label: "FalClaude" }, important: { chat_id: -1002, label: "Falcode Important" } },
  default_channel: "log",
};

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

const sendCalls = () => fake.calls.filter((c) => c.method === "sendMessage");

describe("config", () => {
  test("a valid section passes", () => {
    expect(telegramErrors(TELEGRAM)).toEqual([]);
    expect(telegramErrors({ ...TELEGRAM, token: { pass: "telegram/agent-tasks-bot" } })).toEqual([]);
    expect(configErrors({ telegram: TELEGRAM, defaults: { channel: "important" }, profiles: [{ match: "~/x/**", channel: "log" }] })).toEqual([]);
  });

  test("each problem has its path", () => {
    expect(telegramErrors({ token: "abc", channels: {}, default_channel: "log" })).toEqual([
      'telegram.token: must be { "pass": "<pass entry>" } or { "env": "<VARIABLE>" }',
      'telegram.channels: must name at least one chat, e.g. { "log": { "chat_id": -1001234567890 } }',
    ]);
    expect(telegramErrors({ ...TELEGRAM, token: { env: "not a var" } })).toEqual(["telegram.token.env: must be an environment variable name"]);
    expect(telegramErrors({ ...TELEGRAM, default_channel: "nope" })).toEqual(['telegram.default_channel: unknown channel "nope" (known: important, log)']);
    expect(telegramErrors({ ...TELEGRAM, channels: { Log: { chat_id: "x" } }, default_channel: "Log" })).toEqual([
      'telegram.channels.Log: must be a channel name: lowercase letters, digits, _ and -, starting with a letter (got "Log")',
      "telegram.channels.Log.chat_id: must be a Telegram chat id (an integer)",
    ]);
  });

  test("channels used elsewhere must exist", () => {
    expect(configErrors({ telegram: TELEGRAM, defaults: { channel: "nope" }, profiles: [{ match: "~/x/**", channel: "other" }] })).toEqual([
      'profiles[0].channel: unknown channel "other" (known: important, log)',
      'defaults.channel: unknown channel "nope" (known: important, log)',
    ]);
    expect(configErrors({ defaults: { channel: "log" } })).toEqual(["defaults.channel: channel \"log\" needs a `telegram` section in the config"]);
    expect(configErrors({ telegram: TELEGRAM, notifiers: [{ type: "telegram", events: ["failed"], channel: "nope" }] })).toEqual(['notifiers[0].channel: unknown channel "nope" (known: important, log)']);
    expect(configErrors({ notifiers: [{ type: "telegram", events: ["failed"] }] })).toEqual(["notifiers[0]: needs a `telegram` section in the config (the bot token and its channels)"]);
  });

  test("a client has no telegram section: the hub sends, and resolves its channels", () => {
    expect(configErrors({ machine: "mac", hub: { ssh: "hub" }, telegram: TELEGRAM })).toEqual(["telegram: only the hub talks to Telegram (it holds the token); a client (with `hub`) must not set it"]);
    expect(configErrors({ machine: "mac", hub: { ssh: "hub" }, defaults: { channel: "log" } })).toEqual([]);
  });
});

describe("token", () => {
  test("from the environment or the first line of pass, never in an error", () => {
    const run = (stdout: string, code = 0) => () => ({ argv: [], code, stdout, stderr: code ? "gpg: decryption failed" : "" });
    expect(loadToken({ env: "TG_TOKEN" }, { TG_TOKEN: ` ${TOKEN}\n` }, run(""))).toBe(TOKEN);
    expect(() => loadToken({ env: "TG_TOKEN" }, {}, run(""))).toThrow("$TG_TOKEN is empty");
    expect(loadToken({ pass: "telegram/bot" }, {}, run(`${TOKEN}\nlogin: bot\n`))).toBe(TOKEN);
    let message = "";
    try {
      loadToken({ pass: "telegram/bot" }, {}, run(`${TOKEN}\n`, 2));
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe("could not read the Telegram token from pass entry telegram/bot (pass exited with 2: gpg: decryption failed)");
  });
});

describe("api client", () => {
  test("a network error never quotes the URL (it holds the token)", async () => {
    const bot = new TelegramBot(TOKEN, { fetch: (async (url: string) => {
      throw new Error(`Unable to connect: ${url}`);
    }) as unknown as typeof fetch });
    const err = await bot.sendMessage(1, "x").catch((e: Error) => e);
    expect((err as Error).message).toBe("the Telegram API call sendMessage failed (network)");
  });
});

describe("text", () => {
  test("chunks split at paragraph, then line breaks, under the limit", () => {
    expect(chunks("short")).toEqual(["short"]);
    const para = "a".repeat(3000);
    expect(chunks(`${para}\n\n${para}`)).toEqual([para, para]);
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i} ${"x".repeat(60)}`).join("\n");
    const parts = chunks(lines);
    expect(parts.length).toBe(2);
    expect(parts.every((p) => p.length <= TELEGRAM_LIMIT)).toBe(true);
    expect(parts.join("\n")).toBe(lines);
    expect(chunks("b".repeat(9000)).map((p) => p.length)).toEqual([4000, 4000, 1000]);
  });

  test("with html, a cut never splits a tag or an entity", () => {
    const text = `${"a".repeat(3998)}<b>bold</b>`;
    expect(chunks(text, 4000, { html: true })).toEqual(["a".repeat(3998), "<b>bold</b>"]);
    const entity = `${"a".repeat(3997)}&amp;b`;
    expect(chunks(entity, 4000, { html: true })).toEqual(["a".repeat(3997), "&amp;b"]);
  });

  test("stripHtml drops tags and unescapes", () => {
    expect(stripHtml("<b>a &amp; b</b> &lt;x&gt;")).toBe("a & b <x>");
  });
});

describe("resolution", () => {
  const loaded = (config: Record<string, unknown>): LoadedConfig => ({ file: "", dir: "/", exists: true, config, env: { HOME: "/home/u" } });
  test("task > profile > defaults.channel > telegram.default_channel", () => {
    const config = { telegram: TELEGRAM, profiles: [{ match: "/p/**", channel: "important" }] };
    expect(resolveFor({ cwd: "/x" }, loaded({})).channel).toBeNull();
    const fromDefault = resolveFor({ cwd: "/x" }, loaded(config));
    expect([fromDefault.channel, fromDefault.sources.channel]).toEqual(["log", { layer: "config", detail: "telegram.default_channel" }]);
    expect(resolveFor({ cwd: "/x" }, loaded({ ...config, defaults: { channel: "important" } })).sources.channel).toEqual({ layer: "config", detail: "defaults" });
    expect(resolveFor({ cwd: "/p/q" }, loaded(config)).channel).toBe("important");
    expect(resolveFor({ cwd: "/p/q", channel: "log" }, loaded(config)).sources.channel).toEqual({ layer: "task" });
  });
});

describe("agent-tasks send", () => {
  beforeEach(() => home.writeConfig({ telegram: TELEGRAM }));

  test("sends to the default channel and records the message", async () => {
    const r = await runCli(["send", "hello", "there", "--json"], home);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ channel: "log", chat_id: -1001, message_ids: [100], plain_fallback: false });
    expect(fake.calls).toEqual([{ token: TOKEN, method: "sendMessage", params: { chat_id: -1001, text: "hello there", link_preview_options: { is_disabled: true } } }]);
    expect(readSent(home.paths)).toEqual([{ at: expect.any(String), channel: "log", chat_id: -1001, message_id: 100, run_ref: null, by: "send" }]);
  });

  test("--channel, --html and --reply-to", async () => {
    const r = await runCli(["send", "--channel", "important", "--html", "--reply-to", "7", "<b>hi</b>"], home);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("Sent to important (Falcode Important): message 100.\n");
    expect(sendCalls()[0]!.params).toMatchObject({ chat_id: -1002, text: "<b>hi</b>", parse_mode: "HTML", reply_parameters: { message_id: 7, allow_sending_without_reply: true } });
  });

  test("HTML Telegram can't parse goes again as plain text, with a warning", async () => {
    fake.rejectHtmlContaining = "<foo>";
    const r = await runCli(["send", "--html", "<foo>x &amp; y</foo>"], home);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("sent as plain text");
    expect(sendCalls().map((c) => [c.params.parse_mode, c.params.text])).toEqual([
      ["HTML", "<foo>x &amp; y</foo>"],
      [undefined, "x & y"],
    ]);
  });

  test("long text goes in several messages; only the first is a reply", async () => {
    const para = "p".repeat(3000);
    const r = await runCli(["send", "--reply-to", "5", "--json", `${para}\n\n${para}`], home);
    expect(r.json().message_ids).toEqual([100, 101]);
    expect(sendCalls().map((c) => c.params.reply_parameters?.message_id ?? null)).toEqual([5, null]);
    expect(readSent(home.paths).map((m) => m.message_id)).toEqual([100, 101]);
  });

  test("from a run: the task's channel, and the run is recorded", async () => {
    home.writeTask(makeTask({ id: "demo", channel: "important" }));
    home.env.AGENT_TASKS_RUN = "demo/20261117T080000Z";
    const r = await runCli(["send", "--json", "done"], home);
    expect(r.json().channel).toBe("important");
    expect(readSent(home.paths)[0]).toMatchObject({ channel: "important", chat_id: -1002, run_ref: "demo/20261117T080000Z" });
    const other = await runCli(["send", "--channel", "log", "--json", "done"], home);
    expect(other.json().channel).toBe("log");
  });

  test("a task's channel no longer in the config falls back to the default, with a warning", async () => {
    home.writeTask(makeTask({ id: "demo", channel: "gone" }));
    home.env.AGENT_TASKS_RUN = "demo/20261117T080000Z";
    const r = await runCli(["send", "--json", "done"], home);
    expect(r.json().channel).toBe("log");
    expect(r.stderr).toContain('task demo\'s channel "gone" is not in telegram.channels; sending to "log"');
  });

  test("a message that went out but could not be recorded is a warning, not a failure", async () => {
    writeFileSync(join(home.dataDir, "state"), "not a folder");
    const r = await runCli(["send", "--json", "x"], home);
    expect(r.code).toBe(0);
    expect(r.json().message_ids).toEqual([100]);
    expect(r.stderr).toContain("sent, but not recorded");
  });

  test("errors: unknown channel, bad --reply-to, Telegram refusing, no telegram section; the token is never shown", async () => {
    const unknown = await runCli(["send", "--channel", "nope", "x", "--json"], home);
    expect([unknown.code, unknown.json().error.code]).toEqual([1, "unknown_channel"]);
    expect((await runCli(["send", "--reply-to", "abc", "x"], home)).code).toBe(2);
    expect(fake.calls).toEqual([]);

    home.env.AGENT_TASKS_TELEGRAM_API = `${fake.url}/nowhere`;
    const refused = await runCli(["send", "x"], home);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("Telegram refused sendMessage: Not Found");
    for (const r of [unknown, refused]) expect(r.stdout + r.stderr).not.toContain(TOKEN);

    home.writeConfig({});
    const none = await runCli(["send", "x", "--json"], home);
    expect(none.json().error.code).toBe("telegram_not_configured");
  });
});

describe("task channel", () => {
  test("add and edit take --channel, checked against telegram.channels", async () => {
    home.writeConfig({ telegram: TELEGRAM });
    const base = ["add", "--title", "Demo", "--cron", "0 9 * * 1", "--instructions", "x", "--cwd", home.root, "--json"];
    const added = await runCli([...base, "--channel", "important"], home);
    expect(added.code).toBe(0);
    expect(added.json().task.channel).toBe("important");
    const bad = await runCli(["edit", "demo", "--channel", "nope", "--json"], home);
    expect(bad.json().error).toMatchObject({ code: "unknown_channel" });
    const cleared = await runCli(["edit", "demo", "--channel", "", "--json"], home);
    expect(cleared.json().task.channel).toBeNull();
    const show = await runCli(["show", "demo"], home);
    expect(show.stdout).toMatch(/Channel\s+log/);
    const resolved = await runCli(["config", "resolve", "demo", "--json"], home);
    expect(resolved.json()).toMatchObject({ values: { channel: "log" }, sources: { channel: { layer: "config", detail: "telegram.default_channel" } } });
  });
});

describe("telegram notifier", () => {
  test("sends title and message to its channel, and records the run", async () => {
    home.writeConfig({ timezone: "UTC", telegram: TELEGRAM, notifiers: [{ type: "telegram", events: ["failed"], channel: "important" }] });
    home.writeTask(makeTask({ id: "demo", title: "Demo <task>" }));
    const run = newRun("demo", new Date("2026-11-17T08:00:00Z"), "UTC", "schedule", "failed", null, { event: "claimed" }, "2026-11-17T08:00:00Z");
    run.events.push({ at: "2026-11-17T08:01:00Z", event: "failed", attempt: 1 });
    claimRun(home.paths, run);
    const ctx = createContext({ now: new Date("2026-11-17T08:05:00Z"), json: false, env: home.env, cwd: home.root, stdout: { write() {} }, stderr: { write() {} }, commands });
    const deps: NotifierDeps = { env: home.env, platform: "linux", exec: () => ({ argv: [], code: 1, stdout: "", stderr: "" }), telegram: { env: home.env, exec: () => ({ argv: [], code: 1, stdout: "", stderr: "" }), apiBase: fake.url } };
    const result = await dispatchNotifications(ctx, [{ type: "failed", run_ref: "demo/20261117T080000Z", task_id: "demo", attempt: 1, reason: "exited_without_report" }], deps);
    expect(result.warnings).toEqual([]);
    expect(sendCalls().map((c) => c.params)).toEqual([{ chat_id: -1002, text: "<b>Demo &lt;task&gt; failed</b>\nexited_without_report", parse_mode: "HTML", link_preview_options: { is_disabled: true } }]);
    expect(readSent(home.paths)[0]).toMatchObject({ channel: "important", run_ref: "demo/20261117T080000Z", by: "notifier", at: "2026-11-17T08:05:00.000Z" });
  });
});

describe("client mode", () => {
  test("send is forwarded to the hub with its text on stdin and the run", async () => {
    const s = makeSetup();
    try {
      const hosts = join(s.sshDir, "hosts.json");
      s.hub.writeConfig({ ...(await import("./client-setup.ts")).HUB_CONFIG, telegram: TELEGRAM });
      const map = JSON.parse(await Bun.file(hosts).text());
      Object.assign(map.hub, { TG_TOKEN: TOKEN, AGENT_TASKS_TELEGRAM_API: fake.url });
      writeFileSync(hosts, JSON.stringify(map));
      s.hub.writeTask(makeTask({ id: "demo", machine: "wsl", cwd: s.hub.root }));
      s.client.env.AGENT_TASKS_RUN = "demo/20261117T080000Z";
      const r = await s.cli("send", "--html", "--json", "from", "the", "client");
      expect(r.stderr).toBe("");
      expect(r.json()).toMatchObject({ channel: "log", message_ids: [100] });
      expect(s.sshCalls()[0]).toMatchObject({ stdin: "from the client", line: expect.stringMatching(/^AGENT_TASKS_RUN=demo\/20261117T080000Z ~\/\.local\/bin\/agent-tasks .* send --html$/) });
      expect(readSent(s.hub.paths)[0]).toMatchObject({ run_ref: "demo/20261117T080000Z" });
    } finally {
      s.client.cleanup();
      s.hub.cleanup();
    }
  });
});

describe("api errors", () => {
  test("a group that became a supergroup: the error says its new chat id", async () => {
    const fetchImpl = (async () =>
      Response.json({ ok: false, error_code: 400, description: "Bad Request: group chat was upgraded to a supergroup chat", parameters: { migrate_to_chat_id: -1006079053536 } }, { status: 400 })) as unknown as typeof fetch;
    const bot = new TelegramBot("123:secret", { fetch: fetchImpl });
    const err = await bot.sendMessage(-5398106399, "hola").catch((e: Error) => e);
    expect((err as Error).message).toBe("Telegram refused sendMessage: Bad Request: group chat was upgraded to a supergroup chat (its new chat id is -1006079053536: update telegram.channels)");
    expect((err as Error).message).not.toContain("secret");
  });
});

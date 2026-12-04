import type { ScrollBoxRenderable } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import { type Accessor, createEffect, createMemo, For, on, Show } from "solid-js";
import { agentEnv, chatWorkdir } from "../../../chat/agent.ts";
import { type ChatMessage, isOpen } from "../../../chat/state.ts";
import { tildify } from "../../../paths.ts";
import { displayTimezone } from "../../../task-info.ts";
import type { Segment } from "../../components/cells.ts";
import { FilterBar, useFilter } from "../../components/filter-bar.tsx";
import { Line } from "../../components/line.tsx";
import { useListNavigation } from "../../components/list-navigation.ts";
import { type ListSection, SectionList } from "../../components/section-list.tsx";
import { type App, useApp } from "../../context.ts";
import { keyHint } from "../../keymap/config.ts";
import { useViewKeys } from "../../keymap/layer.ts";
import type { TabDef, ViewDef, ViewProps } from "../types.ts";
import { CHAT_KEYS, CHAT_MESSAGE_KEYS } from "./keys.ts";
import {
  type ChatSnapshot,
  EMPTY_CHAT,
  type MessagesCache,
  channelLines,
  channelNames,
  channelRows,
  chatBadge,
  chipSegments,
  closeArgs,
  findByKey,
  htmlToMarkdown,
  htmlToText,
  keyOfRow,
  listenerLines,
  messageCells,
  messageFacts,
  messageKey,
  nextChannel,
  readChat,
  REPLAYABLE,
  replayArgs,
  resumeArgv,
  rowKey,
  runExists,
  sessionOf,
  shortSession,
  visibleMessages,
} from "./model.ts";

// The Telegram chat the runner answers (doc/roadmap/chat.md), read from the
// files its listener writes in state/chat/: the listener (alive, bot, last
// poll, last error), each channel's conversation, and every message newest
// first (`f` cycles the channel, `/` filters the text). Enter opens a
// message in full. `r` replays one that got no answer, `c` closes its
// channel's conversation, `a` resumes its Claude session with the terminal
// handed over; all through the CLI (`agent-tasks chat …`) but the resume.

/** What was read, once per reload: shared by the tab, its badge (on every tab) and the message view. */
interface Read {
  version: number;
  snapshot: ChatSnapshot;
  /** Why state/chat/ could not be read (the previous snapshot is kept), or null. */
  error: string | null;
  messages: MessagesCache;
}

const reads = new WeakMap<App, Read>();

function chatRead(app: App): Read {
  const version = app.store.version();
  const previous = reads.get(app) ?? { version: -1, snapshot: EMPTY_CHAT, error: null, messages: { stamp: "", messages: [] } };
  if (previous.version === version) return previous;
  const ctx = app.store.ctx();
  let next: Read;
  try {
    next = { ...previous, version, snapshot: ctx ? readChat(ctx, previous.messages) : EMPTY_CHAT, error: null };
  } catch (err) {
    next = { ...previous, version, error: (err as Error).message };
  }
  reads.set(app, next);
  return next;
}

const chatSnapshot = (app: App): ChatSnapshot => chatRead(app).snapshot;

/** The actions on a message, shared by the tab (on the selected row) and the message view. */
function chatActions(app: App) {
  const { ui, actions, store } = app;
  const replay = (m: ChatMessage | null) => {
    if (!m) return;
    if (!REPLAYABLE.includes(m.status)) {
      actions.error(`only a failed or ignored message can be replayed (this one is ${m.status})`);
      return;
    }
    const doing = `replaying message ${m.message_id} in ${m.channel}`;
    ui.ask({
      title: `Answer message ${m.message_id} again?`,
      consequence: `The agent answers it now in ${m.channel}'s conversation, and the answer goes to Telegram.`,
      onYes: () => void actions.background(replayArgs(m), doing).then(({ code, first }) => actions.report(code, first, doing)),
    });
  };
  const close = (channel: string | null) => {
    if (!channel) {
      ui.toast(`no channel to close: select a message, or pick a channel with ${keyHint(app.config.keymap, "cycle_filter") ?? "cycle_filter"}`);
      return;
    }
    const conversation = chatSnapshot(app).conversations[channel];
    if (!isOpen(conversation, store.now())) {
      ui.toast(`${channel} has no open conversation`);
      return;
    }
    const doing = `closing the conversation of ${channel}`;
    ui.ask({
      title: `Close the conversation of ${channel}?`,
      consequence: `The next message there opens a new Claude session (${conversation.messages} ${conversation.messages === 1 ? "message" : "messages"} in this one). A turn in progress still gets its answer.`,
      onYes: () => void actions.background(closeArgs(channel), doing).then(({ code, first }) => actions.report(code, first, doing)),
    });
  };
  const resume = (m: ChatMessage | null) => {
    const ctx = store.ctx();
    if (!m || !ctx) return;
    const snapshot = chatSnapshot(app);
    const session = sessionOf(m, snapshot, store.now());
    if (!session) {
      actions.error("this message has no Claude session to resume (it was never answered, and its channel has no open conversation)");
      return;
    }
    // In the chat's folder (where `claude --resume` finds the session), with the environment the listener gives it.
    const workdir = chatWorkdir(ctx.env);
    const agent = ctx.resolveFor({ cwd: workdir }).agent;
    const go = () =>
      void actions.withTerminal(resumeArgv(agent, session), `resuming the chat session ${shortSession(session)} in ${tildify(workdir, ctx.env)}; exit it to go back to the dashboard.`, {
        cwd: workdir,
        env: agentEnv(ctx.env),
      });
    const busy = snapshot.messages.some((x) => x.channel === m.channel && x.status === "working");
    if (!busy) return go();
    ui.ask({
      title: `Resume the session of ${m.channel} now?`,
      consequence: "The listener is answering a message in this channel: both would write to the same session.",
      onYes: go,
    });
  };
  const copyId = (m: ChatMessage | null) => {
    if (!m) return;
    if (m.session_id) actions.copy(m.session_id, `session id ${shortSession(m.session_id)}`);
    else actions.copy(String(m.message_id), `message id ${m.message_id}`);
  };
  return { replay, close, resume, copyId };
}

const tzOf = (app: App) => {
  const ctx = app.store.ctx();
  return ctx ? displayTimezone(ctx) : "UTC";
};

// ---------------------------------------------------------------------------
// The tab
// ---------------------------------------------------------------------------

function Chat(props: ViewProps) {
  const app = useApp();
  const { store, ui, theme } = app;
  const dims = useTerminalDimensions();
  const read = createMemo(() => chatRead(app));
  const snapshot = () => read().snapshot;
  const text = useFilter("chat");
  const [channel, setChannel] = ui.viewState("chat:channel", "all");
  // A channel gone from the config and the messages: back to all of them.
  createEffect(() => {
    if (channel() !== "all" && !channelNames(snapshot()).includes(channel())) setChannel("all");
  });
  const all = () => snapshot().messages;
  const messages = createMemo(() => visibleMessages(all(), { channel: channel(), text: text.query() }));

  const statusLines = createMemo((): Segment[][] => {
    const s = snapshot();
    const error: Segment[][] = read().error ? [[{ text: `✕ could not read state/chat/: ${read().error}`, color: "red" }]] : [];
    const lines = [...error, ...listenerLines(s, tzOf(app), store.now())];
    if (s.state === "not_configured" && channelNames(s).length === 0) return lines;
    return [...lines, [{ text: "" }], ...channelLines(channelRows(s, store.now()), tzOf(app), store.now())];
  });

  const emptyText = () => {
    if (all().length === 0) {
      const state = snapshot().state;
      if (state === "alive") return "no messages yet: write to the bot in one of its chats";
      return state === "stopped" ? "no messages yet (start agent-tasks runner to answer them)" : "no messages";
    }
    const keys = [keyHint(app.config.keymap, "cycle_filter"), ...(text.query() !== "" ? ["<Esc>"] : [])].filter((k) => k !== null);
    return `no messages match these filters${keys.length > 0 ? ` (${keys.join(" / ")} to change them)` : ""}`;
  };
  const sections = createMemo((): ListSection[] => {
    const tz = tzOf(app);
    const now = store.now();
    return [{ id: "messages", title: "Messages", rows: messages().map((m) => ({ key: rowKey(m), cells: messageCells(m, tz, now) })), empty: emptyText() }];
  });
  const nav = useListNavigation("chat", sections);
  const selected = () => {
    const key = nav.selected();
    return key ? findByKey(messages(), keyOfRow(key)) : null;
  };
  /** A new filter starts at its first row. */
  const restart = () => {
    const first = messages()[0];
    nav.select(first ? rowKey(first) : null);
  };
  createEffect(on(text.query, restart, { defer: true }));

  const open = (key = nav.selected()) => {
    if (key) ui.push({ view: "chat_message", params: { key: keyOfRow(key) } });
  };
  const act = chatActions(app);

  useViewKeys(props.keys, {
    ...nav.handlers,
    open: () => open(),
    filter: () => text.open(),
    cycle_filter: () => {
      setChannel(nextChannel(channel(), channelNames(snapshot())));
      restart();
    },
    // Esc dismisses the messages first, then a kept filter.
    dismiss: () => (ui.toasts().length > 0 ? ui.dismiss() : text.clear()),
    copy: () => act.copyId(selected()),
    replay_message: () => act.replay(selected()),
    close_conversation: () => act.close(selected()?.channel ?? (channel() === "all" ? null : channel())),
    resume_session: () => act.resume(selected()),
  });

  return (
    <box flexDirection="column" flexGrow={1}>
      <box
        flexDirection="column"
        flexShrink={0}
        height={statusLines().length + 2}
        border
        borderStyle="rounded"
        borderColor={theme.border}
        title=" Telegram chat "
        titleAlignment="left"
        paddingLeft={1}
        paddingRight={1}
      >
        <For each={statusLines()}>{(segments) => <Line segments={segments} />}</For>
      </box>
      <box height={1} flexShrink={0} paddingLeft={2}>
        <Line segments={chipSegments({ channel: channel(), text: text.query() }, messages().length, all().length, keyHint(app.config.keymap, "cycle_filter") ?? "")} />
      </box>
      <FilterBar filter={text} />
      <box flexDirection="row" flexGrow={1}>
        <SectionList sections={sections()} selected={nav.selected()} width={dims().width} onSelect={nav.select} onOpen={open} />
      </box>
    </box>
  );
}

export const CHAT_TAB: TabDef = {
  title: "Chat",
  action: "tab_chat",
  keys: CHAT_KEYS,
  component: Chat,
  badge: (app) => chatBadge(chatSnapshot(app)),
};

// ---------------------------------------------------------------------------
// One message
// ---------------------------------------------------------------------------

function ChatMessageView(props: ViewProps) {
  const app = useApp();
  const { store, ui, theme, actions } = app;
  const key = () => props.params.key ?? "";
  const snapshot = createMemo(() => chatSnapshot(app));
  const message = createMemo(() => findByKey(snapshot().messages, key()));
  const replyRun = createMemo(() => {
    const ref = message()?.reply_to?.run_ref;
    const ctx = store.ctx();
    return ref && ctx && runExists(ctx, ref) ? ref : null;
  });
  let scroll: ScrollBoxRenderable | undefined;
  const act = chatActions(app);
  const halfPage = () => Math.max(1, Math.floor((scroll?.viewport.height ?? 20) / 2));
  const live = () => {
    const m = message();
    if (!m) ui.toast("this message is gone");
    return m;
  };

  useViewKeys(props.keys, {
    back: () => {
      // An error stays until dismissed, and <Esc> is back here: dismiss it first.
      if (ui.toasts().some((t) => t.error)) return ui.dismiss();
      ui.pop();
    },
    down: (n) => scroll?.scrollBy(n),
    up: (n) => scroll?.scrollBy(-n),
    first: () => scroll?.scrollTo(0),
    last: () => scroll?.scrollTo(scroll.scrollHeight),
    half_page_down: () => scroll?.scrollBy(halfPage()),
    half_page_up: () => scroll?.scrollBy(-halfPage()),
    replay_message: () => act.replay(live()),
    close_conversation: () => act.close(live()?.channel ?? null),
    resume_session: () => act.resume(live()),
    goto_run: () => {
      const m = live();
      if (!m) return;
      const ref = m.reply_to?.run_ref;
      if (!ref) return void ui.toast("this message does not reply to a run's message");
      if (!replyRun()) return void ui.toast(`run ${ref} is gone`);
      ui.push({ view: "run", params: { ref } });
    },
    copy: () => act.copyId(live()),
    copy_answer: () => {
      const answer = live()?.answer;
      if (!answer) return void ui.toast("this message has no answer to copy");
      actions.copy(htmlToText(answer), "answer");
    },
  });

  const heading = (title: string): Segment[] => [{ text: title, color: "bold" }];
  const facts = createMemo(() => {
    const m = message();
    if (!m) return [];
    return messageFacts(m, {
      tz: tzOf(app),
      now: store.now(),
      runExists: replyRun() !== null,
      channelLabel: snapshot().telegram?.channels[m.channel]?.label ?? null,
      openKey: keyHint(app.config.keymap, "goto_run") ?? "goto_run",
    });
  });

  return (
    <box flexDirection="column" flexGrow={1} paddingLeft={1}>
      <Show
        when={message()}
        fallback={
          <box flexDirection="column" paddingTop={1}>
            <Line segments={[{ text: `Message ${key()}`, color: "bold" }]} />
            <Line segments={[{ text: "This message is not in state/chat/messages.jsonl any more.", color: "red" }]} />
            <Line segments={[{ text: `${keyHint(app.config.keymap, "back") ?? "<Esc>"} back`, color: "dim" }]} />
          </box>
        }
      >
        {(m: Accessor<ChatMessage>) => (
          <scrollbox ref={scroll} flexGrow={1} scrollY scrollX={false} paddingRight={1}>
            <box flexShrink={0}>
              <Line segments={[{ text: `Message ${m().message_id}`, color: "bold" }, { text: ` · ${m().channel} · ${messageKey(m())}`, color: "dim" }]} />
            </box>
            <box flexShrink={0} marginTop={1} flexDirection="column">
              <For each={facts()}>{(line) => <Line segments={line} wrap />}</For>
            </box>
            <box flexShrink={0} marginTop={1} flexDirection="column">
              <Line segments={heading("Message")} />
              <Line segments={[{ text: m().text || (m().image ? "(only the image)" : "(no text)") }]} wrap />
            </box>
            <Show when={m().reply_to}>
              {(r: Accessor<NonNullable<ChatMessage["reply_to"]>>) => (
                <box flexShrink={0} marginTop={1} flexDirection="column">
                  <Line segments={heading(`Quoted message${r().run_ref ? ` (run ${r().run_ref})` : ""}`)} />
                  <box border={["left"]} borderColor={theme.border} paddingLeft={1} flexShrink={0}>
                    <Line segments={[{ text: r().text || "(no text)", color: "dim" }]} wrap />
                  </box>
                </box>
              )}
            </Show>
            <Show when={m().answer}>
              {(answer: Accessor<string>) => (
                <box flexShrink={0} marginTop={1} flexDirection="column">
                  <Line segments={heading("Answer")} />
                  <markdown content={htmlToMarkdown(answer())} syntaxStyle={theme.syntax} fg={theme.fg} bg={theme.bg} conceal flexShrink={0} />
                </box>
              )}
            </Show>
            <Show when={m().error}>
              {(error: Accessor<string>) => (
                <box flexShrink={0} marginTop={1} flexDirection="column">
                  <Line segments={heading("Error")} />
                  <Line segments={[{ text: error(), color: "red" }]} wrap />
                </box>
              )}
            </Show>
          </scrollbox>
        )}
      </Show>
    </box>
  );
}

/** One chat message, opened with `ui.push({ view: "chat_message", params: { key: "<chat_id>/<message_id>" } })`. */
export const CHAT_MESSAGE_VIEW: ViewDef = { keys: CHAT_MESSAGE_KEYS, component: ChatMessageView };

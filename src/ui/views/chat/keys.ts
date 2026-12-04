import type { ActionDefs } from "../../keymap/defs.ts";
import { GLOBAL_ACTIONS, GLOBAL_HINTS, LIST_ACTIONS, type ViewKeys } from "../../keymap/spec.ts";

/**
 * Actions only the Chat tab and a chat message have (name → description and
 * default keys). They also bind the generic `filter` (/), `cycle_filter` (f:
 * the channel here) and `copy` (y) of the other lists, so one tui.toml line
 * remaps them everywhere.
 */
export const CHAT_ACTIONS = {
  replay_message: { desc: "Answer the chat message again (agent-tasks chat replay; failed or ignored ones)", keys: ["r"] },
  close_conversation: { desc: "Close the channel's chat conversation (the next message opens a new one)", keys: ["c"] },
  resume_session: { desc: "Resume the chat's Claude session here (claude --resume; exit it to come back)", keys: ["a"] },
  goto_run: { desc: "Open the run the chat message replied to", keys: ["o"] },
  copy_answer: { desc: "Copy the chat message's answer", keys: ["Y"] },
} as const satisfies ActionDefs;

// `y` copy and `c` close are left out of the footer to keep it on one line at 100 columns; `?` lists them.
export const CHAT_KEYS: ViewKeys = {
  id: "chat",
  actions: [...GLOBAL_ACTIONS, ...LIST_ACTIONS, "filter", "cycle_filter", "copy", "replay_message", "close_conversation", "resume_session"],
  hints: [
    { actions: ["down", "up"], label: "move" },
    { actions: ["open"], label: "open" },
    { actions: ["filter"], label: "filter" },
    { actions: ["cycle_filter"], label: "channel" },
    { actions: ["replay_message"], label: "replay" },
    { actions: ["resume_session"], label: "resume" },
    ...GLOBAL_HINTS,
  ],
};

export const CHAT_MESSAGE_KEYS: ViewKeys = {
  id: "chat_message",
  actions: [
    // `q` and `<Esc>` go back here (q does not quit from a detail).
    ...GLOBAL_ACTIONS.filter((a) => a !== "quit" && a !== "dismiss"),
    "back",
    "down",
    "up",
    "first",
    "last",
    "half_page_down",
    "half_page_up",
    "replay_message",
    "close_conversation",
    "resume_session",
    "goto_run",
    "copy",
    "copy_answer",
  ],
  hints: [
    { actions: ["down", "up"], label: "scroll" },
    { actions: ["replay_message"], label: "replay" },
    { actions: ["resume_session"], label: "resume" },
    { actions: ["close_conversation"], label: "close" },
    { actions: ["goto_run"], label: "run" },
    { actions: ["back"], label: "back" },
    { actions: ["help"], label: "keys" },
  ],
};

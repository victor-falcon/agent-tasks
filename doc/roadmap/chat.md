# Chat: talking with Claude from Telegram

With a `telegram` section in the config (see [user-config.md](user-config.md)),
`agent-tasks runner` also answers your messages in the bot's chats: each
channel is a Claude Code conversation, only through Telegram. You ask, the
agent answers or does the work, you follow up. It replaces the old standalone
`telegram-listen` service.

## What it does

- **Listens on every channel** of `telegram.channels`, by long polling the
  bot (`getUpdates`, 50 s per poll, messages only). The next update to ask
  for is kept in `state/chat/offset`, so a restart does not answer anything
  twice.
- **Only the owner**: messages from `telegram.owner_id`, with text, or an
  image (a photo or an image sent as a file) with an optional caption.
  Anything else is skipped; a text or image from someone else, or from a
  chat that is no channel, is said once per sender or chat in runner.log, so
  a wrong `owner_id` or `chat_id` shows up. A message older than 30 minutes when first seen
  (sent while nothing listened) is acknowledged and recorded as `ignored`;
  `agent-tasks chat replay <message_id>` answers it if you still want it.
- **One conversation per channel.** The first message opens a headless
  Claude session (`claude -p --output-format json
  --dangerously-skip-permissions --append-system-prompt <system>`); each next
  message continues it with `--resume <session_id>`. After 45 minutes
  without a message the conversation closes, and the next message opens a
  new one (`agent-tasks chat close` closes it at once).
- **In order, one at a time per channel**; channels work in parallel.
- The agent is the config's `agent` (as resolved for the work folder: a
  profile matching it applies), so an alias or wrapper of `claude` works as
  long as it takes `claude -p`'s flags. It runs in `~/Projects` (or the home
  folder when there is none) with a 20-minute limit (then its whole process
  group is killed), and without
  `ANTHROPIC_API_KEY`, `CLAUDECODE` or `CLAUDE_CODE_*` in its environment
  (so it uses the subscription and does not think it runs inside another
  session). It runs with `--dangerously-skip-permissions`, like the old
  service: whatever you write in these chats, it can do on this machine. Only
  `owner_id`'s messages reach it, but text they quote (a reply) or show (an
  image) goes to it too.
- When `--resume` names a session Claude no longer has, the message opens a
  new conversation instead of failing.
- **What the agent is told**: it talks through Telegram, in the channel's
  chat (its `label`); answers in Spanish, short, in Telegram HTML only. The
  first turn of a conversation lists your tasks (`id: title (folder)`). A
  message that replies to another carries the quoted text, and "posted by the
  agent-tasks run <run_ref>" when the record of sent messages
  (`state/chat/sent.jsonl`) knows which run posted it. An image is saved in
  `state/chat/inbox/` and the agent is told to read it.
- **Feedback in the chat**: 👀 as soon as the message is received (also when
  it waits behind another one), "typing…" every
  5 s while the agent works, the answer as a reply (split in several messages
  when long; as plain text when Telegram refuses its HTML), then 👍. On a
  failure: 😢 and "⚠️ No pude responder: <code>…</code>". When the agent
  answered but Telegram refused the answer, the answer is kept in
  `messages.jsonl` (`chat status --json`), so nothing has to run twice. The answers are
  recorded in `sent.jsonl` (`by: "chat"`), so a reply to one is known to be a
  reply to the agent.

- **Groups.** In a group the bot only gets every message when it is an
  admin there or its privacy mode is off (@BotFather, `/setprivacy`, then
  remove and re-add it); otherwise only replies to it, mentions and
  commands reach it. Making the bot an admin of a basic group turns it into
  a supergroup with a **new chat id**: the listener follows it (Telegram's
  `migrate_to_chat_id` / `migrate_from_chat_id` service messages) until the
  runner restarts and logs an error with the id to put in
  `telegram.channels.<name>.chat_id`. Sending to the old id fails with an
  error that names the new one.

## Inside the runner

The listener starts with `agent-tasks runner` (not with `--once`) when the
config has a `telegram` section with an `owner_id`; `"listen": false` in the
section turns it off. It reads the config once: a change needs a restart.

It runs beside the tick loop and neither waits on the other: the poll and
the agent are asynchronous (`fetch`, `Bun.spawn`). Each received, answered
or failed message is one line on the runner's screen and in
`state/runner.log` (with at most a 40-character preview of the message;
never the token), and so in the dashboard's System tab:

```
10:04:12  ✉ chat important · message 812 received: "¿cómo fue el deploy de ayer?"
10:04:12  ✉ chat important · message 812 continues the conversation (6f1c2a9e)
10:04:55  ✉ chat important · message 812 answered in 43s
```

**Only one client can poll a bot.** When another one polls it (the old
`telegram-listen` service, or a second runner on another machine with the
same bot), Telegram answers 409 Conflict: the runner logs one warning and
tries again every minute, without spinning. Other errors (network, Telegram
down, the `pass` entry locked) back off from 10 s up to 5 minutes, one line
per distinct error.

**Stopping** (q, Ctrl-C, SIGTERM) aborts the poll at once and kills an agent
that is working (its process group: SIGTERM, then SIGKILL after 5 s). Its
message gets 😢 and "No pude responder"; messages still queued behind it only
get 😢. All are recorded as `failed` ("the runner stopped…"), so they can be
replayed. Stopping waits at most 15 s for those last Telegram calls. The
Claude session itself is kept: the next message resumes it. When the runner
dies without stopping (killed, the machine down), the next runner marks the
messages it left queued or working as `failed`, with a line saying so.

**Moving from `telegram-listen`**: stop the old service before starting a
runner with this section. Its offset, conversation and `threads.jsonl` are not
carried over: the first poll gets what Telegram still holds (older than 30
minutes is ignored), and replies to messages it sent are not traced to a run.

## State (`<data_dir>/state/chat/`)

Plain files, so the dashboard and `chat status` read them from another
process. The folder is created readable only by you (it holds your messages,
the answers and the images):

| File | What |
|---|---|
| `offset` | The next update to ask Telegram for |
| `listener.json` | The listener: `pid` (the runner's), `started_at`, `stopped_at`, `last_poll_at`, `last_error`, `last_error_at`, `conflict`, `bot_username`, `channels`. Alive when `stopped_at` is null and the pid exists. |
| `conversations.json` | Per channel: `session_id`, `started_at`, `last_at`, `messages`. Idle (closed) once `last_at` is 45 minutes old. |
| `messages.jsonl` | One line per change of a message: the first has every field, the next ones only what changed (status, timestamps, session, answer, error). Read it by applying each message's lines in order (`readMessages`). Statuses: `queued`, `working`, `answered`, `failed`, `ignored`. A replay starts a fresh record. |
| `sent.jsonl` | Every message the bot sent (shared with `agent-tasks send` and the notifiers) |
| `inbox/` | The images received |

## Commands

```sh
agent-tasks chat status                      # listener, conversations, recent messages (--json)
agent-tasks chat close --channel important   # the next message opens a new conversation
agent-tasks chat replay 812                  # answer a consumed message again
```

`chat replay` reads the message by forwarding it to the same chat and
deleting the copy at once (Telegram can't re-read a consumed update; what it
replied to is lost), then answers it in this process, as the listener would.
Without `--channel` it uses the channel the message was seen in, else
`telegram.default_channel`. On a client, the `chat` commands run on the hub.

The dashboard's **Chat** tab (`5`) shows the same as `chat status`, live,
with every message in full, and runs `chat replay` and `chat close` on the
selected message; `a` resumes a conversation's Claude session in the
dashboard's terminal (see [tui-v2.md](tui-v2.md)).

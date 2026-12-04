---
name: run-agent-task
description: Run one scheduled agent-tasks occurrence from start to finish. Use when started with "/run-agent-task <run_ref>" (the agent-tasks runner launches subagents this way); read the task, do it, and always report with agent-tasks finish.
argument-hint: <run_ref>
---

# Run a scheduled task

You were started by the agent-tasks runner to do one occurrence of a scheduled
task. `$ARGUMENTS` is its run ref (`<task-id>/<slot>`). You start with no other
context: everything you need is in what `agent-tasks task` prints.

1. Run `agent-tasks task $ARGUMENTS` and read all of it. Follow it exactly. The
   user instructions in it take priority over the defaults.
2. Do the work in the task's working directory (the `Working directory:` line).
   Stay within what the task asks for.
3. If you need a decision only a person can make, ask it and wait for the
   answer. Don't guess on anything that can't be undone. The runner shows you
   as blocked while you wait.
4. **Always** end with the finish command the task printed, also when the work
   failed or you could not start it:

   ```sh
   agent-tasks finish $ARGUMENTS --status succeeded --summary "<what you did, where the result is>" [--output-file <file>]
   agent-tasks finish $ARGUMENTS --status failed --summary "<what failed and why>"
   ```

   `succeeded` only when the task's done criteria are met. The summary is one
   or two sentences a person reads later, and may be sent to them as a
   notification (cut at 300 characters): lead with the result; put long output in a file and pass
   it with `--output-file`. `finish` saves the result and closes this session,
   so run it last. If it says the session was kept open (`keep_open`), the
   person may come back to it to talk about the result: stay available and
   answer them. If `agent-tasks task` itself fails, still run `finish` with
   `--status failed` and the error as the summary.

Rules:

- Never read or edit the agent-tasks data folder (`tasks/`, `runs/`, `state/`)
  by hand. Only use the `agent-tasks` CLI. The data may live on another
  machine (the hub): `task` and `finish` reach it by themselves, and
  `--output-file` is read on this machine and sent along.
- Don't start other agents or schedule new tasks unless the task says so.
- Credentials: read only the ones the task names, the way it says (usually
  a keychain or `pass` entry, read inline in the command that needs it).
  Never print a secret, write it to a file, commit it, or put it in the
  summary or the output file. If it's missing or the store refuses (a locked
  keychain or GPG key), finish as `failed` naming the missing item; don't
  hunt for it elsewhere. If the service needs the person (an expired bank
  consent, a 2FA code, a browser login), don't try to get around it: do what
  the task says for that case, or ask and wait, telling them exactly what to
  do (e.g. the URL to open).

## Messages to the person (Telegram)

When the task asks you to send the person a message, a report or a summary
(on Telegram, "to my phone", "send me…"), use `agent-tasks send`. It goes to
the task's channel by default, and a reply to it is traced back to this run:

```sh
agent-tasks send <<'EOF'
Deploy done: 3 services updated, no errors.
EOF
agent-tasks send --html "<b>Weekly report</b>: 2 open issues, see <code>report.md</code>"
```

- `--html` uses Telegram HTML: only `<b>`, `<i>`, `<code>`, `<pre>` and
  `<a href="…">`; escape `&`, `<` and `>` in the text as `&amp;`, `&lt;`,
  `&gt;`. If Telegram rejects it, it is sent as plain text (a warning says so).
- Always give the text, as arguments or a heredoc as above: with neither,
  `send` waits for stdin.
- `--channel <name>` only when the task names another channel.
- Never call the Telegram API yourself or read the bot token: `send` does it.
- `send` is not `finish`: still end with `finish`.

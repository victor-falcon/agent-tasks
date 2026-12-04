// A fake Telegram Bot API on localhost: records every call and answers like
// Telegram does. Tests point agent-tasks at it with $AGENT_TASKS_TELEGRAM_API.
// It also serves updates (`push` a message, the listener's `getUpdates` gets
// it), files (`getFile` and the download URL) and forwards.

export interface FakeCall {
  token: string;
  method: string;
  params: Record<string, any>;
}

export interface FakeTelegram {
  url: string;
  calls: FakeCall[];
  /** Messages sent with `parse_mode: HTML` whose text contains this are refused as bad HTML. */
  rejectHtmlContaining: string | null;
  /** `getUpdates` answers 409 Conflict (another client polls the bot) while set. */
  conflict: boolean;
  /** `sendMessage` replying to this message id fails (Telegram down for the answer). */
  failRepliesTo: number | null;
  /** Queues an incoming message as an update; returns the message (with its chat and date filled in). */
  push(message: Record<string, any>): Record<string, any>;
  /** Adds a file `getFile` and the download URL serve. */
  file(fileId: string, path: string, bytes: Uint8Array): void;
  stop(): void;
}

export function startFakeTelegram(): FakeTelegram {
  let nextId = 100;
  let nextUpdate = 1;
  const updates: { update_id: number; message: Record<string, any> }[] = [];
  /** Every message the fake knows (pushed or sent), by `chat/id`, for forwards. */
  const messages = new Map<string, Record<string, any>>();
  const files = new Map<string, { path: string; bytes: Uint8Array }>();
  const fake: FakeTelegram = {
    url: "",
    calls: [],
    rejectHtmlContaining: null,
    conflict: false,
    failRepliesTo: null,
    push(message) {
      const full: Record<string, any> = { date: Math.floor(Date.now() / 1000), ...message };
      messages.set(`${full.chat.id}/${full.message_id}`, full);
      updates.push({ update_id: nextUpdate++, message: full });
      return full;
    },
    file(fileId, path, bytes) {
      files.set(fileId, { path, bytes });
    },
    stop: () => server.stop(true),
  };
  const ok = (result: unknown) => Response.json({ ok: true, result });
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const download = path.match(/^\/file\/bot[^/]+\/(.+)$/);
      if (download) {
        const file = [...files.values()].find((f) => f.path === download[1]);
        return file ? new Response(file.bytes) : new Response("Not Found", { status: 404 });
      }
      const match = path.match(/^\/bot([^/]+)\/(\w+)$/);
      if (!match) return Response.json({ ok: false, error_code: 404, description: "Not Found" }, { status: 404 });
      const params = (await req.json()) as Record<string, any>;
      const method = match[2]!;
      fake.calls.push({ token: match[1]!, method, params });
      switch (method) {
        case "getMe":
          return ok({ id: 1, is_bot: true, username: "fake_bot" });
        case "getUpdates": {
          if (fake.conflict) return Response.json({ ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request" }, { status: 409 });
          const offset = params.offset ?? 0;
          const pending = () => updates.filter((u) => u.update_id >= offset);
          // A short long poll: wait a little for a message, like Telegram (but never 50s in a test).
          const deadline = Date.now() + Math.min(Number(params.timeout ?? 0) * 1000, 200);
          while (pending().length === 0 && Date.now() < deadline) await Bun.sleep(10);
          return ok(pending());
        }
        case "getFile": {
          const file = files.get(params.file_id);
          return file ? ok({ file_id: params.file_id, file_path: file.path }) : Response.json({ ok: false, error_code: 400, description: "Bad Request: invalid file_id" }, { status: 400 });
        }
        case "forwardMessage": {
          const original = messages.get(`${params.from_chat_id}/${params.message_id}`);
          if (!original) return Response.json({ ok: false, error_code: 400, description: "Bad Request: message to forward not found" }, { status: 400 });
          const { reply_to_message: _, ...rest } = original;
          return ok({ ...rest, message_id: nextId++, chat: { id: params.chat_id }, forward_origin: { type: "user" }, forward_date: original.date });
        }
        case "sendMessage": {
          if (fake.failRepliesTo !== null && params.reply_parameters?.message_id === fake.failRepliesTo) {
            return Response.json({ ok: false, error_code: 500, description: "Internal Server Error" }, { status: 500 });
          }
          if (params.parse_mode === "HTML" && fake.rejectHtmlContaining !== null && String(params.text).includes(fake.rejectHtmlContaining)) {
            return Response.json({ ok: false, error_code: 400, description: "Bad Request: can't parse entities: Unsupported start tag \"foo\" at byte offset 0" }, { status: 400 });
          }
          const sent = { message_id: nextId++, chat: { id: params.chat_id }, from: { id: 1, is_bot: true }, date: 0, text: params.text };
          messages.set(`${params.chat_id}/${sent.message_id}`, sent);
          return ok(sent);
        }
        default:
          return ok(true);
      }
    },
  });
  fake.url = `http://127.0.0.1:${server.port}`;
  return fake;
}

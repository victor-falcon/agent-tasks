// A fake Telegram Bot API on localhost: records every call and answers like
// Telegram does. Tests point agent-tasks at it with $AGENT_TASKS_TELEGRAM_API.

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
  stop(): void;
}

export function startFakeTelegram(): FakeTelegram {
  let nextId = 100;
  const fake: FakeTelegram = {
    url: "",
    calls: [],
    rejectHtmlContaining: null,
    stop: () => server.stop(true),
  };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const match = new URL(req.url).pathname.match(/^\/bot([^/]+)\/(\w+)$/);
      if (!match) return Response.json({ ok: false, error_code: 404, description: "Not Found" }, { status: 404 });
      const params = (await req.json()) as Record<string, any>;
      fake.calls.push({ token: match[1]!, method: match[2]!, params });
      if (match[2] !== "sendMessage") return Response.json({ ok: true, result: true });
      if (params.parse_mode === "HTML" && fake.rejectHtmlContaining !== null && String(params.text).includes(fake.rejectHtmlContaining)) {
        return Response.json({ ok: false, error_code: 400, description: "Bad Request: can't parse entities: Unsupported start tag \"foo\" at byte offset 0" }, { status: 400 });
      }
      return Response.json({ ok: true, result: { message_id: nextId++, chat: { id: params.chat_id }, date: 0, text: params.text } });
    },
  });
  fake.url = `http://127.0.0.1:${server.port}`;
  return fake;
}

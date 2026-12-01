import { chunkText, sleep, type Channel, type ChannelContext } from "./types.js";

/** Telegram bot over long polling. Needs no public address: the bot asks Telegram for new messages. */
export class TelegramChannel implements Channel {
  readonly name = "telegram";
  state = "stopped";
  private abort = new AbortController();
  private loop?: Promise<void>;
  private me = { id: 0, username: "" };

  constructor(private ctx: ChannelContext) {}

  private get cfg() {
    return this.ctx.config().channels.telegram;
  }

  private async api<T = any>(method: string, body: Record<string, unknown>, timeoutMs = 15000): Promise<T> {
    const token = this.ctx.secret(this.cfg.token_secret || "telegram_bot_token");
    if (!token) throw new FatalChannelError("no bot token. Run: openhermes secret set telegram_bot_token");
    const res = await fetch(`${this.cfg.api_base.replace(/\/+$/, "")}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(timeoutMs)]),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string; parameters?: { retry_after?: number } };
    if (!res.ok || !data.ok) {
      if (res.status === 401 || res.status === 404) throw new FatalChannelError("Telegram rejected the bot token");
      const err = new Error(`Telegram ${method} failed (${res.status}): ${data.description ?? "no details"}`) as Error & { retryAfter?: number };
      err.retryAfter = data.parameters?.retry_after;
      throw err;
    }
    return data.result as T;
  }

  async start(): Promise<void> {
    this.state = "connecting";
    this.loop = this.poll();
  }

  private async poll(): Promise<void> {
    let offset = 0;
    let backoff = 1000;
    while (!this.abort.signal.aborted) {
      try {
        if (!this.me.id) {
          this.me = await this.api("getMe", {});
          this.state = "connected";
          this.ctx.log("info", `Telegram connected as @${this.me.username}`);
        }
        const updates = await this.api<any[]>("getUpdates", { offset, timeout: 25, allowed_updates: ["message"] }, 40000);
        backoff = 1000;
        for (const u of updates) {
          offset = Math.max(offset, u.update_id + 1);
          this.handle(u.message);
        }
      } catch (err) {
        if (this.abort.signal.aborted) break;
        if (err instanceof FatalChannelError) {
          this.state = err.message;
          this.ctx.log("error", `Telegram stopped: ${err.message}`);
          return;
        }
        this.state = "reconnecting";
        this.ctx.log("warn", `${(err as Error).message}. Retrying in ${Math.round(backoff / 1000)}s`);
        await sleep(backoff, this.abort.signal);
        backoff = Math.min(backoff * 2, 30000);
      }
    }
    this.state = "stopped";
  }

  private handle(msg: any): void {
    // a photo or file with a caption: the caption is the message
    const body: unknown = msg?.text ?? msg?.caption;
    if (typeof body !== "string" || !body || !msg.from || msg.from.is_bot) return;
    const isGroup = msg.chat.type !== "private";
    const { text, mentioned } = takeMentions(body, this.me.username, msg.text !== undefined ? msg.entities : msg.caption_entities);
    this.ctx.onMessage({
      channel: this.name,
      peer: String(msg.chat.id),
      sender: String(msg.from.id),
      senderName: [msg.from.first_name, msg.from.last_name].filter(Boolean).join(" ") || msg.from.username || String(msg.from.id),
      text,
      isGroup,
      mentioned: mentioned || msg.reply_to_message?.from?.id === this.me.id,
    });
  }

  async send(peer: string, text: string): Promise<void> {
    for (const part of chunkText(text, 4000)) {
      try {
        await this.api("sendMessage", { chat_id: peer, text: part });
      } catch (err) {
        const wait = (err as { retryAfter?: number }).retryAfter;
        if (wait === undefined || wait > 60) throw err;
        await sleep(wait * 1000, this.abort.signal);
        await this.api("sendMessage", { chat_id: peer, text: part });
      }
    }
  }

  async typing(peer: string): Promise<void> {
    await this.api("sendChatAction", { chat_id: peer, action: "typing" }).catch(() => {});
  }

  async stop(): Promise<void> {
    this.abort.abort();
    await this.loop;
  }
}

export class FatalChannelError extends Error {}

/**
 * Finds the mentions of the bot in a message and removes them from its text: "@name", and the
 * "@name" that a group command addressed to the bot ends with ("/status@name" becomes "/status").
 * Telegram marks these in the message's entities. When the entities show none for this bot (or
 * there are none), the text is searched instead, where @name counts only as a whole word, so a
 * message for @name_backup is not taken as one for @name.
 */
export function takeMentions(text: string, username: string, entities?: unknown): { text: string; mentioned: boolean } {
  if (!username) return { text: text.trim(), mentioned: false };
  const tag = `@${username}`.toLowerCase();
  let ranges: [number, number][] = [];
  for (const e of Array.isArray(entities) ? entities : []) {
    if (typeof e?.offset !== "number" || typeof e?.length !== "number") continue;
    const end = e.offset + e.length;
    const part = text.slice(e.offset, end).toLowerCase();
    if (e.type === "mention" && part === tag) ranges.push([e.offset, end]);
    else if (e.type === "bot_command" && part.length > tag.length && part.endsWith(tag)) ranges.push([end - tag.length, end]);
  }
  if (!ranges.length) {
    // a letter, digit or _ just before or after means it is part of another word, except a /command
    const word = "[\\p{L}\\p{N}_]";
    const re = new RegExp(`(?:(?<!${word})|(?<=/${word}+))${escapeRegExp(tag)}(?!${word})`, "giu");
    ranges = [...text.matchAll(re)].map((m) => [m.index, m.index + m[0].length]);
  }
  let rest = text;
  for (const [from, to] of ranges.sort((a, b) => b[0] - a[0])) {
    const before = rest.slice(0, from);
    let after = rest.slice(to);
    // no double space where a mention was, and no "," or ":" left from "@name, do this"
    if (!before.trim()) after = after.replace(/^[,:]/, "");
    if (/(^|\s)$/.test(before)) after = after.replace(/^[ \t]+/, "");
    rest = before + after;
  }
  return { text: rest.trim(), mentioned: ranges.length > 0 };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

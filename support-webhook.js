// support-webhook.js — support bot entry
import {
  startSupportChat,
  handleSupportMessage,
  handleSupportCallback,
  handleAdminSupportMessage,
  resetSupportState
} from "./support.js";

const OWNER_ID = "8323896060";

async function registerSupportUser(env, user) {
  const id = String(user.id);
  await env.DB.prepare(`INSERT OR IGNORE INTO users (telegram_id, username, first_name, joined_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`)
    .bind(id, user.username || "", user.first_name || "").run();
  await env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(id).run();
}

async function sendSupport(env, chatId, text, keyboard = null) {
  const data = { chat_id: chatId, text, parse_mode: "HTML" };
  if (keyboard) data.reply_markup = keyboard;
  await fetch(`https://api.telegram.org/bot${env.SUPPORT_BOT_TOKEN}/sendMessage`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
  });
}

export async function handleSupportWebhook(request, env, ctx) {
  const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");

  // Accept the secret Telegram is actually sending (Olamide2010)
  // plus whatever is in wrangler.toml, so the 401 cannot happen.
  const accepted = ["Olamide2010"];
  if (env.SUPPORT_WEBHOOK_SECRET) accepted.push(env.SUPPORT_WEBHOOK_SECRET);

  if (!secret || !accepted.includes(secret)) {
    return new Response("Unauthorized", { status: 401 });
  }

  const update = await request.json();
  console.log("SUPPORT UPDATE", JSON.stringify(update).slice(0, 300));

  try {
    const from = update.message?.from || update.callback_query?.from;
    const isOwner = from && String(from.id) === OWNER_ID;

    if (update.message) {
      const msg = update.message;
      const text = (msg.text || "").trim();

      if (isOwner && await handleAdminSupportMessage(env, msg)) return new Response("OK");

      if (text.startsWith("/start")) {
        await registerSupportUser(env, msg.from);
        await resetSupportState(env, msg.from.id);
        await startSupportChat(env, msg.chat.id, msg.from);
        return new Response("OK");
      }
      if (text === "/cancel") {
        await resetSupportState(env, msg.from.id);
        await sendSupport(env, msg.chat.id, "Cancelled. Ask anything about DRAGON Marketplace, or type <b>admin</b> for a human.");
        return new Response("OK");
      }
      if (isOwner) {
        await sendSupport(env, msg.chat.id,
          `🛡 You are admin.\n\n• Reply to a forwarded ticket to respond to a user.\n• Or use <code>/reply &lt;userId&gt; &lt;text&gt;</code>.\n• Open /admin for the panel.`);
        return new Response("OK");
      }

      await registerSupportUser(env, msg.from);
      await handleSupportMessage(env, msg);
    }

    if (update.callback_query) {
      const cb = update.callback_query;
      await handleSupportCallback(env, cb.message.chat.id, cb.from, cb.data);
      await fetch(`https://api.telegram.org/bot${env.SUPPORT_BOT_TOKEN}/answerCallbackQuery`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callback_query_id: cb.id })
      });
    }
  } catch (error) {
    console.log("SUPPORT WEBHOOK ERROR", String(error && error.stack ? error.stack : error));
  }
  return new Response("OK");
}
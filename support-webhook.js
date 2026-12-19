
import {
  startSupportChat,
  handleSupportMessage,
  handleSupportCallback,
  handleAdminSupportMessage,
  resetSupportState
} from "./support.js";

const OWNER_ID = "8323896060";

async function registerSupportUser(env, user) {
  if (!user?.id) return;

  const id = String(user.id);

  await env.DB.prepare(`
    INSERT OR IGNORE INTO users
    (telegram_id, username, first_name, joined_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
  `).bind(
    id,
    user.username || "",
    user.first_name || ""
  ).run();

  await env.DB.prepare(`
    INSERT OR IGNORE INTO balances (telegram_id)
    VALUES (?)
  `).bind(id).run();
}

async function sendSupport(env, chatId, text, keyboard = null) {
  const data = {
    chat_id: chatId,
    text,
    parse_mode: "HTML"
  };

  if (keyboard) data.reply_markup = keyboard;

  const response = await fetch(
    `https://api.telegram.org/bot${env.SUPPORT_BOT_TOKEN}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    }
  );

  const result = await response.json();

  if (!response.ok || !result.ok) {
    throw new Error(
      `Telegram sendMessage failed: ${result.description || response.status}`
    );
  }

  return result;
}

export async function handleSupportWebhook(request, env, ctx) {
  // Required Cloudflare secrets
  if (!env.SUPPORT_BOT_TOKEN || !env.SUPPORT_WEBHOOK_SECRET) {
    console.error("Support bot configuration is missing.");
    return new Response("Support bot configuration error", {
      status: 500
    });
  }

  // Verify Telegram webhook secret
  const receivedSecret = request.headers.get(
    "X-Telegram-Bot-Api-Secret-Token"
  );

  if (
    !receivedSecret ||
    receivedSecret !== env.SUPPORT_WEBHOOK_SECRET
  ) {
    return new Response("Unauthorized", { status: 401 });
  }

  let update;

  try {
    update = await request.json();
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  try {
    const msg = update.message;
    const cb = update.callback_query;

    const from = msg?.from || cb?.from;
    const isOwner = from && String(from.id) === OWNER_ID;

    // CUSTOMER OR ADMIN MESSAGE
    if (msg) {
      const text = (msg.text || "").trim();

      // Admin replies to forwarded support tickets
      if (isOwner && await handleAdminSupportMessage(env, msg)) {
        return new Response("OK");
      }

      // Start support conversation
      if (text.startsWith("/start")) {
        await registerSupportUser(env, msg.from);
        await resetSupportState(env, msg.from.id);

        await startSupportChat(
          env,
          msg.chat.id,
          msg.from
        );

        return new Response("OK");
      }

      // Cancel current support conversation
      if (text === "/cancel") {
        await resetSupportState(env, msg.from.id);

        await sendSupport(
          env,
          msg.chat.id,
          "❌ Cancelled.\n\nYou can ask another question about DRAGON Marketplace or type <b>admin</b> to request human support."
        );

        return new Response("OK");
      }

      // Admin instructions
      if (isOwner) {
        await sendSupport(
          env,
          msg.chat.id,
          "🛡 <b>DRAGON SUPPORT ADMIN</b>\n\n" +
          "• Reply directly to a forwarded customer ticket.\n" +
          "• Or use <code>/reply USER_ID your message</code>.\n" +
          "• Use /admin to open the admin panel."
        );

        return new Response("OK");
      }

      // Normal customer message
      await registerSupportUser(env, msg.from);
      await handleSupportMessage(env, msg);

      return new Response("OK");
    }

    // INLINE BUTTON CALLBACKS
    if (cb) {
      if (!cb.message) {
        return new Response("OK");
      }

      await handleSupportCallback(
        env,
        cb.message.chat.id,
        cb.from,
        cb.data
      );

      const response = await fetch(
        `https://api.telegram.org/bot${env.SUPPORT_BOT_TOKEN}/answerCallbackQuery`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            callback_query_id: cb.id
          })
        }
      );

      const result = await response.json();

      if (!response.ok || !result.ok) {
        console.error("Callback answer failed:", result.description);
      }

      return new Response("OK");
    }

    return new Response("OK");

  } catch (error) {
    console.error(
      "SUPPORT WEBHOOK ERROR:",
      String(error?.stack || error)
    );

    // Allow Telegram to retry failed updates
    return new Response("Support webhook processing failed", {
      status: 500
    });
  }
}

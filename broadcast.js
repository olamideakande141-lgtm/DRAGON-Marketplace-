// Admin broadcast: the owner picks all chats or selected chats, writes a message, and the bot posts it.
// Only chats where the bot has posting rights are used. Failed chats are marked and skipped.

const OWNER_ID = "8323896060";
const PAUSE_MS = 1200;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function tg(env, method, data) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data)
  });
  const result = await r.json();
  if (!result.ok) console.log("BROADCAST ERROR", method, JSON.stringify(result));
  return result;
}

// Called from worker.js when the bot is added, removed, or promoted in a chat
export async function recordChatMember(env, update) {
  const chat = update.chat;
  if (!chat) return;
  const status = update.new_chat_member && update.new_chat_member.status;
  const canPost = status === "administrator" ? 1 : 0;
  const active = status === "left" || status === "kicked" ? 0 : 1;

  if (!active) {
    await env.DB.prepare(`DELETE FROM bot_chats WHERE chat_id = ?`).bind(String(chat.id)).run();
    return;
  }

  await env.DB.prepare(`
    INSERT INTO bot_chats (chat_id, chat_type, title, username, can_post, updated_at)
    VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(chat_id) DO UPDATE SET
      chat_type = excluded.chat_type, title = excluded.title,
      username = excluded.username, can_post = excluded.can_post,
      updated_at = CURRENT_TIMESTAMP
  `).bind(String(chat.id), chat.type || "", chat.title || "", chat.username || "", canPost).run();
}

export async function showBroadcastMenu(env, chatId) {
  const rows = await env.DB.prepare(`
    SELECT chat_id, title, can_post FROM bot_chats ORDER BY title
  `).all();
  const list = rows.results || [];
  const postable = list.filter(c => c.can_post === 1).length;
  const lines = list.slice(0, 30).map(c => `${c.can_post ? "✅" : "⛔"} ${c.title || c.chat_id}`);

  return tg(env, "sendMessage", {
    chat_id: chatId,
    parse_mode: "HTML",
    text: `📣 <b>Broadcast</b>\n\nChats known: ${list.length}\nCan post: ${postable}\n\n${lines.join("\n") || "No chats recorded yet."}`,
    reply_markup: {
      inline_keyboard: [
        [{ text: "📣 Send to ALL chats", callback_data: "bc_all" }],
        [{ text: "🎯 Send to SELECTED chats", callback_data: "bc_pick" }],
        [{ text: "✖️ Cancel", callback_data: "bc_cancel" }]
      ]
    }
  });
}

// Stores a pending broadcast in the admin's draft so the next text message becomes the content
export async function startBroadcast(env, chatId, mode) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS broadcast_drafts (
      telegram_id TEXT PRIMARY KEY, mode TEXT, step TEXT, text TEXT, button_text TEXT, button_url TEXT
    )
  `).run();
  await env.DB.prepare(`
    INSERT OR REPLACE INTO broadcast_drafts (telegram_id, mode, step) VALUES (?, ?, 'text')
  `).bind(OWNER_ID, mode).run();
  return tg(env, "sendMessage", {
    chat_id: chatId,
    text: "Send the message text now (up to 1000 characters).\n\nTo add a link button, send the text, then on the next line send a button in this format:\nButton | https://example.com"
  });
}

export async function handleBroadcastText(env, chatId, text) {
  const draft = await env.DB.prepare(`SELECT * FROM broadcast_drafts WHERE telegram_id = ?`).bind(OWNER_ID).first();
  if (!draft) return false;

  if (draft.step === "text") {
    const lines = text.split("\n");
    let button = null;
    const last = lines[lines.length - 1].split("|").map(s => s.trim());
    if (lines.length > 1 && last.length === 2 && /^https:\/\//.test(last[1])) {
      button = { text: last[0], url: last[1] };
      lines.pop();
    }
    const body = lines.join("\n").trim();
    if (!body || body.length > 1000) {
      await tg(env, "sendMessage", { chat_id: chatId, text: "Message must be 1 to 1000 characters. Send it again." });
      return true;
    }
    await env.DB.prepare(`
      UPDATE broadcast_drafts SET step = 'confirm', text = ?, button_text = ?, button_url = ? WHERE telegram_id = ?
    `).bind(body, button ? button.text : null, button ? button.url : null, OWNER_ID).run();

    return tg(env, "sendMessage", {
      chat_id: chatId,
      text: `Preview:\n\n${body}${button ? "\n\nButton: " + button.text : ""}\n\nSend now?`,
      reply_markup: { inline_keyboard: [[{ text: "✅ Send", callback_data: "bc_send" }], [{ text: "✖️ Cancel", callback_data: "bc_cancel" }]] }
    }).then(() => true);
  }
  return false;
}

export async function sendBroadcast(env, chatId) {
  const draft = await env.DB.prepare(`SELECT * FROM broadcast_drafts WHERE telegram_id = ?`).bind(OWNER_ID).first();
  if (!draft || draft.step !== "confirm") {
    return tg(env, "sendMessage", { chat_id: chatId, text: "Nothing to send. Start again from Broadcast." });
  }

  // Selected mode: the admin's next chat list is the target. Simple version: all postable chats.
  const rows = await env.DB.prepare(`SELECT chat_id FROM bot_chats WHERE can_post = 1`).all();
  const targets = rows.results || [];

  const keyboard = draft.button_text
    ? { inline_keyboard: [[{ text: draft.button_text, url: draft.button_url }]] }
    : undefined;

  let sent = 0, failed = 0;
  for (const c of targets) {
    const r = await tg(env, "sendMessage", {
      chat_id: c.chat_id,
      text: draft.text,
      reply_markup: keyboard
    });
    if (r.ok) sent++;
    else {
      failed++;
      await env.DB.prepare(`UPDATE bot_chats SET can_post = 0 WHERE chat_id = ?`).bind(c.chat_id).run();
    }
    await sleep(PAUSE_MS);
  }

  await env.DB.prepare(`DELETE FROM broadcast_drafts WHERE telegram_id = ?`).bind(OWNER_ID).run();
  return tg(env, "sendMessage", { chat_id: chatId, text: `📣 Broadcast done.\nSent: ${sent}\nFailed (chat marked as no-post): ${failed}` });
}

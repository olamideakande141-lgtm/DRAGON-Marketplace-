const OWNER_ID = "8323896060";
const PAUSE_MS = 100; // about 10 messages per second, under Telegram's limit
const PROGRESS_EVERY = 50;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const esc = v => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function tg(env, method, data) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
  });
  return r.json();
}

// Called from webhook when bot is added/removed from chats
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

// 1. Start the broadcast menu
export async function showBroadcastMenu(env, chatId) {
  await env.DB.prepare(`DELETE FROM broadcast_drafts WHERE telegram_id = ?`).bind(OWNER_ID).run();
  await env.DB.prepare(`INSERT INTO broadcast_drafts (telegram_id, step) VALUES (?, 'target')`).bind(OWNER_ID).run();

  return tg(env, "sendMessage", {
    chat_id: chatId,
    parse_mode: "HTML",
    text: "📣 <b>Broadcast System</b>\n\nWhere do you want to send this message?",
    reply_markup: {
      inline_keyboard: [
        [{ text: "👥 All Bot Users", callback_data: "bc_target_users" }],
        [{ text: "📢 All Channels/Groups", callback_data: "bc_target_chats" }],
        [{ text: "🎯 Specific Channel/Group", callback_data: "bc_target_specific_chat" }],
        [{ text: "✖️ Cancel", callback_data: "bc_cancel" }]
      ]
    }
  });
}

// 2. Handle Target Selection
export async function handleBroadcastCallback(env, chatId, data) {
  const draft = await env.DB.prepare(`SELECT * FROM broadcast_drafts WHERE telegram_id = ?`).bind(OWNER_ID).first();
  if (!draft) return false;

  if (data === "bc_cancel") {
    await env.DB.prepare(`DELETE FROM broadcast_drafts WHERE telegram_id = ?`).bind(OWNER_ID).run();
    await tg(env, "sendMessage", { chat_id: chatId, text: "Broadcast cancelled." });
    return true;
  }

  if (data === "bc_target_users" || data === "bc_target_chats") {
    const type = data === "bc_target_users" ? "users" : "chats";
    await env.DB.prepare(`UPDATE broadcast_drafts SET target_type = ?, step = 'content' WHERE telegram_id = ?`).bind(type, OWNER_ID).run();
    await tg(env, "sendMessage", {
      chat_id: chatId, parse_mode: "HTML",
      text: `✅ Target set.\n\nNow send me the message.\nYou can send <b>Text</b>, <b>Photo</b>, <b>Link</b> or <b>Forward a post</b>.\n\nTo add a button, put <code>Button Text | https://link</code> on the last line.`
    });
    return true;
  }

  if (data === "bc_target_specific_chat") {
    await env.DB.prepare(`UPDATE broadcast_drafts SET target_type = 'specific_chat', step = 'waiting_id' WHERE telegram_id = ?`).bind(OWNER_ID).run();
    await tg(env, "sendMessage", {
      chat_id: chatId, parse_mode: "HTML",
      text: `Send the @username or Chat ID of the channel/group (e.g., <code>@my_channel</code> or <code>-100123456</code>).`
    });
    return true;
  }

  if (data === "bc_send") {
    await executeBroadcast(env, chatId);
    return true;
  }

  return false;
}

// 3. Handle Content Input (Photo, Text, Caption)
export async function handleBroadcastContent(env, message) {
  const chatId = message.chat.id;
  const text = message.text || message.caption || "";
  const photo = message.photo ? message.photo[message.photo.length - 1].file_id : null;

  const draft = await env.DB.prepare(`SELECT * FROM broadcast_drafts WHERE telegram_id = ?`).bind(OWNER_ID).first();
  if (!draft) return false;

  if (draft.step === 'waiting_id' && text) {
    await env.DB.prepare(`UPDATE broadcast_drafts SET selected_ids = ?, step = 'content' WHERE telegram_id = ?`).bind(text.trim(), OWNER_ID).run();
    await tg(env, "sendMessage", {
      chat_id: chatId, parse_mode: "HTML",
      text: `✅ Target saved: <code>${esc(text.trim())}</code>\n\nNow send me the message.`
    });
    return true;
  }

  if (draft.step === 'content') {
    if (!text && !photo) return false;

    let finalText = text;
    let buttonText = null;
    let buttonUrl = null;

    if (finalText) {
      const lines = finalText.split("\n");
      const lastLine = lines[lines.length - 1];
      const parts = lastLine.split("|").map(s => s.trim());

      if (parts.length === 2 && /^https:\/\//.test(parts[1])) {
        buttonText = parts[0];
        buttonUrl = parts[1];
        lines.pop();
        finalText = lines.join("\n").trim();
      }
    }

    await env.DB.prepare(`
      UPDATE broadcast_drafts
      SET text = ?, photo = ?, button_text = ?, button_url = ?, step = 'confirm'
      WHERE telegram_id = ?
    `).bind(finalText, photo, buttonText, buttonUrl, OWNER_ID).run();

    const previewText = `👀 <b>Preview</b>\nTarget: ${draft.target_type === 'users' ? 'All Users' : draft.target_type === 'chats' ? 'All Chats' : draft.selected_ids}\n\n${esc(finalText) || "(Photo)"}`;
    const confirmKb = {
      inline_keyboard: [
        [{ text: "🚀 Send Now", callback_data: "bc_send" }],
        [{ text: "❌ Cancel", callback_data: "bc_cancel" }]
      ]
    };

    if (photo) {
      await tg(env, "sendPhoto", { chat_id: chatId, photo, caption: previewText, parse_mode: "HTML", reply_markup: confirmKb });
    } else {
      await tg(env, "sendMessage", { chat_id: chatId, text: previewText, parse_mode: "HTML", reply_markup: confirmKb });
    }
    return true;
  }

  return false;
}

// 4. Execute Broadcast, with a live progress message
async function executeBroadcast(env, chatId) {
  const draft = await env.DB.prepare(`SELECT * FROM broadcast_drafts WHERE telegram_id = ? AND step = 'confirm'`).bind(OWNER_ID).first();
  if (!draft) return tg(env, "sendMessage", { chat_id: chatId, text: "❌ No draft found." });

  let targets = [];
  if (draft.target_type === 'users') {
    const r = await env.DB.prepare(`SELECT telegram_id AS id FROM users`).all();
    targets = (r.results || []).map(x => x.id);
  } else if (draft.target_type === 'chats') {
    const r = await env.DB.prepare(`SELECT chat_id AS id FROM bot_chats WHERE can_post = 1`).all();
    targets = (r.results || []).map(x => x.id);
  } else if (draft.target_type === 'specific_chat') {
    targets = [draft.selected_ids];
  }

  const total = targets.length;
  const started = Date.now();

  const first = await tg(env, "sendMessage", {
    chat_id: chatId,
    text: `⏳ <b>Processing broadcast</b>\nTotal targets: ${total}\nDone: 0 / ${total}\nSent: 0\nFailed: 0`,
    parse_mode: "HTML"
  });
  const progressId = first.result && first.result.message_id;

  const keyboard = draft.button_text ? { inline_keyboard: [[{ text: draft.button_text, url: draft.button_url }]] } : undefined;
  let sent = 0, failed = 0, done = 0;

  async function updateProgress() {
    if (!progressId) return;
    await tg(env, "editMessageText", {
      chat_id: chatId,
      message_id: progressId,
      parse_mode: "HTML",
      text: `⏳ <b>Processing broadcast</b>\nTotal targets: ${total}\nDone: ${done} / ${total}\nSent: ${sent}\nFailed: ${failed}`
    });
  }

  for (const target of targets) {
    const body = draft.photo
      ? { chat_id: target, photo: draft.photo, caption: draft.text, parse_mode: "HTML", reply_markup: keyboard }
      : { chat_id: target, text: draft.text, parse_mode: "HTML", reply_markup: keyboard };
    const method = draft.photo ? "sendPhoto" : "sendMessage";

    const res = await tg(env, method, body);
    if (res.ok) sent++;
    else {
      failed++;
      if (draft.target_type === 'chats') {
        await env.DB.prepare(`UPDATE bot_chats SET can_post = 0 WHERE chat_id = ?`).bind(String(target)).run();
      }
    }
    done++;

    if (done % PROGRESS_EVERY === 0 && done < total) await updateProgress();
    await sleep(PAUSE_MS);
  }

  await env.DB.prepare(`DELETE FROM broadcast_drafts WHERE telegram_id = ?`).bind(OWNER_ID).run();

  const seconds = Math.round((Date.now() - started) / 1000);
  const finalText = `✅ <b>Broadcast complete</b>\nTotal targets: ${total}\nSent: ${sent}\nFailed: ${failed}\nTime taken: ${seconds}s`;
  if (progressId) {
    await tg(env, "editMessageText", { chat_id: chatId, message_id: progressId, parse_mode: "HTML", text: finalText });
  } else {
    await tg(env, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text: finalText });
  }
  return;
}
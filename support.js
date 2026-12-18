// support.js
const OWNER_ID = "8323896060";

function esc(v) {
  return String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function tg(env, method, data) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
  });
  return r.json();
}

async function send(env, chatId, text, keyboard = null) {
  const data = { chat_id: chatId, text, parse_mode: "HTML" };
  if (keyboard) data.reply_markup = keyboard;
  return tg(env, "sendMessage", data);
}

async function ensureState(env, uid) {
  await env.DB.prepare(`INSERT OR IGNORE INTO support_state (telegram_id, mode) VALUES (?, 'ai')`).bind(uid).run();
  return env.DB.prepare(`SELECT * FROM support_state WHERE telegram_id = ?`).bind(uid).first();
}

async function setState(env, uid, ticketId, mode) {
  await env.DB.prepare(`INSERT OR REPLACE INTO support_state (telegram_id, ticket_id, mode) VALUES (?, ?, ?)`)
    .bind(uid, ticketId, mode).run();
}

async function getOrCreateTicket(env, user, category) {
  const uid = String(user.id);
  const open = await env.DB.prepare(`SELECT id FROM support_tickets WHERE user_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1`).bind(uid).first();
  if (open) {
    if (category && category !== 'general') {
      await env.DB.prepare(`UPDATE support_tickets SET category = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(category, open.id).run();
    }
    return open.id;
  }
  const r = await env.DB.prepare(`
    INSERT INTO support_tickets (user_id, username, first_name, category)
    VALUES (?, ?, ?, ?)
  `).bind(uid, user.username || '', user.first_name || '', category || 'general').run();
  return r.meta.last_row_id;
}

async function saveMsg(env, ticketId, userId, direction, text, fileId, fileType, messageId = null) {
  await env.DB.prepare(`
    INSERT INTO support_messages (ticket_id, user_id, direction, message_id, text, file_id, file_type)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).bind(ticketId, userId, direction, messageId, text || null, fileId || null, fileType || null).run();
  await env.DB.prepare(`UPDATE support_tickets SET updated_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(ticketId).run();
}

// ---------- Forward user message to admin ----------
async function forwardToAdmin(env, user, ticketId, category, text, fileId, fileType) {
  const caption =
    `📨 <b>Support Message</b>\n` +
    `From: <b>${esc(user.first_name || 'User')}</b>${user.username ? ` (@${user.username})` : ''}\n` +
    `ID: <code>${user.id}</code>\n` +
    `Ticket: #${ticketId} · Category: <b>${esc(category || 'general')}</b>\n\n` +
    `${text ? esc(text) : ''}`;

  const keyboard = {
    inline_keyboard: [[
      { text: "↩️ Reply to User", callback_data: `sup_reply_${ticketId}_${user.id}` }
    ]]
  };

  let res;
  if (fileId) {
    const method = fileType === "document" ? "sendDocument" : "sendPhoto";
    const key = fileType === "document" ? "document" : "photo";
    res = await tg(env, method, { chat_id: OWNER_ID, [key]: fileId, caption, parse_mode: "HTML", reply_markup: keyboard });
  } else {
    res = await tg(env, "sendMessage", { chat_id: OWNER_ID, text: caption, parse_mode: "HTML", reply_markup: keyboard });
  }

  if (res.ok && res.result?.message_id) {
    await env.DB.prepare(`INSERT OR REPLACE INTO support_relay (admin_msg_id, user_id, ticket_id) VALUES (?, ?, ?)`)
      .bind(res.result.message_id, String(user.id), ticketId).run();
  }
}

async function replyUserToAdminReply(env, user, ticketId, text, fileId, fileType) {
  let res;
  if (fileId) {
    const method = fileType === "document" ? "sendDocument" : "sendPhoto";
    const key = fileType === "document" ? "document" : "photo";
    res = await tg(env, method, { chat_id: String(user.id), [key]: fileId, caption: text || "", parse_mode: "HTML" });
  } else {
    res = await tg(env, "sendMessage", { chat_id: String(user.id), text: `👨‍💻 <b>Support Admin:</b>\n\n${esc(text || '')}`, parse_mode: "HTML" });
  }
  return res;
}

// ---------- Support Menu ----------
export async function showSupportMenu(env, chatId, user) {
  await ensureState(env, String(user.id));
  return send(env, chatId,
    `🆘 <b>DRAGON Support Center</b>\n\n` +
    `Ask me anything about the bot. I answer most questions automatically.\n\n` +
    `If you need a human, tap <b>👨‍💻 Chat with Admin</b> — your message will be delivered directly.`,
    {
      inline_keyboard: [
        [{ text: "💰 Balance Help", callback_data: "support_faq_balance" }],
        [{ text: "🪙 Deposit Issue / Proof", callback_data: "support_deposit_proof" }],
        [{ text: "⚡ Earn Tasks", callback_data: "support_faq_earn" }],
        [{ text: "📢 Promote / Pricing", callback_data: "support_faq_promote" }],
        [{ text: "👥 Referral", callback_data: "support_faq_refer" }],
        [{ text: "🎬 Watch Ads", callback_data: "support_faq_ads" }],
        [{ text: "👨‍💻 Chat with Admin", callback_data: "support_live" }],
        [{ text: "⬅️ Main Menu", callback_data: "menu" }]
      ]
    }
  );
}

// ---------- FAQ answers ----------
async function faqAnswer(env, user, key) {
  const uid = String(user.id);
  const bal = await env.DB.prepare(`SELECT available, reserved FROM balances WHERE telegram_id = ?`).bind(uid).first();
  const av = Number(bal?.available || 0).toLocaleString();
  const res = Number(bal?.reserved || 0).toLocaleString();

  if (key === "balance") {
    return {
      text: `💰 <b>Your Balance</b>\n\nAvailable: <b>${av} DRAGON</b>\nReserved for campaigns: ${res} DRAGON\n\nTap <b>💰 My Balance</b> in the menu anytime.`,
      keyboard: { inline_keyboard: [[{ text: "⬅️ Support Menu", callback_data: "support_menu" }]] }
    };
  }
  if (key === "earn") {
    return {
      text: `⚡ <b>How to Earn DRAGON</b>\n\n` +
        `• 🎬 Watch Ads → 100 DRAGON (4-min cooldown)\n` +
        `• 📢 Join Channels & Groups → 750 DRAGON\n` +
        `• 👁 View Posts → 150 DRAGON (12 sec auto-credit)\n` +
        `• ❤️ React to Posts → 250 DRAGON\n` +
        `• 🤖 Test Bots & Mini Apps → up to 3,000 DRAGON\n` +
        `• 👥 Refer Friends → 2,500 DRAGON\n\n` +
        `⚡ <b>Boost</b> tasks are for <b>Telegram Premium</b> users only.\n\nTap <b>⚡ Earn DRAGON</b> in the menu to start.`,
      keyboard: { inline_keyboard: [[{ text: "⚡ Open Earn", callback_data: "earn" }], [{ text: "⬅️ Support Menu", callback_data: "support_menu" }]] }
    };
  }
  if (key === "promote") {
    return {
      text: `📢 <b>Promote & Pricing</b>\n\n` +
        `• 📢 Channel / Group Members: 750 DRAGON each\n` +
        `• 👁 Post Views: 150 DRAGON each\n` +
        `• ❤️ Post Reactions: 250 DRAGON each\n` +
        `• 🤖 Bot Start: 2,500 DRAGON each\n` +
        `• 🧩 Mini App Action: 3,000 DRAGON each\n` +
        `• ⚡ Premium Boost 7d: 25,000 DRAGON each\n` +
        `• ⚡ Premium Boost 30d: 45,000 DRAGON each\n\n` +
        `Minimum order: 50 units. Unused DRAGON is refunded on cancel.`,
      keyboard: { inline_keyboard: [[{ text: "📢 Open Promote", callback_data: "promote" }], [{ text: "⬅️ Support Menu", callback_data: "support_menu" }]] }
    };
  }
  if (key === "refer") {
    const link = `https://t.me/${env.BOT_USERNAME}?start=${user.id}`;
    return {
      text: `👥 <b>Referral Program</b>\n\nYour link:\n${link}\n\nEarn <b>2,500 DRAGON</b> when your friend joins the official channel and completes their first verified task.`,
      keyboard: { inline_keyboard: [[{ text: "👥 Open Refer", callback_data: "refer" }], [{ text: "⬅️ Support Menu", callback_data: "support_menu" }]] }
    };
  }
  if (key === "ads") {
    return {
      text: `🎬 <b>Watch Ads</b>\n\nReward: <b>100 DRAGON</b> per completed ad.\nCooldown: 4 minutes between ads.\n\nTap <b>🎬 Watch Ads</b> in the menu, complete the ad inside TON Ads, then claim.`,
      keyboard: { inline_keyboard: [[{ text: "⬅️ Support Menu", callback_data: "support_menu" }]] }
    };
  }
  return null;
}

// ---------- AI-like text answering ----------
function classify(text) {
  const t = String(text || "").toLowerCase();
  const has = (...words) => words.some(w => t.includes(w));

  // deposit issue first (higher priority)
  if (has("deposit", "deposited", "deposite", "fund", "funded", "tx", "txid", "hash", "transaction", "transfer")
      && has("not credited", "not received", "missing", "pending", "issue", "problem", "report", "wrong", "not showing", "help", "lost", "sent", "paid", "confirm", "verify")) {
    return "deposit_issue";
  }
  if (has("balance", "how much", "my money", "my bal")) return "balance";
  if (has("boost", "premium")) return "boost";
  if (has("watch ads", "watch ad", "monetag", "adexium", "tonads", "watch advertisement", "ad reward")) return "ads";
  if (has("view", "views", "post view")) return "views";
  if (has("react", "reaction")) return "reactions";
  if (has("bot", "miniapp", "mini app", "testing", "test bot")) return "bots";
  if (has("earn", "how to earn", "task", "make money", "earning")) return "earn";
  if (has("refer", "referral", "invite", "friend")) return "refer";
  if (has("promote", "advertis", "campaign", "pricing", "price", "cost", "fee", "commission")) return "promote";
  if (has("deposit", "usdt", "btc", "bitcoin", "trc20", "bep20", "address", "fund my account")) return "deposit_general";
  if (has("withdraw", "withdrawal", "cash out", "payout", "cashout")) return "withdraw";
  if (has("support", "admin", "human", "agent", "talk to", "contact", "owner", "live chat")) return "live";
  if (has("hi", "hello", "hey", "good morning", "good evening", "good afternoon")) return "greeting";
  return "unknown";
}

export async function handleSupportMessage(env, message) {
  const user = message.from;
  if (!user || String(user.id) === OWNER_ID) return false;
  const chatId = message.chat.id;
  const uid = String(user.id);

  const state = await ensureState(env, uid);
  const text = (message.text || message.caption || "").trim();
  const photo = message.photo && message.photo.length ? message.photo[message.photo.length - 1].file_id : null;
  const doc = message.document ? message.document.file_id : null;

  // If user in live mode or waiting for deposit proof: forward everything to admin
  if (state.mode === "live" || state.mode === "waiting_deposit_proof") {
    if (!text && !photo && !doc) return true;

    const category = state.mode === "waiting_deposit_proof" ? "deposit" : "general";
    const ticketId = state.ticket_id || await getOrCreateTicket(env, user, category);

    if (photo || doc) {
      const fileId = photo || doc;
      const fileType = doc ? "document" : "photo";
      await saveMsg(env, ticketId, uid, "in", text || "", fileId, fileType, message.message_id);
      await forwardToAdmin(env, user, ticketId, category, text || (photo ? "📸 Screenshot proof" : "📎 Document proof"), fileId, fileType);
      await send(env, chatId, "✅ Proof received and forwarded to admin. Admin will review and reply shortly.");
    } else {
      await saveMsg(env, ticketId, uid, "in", text, null, null, message.message_id);
      await forwardToAdmin(env, user, ticketId, category, text, null, null);
      // Do not spam confirmation every message in live mode; silent
    }
    return true;
  }

  // If photo/document outside live mode -> could be general proof or random
  if (photo || doc) {
    const fileId = photo || doc;
    const fileType = doc ? "document" : "photo";
    const ticketId = await getOrCreateTicket(env, user, "general");
    await saveMsg(env, ticketId, uid, "in", text || "", fileId, fileType, message.message_id);
    await forwardToAdmin(env, user, ticketId, "general", text || "📎 User sent a file", fileId, fileType);
    await setState(env, uid, ticketId, "live");
    await send(env, chatId, "✅ Received and forwarded to admin.");
    return true;
  }

  if (!text) return false;

  const intent = classify(text);

  if (intent === "deposit_issue") {
    const ticketId = await getOrCreateTicket(env, user, "deposit");
    await saveMsg(env, ticketId, uid, "in", text, null, null, message.message_id);
    await setState(env, uid, ticketId, "waiting_deposit_proof");
    await send(env, chatId,
      `💳 <b>Deposit Verification</b>\n\n` +
      `To verify your deposit, please send either:\n\n` +
      `1️⃣ 📸 A clear screenshot of the transaction receipt\n` +
      `2️⃣ 🔗 The transaction hash / TxID\n\n` +
      `Your proof will be forwarded directly to our admin.`,
      { inline_keyboard: [[{ text: "❌ Cancel", callback_data: "support_cancel" }]] }
    );
    return true;
  }

  if (intent === "deposit_general") {
    const a = await faqAnswer(env, user, "balance"); // just to touch
    await send(env, chatId,
      `🪙 <b>Deposit Info</b>\n\n` +
      `Open <b>🪙 Deposit</b> from the main menu to get your address.\n\n` +
      `Networks: BTC, USDT TRC20, USDT BEP20\nMinimum: 5 USDT equivalent.\n\n` +
      `If you already sent funds and it's not credited, tap below and send your screenshot or Tx hash.`,
      { inline_keyboard: [[{ text: "💳 Deposit Issue / Proof", callback_data: "support_deposit_proof" }], [{ text: "⬅️ Support Menu", callback_data: "support_menu" }]] }
    );
    return true;
  }

  if (intent === "withdraw") {
    const ticketId = await getOrCreateTicket(env, user, "general");
    await saveMsg(env, ticketId, uid, "in", text, null, null, message.message_id);
    await setState(env, uid, ticketId, "live");
    await forwardToAdmin(env, user, ticketId, "general", text, null, null);
    await send(env, chatId, "📨 Withdrawal requests are handled manually by admin. Your message has been sent — admin will reply here.");
    return true;
  }

  if (intent === "boost") {
    await send(env, chatId, "⭐ <b>Premium Boost</b>\n\nBoost tasks are available only for <b>Telegram Premium</b> users. Upgrade to Telegram Premium to unlock ⚡ Boost in Earn.", { inline_keyboard: [[{ text: "⬅️ Support Menu", callback_data: "support_menu" }]] });
    return true;
  }

  if (intent === "views") {
    await send(env, chatId, "👁 <b>Views</b>\n\nOpen <b>⚡ Earn DRAGON → 👁 Views</b>. The bot forwards the post; after <b>12 seconds</b> the reward is credited automatically.", { inline_keyboard: [[{ text: "⬅️ Support Menu", callback_data: "support_menu" }]] });
    return true;
  }

  if (intent === "reactions") {
    await send(env, chatId, "❤️ <b>Reactions</b>\n\nOpen the post, add a normal reaction (not anonymous), then tap <b>✅ Check</b> in the bot.", { inline_keyboard: [[{ text: "⬅️ Support Menu", callback_data: "support_menu" }]] });
    return true;
  }

  if (intent === "bots") {
    await send(env, chatId, "🤖 <b>Bot & Mini App Tasks</b>\n\nComplete the action, upload a screenshot, and admin will review within 12 hours (or auto-approve).", { inline_keyboard: [[{ text: "⬅️ Support Menu", callback_data: "support_menu" }]] });
    return true;
  }

  if (intent === "greeting") {
    await send(env, chatId, "👋 Hi! I'm DRAGON Assistant. Ask me about balance, deposit, earn, promote, referral, ads, or tap <b>👨‍💻 Chat with Admin</b>.", { inline_keyboard: [[{ text: "🆘 Support Menu", callback_data: "support_menu" }]] });
    return true;
  }

  if (intent === "live" || intent === "unknown") {
    const ticketId = await getOrCreateTicket(env, user, "general");
    await saveMsg(env, ticketId, uid, "in", text, null, null, message.message_id);
    await setState(env, uid, ticketId, "live");
    await forwardToAdmin(env, user, ticketId, "general", text, null, null);
    await send(env, chatId, "📨 Your message has been sent to admin. Admin will reply here. You can keep sending messages or screenshots.", { inline_keyboard: [[{ text: "⬅️ Support Menu", callback_data: "support_menu" }]] });
    return true;
  }

  // FAQ intents
  if (["balance", "earn", "promote", "refer", "ads"].includes(intent)) {
    const ans = await faqAnswer(env, user, intent);
    if (ans) {
      await send(env, chatId, ans.text, ans.keyboard);
      return true;
    }
  }

  return false;
}

// ---------- Support callbacks ----------
export async function handleSupportCallback(env, chatId, user, data) {
  const uid = String(user.id);

  if (data === "support_menu" || data === "support") {
    await showSupportMenu(env, chatId, user);
    return true;
  }

  if (data === "support_cancel") {
    const state = await ensureState(env, uid);
    await setState(env, uid, state.ticket_id || null, "ai");
    await send(env, chatId, "Cancelled. Type anything to ask again.", { inline_keyboard: [[{ text: "🆘 Support Menu", callback_data: "support_menu" }]] });
    return true;
  }

  if (data.startsWith("support_faq_")) {
    const key = data.replace("support_faq_", "");
    const ans = await faqAnswer(env, user, key);
    if (ans) await send(env, chatId, ans.text, ans.keyboard);
    return true;
  }

  if (data === "support_deposit_proof") {
    const ticketId = await getOrCreateTicket(env, user, "deposit");
    await setState(env, uid, ticketId, "waiting_deposit_proof");
    await send(env, chatId,
      `💳 <b>Deposit Proof</b>\n\nPlease send:\n1️⃣ 📸 A clear screenshot of the transaction\nOR\n2️⃣ 🔗 The transaction hash / TxID\n\nIt will be forwarded directly to the admin.`,
      { inline_keyboard: [[{ text: "❌ Cancel", callback_data: "support_cancel" }]] }
    );
    return true;
  }

  if (data === "support_live") {
    const ticketId = await getOrCreateTicket(env, user, "general");
    await setState(env, uid, ticketId, "live");
    await send(env, chatId, "👨‍💻 <b>Live Admin Chat</b>\n\nSend your message now. Admin will reply here through the bot.", { inline_keyboard: [[{ text: "❌ Cancel", callback_data: "support_cancel" }]] });
    return true;
  }

  // Admin reply button
  if (data.startsWith("sup_reply_") && String(user.id) === OWNER_ID) {
    const parts = data.replace("sup_reply_", "").split("_");
    const ticketId = Number(parts[0]);
    const targetUser = String(parts[1] || "");
    if (!targetUser) return true;
    await env.DB.prepare(`INSERT OR REPLACE INTO support_admin_drafts (admin_id, user_id, ticket_id) VALUES (?, ?, ?)`)
      .bind(OWNER_ID, targetUser, ticketId).run();
    await send(env, chatId, `✍️ Send your reply to user <code>${targetUser}</code> now.\n\nOr send /cancel to abort.`);
    return true;
  }

  return false;
}

// ---------- Admin replies via Telegram ----------
export async function handleAdminSupportMessage(env, message) {
  if (String(message.from.id) !== OWNER_ID) return false;
  const chatId = message.chat.id;
  const text = (message.text || message.caption || "").trim();
  const photo = message.photo && message.photo.length ? message.photo[message.photo.length - 1].file_id : null;
  const doc = message.document ? message.document.file_id : null;

  if (text === "/cancel") {
    const draft = await env.DB.prepare(`SELECT * FROM support_admin_drafts WHERE admin_id = ?`).bind(OWNER_ID).first();
    if (draft) {
      await env.DB.prepare(`DELETE FROM support_admin_drafts WHERE admin_id = ?`).bind(OWNER_ID).run();
      await send(env, chatId, "Support reply cancelled.");
      return true;
    }
    return false;
  }

  // Admin replying directly to forwarded message
  if (message.reply_to_message && message.reply_to_message.message_id) {
    const relay = await env.DB.prepare(`SELECT * FROM support_relay WHERE admin_msg_id = ?`).bind(message.reply_to_message.message_id).first();
    if (relay) {
      const uid = String(relay.user_id);
      const ticketId = relay.ticket_id;

      if (photo || doc) {
        const fileId = photo || doc;
        const fileType = doc ? "document" : "photo";
        await tg(env, fileType === "document" ? "sendDocument" : "sendPhoto", {
          chat_id: uid,
          [fileType === "document" ? "document" : "photo"]: fileId,
          caption: text || "",
          parse_mode: "HTML"
        });
        await saveMsg(env, ticketId, uid, "out", text || "", fileId, fileType, message.message_id);
      } else if (text) {
        await tg(env, "sendMessage", { chat_id: uid, text: `👨‍💻 <b>Support Admin:</b>\n\n${esc(text)}`, parse_mode: "HTML" });
        await saveMsg(env, ticketId, uid, "out", text, null, null, message.message_id);
      }

      await send(env, chatId, `✅ Reply sent to user <code>${uid}</code>.`);
      return true;
    }
  }

  // Admin replying via draft state (from ↩️ Reply button)
  const draft = await env.DB.prepare(`SELECT * FROM support_admin_drafts WHERE admin_id = ?`).bind(OWNER_ID).first();
  if (draft) {
    const uid = String(draft.user_id);
    const ticketId = draft.ticket_id;

    if (photo || doc) {
      const fileId = photo || doc;
      const fileType = doc ? "document" : "photo";
      await tg(env, fileType === "document" ? "sendDocument" : "sendPhoto", {
        chat_id: uid,
        [fileType === "document" ? "document" : "photo"]: fileId,
        caption: text || "",
        parse_mode: "HTML"
      });
      await saveMsg(env, ticketId, uid, "out", text || "", fileId, fileType, message.message_id);
    } else if (text) {
      await tg(env, "sendMessage", { chat_id: uid, text: `👨‍💻 <b>Support Admin:</b>\n\n${esc(text)}`, parse_mode: "HTML" });
      await saveMsg(env, ticketId, uid, "out", text, null, null, message.message_id);
    }

    await env.DB.prepare(`DELETE FROM support_admin_drafts WHERE admin_id = ?`).bind(OWNER_ID).run();
    await send(env, chatId, `✅ Reply sent to user <code>${uid}</code>.`);
    return true;
  }

  // /reply <userId> <message>
  if (text.startsWith("/reply ")) {
    const rest = text.slice(7).trim();
    const sp = rest.indexOf(" ");
    if (sp > 0) {
      const uid = rest.slice(0, sp).trim();
      const msg = rest.slice(sp + 1).trim();
      if (/^\d+$/.test(uid) && msg) {
        const ticket = await env.DB.prepare(`SELECT id FROM support_tickets WHERE user_id = ? ORDER BY id DESC LIMIT 1`).bind(uid).first();
        const ticketId = ticket?.id || null;
        await tg(env, "sendMessage", { chat_id: uid, text: `👨‍💻 <b>Support Admin:</b>\n\n${esc(msg)}`, parse_mode: "HTML" });
        if (ticketId) await saveMsg(env, ticketId, uid, "out", msg, null, null, null);
        await send(env, chatId, `✅ Reply sent to <code>${uid}</code>.`);
        return true;
      }
    }
  }

  return false;
}

// ---------- Admin API helpers ----------
export async function listSupportTickets(env, status = "open", category = "all") {
  let sql = `SELECT * FROM support_tickets WHERE 1=1`;
  const binds = [];
  if (status && status !== "all") { sql += ` AND status = ?`; binds.push(status); }
  if (category && category !== "all") { sql += ` AND category = ?`; binds.push(category); }
  sql += ` ORDER BY updated_at DESC LIMIT 100`;
  const rows = await (binds.length ? env.DB.prepare(sql).bind(...binds) : env.DB.prepare(sql)).all();
  return rows.results || [];
}

export async function getSupportTicket(env, id) {
  const ticket = await env.DB.prepare(`SELECT * FROM support_tickets WHERE id = ?`).bind(Number(id)).first();
  if (!ticket) return null;
  const messages = await env.DB.prepare(`SELECT * FROM support_messages WHERE ticket_id = ? ORDER BY id ASC LIMIT 200`).bind(ticket.id).all();
  return { ticket, messages: messages.results || [] };
}

export async function adminSendReplyToUser(env, ticketId, userId, text) {
  const res = await tg(env, "sendMessage", {
    chat_id: String(userId),
    text: `👨‍💻 <b>Support Admin:</b>\n\n${esc(text)}`,
    parse_mode: "HTML"
  });
  if (res.ok) {
    if (ticketId) await saveMsg(env, ticketId, String(userId), "out", text, null, null, null);
    await env.DB.prepare(`UPDATE support_tickets SET status = 'replied', updated_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(ticketId).run();
  }
  return res;
}

export async function closeSupportTicket(env, ticketId) {
  await env.DB.prepare(`UPDATE support_tickets SET status = 'closed', updated_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(ticketId).run();
}

export async function proxyTelegramFile(env, fileId) {
  const f = await tg(env, "getFile", { file_id: fileId });
  if (!f.ok || !f.result?.file_path) return new Response("File not found", { status: 404 });
  const fileRes = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`);
  if (!fileRes.ok) return new Response("File fetch failed", { status: 502 });
  return new Response(fileRes.body, {
    headers: { "Content-Type": fileRes.headers.get("Content-Type") || "application/octet-stream" }
  });
}

export async function resetSupportState(env, uid) {
  await setState(env, String(uid), null, "ai");
}
// support.js — SHARED support core, uses SUPPORT_BOT_TOKEN
const OWNER_ID = "8323896060";

function esc(v) { return String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

async function tg(env, method, data) {
  const r = await fetch(`https://api.telegram.org/bot${env.SUPPORT_BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
  });

  let result;
  try {
    result = await r.json();
  } catch (e) {
    throw new Error(`Telegram ${method} invalid response: ${r.status}`);
  }

  if (!r.ok || !result.ok) {
    const desc = result?.description || `HTTP ${r.status}`;
    console.error(`SUPPORT TG ERROR [${method}]: ${desc}`, JSON.stringify(result));
    throw new Error(`Telegram ${method} failed: ${desc}`);
  }

  return result;
}

async function send(env, chatId, text, keyboard = null) {
  const data = { chat_id: chatId, text, parse_mode: "HTML" };
  if (keyboard) data.reply_markup = keyboard;
  return tg(env, "sendMessage", data);
}

function marketplaceButton(env) {
  const username = env.BOT_USERNAME || "dragon_promotion_bot";
  return { text: "🐉 Open Marketplace Bot", url: `https://t.me/${username}` };
}

async function ensureState(env, uid) {
  await env.DB.prepare(`INSERT OR IGNORE INTO support_state (telegram_id, mode) VALUES (?, 'ai')`).bind(uid).run();
  return env.DB.prepare(`SELECT * FROM support_state WHERE telegram_id = ?`).bind(uid).first();
}

async function setState(env, uid, ticketId, mode) {
  await env.DB.prepare(`INSERT OR REPLACE INTO support_state (telegram_id, ticket_id, mode) VALUES (?, ?, ?)`).bind(uid, ticketId, mode).run();
}

async function getOrCreateTicket(env, user, category) {
  const uid = String(user.id);
  const open = await env.DB.prepare(`SELECT id FROM support_tickets WHERE user_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1`).bind(uid).first();
  if (open) {
    if (category && category !== 'general') await env.DB.prepare(`UPDATE support_tickets SET category = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(category, open.id).run();
    return open.id;
  }
  const r = await env.DB.prepare(`INSERT INTO support_tickets (user_id, username, first_name, category) VALUES (?, ?, ?, ?)`)
    .bind(uid, user.username || '', user.first_name || '', category || 'general').run();
  return r.meta.last_row_id;
}

async function saveMsg(env, ticketId, userId, direction, text, fileId, fileType, messageId = null) {
  await env.DB.prepare(`INSERT INTO support_messages (ticket_id, user_id, direction, message_id, text, file_id, file_type) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(ticketId, userId, direction, messageId, text || null, fileId || null, fileType || null).run();
  await env.DB.prepare(`UPDATE support_tickets SET updated_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(ticketId).run();
}

async function forwardToAdmin(env, user, ticketId, category, text, fileId, fileType) {
  const caption = `📨 <b>Support Message</b>\nFrom: <b>${esc(user.first_name || 'User')}</b>${user.username ? ` (@${user.username})` : ''}\nID: <code>${user.id}</code>\nTicket: #${ticketId} · Category: <b>${esc(category || 'general')}</b>\n\n${text ? esc(text) : ''}`;
  const keyboard = { inline_keyboard: [[{ text: "↩️ Reply to User", callback_data: `sup_reply_${ticketId}_${user.id}` }]] };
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

export async function startSupportChat(env, chatId, user) {
  const uid = String(user.id);
  const state = await ensureState(env, uid);

  if (state.mode === "live") {
    return send(env, chatId, "👨‍💻 <b>Live Admin Chat is active</b>\n\nYour messages are being delivered to admin.",
      { inline_keyboard: [[{ text: "❌ End Chat", callback_data: "support_cancel" }], [marketplaceButton(env)]] });
  }
  if (state.mode === "waiting_deposit_proof") {
    return send(env, chatId, "💳 <b>Waiting for Deposit Proof</b>\n\nPlease send a screenshot or Tx hash.",
      { inline_keyboard: [[{ text: "❌ Cancel", callback_data: "support_cancel" }]] });
  }

  await setState(env, uid, state.ticket_id || null, "ai");
  return send(env, chatId,
    `🤖 <b>DRAGON AI Support</b>\n\nAsk me anything about DRAGON Marketplace.\n\n` +
    `• 💰 Balance · 🪙 Deposit &amp; proof\n• ⚡ Earning · 🎬 Watch Ads\n• 👁 Views · ❤️ Reactions\n• 📢 Promote &amp; pricing · 👥 Referrals\n• ⚡ Premium Boost\n\n` +
    `Type <b>admin</b> for a human.`,
    { inline_keyboard: [[marketplaceButton(env)]] });
}

async function getUserBalance(env, uid) {
  const b = await env.DB.prepare(`SELECT available, reserved, test_credits FROM balances WHERE telegram_id = ?`).bind(String(uid)).first();
  return { available: Number(b?.available || 0), reserved: Number(b?.reserved || 0), test_credits: Number(b?.test_credits || 0) };
}

function detectIntent(text) {
  const t = String(text || "").toLowerCase();
  const has = (...w) => w.some(x => t.includes(x));
  if (has("deposit","deposited","fund","funded","transfer","sent","paid","tx","txid","hash","transaction","receipt","proof") &&
      has("not","no","missing","pending","issue","problem","report","wrong","help","lost","credited","received","showing","confirm","verify","delay"))
    return "deposit_issue";
  if (has("deposit","address","usdt","btc","bitcoin","trc20","bep20","network","fund account","how to deposit")) return "deposit_general";
  if (has("balance","my money","how much","available balance","wallet")) return "balance";
  if (has("history","transactions","recent","statement")) return "history";
  if (has("boost","premium boost","telegram premium")) return "boost";
  if (has("watch ads","watch ad","ad reward","tonads","advertisement","ads")) return "ads";
  if (has("view","views","post view","viewing")) return "views";
  if (has("react","reaction","emoji")) return "reactions";
  if (has("bot task","mini app","miniapp","test bot","testing bot","screenshot task")) return "bots";
  if (has("how to earn","earn","task","tasks","make money","earning")) return "earn";
  if (has("refer","referral","invite","friend","my link","share")) return "refer";
  if (has("promote","advertis","campaign","pricing","price","cost","fee","commission")) return "promote";
  if (has("force join","must join","requirement","channel join","why join")) return "force";
  if (has("withdraw","withdrawal","cash out","payout","cashout","withdraw money")) return "withdraw";
  if (has("admin","human","agent","talk to","contact","owner","live chat","speak to","real person","support team")) return "live";
  if (has("support","help")) return "help";
  if (has("hi","hello","hey","good morning","good evening","good afternoon","how far")) return "greeting";
  if (has("thank","thanks","appreciate")) return "thanks";
  if (has("report","scam","bad advertiser","fake task","task not working","report task")) return "report";
  if (has("status","online","working","is bot working")) return "status";
  return "unknown";
}

async function generateAnswer(env, user, text) {
  const uid = String(user.id);
  const intent = detectIntent(text);
  if (intent === "deposit_issue") return { intent, action: "deposit_issue" };
  if (intent === "deposit_general") {
    const btc = env.BTC_ADDRESS || "Not configured";
    const trc = env.USDT_TRC20_ADDRESS || "Not configured";
    const bep = env.USDT_BEP20_ADDRESS || "Not configured";
    return { intent, reply: `🪙 <b>How to Deposit</b>\n\nOpen the marketplace bot → <b>🪙 Deposit</b> to get your address.\n\n• ₿ BTC: <code>${esc(btc)}</code>\n• 💵 USDT TRC20: <code>${esc(trc)}</code>\n• 💵 USDT BEP20: <code>${esc(bep)}</code>\n\n⚠️ Minimum: 5 USDT equivalent.\nAfter sending, if not credited, send Tx hash or screenshot here.` };
  }
  if (intent === "balance") {
    const b = await getUserBalance(env, uid);
    return { intent, reply: `💰 <b>Your DRAGON Balance</b>\n\nAvailable: <b>${b.available.toLocaleString()} DRAGON</b>\nReserved: ${b.reserved.toLocaleString()} DRAGON\nTest credits: ${b.test_credits.toLocaleString()} DRAGON` };
  }
  if (intent === "history") {
    const rows = await env.DB.prepare(`SELECT amount, description FROM ledger WHERE telegram_id = ? ORDER BY id DESC LIMIT 5`).bind(uid).all();
    const list = rows.results || [];
    if (!list.length) return { intent, reply: `📜 You have no transactions yet.` };
    return { intent, reply: `📜 <b>Last 5 Transactions</b>\n\n${list.map(x => `• ${x.amount > 0 ? '+' : ''}${x.amount} DRAGON — ${esc(x.description)}`).join("\n")}` };
  }
  if (intent === "earn") return { intent, reply: `⚡ <b>How to Earn DRAGON</b>\n\nOpen <b>⚡ Earn DRAGON</b> in the marketplace bot and choose a category:\n\n• 📢 Join Channel → <b>750 DRAGON</b>\n• 👥 Join Group → <b>750 DRAGON</b>\n• 👁 View Post → <b>150 DRAGON</b> (12 sec auto)\n• ❤️ React to Post → <b>250 DRAGON</b>\n• 🤖 Start Bot → <b>2,500 DRAGON</b>\n• 🧩 Mini App task → <b>3,000 DRAGON</b>\n• 🎬 Watch Ads → <b>100 DRAGON</b>\n• 👥 Refer Friend → <b>2,500 DRAGON</b>\n\n⚡ <b>Boost</b> is for <b>Telegram Premium</b> users only.` };
  if (intent === "ads") return { intent, reply: `🎬 <b>Watch Ads</b>\n\nReward: <b>100 DRAGON</b> per completed ad.\nCooldown: <b>4 minutes</b> between ads.\nRewards go directly to your <b>available balance</b>.\n\nTap <b>🎬 Watch Ads</b> in the marketplace bot.` };
  if (intent === "views") return { intent, reply: `👁 <b>Views</b>\n\nOpen <b>⚡ Earn DRAGON → 👁 Views</b> in the marketplace bot.\nThe post is shown, the bot waits <b>12 seconds</b>, then credits <b>150 DRAGON</b> automatically.` };
  if (intent === "reactions") return { intent, reply: `❤️ <b>Reactions</b>\n\nOpen the post, add a normal reaction (not anonymous), then return to the marketplace bot and tap <b>✅ Check</b>. Reward: <b>250 DRAGON</b>.` };
  if (intent === "bots") return { intent, reply: `🤖 <b>Bot &amp; Mini App Tasks</b>\n\nComplete the action, upload a screenshot proof. Admin reviews within <b>12 hours</b> (or auto-approves). Reward: <b>2,500–3,000 DRAGON</b>.` };
  if (intent === "boost") return { intent, reply: `⚡ <b>Premium Boost</b>\n\nBoost tasks are for <b>Telegram Premium</b> users only.\n\nAdvertiser pricing:\n• 7 Days — 25,000 DRAGON / subscriber\n• 30 Days — 45,000 DRAGON / subscriber\n\nIf you are Premium, open <b>⚡ Earn DRAGON → ⚡ Boost</b>.` };
  if (intent === "promote") return { intent, reply: `📢 <b>Promote with DRAGON</b>\n\n<b>Pricing:</b>\n• Channel / Group Members — 750 DRAGON each\n• Post Views — 150 DRAGON each\n• Post Reactions — 250 DRAGON each\n• Bot Start — 2,500 DRAGON each\n• Mini App Action — 3,000 DRAGON each\n• Premium Boost 7d — 25,000 DRAGON each\n• Premium Boost 30d — 45,000 DRAGON each\n\nMinimum order: 50 units. 14-day force-join protection. Refunded on cancel.` };
  if (intent === "refer") {
    const link = `https://t.me/${env.BOT_USERNAME}?start=${user.id}`;
    const invited = await env.DB.prepare(`SELECT COUNT(*) AS total FROM referrals WHERE referrer_id = ?`).bind(uid).first();
    const qualified = await env.DB.prepare(`SELECT COUNT(*) AS total FROM referrals WHERE referrer_id = ? AND reward_status IN ('qualified','paid')`).bind(uid).first();
    return { intent, reply: `👥 <b>Referral Program</b>\n\nYour link:\n${link}\n\nInvited: <b>${Number(invited?.total || 0)}</b>\nQualified: <b>${Number(qualified?.total || 0)}</b>\n\nEarn <b>2,500 DRAGON</b> when your friend joins the official channel and completes their first verified task.` };
  }
  if (intent === "force") return { intent, reply: `📢 <b>Force Join Requirement</b>\n\nYou must join the official channel(s) shown in the marketplace bot before earning.\nLeaving a channel early reverses your reward and pauses earning until admin pardons you.` };
  if (intent === "withdraw") return { intent, action: "withdraw" };
  if (intent === "report") return { intent, action: "live" };
  if (intent === "status") return { intent, reply: `✅ DRAGON Marketplace is online and working normally.` };
  if (intent === "greeting") return { intent, reply: `👋 Hi! I'm DRAGON AI Support. Ask me about balance, deposit, earning, ads, views, reactions, promote, pricing, referrals, or Premium Boost.\n\nType <b>admin</b> to reach a human.` };
  if (intent === "thanks") return { intent, reply: `🙏 You're welcome! Anything else?` };
  if (intent === "help") return { intent, reply: `🆘 Ask me about balance, deposit, earn, ads, views, reactions, promote, pricing, referrals, or Premium Boost.\n\nType <b>admin</b> for a human.` };
  if (intent === "live") return { intent, action: "live" };
  return { intent: "unknown", action: "live_soft" };
}

export async function handleSupportMessage(env, message) {
  const user = message.from;
  if (!user) return false;
  const chatId = message.chat.id;
  const uid = String(user.id);
  const state = await ensureState(env, uid);
  const text = (message.text || message.caption || "").trim();
  const photo = message.photo && message.photo.length ? message.photo[message.photo.length - 1].file_id : null;
  const doc = message.document ? message.document.file_id : null;

  if (state.mode === "live" || state.mode === "waiting_deposit_proof") {
    if (!text && !photo && !doc) return true;
    const category = state.mode === "waiting_deposit_proof" ? "deposit" : "general";
    const ticketId = state.ticket_id || await getOrCreateTicket(env, user, category);
    if (photo || doc) {
      const fileId = photo || doc;
      const fileType = doc ? "document" : "photo";
      await saveMsg(env, ticketId, uid, "in", text || "", fileId, fileType, message.message_id);
      await forwardToAdmin(env, user, ticketId, category, text || (photo ? "📸 Screenshot proof" : "📎 Document proof"), fileId, fileType);
      await send(env, chatId, "✅ Proof received and forwarded to admin.");
      if (state.mode === "waiting_deposit_proof") await setState(env, uid, ticketId, "live");
    } else {
      await saveMsg(env, ticketId, uid, "in", text, null, null, message.message_id);
      await forwardToAdmin(env, user, ticketId, category, text, null, null);
    }
    return true;
  }

  if (photo || doc) {
    const fileId = photo || doc;
    const fileType = doc ? "document" : "photo";
    const ticketId = await getOrCreateTicket(env, user, "general");
    await saveMsg(env, ticketId, uid, "in", text || "", fileId, fileType, message.message_id);
    await forwardToAdmin(env, user, ticketId, "general", text || "📎 User sent a file", fileId, fileType);
    await setState(env, uid, ticketId, "live");
    await send(env, chatId, "✅ File received and forwarded to admin.");
    return true;
  }

  if (!text) return false;
  const ans = await generateAnswer(env, user, text);

  if (ans.intent === "deposit_issue" || ans.action === "deposit_issue") {
    const ticketId = await getOrCreateTicket(env, user, "deposit");
    await saveMsg(env, ticketId, uid, "in", text, null, null, message.message_id);
    await setState(env, uid, ticketId, "waiting_deposit_proof");
    await forwardToAdmin(env, user, ticketId, "deposit", "Deposit issue reported: " + text, null, null);
    await send(env, chatId, `💳 <b>Deposit Verification</b>\n\nTo verify your deposit, please send either:\n\n1️⃣ 📸 A clear screenshot of the transaction\nOR\n2️⃣ 🔗 The transaction hash / TxID\n\nForwarded directly to admin.`,
      { inline_keyboard: [[{ text: "❌ Cancel", callback_data: "support_cancel" }]] });
    return true;
  }

  if (ans.action === "withdraw") {
    const ticketId = await getOrCreateTicket(env, user, "general");
    await saveMsg(env, ticketId, uid, "in", text, null, null, message.message_id);
    await setState(env, uid, ticketId, "live");
    await forwardToAdmin(env, user, ticketId, "general", text, null, null);
    await send(env, chatId, "📨 Withdrawals are handled manually. Admin will reply here.");
    return true;
  }

  if (ans.action === "live" || ans.action === "live_soft") {
    const ticketId = await getOrCreateTicket(env, user, "general");
    await saveMsg(env, ticketId, uid, "in", text, null, null, message.message_id);
    await setState(env, uid, ticketId, "live");
    await forwardToAdmin(env, user, ticketId, "general", text, null, null);
    await send(env, chatId, ans.reply || "📨 Forwarded to a human admin. They will reply here shortly.");
    return true;
  }

  if (ans.reply) {
    await send(env, chatId, ans.reply, { inline_keyboard: [[marketplaceButton(env)]] });
    return true;
  }
  return false;
}

export async function handleSupportCallback(env, chatId, user, data) {
  const uid = String(user.id);
  if (data === "support_cancel") {
    const state = await ensureState(env, uid);
    await setState(env, uid, state.ticket_id || null, "ai");
    await send(env, chatId, "Chat closed. Type anything to ask again.", { inline_keyboard: [[marketplaceButton(env)]] });
    return true;
  }
  if (data.startsWith("sup_reply_") && String(user.id) === OWNER_ID) {
    const parts = data.replace("sup_reply_", "").split("_");
    const ticketId = Number(parts[0]);
    const targetUser = String(parts[1] || "");
    if (!targetUser) return true;
    await env.DB.prepare(`INSERT OR REPLACE INTO support_admin_drafts (admin_id, user_id, ticket_id) VALUES (?, ?, ?)`).bind(OWNER_ID, targetUser, ticketId).run();
    await send(env, chatId, `✍️ Send your reply to user <code>${targetUser}</code> now.\n\nOr send /cancel to abort.`);
    return true;
  }
  return false;
}

export async function handleAdminSupportMessage(env, message) {
  if (String(message.from.id) !== OWNER_ID) return false;
  const chatId = message.chat.id;
  const text = (message.text || message.caption || "").trim();
  const photo = message.photo && message.photo.length ? message.photo[message.photo.length - 1].file_id : null;
  const doc = message.document ? message.document.file_id : null;

  // Never let an old admin draft swallow /start
  if (text === "/start") return false;

  if (text === "/cancel") {
    const draft = await env.DB.prepare(`SELECT * FROM support_admin_drafts WHERE admin_id = ?`).bind(OWNER_ID).first();
    if (draft) {
      await env.DB.prepare(`DELETE FROM support_admin_drafts WHERE admin_id = ?`).bind(OWNER_ID).run();
      await send(env, chatId, "Support reply cancelled.");
      return true;
    }
    return false;
  }

  if (message.reply_to_message && message.reply_to_message.message_id) {
    const relay = await env.DB.prepare(`SELECT * FROM support_relay WHERE admin_msg_id = ?`).bind(message.reply_to_message.message_id).first();
    if (relay) {
      const uid = String(relay.user_id); const ticketId = relay.ticket_id;
      if (photo || doc) {
        const fileId = photo || doc; const fileType = doc ? "document" : "photo";
        await tg(env, fileType === "document" ? "sendDocument" : "sendPhoto", { chat_id: uid, [fileType === "document" ? "document" : "photo"]: fileId, caption: text || "", parse_mode: "HTML" });
        await saveMsg(env, ticketId, uid, "out", text || "", fileId, fileType, message.message_id);
      } else if (text) {
        await tg(env, "sendMessage", { chat_id: uid, text: `👨‍💻 <b>Support Admin:</b>\n\n${esc(text)}`, parse_mode: "HTML" });
        await saveMsg(env, ticketId, uid, "out", text, null, null, message.message_id);
      }
      await send(env, chatId, `✅ Reply sent to user <code>${uid}</code>.`);
      return true;
    }
  }

  const draft = await env.DB.prepare(`SELECT * FROM support_admin_drafts WHERE admin_id = ?`).bind(OWNER_ID).first();
  if (draft) {
    const uid = String(draft.user_id); const ticketId = draft.ticket_id;
    if (photo || doc) {
      const fileId = photo || doc; const fileType = doc ? "document" : "photo";
      await tg(env, fileType === "document" ? "sendDocument" : "sendPhoto", { chat_id: uid, [fileType === "document" ? "document" : "photo"]: fileId, caption: text || "", parse_mode: "HTML" });
      await saveMsg(env, ticketId, uid, "out", text || "", fileId, fileType, message.message_id);
    } else if (text) {
      await tg(env, "sendMessage", { chat_id: uid, text: `👨‍💻 <b>Support Admin:</b>\n\n${esc(text)}`, parse_mode: "HTML" });
      await saveMsg(env, ticketId, uid, "out", text, null, null, message.message_id);
    }
    await env.DB.prepare(`DELETE FROM support_admin_drafts WHERE admin_id = ?`).bind(OWNER_ID).run();
    await send(env, chatId, `✅ Reply sent to user <code>${uid}</code>.`);
    return true;
  }

  if (text.startsWith("/reply ")) {
    const rest = text.slice(7).trim();
    const sp = rest.indexOf(" ");
    if (sp > 0) {
      const uid = rest.slice(0, sp).trim(); const msg = rest.slice(sp + 1).trim();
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

export async function listSupportTickets(env, status = "open", category = "all") {
  let sql = `SELECT * FROM support_tickets WHERE 1=1`; const binds = [];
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
  const res = await tg(env, "sendMessage", { chat_id: String(userId), text: `👨‍💻 <b>Support Admin:</b>\n\n${esc(text)}`, parse_mode: "HTML" });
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
  const fileRes = await fetch(`https://api.telegram.org/file/bot${env.SUPPORT_BOT_TOKEN}/${f.result.file_path}`);
  if (!fileRes.ok) return new Response("File fetch failed", { status: 502 });
  return new Response(fileRes.body, { headers: { "Content-Type": fileRes.headers.get("Content-Type") || "application/octet-stream" } });
}

export async function resetSupportState(env, uid) {
  await setState(env, String(uid), null, "ai");
}
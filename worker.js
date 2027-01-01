import { handleAdminMessage, handleAdminApi, handleAdminCallback, sweepExpiredSubmissions } from "./admin.js";
import { showEarnMenu, showCategory, checkTask, recordReaction } from "./tasks.js";
import { runMembershipSweep } from "./membership.js";
import { recordChatMember } from "./broadcast.js";
import { startAdSession, markClientComplete, providerPostback, AD_REWARD, getAdCooldown } from "./ads.js";
import { 
  startProofUpload, captureProofPhoto, finishProofUpload, 
  listProofTasks, promptProofUpload, receiveProof, 
  promptReport, receiveReportReason, handleAdvertiserCallback, receiveRejectReason 
} from "./verify.js";
import { handleSupportWebhook } from "./support-webhook.js";
import { askReferral, skipReferral, saveReferral, listBotTasks, showBotTask } from "./botlink.js";
import { recordOrderJoin, notifyCompleted } from "./orders.js";
import { showBoostTasks, checkBoost, expireBoosts } from "./boost.js";
import { handleInviteCommand } from "./invites.js";

const CHANNEL = "@DRAGONMarketplace";
const SUPPORT = "https://t.me/dragon_supports_bot";
const OWNER_ID = "8323896060";

const SUBSCRIBER_MIN_QTY = 50;
const QTY_PRESETS = [50, 100, 250, 500, 1000];

const CAMPAIGN_TYPES = {
  channel:   { label: "📢 Channel Promotion",       kind: "publishable", unit: 750 },
  group:     { label: "👥 Group Promotion",         kind: "publishable", unit: 750 },
  views:     { label: "👁 Post Views",              kind: "publishable", unit: 150 },
  reactions: { label: "❤️ Post Reactions",          kind: "reaction",    unit: 250 },
  bot:       { label: "🤖 Bot Promotion",           kind: "publishable", unit: 2500 },
  miniapp:   { label: "🧩 Mini App Promotion",      kind: "publishable", unit: 3000 },
  premium7:  { label: "⚡ Premium Boost (7 days)",  kind: "publishable", unit: 25000 },
  premium30: { label: "⚡ Premium Boost (30 days)", kind: "publishable", unit: 45000 }
};

const MENU = {
  "💰 My Balance": "balance",
  "🪙 Deposit": "deposit",
  "⚡ Earn DRAGON": "earn",
  "📢 Promote": "promote",
  "👥 Refer Friends": "refer",
  "📜 History": "history",
  "🆘 Support": "support"
};

const fmt = n => Number(n || 0).toLocaleString();

function esc(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function chatIdFromUsername(u) {
  u = String(u || "");
  if (u.startsWith("@")) return u;
  if (u.startsWith("c/")) return Number("-100" + u.slice(2));
  if (/^-?\d+$/.test(u)) return Number(u);
  return "@" + u;
}

function extractForwardedPost(message) {
  if (message.forward_origin) {
    const o = message.forward_origin;
    if (o.type === "channel" && o.chat) return { chat_id: o.chat.id, username: o.chat.username || null, message_id: o.message_id };
    if (o.type === "chat" && o.sender_chat) return { chat_id: o.sender_chat.id, username: o.sender_chat.username || null, message_id: o.message_id };
  }
  if (message.forward_from_chat && message.forward_from_message_id) {
    return { chat_id: message.forward_from_chat.id, username: message.forward_from_chat.username || null, message_id: message.forward_from_message_id };
  }
  return null;
}

function destinationFromForward(fwd) {
  if (fwd.username) return { destination: `https://t.me/${fwd.username}/${fwd.message_id}`, chat_username: fwd.username, post_id: String(fwd.message_id) };
  const idStr = String(fwd.chat_id);
  const shortId = idStr.replace(/^-100/, "");
  return { destination: `https://t.me/c/${shortId}/${fwd.message_id}`, chat_username: `c/${shortId}`, post_id: String(fwd.message_id) };
}

async function telegram(env, method, data) {
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
  });
  const result = await response.json();
  if (!result.ok) console.log("TELEGRAM ERROR", method, JSON.stringify(result));
  return result;
}

async function sendMessage(env, chatId, text, keyboard = null, extra = {}) {
  const data = { chat_id: chatId, text, parse_mode: "HTML", ...extra };
  if (keyboard) data.reply_markup = keyboard;
  return telegram(env, "sendMessage", data);
}

async function deleteMessage(env, chatId, messageId) {
  return telegram(env, "deleteMessage", { chat_id: chatId, message_id: messageId });
}

async function hmacHex(key, message) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, enc.encode(message));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
}

async function makeAdToken(env, userId) {
  const ts = String(Math.floor(Date.now() / 1000));
  const user = String(userId);
  const sig = await hmacHex(env.BOT_TOKEN, `ad:${user}:${ts}`);
  return { user, ts, sig };
}

async function verifyAdToken(env, user, ts, sig) {
  if (!user || !ts || !sig) return false;
  const age = Math.floor(Date.now() / 1000) - Number(ts);
  if (!(age >= -60 && age <= 3600)) return false;
  const expected = await hmacHex(env.BOT_TOKEN, `ad:${user}:${ts}`);
  return expected === sig;
}

async function menuKeyboard(env, userId) {
  const t = await makeAdToken(env, userId);
  const adsUrl = `${env.PUBLIC_BASE_URL}/ads.html?u=${t.user}&ts=${t.ts}&sig=${t.sig}`;
  return {
    keyboard: [
      [{ text: "💰 My Balance" }, { text: "🎬 Watch Ads", web_app: { url: adsUrl } }],
      [{ text: "🪙 Deposit" }, { text: "⚡ Earn DRAGON" }],
      [{ text: "📢 Promote" }, { text: "👥 Refer Friends" }],
      [{ text: "📜 History" }, { text: "🆘 Support" }]
    ],
    resize_keyboard: true, is_persistent: true
  };
}

function promoKeyboard() {
  return { inline_keyboard: [
    [{ text: "➕ Create New Task", callback_data: "promo_new" }],
    [{ text: "📋 My Tasks", callback_data: "promo_mytasks" }, { text: "💲 Pricing", callback_data: "promo_pricing" }],
    [{ text: "⬅️ Back to Main Menu", callback_data: "menu" }]
  ]};
}

function cancelKeyboard() { return { inline_keyboard: [[{ text: "✖️ Cancel", callback_data: "promo_cancel" }]] }; }

async function getMainForceChannel(env) {
  try {
    const row = await env.DB.prepare(`SELECT username, title FROM force_channels WHERE is_main = 1 LIMIT 1`).first();
    return { username: row?.username || CHANNEL, title: row?.title || "Official Channel" };
  } catch { return { username: CHANNEL, title: "Official Channel" }; }
}

async function getExtraForceChannels(env) {
  try {
    const rows = await env.DB.prepare(`SELECT id, username, title FROM force_channels WHERE is_main = 0 ORDER BY id ASC`).all();
    return rows.results || [];
  } catch { return []; }
}

async function isMemberSingle(env, chatUsername, userId) {
  const chatId = chatUsername.startsWith("@") ? chatUsername : "@" + chatUsername;
  const result = await telegram(env, "getChatMember", { chat_id: chatId, user_id: userId });
  if (!result.ok) return false;
  return ["member", "administrator", "creator"].includes(result.result.status);
}

async function isAllMembers(env, userId) {
  const main = await getMainForceChannel(env);
  if (!(await isMemberSingle(env, main.username, userId))) return false;
  const extras = await getExtraForceChannels(env);
  for (const ch of extras) if (!(await isMemberSingle(env, ch.username, userId))) return false;
  return true;
}

async function registerUser(env, user, referrer = null) {
  const id = String(user.id);
  await env.DB.prepare(`INSERT OR IGNORE INTO users (telegram_id, username, first_name, joined_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`).bind(id, user.username || "", user.first_name || "").run();
  await env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(id).run();
  if (referrer && String(referrer) !== id) {
    const exists = await env.DB.prepare(`SELECT telegram_id FROM users WHERE telegram_id = ?`).bind(String(referrer)).first();
    if (exists) await env.DB.prepare(`INSERT OR IGNORE INTO referrals (referrer_id, referred_id, created_at) VALUES (?, ?, CURRENT_TIMESTAMP)`).bind(String(referrer), id).run();
  }
}

async function payQualifiedReferrals(env, referrerId) {
  const rows = await env.DB.prepare(`SELECT referred_id FROM referrals WHERE referrer_id = ? AND reward_status = 'qualified'`).bind(String(referrerId)).all();
  for (const r of rows.results || []) {
    const lock = await env.DB.prepare(`UPDATE referrals SET reward_status = 'paid' WHERE referrer_id = ? AND referred_id = ? AND reward_status = 'qualified'`).bind(String(referrerId), r.referred_id).run();
    if (!lock.meta || lock.meta.changes !== 1) continue;
    await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(String(referrerId)),
      env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(2500, String(referrerId)),
      env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`).bind(String(referrerId), 2500, "Referral reward: " + r.referred_id)
    ]);
  }
}

async function earnBlockedUntil(env, userId) {
  const row = await env.DB.prepare(`SELECT earn_block_until FROM users WHERE telegram_id = ?`).bind(String(userId)).first();
  const until = Number(row?.earn_block_until || 0);
  return until > Math.floor(Date.now() / 1000) ? until : null;
}

function earnBlockText(until) {
  if (until > 2000000000) return "🚫 Earning is paused indefinitely because you left a channel early.\n\nPlease contact support to be pardoned.";
  const date = new Date(until * 1000).toUTCString();
  return `🚫 Earning is paused for you until ${date}.`;
}

async function showJoinMessage(env, chatId, firstName = "") {
  const name = firstName ? `, <b>${esc(firstName)}</b>` : "";
  const main = await getMainForceChannel(env);
  const extras = await getExtraForceChannels(env);
  const buttons = [];
  buttons.push([{ text: `📢 Join ${main.title}`, url: "https://t.me/" + main.username.replace(/^@/, "") }]);
  for (const ch of extras) {
    const label = ch.title ? `📢 Join ${ch.title}` : `📢 Join ${ch.username}`;
    buttons.push([{ text: label, url: "https://t.me/" + ch.username.replace(/^@/, "") }]);
  }
  buttons.push([{ text: "✅ I Have Joined", callback_data: "check_join" }]);

  return sendMessage(env, chatId,
    `🐉 <b>WELCOME TO DRAGON MARKETPLACE</b> 🐉\n<i>Earn. Promote. Grow.</i>\n\n` +
    `Hello${name}! Join ${extras.length ? "all required channels" : "our official channel"} below to unlock earning.\n\n` +
    `🔥 <b>What you get:</b>\n• 🎬 Watch Ads → 100 DRAGON\n• 📢 Join → 750 DRAGON\n• 👁 View → 150 DRAGON\n• ❤️ React → 250 DRAGON\n• 🤖 Test Bots → up to 3,000 DRAGON\n• 👥 Refer Friends → 2,500 DRAGON each`,
    { inline_keyboard: buttons });
}

async function showHome(env, chatId, userId, firstName = "") {
  const keyboard = await menuKeyboard(env, userId);
  const name = firstName ? `, <b>${esc(firstName)}</b>` : "";
  return sendMessage(env, chatId,
    `🐉 <b>DRAGON MARKETPLACE</b> 🐉\n<i>Earn. Promote. Grow.</i>\n\nWelcome back${name}!\n\n` +
    `Choose an option below.`,
    keyboard);
}

async function getBalance(env, userId) {
  return env.DB.prepare(`SELECT available, reserved FROM balances WHERE telegram_id = ?`).bind(String(userId)).first();
}

// ---------- VIEWS ----------
const VIEW_WAIT_SEC = 12;

async function liveViewTasks(env) {
  const rows = await env.DB.prepare(`
    SELECT t.id, t.title, t.chat_username, t.reward, t.message_id, c.advertiser_id
    FROM tasks t JOIN campaigns c ON c.id = t.campaign_id JOIN campaign_reserves r ON r.campaign_id = c.id
    WHERE t.status = 'active' AND t.kind = 'view' AND c.status = 'active' AND r.status = 'active'
      AND r.spent + t.reward <= r.reserved
    ORDER BY t.id DESC LIMIT 20
  `).all();
  return rows.results || [];
}

async function creditViewTask(env, chatId, user, taskId) {
  const uid = String(user.id);
  const task = await env.DB.prepare(`SELECT id, title, chat_username, reward, message_id, campaign_id FROM tasks WHERE id = ?`).bind(taskId).first();
  if (!task) return;
  const claimed = await env.DB.prepare(`SELECT 1 FROM view_claims WHERE telegram_id = ? AND task_id = ?`).bind(uid, taskId).first();
  if (claimed) return;
  const reserve = await env.DB.prepare(`SELECT advertiser_id, reserved, spent FROM campaign_reserves WHERE campaign_id = ? AND status = 'active'`).bind(task.campaign_id).first();
  if (!reserve || reserve.spent + task.reward > reserve.reserved) return;
  if (String(reserve.advertiser_id) === uid) return;
  const reward = Number(task.reward);

  const claim = await env.DB.prepare(`INSERT OR IGNORE INTO view_claims (task_id, campaign_id, telegram_id, post_id) VALUES (?, ?, ?, ?)`).bind(taskId, task.campaign_id, uid, String(task.message_id)).run();
  if (!claim.meta || claim.meta.changes !== 1) return;

  const spend = await env.DB.prepare(`UPDATE campaign_reserves SET spent = spent + ? WHERE campaign_id = ? AND status = 'active' AND spent + ? <= reserved`).bind(reward, task.campaign_id, reward).run();
  if (!spend.meta || spend.meta.changes !== 1) {
    await env.DB.prepare(`DELETE FROM view_claims WHERE task_id = ? AND telegram_id = ?`).bind(taskId, uid).run();
    return;
  }

  const after = await env.DB.prepare(`SELECT reserved, spent FROM campaign_reserves WHERE campaign_id = ?`).bind(task.campaign_id).first();
  const finished = after && after.spent >= after.reserved;

  const steps = [
    env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(uid),
    env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(reward, uid),
    env.DB.prepare(`UPDATE balances SET reserved = reserved - ? WHERE telegram_id = ?`).bind(reward, String(reserve.advertiser_id)),
    env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`).bind(uid, reward, "View reward: " + task.title),
    env.DB.prepare(`UPDATE referrals SET reward_status = 'qualified', qualified_at = CURRENT_TIMESTAMP WHERE referred_id = ? AND reward_status = 'pending'`).bind(uid),
    env.DB.prepare(`DELETE FROM view_attempts WHERE telegram_id = ? AND task_id = ?`).bind(uid, taskId)
  ];
  if (finished) steps.push(
    env.DB.prepare(`UPDATE campaign_reserves SET status = 'completed' WHERE campaign_id = ?`).bind(task.campaign_id),
    env.DB.prepare(`UPDATE campaigns SET status = 'completed' WHERE id = ?`).bind(task.campaign_id),
    env.DB.prepare(`UPDATE tasks SET status = 'completed' WHERE campaign_id = ?`).bind(task.campaign_id));

  await env.DB.batch(steps);

  const bal = await env.DB.prepare(`SELECT available FROM balances WHERE telegram_id = ?`).bind(uid).first();
  const postNum = task.message_id || task.id;
  await sendMessage(env, chatId,
    `💰 You have earned <b>${fmt(reward)} DRAGON</b> for viewing the post #${postNum}!\n💰 Your balance: <b>${fmt(bal?.available)} DRAGON</b>`,
    { inline_keyboard: [
      [{ text: "> Next Post", callback_data: "earn_views" }],
      [{ text: "❌ Report", callback_data: `proof_report_${taskId}` }],
      [{ text: "⬅️ Back", callback_data: "earn_back" }]
    ]});
}

async function handleViewCallback(env, chatId, user, data, ctx) {
  const uid = String(user.id);

  if (data === "earn_views") {
    const tasks = await liveViewTasks(env);
    const open = [];
    for (const t of tasks) {
      if (String(t.advertiser_id) === uid) continue;
      const done = await env.DB.prepare(`SELECT 1 FROM view_claims WHERE task_id = ? AND telegram_id = ?`).bind(t.id, uid).first();
      if (!done) open.push(t);
    }
    if (!open.length) return sendMessage(env, chatId, "No view tasks available right now.", { inline_keyboard: [[{ text: "⬅️ Back", callback_data: "earn_back" }]] });
    const buttons = open.map(v => [{ text: `+${v.reward} · ${v.title}`, callback_data: `view_start_${v.id}` }]);
    return sendMessage(env, chatId, "👁 <b>Views</b>\n\nTap a task below.", { inline_keyboard: [...buttons, [{ text: "⬅️ Back", callback_data: "earn_back" }]] });
  }

  if (data.startsWith("view_start_")) {
    const taskId = Number(data.replace("view_start_", ""));
    const task = await env.DB.prepare(`
      SELECT t.id, t.title, t.chat_username, t.reward, t.message_id, t.campaign_id, t.adv_msg_id, c.advertiser_id
      FROM tasks t JOIN campaigns c ON c.id = t.campaign_id
      WHERE t.id = ? AND t.kind = 'view' AND t.status = 'active'
    `).bind(taskId).first();
    if (!task) return sendMessage(env, chatId, "❌ Task unavailable.");
    const claimed = await env.DB.prepare(`SELECT 1 FROM view_claims WHERE telegram_id = ? AND task_id = ?`).bind(uid, taskId).first();
    if (claimed) return sendMessage(env, chatId, "✅ You already claimed this task.");
    const reserve = await env.DB.prepare(`SELECT advertiser_id, reserved, spent FROM campaign_reserves WHERE campaign_id = ? AND status = 'active'`).bind(task.campaign_id).first();
    if (!reserve || reserve.spent + task.reward > reserve.reserved) return sendMessage(env, chatId, "This campaign has no funds left.");
    if (String(reserve.advertiser_id) === uid) return sendMessage(env, chatId, "You cannot complete your own campaign.");

    const openUrl = task.chat_username.startsWith("c/")
      ? `https://t.me/c/${task.chat_username.slice(2)}/${task.message_id}`
      : `https://t.me/${task.chat_username}/${task.message_id}`;

    let shown = false;
    if (task.message_id && task.chat_username) {
      const fromChat = chatIdFromUsername(task.chat_username);
      const fwd = await telegram(env, "forwardMessage", { chat_id: chatId, from_chat_id: fromChat, message_id: Number(task.message_id) });
      if (fwd.ok) shown = true;
    }
    if (!shown && task.adv_msg_id && task.advertiser_id) {
      const fwd2 = await telegram(env, "forwardMessage", { chat_id: chatId, from_chat_id: String(task.advertiser_id), message_id: Number(task.adv_msg_id) });
      if (fwd2.ok) shown = true;
    }
    if (!shown) {
      const prev = await sendMessage(env, chatId, openUrl, null, { disable_web_page_preview: false });
      if (prev.ok) shown = true;
    }
    if (!shown) return sendMessage(env, chatId, "❌ Could not load the post. Try again later.", { inline_keyboard: [[{ text: "⬅️ Back", callback_data: "earn_views" }]] });

    await env.DB.prepare(`INSERT OR REPLACE INTO view_attempts (telegram_id, task_id, started_at) VALUES (?, ?, strftime('%s','now'))`).bind(uid, taskId).run();

    ctx.waitUntil((async () => {
      await new Promise(r => setTimeout(r, VIEW_WAIT_SEC * 1000));
      try { await creditViewTask(env, chatId, user, taskId); } catch (e) { console.log("VIEW CREDIT ERROR", String(e)); }
    })());
    return;
  }
  return sendMessage(env, chatId, "Unknown view action.", { inline_keyboard: [[{ text: "👁 Views", callback_data: "earn_views" }], [{ text: "⬅️ Back", callback_data: "earn_back" }]] });
}

// ---------- PROMOTE ----------
function validateDestination(type, raw) {
  let text = String(raw || "").trim();
  text = text.split('?')[0];
  if (type === "channel" || type === "group" || type === "premium7" || type === "premium30") {
    text = text.replace(/^(?:https?:\/\/)?(?:www\.)?t\.me\/boost\//i, "https://t.me/");
    const m = text.match(/^(?:https?:\/\/)?(?:www\.)?t\.me\/([A-Za-z][A-Za-z0-9_]{4,})$|^@([A-Za-z][A-Za-z0-9_]{4,})$/i);
    return m ? "https://t.me/" + (m[1] || m[2]) : null;
  }
  if (type === "bot") {
    const m = text.match(/^(?:https:\/\/)?t\.me\/([A-Za-z][A-Za-z0-9_]{3,}bot)$|^@([A-Za-z][A-Za-z0-9_]{3,}bot)$/i);
    return m ? "https://t.me/" + (m[1] || m[2]) : null;
  }
  if (type === "miniapp") {
    const m = text.match(/^(?:https:\/\/)?t\.me\/([A-Za-z][A-Za-z0-9_]{4,})\/([A-Za-z0-9_-]{2,64})$/i);
    return m ? "https://t.me/" + m[1] + "/" + m[2] : null;
  }
  if (type === "reactions" || type === "views") {
    const m = text.match(/^(?:https:\/\/)?t\.me\/([A-Za-z][A-Za-z0-9_]{4,}|c\/\d+)\/(\d+)$/i);
    return m ? "https://t.me/" + m[1] + "/" + m[2] : null;
  }
  return null;
}

// Returns the original boost link (e.g. https://t.me/boost/name) if the raw text had one, else null
function rawBoostLink(raw) {
  const t = String(raw || "").trim().split('?')[0];
  const m = t.match(/^(?:https?:\/\/)?(?:www\.)?t\.me\/boost\/([A-Za-z][A-Za-z0-9_]{4,})$/i);
  return m ? "https://t.me/boost/" + m[1] : null;
}

function usernameFromDestination(destination) {
  const m = String(destination || "").match(/t\.me\/([A-Za-z0-9_]+)/i);
  return m ? m[1] : null;
}

function parsePostDestination(destination) {
  const m = String(destination || "").match(/t\.me\/(c\/\d+|[A-Za-z][A-Za-z0-9_]{4,})\/(\d+)$/i);
  return m ? { chat_username: m[1], post_id: m[2] } : null;
}

function priceFor(type, quantity) {
  const info = CAMPAIGN_TYPES[type];
  if (!info || info.unit === null) return null;
  return quantity * info.unit;
}

function botIdFromToken(env) { return Number(String(env.BOT_TOKEN).split(":")[0]); }

async function botIsAdminIn(env, destination) {
  const username = usernameFromDestination(destination);
  if (!username) return false;
  const r = await telegram(env, "getChatMember", { chat_id: "@" + username, user_id: botIdFromToken(env) });
  if (!r.ok) return false;
  return r.result.status === "administrator" || r.result.status === "creator";
}

async function getDraft(env, id) { return env.DB.prepare(`SELECT * FROM promo_drafts WHERE telegram_id = ?`).bind(String(id)).first(); }

async function saveDraft(env, id, d) {
  await env.DB.prepare(`
    INSERT OR REPLACE INTO promo_drafts (telegram_id, step, campaign_type, destination, description, quantity, proofs, boost_url, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
  `).bind(String(id), d.step, d.campaign_type || null, d.destination || null, d.description || null, d.quantity || null, d.proofs || "[]", d.boost_url || null).run();
}

async function deleteDraft(env, id) { await env.DB.prepare(`DELETE FROM promo_drafts WHERE telegram_id = ?`).bind(String(id)).run(); }

async function showPromoteMainMenu(env, chatId, user) {
  const id = String(user.id); const balance = await getBalance(env, id);
  const keyboard = { inline_keyboard: [
    [{ text: "📢 Channel", callback_data: "promo_type_channel" }, { text: "👥 Group", callback_data: "promo_type_group" }],
    [{ text: "👁 Post", callback_data: "promo_type_views" }, { text: "🤖 Bot", callback_data: "promo_type_bot" }],
    [{ text: "⚡ Premium boost", callback_data: "promo_type_premium" }, { text: "❤️ Reactions", callback_data: "promo_type_reactions" }],
    [{ text: "⚙️ Auto-task settings", callback_data: "promo_autotask" }],
    [{ text: "📋 My Tasks", callback_data: "promo_mytasks" }, { text: "⬅️ Back", callback_data: "menu" }]
  ]};
  return sendMessage(env, chatId, `📢 <b>Promote</b>\n\nWhat do you want to promote?\n\n💰 Balance: <b>${fmt(balance?.available)} DRAGON</b>`, keyboard);
}

async function showPremiumBoostChoice(env, chatId) {
  return sendMessage(env, chatId, "⚡ <b>Premium Boost</b>\n\nChoose duration:\n• <b>7 Days</b> — 25,000 DRAGON / subscriber\n• <b>30 Days</b> — 45,000 DRAGON / subscriber",
    { inline_keyboard: [
      [{ text: "⚡ 7 Days — 25,000 DRAGON/sub", callback_data: "promo_type_premium7" }],
      [{ text: "⚡ 30 Days — 45,000 DRAGON/sub", callback_data: "promo_type_premium30" }],
      [{ text: "✖️ Cancel", callback_data: "promo_cancel" }]
    ]});
}

// Manage tasks: one button per active or paused task, with its own type emoji
async function showMyTasksMenu(env, chatId, user) {
  const id = String(user.id); const balance = await getBalance(env, id);
  const taskRows = await env.DB.prepare(`
    SELECT c.id, c.campaign_type, c.quantity, c.unit_price, c.total_cost, c.status, COALESCE(r.spent, 0) AS spent
    FROM campaigns c LEFT JOIN campaign_reserves r ON r.campaign_id = c.id
    WHERE c.advertiser_id = ? AND c.status IN ('active', 'paused')
    ORDER BY c.id DESC LIMIT 30
  `).bind(id).all();
  const list = taskRows.results || [];
  const rows = [];
  for (const c of list) {
    const done = c.unit_price ? Math.floor(Number(c.spent) / Number(c.unit_price)) : 0;
    const typeIcon = c.campaign_type === 'views' ? '👁' : c.campaign_type === 'reactions' ? '❤️' : c.campaign_type === 'bot' ? '🤖' : c.campaign_type === 'miniapp' ? '🧩' : (c.campaign_type === 'premium7' || c.campaign_type === 'premium30') ? '⚡' : '📢';
    const st = c.status === 'active' ? '▶️' : '⏸';
    rows.push([{ text: `${st} #${c.id} ${typeIcon} ${fmt(done)}/${fmt(c.quantity)} · ${fmt(c.total_cost)}💰`, callback_data: `promo_task_${c.id}` }]);
  }
  rows.push([{ text: "In progress", callback_data: "promo_status_active" }, { text: "Finished", callback_data: "promo_status_completed" }, { text: "Paused", callback_data: "promo_status_paused" }]);
  rows.push([{ text: "Check of completed tasks (reactions)", callback_data: "promo_check_reactions" }]);
  rows.push([{ text: "Check of completed tasks (bots)", callback_data: "promo_check_bots" }]);
  rows.push([{ text: "➕ Create New Task", callback_data: "promo_new" }]);
  rows.push([{ text: "💲 Pricing", callback_data: "promo_pricing" }, { text: "⬅️ Back", callback_data: "promote" }]);
  const noActiveNote = list.length === 0 ? "No active tasks.\n\n" : "";
  return sendMessage(env, chatId, `📋 <b>Manage your tasks</b>\n\n${noActiveNote}Available balance: <b>${fmt(balance?.available)} DRAGON</b>\nReserved: ${fmt(balance?.reserved)} DRAGON`, { inline_keyboard: rows });
}

async function showTaskList(env, chatId, user, filterStatus = 'active', typeFilter = null) {
  const id = String(user.id);
  let sql = `SELECT c.id, c.campaign_type, c.destination, c.quantity, c.unit_price, c.total_cost, c.status, COALESCE(r.reserved, 0) AS reserved, COALESCE(r.spent, 0) AS spent FROM campaigns c LEFT JOIN campaign_reserves r ON r.campaign_id = c.id WHERE c.advertiser_id = ? AND c.status != 'cancelled'`;
  const binds = [id];
  if (filterStatus === 'active') sql += ` AND c.status = 'active'`;
  else if (filterStatus === 'completed') sql += ` AND c.status = 'completed'`;
  else if (filterStatus === 'paused') sql += ` AND c.status = 'paused'`;
  if (typeFilter === 'view') sql += ` AND c.campaign_type = 'views'`;
  else if (typeFilter === 'bot') sql += ` AND c.campaign_type IN ('bot','miniapp')`;
  else if (typeFilter === 'join') sql += ` AND c.campaign_type IN ('channel','group','reactions','premium7','premium30')`;
  sql += ` ORDER BY c.id DESC LIMIT 15`;
  const rows = await env.DB.prepare(sql).bind(...binds).all();
  const list = rows.results || [];
  const title = typeFilter === 'view' ? '👁 View Tasks' : typeFilter === 'bot' ? '🤖 Bot / Mini App Tasks' : typeFilter === 'join' ? '📢 Channel / Group / Reaction Tasks' : filterStatus === 'completed' ? '✅ Finished' : filterStatus === 'paused' ? '⏸ Paused' : '▶️ In Progress';
  if (!list.length) return sendMessage(env, chatId, `📋 <b>${title}</b>\n\nNo tasks found.`, { inline_keyboard: [[{ text: "➕ Create New Task", callback_data: "promo_new" }], [{ text: "⬅️ Back", callback_data: "promo_mytasks" }]] });
  const buttons = list.map(c => {
    const done = c.unit_price ? Math.floor(Number(c.spent) / Number(c.unit_price)) : 0;
    const icon = c.campaign_type === 'views' ? '👁' : c.campaign_type === 'reactions' ? '❤️' : c.campaign_type === 'bot' ? '🤖' : c.campaign_type === 'miniapp' ? '🧩' : c.campaign_type === 'premium7' || c.campaign_type === 'premium30' ? '⚡' : '📢';
    const st = c.status === 'active' ? '▶️' : c.status === 'paused' ? '⏸' : '✅';
    return [{ text: `${st} #${c.id} ${icon} ${fmt(done)}/${fmt(c.quantity)} · ${fmt(c.total_cost)}💰`, callback_data: `promo_task_${c.id}` }];
  });
  buttons.push([{ text: "➕ Create New Task", callback_data: "promo_new" }]);
  buttons.push([{ text: "⬅️ Back", callback_data: "promo_mytasks" }]);
  return sendMessage(env, chatId, `📋 <b>${title}</b>`, { inline_keyboard: buttons });
}

async function showTaskDetail(env, chatId, user, campaignId, note = "") {
  const id = String(user.id);
  const c = await env.DB.prepare(`SELECT c.*, COALESCE(r.reserved, 0) AS reserved, COALESCE(r.spent, 0) AS spent FROM campaigns c LEFT JOIN campaign_reserves r ON r.campaign_id = c.id WHERE c.id = ? AND c.advertiser_id = ? AND c.status != 'cancelled'`).bind(Number(campaignId), id).first();
  if (!c) return sendMessage(env, chatId, "❌ Task not found.", { inline_keyboard: [[{ text: "📋 My Tasks", callback_data: "promo_mytasks" }]] });
  const done = c.unit_price ? Math.floor(Number(c.spent) / Number(c.unit_price)) : 0;
  const statusIcon = c.status === 'active' ? '▶️ In Progress' : c.status === 'paused' ? '⏸ Paused' : c.status === 'completed' ? '✅ Finished' : '❌ Cancelled';
  const unitLabel = c.campaign_type === 'views' ? 'post views' : c.campaign_type === 'reactions' ? 'reactions' : c.campaign_type === 'bot' ? 'bot starts' : c.campaign_type === 'miniapp' ? 'mini app actions' : c.campaign_type === 'premium7' ? 'Premium 7d' : c.campaign_type === 'premium30' ? 'Premium 30d' : 'members';
  const taskDisplay = await env.DB.prepare(`SELECT display_url FROM tasks WHERE campaign_id = ? LIMIT 1`).bind(c.id).first();
  const postUrl = String(c.campaign_type).startsWith('premium') ? boostView(c.campaign_type, c.destination) : (taskDisplay?.display_url) || (c.destination.startsWith('http') ? c.destination : 'https://t.me/' + String(c.destination).replace(/^@/, ''));
  let text = (note ? note + "\n\n" : "") + `📋 <b>Task #${c.id}</b>\nStatus: ${statusIcon}\n• ${fmt(c.quantity)} ${unitLabel}\n• Reward: ${fmt(c.unit_price)} DRAGON/unit\n• Completed: ${fmt(done)}/${fmt(c.quantity)}\n\n🔗 ${esc(boostView(c.campaign_type, c.destination))}`;
  const accessLine = (c.campaign_type === 'premium7' || c.campaign_type === 'premium30') ? "\n• Access: Telegram Premium only" : "";
  text = text.replace("\n\n🔗 ", accessLine + "\n\n🔗 ");
  const added = await env.DB.prepare(`SELECT COALESCE(SUM(quantity), 0) AS n FROM admin_deliveries WHERE campaign_id = ?`).bind(c.id).first().catch(() => null);
  if (added?.n) text += `\n\nAdded by admin: ${fmt(added.n)}`;
  const buttons = [[{ text: "↗️ Show post", url: postUrl }]];
  const isJoinType = c.campaign_type === 'channel' || c.campaign_type === 'group' || c.campaign_type === 'premium7' || c.campaign_type === 'premium30';
  const isProofType = c.campaign_type === 'bot' || c.campaign_type === 'miniapp' || c.campaign_type === 'reactions';
  if (isJoinType) {
    buttons.push([{ text: "👥 Audience: Coming soon", callback_data: `promo_audience_${c.id}` }]);
    buttons.push([{ text: "👤 Account type", callback_data: `promo_acctype_${c.id}` }]);
  }
  if (isProofType) buttons.push([{ text: "🔎 Check completions", callback_data: `promo_checkcomp_${c.id}` }]);
  if (c.status === 'active') {
    buttons.push([{ text: "➕ Add Execution", callback_data: `promo_add_funds_${c.id}` }]);
    buttons.push([{ text: "⏸ Pause", callback_data: `promo_pause_${c.id}` }, { text: "🗑 Delete", callback_data: `promo_delete_${c.id}` }]);
  } else if (c.status === 'paused') {
    buttons.push([{ text: "▶️ Resume", callback_data: `promo_resume_${c.id}` }]);
    buttons.push([{ text: "🗑 Delete", callback_data: `promo_delete_${c.id}` }]);
  }
  buttons.push([{ text: "⬅️ Back", callback_data: "promo_mytasks" }]);
  return sendMessage(env, chatId, text, { inline_keyboard: buttons });
}

async function showAccountTypeMenu(env, chatId, campaignId) {
  return sendMessage(env, chatId, "👤 <b>Account type</b>", { inline_keyboard: [
    [{ text: "1 All users", callback_data: `promo_acctype_set_${campaignId}` }],
    [{ text: "2 Telegram Premium only", callback_data: `promo_acctype_set_${campaignId}` }],
    [{ text: "⬅️ Back", callback_data: `promo_task_${campaignId}` }]
  ]});
}

// Lists proofs still waiting for the advertiser (pending_advertiser) for one task
async function showCheckCompletions(env, chatId, user, campaignId) {
  const id = String(user.id);
  const camp = await env.DB.prepare(`SELECT id, campaign_type FROM campaigns WHERE id = ? AND advertiser_id = ?`).bind(Number(campaignId), id).first();
  if (!camp) return sendMessage(env, chatId, "❌ Task not found.");
  const isReaction = camp.campaign_type === "reactions";
  const rows = await env.DB.prepare(`
    SELECT s.id, s.telegram_id, s.proof_file_id, s.task_id
    FROM task_submissions s JOIN tasks t ON t.id = s.task_id
    WHERE t.campaign_id = ? AND s.status = 'pending_advertiser'
    ORDER BY s.id ASC LIMIT 20
  `).bind(camp.id).all();
  const list = rows.results || [];
  if (!list.length) return sendMessage(env, chatId, "No completions waiting for your review.", { inline_keyboard: [[{ text: "⬅️ Back", callback_data: `promo_task_${camp.id}` }]] });
  for (const s of list) {
    const buttons = isReaction
      ? [[{ text: "✅ Pay", callback_data: `adv_pay_${s.id}` }], [{ text: "❌ Reject", callback_data: `adv_reject_${s.id}` }]]
      : [[{ text: "✅ Pay", callback_data: `adv_pay_${s.id}` }], [{ text: "📤 Submit to review", callback_data: `adv_submit_${s.id}` }]];
    await telegram(env, "sendPhoto", { chat_id: chatId, photo: s.proof_file_id, caption: `Completion №${s.id} · user <code>${s.telegram_id}</code>`, parse_mode: "HTML", reply_markup: { inline_keyboard: buttons } });
  }
  return sendMessage(env, chatId, "Review the completions above.", { inline_keyboard: [[{ text: "⬅️ Back", callback_data: `promo_task_${camp.id}` }]] });
}

async function pauseCampaign(env, chatId, user, campaignId) {
  const id = String(user.id);
  const c = await env.DB.prepare(`SELECT id, status FROM campaigns WHERE id = ? AND advertiser_id = ?`).bind(Number(campaignId), id).first();
  if (!c) return sendMessage(env, chatId, "❌ Task not found.");
  if (c.status !== 'active') return sendMessage(env, chatId, "Only active tasks can be paused.");
  await env.DB.batch([env.DB.prepare(`UPDATE campaigns SET status = 'paused' WHERE id = ?`).bind(c.id), env.DB.prepare(`UPDATE tasks SET status = 'paused' WHERE campaign_id = ?`).bind(c.id)]);
  return showTaskDetail(env, chatId, user, campaignId);
}

async function resumeCampaign(env, chatId, user, campaignId) {
  const id = String(user.id);
  const c = await env.DB.prepare(`SELECT id, status FROM campaigns WHERE id = ? AND advertiser_id = ?`).bind(Number(campaignId), id).first();
  if (!c) return sendMessage(env, chatId, "❌ Task not found.");
  if (c.status !== 'paused') return sendMessage(env, chatId, "Only paused tasks can be resumed.");
  await env.DB.batch([env.DB.prepare(`UPDATE campaigns SET status = 'active' WHERE id = ?`).bind(c.id), env.DB.prepare(`UPDATE tasks SET status = 'active' WHERE campaign_id = ?`).bind(c.id)]);
  return showTaskDetail(env, chatId, user, campaignId);
}

async function showPromoCheck(env, chatId, user, kind) {
  const id = String(user.id);
  if (kind === 'reactions') {
    const rows = await env.DB.prepare(`SELECT c.id, c.quantity, c.total_cost, c.status, COALESCE(r.spent,0) AS spent, c.unit_price FROM campaigns c LEFT JOIN campaign_reserves r ON r.campaign_id = c.id WHERE c.advertiser_id = ? AND c.campaign_type = 'reactions' AND c.status != 'cancelled' ORDER BY c.id DESC LIMIT 15`).bind(id).all();
    const list = rows.results || [];
    if (!list.length) return sendMessage(env, chatId, "No reaction tasks found.", { inline_keyboard: [[{ text: "⬅️ Back", callback_data: "promo_mytasks" }]] });
    const lines = list.map(c => `• #${c.id} — ${fmt(c.unit_price ? Math.floor(Number(c.spent)/Number(c.unit_price)) : 0)}/${fmt(c.quantity)} reactions (${c.status})`);
    return sendMessage(env, chatId, `❤️ <b>Completed Reaction Tasks</b>\n\n${lines.join("\n")}`, { inline_keyboard: [...list.map(c => [{ text: `#${c.id} · ${c.status}`, callback_data: `promo_task_${c.id}` }]), [{ text: "⬅️ Back", callback_data: "promo_mytasks" }]] });
  }
  if (kind === 'bots') {
    const rows = await env.DB.prepare(`SELECT c.id, c.quantity, c.total_cost, c.status, COALESCE(r.spent,0) AS spent, c.unit_price FROM campaigns c LEFT JOIN campaign_reserves r ON r.campaign_id = c.id WHERE c.advertiser_id = ? AND c.campaign_type IN ('bot','miniapp') AND c.status != 'cancelled' ORDER BY c.id DESC LIMIT 15`).bind(id).all();
    const list = rows.results || [];
    if (!list.length) return sendMessage(env, chatId, "No bot/miniapp tasks found.", { inline_keyboard: [[{ text: "⬅️ Back", callback_data: "promo_mytasks" }]] });
    const lines = list.map(c => `• #${c.id} — ${fmt(c.unit_price ? Math.floor(Number(c.spent)/Number(c.unit_price)) : 0)}/${fmt(c.quantity)} completed (${c.status})`);
    return sendMessage(env, chatId, `🤖 <b>Bot / Mini App Tasks</b>\n\n${lines.join("\n")}`, { inline_keyboard: [...list.map(c => [{ text: `#${c.id} · ${c.status}`, callback_data: `promo_task_${c.id}` }]), [{ text: "⬅️ Back", callback_data: "promo_mytasks" }]] });
  }
}

async function startCampaign(env, chatId, user) {
  await saveDraft(env, user.id, { step: "type" });
  const typeButtons = Object.entries(CAMPAIGN_TYPES).map(([key, t]) => [{ text: t.label, callback_data: "promo_type_" + key }]);
  return sendMessage(env, chatId, "➕ <b>Create New Task</b>\n\nStep 1 of 6: choose what you want to promote.", { inline_keyboard: [...typeButtons, [{ text: "✖️ Cancel", callback_data: "promo_cancel" }]] });
}

async function askDestination(env, chatId, campaignType) {
  if (campaignType === "views") return sendMessage(env, chatId, `👁 <b>Post Views</b> — Step 2 of 6\n\n📨 <b>Forward the post</b> from your channel or group to this bot.\n\nOr send the post link directly (e.g. <code>t.me/yourchannel/42</code>).`, cancelKeyboard());
  if (campaignType === "reactions") return sendMessage(env, chatId, `❤️ <b>Reactions</b> — Step 2 of 6\n\nSend the post link. Add bot as admin first.`, cancelKeyboard());
  if (campaignType === "bot") return sendMessage(env, chatId, `🤖 <b>Bot Promotion</b> — Step 2 of 6\n\nSend your bot link (e.g. <code>t.me/YourBot</code>).`, cancelKeyboard());
  if (campaignType === "miniapp") return sendMessage(env, chatId, `🧩 <b>Mini App Promotion</b> — Step 2 of 6\n\nSend your Mini App link (e.g. <code>t.me/YourBot/appname</code>).`, cancelKeyboard());
  if (campaignType === "premium7" || campaignType === "premium30") {
    const days = campaignType === "premium7" ? "7 Days" : "30 Days";
    return sendMessage(env, chatId, `⚡ <b>Premium Boost (${days})</b> — Step 2 of 6\n\nSend your channel link. Add bot as admin first.`, cancelKeyboard());
  }
  const isChannel = campaignType === "channel";
  const place = isChannel ? "Channel" : "Group";
  return sendMessage(env, chatId, `${isChannel ? "📢" : "👥"} <b>${place} Promotion</b> — Step 2 of 6\n\nSend your ${place.toLowerCase()} link. Add bot as admin first.`, cancelKeyboard());
}

async function askDescription(env, chatId) { return sendMessage(env, chatId, "📝 <b>Step 3 of 6</b>\n\nDescribe what users will receive or do (5 to 300 characters).", cancelKeyboard()); }
async function askQuantity(env, chatId) { return sendMessage(env, chatId, `🔢 <b>Step 5 of 6</b>\n\nChoose the number of people (minimum ${SUBSCRIBER_MIN_QTY}).`, { inline_keyboard: [QTY_PRESETS.slice(0, 3).map(n => ({ text: fmt(n), callback_data: "promo_qty_" + n })), QTY_PRESETS.slice(3).map(n => ({ text: fmt(n), callback_data: "promo_qty_" + n })), [{ text: "✏️ Custom quantity", callback_data: "promo_qty_custom" }], [{ text: "✖️ Cancel", callback_data: "promo_cancel" }]] }); }

// Premium boost orders are shown with their boost link
function boostView(type, destination) {
  return String(type).startsWith("premium") ? destination + "?boost" : destination;
}

async function showSummary(env, chatId, user, d) {
  const info = CAMPAIGN_TYPES[d.campaign_type];
  const total = priceFor(d.campaign_type, d.quantity);
  const balance = await getBalance(env, user.id);
  const available = Number(balance?.available || 0);
  const enough = available >= total;
  const keyboard = enough ? { inline_keyboard: [[{ text: "✅ Confirm and Publish", callback_data: "promo_confirm" }], [{ text: "✖️ Cancel Campaign", callback_data: "promo_cancel" }]] } : { inline_keyboard: [[{ text: "✖️ Cancel Campaign", callback_data: "promo_cancel" }]] };
  return sendMessage(env, chatId, "🧾 <b>Order Summary</b>\n\n" + `📌 Type: ${esc(info.label)}\n🔗 Destination: ${esc(boostView(d.campaign_type, d.destination))}\n📝 Description: ${esc(d.description)}\n👥 Quantity: ${fmt(d.quantity)}\n💰 Price per person: ${fmt(info.unit)} DRAGON\n💳 Total: <b>${fmt(total)} DRAGON</b>\n💼 Your available balance: ${fmt(available)} DRAGON\n\n` + (enough ? "Confirm to reserve this amount." : "⚠️ Insufficient balance."), keyboard);
}

async function createCampaign(env, chatId, user) {
  const id = String(user.id);
  const d = await getDraft(env, id);
  if (!d || d.step !== "summary") return showMyTasksMenu(env, chatId, user);
  const claimed = await env.DB.prepare(`DELETE FROM promo_drafts WHERE telegram_id = ? AND step = 'summary'`).bind(id).run();
  if (!claimed.meta || claimed.meta.changes !== 1) return sendMessage(env, chatId, "This campaign was already submitted.", promoKeyboard());
  const info = CAMPAIGN_TYPES[d.campaign_type];
  if (!info) return sendMessage(env, chatId, "❌ Unknown type.", promoKeyboard());
  const total = Number(d.quantity) * info.unit;
  if (!Number.isInteger(total) || total <= 0) return sendMessage(env, chatId, "❌ Invalid quantity.", promoKeyboard());
  let username = null, postId = null, advMsgId = null;
  const isReaction = d.campaign_type === "reactions";
  const isView = d.campaign_type === "views";
  const isProofKind = d.campaign_type === "bot" || d.campaign_type === "miniapp";
  if (isReaction || isView) {
    const parsed = parsePostDestination(d.destination);
    if (!parsed) return sendMessage(env, chatId, "❌ Invalid post link.", promoKeyboard());
    username = parsed.chat_username; postId = parsed.post_id;
    if (isView) { try { const meta = JSON.parse(d.proofs || "{}"); advMsgId = meta.adv_msg_id || null; } catch {} }
  } else { username = usernameFromDestination(d.destination); }
  if (!username) return sendMessage(env, chatId, "❌ Invalid destination.", promoKeyboard());
  const dup = await env.DB.prepare(`SELECT id FROM campaigns WHERE advertiser_id = ? AND destination = ? AND status = 'active' LIMIT 1`).bind(id, d.destination).first();
  if (dup) return sendMessage(env, chatId, `❌ Already have an active campaign for this (#${dup.id}).`, promoKeyboard());
  const move = await env.DB.prepare(`UPDATE balances SET available = available - ?, reserved = reserved + ? WHERE telegram_id = ? AND available >= ?`).bind(total, total, id, total).run();
  if (!move.meta || move.meta.changes !== 1) { const balance = await getBalance(env, id); return sendMessage(env, chatId, `❌ <b>Insufficient DRAGON.</b>\nRequired: ${fmt(total)} DRAGON\nAvailable: ${fmt(balance?.available)} DRAGON`, promoKeyboard()); }
  let campaignId = null, taskId = null;
  try {
    const result = await env.DB.prepare(`INSERT INTO campaigns (advertiser_id, campaign_type, destination, description, quantity, unit_price, total_cost, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', CURRENT_TIMESTAMP)`).bind(id, d.campaign_type, d.destination, d.description, Number(d.quantity), info.unit, total).run();
    campaignId = result.meta.last_row_id;
    if (!campaignId) throw new Error("no id");
    let taskTitle, taskKind;
    if (isReaction) { taskTitle = "React to @" + username + " post " + postId; taskKind = "reaction"; }
    else if (isView) { taskTitle = "View @" + username + " post " + postId; taskKind = "view"; }
    else if (d.campaign_type === "bot") { taskTitle = "Start @" + username; taskKind = "bot_start"; }
    else if (d.campaign_type === "miniapp") { taskTitle = "Use @" + username + " Mini App"; taskKind = "miniapp_action"; }
    else if (d.campaign_type === "premium7") { taskTitle = "⚡ Premium @" + username + " (7d)"; taskKind = "join"; }
    else if (d.campaign_type === "premium30") { taskTitle = "⚡ Premium @" + username + " (30d)"; taskKind = "join"; }
    else { taskTitle = "Join @" + username; taskKind = "join"; }
    const displayUrl = d.campaign_type.startsWith("premium") ? `https://t.me/${username}?boost` : d.destination || null;
    const taskResult = await env.DB.prepare(`INSERT INTO tasks (title, chat_username, reward, status, kind, campaign_id, message_id, adv_msg_id, display_url, created_at) VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`).bind(taskTitle, username, info.unit, taskKind, campaignId, postId ? Number(postId) : null, advMsgId, displayUrl).run();
    taskId = taskResult.meta.last_row_id;
    const steps = [
      env.DB.prepare(`INSERT INTO campaign_reserves (campaign_id, advertiser_id, reserved, spent, status, created_at) VALUES (?, ?, ?, 0, 'active', CURRENT_TIMESTAMP)`).bind(campaignId, id, total),
      env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`).bind(id, -total, "Campaign reserved #" + campaignId)
    ];
    if (isProofKind && taskId) steps.push(env.DB.prepare(`INSERT INTO task_proofs (task_id, advertiser_id, instructions, reference_screenshots) VALUES (?, ?, ?, ?)`).bind(taskId, id, d.description, d.proofs || "[]"));
    await env.DB.batch(steps);
  } catch (err) {
    console.log("CAMPAIGN CREATE FAILED", String(err?.stack || err));
    const undo = [env.DB.prepare(`UPDATE balances SET available = available + ?, reserved = reserved - ? WHERE telegram_id = ?`).bind(total, total, id)];
    if (campaignId) undo.push(env.DB.prepare(`DELETE FROM campaign_reserves WHERE campaign_id = ?`).bind(campaignId), env.DB.prepare(`DELETE FROM task_proofs WHERE task_id = ?`).bind(taskId), env.DB.prepare(`DELETE FROM tasks WHERE campaign_id = ?`).bind(campaignId), env.DB.prepare(`DELETE FROM campaigns WHERE id = ?`).bind(campaignId));
    await env.DB.batch(undo);
    return sendMessage(env, chatId, "❌ Failed. Your DRAGON was returned.", promoKeyboard());
  }
  return showTaskDetail(env, chatId, user, campaignId);
}

async function cancelCampaign(env, chatId, user, campaignId) {
  const id = String(user.id);
  const campaign = await env.DB.prepare(`SELECT id, status FROM campaigns WHERE id = ? AND advertiser_id = ?`).bind(Number(campaignId), id).first();
  if (!campaign) return sendMessage(env, chatId, "❌ Campaign not found.", { inline_keyboard: [[{ text: "📋 My Tasks", callback_data: "promo_mytasks" }]] });
  if (campaign.status !== "active" && campaign.status !== "paused") return sendMessage(env, chatId, "Already deleted.", { inline_keyboard: [[{ text: "📋 My Tasks", callback_data: "promo_mytasks" }]] });
  const reserve = await env.DB.prepare(`SELECT reserved, spent FROM campaign_reserves WHERE campaign_id = ? AND status = 'active'`).bind(campaign.id).first();
  let refund = 0;
  if (reserve) {
    refund = reserve.reserved - reserve.spent;
    const lock = await env.DB.prepare(`UPDATE campaign_reserves SET status = 'cancelled' WHERE campaign_id = ? AND status = 'active' AND spent = ?`).bind(campaign.id, reserve.spent).run();
    if (!lock.meta || lock.meta.changes !== 1) return sendMessage(env, chatId, "Changed. Try again.", { inline_keyboard: [[{ text: "📋 My Tasks", callback_data: "promo_mytasks" }]] });
  }
  const steps = [env.DB.prepare(`UPDATE campaigns SET status = 'cancelled' WHERE id = ?`).bind(campaign.id), env.DB.prepare(`UPDATE tasks SET status = 'cancelled' WHERE campaign_id = ?`).bind(campaign.id)];
  if (refund > 0) steps.push(env.DB.prepare(`UPDATE balances SET reserved = reserved - ?, available = available + ? WHERE telegram_id = ?`).bind(refund, refund, id), env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`).bind(id, refund, "Campaign refund #" + campaign.id));
  await env.DB.batch(steps);
  return sendMessage(env, chatId, `✅ <b>Campaign #${campaign.id} deleted</b>\n\nReturned: ${fmt(refund)} DRAGON`, { inline_keyboard: [[{ text: "📋 My Tasks", callback_data: "promo_mytasks" }], [{ text: "⬅️ Back to Promote", callback_data: "promote" }]] });
}

function pricingText() {
  return "💲 <b>Campaign Pricing</b>\n\n📢 Channel/Group Members: 750 DRAGON each\n👁 Post Views: 150 DRAGON each\n❤️ Post Reactions: 250 DRAGON each\n🤖 Bot Start: 2,500 DRAGON each\n🧩 Mini App Action: 3,000 DRAGON each\n⚡ Premium Boost 7d: 25,000 DRAGON each\n⚡ Premium Boost 30d: 45,000 DRAGON each\n\n📌 Minimum: " + SUBSCRIBER_MIN_QTY;
}

async function handlePromoCallback(env, chatId, user, data) {
  if (/^promo_(new|type_|confirm|add_funds_|resume_|qty_|refskip|proof_done)/.test(data) && await isSuspended(env, user.id)) {
    return sendMessage(env, chatId, NO_PROMOTE);
  }
  if (data.startsWith("promo_camp_cancel_")) return cancelCampaign(env, chatId, user, data.replace("promo_camp_cancel_", ""));
  if (data === "promo_menu" || data === "promo_mytasks") {
    await deleteDraft(env, user.id);
    return showMyTasksMenu(env, chatId, user);
  }
  if (data === "promo_new") return startCampaign(env, chatId, user);
  if (data === "promo_pricing") return sendMessage(env, chatId, pricingText(), { inline_keyboard: [[{ text: "⬅️ Back", callback_data: "promo_mytasks" }]] });
  if (data === "promo_autotask") return sendMessage(env, chatId, "⚙️ <b>Auto-task settings</b>\n\nComing soon.", { inline_keyboard: [[{ text: "⬅️ Back", callback_data: "promote" }]] });
  if (data === "promo_type_premium") return showPremiumBoostChoice(env, chatId);
  if (data === "promo_status_active") return showTaskList(env, chatId, user, 'active');
  if (data === "promo_status_completed") return showTaskList(env, chatId, user, 'completed');
  if (data === "promo_status_paused") return showTaskList(env, chatId, user, 'paused');
  if (data === "promo_list_views") return showTaskList(env, chatId, user, 'active', 'view');
  if (data === "promo_list_bots") return showTaskList(env, chatId, user, 'active', 'bot');
  if (data === "promo_list_joins") return showTaskList(env, chatId, user, 'active', 'join');
  if (data.startsWith("promo_audience_")) return sendMessage(env, chatId, "👥 <b>Audience</b>\n\nComing soon.", { inline_keyboard: [[{ text: "⬅️ Back", callback_data: `promo_task_${data.replace("promo_audience_", "")}` }]] });
  if (data.startsWith("promo_acctype_set_")) return sendMessage(env, chatId, "👤 <b>Account type</b>\n\nComing soon.", { inline_keyboard: [[{ text: "⬅️ Back", callback_data: "promo_mytasks" }]] });
  if (data.startsWith("promo_acctype_")) return showAccountTypeMenu(env, chatId, data.replace("promo_acctype_", ""));
  if (data.startsWith("promo_checkcomp_")) return showCheckCompletions(env, chatId, user, data.replace("promo_checkcomp_", ""));
  if (data.startsWith("promo_task_")) return showTaskDetail(env, chatId, user, data.replace("promo_task_", ""));
  if (data.startsWith("promo_pause_")) return pauseCampaign(env, chatId, user, data.replace("promo_pause_", ""));
  if (data.startsWith("promo_resume_")) return resumeCampaign(env, chatId, user, data.replace("promo_resume_", ""));
  if (data.startsWith("promo_delete_")) return cancelCampaign(env, chatId, user, data.replace("promo_delete_", ""));
  if (data.startsWith("promo_add_funds_")) {
    const campaignId = data.replace("promo_add_funds_", "");
    await saveDraft(env, user.id, { step: "edit_add_funds", destination: String(campaignId) });
    return sendMessage(env, chatId, `➕ <b>Add Execution</b>\n\nSend how many extra units for Task #${campaignId}.`, cancelKeyboard());
  }
  if (data === "promo_check_reactions") return showPromoCheck(env, chatId, user, 'reactions');
  if (data === "promo_check_bots") return showPromoCheck(env, chatId, user, 'bots');
  if (data === "promo_confirm") return createCampaign(env, chatId, user);
  if (data === "promo_proof_done") return finishProofUpload(env, chatId, user);
  if (data === "promo_cancel") { await deleteDraft(env, user.id); return showPromoteMainMenu(env, chatId, user); }
  const draft = await getDraft(env, user.id);
  if (data.startsWith("promo_type_")) {
    const key = data.replace("promo_type_", "");
    if (!CAMPAIGN_TYPES[key]) return sendMessage(env, chatId, "❌ Unknown type.", promoKeyboard());
    await saveDraft(env, user.id, { step: "destination", campaign_type: key });
    return askDestination(env, chatId, key);
  }
  if (data === "promo_refskip") {
    if (draft?.step !== "referral_link") return showPromoteMainMenu(env, chatId, user);
    return skipReferral(env, chatId, user, draft);
  }
  if (data === "promo_qty_custom") { if (!draft) return showPromoteMainMenu(env, chatId, user); await saveDraft(env, user.id, { ...draft, step: "quantity_custom" }); return sendMessage(env, chatId, `Type the number of people (min ${SUBSCRIBER_MIN_QTY}).`, cancelKeyboard()); }
  if (data.startsWith("promo_qty_")) {
    const n = Number(data.replace("promo_qty_", ""));
    if (!draft || draft.step !== "quantity" || !Number.isInteger(n)) return showMyTasksMenu(env, chatId, user);
    const next = { ...draft, step: "summary", quantity: n };
    await saveDraft(env, user.id, next);
    return showSummary(env, chatId, user, next);
  }
  return showMyTasksMenu(env, chatId, user);
}

async function checkChatForPromotion(env, destination, advertiserId) {
  const username = usernameFromDestination(destination);
  if (!username) return { ok: false, msg: "❌ Invalid chat link." };

  const chat = await telegram(env, "getChat", { chat_id: "@" + username });
  if (!chat.ok) return { ok: false, msg: "❌ Chat not found. Check the link and try again." };

  const botCheck = await telegram(env, "getChatMember", { chat_id: "@" + username, user_id: botIdFromToken(env) });
  if (!botCheck.ok || !["administrator", "creator"].includes(botCheck.result.status)) {
    return { ok: false, msg: "⚠️ <b>Admin Access Required</b>\n\nAdd <b>@dragon_promotion_bot</b> as admin, then send the link again." };
  }

  const advCheck = await telegram(env, "getChatMember", { chat_id: "@" + username, user_id: Number(advertiserId) });
  if (!advCheck.ok || !["administrator", "creator"].includes(advCheck.result.status)) {
    return { ok: false, msg: "❌ You are not an admin of this chat, so you can't promote it." };
  }

  return { ok: true, msg: "✅ Verified: you and the bot are admins of this chat." };
}

async function handleDraftText(env, chatId, user, draft, text) {
  if (await isSuspended(env, user.id)) {
    await deleteDraft(env, user.id);
    return sendMessage(env, chatId, NO_PROMOTE);
  }
  if (draft.step === "edit_add_funds") {
    const n = Number(text.replace(/[,\s]/g, ""));
    if (!Number.isInteger(n) || n < 1 || n > 1000000) return sendMessage(env, chatId, "❌ Enter a whole number above 0.", cancelKeyboard());
    const cid = Number(draft.destination);
    const c = await env.DB.prepare(`SELECT id, campaign_type, unit_price, status FROM campaigns WHERE id = ? AND advertiser_id = ?`).bind(cid, String(user.id)).first();
    if (!c) { await deleteDraft(env, user.id); return showMyTasksMenu(env, chatId, user); }
    if (c.status !== 'active' && c.status !== 'paused') { await deleteDraft(env, user.id); return sendMessage(env, chatId, "❌ Task cannot be edited.", { inline_keyboard: [[{ text: "📋 My Tasks", callback_data: "promo_mytasks" }]] }); }
    const fallbackUnit = CAMPAIGN_TYPES[c.campaign_type]?.unit || 0;
    const unitPrice = Number(c.unit_price) || fallbackUnit;
    if (!unitPrice || unitPrice <= 0) { await deleteDraft(env, user.id); return sendMessage(env, chatId, "❌ Invalid price. Delete and recreate.", cancelKeyboard()); }
    const extra = n * unitPrice;
    const uid = String(user.id);
    const bal = await env.DB.prepare(`SELECT available FROM balances WHERE telegram_id = ?`).bind(uid).first();
    const available = Number(bal?.available || 0);
    if (available < extra) return sendMessage(env, chatId, `❌ <b>Insufficient balance.</b>\nNeed: ${fmt(extra)} DRAGON\nAvailable: ${fmt(available)} DRAGON`, cancelKeyboard());
    const move = await env.DB.prepare(`UPDATE balances SET available = available - ?, reserved = reserved + ? WHERE telegram_id = ? AND available >= ?`).bind(extra, extra, uid, extra).run();
    if (!move.meta || move.meta.changes !== 1) return sendMessage(env, chatId, `❌ <b>Insufficient balance.</b>`, cancelKeyboard());
    try {
      await env.DB.batch([
        env.DB.prepare(`UPDATE campaigns SET quantity = quantity + ?, total_cost = total_cost + ?, unit_price = ? WHERE id = ?`).bind(n, extra, unitPrice, cid),
        env.DB.prepare(`UPDATE campaign_reserves SET reserved = reserved + ? WHERE campaign_id = ? AND status = 'active'`).bind(extra, cid),
        env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`).bind(uid, -extra, "Add execution to task #" + cid)
      ]);
    } catch (err) {
      await env.DB.prepare(`UPDATE balances SET available = available + ?, reserved = reserved - ? WHERE telegram_id = ?`).bind(extra, extra, uid).run();
      return sendMessage(env, chatId, "❌ Failed. Balance refunded.", cancelKeyboard());
    }
    await deleteDraft(env, user.id);
    return showTaskDetail(env, chatId, user, cid, `✅ Added <b>${fmt(n)}</b> units for <b>${fmt(extra)} DRAGON</b>.\nNew available: <b>${fmt(available - extra)} DRAGON</b>.`);
  }
  if (draft.step === "destination") {
    const normalized = validateDestination(draft.campaign_type, text);
    if (!normalized) return sendMessage(env, chatId, "❌ Invalid link.", cancelKeyboard());
    const isChatType = ["channel", "group", "premium7", "premium30", "reactions"].includes(draft.campaign_type);
    if (isChatType) {
      const check = await checkChatForPromotion(env, normalized, user.id);
      if (!check.ok) return sendMessage(env, chatId, check.msg, cancelKeyboard());
      await sendMessage(env, chatId, check.msg);
    }
    if (draft.campaign_type === "views") {
      const parsed = parsePostDestination(normalized);
      if (!parsed) return sendMessage(env, chatId, "❌ Forward the post or send a link like <code>t.me/yourchannel/42</code>", cancelKeyboard());
    }
    if (draft.campaign_type === "bot" || draft.campaign_type === "miniapp") {
      await saveDraft(env, user.id, { ...draft, step: "referral_link", destination: normalized });
      return askReferral(env, chatId, draft.campaign_type);
    }
    const boostUrl = rawBoostLink(text);
    await saveDraft(env, user.id, { ...draft, step: "description", destination: normalized, boost_url: boostUrl });
    return askDescription(env, chatId);
  }
  if (draft.step === "referral_link") return saveReferral(env, chatId, user, draft, text);
  if (draft.step === "description") {
    if (text.length < 5 || text.length > 300) return sendMessage(env, chatId, "❌ Description must be 5 to 300 characters.", cancelKeyboard());
    if (draft.campaign_type === "bot" || draft.campaign_type === "miniapp") return startProofUpload(env, chatId, user, { ...draft, step: "description", description: text });
    await saveDraft(env, user.id, { ...draft, step: "quantity", description: text });
    return askQuantity(env, chatId);
  }
  if (draft.step === "proof_upload") return sendMessage(env, chatId, "Please send a photo, or tap Done / Cancel.", { inline_keyboard: [[{ text: "✅ Done", callback_data: "promo_proof_done" }], [{ text: "✖️ Cancel", callback_data: "promo_cancel" }]] });
  if (draft.step === "quantity_custom") {
    const cleaned = text.replace(/[,\s]/g, "");
    const n = Number(cleaned);
    if (!/^\d+$/.test(cleaned) || n < SUBSCRIBER_MIN_QTY || n > 1000000) return sendMessage(env, chatId, `❌ Enter a number from ${fmt(SUBSCRIBER_MIN_QTY)} to 1,000,000.`, cancelKeyboard());
    const next = { ...draft, step: "summary", quantity: n };
    await saveDraft(env, user.id, next);
    return showSummary(env, chatId, user, next);
  }
  return sendMessage(env, chatId, "Please use the buttons above, or tap Cancel.", cancelKeyboard());
}

// ---------- NEW USER BONUS (funded pool only) ----------
async function claimWelcomeBonus(env, chatId, user) {
  const uid = String(user.id);

  const already = await env.DB.prepare(`SELECT 1 FROM bonus_claims WHERE telegram_id = ?`).bind(uid).first();
  if (already) return;

  const pool = await env.DB.prepare(`SELECT status, remaining, bonus_per_user FROM bonus_pool WHERE id = 1`).first();
  if (!pool || pool.status !== "active") return;

  const amount = Number(pool.bonus_per_user);
  if (!amount || Number(pool.remaining) < amount) {
    await env.DB.prepare(`UPDATE bonus_pool SET status = 'empty', updated_at = CURRENT_TIMESTAMP WHERE id = 1 AND remaining < bonus_per_user`).run();
    return;
  }

  const take = await env.DB.prepare(`UPDATE bonus_pool SET remaining = remaining - ?, claims = claims + 1, updated_at = CURRENT_TIMESTAMP WHERE id = 1 AND status = 'active' AND remaining >= ?`)
    .bind(amount, amount).run();
  if (!take.meta || take.meta.changes !== 1) return;

  const claim = await env.DB.prepare(`INSERT OR IGNORE INTO bonus_claims (telegram_id, amount, created_at) VALUES (?, ?, CURRENT_TIMESTAMP)`)
    .bind(uid, amount).run();
  if (!claim.meta || claim.meta.changes !== 1) {
    await env.DB.prepare(`UPDATE bonus_pool SET remaining = remaining + ?, claims = claims - 1 WHERE id = 1`).bind(amount).run();
    return;
  }

  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(uid),
    env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(amount, uid),
    env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`).bind(uid, amount, "Welcome bonus (pool)")
  ]);

  const after = await env.DB.prepare(`SELECT remaining FROM bonus_pool WHERE id = 1`).first();
  await sendMessage(env, chatId,
    `🎁 <b>Welcome bonus credited</b>\n\nYou received <b>${fmt(amount)} DRAGON</b> from the limited new-user bonus pool.\nPool remaining: <b>${fmt(after?.remaining)} DRAGON</b>.\n\nThe bonus is once per user while the pool lasts.`);
}

// ---------- MAIN ACTIONS ----------
// Banned users cannot use the bot. Suspended users can earn but cannot promote
async function isBanned(env, userId) {
  const row = await env.DB.prepare(`SELECT 1 FROM banned_users WHERE telegram_id = ?`).bind(String(userId)).first().catch(() => null);
  return !!row;
}

// Banned users can still reach support to appeal
function sendBanned(env, chatId) {
  const username = env.SUPPORT_BOT_USERNAME || "dragon_supports_bot";
  return sendMessage(env, chatId, "⛔ You are banned.\n\nIf this was a mistake, contact admin.",
    { inline_keyboard: [[{ text: "🆘 Contact Admin", url: `https://t.me/${username}` }]] });
}

async function isSuspended(env, userId) {
  const row = await env.DB.prepare(`SELECT status FROM users WHERE telegram_id = ?`).bind(String(userId)).first();
  return row?.status === "suspended";
}

const NO_PROMOTE = "🚫 Your account is suspended, so you can't promote. You can still earn.";

async function handleAction(env, chatId, user, action) {
  if (action === "promote" && await isSuspended(env, user.id)) return sendMessage(env, chatId, NO_PROMOTE);
  if (action === "menu") return showHome(env, chatId, user.id, user.first_name);
  if (action === "promote") return showPromoteMainMenu(env, chatId, user);
  if (action === "balance") {
    const balance = await getBalance(env, user.id);
    return sendMessage(env, chatId, `💰 <b>Main Balance</b>\n\nAvailable: <b>${fmt(balance?.available)} DRAGON</b>\nReserved: ${fmt(balance?.reserved)} DRAGON`);
  }
  if (action === "deposit") {
    return sendMessage(env, chatId, "🪙 <b>Choose a deposit network</b>\n\nMinimum deposit: 5 USDT equivalent.", { inline_keyboard: [[{ text: "₿ Bitcoin (BTC)", callback_data: "dep_btc" }], [{ text: "💵 USDT TRC20", callback_data: "dep_trc20" }], [{ text: "💵 USDT BEP20", callback_data: "dep_bep20" }]] });
  }
  if (action === "dep_btc" || action === "dep_trc20" || action === "dep_bep20") {
    const networks = {
      dep_btc: { name: "Bitcoin (BTC)", address: env.BTC_ADDRESS, warning: "Send only BTC." },
      dep_trc20: { name: "USDT TRC20", address: env.USDT_TRC20_ADDRESS, warning: "Send only TRC20 USDT." },
      dep_bep20: { name: "USDT BEP20", address: env.USDT_BEP20_ADDRESS, warning: "Send only BEP20 USDT." }
    };
    const net = networks[action];
    await sendMessage(env, chatId, "⏳ Loading address...");
    await new Promise(r => setTimeout(r, 1500));
    return sendMessage(env, chatId, "🪙 <b>" + net.name + " address</b>\n\n<code>" + (net.address || "Not configured") + "</code>\n\n⚠️ " + net.warning + "\n\nMinimum deposit: 5 USDT equivalent.");
  }
  if (action === "earn") {
    const blockedUntil = await earnBlockedUntil(env, user.id);
    if (blockedUntil) return sendMessage(env, chatId, earnBlockText(blockedUntil));
    return showEarnMenu(env, chatId, user);
  }
  if (action === "refer") {
    await payQualifiedReferrals(env, user.id);
    const link = `https://t.me/${env.BOT_USERNAME}?start=${user.id}`;
    const invited = await env.DB.prepare(`SELECT COUNT(*) AS total FROM referrals WHERE referrer_id = ?`).bind(String(user.id)).first();
    const qualified = await env.DB.prepare(`SELECT COUNT(*) AS total FROM referrals WHERE referrer_id = ? AND reward_status IN ('qualified', 'paid')`).bind(String(user.id)).first();
    const earned = await env.DB.prepare(`SELECT COALESCE(SUM(amount), 0) AS total FROM ledger WHERE telegram_id = ? AND description LIKE 'Referral%'`).bind(String(user.id)).first();
    return sendMessage(env, chatId, `👥 <b>Invite Friends</b>\n\nYour link:\n${link}\n\n📊 <b>Your referral stats</b>\nInvited: ${fmt(invited?.total)}\nQualified: ${fmt(qualified?.total)}\nReferral DRAGON earned: ${fmt(earned?.total)}\n\nReward: 2,500 DRAGON per friend.`);
  }
  if (action === "history") {
    const rows = await env.DB.prepare(`SELECT amount, description FROM ledger WHERE telegram_id = ? ORDER BY id DESC LIMIT 10`).bind(String(user.id)).all();
    const history = rows.results || [];
    if (!history.length) return sendMessage(env, chatId, "📜 No transactions yet.");
    return sendMessage(env, chatId, "📜 <b>Recent History</b>\n\n" + history.map(item => `${item.amount > 0 ? "+" : ""}${item.amount} DRAGON — ${esc(item.description)}`).join("\n"));
  }
  if (action === "support") {
    const username = env.SUPPORT_BOT_USERNAME || "dragon_supports_bot";
    return sendMessage(env, chatId,
      "🆘 <b>DRAGON Support</b>\n\nTap the button below to open our dedicated support bot.\nIt answers instantly and connects you to a human if needed.",
      { inline_keyboard: [[{ text: "💬 Open Support Bot", url: `https://t.me/${username}` }]] });
  }
}

async function handleCallback(env, callback, ctx) {
  const data = callback.data;
  const chatId = callback.message.chat.id;
  const messageId = callback.message.message_id;
  const user = callback.from;
  await telegram(env, "answerCallbackQuery", { callback_query_id: callback.id });
  if (await isBanned(env, user.id)) return sendBanned(env, chatId);
  if (messageId) await deleteMessage(env, chatId, messageId);

  if (String(user.id) === OWNER_ID && (data.startsWith("adm_") || data.startsWith("bc_"))) {
    if (await handleAdminCallback(env, chatId, user, data)) return;
  }
  if (data.startsWith("adv_")) return handleAdvertiserCallback(env, chatId, user, data);
  if (data.startsWith("proof_send_")) return promptProofUpload(env, chatId, user, data.replace("proof_send_", ""));
  if (data.startsWith("proof_report_")) return promptReport(env, chatId, user, data.replace("proof_report_", ""));
  if (data === "check_join") {
    if (!(await isAllMembers(env, user.id))) return sendMessage(env, chatId, "❌ Please join all required channels first.");
    await registerUser(env, user);
    return showHome(env, chatId, user.id, user.first_name);
  }
  if (!(await isAllMembers(env, user.id))) return showJoinMessage(env, chatId, user.first_name);
  await registerUser(env, user);

  if (data === "earn_views" || data.startsWith("view_")) return handleViewCallback(env, chatId, user, data, ctx);

  if (data.startsWith("earn_cat_") || data === "earn_back" || data.startsWith("task_check_")) {
    const blockedUntil = await earnBlockedUntil(env, user.id);
    if (blockedUntil) return sendMessage(env, chatId, earnBlockText(blockedUntil));
  }
  if (data.startsWith("bot_open_")) {
    const blocked = await earnBlockedUntil(env, user.id);
    if (blocked) return sendMessage(env, chatId, earnBlockText(blocked));
    return showBotTask(env, chatId, user, data.replace("bot_open_", ""));
  }
  if (data === "earn_cat_bots_ordinary") return listBotTasks(env, chatId, user);
  if (data === "earn_cat_miniapp" || data === "earn_cat_bots_webapp") return listBotTasks(env, chatId, user, "miniapp_action");
  if (data === "earn_cat_boost") return showBoostTasks(env, chatId, user);
  if (data.startsWith("task_check_") && await checkBoost(env, chatId, user, data.replace("task_check_", ""))) return;
  if (data.startsWith("earn_cat_")) return showCategory(env, chatId, user, data.replace("earn_cat_", ""));
  if (data === "earn_back") return showEarnMenu(env, chatId, user);
  if (data.startsWith("task_check_")) return checkTask(env, chatId, user, data.replace("task_check_", ""));
  if (data.startsWith("promo_")) return handlePromoCallback(env, chatId, user, data);
  return handleAction(env, chatId, user, data);
}

async function handleMessage(env, message, ctx) {
  const chatId = message.chat.id;
  const user = message.from;
  if (!user) return;
  if (await isBanned(env, user.id)) return sendBanned(env, chatId);

  if (String(user.id) === OWNER_ID && message.chat.type === "private" && message.text) {
    if (await handleInviteCommand(env, chatId, message.text.trim())) return;
  }

  if (String(user.id) === OWNER_ID) {
    if (await handleAdminMessage(env, message)) return;
  }

  const fwd = extractForwardedPost(message);
  if (fwd) {
    const draft = await getDraft(env, user.id);
    if (draft && draft.step === "destination" && draft.campaign_type === "views") {
      const destInfo = destinationFromForward(fwd);
      const meta = JSON.stringify({ adv_msg_id: message.message_id, source_chat_id: fwd.chat_id, source_msg_id: fwd.message_id });
      await saveDraft(env, user.id, { ...draft, step: "description", destination: destInfo.destination, proofs: meta });
      return askDescription(env, chatId);
    }
  }

  if (message.photo && message.photo.length) {
    const photo = message.photo[message.photo.length - 1];
    const uid = String(user.id);
    const campaignDraft = await getDraft(env, uid);
    if (campaignDraft && campaignDraft.step === "proof_upload") return captureProofPhoto(env, chatId, user, campaignDraft, photo);
    const proofDraft = await env.DB.prepare(`SELECT * FROM proof_upload_drafts WHERE telegram_id = ?`).bind(uid).first();
    if (proofDraft && Number(proofDraft.task_id) > 0) return receiveProof(env, chatId, user, Number(proofDraft.task_id), photo, ctx);
    return;
  }

  if (!message.text) return;
  const text = message.text.trim();

  const rejectDraftAdv = await getDraft(env, user.id);
  if (rejectDraftAdv && rejectDraftAdv.step === "reject_reason") return receiveRejectReason(env, chatId, user, rejectDraftAdv, text);

  const reportDraft = await env.DB.prepare(`SELECT * FROM user_report_drafts WHERE telegram_id = ?`).bind(String(user.id)).first();
  if (reportDraft && text.length > 0) return receiveReportReason(env, chatId, user, text);

  if (text.startsWith("/start")) {
    const referrer = text.split(/\s+/)[1] || null;
    await deleteDraft(env, user.id);
    await env.DB.prepare(`DELETE FROM proof_upload_drafts WHERE telegram_id = ?`).bind(String(user.id)).run();
    if (!(await isAllMembers(env, user.id))) {
      await registerUser(env, user, referrer);
      return showJoinMessage(env, chatId, user.first_name);
    }
    await registerUser(env, user, referrer);
    await claimWelcomeBonus(env, chatId, user);
    return showHome(env, chatId, user.id, user.first_name);
  }

  if (!(await isAllMembers(env, user.id))) return showJoinMessage(env, chatId, user.first_name);
  await registerUser(env, user);

  if (MENU[text]) {
    await deleteDraft(env, user.id);
    return handleAction(env, chatId, user, MENU[text]);
  }

  const draft = await getDraft(env, user.id);
  if (draft) return handleDraftText(env, chatId, user, draft, text);

  if (text === "/balance") return handleAction(env, chatId, user, "balance");
  if (text === "/support" || text === "/help") return handleAction(env, chatId, user, "support");
  return showHome(env, chatId, user.id, user.first_name);
}

// ---------- WEB APP AUTH ----------
async function verifyWebApp(initData, botToken) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const checkString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join("\n");
  const encoder = new TextEncoder();
  const secretKey = await crypto.subtle.importKey("raw", encoder.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const secret = await crypto.subtle.sign("HMAC", secretKey, encoder.encode(botToken));
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const calculated = await crypto.subtle.sign("HMAC", key, encoder.encode(checkString));
  const calculatedHash = [...new Uint8Array(calculated)].map(b => b.toString(16).padStart(2, "0")).join("");
  if (calculatedHash !== hash) return null;
  const authDate = Number(params.get("auth_date"));
  if (!authDate || Date.now() / 1000 - authDate > 86400) return null;
  try { return JSON.parse(params.get("user")); } catch { return null; }
}

async function identifyUser(request, env) {
  const initData = request.headers.get("X-Telegram-Init-Data");
  if (initData) {
    const user = await verifyWebApp(initData, env.BOT_TOKEN);
    if (user?.id) { await registerUser(env, user); return String(user.id); }
  }
  const adUser = request.headers.get("X-Ad-User");
  const adTs = request.headers.get("X-Ad-Ts");
  const adSig = request.headers.get("X-Ad-Sig");
  if (await verifyAdToken(env, adUser, adTs, adSig)) {
    await env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(adUser).run();
    return adUser;
  }
  return null;
}

async function handleApi(request, env) {
  const id = await identifyUser(request, env);
  if (!id) return Response.json({ error: "Unauthorized" }, { status: 401 });
  if (await isBanned(env, id)) return Response.json({ error: "Banned" }, { status: 403 });
  const url = new URL(request.url);
  if (url.pathname === "/api/me") {
    const balance = await getBalance(env, id);
    const cooldownLeft = await getAdCooldown(env, id);
    return Response.json({ available: balance?.available || 0, adReward: AD_REWARD, cooldownLeft });
  }
  if (url.pathname === "/api/ad/start" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
    const sessionId = String(body.sessionId || "");
    if (!/^[a-zA-Z0-9-]{10,100}$/.test(sessionId)) return Response.json({ error: "Invalid session" }, { status: 400 });
    const result = await startAdSession(env, id, sessionId);
    if (!result.ok) {
      if (result.cooldownLeft) return Response.json({ error: "Cooldown active.", cooldownLeft: result.cooldownLeft }, { status: 429 });
      if (result.dailyLimit) return Response.json({ error: result.error, reason: "daily_limit" }, { status: 429 });
      return Response.json({ error: result.error || "Duplicate session" }, { status: 409 });
    }
    return Response.json({ ok: true });
  }
  if (url.pathname === "/api/ad/complete" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
    const sessionId = String(body.sessionId || "");
    if (!/^[a-zA-Z0-9-]{10,100}$/.test(sessionId)) return Response.json({ error: "Invalid session" }, { status: 400 });
    const result = await markClientComplete(env, id, sessionId);
    if (!result.ok && result.reason === "unknown_session") return Response.json({ error: "Unknown session" }, { status: 404 });
    if (!result.ok && result.reason === "too_fast") return Response.json({ error: result.error, reason: "too_fast", elapsed: result.elapsed, minWatch: result.minWatch }, { status: 429 });
    if (!result.ok && result.reason === "daily_limit") return Response.json({ error: result.error, reason: "daily_limit" }, { status: 429 });
    if (result.rewarded) return Response.json({ success: true, reward: result.reward, cooldownLeft: result.cooldownLeft, available: result.available, message: "100 DRAGON credited to your main balance." });
    return Response.json({ success: true, pending: true, message: "Waiting for confirmation." });
  }
  return Response.json({ error: "Not found" }, { status: 404 });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return Response.json({ status: "online", app: "DRAGON Marketplace" });
    if (url.pathname === "/ads-postback" && request.method === "GET") return providerPostback(env, Object.fromEntries(url.searchParams.entries()));

    if (url.pathname === "/view-redirect") {
      const taskId = url.searchParams.get("task");
      const uid = url.searchParams.get("user");
      if (taskId && uid) {
        const task = await env.DB.prepare(`SELECT chat_username, message_id FROM tasks WHERE id = ?`).bind(taskId).first();
        if (task) return Response.redirect(`https://t.me/${task.chat_username}/${task.message_id}`, 302);
      }
      return new Response("Invalid link", { status: 400 });
    }

    if (url.pathname === "/support-webhook" && request.method === "POST") {
      return handleSupportWebhook(request, env, ctx);
    }

    if (url.pathname === "/telegram-webhook" && request.method === "POST") {
      const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (!env.WEBHOOK_SECRET || secret !== env.WEBHOOK_SECRET) return new Response("Unauthorized", { status: 401 });
      const update = await request.json();
      console.log("UPDATE KEYS", Object.keys(update).join(","), "CHAT", JSON.stringify(update.my_chat_member?.chat || null));
      try {
        if (update.message) await handleMessage(env, update.message, ctx);
        if (update.callback_query) await handleCallback(env, update.callback_query, ctx);
        if (update.message_reaction) await recordReaction(env, update.message_reaction);
        if (update.my_chat_member) await recordChatMember(env, update.my_chat_member);
        if (update.chat_member) await recordOrderJoin(env, update.chat_member);
      } catch (error) {
        console.log("UPDATE ERROR", String(error));
        const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id;
        if (chatId) {
          await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chat_id: chatId, text: "⚠️ BOT ERROR: " + String(error) })
          });
        }
      }
      return new Response("OK");
    }

    if (url.pathname.startsWith("/admin-api/")) return handleAdminApi(request, env, ctx);
    if (url.pathname.startsWith("/api/")) return handleApi(request, env);
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("DRAGON Marketplace is running.");
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(Promise.all([runMembershipSweep(env), sweepExpiredSubmissions(env), expireBoosts(env), notifyCompleted(env)]));
  }
};

import { handleAdminMessage, handleAdminApi } from "./admin.js";
import { showEarnMenu, showCategory, checkTask, recordReaction } from "./tasks.js";
import { runMembershipSweep } from "./membership.js";

const CHANNEL = "@DRAGONMarketplace";
const SUPPORT = "https://t.me/dragon_supports_bot";
const AD_REWARD = 100;
const ADMIN_ID = "8323896060";
const VIEW_REWARD = 150;
const VIEW_WAIT_MS = 12000;

const SUBSCRIBER_MIN_QTY = 50;
const QTY_PRESETS = [50, 100, 250, 500, 1000];

const CAMPAIGN_TYPES = {
  channel: { label: "📢 Channel Promotion", kind: "publishable", unit: 750 },
  group: { label: "👥 Group Promotion", kind: "publishable", unit: 750 },
  bot: { label: "🤖 Bot Promotion (coming soon)", kind: "priced_only", unit: 2500 },
  miniapp: { label: "🧩 Mini App Promotion (coming soon)", kind: "priced_only", unit: 3000 },
  views: { label: "👁 Post Views", kind: "publishable", unit: 150 },
  reactions: { label: "❤️ Post Reactions (pricing not set)", kind: "unpriced", unit: null }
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
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function telegram(env, method, data) {
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
  const result = await response.json();
  if (!result.ok) console.log("TELEGRAM ERROR", method, JSON.stringify(result));
  return result;
}
async function sendMessage(env, chatId, text, keyboard = null) {
  const data = { chat_id: chatId, text, parse_mode: "HTML" };
  if (keyboard) data.reply_markup = keyboard;
  return telegram(env, "sendMessage", data);
}
async function forwardPost(env, chatId, fromChatId, messageId) {
  return telegram(env, "forwardMessage", { chat_id: chatId, from_chat_id: fromChatId, message_id: messageId });
}
async function ensureReportsTable(env) {
  try {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER, reporter_id TEXT, reporter_username TEXT, post_url TEXT, reason TEXT DEFAULT 'Reported post', status TEXT DEFAULT 'pending', created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS view_progress (telegram_id TEXT, task_id INTEGER, started_at INTEGER, token TEXT, PRIMARY KEY (telegram_id, task_id))`).run();
    // Migrate old table that has no token column
    try { await env.DB.prepare(`ALTER TABLE view_progress ADD COLUMN token TEXT`).run(); } catch {}
  } catch (e) { console.log("TABLE ERROR", String(e)); }
}

// ---------- VIEWS FLOW: FORWARD ONLY -> 12 SEC SILENT -> REWARD + NEXT ONLY IF TASK EXISTS ----------
async function getNextViewTask(env, userId) {
  await ensureReportsTable(env);
  const row = await env.DB.prepare(`
    SELECT t.* FROM tasks t
    LEFT JOIN task_claims c ON c.task_id = t.id AND c.telegram_id = ?
    LEFT JOIN view_progress p ON p.task_id = t.id AND p.telegram_id = ?
    WHERE t.kind = 'view' AND t.status = 'active' AND c.id IS NULL AND p.task_id IS NULL
    ORDER BY t.id ASC LIMIT 1
  `).bind(String(userId), String(userId)).first();
  return row || null;
}

async function creditViewReward(env, chatId, user, task, token) {
  // STOP FIX: if this is an old timer, stop. Do not continue.
  const prog = await env.DB.prepare(`SELECT token FROM view_progress WHERE telegram_id = ? AND task_id = ?`).bind(String(user.id), task?.id || 0).first();
  if (!prog || prog.token !== token) return;
  await env.DB.prepare(`DELETE FROM view_progress WHERE telegram_id = ? AND task_id = ?`).bind(String(user.id), task?.id || 0).run();
  const already = await env.DB.prepare(`SELECT id FROM task_claims WHERE task_id = ? AND telegram_id = ?`).bind(task?.id || 0, String(user.id)).first();
  if (already) return;
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(String(user.id)),
    env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(VIEW_REWARD, String(user.id)),
    env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`).bind(String(user.id), VIEW_REWARD, "Post view: " + (task?.title || task?.id || "")),
    env.DB.prepare(`INSERT OR IGNORE INTO task_claims (task_id, telegram_id, created_at) VALUES (?, ?, CURRENT_TIMESTAMP)`).bind(task?.id || 0, String(user.id)),
  ]);
  const bal = await getBalance(env, user.id);
  const nextTask = await getNextViewTask(env, user.id);
  if (!nextTask) {
    await sendMessage(env, chatId,
      `You earn +${VIEW_REWARD} DRAGON ✅\nBalance: <b>${fmt(bal?.available)} DRAGON</b>\n\nViewed: ${esc(task?.title || "Post")}\n\nNo more view posts for now. Check later.`,
      { inline_keyboard: [[{ text: "🚩 Report Post", callback_data: "view_report_" + (task?.id || 0) }]] }
    );
    return;
  }
  await sendMessage(env, chatId,
    `You earn +${VIEW_REWARD} DRAGON ✅\nBalance: <b>${fmt(bal?.available)} DRAGON</b>\n\nViewed: ${esc(task?.title || "Post")}`,
    { inline_keyboard: [
      [{ text: "➡️ Next Post", callback_data: "view_next" }],
      [{ text: "🚩 Report Post", callback_data: "view_report_" + (task?.id || 0) }]
    ]}
  );
}

async function startViews(env, chatId, user, ctx) {
  await ensureReportsTable(env);
  const inProgress = await env.DB.prepare(`SELECT task_id FROM view_progress WHERE telegram_id = ?`).bind(String(user.id)).first();
  if (inProgress) {
    return sendMessage(env, chatId, "Please wait, your current view is still counting. Your reward will arrive soon.");
  }
  const task = await getNextViewTask(env, user.id);
  if (!task) return sendMessage(env, chatId, "No new view post available now, check later. You have viewed all available posts.");
  const fromChat = task.chat_username ? "@" + task.chat_username : CHANNEL;
  const msgId = Number(task.post_id);
  if (!msgId) return sendMessage(env, chatId, "This view task has no post. Tap Next.");
  const token = Math.random().toString(36).slice(2) + Date.now().toString(36);
  try {
    await env.DB.prepare(`INSERT INTO view_progress (telegram_id, task_id, started_at, token) VALUES (?, ?, ?, ?)`).bind(String(user.id), task.id, Math.floor(Date.now()/1000), token).run();
  } catch { return sendMessage(env, chatId, "Please wait, your current view is still counting."); }
  const forwarded = await forwardPost(env, chatId, fromChat, msgId);
  if (!forwarded.ok) {
    await env.DB.prepare(`DELETE FROM view_progress WHERE telegram_id = ? AND task_id = ?`).bind(String(user.id), task.id).run();
    await sendMessage(env, chatId, `👁 View this post:\nhttps://t.me/${task.chat_username}/${task.post_id}\n\nIf the post does not open, wait for the next screen to report it.`);
    return;
  }
  // 12 SECONDS SILENT - no message, no buttons here
  if (ctx?.waitUntil) {
    ctx.waitUntil((async () => { await sleep(VIEW_WAIT_MS); await creditViewReward(env, chatId, user, task, token); })());
  } else {
    await sleep(VIEW_WAIT_MS);
    await creditViewReward(env, chatId, user, task, token);
  }
  return;
}

async function handleViewCallback(env, chatId, user, data, ctx) {
  if (data === "view_next" || data === "earn_views") return startViews(env, chatId, user, ctx);
  if (data.startsWith("view_report_")) {
    const taskId = Number(data.replace("view_report_", ""));
    const task = await env.DB.prepare(`SELECT * FROM tasks WHERE id = ?`).bind(taskId).first();
    const postUrl = `https://t.me/${task?.chat_username || ""}/${task?.post_id || ""}`;
    await ensureReportsTable(env);
    const alreadyReported = await env.DB.prepare(`SELECT id FROM reports WHERE task_id = ? AND reporter_id = ?`).bind(taskId, String(user.id)).first();
    if (alreadyReported) {
      const hasNext2 = await getNextViewTask(env, user.id);
      const kb2 = hasNext2 ? { inline_keyboard: [[{ text: "➡️ Next Post", callback_data: "view_next" }]] } : null;
      await sendMessage(env, chatId, "You have already reported this post.", kb2);
      return;
    }
    await env.DB.prepare(`INSERT INTO reports (task_id, reporter_id, reporter_username, post_url, reason, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', CURRENT_TIMESTAMP)`).bind(taskId, String(user.id), user.username || "", postUrl, "Reported post").run();
    const countRow = await env.DB.prepare(`SELECT COUNT(*) AS total FROM reports WHERE task_id = ? AND status != 'dismissed'`).bind(taskId).first();
    const reportCount = Number(countRow?.total || 0);
    if (reportCount >= 3 && task) {
      await env.DB.prepare(`UPDATE tasks SET status = 'paused' WHERE id = ?`).bind(taskId).run();
    }
    await sendMessage(env, ADMIN_ID,
      `🚩 <b>REPORT POST #${reportCount}</b>\n\nFrom: @${esc(user.username || "")} (ID: ${user.id})\nTask ID: ${taskId}\nPost: ${esc(task?.title || "")} - ${postUrl}\nTotal reports for this post: ${reportCount}${reportCount >= 3 ? "\n⚠️ Post auto-paused after 3 reports." : ""}\n\nCheck Admin Panel > Reports.`
    );
    const hasNext = await getNextViewTask(env, user.id);
    const kb = hasNext ? { inline_keyboard: [[{ text: "➡️ Next Post", callback_data: "view_next" }]] } : null;
    await sendMessage(env, chatId, hasNext ? "Report sent to admin, thank you ✅" : "Report sent to admin, thank you ✅\n\nNo more view posts for now.", kb);
    return;
  }
  return startViews(env, chatId, user, ctx);
}

// ---------- SIGNED AD LINK ----------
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
  return { keyboard: [
    [{ text: "💰 My Balance" }, { text: "🎬 Watch Ads", web_app: { url: adsUrl } }],
    [{ text: "🪙 Deposit" }, { text: "⚡ Earn DRAGON" }],
    [{ text: "📢 Promote" }, { text: "👥 Refer Friends" }],
    [{ text: "📜 History" }, { text: "🆘 Support" }]
  ], resize_keyboard: true, is_persistent: true };
}
function promoKeyboard() {
  return { inline_keyboard: [
    [{ text: "➕ Create New Campaign", callback_data: "promo_new" }],
    [{ text: "📋 My Campaigns", callback_data: "promo_mine" }, { text: "💲 Campaign Pricing", callback_data: "promo_pricing" }],
    [{ text: "🧾 Promotion History", callback_data: "promo_history" }],
    [{ text: "⬅️ Back to Main Menu", callback_data: "menu" }]
  ]};
}
function cancelKeyboard() { return { inline_keyboard: [[{ text: "✖️ Cancel", callback_data: "promo_cancel" }]] }; }
async function isMember(env, userId) {
  const result = await telegram(env, "getChatMember", { chat_id: CHANNEL, user_id: userId });
  if (!result.ok) return false;
  return ["member", "administrator", "creator"].includes(result.result.status);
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
  for (const r of (rows.results || [])) {
    const lock = await env.DB.prepare(`UPDATE referrals SET reward_status = 'paid' WHERE referrer_id = ? AND referred_id = ? AND reward_status = 'qualified'`).bind(String(referrerId), r.referred_id).run();
    if (!lock.meta || lock.meta.changes !== 1) continue;
    await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(String(referrerId)),
      env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(2500, String(referrerId)),
      env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`).bind(String(referrerId), 2500, "Referral reward: " + r.referred_id),
    ]);
  }
}
async function earnBlockedUntil(env, userId) {
  const row = await env.DB.prepare(`SELECT earn_block_until FROM users WHERE telegram_id = ?`).bind(String(userId)).first();
  const until = Number(row?.earn_block_until || 0);
  return until > Math.floor(Date.now() / 1000) ? until : null;
}
function earnBlockText(until) {
  const date = new Date(until * 1000).toUTCString();
  return `🚫 Earning is paused for you until ${date}, because you left a channel before the protection period ended.`;
}
async function showJoinMessage(env, chatId) {
  return sendMessage(env, chatId, "🐉 <b>Welcome to DRAGON Marketplace!</b>\n\nPlease join our official channel before using the bot.", { inline_keyboard: [[{ text: "📢 Join Official Channel", url: "https://t.me/DRAGONMarketplace" }], [{ text: "✅ I Have Joined", callback_data: "check_join" }]] });
}
async function showHome(env, chatId, userId) {
  const keyboard = await menuKeyboard(env, userId);
  return sendMessage(env, chatId, "🐉 <b>DRAGON Marketplace</b>\n\nEarn. Promote. Grow.\n\nChoose an option from the menu below.", keyboard);
}
async function getBalance(env, userId) {
  return env.DB.prepare(`SELECT available, test_credits, reserved FROM balances WHERE telegram_id = ?`).bind(String(userId)).first();
}

// ---------- PROMOTE ----------
function validateDestination(type, raw) {
  const text = String(raw || "").trim();
  if (type === "channel" || type === "group") {
    const m = text.match(/^(?:https:\/\/)?t\.me\/([A-Za-z][A-Za-z0-9_]{4,})$|^@([A-Za-z][A-Za-z0-9_]{4,})$/i);
    if (!m) return null; return "https://t.me/" + (m[1] || m[2]);
  }
  if (type === "bot") {
    const m = text.match(/^(?:https:\/\/)?t\.me\/([A-Za-z][A-Za-z0-9_]{3,}bot)$|^@([A-Za-z][A-Za-z0-9_]{3,}bot)$/i);
    if (!m) return null; return "https://t.me/" + (m[1] || m[2]);
  }
  if (type === "miniapp") {
    const m = text.match(/^(?:https:\/\/)?t\.me\/([A-Za-z][A-Za-z0-9_]{4,})\/([A-Za-z0-9_-]{2,64})$/i);
    if (!m) return null; return "https://t.me/" + m[1] + "/" + m[2];
  }
  if (type === "views" || type === "reactions") {
    const m = text.match(/^(?:https:\/\/)?t\.me\/([A-Za-z][A-Za-z0-9_]{4,}|c\/\d+)\/(\d+)$/i);
    if (!m) return null; return "https://t.me/" + m[1] + "/" + m[2];
  }
  return null;
}
function usernameFromDestination(destination) {
  const m = String(destination || "").match(/t\.me\/([A-Za-z0-9_]+)/i);
  return m ? m[1] : null;
}
function parseViewDestination(destination) {
  const m = String(destination || "").match(/t\.me\/(c\/\d+|[A-Za-z][A-Za-z0-9_]{4,})\/(\d+)$/i);
  if (!m) return null; return { chat_username: m[1], post_id: m[2] };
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
async function botCanCopyPost(env, destination) {
  const parsed = parseViewDestination(destination);
  if (!parsed) return false;
  const chatId = parsed.chat_username.startsWith("c/") ? "-100" + parsed.chat_username.slice(2) : "@" + parsed.chat_username;
  const chat = await telegram(env, "getChat", { chat_id: chatId });
  if (chat.ok) return true;
  const r = await telegram(env, "getChatMember", { chat_id: chatId, user_id: botIdFromToken(env) });
  if (!r.ok) return false;
  return ["member", "administrator", "creator", "restricted"].includes(r.result.status);
}
async function getDraft(env, id) { return env.DB.prepare(`SELECT * FROM promo_drafts WHERE telegram_id = ?`).bind(String(id)).first(); }
async function saveDraft(env, id, d) {
  await env.DB.prepare(`INSERT OR REPLACE INTO promo_drafts (telegram_id, step, campaign_type, destination, description, quantity, updated_at) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`).bind(String(id), d.step, d.campaign_type || null, d.destination || null, d.description || null, d.quantity || null).run();
}
async function deleteDraft(env, id) { await env.DB.prepare(`DELETE FROM promo_drafts WHERE telegram_id = ?`).bind(String(id)).run(); }
async function showPromoteMenu(env, chatId, user) {
  const id = String(user.id);
  const balance = await getBalance(env, id);
  const stats = await env.DB.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) AS active, COALESCE(SUM(CASE WHEN status = 'active' THEN total_cost ELSE 0 END), 0) AS committed FROM campaigns WHERE advertiser_id = ?`).bind(id).first();
  return sendMessage(env, chatId, "📢 <b>Promote with DRAGON</b>\n\nPromote your Telegram community, bot, Mini App or content and reach real users through DRAGON Marketplace.\n\n" + `Available balance: <b>${fmt(balance?.available)} DRAGON</b>\nReserved for campaigns: ${fmt(balance?.reserved)} DRAGON\nActive campaigns: ${fmt(stats?.active)}\nTotal campaigns: ${fmt(stats?.total)}`, promoKeyboard());
}
async function startCampaign(env, chatId, user) {
  await saveDraft(env, user.id, { step: "type" });
  const typeButtons = Object.entries(CAMPAIGN_TYPES).map(([key, t]) => [{ text: t.label, callback_data: "promo_type_" + key }]);
  return sendMessage(env, chatId, "➕ <b>New campaign</b>\n\nStep 1 of 5: choose what you want to promote.", { inline_keyboard: [...typeButtons, [{ text: "✖️ Cancel", callback_data: "promo_cancel" }]] });
}
async function askDestination(env, chatId, campaignType) {
  if (campaignType === "views") {
    return sendMessage(env, chatId, "Step 2 of 5: send the post link for Views.\n\n<b>First, add the bot to your channel:</b>\n1. Open your channel, tap name, then <b>Administrators</b>, add <b>@dragon_promotion_bot</b>.\n2. Or make sure the bot is a member if the channel is public.\n\nWithout this, the bot cannot forward your post to viewers.\n\nThen send the post link, for example <code>t.me/yourchannel/123</code>.", cancelKeyboard());
  }
  const place = campaignType === "channel" ? "channel" : "group";
  const example = place === "channel" ? "yourchannel" : "yourgroup";
  return sendMessage(env, chatId, `Step 2 of 5: send the ${place} link.\n\n<b>First, add the bot as admin:</b>\n1. Open your ${place} in Telegram.\n2. Tap the ${place} name, then <b>Administrators</b>, then <b>Add Administrator</b>.\n3. Search for <b>@dragon_promotion_bot</b> and select it.\n4. Turn on <b>View members</b> (or Invite users), then save.\n\nWithout this, we cannot verify members and your campaign will not go live.\n\nThen send the link, for example <code>t.me/${example}</code> or <code>@${example}</code>.`, cancelKeyboard());
}
async function askDescription(env, chatId) { return sendMessage(env, chatId, "Step 3 of 5: describe what users will receive or do (5 to 300 characters).", cancelKeyboard()); }
async function askQuantity(env, chatId, campaignType) {
  const label = campaignType === "views" ? "number of views" : "number of people";
  return sendMessage(env, chatId, `Step 4 of 5: choose the ${label} (minimum ${SUBSCRIBER_MIN_QTY}).`, { inline_keyboard: [
    QTY_PRESETS.slice(0, 3).map(n => ({ text: fmt(n), callback_data: "promo_qty_" + n })),
    QTY_PRESETS.slice(3).map(n => ({ text: fmt(n), callback_data: "promo_qty_" + n })),
    [{ text: "✏️ Custom quantity", callback_data: "promo_qty_custom" }],
    [{ text: "✖️ Cancel", callback_data: "promo_cancel" }]
  ]});
}
async function showSummary(env, chatId, user, d) {
  const info = CAMPAIGN_TYPES[d.campaign_type];
  const total = priceFor(d.campaign_type, d.quantity);
  const balance = await getBalance(env, user.id);
  const available = Number(balance?.available || 0);
  const enough = available >= total;
  const keyboard = enough ? { inline_keyboard: [[{ text: "✅ Confirm and Publish", callback_data: "promo_confirm" }], [{ text: "✖️ Cancel Campaign", callback_data: "promo_cancel" }]] } : { inline_keyboard: [[{ text: "✖️ Cancel Campaign", callback_data: "promo_cancel" }]] };
  const perLabel = d.campaign_type === "views" ? "Price per view" : "Price per person";
  return sendMessage(env, chatId, "🧾 <b>Order summary</b>\n\n" + `Type: ${esc(info.label)}\nDestination: ${esc(d.destination)}\nDescription: ${esc(d.description)}\nQuantity: ${fmt(d.quantity)}\n${perLabel}: ${fmt(info.unit)} DRAGON\nTotal: <b>${fmt(total)} DRAGON</b>\nYour available balance: ${fmt(available)} DRAGON\n\n` + (enough ? "Confirm to reserve this amount from your balance. The campaign goes live immediately, and unused DRAGON is returned if you cancel." : "⚠️ Insufficient DRAGON balance for this order."), keyboard);
}
async function createCampaign(env, chatId, user) {
  const id = String(user.id);
  const d = await getDraft(env, id);
  if (!d || d.step !== "summary") return showPromoteMenu(env, chatId, user);
  const claimed = await env.DB.prepare(`DELETE FROM promo_drafts WHERE telegram_id = ? AND step = 'summary'`).bind(id).run();
  if (!claimed.meta || claimed.meta.changes !== 1) return sendMessage(env, chatId, "This campaign was already submitted.", promoKeyboard());
  const info = CAMPAIGN_TYPES[d.campaign_type];
  if (!info || info.kind !== "publishable") return sendMessage(env, chatId, "❌ This campaign type cannot be published yet.", promoKeyboard());
  const total = Number(d.quantity) * info.unit;
  if (!Number.isInteger(total) || total <= 0) return sendMessage(env, chatId, "❌ Invalid quantity. Start the campaign again.", promoKeyboard());
  const isView = d.campaign_type === "views";
  let username = null; let postId = null;
  if (isView) {
    const parsed = parseViewDestination(d.destination);
    if (!parsed) return sendMessage(env, chatId, "❌ Invalid Views link. Use https://t.me/yourchannel/123", promoKeyboard());
    username = parsed.chat_username; postId = parsed.post_id;
  } else username = usernameFromDestination(d.destination);
  if (!username) return sendMessage(env, chatId, "❌ Invalid destination. Start the campaign again.", promoKeyboard());
  const dup = await env.DB.prepare(`SELECT id FROM campaigns WHERE advertiser_id = ? AND destination = ? AND status = 'active' LIMIT 1`).bind(id, d.destination).first();
  if (dup) return sendMessage(env, chatId, `❌ You already have an active campaign for this destination (#${dup.id}).`, promoKeyboard());
  const move = await env.DB.prepare(`UPDATE balances SET available = available - ?, reserved = reserved + ? WHERE telegram_id = ? AND available >= ?`).bind(total, total, id, total).run();
  if (!move.meta || move.meta.changes !== 1) {
    const balance = await getBalance(env, id);
    return sendMessage(env, chatId, `❌ <b>Insufficient DRAGON balance.</b>\n\nRequired: ${fmt(total)} DRAGON\nAvailable: ${fmt(balance?.available)} DRAGON`, promoKeyboard());
  }
  let campaignId = null;
  try {
    const result = await env.DB.prepare(`INSERT INTO campaigns (advertiser_id, campaign_type, destination, description, quantity, unit_price, total_cost, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', CURRENT_TIMESTAMP)`).bind(id, d.campaign_type, d.destination, d.description, Number(d.quantity), info.unit, total).run();
    campaignId = result.meta.last_row_id;
    if (!campaignId) throw new Error("campaign insert returned no id");
    const taskTitle = isView ? "View @" + username + " post " + postId : "Join @" + username;
    const taskKind = isView ? "view" : "join";
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO campaign_reserves (campaign_id, advertiser_id, reserved, spent, status, created_at) VALUES (?, ?, ?, 0, 'active', CURRENT_TIMESTAMP)`).bind(campaignId, id, total),
      env.DB.prepare(`INSERT INTO tasks (title, chat_username, reward, status, kind, campaign_id, post_id, created_at) VALUES (?, ?, ?, 'active', ?, ?, ?, CURRENT_TIMESTAMP)`).bind(taskTitle, username, info.unit, taskKind, campaignId, postId),
      env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`).bind(id, -total, "Campaign reserved #" + campaignId)
    ]);
  } catch (err) {
    console.log("CAMPAIGN CREATE FAILED", String(err?.stack || err));
    const undo = [env.DB.prepare(`UPDATE balances SET available = available + ?, reserved = reserved - ? WHERE telegram_id = ?`).bind(total, total, id)];
    if (campaignId) undo.push(env.DB.prepare(`DELETE FROM campaign_reserves WHERE campaign_id = ?`).bind(campaignId), env.DB.prepare(`DELETE FROM tasks WHERE campaign_id = ?`).bind(campaignId), env.DB.prepare(`DELETE FROM campaigns WHERE id = ?`).bind(campaignId));
    await env.DB.batch(undo);
    return sendMessage(env, chatId, "❌ The campaign could not be created. Your DRAGON was returned.\n\nError: " + esc(String(err?.message || err)), promoKeyboard());
  }
  const perLabel = d.campaign_type === "views" ? "Each verified view earns" : "Each verified person earns";
  return sendMessage(env, chatId, `✅ <b>Campaign #${campaignId} is live</b>\n\nReserved: ${fmt(total)} DRAGON\n${perLabel} ${fmt(info.unit)} DRAGON from this reserve.\n\nUnused DRAGON is returned if you cancel the campaign.`, promoKeyboard());
}
async function cancelCampaign(env, chatId, user, campaignId) {
  const id = String(user.id);
  const campaign = await env.DB.prepare(`SELECT id, status FROM campaigns WHERE id = ? AND advertiser_id = ?`).bind(Number(campaignId), id).first();
  if (!campaign) return sendMessage(env, chatId, "❌ Campaign not found.", promoKeyboard());
  if (campaign.status !== "active") return sendMessage(env, chatId, "This campaign cannot be cancelled.", promoKeyboard());
  const reserve = await env.DB.prepare(`SELECT reserved, spent FROM campaign_reserves WHERE campaign_id = ? AND status = 'active'`).bind(campaign.id).first();
  if (!reserve) return sendMessage(env, chatId, "❌ This campaign has no active reserve.", promoKeyboard());
  const refund = reserve.reserved - reserve.spent;
  const lock = await env.DB.prepare(`UPDATE campaign_reserves SET status = 'cancelled' WHERE campaign_id = ? AND status = 'active' AND spent = ?`).bind(campaign.id, reserve.spent).run();
  if (!lock.meta || lock.meta.changes !== 1) return sendMessage(env, chatId, "The campaign changed while cancelling. Please try again.", promoKeyboard());
  const steps = [
    env.DB.prepare(`UPDATE balances SET reserved = reserved - ?, available = available + ? WHERE telegram_id = ?`).bind(refund, refund, id),
    env.DB.prepare(`UPDATE campaigns SET status = 'cancelled' WHERE id = ?`).bind(campaign.id),
    env.DB.prepare(`UPDATE tasks SET status = 'paused' WHERE campaign_id = ?`).bind(campaign.id)
  ];
  if (refund > 0) steps.push(env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`).bind(id, refund, "Campaign refund #" + campaign.id));
  await env.DB.batch(steps);
  return sendMessage(env, chatId, `✅ <b>Campaign #${campaign.id} cancelled</b>\n\nReturned to your available balance: ${fmt(refund)} DRAGON\nNew task claims have stopped.`, promoKeyboard());
}
async function listCampaigns(env, chatId, user, title, withCancel = false) {
  const rows = await env.DB.prepare(`SELECT c.id, c.campaign_type, c.destination, c.quantity, c.total_cost, c.status, COALESCE(r.reserved, 0) AS reserved, COALESCE(r.spent, 0) AS spent FROM campaigns c LEFT JOIN campaign_reserves r ON r.campaign_id = c.id WHERE c.advertiser_id = ? ORDER BY c.id DESC LIMIT 10`).bind(String(user.id)).all();
  const list = rows.results || [];
  if (!list.length) return sendMessage(env, chatId, `${title}\n\nNo campaigns yet.`, promoKeyboard());
  const lines = list.map(c => {
    const unit = CAMPAIGN_TYPES[c.campaign_type]?.unit || 0;
    const joined = unit ? Math.floor(Number(c.spent) / unit) : 0;
    const remaining = Math.max(0, Number(c.quantity) - joined);
    const budgetLeft = Math.max(0, Number(c.reserved) - Number(c.spent));
    const doneLabel = c.campaign_type === "views" ? "Views" : "Joined";
    return `<b>#${c.id}</b> · ${esc(c.destination)}\n${esc(CAMPAIGN_TYPES[c.campaign_type]?.label || c.campaign_type)}\n${doneLabel}: <b>${fmt(joined)}</b> of ${fmt(c.quantity)} · ${fmt(remaining)} left\nBudget left: ${fmt(budgetLeft)} DRAGON of ${fmt(c.total_cost)}\nStatus: ${esc(String(c.status).replace(/_/g, " "))}`;
  });
  const cancelRows = withCancel ? list.filter(c => c.status === "active").map(c => [{ text: `✖️ Cancel campaign #${c.id}`, callback_data: `promo_camp_cancel_${c.id}` }]) : [];
  return sendMessage(env, chatId, `${title}\n\n` + lines.join("\n\n"), { inline_keyboard: [...cancelRows, ...promoKeyboard().inline_keyboard] });
}
function pricingText() {
  return "💲 <b>Campaign pricing</b>\n\nChannel or group members: 750 DRAGON each\nPost Views: 150 DRAGON each\nBot start: 2,500 DRAGON each (coming soon)\nMini App open: 3,000 DRAGON each (coming soon)\n" + `Minimum order: ${SUBSCRIBER_MIN_QTY}\n\nExample: 50 channel members = 37,500 DRAGON\nExample: 100 channel members = 75,000 DRAGON\nExample: 100 post views = 15,000 DRAGON\n\nPost reaction pricing is not set yet.`;
}
async function handlePromoCallback(env, chatId, user, data) {
  if (data.startsWith("promo_camp_cancel_")) return cancelCampaign(env, chatId, user, data.replace("promo_camp_cancel_", ""));
  if (data === "promo_menu") return showPromoteMenu(env, chatId, user);
  if (data === "promo_new") return startCampaign(env, chatId, user);
  if (data === "promo_pricing") return sendMessage(env, chatId, pricingText(), promoKeyboard());
  if (data === "promo_mine") return listCampaigns(env, chatId, user, "📋 <b>My Campaigns</b>", true);
  if (data === "promo_history") return listCampaigns(env, chatId, user, "🧾 <b>Promotion History</b>", false);
  if (data === "promo_confirm") return createCampaign(env, chatId, user);
  if (data === "promo_cancel") { await deleteDraft(env, user.id); return showPromoteMenu(env, chatId, user); }
  const draft = await getDraft(env, user.id);
  if (data.startsWith("promo_type_")) {
    const key = data.replace("promo_type_", "");
    const info = CAMPAIGN_TYPES[key];
    if (!info) return sendMessage(env, chatId, "❌ Unknown campaign type.", promoKeyboard());
    if (info.kind === "unpriced") return sendMessage(env, chatId, "This type's pricing is not set yet. Choose Channel, Group or Post Views for now.", cancelKeyboard());
    if (info.kind === "priced_only") return sendMessage(env, chatId, "Bot and Mini App campaigns cannot be published yet, because their completions cannot be verified. Choose Channel, Group or Post Views for now.", cancelKeyboard());
    await saveDraft(env, user.id, { step: "destination", campaign_type: key });
    return askDestination(env, chatId, key);
  }
  if (data === "promo_qty_custom") {
    if (!draft) return showPromoteMenu(env, chatId, user);
    await saveDraft(env, user.id, { ...draft, step: "quantity_custom" });
    return sendMessage(env, chatId, `Type the number (minimum ${SUBSCRIBER_MIN_QTY}).`, cancelKeyboard());
  }
  if (data.startsWith("promo_qty_")) {
    const n = Number(data.replace("promo_qty_", ""));
    if (!draft || draft.step !== "quantity" || !Number.isInteger(n)) return showPromoteMenu(env, chatId, user);
    const next = { ...draft, step: "summary", quantity: n };
    await saveDraft(env, user.id, next);
    return showSummary(env, chatId, user, next);
  }
  return showPromoteMenu(env, chatId, user);
}
async function handleDraftText(env, chatId, user, draft, text) {
  if (draft.step === "destination") {
    const normalized = validateDestination(draft.campaign_type, text);
    if (!normalized) return sendMessage(env, chatId, "❌ That link is not valid for this campaign type. Send it again, or cancel.", cancelKeyboard());
    if (draft.campaign_type === "views") {
      const canCopy = await botCanCopyPost(env, normalized);
      if (!canCopy) return sendMessage(env, chatId, `❌ The bot cannot read that post yet.\n\nAdd <b>@dragon_promotion_bot</b> to the channel (admin or member), then send the post link again.`, cancelKeyboard());
    } else {
      const isAdmin = await botIsAdminIn(env, normalized);
      if (!isAdmin) {
        const place = draft.campaign_type === "channel" ? "channel" : "group";
        return sendMessage(env, chatId, `❌ The bot is not an admin of that ${place} yet.\n\nAdd <b>@dragon_promotion_bot</b> as an administrator with <b>View members</b> turned on, then send the link again.`, cancelKeyboard());
      }
    }
    await saveDraft(env, user.id, { ...draft, step: "description", destination: normalized });
    return askDescription(env, chatId);
  }
  if (draft.step === "description") {
    if (text.length < 5 || text.length > 300) return sendMessage(env, chatId, "❌ Description must be 5 to 300 characters.", cancelKeyboard());
    await saveDraft(env, user.id, { ...draft, step: "quantity", description: text });
    return askQuantity(env, chatId, draft.campaign_type);
  }
  if (draft.step === "quantity_custom") {
    const cleaned = text.replace(/[,\s]/g, "");
    const n = Number(cleaned);
    if (!/^\d+$/.test(cleaned) || n < SUBSCRIBER_MIN_QTY || n > 1000000) return sendMessage(env, chatId, `❌ Enter a whole number from ${fmt(SUBSCRIBER_MIN_QTY)} to 1,000,000.`, cancelKeyboard());
    const next = { ...draft, step: "summary", quantity: n };
    await saveDraft(env, user.id, next);
    return showSummary(env, chatId, user, next);
  }
  return sendMessage(env, chatId, "Please use the buttons above, or tap Cancel to stop.", cancelKeyboard());
}

// ---------- MAIN ACTIONS ----------
async function handleAction(env, chatId, user, action) {
  if (action === "menu") return showHome(env, chatId, user.id);
  if (action === "promote") return showPromoteMenu(env, chatId, user);
  if (action === "balance") {
    const balance = await getBalance(env, user.id);
    return sendMessage(env, chatId, `💰 <b>Your DRAGON Balance</b>\n\nAvailable: <b>${fmt(balance?.available)} DRAGON</b>\nReserved for campaigns: ${fmt(balance?.reserved)} DRAGON\nTest credits: ${fmt(balance?.test_credits)} DRAGON`);
  }
  if (action === "deposit") {
    return sendMessage(env, chatId, "🪙 <b>Choose a deposit network</b>\n\nSelect the network you will send from. You will then see only the address for that network.\n\nMinimum deposit: 5 USDT equivalent.", { inline_keyboard: [[{ text: "₿ Bitcoin (BTC)", callback_data: "dep_btc" }], [{ text: "💵 USDT TRC20", callback_data: "dep_trc20" }], [{ text: "💵 USDT BEP20", callback_data: "dep_bep20" }]] });
  }
  if (action === "dep_btc" || action === "dep_trc20" || action === "dep_bep20") {
    const networks = {
      dep_btc: { name: "Bitcoin (BTC)", address: env.BTC_ADDRESS, warning: "Send only Bitcoin (BTC) to this address. Other coins or tokens may be lost." },
      dep_trc20: { name: "USDT TRC20 (Tron network)", address: env.USDT_TRC20_ADDRESS, warning: "Send only USDT on the TRC20 (Tron) network. Other networks may be lost." },
      dep_bep20: { name: "USDT BEP20 (BNB Smart Chain)", address: env.USDT_BEP20_ADDRESS, warning: "Send only USDT on the BEP20 (BNB Smart Chain) network. Other networks may be lost." }
    };
    const net = networks[action];
    await sendMessage(env, chatId, "⏳ Loading your " + net.name + " address...");
    await new Promise(resolve => setTimeout(resolve, 5000));
    return sendMessage(env, chatId, "🪙 <b>" + net.name + " deposit address</b>\n\n<code>" + (net.address || "Not configured") + "</code>\n\n⚠️ " + net.warning + "\n\nMinimum deposit: 5 USDT equivalent.\n\nTap the address to copy it.");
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
    const qualified = await env.DB.prepare(`SELECT COUNT(*) AS total FROM referrals WHERE referrer_id = ? AND reward_status IN ('qualified','paid')`).bind(String(user.id)).first();
    const earned = await env.DB.prepare(`SELECT COALESCE(SUM(amount), 0) AS total FROM ledger WHERE telegram_id = ? AND description LIKE 'Referral%'`).bind(String(user.id)).first();
    return sendMessage(env, chatId, `👥 <b>Invite Friends</b>\n\nYour referral link:\n${link}\n\n📊 <b>Your referral stats</b>\nInvited users: ${fmt(invited?.total)}\nQualified referrals: ${fmt(qualified?.total)}\nReferral DRAGON earned: ${fmt(earned?.total)}\n\nReward: 2,500 DRAGON after your invited friend joins the official channel and completes their first verified task.\n\nAdvertiser commission: 1% on eligible paid campaigns.`);
  }
  if (action === "history") {
    const rows = await env.DB.prepare(`SELECT amount, description, created_at FROM ledger WHERE telegram_id = ? ORDER BY id DESC LIMIT 10`).bind(String(user.id)).all();
    const history = rows.results || [];
    if (!history.length) return sendMessage(env, chatId, "📜 No transactions yet.");
    const lines = history.map(item => `${item.amount > 0 ? "+" : ""}${item.amount} DRAGON — ${esc(item.description)}`);
    return sendMessage(env, chatId, "📜 <b>Recent History</b>\n\n" + lines.join("\n"));
  }
  if (action === "support") {
    return sendMessage(env, chatId, "🆘 <b>Support</b>\n\nTap the button below to contact our support team.", { inline_keyboard: [[{ text: "💬 Open Support Chat", url: SUPPORT }]] });
  }
}

async function handleCallback(env, callback, ctx) {
  const data = callback.data;
  const chatId = callback.message.chat.id;
  const user = callback.from;
  await telegram(env, "answerCallbackQuery", { callback_query_id: callback.id });
  if (data === "check_join") {
    if (!(await isMember(env, user.id))) return sendMessage(env, chatId, "❌ You have not joined the official channel yet.");
    await registerUser(env, user);
    return showHome(env, chatId, user.id);
  }
  if (!(await isMember(env, user.id))) return showJoinMessage(env, chatId);
  await registerUser(env, user);
  if (data === "earn_views" || data.startsWith("view_")) {
    const blockedUntil = await earnBlockedUntil(env, user.id);
    if (blockedUntil) return sendMessage(env, chatId, earnBlockText(blockedUntil));
    return handleViewCallback(env, chatId, user, data, ctx);
  }
  if (data.startsWith("earn_cat_") || data === "earn_back" || data.startsWith("task_check_")) {
    const blockedUntil = await earnBlockedUntil(env, user.id);
    if (blockedUntil) return sendMessage(env, chatId, earnBlockText(blockedUntil));
  }
  if (data.startsWith("earn_cat_")) return showCategory(env, chatId, user, data.replace("earn_cat_", ""));
  if (data === "earn_back") return showEarnMenu(env, chatId, user);
  if (data.startsWith("task_check_")) return checkTask(env, chatId, user, data.replace("task_check_", ""));
  if (data.startsWith("promo_")) return handlePromoCallback(env, chatId, user, data);
  return handleAction(env, chatId, user, data);
}

async function handleMessage(env, message, ctx) {
  const chatId = message.chat.id;
  const user = message.from;
  const text = (message.text || "").trim();
  const isForwarded = !!(message.forward_from_chat || message.forward_from || message.forward_date || message.forward_from_message_id);
  if (isForwarded) {
    const fromChat = message.forward_from_chat;
    const fromUsername = fromChat?.username || "";
    const origMsgId = message.forward_from_message_id;
    if (fromUsername && origMsgId) {
      const exists = await env.DB.prepare(`SELECT id FROM tasks WHERE chat_username = ? AND post_id = ? AND kind='view'`).bind(fromUsername, String(origMsgId)).first();
      if (!exists) {
        await env.DB.prepare(`INSERT INTO tasks (title, chat_username, reward, status, kind, post_id, created_at) VALUES (?, ?, ?, 'active', 'view', ?, CURRENT_TIMESTAMP)`).bind("View @" + fromUsername + " post " + origMsgId, fromUsername, VIEW_REWARD, String(origMsgId)).run();
      }
      await sendMessage(env, chatId, `✅ Post received.\nView @${fromUsername} post ${origMsgId} will show to earners.\nReward per view: ${VIEW_REWARD} DRAGON`);
      return;
    }
    await sendMessage(env, chatId, "❌ I could not read that forwarded post. Forward from a public channel post.");
    return;
  }
  if (!message.text) return;
  if (text === "/admin") return handleAdminMessage(env, message);
  if (text.startsWith("/start")) {
    const parts = text.split(/\s+/);
    const referrer = parts[1] || null;
    if (!(await isMember(env, user.id))) { await registerUser(env, user, referrer); return showJoinMessage(env, chatId); }
    await registerUser(env, user, referrer);
    return showHome(env, chatId, user.id);
  }
  if (!(await isMember(env, user.id))) return showJoinMessage(env, chatId);
  await registerUser(env, user);
  if (MENU[text]) { await deleteDraft(env, user.id); return handleAction(env, chatId, user, MENU[text]); }
  const draft = await getDraft(env, user.id);
  if (draft) return handleDraftText(env, chatId, user, draft, text);
  if (text === "/balance") return handleAction(env, chatId, user, "balance");
  if (text === "/help") return sendMessage(env, chatId, "Use the menu at the bottom to access DRAGON Marketplace.\n\nSupport: " + SUPPORT);
  return showHome(env, chatId, user.id);
}

async function settleAd(env, sessionId, userId) {
  const isTest = env.ADS_TEST_MODE === "true";
  const finalStatus = isTest ? "test_rewarded" : "rewarded";
  const claim = await env.DB.prepare(`UPDATE ad_events SET status = ? WHERE session_id = ? AND telegram_id = ? AND status IN ('pending_verification', 'client_completed')`).bind(finalStatus, sessionId, String(userId)).run();
  if (!claim.meta || claim.meta.changes !== 1) return false;
  if (isTest) { await env.DB.prepare(`UPDATE balances SET test_credits = test_credits + ? WHERE telegram_id = ?`).bind(AD_REWARD, String(userId)).run(); return true; }
  await env.DB.batch([
    env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(AD_REWARD, String(userId)),
    env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`).bind(String(userId), AD_REWARD, "TADS rewarded ad")
  ]);
  return true;
}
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
  if (!id) return Response.json({ error: "Could not verify your account. Open Watch Ads from the bot menu." }, { status: 401 });
  const url = new URL(request.url);
  if (url.pathname === "/api/me") {
    const balance = await getBalance(env, id);
    return Response.json({ available: balance?.available || 0, testCredits: balance?.test_credits || 0, adReward: AD_REWARD, testMode: env.ADS_TEST_MODE === "true" });
  }
  if (url.pathname === "/api/ad/start" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
    const sessionId = String(body.sessionId || "");
    if (!/^[a-zA-Z0-9-]{10,100}$/.test(sessionId)) return Response.json({ error: "Invalid session" }, { status: 400 });
    try { await env.DB.prepare(`INSERT INTO ad_events (session_id, telegram_id, status, created_at) VALUES (?, ?, 'pending_verification', CURRENT_TIMESTAMP)`).bind(sessionId, id).run(); } catch { return Response.json({ error: "Duplicate ad session" }, { status: 409 }); }
    return Response.json({ ok: true });
  }
  if (url.pathname === "/api/ad/complete" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
    const sessionId = String(body.sessionId || "");
    if (!/^[a-zA-Z0-9-]{10,100}$/.test(sessionId)) return Response.json({ error: "Invalid session" }, { status: 400 });
    const row = await env.DB.prepare(`SELECT status FROM ad_events WHERE session_id = ? AND telegram_id = ?`).bind(sessionId, id).first();
    if (!row) return Response.json({ error: "Unknown ad session." }, { status: 404 });
    if (row.status === "pending_verification" || row.status === "client_completed") await settleAd(env, sessionId, id);
    const after = await env.DB.prepare(`SELECT status FROM ad_events WHERE session_id = ? AND telegram_id = ?`).bind(sessionId, id).first();
    if (after?.status === "test_rewarded") return Response.json({ success: true, test: true, reward: AD_REWARD, message: "Test reward added. No spendable DRAGON was paid." });
    if (after?.status === "rewarded") return Response.json({ success: true, reward: AD_REWARD, message: "Reward credited to your balance." });
    return Response.json({ success: true, pending: true, message: "Ad watched. Reward credited." });
  }
  return Response.json({ error: "Not found" }, { status: 404 });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return Response.json({ status: "online", app: "DRAGON Marketplace" });
    if (url.pathname === "/telegram-webhook" && request.method === "POST") {
      const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (!env.WEBHOOK_SECRET || secret !== env.WEBHOOK_SECRET) return new Response("Unauthorized", { status: 401 });
      const update = await request.json();
      console.log("UPDATE", JSON.stringify(update).slice(0, 300));
      try {
        if (update.message) await handleMessage(env, update.message, ctx);
        if (update.callback_query) await handleCallback(env, update.callback_query, ctx);
        if (update.message_reaction) await recordReaction(env, update.message_reaction);
      } catch (error) { console.log("UPDATE ERROR", String(error?.stack || error)); }
      return new Response("OK");
    }
    if (url.pathname.startsWith("/admin-api/")) return handleAdminApi(request, env);
    if (url.pathname.startsWith("/api/")) return handleApi(request, env);
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("DRAGON Marketplace is running.");
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(runMembershipSweep(env)); }
};

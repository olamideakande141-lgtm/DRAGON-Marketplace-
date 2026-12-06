import { handleAdminMessage, handleAdminApi } from "./admin.js";
import { showEarnMenu, showCategory, checkTask, recordReaction } from "./tasks.js";
import { runMembershipSweep } from "./membership.js";
import { handleViewCallback } from "./viewflow.js";
import { recordChatMember, showBroadcastMenu, startBroadcast, handleBroadcastText, sendBroadcast } from "./broadcast.js";

const CHANNEL = "@DRAGONMarketplace";
const SUPPORT = "https://t.me/dragon_supports_bot";
const AD_REWARD = 100;
const AD_ZONE_ID = "12353542";
const OWNER_ID = "8323896060";

const SUBSCRIBER_MIN_QTY = 50;
const QTY_PRESETS = [50, 100, 250, 500, 1000];

// unit = DRAGON per person or action. Each verified user receives this same amount.
// publishable = goes live in Earn. reaction = reaction campaign (verified by the webhook).
// priced_only = shows price only. unpriced = not set.
const CAMPAIGN_TYPES = {
  channel: { label: "📢 Channel Promotion", kind: "publishable", unit: 750 },
  group: { label: "👥 Group Promotion", kind: "publishable", unit: 750 },
  bot: { label: "🤖 Bot Promotion (coming soon)", kind: "priced_only", unit: 2500 },
  miniapp: { label: "🧩 Mini App Promotion (coming soon)", kind: "priced_only", unit: 3000 },
  reactions: { label: "❤️ Post Reactions", kind: "reaction", unit: 250 }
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
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function telegram(env, method, data) {
  const response = await fetch(
    `https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    }
  );
  const result = await response.json();
  if (!result.ok) {
    console.log("TELEGRAM ERROR", method, JSON.stringify(result));
  }
  return result;
}

async function sendMessage(env, chatId, text, keyboard = null) {
  const data = { chat_id: chatId, text, parse_mode: "HTML" };
  if (keyboard) data.reply_markup = keyboard;
  return telegram(env, "sendMessage", data);
}

// ---------- SIGNED AD LINK (fallback when Telegram does not pass the login) ----------

async function hmacHex(key, message) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey(
    "raw",
    enc.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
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
    resize_keyboard: true,
    is_persistent: true
  };
}

function promoKeyboard() {
  return {
    inline_keyboard: [
      [{ text: "➕ Create New Campaign", callback_data: "promo_new" }],
      [
        { text: "📋 My Campaigns", callback_data: "promo_mine" },
        { text: "💲 Campaign Pricing", callback_data: "promo_pricing" }
      ],
      [{ text: "🧾 Promotion History", callback_data: "promo_history" }],
      [{ text: "⬅️ Back to Main Menu", callback_data: "menu" }]
    ]
  };
}

function cancelKeyboard() {
  return {
    inline_keyboard: [[{ text: "✖️ Cancel", callback_data: "promo_cancel" }]]
  };
}

async function isMember(env, userId) {
  const result = await telegram(env, "getChatMember", {
    chat_id: CHANNEL,
    user_id: userId
  });

  if (!result.ok) return false;

  return ["member", "administrator", "creator"].includes(
    result.result.status
  );
}

async function registerUser(env, user, referrer = null) {
  const id = String(user.id);

  await env.DB.prepare(`
    INSERT OR IGNORE INTO users
      (telegram_id, username, first_name, joined_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
  `).bind(id, user.username || "", user.first_name || "").run();

  await env.DB.prepare(`
    INSERT OR IGNORE INTO balances (telegram_id)
    VALUES (?)
  `).bind(id).run();

  if (referrer && String(referrer) !== id) {
    const exists = await env.DB.prepare(`
      SELECT telegram_id FROM users WHERE telegram_id = ?
    `).bind(String(referrer)).first();

    if (exists) {
      await env.DB.prepare(`
        INSERT OR IGNORE INTO referrals
          (referrer_id, referred_id, created_at)
        VALUES (?, ?, CURRENT_TIMESTAMP)
      `).bind(String(referrer), id).run();
    }
  }
}

// Pays the referrer 2,500 for each invited user who has qualified. Each user is paid once.
async function payQualifiedReferrals(env, referrerId) {
  const rows = await env.DB.prepare(`
    SELECT referred_id FROM referrals
    WHERE referrer_id = ? AND reward_status = 'qualified'
  `).bind(String(referrerId)).all();

  for (const r of rows.results || []) {
    const lock = await env.DB.prepare(`
      UPDATE referrals SET reward_status = 'paid'
      WHERE referrer_id = ? AND referred_id = ? AND reward_status = 'qualified'
    `).bind(String(referrerId), r.referred_id).run();

    if (!lock.meta || lock.meta.changes !== 1) continue;

    await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(String(referrerId)),
      env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(2500, String(referrerId)),
      env.DB.prepare(`
        INSERT INTO ledger (telegram_id, amount, description, created_at)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      `).bind(String(referrerId), 2500, "Referral reward: " + r.referred_id)
    ]);
  }
}

// Returns the time earning is paused until, or null if the user can earn
async function earnBlockedUntil(env, userId) {
  const row = await env.DB.prepare(`
    SELECT earn_block_until FROM users WHERE telegram_id = ?
  `).bind(String(userId)).first();

  const until = Number(row?.earn_block_until || 0);
  return until > Math.floor(Date.now() / 1000) ? until : null;
}

function earnBlockText(until) {
  const date = new Date(until * 1000).toUTCString();
  return `🚫 Earning is paused for you until ${date}, because you left a channel before the protection period ended.`;
}

async function showJoinMessage(env, chatId) {
  return sendMessage(
    env,
    chatId,
    "🐉 <b>Welcome to DRAGON Marketplace!</b>\n\nPlease join our official channel before using the bot.",
    {
      inline_keyboard: [
        [{ text: "📢 Join Official Channel", url: "https://t.me/DRAGONMarketplace" }],
        [{ text: "✅ I Have Joined", callback_data: "check_join" }]
      ]
    }
  );
}

async function showHome(env, chatId, userId) {
  const keyboard = await menuKeyboard(env, userId);
  return sendMessage(
    env,
    chatId,
    "🐉 <b>DRAGON Marketplace</b>\n\nEarn. Promote. Grow.\n\nChoose an option from the menu below.",
    keyboard
  );
}

async function getBalance(env, userId) {
  return env.DB.prepare(`
    SELECT available, test_credits, reserved
    FROM balances WHERE telegram_id = ?
  `).bind(String(userId)).first();
}

// ---------- PROMOTE ----------

function validateDestination(type, raw) {
  const text = String(raw || "").trim();

  if (type === "channel" || type === "group") {
    const m = text.match(/^(?:https:\/\/)?t\.me\/([A-Za-z][A-Za-z0-9_]{4,})$|^@([A-Za-z][A-Za-z0-9_]{4,})$/i);
    if (!m) return null;
    return "https://t.me/" + (m[1] || m[2]);
  }

  if (type === "bot") {
    const m = text.match(/^(?:https:\/\/)?t\.me\/([A-Za-z][A-Za-z0-9_]{3,}bot)$|^@([A-Za-z][A-Za-z0-9_]{3,}bot)$/i);
    if (!m) return null;
    return "https://t.me/" + (m[1] || m[2]);
  }

  if (type === "miniapp") {
    const m = text.match(/^(?:https:\/\/)?t\.me\/([A-Za-z][A-Za-z0-9_]{4,})\/([A-Za-z0-9_-]{2,64})$/i);
    if (!m) return null;
    return "https://t.me/" + m[1] + "/" + m[2];
  }

  if (type === "reactions") {
    const m = text.match(/^(?:https:\/\/)?t\.me\/([A-Za-z][A-Za-z0-9_]{4,}|c\/\d+)\/(\d+)$/i);
    if (!m) return null;
    return "https://t.me/" + m[1] + "/" + m[2];
  }

  return null;
}

function usernameFromDestination(destination) {
  const m = String(destination || "").match(/t\.me\/([A-Za-z0-9_]+)/i);
  return m ? m[1] : null;
}

function parsePostDestination(destination) {
  const m = String(destination || "").match(/t\.me\/(c\/\d+|[A-Za-z][A-Za-z0-9_]{4,})\/(\d+)$/i);
  if (!m) return null;
  return { chat_username: m[1], post_id: m[2] };
}

function priceFor(type, quantity) {
  const info = CAMPAIGN_TYPES[type];
  if (!info || info.unit === null) return null;
  return quantity * info.unit;
}

function botIdFromToken(env) {
  return Number(String(env.BOT_TOKEN).split(":")[0]);
}

// true only if the bot is an admin of the channel or group in the link
async function botIsAdminIn(env, destination) {
  const username = usernameFromDestination(destination);
  if (!username) return false;

  const r = await telegram(env, "getChatMember", {
    chat_id: "@" + username,
    user_id: botIdFromToken(env)
  });

  if (!r.ok) return false;
  return r.result.status === "administrator" || r.result.status === "creator";
}

async function getDraft(env, id) {
  return env.DB.prepare(`
    SELECT * FROM promo_drafts WHERE telegram_id = ?
  `).bind(String(id)).first();
}

async function saveDraft(env, id, d) {
  await env.DB.prepare(`
    INSERT OR REPLACE INTO promo_drafts
      (telegram_id, step, campaign_type, destination, description, quantity, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
  `).bind(
    String(id),
    d.step,
    d.campaign_type || null,
    d.destination || null,
    d.description || null,
    d.quantity || null
  ).run();
}

async function deleteDraft(env, id) {
  await env.DB.prepare(`
    DELETE FROM promo_drafts WHERE telegram_id = ?
  `).bind(String(id)).run();
}

async function showPromoteMenu(env, chatId, user) {
  const id = String(user.id);
  const balance = await getBalance(env, id);

  const stats = await env.DB.prepare(`
    SELECT COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) AS active,
           COALESCE(SUM(CASE WHEN status = 'active' THEN total_cost ELSE 0 END), 0) AS committed
    FROM campaigns WHERE advertiser_id = ?
  `).bind(id).first();

  return sendMessage(
    env,
    chatId,
    "📢 <b>Promote with DRAGON</b>\n\n" +
    "Promote your Telegram community, bot, Mini App or content and reach real users through DRAGON Marketplace.\n\n" +
    `Available balance: <b>${fmt(balance?.available)} DRAGON</b>\n` +
    `Reserved for campaigns: ${fmt(balance?.reserved)} DRAGON\n` +
    `Active campaigns: ${fmt(stats?.active)}\n` +
    `Total campaigns: ${fmt(stats?.total)}`,
    promoKeyboard()
  );
}

async function startCampaign(env, chatId, user) {
  await saveDraft(env, user.id, { step: "type" });

  const typeButtons = Object.entries(CAMPAIGN_TYPES).map(([key, t]) => [
    { text: t.label, callback_data: "promo_type_" + key }
  ]);

  return sendMessage(
    env,
    chatId,
    "➕ <b>New campaign</b>\n\nStep 1 of 5: choose what you want to promote.",
    {
      inline_keyboard: [...typeButtons, [{ text: "✖️ Cancel", callback_data: "promo_cancel" }]]
    }
  );
}

async function askDestination(env, chatId, campaignType) {
  if (campaignType === "reactions") {
    return sendMessage(
      env,
      chatId,
      "Step 2 of 5: send the post link for reactions.\n\n" +
      "Add <b>@dragon_promotion_bot</b> as an admin of the channel first, then send a link like <code>t.me/yourchannel/42</code>.",
      cancelKeyboard()
    );
  }

  const place = campaignType === "channel" ? "channel" : "group";
  const example = place === "channel" ? "yourchannel" : "yourgroup";

  return sendMessage(
    env,
    chatId,
    `Step 2 of 5: send the ${place} link.\n\n` +
    `<b>First, add the bot as admin:</b>\n` +
    `1. Open your ${place} in Telegram.\n` +
    `2. Tap the ${place} name, then <b>Administrators</b>, then <b>Add Administrator</b>.\n` +
    `3. Search for <b>@dragon_promotion_bot</b> and select it.\n` +
    `4. Turn on <b>View members</b> (or Invite users), then save.\n\n` +
    `Without this, we cannot verify members and your campaign will not go live.\n\n` +
    `Then send the link, for example <code>t.me/${example}</code> or <code>@${example}</code>.`,
    cancelKeyboard()
  );
}

async function askDescription(env, chatId) {
  return sendMessage(
    env,
    chatId,
    "Step 3 of 5: describe what users will receive or do (5 to 300 characters).",
    cancelKeyboard()
  );
}

async function askQuantity(env, chatId) {
  return sendMessage(
    env,
    chatId,
    `Step 4 of 5: choose the number of people (minimum ${SUBSCRIBER_MIN_QTY}).`,
    {
      inline_keyboard: [
        QTY_PRESETS.slice(0, 3).map(n => ({ text: fmt(n), callback_data: "promo_qty_" + n })),
        QTY_PRESETS.slice(3).map(n => ({ text: fmt(n), callback_data: "promo_qty_" + n })),
        [{ text: "✏️ Custom quantity", callback_data: "promo_qty_custom" }],
        [{ text: "✖️ Cancel", callback_data: "promo_cancel" }]
      ]
    }
  );
}

async function showSummary(env, chatId, user, d) {
  const info = CAMPAIGN_TYPES[d.campaign_type];
  const total = priceFor(d.campaign_type, d.quantity);
  const balance = await getBalance(env, user.id);
  const available = Number(balance?.available || 0);
  const enough = available >= total;

  const keyboard = enough
    ? { inline_keyboard: [
        [{ text: "✅ Confirm and Publish", callback_data: "promo_confirm" }],
        [{ text: "✖️ Cancel Campaign", callback_data: "promo_cancel" }]
      ] }
    : { inline_keyboard: [[{ text: "✖️ Cancel Campaign", callback_data: "promo_cancel" }]] };

  return sendMessage(
    env,
    chatId,
    "🧾 <b>Order summary</b>\n\n" +
    `Type: ${esc(info.label)}\n` +
    `Destination: ${esc(d.destination)}\n` +
    `Description: ${esc(d.description)}\n` +
    `Quantity: ${fmt(d.quantity)}\n` +
    `Price per person: ${fmt(info.unit)} DRAGON\n` +
    `Total: <b>${fmt(total)} DRAGON</b>\n` +
    `Your available balance: ${fmt(available)} DRAGON\n\n` +
    (enough
      ? "Confirm to reserve this amount from your balance. The campaign goes live immediately, and unused DRAGON is returned if you cancel."
      : "⚠️ Insufficient DRAGON balance for this order."),
    keyboard
  );
}

async function createCampaign(env, chatId, user) {
  const id = String(user.id);
  const d = await getDraft(env, id);

  if (!d || d.step !== "summary") {
    return showPromoteMenu(env, chatId, user);
  }

  const claimed = await env.DB.prepare(`
    DELETE FROM promo_drafts WHERE telegram_id = ? AND step = 'summary'
  `).bind(id).run();

  if (!claimed.meta || claimed.meta.changes !== 1) {
    return sendMessage(env, chatId, "This campaign was already submitted.", promoKeyboard());
  }

  const info = CAMPAIGN_TYPES[d.campaign_type];
  if (!info || (info.kind !== "publishable" && info.kind !== "reaction")) {
    return sendMessage(env, chatId, "❌ This campaign type cannot be published yet.", promoKeyboard());
  }

  const total = Number(d.quantity) * info.unit;
  if (!Number.isInteger(total) || total <= 0) {
    return sendMessage(env, chatId, "❌ Invalid quantity. Start the campaign again.", promoKeyboard());
  }

  let username = null;
  let postId = null;
  const isReaction = d.campaign_type === "reactions";

  if (isReaction) {
    const parsed = parsePostDestination(d.destination);
    if (!parsed) return sendMessage(env, chatId, "❌ Invalid post link. Use https://t.me/yourchannel/42", promoKeyboard());
    username = parsed.chat_username;
    postId = parsed.post_id;
  } else {
    username = usernameFromDestination(d.destination);
  }

  if (!username) {
    return sendMessage(env, chatId, "❌ Invalid destination. Start the campaign again.", promoKeyboard());
  }

  const dup = await env.DB.prepare(`
    SELECT id FROM campaigns
    WHERE advertiser_id = ? AND destination = ? AND status = 'active'
    LIMIT 1
  `).bind(id, d.destination).first();

  if (dup) {
    return sendMessage(
      env,
      chatId,
      `❌ You already have an active campaign for this destination (#${dup.id}).`,
      promoKeyboard()
    );
  }

  // Move the total from available to reserved in one guarded step
  const move = await env.DB.prepare(`
    UPDATE balances SET available = available - ?, reserved = reserved + ?
    WHERE telegram_id = ? AND available >= ?
  `).bind(total, total, id, total).run();

  if (!move.meta || move.meta.changes !== 1) {
    const balance = await getBalance(env, id);
    return sendMessage(
      env,
      chatId,
      `❌ <b>Insufficient DRAGON balance.</b>\n\nRequired: ${fmt(total)} DRAGON\nAvailable: ${fmt(balance?.available)} DRAGON`,
      promoKeyboard()
    );
  }

  let campaignId = null;

  try {
    const result = await env.DB.prepare(`
      INSERT INTO campaigns
        (advertiser_id, campaign_type, destination, description, quantity, unit_price, total_cost, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'active', CURRENT_TIMESTAMP)
    `).bind(id, d.campaign_type, d.destination, d.description, Number(d.quantity), info.unit, total).run();

    campaignId = result.meta.last_row_id;
    if (!campaignId) throw new Error("campaign insert returned no id");

    const taskTitle = isReaction ? "React to @" + username + " post " + postId : "Join @" + username;
    const taskKind = isReaction ? "reaction" : "join";

    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO campaign_reserves
          (campaign_id, advertiser_id, reserved, spent, status, created_at)
        VALUES (?, ?, ?, 0, 'active', CURRENT_TIMESTAMP)
      `).bind(campaignId, id, total),

      env.DB.prepare(`
        INSERT INTO tasks
          (title, chat_username, reward, status, kind, campaign_id, message_id, created_at)
        VALUES (?, ?, ?, 'active', ?, ?, ?, CURRENT_TIMESTAMP)
      `).bind(taskTitle, username, info.unit, taskKind, campaignId, postId ? Number(postId) : null),

      env.DB.prepare(`
        INSERT INTO ledger (telegram_id, amount, description, created_at)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      `).bind(id, -total, "Campaign reserved #" + campaignId)
    ]);
  } catch (err) {
    console.log("CAMPAIGN CREATE FAILED", String(err?.stack || err));

    const undo = [
      env.DB.prepare(`
        UPDATE balances SET available = available + ?, reserved = reserved - ?
        WHERE telegram_id = ?
      `).bind(total, total, id)
    ];

    if (campaignId) {
      undo.push(
        env.DB.prepare(`DELETE FROM campaign_reserves WHERE campaign_id = ?`).bind(campaignId),
        env.DB.prepare(`DELETE FROM tasks WHERE campaign_id = ?`).bind(campaignId),
        env.DB.prepare(`DELETE FROM campaigns WHERE id = ?`).bind(campaignId)
      );
    }

    await env.DB.batch(undo);

    return sendMessage(
      env,
      chatId,
      "❌ The campaign could not be created. Your DRAGON was returned.\n\nError: " + esc(String(err?.message || err)),
      promoKeyboard()
    );
  }

  return sendMessage(
    env,
    chatId,
    `✅ <b>Campaign #${campaignId} is live</b>\n\n` +
    `Reserved: ${fmt(total)} DRAGON\n` +
    `Each verified person earns ${fmt(info.unit)} DRAGON from this reserve.\n\n` +
    "Unused DRAGON is returned if you cancel the campaign.",
    promoKeyboard()
  );
}

async function cancelCampaign(env, chatId, user, campaignId) {
  const id = String(user.id);

  const campaign = await env.DB.prepare(`
    SELECT id, status FROM campaigns WHERE id = ? AND advertiser_id = ?
  `).bind(Number(campaignId), id).first();

  if (!campaign) {
    return sendMessage(env, chatId, "❌ Campaign not found.", promoKeyboard());
  }

  if (campaign.status !== "active") {
    return sendMessage(env, chatId, "This campaign cannot be cancelled.", promoKeyboard());
  }

  const reserve = await env.DB.prepare(`
    SELECT reserved, spent FROM campaign_reserves
    WHERE campaign_id = ? AND status = 'active'
  `).bind(campaign.id).first();

  if (!reserve) {
    return sendMessage(env, chatId, "❌ This campaign has no active reserve.", promoKeyboard());
  }

  const refund = reserve.reserved - reserve.spent;

  const lock = await env.DB.prepare(`
    UPDATE campaign_reserves SET status = 'cancelled'
    WHERE campaign_id = ? AND status = 'active' AND spent = ?
  `).bind(campaign.id, reserve.spent).run();

  if (!lock.meta || lock.meta.changes !== 1) {
    return sendMessage(env, chatId, "The campaign changed while cancelling. Please try again.", promoKeyboard());
  }

  const steps = [
    env.DB.prepare(`
      UPDATE balances SET reserved = reserved - ?, available = available + ?
      WHERE telegram_id = ?
    `).bind(refund, refund, id),

    env.DB.prepare(`UPDATE campaigns SET status = 'cancelled' WHERE id = ?`).bind(campaign.id),

    env.DB.prepare(`UPDATE tasks SET status = 'paused' WHERE campaign_id = ?`).bind(campaign.id)
  ];

  if (refund > 0) {
    steps.push(
      env.DB.prepare(`
        INSERT INTO ledger (telegram_id, amount, description, created_at)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      `).bind(id, refund, "Campaign refund #" + campaign.id)
    );
  }

  await env.DB.batch(steps);

  return sendMessage(
    env,
    chatId,
    `✅ <b>Campaign #${campaign.id} cancelled</b>\n\n` +
    `Returned to your available balance: ${fmt(refund)} DRAGON\n` +
    "New task claims have stopped.",
    promoKeyboard()
  );
}

async function listCampaigns(env, chatId, user, title, withCancel = false) {
  const rows = await env.DB.prepare(`
    SELECT c.id, c.campaign_type, c.destination, c.quantity, c.total_cost, c.status,
           COALESCE(r.reserved, 0) AS reserved, COALESCE(r.spent, 0) AS spent
    FROM campaigns c
    LEFT JOIN campaign_reserves r ON r.campaign_id = c.id
    WHERE c.advertiser_id = ?
    ORDER BY c.id DESC LIMIT 10
  `).bind(String(user.id)).all();

  const list = rows.results || [];

  if (!list.length) {
    return sendMessage(env, chatId, `${title}\n\nNo campaigns yet.`, promoKeyboard());
  }

  const lines = list.map(c => {
    const unit = CAMPAIGN_TYPES[c.campaign_type]?.unit || 0;
    const joined = unit ? Math.floor(Number(c.spent) / unit) : 0;
    const remaining = Math.max(0, Number(c.quantity) - joined);
    const budgetLeft = Math.max(0, Number(c.reserved) - Number(c.spent));

    return (
      `<b>#${c.id}</b> · ${esc(c.destination)}\n` +
      `${esc(CAMPAIGN_TYPES[c.campaign_type]?.label || c.campaign_type)}\n` +
      `Joined: <b>${fmt(joined)}</b> of ${fmt(c.quantity)} · ${fmt(remaining)} left\n` +
      `Budget left: ${fmt(budgetLeft)} DRAGON of ${fmt(c.total_cost)}\n` +
      `Status: ${esc(String(c.status).replace(/_/g, " "))}`
    );
  });

  const cancelRows = withCancel
    ? list
        .filter(c => c.status === "active")
        .map(c => [{ text: `✖️ Cancel campaign #${c.id}`, callback_data: `promo_camp_cancel_${c.id}` }])
    : [];

  return sendMessage(
    env,
    chatId,
    `${title}\n\n` + lines.join("\n\n"),
    { inline_keyboard: [...cancelRows, ...promoKeyboard().inline_keyboard] }
  );
}

function pricingText() {
  return "💲 <b>Campaign pricing</b>\n\n" +
    "Channel or group members: 750 DRAGON each\n" +
    "Post reactions: 250 DRAGON each\n" +
    "Bot start: 2,500 DRAGON each (coming soon)\n" +
    "Mini App open: 3,000 DRAGON each (coming soon)\n" +
    `Minimum order: ${SUBSCRIBER_MIN_QTY}\n\n` +
    "Example: 50 channel members = 37,500 DRAGON\n" +
    "Example: 100 reactions = 25,000 DRAGON";
}

async function handlePromoCallback(env, chatId, user, data) {
  if (data.startsWith("promo_camp_cancel_")) {
    return cancelCampaign(env, chatId, user, data.replace("promo_camp_cancel_", ""));
  }

  if (data === "promo_menu") return showPromoteMenu(env, chatId, user);
  if (data === "promo_new") return startCampaign(env, chatId, user);
  if (data === "promo_pricing") return sendMessage(env, chatId, pricingText(), promoKeyboard());
  if (data === "promo_mine") return listCampaigns(env, chatId, user, "📋 <b>My Campaigns</b>", true);
  if (data === "promo_history") return listCampaigns(env, chatId, user, "🧾 <b>Promotion History</b>", false);
  if (data === "promo_confirm") return createCampaign(env, chatId, user);

  if (data === "promo_cancel") {
    await deleteDraft(env, user.id);
    return showPromoteMenu(env, chatId, user);
  }

  const draft = await getDraft(env, user.id);

  if (data.startsWith("promo_type_")) {
    const key = data.replace("promo_type_", "");
    const info = CAMPAIGN_TYPES[key];

    if (!info) {
      return sendMessage(env, chatId, "❌ Unknown campaign type.", promoKeyboard());
    }

    if (info.kind === "unpriced") {
      return sendMessage(
        env,
        chatId,
        "This type's pricing is not set yet. Choose Channel, Group or Reactions for now.",
        cancelKeyboard()
      );
    }

    if (info.kind === "priced_only") {
      return sendMessage(
        env,
        chatId,
        "Bot and Mini App campaigns cannot be published yet, because their completions cannot be verified. Choose Channel, Group or Reactions for now.",
        cancelKeyboard()
      );
    }

    await saveDraft(env, user.id, { step: "destination", campaign_type: key });
    return askDestination(env, chatId, key);
  }

  if (data === "promo_qty_custom") {
    if (!draft) return showPromoteMenu(env, chatId, user);
    await saveDraft(env, user.id, { ...draft, step: "quantity_custom" });
    return sendMessage(env, chatId, `Type the number of people (minimum ${SUBSCRIBER_MIN_QTY}).`, cancelKeyboard());
  }

  if (data.startsWith("promo_qty_")) {
    const n = Number(data.replace("promo_qty_", ""));
    if (!draft || draft.step !== "quantity" || !Number.isInteger(n)) {
      return showPromoteMenu(env, chatId, user);
    }
    const next = { ...draft, step: "summary", quantity: n };
    await saveDraft(env, user.id, next);
    return showSummary(env, chatId, user, next);
  }

  return showPromoteMenu(env, chatId, user);
}

async function handleDraftText(env, chatId, user, draft, text) {
  if (draft.step === "destination") {
    const normalized = validateDestination(draft.campaign_type, text);
    if (!normalized) {
      return sendMessage(
        env,
        chatId,
        "❌ That link is not valid for this campaign type. Send it again, or cancel.",
        cancelKeyboard()
      );
    }

    if (draft.campaign_type === "reactions") {
      const parsed = parsePostDestination(normalized);
      if (!parsed) return sendMessage(env, chatId, "❌ Send a post link like t.me/yourchannel/42", cancelKeyboard());
      const isAdmin = await botIsAdminIn(env, normalized);
      if (!isAdmin) {
        return sendMessage(env, chatId, "❌ The bot is not an admin of that channel yet. Add it as admin, then send the link again.", cancelKeyboard());
      }
    } else {
      const isAdmin = await botIsAdminIn(env, normalized);
      if (!isAdmin) {
        const place = draft.campaign_type === "channel" ? "channel" : "group";
        return sendMessage(
          env,
          chatId,
          `❌ The bot is not an admin of that ${place} yet.\n\n` +
          `Add <b>@dragon_promotion_bot</b> as an administrator with <b>View members</b> turned on, then send the link again.`,
          cancelKeyboard()
        );
      }
    }

    await saveDraft(env, user.id, { ...draft, step: "description", destination: normalized });
    return askDescription(env, chatId);
  }

  if (draft.step === "description") {
    if (text.length < 5 || text.length > 300) {
      return sendMessage(env, chatId, "❌ Description must be 5 to 300 characters.", cancelKeyboard());
    }
    await saveDraft(env, user.id, { ...draft, step: "quantity", description: text });
    return askQuantity(env, chatId);
  }

  if (draft.step === "quantity_custom") {
    const cleaned = text.replace(/[,\s]/g, "");
    const n = Number(cleaned);

    if (!/^\d+$/.test(cleaned) || n < SUBSCRIBER_MIN_QTY || n > 1000000) {
      return sendMessage(
        env,
        chatId,
        `❌ Enter a whole number from ${fmt(SUBSCRIBER_MIN_QTY)} to 1,000,000.`,
        cancelKeyboard()
      );
    }

    const next = { ...draft, step: "summary", quantity: n };
    await saveDraft(env, user.id, next);
    return showSummary(env, chatId, user, next);
  }

  return sendMessage(
    env,
    chatId,
    "Please use the buttons above, or tap Cancel to stop.",
    cancelKeyboard()
  );
}

// ---------- MAIN ACTIONS ----------

async function handleAction(env, chatId, user, action) {
  if (action === "menu") {
    return showHome(env, chatId, user.id);
  }

  if (action === "promote") {
    return showPromoteMenu(env, chatId, user);
  }

  if (action === "balance") {
    const balance = await getBalance(env, user.id);
    return sendMessage(
      env,
      chatId,
      `💰 <b>Your DRAGON Balance</b>\n\nAvailable: <b>${fmt(balance?.available)} DRAGON</b>\nReserved for campaigns: ${fmt(balance?.reserved)} DRAGON\nTest credits: ${fmt(balance?.test_credits)} DRAGON`
    );
  }

  if (action === "deposit") {
    return sendMessage(
      env,
      chatId,
      "🪙 <b>Choose a deposit network</b>\n\nSelect the network you will send from. You will then see only the address for that network.\n\nMinimum deposit: 5 USDT equivalent.",
      {
        inline_keyboard: [
          [{ text: "₿ Bitcoin (BTC)", callback_data: "dep_btc" }],
          [{ text: "💵 USDT TRC20", callback_data: "dep_trc20" }],
          [{ text: "💵 USDT BEP20", callback_data: "dep_bep20" }]
        ]
      }
    );
  }

  if (action === "dep_btc" || action === "dep_trc20" || action === "dep_bep20") {
    const networks = {
      dep_btc: {
        name: "Bitcoin (BTC)",
        address: env.BTC_ADDRESS,
        warning: "Send only Bitcoin (BTC) to this address. Other coins or tokens may be lost."
      },
      dep_trc20: {
        name: "USDT TRC20 (Tron network)",
        address: env.USDT_TRC20_ADDRESS,
        warning: "Send only USDT on the TRC20 (Tron) network. Other networks may be lost."
      },
      dep_bep20: {
        name: "USDT BEP20 (BNB Smart Chain)",
        address: env.USDT_BEP20_ADDRESS,
        warning: "Send only USDT on the BEP20 (BNB Smart Chain) network. Other networks may be lost."
      }
    };

    const net = networks[action];

    await sendMessage(env, chatId, "⏳ Loading your " + net.name + " address...");
    await new Promise(resolve => setTimeout(resolve, 5000));

    return sendMessage(
      env,
      chatId,
      "🪙 <b>" + net.name + " deposit address</b>\n\n<code>" + (net.address || "Not configured") + "</code>\n\n⚠️ " + net.warning + "\n\nMinimum deposit: 5 USDT equivalent.\n\nTap the address to copy it."
    );
  }

  if (action === "earn") {
    const blockedUntil = await earnBlockedUntil(env, user.id);
    if (blockedUntil) return sendMessage(env, chatId, earnBlockText(blockedUntil));
    return showEarnMenu(env, chatId, user);
  }

  if (action === "refer") {
    await payQualifiedReferrals(env, user.id);

    const link = `https://t.me/${env.BOT_USERNAME}?start=${user.id}`;

    const invited = await env.DB.prepare(`
      SELECT COUNT(*) AS total FROM referrals WHERE referrer_id = ?
    `).bind(String(user.id)).first();

    const qualified = await env.DB.prepare(`
      SELECT COUNT(*) AS total FROM referrals
      WHERE referrer_id = ? AND reward_status IN ('qualified', 'paid')
    `).bind(String(user.id)).first();

    const earned = await env.DB.prepare(`
      SELECT COALESCE(SUM(amount), 0) AS total
      FROM ledger
      WHERE telegram_id = ? AND description LIKE 'Referral%'
    `).bind(String(user.id)).first();

    return sendMessage(
      env,
      chatId,
      `👥 <b>Invite Friends</b>\n\n` +
      `Your referral link:\n${link}\n\n` +
      `📊 <b>Your referral stats</b>\n` +
      `Invited users: ${fmt(invited?.total)}\n` +
      `Qualified referrals: ${fmt(qualified?.total)}\n` +
      `Referral DRAGON earned: ${fmt(earned?.total)}\n\n` +
      `Reward: 2,500 DRAGON after your invited friend joins the official channel and completes their first verified task.\n\n` +
      `Advertiser commission: 1% on eligible paid campaigns.`
    );
  }

  if (action === "history") {
    const rows = await env.DB.prepare(`
      SELECT amount, description, created_at
      FROM ledger
      WHERE telegram_id = ?
      ORDER BY id DESC LIMIT 10
    `).bind(String(user.id)).all();

    const history = rows.results || [];

    if (!history.length) {
      return sendMessage(env, chatId, "📜 No transactions yet.");
    }

    const lines = history.map(item =>
      `${item.amount > 0 ? "+" : ""}${item.amount} DRAGON — ${esc(item.description)}`
    );

    return sendMessage(env, chatId, "📜 <b>Recent History</b>\n\n" + lines.join("\n"));
  }

  if (action === "support") {
    return sendMessage(
      env,
      chatId,
      "🆘 <b>Support</b>\n\nTap the button below to contact our support team.",
      {
        inline_keyboard: [
          [{ text: "💬 Open Support Chat", url: SUPPORT }]
        ]
      }
    );
  }
}

async function handleCallback(env, callback, ctx) {
  const data = callback.data;
  const chatId = callback.message.chat.id;
  const user = callback.from;

  await telegram(env, "answerCallbackQuery", {
    callback_query_id: callback.id
  });

  // Owner-only broadcast buttons
  if (String(user.id) === OWNER_ID && data.startsWith("bc_")) {
    if (data === "bc_all") return startBroadcast(env, chatId, "all");
    if (data === "bc_pick") return startBroadcast(env, chatId, "selected");
    if (data === "bc_send") return sendBroadcast(env, chatId);
    if (data === "bc_cancel") {
      await env.DB.prepare(`DELETE FROM broadcast_drafts WHERE telegram_id = ?`).bind(OWNER_ID).run();
      return sendMessage(env, chatId, "Broadcast cancelled.");
    }
  }

  if (data === "check_join") {
    if (!(await isMember(env, user.id))) {
      return sendMessage(env, chatId, "❌ You have not joined the official channel yet.");
    }
    await registerUser(env, user);
    return showHome(env, chatId, user.id);
  }

  if (!(await isMember(env, user.id))) {
    return showJoinMessage(env, chatId);
  }

  await registerUser(env, user);

  // Views: forward a post, wait silently, then Next / Report (no reward)
  if (data === "earn_views" || data.startsWith("view_")) {
    return handleViewCallback(env, chatId, user, data, ctx);
  }

  if (data.startsWith("earn_cat_") || data === "earn_back" || data.startsWith("task_check_")) {
    const blockedUntil = await earnBlockedUntil(env, user.id);
    if (blockedUntil) return sendMessage(env, chatId, earnBlockText(blockedUntil));
  }

  if (data.startsWith("earn_cat_")) {
    return showCategory(env, chatId, user, data.replace("earn_cat_", ""));
  }

  if (data === "earn_back") {
    return showEarnMenu(env, chatId, user);
  }

  if (data.startsWith("task_check_")) {
    return checkTask(env, chatId, user, data.replace("task_check_", ""));
  }

  if (data.startsWith("promo_")) {
    return handlePromoCallback(env, chatId, user, data);
  }

  return handleAction(env, chatId, user, data);
}

async function handleMessage(env, message) {
  if (!message.text) return;

  const chatId = message.chat.id;
  const user = message.from;
  const text = message.text.trim();

  // Owner-only admin and broadcast commands. Checked before membership so the owner always reaches them.
  if (text === "/admin") return handleAdminMessage(env, message);

  if (String(user.id) === OWNER_ID) {
    if (text === "/broadcast") return showBroadcastMenu(env, chatId);
    // If a broadcast is waiting for its text, this message is the content
    if (await handleBroadcastText(env, chatId, text)) return;
  }

  if (text.startsWith("/start")) {
    const parts = text.split(/\s+/);
    const referrer = parts[1] || null;

    // Keep the referrer even if the new user has not joined the channel yet
    if (!(await isMember(env, user.id))) {
      await registerUser(env, user, referrer);
      return showJoinMessage(env, chatId);
    }

    await registerUser(env, user, referrer);
    return showHome(env, chatId, user.id);
  }

  if (!(await isMember(env, user.id))) {
    return showJoinMessage(env, chatId);
  }

  await registerUser(env, user);

  if (MENU[text]) {
    await deleteDraft(env, user.id);
    return handleAction(env, chatId, user, MENU[text]);
  }

  const draft = await getDraft(env, user.id);
  if (draft) {
    return handleDraftText(env, chatId, user, draft, text);
  }

  if (text === "/balance") {
    return handleAction(env, chatId, user, "balance");
  }

  if (text === "/help") {
    return sendMessage(env, chatId, "Use the menu at the bottom to access DRAGON Marketplace.\n\nSupport: " + SUPPORT);
  }

  return showHome(env, chatId, user.id);
}

// ---------- REWARD SETTLEMENT (ads) ----------
// A reward is paid only when BOTH happen, in either order:
//   1. the user's page confirms the ad finished (client_completed)
//   2. Monetag sends a valued postback for the same session (postback_seen)

async function settleAd(env, sessionId, userId) {
  const isTest = env.ADS_TEST_MODE === "true";
  const finalStatus = isTest ? "test_rewarded" : "rewarded";

  const claim = await env.DB.prepare(`
    UPDATE ad_events SET status = ?
    WHERE session_id = ? AND telegram_id = ?
      AND status IN ('postback_seen', 'client_completed', 'pending_verification')
  `).bind(finalStatus, sessionId, String(userId)).run();

  if (!claim.meta || claim.meta.changes !== 1) {
    return false;
  }

  if (isTest) {
    await env.DB.prepare(`
      UPDATE balances SET test_credits = test_credits + ? WHERE telegram_id = ?
    `).bind(AD_REWARD, String(userId)).run();
    return true;
  }

  await env.DB.batch([
    env.DB.prepare(`
      UPDATE balances SET available = available + ? WHERE telegram_id = ?
    `).bind(AD_REWARD, String(userId)),

    env.DB.prepare(`
      INSERT INTO ledger (telegram_id, amount, description, created_at)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    `).bind(String(userId), AD_REWARD, "Monetag rewarded ad")
  ]);

  return true;
}

async function setCallbackStatus(env, eventKey, status) {
  await env.DB.prepare(`
    UPDATE provider_callbacks SET status = ? WHERE provider = 'monetag' AND event_id = ?
  `).bind(status, eventKey).run();
}

// ---------- MONETAG POSTBACK ----------

async function handleMonetagPostback(request, env) {
  const url = new URL(request.url);

  if (!env.MONETAG_POSTBACK_SECRET || url.searchParams.get("secret") !== env.MONETAG_POSTBACK_SECRET) {
    return new Response("Forbidden", { status: 403 });
  }

  const p = Object.fromEntries(url.searchParams.entries());
  delete p.secret;

  const ymid = String(p.ymid || "");
  const telegramId = String(p.telegram_id || "");

  if (!ymid) {
    return new Response("Missing ymid", { status: 400 });
  }

  const zoneOk = String(p.zone_id || "") === AD_ZONE_ID;
  const rewardable = p.reward_event_type === "valued" && zoneOk;

  const eventKey = [ymid, p.event_type || "", p.reward_event_type || "", telegramId].join(":");

  await env.DB.prepare(`
    INSERT OR IGNORE INTO provider_callbacks
      (provider, event_id, telegram_id, payload, status, received_at)
    VALUES ('monetag', ?, ?, ?, ?, CURRENT_TIMESTAMP)
  `).bind(
    eventKey,
    telegramId || null,
    JSON.stringify(p),
    rewardable ? "reward_candidate" : "not_rewardable"
  ).run();

  if (!rewardable) {
    return new Response("OK");
  }

  const session = await env.DB.prepare(`
    SELECT session_id, telegram_id, status FROM ad_events WHERE session_id = ?
  `).bind(ymid).first();

  if (!session || (telegramId && String(session.telegram_id) !== telegramId)) {
    await setCallbackStatus(env, eventKey, "no_matching_session");
    return new Response("OK");
  }

  if (session.status === "pending_verification") {
    await env.DB.prepare(`
      UPDATE ad_events SET status = 'postback_seen'
      WHERE session_id = ? AND status = 'pending_verification'
    `).bind(ymid).run();
    await setCallbackStatus(env, eventKey, "waiting_for_client");
    return new Response("OK");
  }

  if (session.status === "client_completed") {
    const credited = await settleAd(env, ymid, session.telegram_id);
    await setCallbackStatus(env, eventKey, credited ? "credited" : "duplicate_ignored");
    console.log("MONETAG REWARD SETTLED", ymid, credited);
    return new Response("OK");
  }

  await setCallbackStatus(env, eventKey, "duplicate_ignored");
  return new Response("OK");
}

// ---------- WEB APP AUTH AND API ----------

async function verifyWebApp(initData, botToken) {
  if (!initData || !botToken) return null;

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;

  params.delete("hash");

  const checkString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const encoder = new TextEncoder();

  const secretKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode("WebAppData"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const secret = await crypto.subtle.sign(
    "HMAC",
    secretKey,
    encoder.encode(botToken)
  );

  const key = await crypto.subtle.importKey(
    "raw",
    secret,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const calculated = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(checkString)
  );

  const calculatedHash = [...new Uint8Array(calculated)]
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");

  if (calculatedHash !== hash) return null;

  const authDate = Number(params.get("auth_date"));
  if (!authDate || Date.now() / 1000 - authDate > 86400) return null;

  try {
    return JSON.parse(params.get("user"));
  } catch {
    return null;
  }
}

async function identifyUser(request, env) {
  const initData = request.headers.get("X-Telegram-Init-Data");
  if (initData) {
    const user = await verifyWebApp(initData, env.BOT_TOKEN);
    if (user?.id) {
      await registerUser(env, user);
      return String(user.id);
    }
  }

  const adUser = request.headers.get("X-Ad-User");
  const adTs = request.headers.get("X-Ad-Ts");
  const adSig = request.headers.get("X-Ad-Sig");
  if (await verifyAdToken(env, adUser, adTs, adSig)) {
    await env.DB.prepare(`
      INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)
    `).bind(adUser).run();
    return adUser;
  }

  return null;
}

async function handleApi(request, env) {
  const id = await identifyUser(request, env);

  if (!id) {
    return Response.json({ error: "Could not verify your account. Open Watch Ads from the bot menu." }, { status: 401 });
  }

  const url = new URL(request.url);

  if (url.pathname === "/api/me") {
    const balance = await getBalance(env, id);
    return Response.json({
      available: balance?.available || 0,
      testCredits: balance?.test_credits || 0,
      adReward: AD_REWARD,
      testMode: env.ADS_TEST_MODE === "true"
    });
  }

  if (url.pathname === "/api/ad/start" && request.method === "POST") {
    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON" }, { status: 400 });
    }

    const sessionId = String(body.sessionId || "");

    if (!/^[a-zA-Z0-9-]{10,100}$/.test(sessionId)) {
      return Response.json({ error: "Invalid session" }, { status: 400 });
    }

    try {
      await env.DB.prepare(`
        INSERT INTO ad_events
          (session_id, telegram_id, status, created_at)
        VALUES (?, ?, 'pending_verification', CURRENT_TIMESTAMP)
      `).bind(sessionId, id).run();
    } catch {
      return Response.json({ error: "Duplicate ad session" }, { status: 409 });
    }

    return Response.json({ ok: true });
  }

  if (url.pathname === "/api/ad/complete" && request.method === "POST") {
    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON" }, { status: 400 });
    }

    const sessionId = String(body.sessionId || "");

    if (!/^[a-zA-Z0-9-]{10,100}$/.test(sessionId)) {
      return Response.json({ error: "Invalid session" }, { status: 400 });
    }

    const row = await env.DB.prepare(`
      SELECT status FROM ad_events WHERE session_id = ? AND telegram_id = ?
    `).bind(sessionId, id).first();

    if (!row) {
      return Response.json({ error: "Unknown ad session." }, { status: 404 });
    }

    if (row.status === "pending_verification") {
      await env.DB.prepare(`
        UPDATE ad_events SET status = 'client_completed'
        WHERE session_id = ? AND telegram_id = ? AND status = 'pending_verification'
      `).bind(sessionId, id).run();
    } else if (row.status === "postback_seen") {
      await settleAd(env, sessionId, id);
    }

    const after = await env.DB.prepare(`
      SELECT status FROM ad_events WHERE session_id = ? AND telegram_id = ?
    `).bind(sessionId, id).first();

    if (after?.status === "test_rewarded") {
      return Response.json({
        success: true,
        test: true,
        reward: AD_REWARD,
        message: "Test reward added. No spendable DRAGON was paid."
      });
    }

    if (after?.status === "rewarded") {
      return Response.json({
        success: true,
        reward: AD_REWARD,
        message: "Reward credited to your balance."
      });
    }

    return Response.json({
      success: true,
      pending: true,
      message: "Ad watched. Waiting for Monetag confirmation."
    });
  }

  return Response.json({ error: "Not found" }, { status: 404 });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({ status: "online", app: "DRAGON Marketplace" });
    }

    if (url.pathname === "/monetag-postback" && request.method === "GET") {
      return handleMonetagPostback(request, env);
    }

    if (url.pathname === "/telegram-webhook" && request.method === "POST") {
      const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");

      if (!env.WEBHOOK_SECRET || secret !== env.WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }

      const update = await request.json();
      console.log("UPDATE", JSON.stringify(update).slice(0, 300));

      try {
        if (update.message) await handleMessage(env, update.message);
        if (update.callback_query) await handleCallback(env, update.callback_query, ctx);
        if (update.message_reaction) await recordReaction(env, update.message_reaction);
        if (update.my_chat_member) await recordChatMember(env, update.my_chat_member);
      } catch (error) {
        console.log("UPDATE ERROR", String(error && error.stack ? error.stack : error));
      }

      return new Response("OK");
    }

    if (url.pathname.startsWith("/admin-api/")) {
      return handleAdminApi(request, env);
    }

    if (url.pathname.startsWith("/api/")) {
      return handleApi(request, env);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("DRAGON Marketplace is running.");
  },

  // Runs every hour (see wrangler.toml)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runMembershipSweep(env));
  }
};

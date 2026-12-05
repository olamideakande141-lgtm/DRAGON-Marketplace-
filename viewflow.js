// Views flow: one post at a time, view -> claim, verified via reserve + claim lock.

const fmt = n => Number(n || 0).toLocaleString();

async function tgCall(env, method, data) {
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data)
  });
  const result = await response.json();
  if (!result.ok) console.log("VIEW TELEGRAM ERROR", method, JSON.stringify(result));
  return result;
}

async function send(env, chatId, text, keyboard = null) {
  const data = { chat_id: chatId, text, parse_mode: "HTML" };
  if (keyboard) data.reply_markup = keyboard;
  return tgCall(env, "sendMessage", data);
}

function backKeyboard() {
  return { inline_keyboard: [[{ text: "⬅️ Back to categories", callback_data: "earn_back" }]] };
}

// Next unclaimed view task for this user (skips own campaigns)
async function nextViewTask(env, userId) {
  const rows = await env.DB.prepare(`
    SELECT t.id, t.title, t.chat_username, t.reward, t.campaign_id, t.post_id, c.advertiser_id
    FROM tasks t
    JOIN campaigns c ON c.id = t.campaign_id
    JOIN campaign_reserves r ON r.campaign_id = c.id
    WHERE t.status = 'active' AND t.kind = 'view'
      AND c.status = 'active' AND r.status = 'active'
      AND r.spent + t.reward <= r.reserved
    ORDER BY t.id DESC
    LIMIT 20
  `).all();

  for (const t of rows.results || []) {
    if (String(t.advertiser_id) === String(userId)) continue;
    const done = await env.DB.prepare(`
      SELECT 1 FROM view_claims WHERE task_id = ? AND telegram_id = ?
    `).bind(t.id, String(userId)).first();
    if (done) continue;
    return t;
  }
  return null;
}

function viewKeyboard(t) {
  const rows = [];
  if (t.post_id && t.chat_username) {
    rows.push([{ text: "👁 View Post", url: `https://t.me/${t.chat_username}/${t.post_id}` }]);
  } else if (t.chat_username) {
    rows.push([{ text: "👁 Open Channel", url: `https://t.me/${t.chat_username}` }]);
  }
  rows.push([{ text: "✅ I Viewed - Claim", callback_data: `view_claim_${t.id}` }]);
  rows.push([{ text: "⏭ Next", callback_data: "view_next" }]);
  rows.push([{ text: "⬅️ Back to categories", callback_data: "earn_back" }]);
  return { inline_keyboard: rows };
}

export async function startViews(env, chatId, user) {
  const t = await nextViewTask(env, String(user.id));
  if (!t) {
    return send(env, chatId, "👁 <b>Views</b>\n\nNo view tasks available for you right now.", backKeyboard());
  }
  return send(
    env, chatId,
    `👁 <b>Views</b>\n\n<b>${t.title}</b>\nReward: +${fmt(t.reward)} DRAGON\n\n1. Tap 👁 View Post and view am.\n2. Come back and tap ✅ I Viewed - Claim.`,
    viewKeyboard(t)
  );
}

async function claimView(env, chatId, user, taskId) {
  const userId = String(user.id);
  const t = await env.DB.prepare(`
    SELECT id, title, chat_username, reward, status, kind, campaign_id, post_id
    FROM tasks WHERE id = ?
  `).bind(Number(taskId)).first();

  if (!t || t.status !== "active" || t.kind !== "view" || !t.campaign_id) {
    return send(env, chatId, "This view task is no longer available.");
  }

  const done = await env.DB.prepare(`
    SELECT 1 FROM view_claims WHERE task_id = ? AND telegram_id = ?
  `).bind(t.id, userId).first();
  if (done) return send(env, chatId, "✅ You already claimed this view.");

  const reserve = await env.DB.prepare(`
    SELECT campaign_id, advertiser_id, reserved, spent
    FROM campaign_reserves WHERE campaign_id = ? AND status = 'active'
  `).bind(t.campaign_id).first();

  if (!reserve || reserve.spent + t.reward > reserve.reserved) {
    return send(env, chatId, "This campaign has no funds left.");
  }
  if (String(reserve.advertiser_id) === userId) {
    return send(env, chatId, "You cannot complete your own campaign.");
  }

  const claim = await env.DB.prepare(`
    INSERT OR IGNORE INTO view_claims (task_id, campaign_id, telegram_id, post_id, status, created_at)
    VALUES (?, ?, ?, ?, 'verified', CURRENT_TIMESTAMP)
  `).bind(t.id, t.campaign_id, userId, String(t.post_id || "")).run();

  if (!claim.meta || claim.meta.changes !== 1) {
    return send(env, chatId, "✅ You already claimed this view.");
  }

  const spend = await env.DB.prepare(`
    UPDATE campaign_reserves SET spent = spent + ?
    WHERE campaign_id = ? AND status = 'active' AND spent + ? <= reserved
  `).bind(t.reward, t.campaign_id, t.reward).run();

  if (!spend.meta || spend.meta.changes !== 1) {
    await env.DB.prepare(`DELETE FROM view_claims WHERE task_id = ? AND telegram_id = ?`).bind(t.id, userId).run();
    return send(env, chatId, "This campaign has no funds left.");
  }

  const after = await env.DB.prepare(`
    SELECT reserved, spent FROM campaign_reserves WHERE campaign_id = ?
  `).bind(t.campaign_id).first();
  const finished = after && after.spent >= after.reserved;

  const steps = [
    env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(userId),
    env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(t.reward, userId),
    env.DB.prepare(`UPDATE balances SET reserved = reserved - ? WHERE telegram_id = ?`).bind(t.reward, String(reserve.advertiser_id)),
    env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`).bind(userId, t.reward, "View reward: " + t.title),
    env.DB.prepare(`UPDATE referrals SET reward_status = 'qualified', qualified_at = CURRENT_TIMESTAMP WHERE referred_id = ? AND reward_status = 'pending'`).bind(userId)
  ];

  if (finished) {
    steps.push(
      env.DB.prepare(`UPDATE campaign_reserves SET status = 'completed' WHERE campaign_id = ?`).bind(t.campaign_id),
      env.DB.prepare(`UPDATE campaigns SET status = 'completed' WHERE id = ?`).bind(t.campaign_id),
      env.DB.prepare(`UPDATE tasks SET status = 'completed' WHERE campaign_id = ?`).bind(t.campaign_id)
    );
  }

  await env.DB.batch(steps);

  await send(env, chatId, `✅ Verified. +${fmt(t.reward)} DRAGON added to your balance.`);

  // Show next one immediately
  return startViews(env, chatId, user);
}

// Called from worker.js for view_* callbacks
export async function handleViewCallback(env, chatId, user, data) {
  if (data === "view_next") return startViews(env, chatId, user);
  if (data.startsWith("view_claim_")) return claimView(env, chatId, user, data.replace("view_claim_", ""));
  return startViews(env, chatId, user);
}

// Alias - worker.js may import either name
export const handleViewAction = handleViewCallback;

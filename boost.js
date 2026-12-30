// boost.js - Premium Boost tasks. The 7/30 days is how long the promotion runs.
const fmt = n => Number(n || 0).toLocaleString();
const PREMIUM = `c.campaign_type IN ('premium7','premium30')`;
const DAYS = `(CASE c.campaign_type WHEN 'premium7' THEN '-7 days' ELSE '-30 days' END)`;
const back = { inline_keyboard: [[{ text: "⬅️ Back to categories", callback_data: "earn_back" }]] };

async function tg(env, method, data) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
  });
  return r.json();
}

const send = (env, chatId, text, keyboard = back) =>
  tg(env, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML", reply_markup: keyboard });

async function openBoosts(env, userId) {
  const rows = await env.DB.prepare(`
    SELECT t.id, t.title, t.chat_username, t.reward
    FROM tasks t JOIN campaigns c ON c.id = t.campaign_id JOIN campaign_reserves r ON r.campaign_id = c.id
    WHERE ${PREMIUM} AND t.status = 'active' AND c.status = 'active' AND r.status = 'active'
      AND r.spent + t.reward <= r.reserved AND c.created_at > datetime('now', ${DAYS})
      AND c.advertiser_id != ?
      AND NOT EXISTS (SELECT 1 FROM task_claims k WHERE k.task_id = t.id AND k.telegram_id = ?)
    ORDER BY t.id DESC LIMIT 20
  `).bind(userId, userId).all();
  return rows.results || [];
}

// The front number is every live boost order in the bot, for all users
export async function countBoostTasks(env) {
  const row = await env.DB.prepare(`
    SELECT COUNT(*) AS n
    FROM tasks t JOIN campaigns c ON c.id = t.campaign_id JOIN campaign_reserves r ON r.campaign_id = c.id
    WHERE ${PREMIUM} AND t.status = 'active' AND c.status = 'active' AND r.status = 'active'
      AND r.spent + t.reward <= r.reserved AND c.created_at > datetime('now', ${DAYS})
  `).first();
  return Number(row?.n || 0);
}

export async function showBoostTasks(env, chatId, user) {
  if (!user.is_premium) return send(env, chatId, "⭐ <b>Only Telegram Premium users can perform boost tasks.</b>");
  const tasks = await openBoosts(env, String(user.id));
  if (!tasks.length) return send(env, chatId, "⚡ <b>Boost</b>\n\nNo tasks available for you right now.");
  const rows = tasks.flatMap(t => [
    [{ text: `⚡ +${fmt(t.reward)} | Boost @${t.chat_username}`, url: `https://t.me/${t.chat_username}?boost` }],
    [{ text: "✅ Check", callback_data: `task_check_${t.id}` }, { text: "🚩 Report", callback_data: `proof_report_${t.id}` }]
  ]);
  return send(env, chatId, "⚡ <b>Boost</b>\n\n1. Tap the task and boost the channel.\n2. Come back and tap ✅ Check.",
    { inline_keyboard: [...rows, ...back.inline_keyboard] });
}

// Returns false when the task is not a boost task, so checkTask handles it
export async function checkBoost(env, chatId, user, taskId) {
  const uid = String(user.id);
  const t = await env.DB.prepare(`
    SELECT t.id, t.title, t.chat_username, t.reward, t.campaign_id, c.advertiser_id,
           CAST(strftime('%s', t.created_at) AS INTEGER) AS created,
           (t.status = 'active' AND c.status = 'active' AND c.created_at > datetime('now', ${DAYS})) AS live
    FROM tasks t JOIN campaigns c ON c.id = t.campaign_id
    WHERE t.id = ? AND ${PREMIUM}
  `).bind(Number(taskId)).first();
  if (!t) return false;
  const reply = async text => { await send(env, chatId, text); return true; };

  if (!t.live) return reply("This task is no longer available.");
  if (!user.is_premium) return reply("⭐ Boost tasks are for Telegram Premium users only.");
  if (String(t.advertiser_id) === uid) return reply("You cannot complete your own campaign.");

  const r = await tg(env, "getUserChatBoosts", { chat_id: "@" + t.chat_username, user_id: user.id });
  if (!r.ok) return reply("⚠️ We could not check your boost right now. Try again later.");
  if (!r.result.boosts.some(b => b.add_date >= t.created)) {
    return reply("❌ No new boost found. Boost the channel using the task button, then tap Check.");
  }

  const claim = await env.DB.prepare(`INSERT OR IGNORE INTO task_claims (task_id, telegram_id, status, created_at) VALUES (?, ?, 'verified', CURRENT_TIMESTAMP)`)
    .bind(t.id, uid).run();
  if (claim.meta?.changes !== 1) return reply("✅ You already completed this task.");

  const spend = await env.DB.prepare(`UPDATE campaign_reserves SET spent = spent + ? WHERE campaign_id = ? AND status = 'active' AND spent + ? <= reserved`)
    .bind(t.reward, t.campaign_id, t.reward).run();
  if (spend.meta?.changes !== 1) {
    await env.DB.prepare(`DELETE FROM task_claims WHERE task_id = ? AND telegram_id = ?`).bind(t.id, uid).run();
    return reply("This campaign has no funds left.");
  }

  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(uid),
    env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(t.reward, uid),
    env.DB.prepare(`UPDATE balances SET reserved = reserved - ? WHERE telegram_id = ?`).bind(t.reward, String(t.advertiser_id)),
    env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`)
      .bind(uid, t.reward, "Boost reward: " + t.title),
    env.DB.prepare(`UPDATE referrals SET reward_status = 'qualified', qualified_at = CURRENT_TIMESTAMP WHERE referred_id = ? AND reward_status = 'pending'`).bind(uid)
  ]);
  return reply(`✅ Boost verified. +${fmt(t.reward)} DRAGON added.`);
}

// Ends promotions whose 7 or 30 days are over and refunds what was not used
export async function expireBoosts(env) {
  const rows = await env.DB.prepare(`
    SELECT c.id, c.advertiser_id, r.reserved, r.spent
    FROM campaigns c JOIN campaign_reserves r ON r.campaign_id = c.id
    WHERE ${PREMIUM} AND c.status IN ('active','paused') AND r.status = 'active'
      AND c.created_at <= datetime('now', ${DAYS}) LIMIT 20
  `).all();
  for (const c of rows.results || []) {
    const lock = await env.DB.prepare(`UPDATE campaign_reserves SET status = 'completed' WHERE campaign_id = ? AND status = 'active' AND spent = ?`)
      .bind(c.id, c.spent).run();
    if (lock.meta?.changes !== 1) continue;
    const refund = c.reserved - c.spent;
    await env.DB.batch([
      env.DB.prepare(`UPDATE campaigns SET status = 'completed' WHERE id = ?`).bind(c.id),
      env.DB.prepare(`UPDATE tasks SET status = 'completed' WHERE campaign_id = ?`).bind(c.id),
      env.DB.prepare(`UPDATE balances SET reserved = reserved - ?, available = available + ? WHERE telegram_id = ?`).bind(refund, refund, String(c.advertiser_id)),
      env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`)
        .bind(String(c.advertiser_id), refund, "Boost ended, refund #" + c.id)
    ]);
    await send(env, c.advertiser_id, `⚡ Boost promotion #${c.id} has ended. Returned: ${fmt(refund)} DRAGON`);
  }
}

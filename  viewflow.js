// viewflow.js
const VIEW_WAIT_SEC = 15;

function esc(v) { return String(v ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;"); }

async function send(env, chatId, text, keyboard) {
  const data = { chat_id: chatId, text, parse_mode: "HTML" };
  if (keyboard) data.reply_markup = keyboard;
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
  });
  return r.json();
}

async function liveViewTasks(env) {
  const rows = await env.DB.prepare(`
    SELECT t.id, t.title, t.chat_username, t.reward, t.message_id
    FROM tasks t
    JOIN campaigns c ON c.id = t.campaign_id
    JOIN campaign_reserves r ON r.campaign_id = c.id
    WHERE t.status = 'active' AND t.kind = 'view'
      AND c.status = 'active' AND r.status = 'active'
      AND r.spent + t.reward <= r.reserved
    ORDER BY t.id DESC LIMIT 20
  `).all();
  return rows.results || [];
}

export async function handleViewCallback(env, chatId, user, data) {
  const uid = String(user.id);

  if (data === "earn_views") {
    const tasks = await liveViewTasks(env);
    const open = [];
    for (const t of tasks) {
      const done = await env.DB.prepare(`SELECT 1 FROM view_claims WHERE task_id = ? AND telegram_id = ?`).bind(t.id, uid).first();
      if (!done) open.push(t);
    }
    if (!open.length) return send(env, chatId, "No view tasks available right now.", { inline_keyboard: [[{ text: "⬅️ Back", callback_data: "earn_back" }]] });

    const buttons = open.map(v => [{ text: `+${v.reward} · ${v.title}`, callback_data: `view_start_${v.id}` }]);
    return send(env, chatId, "👁 <b>Views</b>\n\nOpen the post, stay in the channel for at least <b>15 seconds</b>, then come back and tap Claim.", { inline_keyboard: [...buttons, [{ text: "⬅️ Back", callback_data: "earn_back" }]] });
  }

  if (data.startsWith("view_start_")) {
    const taskId = Number(data.replace("view_start_", ""));
    const task = await env.DB.prepare(`SELECT id, title, chat_username, reward, message_id FROM tasks WHERE id = ? AND kind = 'view' AND status = 'active'`).bind(taskId).first();
    if (!task) return send(env, chatId, "❌ Task unavailable.");

    await env.DB.prepare(`INSERT OR REPLACE INTO view_attempts (telegram_id, task_id, started_at) VALUES (?, ?, strftime('%s','now'))`).bind(uid, taskId).run();

    return send(env, chatId, `👁 <b>${esc(task.title)}</b>\n\nOpen the post below and stay in the channel for <b>15 seconds</b>, then tap <b>I'm Back</b>.`, {
      inline_keyboard: [
        [{ text: "📖 Open Post", url: `https://t.me/${task.chat_username}/${task.message_id}` }],
        [{ text: "✅ I'm Back", callback_data: `view_claim_${taskId}` }],
        [{ text: "⬅️ Cancel", callback_data: "earn_views" }]
      ]
    });
  }

  if (data.startsWith("view_claim_")) {
    const taskId = Number(data.replace("view_claim_", ""));
    const attempt = await env.DB.prepare(`SELECT started_at FROM view_attempts WHERE telegram_id = ? AND task_id = ?`).bind(uid, taskId).first();
    if (!attempt) return send(env, chatId, "Tap the task first to start the timer.");

    const elapsed = Math.floor(Date.now() / 1000) - Number(attempt.started_at);
    if (elapsed < VIEW_WAIT_SEC) {
      await env.DB.prepare(`DELETE FROM view_attempts WHERE telegram_id = ? AND task_id = ?`).bind(uid, taskId).run();
      return send(env, chatId, `⏱ You came back after only <b>${elapsed}s</b>. You must stay at least <b>15 seconds</b>.\n\nThe timer has been reset. Tap to try again.`, { inline_keyboard: [[{ text: "🔁 Try Again", callback_data: `view_start_${taskId}` }]] });
    }

    const claimed = await env.DB.prepare(`SELECT 1 FROM view_claims WHERE telegram_id = ? AND task_id = ?`).bind(uid, taskId).first();
    if (claimed) return send(env, chatId, "✅ You already claimed this task.");

    const task = await env.DB.prepare(`SELECT id, title, chat_username, reward, message_id, campaign_id FROM tasks WHERE id = ?`).bind(taskId).first();
    if (!task) return send(env, chatId, "❌ Task unavailable.");

    const reserve = await env.DB.prepare(`SELECT advertiser_id, reserved, spent FROM campaign_reserves WHERE campaign_id = ? AND status = 'active'`).bind(task.campaign_id).first();
    if (!reserve || reserve.spent + task.reward > reserve.reserved) return send(env, chatId, "This campaign has no funds left.");
    if (String(reserve.advertiser_id) === uid) return send(env, chatId, "You cannot complete your own campaign.");

    const reward = Number(task.reward);
    const spend = await env.DB.prepare(`UPDATE campaign_reserves SET spent = spent + ? WHERE campaign_id = ? AND status = 'active' AND spent + ? <= reserved`).bind(reward, task.campaign_id, reward).run();
    if (!spend.meta || spend.meta.changes !== 1) return send(env, chatId, "This campaign has no funds left.");

    await env.DB.batch([
      env.DB.prepare(`INSERT INTO view_claims (task_id, campaign_id, telegram_id, post_id) VALUES (?, ?, ?, ?)`).bind(taskId, task.campaign_id, uid, String(task.message_id)),
      env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(uid),
      env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(reward, uid),
      env.DB.prepare(`UPDATE balances SET reserved = reserved - ? WHERE telegram_id = ?`).bind(reward, String(reserve.advertiser_id)),
      env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`).bind(uid, reward, "View reward: " + task.title),
      env.DB.prepare(`DELETE FROM view_attempts WHERE telegram_id = ? AND task_id = ?`).bind(uid, taskId)
    ]);

    return send(env, chatId, `✅ Reward credited: +${reward} DRAGON`, { inline_keyboard: [[{ text: "👁 More Views", callback_data: "earn_views" }]] });
  }
}
// membership.js
export async function runMembershipSweep(env) {
  const now = Math.floor(Date.now() / 1000);

  // 1. Check for newly expired watches (14 days passed)
  const expired = await env.DB.prepare(`
    SELECT * FROM membership_watch 
    WHERE status = 'watching' AND protect_until <= ?
  `).bind(now).all();

  for (const watch of expired.results || []) {
    const task = await env.DB.prepare(`SELECT chat_username FROM tasks WHERE id = ?`).bind(watch.task_id).first();
    if (!task) continue;

    const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/getChatMember`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: "@" + task.chat_username, user_id: watch.telegram_id })
    });
    
    const data = await r.json();
    const isMember = data.ok && ["member", "administrator", "creator"].includes(data.result.status);

    if (!isMember) {
      // They left early! Block indefinitely, deduct funds, and start warnings.
      await env.DB.batch([
        env.DB.prepare(`UPDATE users SET status = 'suspended', earn_block_until = 9999999999 WHERE telegram_id = ?`).bind(watch.telegram_id),
        env.DB.prepare(`UPDATE membership_watch SET status = 'failed', warned_at = ?, warn_count = 1 WHERE id = ?`).bind(now, watch.id),
        env.DB.prepare(`UPDATE balances SET available = available - ? WHERE telegram_id = ?`).bind(watch.amount, watch.telegram_id),
        env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`)
          .bind(watch.telegram_id, -watch.amount, "Left channel early: penalty")
      ]);

      await sendWarning(env, watch.telegram_id);
    } else {
      await env.DB.prepare(`UPDATE membership_watch SET status = 'completed' WHERE id = ?`).bind(watch.id).run();
    }
  }

  // 2. Send 5-minute warnings for 'failed' watches (up to 24 hours / 288 times)
  const failedWatches = await env.DB.prepare(`
    SELECT * FROM membership_watch
    WHERE status = 'failed' AND warn_count < 288 AND warned_at <= ?
  `).bind(now - 300).all();

  for (const watch of failedWatches.results || []) {
    await sendWarning(env, watch.telegram_id);
    await env.DB.prepare(`UPDATE membership_watch SET warned_at = ?, warn_count = warn_count + 1 WHERE id = ?`).bind(now, watch.id).run();
  }
}

async function sendWarning(env, telegramId) {
  await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: telegramId,
      text: "🚫 <b>WARNING:</b> You left a channel before the 14-day protection ended. Your earning is paused indefinitely.\n\nContact support to be pardoned.",
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[{ text: "🆘 Contact Support", url: "https://t.me/dragon_supports_bot" }]] }
    })
  });
}
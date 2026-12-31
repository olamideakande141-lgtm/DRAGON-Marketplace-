// membership.js
const WARN_EVERY = 600;          // warn every 10 minutes
const GRACE = 24 * 3600;         // 24 hours to rejoin, then ban
const BAN_RULE_START = 1798675200; // older cases are not auto-banned (31 Dec 2026 UTC)
const SUPPORT = { inline_keyboard: [[{ text: "🆘 Contact Admin", url: "https://t.me/dragon_supports_bot" }]] };

export async function runMembershipSweep(env) {
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS banned_users (telegram_id TEXT PRIMARY KEY, reason TEXT, created_at TEXT)`).run();

  await checkWatched(env, now);
  await handleLeavers(env, now);
}

// Checks protected members in turn. warned_at holds the last check time here
async function checkWatched(env, now) {
  const rows = await env.DB.prepare(`
    SELECT w.*, t.chat_username FROM membership_watch w JOIN tasks t ON t.id = w.task_id
    WHERE w.status = 'watching'
    ORDER BY (w.protect_until <= ?) DESC, COALESCE(w.warned_at, 0) ASC
    LIMIT 20
  `).bind(now).all();

  for (const w of rows.results || []) {
    const member = await isMember(env, w.chat_username, w.telegram_id);

    if (member !== false) {
      const done = member === true && w.protect_until <= now;
      await env.DB.prepare(`UPDATE membership_watch SET status = ?, warned_at = ? WHERE id = ?`)
        .bind(done ? "completed" : "watching", now, w.id).run();
      continue;
    }

    // Left early: pause earning, take the reward back, start the 24 hours
    await env.DB.batch([
      env.DB.prepare(`UPDATE users SET status = 'suspended', earn_block_until = 9999999999 WHERE telegram_id = ?`).bind(w.telegram_id),
      env.DB.prepare(`UPDATE membership_watch SET status = 'failed', protect_until = ?, warned_at = 0, warn_count = 0 WHERE id = ?`).bind(now, w.id),
      env.DB.prepare(`UPDATE balances SET available = available - ? WHERE telegram_id = ?`).bind(w.amount, w.telegram_id),
      env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`)
        .bind(w.telegram_id, -w.amount, "Left channel early: penalty")
    ]);
  }
}

// Warns, lifts the pause after a rejoin, or bans after 24 hours
async function handleLeavers(env, now) {
  const rows = await env.DB.prepare(`
    SELECT w.*, t.chat_username FROM membership_watch w JOIN tasks t ON t.id = w.task_id
    WHERE w.status = 'failed'
      AND w.telegram_id NOT IN (SELECT telegram_id FROM banned_users)
      AND COALESCE((
        SELECT a.action FROM admin_audit_logs a
        WHERE a.target = w.telegram_id AND a.action IN ('suspend', 'reactivate')
        ORDER BY a.rowid DESC LIMIT 1
      ), '') != 'suspend'
      AND (w.protect_until >= ? OR w.warn_count < 144)
      AND COALESCE(w.warned_at, 0) <= ?
    ORDER BY w.warned_at ASC
    LIMIT 10
  `).bind(BAN_RULE_START, now - WARN_EVERY + 30).all();

  const handled = new Set();
  for (const w of rows.results || []) {
    const member = await isMember(env, w.chat_username, w.telegram_id);

    if (member === true) {
      await env.DB.prepare(`UPDATE membership_watch SET status = 'rejoined' WHERE id = ?`).bind(w.id).run();
      const other = await env.DB.prepare(`SELECT 1 FROM membership_watch WHERE telegram_id = ? AND status = 'failed'`).bind(w.telegram_id).first();
      if (!other) {
        await env.DB.prepare(`UPDATE users SET status = 'active', earn_block_until = 0 WHERE telegram_id = ?`).bind(w.telegram_id).run();
        await send(env, w.telegram_id, "✅ Welcome back. Your earning is open again.");
      }
      continue;
    }

    const recent = w.protect_until >= BAN_RULE_START;

    if (member === false && recent && now - w.protect_until >= GRACE) {
      await env.DB.batch([
        env.DB.prepare(`INSERT OR REPLACE INTO banned_users (telegram_id, reason, created_at) VALUES (?, 'Did not rejoin within 24 hours', CURRENT_TIMESTAMP)`).bind(w.telegram_id),
        env.DB.prepare(`UPDATE membership_watch SET status = 'banned' WHERE telegram_id = ? AND status = 'failed'`).bind(w.telegram_id)
      ]);
      await send(env, w.telegram_id, "⛔ You have been banned because you did not rejoin within 24 hours.\n\nIf this was a mistake, contact admin.", SUPPORT);
      handled.add(w.telegram_id);
      continue;
    }

    if (!handled.has(w.telegram_id)) {
      handled.add(w.telegram_id);
      await send(env, w.telegram_id,
        `🚫 <b>WARNING:</b> You left @${w.chat_username} early. Your earning is paused.\n\nRejoin within 24 hours of leaving being detected, or you will be banned.`,
        { inline_keyboard: [[{ text: "➡️ Rejoin", url: `https://t.me/${w.chat_username}` }], ...SUPPORT.inline_keyboard] });
    }
    await env.DB.prepare(`UPDATE membership_watch SET warned_at = ?, warn_count = warn_count + 1 WHERE id = ?`).bind(now, w.id).run();
  }
}

async function tg(env, method, data) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
  });
  return r.json();
}

// true or false, or null when Telegram could not answer
async function isMember(env, chat, userId) {
  const r = await tg(env, "getChatMember", { chat_id: "@" + chat, user_id: userId });
  if (!r.ok) return null;
  return ["member", "administrator", "creator"].includes(r.result.status)
    || (r.result.status === "restricted" && r.result.is_member);
}

function send(env, chatId, text, keyboard) {
  return tg(env, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML", reply_markup: keyboard });
}
// Membership protection for join tasks.
// 14 days of watching after each verified join. If a user leaves: warning, 24 hours to rejoin,
// then the reward is reversed and earning is paused for 14 days.

const PROTECT_SECONDS = 14 * 86400;
const GRACE_SECONDS = 24 * 3600;
const BLOCK_SECONDS = 14 * 86400;
const SWEEP_LIMIT = 50;

const fmt = n => Number(n || 0).toLocaleString();

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

async function tgCall(env, method, data) {
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data)
  });
  const result = await response.json();
  if (!result.ok) console.log("MEMBERSHIP TELEGRAM ERROR", method, JSON.stringify(result));
  return result;
}

async function notify(env, userId, text) {
  return tgCall(env, "sendMessage", { chat_id: Number(userId), text, parse_mode: "HTML" });
}

// true = member, false = not a member, null = could not verify (never punish on an unknown result)
async function isMemberNow(env, chatUsername, userId) {
  const r = await tgCall(env, "getChatMember", { chat_id: "@" + chatUsername, user_id: Number(userId) });
  if (!r.ok) return null;
  return ["member", "administrator", "creator"].includes(r.result.status);
}

// Every verified join claim gets a 14-day watch record
async function startWatches(env) {
  await env.DB.prepare(`
    INSERT OR IGNORE INTO membership_watch
      (claim_id, task_id, telegram_id, amount, protect_until, status, created_at)
    SELECT tc.id, tc.task_id, tc.telegram_id, t.reward,
           CAST(strftime('%s', tc.created_at) AS INTEGER) + ?, 'watching', CURRENT_TIMESTAMP
    FROM task_claims tc
    JOIN tasks t ON t.id = tc.task_id
    WHERE t.kind = 'join' AND tc.status = 'verified'
  `).bind(PROTECT_SECONDS).run();
}

// Takes the reward back. The campaign gets its DRAGON back, and the user is paused from earning.
async function reverseReward(env, w, task, now) {
  const amount = Number(w.amount);
  const userId = String(w.telegram_id);

  // Lock first: if another run already reversed this row, stop here
  const lock = await env.DB.prepare(`
    UPDATE membership_watch SET status = 'reversed' WHERE id = ? AND status = 'left'
  `).bind(w.id).run();

  if (!lock.meta || lock.meta.changes !== 1) return false;

  const reserve = task.campaign_id
    ? await env.DB.prepare(`
        SELECT advertiser_id, status FROM campaign_reserves WHERE campaign_id = ?
      `).bind(task.campaign_id).first()
    : null;

  const bal = await env.DB.prepare(`
    SELECT available FROM balances WHERE telegram_id = ?
  `).bind(userId).first();

  const available = Number(bal?.available || 0);
  const debit = Math.min(available, amount);
  const debt = amount - debit;

  await env.DB.prepare(`UPDATE membership_watch SET debt = ? WHERE id = ?`).bind(debt, w.id).run();

  const steps = [
    env.DB.prepare(`UPDATE task_claims SET status = 'reversed' WHERE id = ?`).bind(w.claim_id),
    env.DB.prepare(`UPDATE users SET earn_block_until = ? WHERE telegram_id = ?`).bind(now + BLOCK_SECONDS, userId)
  ];

  if (debit > 0) {
    steps.push(
      env.DB.prepare(`UPDATE balances SET available = available - ? WHERE telegram_id = ?`).bind(debit, userId),
      env.DB.prepare(`
        INSERT INTO ledger (telegram_id, amount, description, created_at)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      `).bind(userId, -debit, "Reversed reward: left " + task.title)
    );
  }

  if (reserve) {
    const advertiserId = String(reserve.advertiser_id);

    if (reserve.status === "active") {
      steps.push(
        env.DB.prepare(`
          UPDATE campaign_reserves SET spent = spent - ? WHERE campaign_id = ? AND status = 'active'
        `).bind(amount, task.campaign_id),
        env.DB.prepare(`UPDATE balances SET reserved = reserved + ? WHERE telegram_id = ?`).bind(amount, advertiserId)
      );
    } else {
      // Campaign already ended or cancelled: return the DRAGON to the advertiser's available balance
      steps.push(
        env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(amount, advertiserId)
      );
    }

    steps.push(
      env.DB.prepare(`
        INSERT INTO ledger (telegram_id, amount, description, created_at)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      `).bind(advertiserId, amount, "Reward returned to campaign #" + task.campaign_id)
    );
  }

  await env.DB.batch(steps);
  return true;
}

export async function runMembershipSweep(env) {
  const now = nowSec();

  await startWatches(env);

  const rows = await env.DB.prepare(`
    SELECT id, claim_id, task_id, telegram_id, amount, protect_until, status, warned_at
    FROM membership_watch
    WHERE status IN ('watching', 'left')
    ORDER BY id
    LIMIT ?
  `).bind(SWEEP_LIMIT).all();

  for (const w of rows.results || []) {
    const task = await env.DB.prepare(`
      SELECT title, chat_username, campaign_id FROM tasks WHERE id = ?
    `).bind(w.task_id).first();

    if (!task) continue;

    const title = esc(task.title);
    const member = await isMemberNow(env, task.chat_username, w.telegram_id);

    // Unknown result: do nothing this round
    if (member === null) continue;

    if (member) {
      if (w.status === "left") {
        await env.DB.prepare(`
          UPDATE membership_watch SET status = 'watching', warned_at = NULL WHERE id = ?
        `).bind(w.id).run();

        await notify(env, w.telegram_id, `✅ Welcome back to <b>${title}</b>. Your reward is safe.`);
        continue;
      }

      if (now >= Number(w.protect_until)) {
        await env.DB.prepare(`UPDATE membership_watch SET status = 'completed' WHERE id = ?`).bind(w.id).run();
      }
      continue;
    }

    // Not a member
    if (w.status === "watching") {
      await env.DB.prepare(`
        UPDATE membership_watch SET status = 'left', warned_at = ? WHERE id = ? AND status = 'watching'
      `).bind(now, w.id).run();

      await notify(
        env,
        w.telegram_id,
        `⚠️ <b>Warning</b>\n\n` +
        `You left <b>${title}</b> before the 14-day protection period ended.\n\n` +
        `You have 24 hours to rejoin. If you stay out, your reward of ${fmt(w.amount)} DRAGON will be reversed and earning will be paused for 14 days.`
      );
      continue;
    }

    // Already warned: check whether the grace period has ended
    const warnedAt = Number(w.warned_at || now);

    if (now >= warnedAt + GRACE_SECONDS) {
      const done = await reverseReward(env, w, task, now);
      if (done) {
        await notify(
          env,
          w.telegram_id,
          `🚫 Your reward of ${fmt(w.amount)} DRAGON for <b>${title}</b> was reversed because you did not rejoin.\n\n` +
          `Earning is paused for 14 days.`
        );
      }
    }
  }
}

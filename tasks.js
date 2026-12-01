// Tasks: join-channel and reaction tasks. Rewards are paid only after the bot verifies the action.

const TASK_LIST_LIMIT = 10;
const fmt = n => Number(n || 0).toLocaleString();

async function tgCall(env, method, data) {
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data)
  });
  const result = await response.json();
  if (!result.ok) console.log("TASK TELEGRAM ERROR", method, JSON.stringify(result));
  return result;
}

async function send(env, chatId, text, keyboard = null) {
  const data = { chat_id: chatId, text, parse_mode: "HTML" };
  if (keyboard) data.reply_markup = keyboard;
  return tgCall(env, "sendMessage", data);
}

// true = member, false = not a member, null = could not verify
async function membership(env, chatUsername, userId) {
  const r = await tgCall(env, "getChatMember", { chat_id: "@" + chatUsername, user_id: userId });
  if (!r.ok) return null;
  return ["member", "administrator", "creator"].includes(r.result.status);
}

// Called by the webhook when someone adds or changes a reaction
export async function recordReaction(env, reaction) {
  const chatUsername = reaction.chat && reaction.chat.username;
  const userId = reaction.user && reaction.user.id;
  const reactions = reaction.new_reaction || [];

  // Anonymous reactions cannot be tied to a user, and removed reactions do not count
  if (!chatUsername || !userId || reactions.length === 0) return;

  await env.DB.prepare(`
    INSERT OR IGNORE INTO reaction_events (chat_username, message_id, telegram_id, created_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
  `).bind(chatUsername, reaction.message_id, String(userId)).run();
}

export async function showTasks(env, chatId, user) {
  const rows = await env.DB.prepare(`
    SELECT id, title, chat_username, reward, kind, message_id
    FROM tasks WHERE status = 'active'
    ORDER BY id DESC LIMIT ?
  `).bind(TASK_LIST_LIMIT).all();

  const available = [];

  for (const t of rows.results || []) {
    const done = await env.DB.prepare(`
      SELECT 1 FROM task_claims WHERE task_id = ? AND telegram_id = ?
    `).bind(t.id, String(user.id)).first();

    if (done) continue;

    if (t.kind === "join") {
      // Hide join tasks the user already completed
      const member = await membership(env, t.chat_username, user.id);
      if (member !== false) continue;
      available.push({ ...t, url: `https://t.me/${t.chat_username}` });
    } else if (t.kind === "reaction" && t.message_id) {
      available.push({ ...t, url: `https://t.me/${t.chat_username}/${t.message_id}` });
    }
  }

  if (!available.length) {
    return send(env, chatId, "⚡ <b>Earn DRAGON</b>\n\nNo new tasks for you right now. Check back later.");
  }

  const keyboard = {
    inline_keyboard: available.map(t => [
      { text: `+${fmt(t.reward)} | ${t.title}`, url: t.url },
      { text: "✅ Check", callback_data: `task_check_${t.id}` }
    ])
  };

  return send(
    env,
    chatId,
    "⚡ <b>Earn DRAGON</b>\n\n" +
    "1. Tap the task and complete it (join the channel, or react to the post).\n" +
    "2. Come back and tap ✅ Check.\n\n" +
    "Reward is added once after we verify. Do not leave or remove your reaction early, or the reward can be revoked.",
    keyboard
  );
}

export async function checkTask(env, chatId, user, taskId) {
  const t = await env.DB.prepare(`
    SELECT id, title, chat_username, reward, status, kind, message_id FROM tasks WHERE id = ?
  `).bind(Number(taskId)).first();

  if (!t || t.status !== "active") {
    return send(env, chatId, "This task is no longer available.");
  }

  const done = await env.DB.prepare(`
    SELECT 1 FROM task_claims WHERE task_id = ? AND telegram_id = ?
  `).bind(t.id, String(user.id)).first();

  if (done) {
    return send(env, chatId, "✅ You already completed this task.");
  }

  if (t.kind === "join") {
    const member = await membership(env, t.chat_username, user.id);
    if (member === null) {
      return send(env, chatId, "⚠️ We could not verify your membership right now. Try again in a minute.");
    }
    if (!member) {
      return send(env, chatId, "❌ You have not joined yet. Tap the task, join the channel, then tap Check.");
    }
  } else if (t.kind === "reaction") {
    const reacted = await env.DB.prepare(`
      SELECT 1 FROM reaction_events WHERE chat_username = ? AND message_id = ? AND telegram_id = ?
    `).bind(t.chat_username, t.message_id, String(user.id)).first();

    if (!reacted) {
      return send(
        env,
        chatId,
        "❌ We have not seen your reaction yet. Open the post, react to it, wait a few seconds, then tap Check again.\n\n" +
        "Anonymous reactions cannot be verified."
      );
    }
  } else {
    return send(env, chatId, "This task type is not supported.");
  }

  // Claim first. The unique constraint stops double rewards from double taps.
  const claim = await env.DB.prepare(`
    INSERT OR IGNORE INTO task_claims (task_id, telegram_id, status, created_at)
    VALUES (?, ?, 'verified', CURRENT_TIMESTAMP)
  `).bind(t.id, String(user.id)).run();

  if (!claim.meta || claim.meta.changes !== 1) {
    return send(env, chatId, "✅ You already completed this task.");
  }

  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(String(user.id)),
    env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(t.reward, String(user.id)),
    env.DB.prepare(`
      INSERT INTO ledger (telegram_id, amount, description, created_at)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    `).bind(String(user.id), t.reward, "Task reward: " + t.title)
  ]);

  return send(env, chatId, `✅ Verified. +${fmt(t.reward)} DRAGON added to your balance.`);
}

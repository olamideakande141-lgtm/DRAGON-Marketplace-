// Earn menu by category.
// Channels/Groups use live membership check.
// Reactions use reaction_events (see recordReaction).
// Views route to the view flow (views.js / viewflow.js).
// Bot & Mini App tasks use the proof-upload flow (verify.js).
import { listProofTasks } from "./verify.js";

const TASK_LIST_LIMIT = 20;
const fmt = n => Number(n || 0).toLocaleString();

const CATEGORIES = {
  channels:  { label: "📢 Channels",       kind: "join",           verifiable: true },
  groups:    { label: "👥 Groups",         kind: "join",           verifiable: true },
  bots:      { label: "🤖 Bot Tasks",      kind: "bot_start",      verifiable: true },
  views:     { label: "👁 Views",          kind: "view",           verifiable: true },
  reactions: { label: "❤️ Reactions",      kind: "reaction",       verifiable: true },
  miniapp:   { label: "🧩 Mini App Tasks", kind: "miniapp_action", verifiable: true },
  boost:     { label: "⚡ Boost",          kind: "boost",          verifiable: false }
};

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

// Records a reaction from Telegram. Only non-anonymous, added reactions are kept.
export async function recordReaction(env, reaction) {
  const chatUsername = reaction.chat && reaction.chat.username;
  const userId = reaction.user && reaction.user.id;
  const reactions = reaction.new_reaction || [];

  if (!chatUsername || !userId || reactions.length === 0) return;

  await env.DB.prepare(`
    INSERT OR IGNORE INTO reaction_events (chat_username, message_id, telegram_id, created_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
  `).bind(chatUsername, reaction.message_id, String(userId)).run();
}

// Live tasks of a kind that still have funds in their campaign reserve.
async function liveTasks(env, kind) {
  const rows = await env.DB.prepare(`
    SELECT t.id, t.title, t.chat_username, t.reward, t.kind, t.message_id
    FROM tasks t
    JOIN campaigns c ON c.id = t.campaign_id
    JOIN campaign_reserves r ON r.campaign_id = c.id
    WHERE t.status = 'active' AND t.kind = ?
      AND c.status = 'active' AND r.status = 'active'
      AND r.spent + t.reward <= r.reserved
    ORDER BY t.id DESC
    LIMIT ?
  `).bind(kind, TASK_LIST_LIMIT).all();
  return rows.results || [];
}

// Join tasks the user has not completed and is not already a member of.
async function openTasksFor(env, tasks, user) {
  const open = [];
  for (const t of tasks) {
    const done = await env.DB.prepare(`
      SELECT 1 FROM task_claims WHERE task_id = ? AND telegram_id = ?
    `).bind(t.id, String(user.id)).first();
    if (done) continue;

    const member = await membership(env, t.chat_username, user.id);
    if (member !== false) continue;

    open.push(t);
  }
  return open;
}

// Reaction tasks the user has not completed.
async function openReactionsFor(env, tasks, user) {
  const open = [];
  for (const t of tasks) {
    const done = await env.DB.prepare(`
      SELECT 1 FROM task_claims WHERE task_id = ? AND telegram_id = ?
    `).bind(t.id, String(user.id)).first();
    if (done) continue;

    open.push(t);
  }
  return open;
}

// Live view tasks the user has not claimed yet (for Earn menu count).
async function openViewsFor(env, user) {
  const tasks = await liveTasks(env, "view");
  const open = [];
  for (const t of tasks) {
    const done = await env.DB.prepare(`
      SELECT 1 FROM view_claims WHERE task_id = ? AND telegram_id = ?
    `).bind(t.id, String(user.id)).first();
    if (done) continue;

    const camp = await env.DB.prepare(`
      SELECT advertiser_id FROM campaigns WHERE id = (SELECT campaign_id FROM tasks WHERE id = ?)
    `).bind(t.id).first();
    if (camp && String(camp.advertiser_id) === String(user.id)) continue;

    open.push(t);
  }
  return open;
}

// NEW: proof tasks (bot / mini app) the user has not yet submitted and does not own.
async function openProofTasksFor(env, user, kind) {
  const tasks = await liveTasks(env, kind);
  const open = [];
  for (const t of tasks) {
    const sub = await env.DB.prepare(`
      SELECT 1 FROM task_submissions WHERE task_id = ? AND telegram_id = ?
    `).bind(t.id, String(user.id)).first();
    if (sub) continue;

    const camp = await env.DB.prepare(`
      SELECT advertiser_id FROM campaigns WHERE id = (SELECT campaign_id FROM tasks WHERE id = ?)
    `).bind(t.id).first();
    if (camp && String(camp.advertiser_id) === String(user.id)) continue;

    open.push(t);
  }
  return open;
}

// Main Earn screen: category buttons with live counts.
export async function showEarnMenu(env, chatId, user) {
  const counts = {};

  for (const key of Object.keys(CATEGORIES)) {
    const cat = CATEGORIES[key];

    if (!cat.verifiable) {
      counts[key] = 0;
      continue;
    }

    if (key === "views") {
      counts[key] = (await openViewsFor(env, user)).length;
      continue;
    }

    if (key === "reactions") {
      counts[key] = (await openReactionsFor(env, await liveTasks(env, "reaction"), user)).length;
      continue;
    }

    if (key === "bots" || key === "miniapp") {
      counts[key] = (await openProofTasksFor(env, user, cat.kind)).length;
      continue;
    }

    const tasks = await liveTasks(env, cat.kind);
    const open = await openTasksFor(env, tasks, user);
    counts[key] = open.length;
  }

  const keyboard = {
    inline_keyboard: [
      [
        { text: `📢 Channels · ${counts.channels}`, callback_data: "earn_cat_channels" },
        { text: `👥 Groups · ${counts.groups}`, callback_data: "earn_cat_groups" }
      ],
      [
        { text: `👁 Views · ${counts.views}`, callback_data: "earn_views" },
        { text: `❤️ Reactions · ${counts.reactions}`, callback_data: "earn_cat_reactions" }
      ],
      [
        { text: `🤖 Bots · ${counts.bots}`, callback_data: "earn_cat_bots" },
        { text: `🧩 Mini Apps · ${counts.miniapp}`, callback_data: "earn_cat_miniapp" }
      ],
      [
        { text: `⚡ Boost · ${counts.boost}`, callback_data: "earn_cat_boost" }
      ]
    ]
  };

  return send(
    env,
    chatId,
    "⚡ <b>Choose a task category to earn</b>\n\nPick a category to see the tasks you can do.",
    keyboard
  );
}

// One category: show tasks, or "coming soon" if it cannot be verified yet.
export async function showCategory(env, chatId, user, key) {
  const cat = CATEGORIES[key];
  if (!cat) return send(env, chatId, "Unknown category.");

  if (key === "views") {
    return send(
      env,
      chatId,
      "👁 <b>Views</b>\n\nTap Views from the Earn menu to start viewing posts.",
      {
        inline_keyboard: [
          [{ text: "👁 Start Views", callback_data: "earn_views" }],
          [{ text: "⬅️ Back to categories", callback_data: "earn_back" }]
        ]
      }
    );
  }

  // Bot / Mini App tasks go through the proof-upload flow in verify.js
  if (key === "bots")    return listProofTasks(env, chatId, user, "bot");
  if (key === "miniapp") return listProofTasks(env, chatId, user, "miniapp");

  if (!cat.verifiable) {
    return send(
      env,
      chatId,
      `${cat.label}\n\nThis category is coming soon. Its tasks cannot be verified yet, so no reward is offered.`,
      { inline_keyboard: [[{ text: "⬅️ Back to categories", callback_data: "earn_back" }]] }
    );
  }

  let tasks;
  let intro;

  if (key === "reactions") {
    tasks = await openReactionsFor(env, await liveTasks(env, "reaction"), user);
    intro = "1. Tap the post and react to it with a normal (not anonymous) reaction.\n2. Come back and tap ✅ Check.";
  } else {
    tasks = await openTasksFor(env, await liveTasks(env, cat.kind), user);
    intro = "1. Tap the task and join.\n2. Come back and tap ✅ Check.";
  }

  if (!tasks.length) {
    return send(
      env,
      chatId,
      `${cat.label}\n\nNo tasks available for you right now.`,
      { inline_keyboard: [[{ text: "⬅️ Back to categories", callback_data: "earn_back" }]] }
    );
  }

  const keyboard = {
    inline_keyboard: [
      ...tasks.flatMap(t => {
        const url = t.kind === "reaction" && t.message_id
          ? `https://t.me/${t.chat_username}/${t.message_id}`
          : `https://t.me/${t.chat_username}`;

        return [
          [{ text: `+${fmt(t.reward)} | ${t.title}`, url }],
          [
            { text: "✅ Check", callback_data: `task_check_${t.id}` },
            { text: "🚩 Report", callback_data: `proof_report_${t.id}` }
          ]
        ];
      }),
      [{ text: "⬅️ Back to categories", callback_data: "earn_back" }]
    ]
  };

  return send(
    env,
    chatId,
    `${cat.label}\n\n${intro}\n\nReward is paid once after we verify.`,
    keyboard
  );
}

export async function checkTask(env, chatId, user, taskId) {
  const userId = String(user.id);

  const t = await env.DB.prepare(`
    SELECT id, title, chat_username, reward, status, kind, campaign_id, message_id
    FROM tasks WHERE id = ?
  `).bind(Number(taskId)).first();

  if (!t || t.status !== "active" || (t.kind !== "join" && t.kind !== "reaction") || !t.campaign_id) {
    return send(env, chatId, "This task is no longer available.");
  }

  const done = await env.DB.prepare(`
    SELECT 1 FROM task_claims WHERE task_id = ? AND telegram_id = ?
  `).bind(t.id, userId).first();

  if (done) {
    return send(env, chatId, "✅ You already completed this task.");
  }

  const reserve = await env.DB.prepare(`
    SELECT campaign_id, advertiser_id, reserved, spent
    FROM campaign_reserves
    WHERE campaign_id = ? AND status = 'active'
  `).bind(t.campaign_id).first();

  if (!reserve || reserve.spent + t.reward > reserve.reserved) {
    return send(env, chatId, "This campaign has no funds left.");
  }

  if (String(reserve.advertiser_id) === userId) {
    return send(env, chatId, "You cannot complete your own campaign.");
  }

  if (t.kind === "reaction") {
    const reacted = await env.DB.prepare(`
      SELECT 1 FROM reaction_events
      WHERE chat_username = ? AND message_id = ? AND telegram_id = ?
    `).bind(t.chat_username, t.message_id, userId).first();

    if (!reacted) {
      return send(
        env,
        chatId,
        "❌ We have not seen your reaction yet. Open the post, react to it, wait a few seconds, then tap Check again.\n\nAnonymous reactions cannot be verified.",
        { inline_keyboard: [[{ text: "🚩 Report This Task", callback_data: `proof_report_${t.id}` }]] }
      );
    }
  } else {
    const member = await membership(env, t.chat_username, user.id);

    if (member === null) {
      return send(env, chatId, "⚠️ We could not verify your membership right now. Try again in a minute.");
    }

    if (!member) {
      return send(env, chatId, "❌ You have not joined yet. Tap the task, join the channel, then tap Check.");
    }
  }

  const claim = await env.DB.prepare(`
    INSERT OR IGNORE INTO task_claims (task_id, telegram_id, status, created_at)
    VALUES (?, ?, 'verified', CURRENT_TIMESTAMP)
  `).bind(t.id, userId).run();

  if (!claim.meta || claim.meta.changes !== 1) {
    return send(env, chatId, "✅ You already completed this task.");
  }

  const spend = await env.DB.prepare(`
    UPDATE campaign_reserves SET spent = spent + ?
    WHERE campaign_id = ? AND status = 'active' AND spent + ? <= reserved
  `).bind(t.reward, t.campaign_id, t.reward).run();

  if (!spend.meta || spend.meta.changes !== 1) {
    await env.DB.prepare(`
      DELETE FROM task_claims WHERE task_id = ? AND telegram_id = ?
    `).bind(t.id, userId).run();
    return send(env, chatId, "This campaign has no funds left.");
  }

  const after = await env.DB.prepare(`
    SELECT reserved, spent FROM campaign_reserves WHERE campaign_id = ?
  `).bind(t.campaign_id).first();

  const finished = after && after.spent >= after.reserved;

  const steps = [
    env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(userId),

    env.DB.prepare(`
      UPDATE balances SET available = available + ? WHERE telegram_id = ?
    `).bind(t.reward, userId),

    env.DB.prepare(`
      UPDATE balances SET reserved = reserved - ? WHERE telegram_id = ?
    `).bind(t.reward, String(reserve.advertiser_id)),

    env.DB.prepare(`
      INSERT INTO ledger (telegram_id, amount, description, created_at)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    `).bind(userId, t.reward, "Task reward: " + t.title),

    env.DB.prepare(`
      UPDATE referrals SET reward_status = 'qualified', qualified_at = CURRENT_TIMESTAMP
      WHERE referred_id = ? AND reward_status = 'pending'
    `).bind(userId)
  ];

  if (finished) {
    steps.push(
      env.DB.prepare(`UPDATE campaign_reserves SET status = 'completed' WHERE campaign_id = ?`).bind(t.campaign_id),
      env.DB.prepare(`UPDATE campaigns SET status = 'completed' WHERE id = ?`).bind(t.campaign_id),
      env.DB.prepare(`UPDATE tasks SET status = 'completed' WHERE campaign_id = ?`).bind(t.campaign_id)
    );
  }

  await env.DB.batch(steps);

  return send(env, chatId, `✅ Verified. +${fmt(t.reward)} DRAGON added to your balance.`);
}
import { countBoostTasks } from "./
boost.js";

// tasks.js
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
  boost:     { label: "⚡ Boost",          kind: "boost",          verifiable: true }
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

async function membership(env, chatUsername, userId) {
  const r = await tgCall(env, "getChatMember", { chat_id: "@" + chatUsername, user_id: userId });
  if (!r.ok) return null;
  return ["member", "administrator", "creator"].includes(r.result.status);
}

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

async function liveTasks(env, kind, campaignTypes = null) {
  let whereKind;
  const binds = [];

  if (kind === "boost") {
    whereKind = `c.campaign_type IN ('premium7','premium30') AND t.kind = 'join'`;
  } else if (kind === "join") {
    whereKind = `t.kind = 'join' AND c.campaign_type NOT IN ('premium7','premium30')`;
  } else {
    whereKind = `t.kind = ?`;
    binds.push(kind);
  }

  if (campaignTypes && campaignTypes.length) {
    whereKind += ` AND c.campaign_type IN (${campaignTypes.map(() => "?").join(",")})`;
    binds.push(...campaignTypes);
  }

  binds.push(TASK_LIST_LIMIT);

  const rows = await env.DB.prepare(`
    SELECT t.id, t.title, t.chat_username, t.reward, t.kind, t.message_id, t.display_url
    FROM tasks t
    JOIN campaigns c ON c.id = t.campaign_id
    JOIN campaign_reserves r ON r.campaign_id = c.id
    WHERE t.status = 'active' AND ${whereKind}
      AND c.status = 'active' AND r.status = 'active'
      AND r.spent + t.reward <= r.reserved
    ORDER BY t.id DESC
    LIMIT ?
  `).bind(...binds).all();
  return rows.results || [];
}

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

async function openReactionsFor(env, tasks, user) {
  const open = [];
  for (const t of tasks) {
    const done = await env.DB.prepare(`
      SELECT 1 FROM task_claims WHERE task_id = ? AND telegram_id = ?
    `).bind(t.id, String(user.id)).first();
    if (done) continue;

    const sub = await env.DB.prepare(`
      SELECT 1 FROM task_submissions WHERE task_id = ? AND telegram_id = ?
    `).bind(t.id, String(user.id)).first();
    if (sub) continue;

    open.push(t);
  }
  return open;
}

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

export async function showEarnMenu(env, chatId, user) {
  const counts = {};

  for (const key of Object.keys(CATEGORIES)) {
    const cat = CATEGORIES[key];

    if (key === "boost") {
      if (!user.is_premium) {
        counts[key] = 0;
        continue;
      }
      counts[key] = (await openTasksFor(env, await liveTasks(env, "boost"), user)).length;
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

    const typesForKey = key === "channels" ? ["channel"] : key === "groups" ? ["group"] : null;
    const tasks = await liveTasks(env, cat.kind, typesForKey);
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
        { text: `⚡ Boost · ${counts.boost} ⭐`, callback_data: "earn_cat_boost" }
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

async function showBotsMenu(env, chatId) {
  return send(env, chatId,
    "🤖 <b>Choose a bot task type</b>\n\nPick the type of bot task you want to do.",
    { inline_keyboard: [
      [{ text: "🤖 Ordinary Bots · 2,500 DRAGON", callback_data: "earn_cat_bots_ordinary" }],
      [{ text: "🌐 Bots with Web App · 3,000 DRAGON", callback_data: "earn_cat_bots_webapp" }],
      [{ text: "➕ With additional conditions", callback_data: "earn_cat_bots_conditions" }],
      [{ text: "⬅️ Back to categories", callback_data: "earn_back" }]
    ]});
}

async function listWebAppTasks(env, chatId, user) {
  const tasks = await openProofTasksFor(env, user, "miniapp_action");
  if (!tasks.length) {
    return send(env, chatId, "🌐 <b>Bots with Web App</b>\n\nNo tasks available for you right now.",
      { inline_keyboard: [[{ text: "⬅️ Back to Bots", callback_data: "earn_cat_bots" }]] });
  }
  const keyboard = {
    inline_keyboard: [
      ...tasks.flatMap(t => [
        [{ text: `+${fmt(t.reward)} | ${t.title}`, url: t.display_url || `https://t.me/${t.chat_username}` }],
        [{ text: "🌐 Open the Mini App", url: t.display_url || `https://t.me/${t.chat_username}` }],
        [{ text: "📸 Send Proof", callback_data: `proof_send_${t.id}` }, { text: "🚩 Report", callback_data: `proof_report_${t.id}` }]
      ]),
      [{ text: "⬅️ Back to Bots", callback_data: "earn_cat_bots" }]
    ]
  };
  return send(env, chatId, "🌐 <b>Bots with Web App</b>\n\n1. Tap Open the Mini App and use it.\n2. Come back and tap 📸 Send Proof with a screenshot.\n\nReward is paid after the advertiser reviews, or after admin review if not reviewed in 24 hours.", keyboard);
}

export async function showCategory(env, chatId, user, key) {
  if (key === "bots") return showBotsMenu(env, chatId);
  if (key === "bots_ordinary") return listProofTasks(env, chatId, user, "bot");
  if (key === "bots_webapp") return listWebAppTasks(env, chatId, user);
  if (key === "bots_conditions") {
    return send(env, chatId,
      "🔜 <b>Coming soon.</b>\n\nTasks with extra conditions will open here later.",
      { inline_keyboard: [[{ text: "⬅️ Back to Bots", callback_data: "earn_cat_bots" }]] });
  }

  const cat = CATEGORIES[key];
  if (!cat) return send(env, chatId, "Unknown category.");

  if (key === "boost" && !user.is_premium) {
    return send(
      env,
      chatId,
      "⭐ <b>Premium Boost is for Telegram Premium users only</b>\n\n" +
      "Upgrade to Telegram Premium to access ⚡ Boost tasks.",
      { inline_keyboard: [[{ text: "⬅️ Back to categories", callback_data: "earn_back" }]] }
    );
  }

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

  if (key === "miniapp") return listProofTasks(env, chatId, user, "miniapp");

  let tasks;
  let intro;

  if (key === "reactions") {
    tasks = await openReactionsFor(env, await liveTasks(env, "reaction"), user);
    intro = "1. Tap the post and react to it with a normal (not anonymous) reaction.\n2. Come back, tap 📸 Send Proof, and send a screenshot showing your reaction.";
  } else if (key === "boost") {
    tasks = await openTasksFor(env, await liveTasks(env, "boost"), user);
    intro = "⭐ <b>Premium Boost</b>\n1. Tap the channel and join.\n2. Come back and tap ✅ Check.\n\nYou must stay in the channel for the required 7 or 30 days.";
  } else if (key === "channels") {
    tasks = await openTasksFor(env, await liveTasks(env, "join", ["channel"]), user);
    intro = "1. Tap the task and join.\n2. Come back and tap ✅ Check.";
  } else if (key === "groups") {
    tasks = await openTasksFor(env, await liveTasks(env, "join", ["group"]), user);
    intro = "1. Tap the task and join.\n2. Come back and tap ✅ Check.";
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
        let url;
        if (t.display_url) url = t.display_url;
        else if (t.kind === "reaction" && t.message_id) url = `https://t.me/${t.chat_username}/${t.message_id}`;
        else url = `https://t.me/${t.chat_username}`;

        const actionButton = t.kind === "reaction"
          ? { text: "📸 Send Proof", callback_data: `proof_send_${t.id}` }
          : { text: "✅ Check", callback_data: `task_check_${t.id}` };

        return [
          [{ text: `+${fmt(t.reward)} | ${t.title}`, url }],
          [
            actionButton,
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
    SELECT t.id, t.title, t.chat_username, t.reward, t.status, t.kind, t.campaign_id, t.message_id,
           c.campaign_type
    FROM tasks t
    LEFT JOIN campaigns c ON c.id = t.campaign_id
    WHERE t.id = ?
  `).bind(Number(taskId)).first();

  if (!t || t.status !== "active" || (t.kind !== "join" && t.kind !== "reaction") || !t.campaign_id) {
    return send(env, chatId, "This task is no longer available.");
  }

  const campType = t.campaign_type || "";
  const isPremiumBoost = campType === "premium7" || campType === "premium30";

  if (isPremiumBoost && !user.is_premium) {
    return send(env, chatId, "⭐ This Boost task is available only for <b>Telegram Premium</b> users.");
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
    return send(env, chatId, "📸 For reactions, tap <b>Send Proof</b> and send a screenshot showing your reaction.");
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
    env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(t.reward, userId),
    env.DB.prepare(`UPDATE balances SET reserved = reserved - ? WHERE telegram_id = ?`).bind(t.reward, String(reserve.advertiser_id)),
    env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`)
      .bind(userId, t.reward, "Task reward: " + t.title),
    env.DB.prepare(`UPDATE referrals SET reward_status = 'qualified', qualified_at = CURRENT_TIMESTAMP WHERE referred_id = ? AND reward_status = 'pending'`).bind(userId)
  ];

  if (t.kind === "join") {
    let protectDays = 14;
    if (campType === "premium7") protectDays = 7;
    else if (campType === "premium30") protectDays = 30;

    const protectUntil = Math.floor(Date.now() / 1000) + (protectDays * 24 * 3600);
    steps.push(
      env.DB.prepare(`
        INSERT INTO membership_watch (claim_id, task_id, telegram_id, amount, protect_until, status)
        VALUES (?, ?, ?, ?, ?, 'watching')
      `).bind(claim.meta.last_row_id, t.id, userId, t.reward, protectUntil)
    );
  }

  if (finished) {
    steps.push(
      env.DB.prepare(`UPDATE campaign_reserves SET status = 'completed' WHERE campaign_id = ?`).bind(t.campaign_id),
      env.DB.prepare(`UPDATE campaigns SET status = 'completed' WHERE id = ?`).bind(t.campaign_id),
      env.DB.prepare(`UPDATE tasks SET status = 'completed' WHERE campaign_id = ?`).bind(t.campaign_id)
    );
  }

  await env.DB.batch(steps);

  let daysNote = "";
  if (t.kind === "join") {
    if (campType === "premium7") daysNote = "\n\n⚠️ <i>Premium Boost: you must stay in this channel for 7 days. Leaving early reverses the reward.</i>";
    else if (campType === "premium30") daysNote = "\n\n⚠️ <i>Premium Boost: you must stay in this channel for 30 days. Leaving early reverses the reward.</i>";
    else daysNote = "\n\n⚠️ <i>You must stay in this channel for 14 days. Leaving early will reverse this reward.</i>";
  }

  return send(env, chatId, `✅ Verified. +${fmt(t.reward)} DRAGON added to your balance.${daysNote}`);
}
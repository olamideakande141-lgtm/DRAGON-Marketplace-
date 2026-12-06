// Views: forward a post, wait 10 seconds silently, then show Next and Report.
// No reward is paid. Each post is shown once per user.

const WAIT_MS = 10000;
const ADMIN_ID = "8323896060";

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

async function ensureTables(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS view_seen (
      telegram_id TEXT NOT NULL,
      post_id INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (telegram_id, post_id)
    )
  `).run();
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS view_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id INTEGER NOT NULL,
      telegram_id TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (post_id, telegram_id)
    )
  `).run();
}

// A post this user has not been shown yet
async function pickPost(env, userId) {
  return env.DB.prepare(`
    SELECT id, chat_username, message_id, title
    FROM view_posts
    WHERE active = 1
      AND id NOT IN (SELECT post_id FROM view_seen WHERE telegram_id = ?)
    ORDER BY RANDOM() LIMIT 1
  `).bind(String(userId)).first();
}

function nextKeyboard(postId) {
  return {
    inline_keyboard: [
      [{ text: "➡️ Next post", callback_data: "view_next" }],
      [{ text: "🚩 Report post", callback_data: `view_report_${postId}` }]
    ]
  };
}

async function afterWait(env, chatId, post) {
  await new Promise(resolve => setTimeout(resolve, WAIT_MS));
  return send(
    env,
    chatId,
    "📖 Post shown. Choose what to do next.",
    nextKeyboard(post.id)
  );
}

async function showPost(env, chatId, user, ctx) {
  await ensureTables(env);

  const post = await pickPost(env, user.id);
  if (!post) {
    return send(env, chatId, "📖 <b>Views</b>\n\nNo new posts for you right now. Check back later.");
  }

  // Mark as shown before forwarding, so the same post never repeats
  await env.DB.prepare(`
    INSERT OR IGNORE INTO view_seen (telegram_id, post_id) VALUES (?, ?)
  `).bind(String(user.id), post.id).run();

  const forwarded = await tgCall(env, "forwardMessage", {
    chat_id: chatId,
    from_chat_id: "@" + post.chat_username,
    message_id: post.message_id
  });

  if (!forwarded.ok) {
    await send(env, chatId, `📖 This post could not be loaded. Open it here: https://t.me/${post.chat_username}/${post.message_id}`);
  }

  const wait = afterWait(env, chatId, post);
  if (ctx?.waitUntil) ctx.waitUntil(wait);
  else await wait;
  return;
}

async function reportPost(env, chatId, user, postId) {
  await ensureTables(env);

  const post = await env.DB.prepare(`SELECT id, chat_username, message_id, title FROM view_posts WHERE id = ?`)
    .bind(Number(postId)).first();

  await env.DB.prepare(`
    INSERT OR IGNORE INTO view_reports (post_id, telegram_id) VALUES (?, ?)
  `).bind(Number(postId), String(user.id)).run();

  const count = await env.DB.prepare(`SELECT COUNT(*) AS total FROM view_reports WHERE post_id = ?`)
    .bind(Number(postId)).first();

  if (Number(count?.total || 0) >= 3) {
    await env.DB.prepare(`UPDATE view_posts SET active = 0 WHERE id = ?`).bind(Number(postId)).run();
  }

  await send(env, ADMIN_ID,
    `🚩 <b>Post reported</b>\n\nFrom ID: ${user.id}\nPost: ${esc(post?.title || "")} - https://t.me/${post?.chat_username || ""}/${post?.message_id || ""}\nTotal reports: ${count?.total || 0}`
  );

  return send(env, chatId, "🚩 Report sent. Thank you.", { inline_keyboard: [[{ text: "➡️ Next post", callback_data: "view_next" }]] });
}

// Called from worker.js for Earn > Views and the view buttons
export async function handleViewCallback(env, chatId, user, data, ctx) {
  if (data === "earn_views" || data === "view_next") return showPost(env, chatId, user, ctx);
  if (data.startsWith("view_report_")) return reportPost(env, chatId, user, data.replace("view_report_", ""));
  return showPost(env, chatId, user, ctx);
}

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

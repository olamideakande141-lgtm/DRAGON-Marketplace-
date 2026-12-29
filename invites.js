// invites.js - owner-only invite links for chats where the bot is admin
// /invite @username      create a new link (revokes the old one)
// /revoke @username      revoke the current link
// /links                 list active links
// For private chats use the numeric id, e.g. /invite -1001234567890

async function tg(env, method, data) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
  });
  return r.json();
}

const say = (env, chatId, text) => tg(env, "sendMessage", { chat_id: chatId, text });

export async function handleInviteCommand(env, chatId, text) {
  const [cmd, target] = text.split(/\s+/);
  if (!["/invite", "/revoke", "/links"].includes(cmd)) return false;

  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS invite_links (
      chat_id TEXT PRIMARY KEY, title TEXT, link TEXT NOT NULL, created_at TEXT
    )
  `).run();

  if (cmd === "/links") {
    const rows = await env.DB.prepare(`SELECT chat_id, title, link FROM invite_links ORDER BY title LIMIT 30`).all();
    const list = rows.results || [];
    await say(env, chatId, list.length
      ? list.map(r => `${r.title} (${r.chat_id})\n${r.link}`).join("\n\n")
      : "No active links.");
    return true;
  }

  if (!target) {
    await say(env, chatId, `Use: ${cmd} @username or ${cmd} -100...`);
    return true;
  }

  const chat = await tg(env, "getChat", { chat_id: target });
  if (!chat.ok) {
    await say(env, chatId, "Chat not found. Add the bot to it as admin first.");
    return true;
  }
  const id = String(chat.result.id);
  const old = await env.DB.prepare(`SELECT link FROM invite_links WHERE chat_id = ?`).bind(id).first();

  if (cmd === "/revoke") {
    if (!old) {
      await say(env, chatId, "No active link for this chat.");
      return true;
    }
    const r = await tg(env, "revokeChatInviteLink", { chat_id: id, invite_link: old.link });
    if (!r.ok) {
      await say(env, chatId, "Could not revoke: " + r.description);
      return true;
    }
    await env.DB.prepare(`DELETE FROM invite_links WHERE chat_id = ?`).bind(id).run();
    await say(env, chatId, "Link revoked.");
    return true;
  }

  const made = await tg(env, "createChatInviteLink", { chat_id: id, name: "DRAGON bot" });
  if (!made.ok) {
    await say(env, chatId, "Could not create link: " + made.description + "\nGive the bot the Invite Users admin right.");
    return true;
  }
  if (old) await tg(env, "revokeChatInviteLink", { chat_id: id, invite_link: old.link });
  await env.DB.prepare(`
    INSERT OR REPLACE INTO invite_links (chat_id, title, link, created_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
  `).bind(id, chat.result.title || target, made.result.invite_link).run();
  await say(env, chatId, `${chat.result.title}\n${made.result.invite_link}`);
  return true;
}

// PR GRAM style Views: post forwarded alone -> silent 10s -> buttons appear ON the post -> Next Post pays + sends next post
const VIEW_WAIT = 10;
const fmt = n => Number(n || 0).toLocaleString();
async function tgCall(env, method, data) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
  const j = await r.json(); if (!j.ok) console.log("VIEW ERROR", method, JSON.stringify(j)); return j;
}
async function send(env, chatId, text) { return tgCall(env, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML" }); }

// Parse destination https://t.me/<channel>/<msg_id>
function parseDest(dest) {
  const m = String(dest || "").match(/t\.me\/([^\/\?]+)\/(\d+)/);
  if (!m) return null; return { chat: "@" + m[1], msgId: Number(m[2]), postId: m[2] };
}
async function pickTask(env, userId) {
  const rows = await env.DB.prepare(`SELECT t.*, c.destination FROM tasks t JOIN campaigns c ON c.id=t.campaign_id JOIN campaign_reserves r ON r.campaign_id=c.id WHERE t.status='active' AND t.kind='view' AND c.status='active' AND r.status='active' AND r.spent + t.reward <= r.reserved ORDER BY t.id DESC LIMIT 30`).all();
  for (const t of (rows.results || [])) {
    if (String(t.campaign_id && await env.DB.prepare(`SELECT advertiser_id FROM campaigns WHERE id=?`).bind(t.campaign_id).first().then(r=>r?.advertiser_id)) === userId) continue;
    const done = await env.DB.prepare(`SELECT 1 FROM view_claims WHERE task_id=? AND telegram_id=?`).bind(t.id, userId).first();
    if (!done) return t;
  }
  return null;
}
export async function startViews(env, chatId, user, ctx) {
  const userId = String(user.id);
  const task = await pickTask(env, userId);
  if (!task) return send(env, chatId, "👁 <b>Views</b>\n\nNo view tasks for you right now.\n\nCome back later.");
  const p = parseDest(task.destination);
  if (!p) return send(env, chatId, "This post is invalid.");
  // 1. FORWARD POST ALONE - no buttons, no timer message
  const copied = await tgCall(env, "copyMessage", { chat_id: chatId, from_chat_id: p.chat, message_id: p.msgId });
  if (!copied.ok) {
    // post deleted / bot not admin / can't copy -> skip it, try next
    await env.DB.prepare(`UPDATE tasks SET status='paused' WHERE id=?`).bind(task.id).run();
    return startViews(env, chatId, user, ctx);
  }
  const sentMsgId = copied.result.message_id;
  const startedAt = Math.floor(Date.now() / 1000);
  await env.DB.prepare(`INSERT OR REPLACE INTO view_sessions (telegram_id, task_id, message_id, started_at, status) VALUES (?,?,?,?, 'viewing')`).bind(userId, task.id, sentMsgId, startedAt).run();
  // 2. SILENT 10s - no message on screen, then buttons appear ON the post
  if (ctx?.waitUntil) {
    ctx.waitUntil((async () => {
      await new Promise(r => setTimeout(r, VIEW_WAIT * 1000));
      const s = await env.DB.prepare(`SELECT status FROM view_sessions WHERE telegram_id=? AND task_id=? AND message_id=?`).bind(userId, task.id, sentMsgId).first();
      if (!s || s.status !== 'viewing') return;
      await tgCall(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: sentMsgId, reply_markup: { inline_keyboard: [[{ text: "➡️ Next Post", callback_data: `view_next_${task.id}_${sentMsgId}` }, { text: "❌ Report", callback_data: `view_report_${task.id}` }]] } });
    })());
  }
  return { ok: true, taskId: task.id, messageId: sentMsgId };
}
export async function nextView(env, chatId, user, callbackQuery, taskId, messageId, ctx) {
  const userId = String(user.id);
  const now = Math.floor(Date.now() / 1000);
  const session = await env.DB.prepare(`SELECT * FROM view_sessions WHERE telegram_id=? AND task_id=? AND message_id=?`).bind(userId, Number(taskId), Number(messageId)).first();
  if (!session) return tgCall(env, "answerCallbackQuery", { callback_query_id: callbackQuery.id, text: "Session expired. Tap Views again.", show_alert: true });
  if (now - session.started_at < VIEW_WAIT) {
    return tgCall(env, "answerCallbackQuery", { callback_query_id: callbackQuery.id, text: "Still viewing... wait a bit.", show_alert: false });
  }
  if (session.status !== 'viewing') return tgCall(env, "answerCallbackQuery", { callback_query_id: callbackQuery.id, text: "Already counted." });
  const t = await env.DB.prepare(`SELECT * FROM tasks WHERE id=?`).bind(Number(taskId)).first();
  if (!t || t.status !== 'active') return send(env, chatId, "This view task is no longer available.");
  const camp = await env.DB.prepare(`SELECT * FROM campaigns WHERE id=?`).bind(t.campaign_id).first();
  if (camp && String(camp.advertiser_id) === userId) return send(env, chatId, "You cannot view your own campaign.");
  // Pay once - atomic
  const claim = await env.DB.prepare(`INSERT OR IGNORE INTO view_claims (task_id, campaign_id, telegram_id, post_id, status, created_at) VALUES (?,?,?,?, 'verified', CURRENT_TIMESTAMP)`).bind(t.id, t.campaign_id, userId, t.post_id || '').run();
  if (!claim.meta || claim.meta.changes !== 1) {
    await tgCall(env, "answerCallbackQuery", { callback_query_id: callbackQuery.id, text: "Already counted." });
    return startViews(env, chatId, user, ctx);
  }
  const spend = await env.DB.prepare(`UPDATE campaign_reserves SET spent = spent + ? WHERE campaign_id=? AND status='active' AND spent + ? <= reserved`).bind(t.reward, t.campaign_id, t.reward).run();
  if (!spend.meta || spend.meta.changes !== 1) {
    await env.DB.prepare(`DELETE FROM view_claims WHERE task_id=? AND telegram_id=?`).bind(t.id, userId).run();
    return send(env, chatId, "Campaign funds finished.");
  }
  const reserve = await env.DB.prepare(`SELECT * FROM campaign_reserves WHERE campaign_id=?`).bind(t.campaign_id).first();
  const finished = reserve && reserve.spent >= reserve.reserved;
  const steps = [
    env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(userId),
    env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id=?`).bind(t.reward, userId),
    env.DB.prepare(`UPDATE balances SET reserved = reserved - ? WHERE telegram_id=?`).bind(t.reward, String(reserve.advertiser_id)),
    env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?,?,?, CURRENT_TIMESTAMP)`).bind(userId, t.reward, "View reward: " + t.title),
    env.DB.prepare(`INSERT OR IGNORE INTO task_claims (task_id, telegram_id, status, created_at) VALUES (?,?, 'verified', CURRENT_TIMESTAMP)`).bind(t.id, userId),
    env.DB.prepare(`UPDATE view_sessions SET status='done' WHERE telegram_id=? AND task_id=?`).bind(userId, t.id),
    env.DB.prepare(`UPDATE referrals SET reward_status='qualified', qualified_at=CURRENT_TIMESTAMP WHERE referred_id=? AND reward_status='pending'`).bind(userId),
  ];
  if (finished) {
    steps.push(
      env.DB.prepare(`UPDATE campaign_reserves SET status='completed' WHERE campaign_id=?`).bind(t.campaign_id),
      env.DB.prepare(`UPDATE campaigns SET status='completed' WHERE id=?`).bind(t.campaign_id),
      env.DB.prepare(`UPDATE tasks SET status='completed' WHERE campaign_id=?`).bind(t.campaign_id)
    );
  }
  await env.DB.batch(steps);
  // Remove buttons from old post so no double-tap
  await tgCall(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: Number(messageId), reply_markup: { inline_keyboard: [] } });
  await tgCall(env, "answerCallbackQuery", { callback_query_id: callbackQuery.id, text: `+${fmt(t.reward)} DRAGON` });
  await send(env, chatId, `✅ You have earned <b>${fmt(t.reward)} DRAGON</b> for viewing post #${t.id}`);
  // Immediately send next post - same silent 10s flow
  return startViews(env, chatId, user, ctx);
}
export async function reportView(env, chatId, user, callbackQuery, taskId) {
  await tgCall(env, "answerCallbackQuery", { callback_query_id: callbackQuery.id, text: "Reported. Thanks.", show_alert: false });
  await send(env, chatId, "Thanks, this post has been reported for review.");
}

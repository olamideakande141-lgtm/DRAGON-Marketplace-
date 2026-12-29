// verify.js
const ADVERTISER_WINDOW_HOURS = 24;
const ADVERTISER_WINDOW_SEC = ADVERTISER_WINDOW_HOURS * 3600;
const OWNER_CHAT = "8323896060";
const REACTION_HOLD_MS = 10000;

function esc(v) { return String(v ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;"); }

async function tg(env, method, data) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
  });
  return r.json();
}

async function send(env, chatId, text, keyboard) {
  const data = { chat_id: chatId, text, parse_mode: "HTML" };
  if (keyboard) data.reply_markup = keyboard;
  return tg(env, "sendMessage", data);
}

async function getDraft(env, id) {
  return env.DB.prepare(`SELECT * FROM promo_drafts WHERE telegram_id = ?`).bind(String(id)).first();
}

async function saveDraft(env, id, d) {
  await env.DB.prepare(`
    INSERT OR REPLACE INTO promo_drafts
      (telegram_id, step, campaign_type, destination, description, quantity, proofs, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
  `).bind(
    String(id), d.step, d.campaign_type || null, d.destination || null,
    d.description || null, d.quantity || null, d.proofs || "[]"
  ).run();
}

async function askQuantity(env, chatId) {
  return send(env, chatId, `Step 5 of 6: choose the number of people (minimum 50).`, {
    inline_keyboard: [
      [50, 100, 250].map(n => ({ text: String(n), callback_data: "promo_qty_" + n })),
      [500, 1000].map(n => ({ text: String(n), callback_data: "promo_qty_" + n })),
      [{ text: "✏️ Custom quantity", callback_data: "promo_qty_custom" }],
      [{ text: "✖️ Cancel", callback_data: "promo_cancel" }]
    ]
  });
}

export async function startProofUpload(env, chatId, user, draft) {
  await env.DB.prepare(`
    INSERT OR REPLACE INTO proof_upload_drafts (telegram_id, task_id) VALUES (?, 0)
  `).bind(String(user.id)).run();
  await saveDraft(env, user.id, { ...draft, step: "proof_upload", proofs: "[]" });
  return send(env, chatId,
    "📸 Send the screenshot(s) that show what a successful completion looks like.\n\n" +
    "Send them one at a time (up to 5). When finished, tap <b>Done</b>.",
    { inline_keyboard: [[{ text: "✅ Done", callback_data: "promo_proof_done" }],
                        [{ text: "✖️ Cancel", callback_data: "promo_cancel" }]] });
}

export async function captureProofPhoto(env, chatId, user, draft, photo) {
  const list = JSON.parse(draft.proofs || "[]");
  if (list.length >= 5) return send(env, chatId, "You already have 5. Tap Done.");
  list.push(photo.file_id);
  await saveDraft(env, user.id, { ...draft, proofs: JSON.stringify(list) });
  return send(env, chatId, `Screenshot ${list.length} saved. Send another or tap Done.`,
    { inline_keyboard: [[{ text: "✅ Done", callback_data: "promo_proof_done" }],
                        [{ text: "✖️ Cancel", callback_data: "promo_cancel" }]] });
}

export async function finishProofUpload(env, chatId, user) {
  const draft = await getDraft(env, user.id);
  if (!draft || draft.step !== "proof_upload") return;
  const list = JSON.parse(draft.proofs || "[]");
  if (!list.length) return send(env, chatId, "Send at least one screenshot first.");
  await saveDraft(env, user.id, { ...draft, step: "quantity", proof_screenshots: draft.proofs });
  return askQuantity(env, chatId);
}

export async function listProofTasks(env, chatId, user, kind) {
  const taskKind = kind === "bot" ? "bot_start" : "miniapp_action";
  const rows = await env.DB.prepare(`
    SELECT t.id, t.title, t.reward, t.chat_username, c.campaign_type
    FROM tasks t JOIN campaigns c ON c.id = t.campaign_id
    WHERE t.status = 'active' AND t.kind = ? AND c.campaign_type = ?
    ORDER BY t.id DESC LIMIT 10
  `).bind(taskKind, kind).all();

  const list = rows.results || [];
  if (!list.length) return send(env, chatId, "No tasks available right now.");

  for (const t of list) {
    const proof = await env.DB.prepare(`SELECT instructions, reference_screenshots FROM task_proofs WHERE task_id = ?`).bind(t.id).first();
    if (!proof) continue;
    const refs = JSON.parse(proof.reference_screenshots || "[]");

    await send(env, chatId, `📋 <b>${esc(t.title)}</b>\nReward: ${t.reward} DRAGON\n\n${esc(proof.instructions)}`);
    for (let i = 0; i < refs.length; i++) {
      await tg(env, "sendPhoto", {
        chat_id: chatId, photo: refs[i],
        caption: `Example ${i + 1} of ${refs.length} — what success looks like`
      });
    }
    await send(env, chatId, "When done, tap <b>Send Proof</b> and upload a screenshot.",
      { inline_keyboard: [
        [{ text: "🚀 Open Target", url: `https://t.me/${t.chat_username}` }],
        [{ text: "📸 Send Proof", callback_data: `proof_send_${t.id}` }],
        [{ text: "🚩 Report This Task", callback_data: `proof_report_${t.id}` }]
      ]});
  }
}

export async function promptProofUpload(env, chatId, user, taskId) {
  await env.DB.prepare(`
    INSERT OR REPLACE INTO proof_upload_drafts (telegram_id, task_id) VALUES (?, ?)
  `).bind(String(user.id), taskId).run();
  return send(env, chatId, "📸 Send your screenshot as a photo. The advertiser has 24 hours to review it.",
    { inline_keyboard: [[{ text: "✖️ Cancel", callback_data: "earn_back" }]] });
}

// Shows the hourglass, waits 10 seconds in the background, then sends the completion message.
async function sendReactionCompletion(env, chatId, subId, taskId) {
  const loading = await tg(env, "sendMessage", { chat_id: chatId, text: "⌛" });
  await new Promise(r => setTimeout(r, REACTION_HOLD_MS));
  if (loading?.result?.message_id) {
    await tg(env, "deleteMessage", { chat_id: chatId, message_id: loading.result.message_id });
  }
  return send(env, chatId,
    `✅ Completion №${subId} has been sent to the author for review.\n` +
    `If it is not reviewed within 24 hours, it will be escalated to admin.`);
}

// User sends screenshot. Stored as pending_advertiser; no auto-credit.
export async function receiveProof(env, chatId, user, taskId, photo, ctx) {
  const uid = String(user.id);
  const task = await env.DB.prepare(`SELECT t.*, c.advertiser_id, c.campaign_type FROM tasks t JOIN campaigns c ON c.id = t.campaign_id WHERE t.id = ? AND t.status = 'active'`).bind(taskId).first();
  if (!task) return send(env, chatId, "❌ Task unavailable.");

  const exist = await env.DB.prepare(`SELECT status FROM task_submissions WHERE task_id = ? AND telegram_id = ?`)
    .bind(taskId, uid).first();
  if (exist) return send(env, chatId, `You already submitted this task (status: ${exist.status}).`);

  const due = Math.floor(Date.now() / 1000) + ADVERTISER_WINDOW_SEC;
  await env.DB.prepare(`
    INSERT INTO task_submissions (task_id, campaign_id, telegram_id, proof_file_id, status, advertiser_due_at, review_due_at)
    VALUES (?, ?, ?, ?, 'pending_advertiser', ?, ?)
  `).bind(taskId, task.campaign_id, uid, photo.file_id, due, due).run();

  await env.DB.prepare(`DELETE FROM proof_upload_drafts WHERE telegram_id = ?`).bind(uid).run();

  const sub = await env.DB.prepare(`SELECT id FROM task_submissions WHERE task_id = ? AND telegram_id = ?`).bind(taskId, uid).first();
  const isReaction = task.kind === "reaction";
  const buttons = isReaction
    ? [[{ text: "✅ Pay", callback_data: `adv_pay_${sub.id}` }], [{ text: "❌ Reject", callback_data: `adv_reject_${sub.id}` }]]
    : [[{ text: "✅ Pay", callback_data: `adv_pay_${sub.id}` }], [{ text: "📤 Submit to review", callback_data: `adv_submit_${sub.id}` }]];

  await send(env, task.advertiser_id,
    `📥 <b>New proof for task #${taskId}</b>\nUser: <code>${uid}</code>\nYou have 24 hours to act. After that, admin reviews it.`,
    { inline_keyboard: buttons });
  await tg(env, "sendPhoto", { chat_id: task.advertiser_id, photo: photo.file_id, caption: `Proof for task #${taskId}` });

  if (isReaction) {
    const work = sendReactionCompletion(env, chatId, sub.id, taskId);
    if (ctx) ctx.waitUntil(work);
    else await work;
    return;
  }

  return send(env, chatId, "✅ Proof received. The advertiser has 24 hours to review it. Nothing is paid until they approve.");
}

export async function promptReport(env, chatId, user, taskId) {
  await env.DB.prepare(`INSERT INTO task_reports (task_id, reporter_id, status) VALUES (?, ?, 'draft')`).bind(taskId, String(user.id)).run();
  await env.DB.prepare(`INSERT OR REPLACE INTO user_report_drafts (telegram_id, task_id, step) VALUES (?, ?, 'reason')`).bind(String(user.id), taskId).run();
  return send(env, chatId, "🚩 Send the reason for your report. Admin will review it.");
}

export async function receiveReportReason(env, chatId, user, text) {
  const uid = String(user.id);
  const d = await env.DB.prepare(`SELECT * FROM user_report_drafts WHERE telegram_id = ?`).bind(uid).first();
  if (!d) return false;
  await env.DB.prepare(`UPDATE task_reports SET reason = ?, status = 'open' WHERE task_id = ? AND reporter_id = ? AND status = 'draft'`)
    .bind(text, d.task_id, uid).run();
  await env.DB.prepare(`DELETE FROM user_report_drafts WHERE telegram_id = ?`).bind(uid).run();
  await send(env, OWNER_CHAT, `🚩 <b>Report on task #${d.task_id}</b>\nFrom: <code>${uid}</code>\nReason: ${esc(text)}`);
  return send(env, chatId, "✅ Report sent. Admin will review this task.");
}

// Advertiser buttons: adv_pay_ID, adv_submit_ID, adv_reject_ID
export async function handleAdvertiserCallback(env, chatId, user, data) {
  const m = data.match(/^adv_(pay|submit|reject)_(\d+)$/);
  if (!m) return false;
  const action = m[1], subId = Number(m[2]);

  const sub = await env.DB.prepare(`
    SELECT s.id, s.task_id, s.telegram_id, s.status, t.reward, t.title, t.kind, t.campaign_id, c.advertiser_id
    FROM task_submissions s JOIN tasks t ON t.id = s.task_id JOIN campaigns c ON c.id = t.campaign_id
    WHERE s.id = ?
  `).bind(subId).first();

  if (!sub || String(sub.advertiser_id) !== String(user.id)) {
    await send(env, chatId, "Not your proof.");
    return true;
  }
  if (sub.status !== "pending_advertiser") {
    await send(env, chatId, `Already handled (status: ${sub.status}).`);
    return true;
  }
  if (action === "reject" && sub.kind !== "reaction") {
    await send(env, chatId, "Bot-start proofs cannot be rejected by the advertiser. Submit to review instead.");
    return true;
  }
  if (action === "submit" && sub.kind === "reaction") {
    await send(env, chatId, "Reaction proofs are Pay or Reject only.");
    return true;
  }

  if (action === "reject") {
    await saveDraft(env, user.id, { step: "reject_reason", campaign_type: String(subId), destination: String(subId) });
    await send(env, chatId, "Send the reason for rejecting this proof (minimum 5 characters). The user will see it.", { inline_keyboard: [[{ text: "✖️ Cancel", callback_data: "promo_cancel" }]] });
    return true;
  }

  if (action === "submit") {
    await env.DB.prepare(`UPDATE task_submissions SET status = 'pending_admin', sent_to_admin_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending_advertiser'`).bind(subId).run();
    await send(env, OWNER_CHAT, `📤 <b>Advertiser submitted proof for review</b>\nTask #${sub.task_id}\nUser: <code>${sub.telegram_id}</code>`,
      { inline_keyboard: [[{ text: "🔎 Review Now", callback_data: `adm_verify_open_${subId}` }]] });
    await send(env, chatId, "📤 Sent to admin for review.");
    return true;
  }

  const claim = await env.DB.prepare(`UPDATE task_submissions SET status = 'credited', reviewed_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending_advertiser'`).bind(subId).run();
  if (!claim.meta || claim.meta.changes !== 1) {
    await send(env, chatId, "Already handled.");
    return true;
  }

  const spend = await env.DB.prepare(`UPDATE campaign_reserves SET spent = spent + ? WHERE campaign_id = ? AND status = 'active' AND spent + ? <= reserved`)
    .bind(sub.reward, sub.campaign_id, sub.reward).run();
  if (!spend.meta || spend.meta.changes !== 1) {
    await env.DB.prepare(`UPDATE task_submissions SET status = 'pending_advertiser' WHERE id = ?`).bind(subId).run();
    await send(env, chatId, "Campaign reserve is short. Try again later.");
    return true;
  }

  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(String(sub.telegram_id)),
    env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(sub.reward, String(sub.telegram_id)),
    env.DB.prepare(`UPDATE balances SET reserved = reserved - ? WHERE telegram_id = ?`).bind(sub.reward, String(sub.advertiser_id)),
    env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`)
      .bind(String(sub.telegram_id), sub.reward, "Task reward: " + sub.title)
  ]);
  await send(env, sub.telegram_id, `✅ Your proof for task #${sub.task_id} was approved.\n+${Number(sub.reward).toLocaleString()} DRAGON credited.`);
  await send(env, chatId, "✅ Paid.");
  return true;
}

// Advertiser reject reason, received as text while step = reject_reason
export async function receiveRejectReason(env, chatId, user, draft, text) {
  if (text.trim().length < 5) return send(env, chatId, "Reason must be at least 5 characters.");
  const subId = Number(draft.campaign_type);
  const claim = await env.DB.prepare(`UPDATE task_submissions SET status = 'rejected', admin_note = ?, reviewed_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending_advertiser'`)
    .bind("Advertiser: " + text.trim(), subId).run();
  await env.DB.prepare(`DELETE FROM promo_drafts WHERE telegram_id = ?`).bind(String(user.id)).run();
  if (!claim.meta || claim.meta.changes !== 1) return send(env, chatId, "Already handled.");
  const row = await env.DB.prepare(`SELECT telegram_id, task_id FROM task_submissions WHERE id = ?`).bind(subId).first();
  await send(env, row.telegram_id, `❌ Your proof for task #${row.task_id} was rejected by the advertiser.\n\n<b>Reason:</b> ${esc(text.trim())}`);
  return send(env, chatId, "❌ Rejected. The user has been told the reason.");
}
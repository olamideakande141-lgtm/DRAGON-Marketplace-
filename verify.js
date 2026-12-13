// verify.js
const VERIFY_HOLD_HOURS = 12;
const VERIFY_HOLD_SEC = VERIFY_HOLD_HOURS * 3600;
const OWNER_CHAT = "8323896060";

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
    INSERT OR REPLACE INTO proof_upload_drafts (telegram_id, task_id)
    VALUES (?, 0)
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
  return send(env, chatId, "📸 Send your screenshot as a photo. We'll hold it for review (up to 12 hours).",
    { inline_keyboard: [[{ text: "✖️ Cancel", callback_data: "earn_back" }]] });
}

export async function receiveProof(env, chatId, user, taskId, photo) {
  const uid = String(user.id);
  const task = await env.DB.prepare(`SELECT * FROM tasks WHERE id = ? AND status = 'active'`).bind(taskId).first();
  if (!task) return send(env, chatId, "❌ Task unavailable.");

  const exist = await env.DB.prepare(`SELECT status FROM task_submissions WHERE task_id = ? AND telegram_id = ?`)
    .bind(taskId, uid).first();
  if (exist) return send(env, chatId, `You already submitted this task (status: ${exist.status}).`);

  const due = Math.floor(Date.now() / 1000) + VERIFY_HOLD_SEC;
  await env.DB.prepare(`
    INSERT INTO task_submissions (task_id, campaign_id, telegram_id, proof_file_id, review_due_at)
    VALUES (?, ?, ?, ?, ?)
  `).bind(taskId, task.campaign_id, uid, photo.file_id, due).run();

  await env.DB.prepare(`DELETE FROM proof_upload_drafts WHERE telegram_id = ?`).bind(uid).run();

  await send(env, OWNER_CHAT,
    `📥 <b>New proof submission</b>\nTask #${taskId}\nUser: <code>${uid}</code>\nAuto-credit in 12h unless rejected.`,
    { inline_keyboard: [
      [{ text: "🔎 Review Now", callback_data: `adm_verify_open_${taskId}` }]
    ]});

  return send(env, chatId, "✅ Proof received. We'll review within 12 hours. If approved, your reward is credited automatically.");
}

export async function promptReport(env, chatId, user, taskId) {
  await env.DB.prepare(`
    INSERT INTO task_reports (task_id, reporter_id, status) VALUES (?, ?, 'draft')
  `).bind(taskId, String(user.id)).run();
  await env.DB.prepare(`
    INSERT OR REPLACE INTO user_report_drafts (telegram_id, task_id, step) VALUES (?, ?, 'reason')
  `).bind(String(user.id), taskId).run();
  return send(env, chatId, "🚩 Send the reason for your report. Admin will review it.");
}

export async function receiveReportReason(env, chatId, user, text) {
  const uid = String(user.id);
  const d = await env.DB.prepare(`SELECT * FROM user_report_drafts WHERE telegram_id = ?`).bind(uid).first();
  if (!d) return false;

  await env.DB.prepare(`
    UPDATE task_reports SET reason = ?, status = 'open'
    WHERE task_id = ? AND reporter_id = ? AND status = 'draft'
  `).bind(text, d.task_id, uid).run();
  await env.DB.prepare(`DELETE FROM user_report_drafts WHERE telegram_id = ?`).bind(uid).run();

  await send(env, OWNER_CHAT,
    `🚩 <b>Report on task #${d.task_id}</b>\nFrom: <code>${uid}</code>\nReason: ${esc(text)}`);

  return send(env, chatId, "✅ Report sent. Admin will review this task.");
}
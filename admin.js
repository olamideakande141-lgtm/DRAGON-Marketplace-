import { showBroadcastMenu, handleBroadcastCallback, handleBroadcastContent } from "./broadcast.js";

const OWNER_ID = "8323896060";
const bad = message => Response.json({ error: message }, { status: 400 });
const esc = v => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function verifyWebApp(initData, botToken) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const checkString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join("\n");
  const encoder = new TextEncoder();
  const secretKey = await crypto.subtle.importKey("raw", encoder.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const secret = await crypto.subtle.sign("HMAC", secretKey, encoder.encode(botToken));
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const calculated = await crypto.subtle.sign("HMAC", key, encoder.encode(checkString));
  const calculatedHash = [...new Uint8Array(calculated)].map(b => b.toString(16).padStart(2, "0")).join("");
  if (calculatedHash !== hash) return null;
  const authDate = Number(params.get("auth_date"));
  if (!authDate || Date.now() / 1000 - authDate > 86400) return null;
  try { return JSON.parse(params.get("user")); } catch { return null; }
}

async function tgCall(env, method, data) {
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
  });
  return response.json();
}

function send(env, chatId, text, keyboard = null) {
  const data = { chat_id: chatId, text, parse_mode: "HTML" };
  if (keyboard) data.reply_markup = keyboard;
  return tgCall(env, "sendMessage", data);
}

async function requireOwner(request, env) {
  const initData = request.headers.get("X-Telegram-Init-Data");
  const user = await verifyWebApp(initData, env.BOT_TOKEN);
  if (!user?.id || String(user.id) !== OWNER_ID) return { response: Response.json({ error: "Forbidden" }, { status: 403 }) };
  return { user };
}

async function writeAudit(env, adminId, action, target, previous, next, reason) {
  await env.DB.prepare(`
    INSERT INTO admin_audit_logs (admin_id, action, target, previous_value, new_value, reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
  `).bind(String(adminId), action, String(target), String(previous ?? ""), String(next ?? ""), reason).run();
}

async function scalar(env, sql) {
  try { const row = await env.DB.prepare(sql).first(); return row ? Object.values(row)[0] || 0 : 0; } catch { return 0; }
}

// ---------- Submissions ----------
async function approveSubmission(env, submissionId, { adminChatId = null } = {}) {
  const row = await env.DB.prepare(`SELECT s.id, s.task_id, s.telegram_id, s.status, t.reward, t.title, t.campaign_id, c.status AS campaign_status, c.advertiser_id FROM task_submissions s JOIN tasks t ON t.id = s.task_id JOIN campaigns c ON c.id = t.campaign_id WHERE s.id = ?`).bind(submissionId).first();
  if (!row || row.status !== "pending") return { ok: false };

  if (row.campaign_status !== "active") {
    await env.DB.prepare(`UPDATE task_submissions SET status = 'rejected', admin_note = 'Campaign inactive', reviewed_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(submissionId).run();
    return { ok: false };
  }

  const claim = await env.DB.prepare(`UPDATE task_submissions SET status = 'credited', reviewed_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'`).bind(submissionId).run();
  if (!claim.meta || claim.meta.changes !== 1) return { ok: false };

  const uid = String(row.telegram_id);
  const reward = Number(row.reward);

  const spend = await env.DB.prepare(`UPDATE campaign_reserves SET spent = spent + ? WHERE campaign_id = ? AND status = 'active' AND spent + ? <= reserved`).bind(reward, row.campaign_id, reward).run();
  if (!spend.meta || spend.meta.changes !== 1) {
    await env.DB.prepare(`UPDATE task_submissions SET status = 'rejected', admin_note = 'Campaign funds exhausted', reviewed_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(submissionId).run();
    return { ok: false };
  }

  const after = await env.DB.prepare(`SELECT reserved, spent FROM campaign_reserves WHERE campaign_id = ?`).bind(row.campaign_id).first();
  const finished = after && after.spent >= after.reserved;

  const steps = [
    env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(uid),
    env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(reward, uid),
    env.DB.prepare(`UPDATE balances SET reserved = reserved - ? WHERE telegram_id = ?`).bind(reward, String(row.advertiser_id)),
    env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`).bind(uid, reward, "Task reward: " + row.title),
    env.DB.prepare(`UPDATE referrals SET reward_status = 'qualified', qualified_at = CURRENT_TIMESTAMP WHERE referred_id = ? AND reward_status = 'pending'`).bind(uid)
  ];

  if (finished) {
    steps.push(
      env.DB.prepare(`UPDATE campaign_reserves SET status = 'completed' WHERE campaign_id = ?`).bind(row.campaign_id),
      env.DB.prepare(`UPDATE campaigns SET status = 'completed' WHERE id = ?`).bind(row.campaign_id),
      env.DB.prepare(`UPDATE tasks SET status = 'completed' WHERE campaign_id = ?`).bind(row.campaign_id)
    );
  }

  await env.DB.batch(steps);
  await send(env, uid, `✅ Your proof for task #${row.task_id} was approved.\n+${reward.toLocaleString()} DRAGON credited.`);
  if (adminChatId) await send(env, adminChatId, `✅ Submission #${submissionId} approved.`);
  return { ok: true };
}

async function rejectSubmission(env, submissionId, reason, { adminChatId = null } = {}) {
  const claim = await env.DB.prepare(`UPDATE task_submissions SET status = 'rejected', admin_note = ?, reviewed_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'`).bind(reason, submissionId).run();
  if (!claim.meta || claim.meta.changes !== 1) return { ok: false };

  const row = await env.DB.prepare(`SELECT telegram_id, task_id FROM task_submissions WHERE id = ?`).bind(submissionId).first();
  if (row) await send(env, String(row.telegram_id), `❌ Your submission for task #${row.task_id} was rejected.\n\n<b>Reason:</b> ${esc(reason)}`);
  if (adminChatId) await send(env, adminChatId, `❌ Submission #${submissionId} rejected.`);
  return { ok: true };
}

export async function sweepExpiredSubmissions(env) {
  const now = Math.floor(Date.now() / 1000);
  const rows = await env.DB.prepare(`SELECT id FROM task_submissions WHERE status = 'pending' AND review_due_at <= ? ORDER BY id ASC LIMIT 50`).bind(now).all();
  for (const r of rows.results || []) {
    try { await approveSubmission(env, r.id); } catch (err) {}
  }
}

// ---------- Reports ----------
async function pauseTaskFromReport(env, chatId, reportId) {
  const report = await env.DB.prepare(`SELECT r.id, r.task_id, t.campaign_id, c.advertiser_id FROM task_reports r JOIN tasks t ON t.id = r.task_id JOIN campaigns c ON c.id = t.campaign_id WHERE r.id = ? AND r.status = 'open'`).bind(reportId).first();
  if (!report) return;

  await env.DB.batch([
    env.DB.prepare(`UPDATE tasks SET status = 'paused' WHERE id = ?`).bind(report.task_id),
    env.DB.prepare(`UPDATE campaigns SET status = 'paused' WHERE id = ? AND status = 'active'`).bind(report.campaign_id),
    env.DB.prepare(`UPDATE task_reports SET status = 'resolved' WHERE id = ?`).bind(report.id)
  ]);

  if (report.advertiser_id) await send(env, String(report.advertiser_id), `⚠️ Your campaign #${report.campaign_id} has been paused for a compliance review.`);
  if (chatId) await send(env, chatId, `🚫 Task #${report.task_id} and campaign #${report.campaign_id} paused.`);
}

async function dismissReport(env, chatId, reportId) {
  await env.DB.prepare(`UPDATE task_reports SET status = 'resolved' WHERE id = ? AND status = 'open'`).bind(reportId).run();
  if (chatId) await send(env, chatId, `🗑 Report #${reportId} dismissed.`);
}

// ---------- Owner commands ----------
export async function handleAdminMessage(env, message) {
  const fromId = String(message.from.id);
  if (fromId !== OWNER_ID) return false;

  const chatId = message.chat.id;
  const text = (message.text || "").trim();

  if (await handleBroadcastContent(env, message)) return true;

  if (text === "/admin") {
    await send(env, chatId, "🛡 <b>DRAGON ADMIN CONTROL CENTER</b>", {
      inline_keyboard: [[{ text: "🛡 Open Admin Panel", web_app: { url: `${env.PUBLIC_BASE_URL}/admin.html` } }]]
    });
    return true;
  }

  if (text === "/broadcast") {
    await showBroadcastMenu(env, chatId);
    return true;
  }

  if (text === "/cancel") {
    await env.DB.prepare(`DELETE FROM broadcast_drafts WHERE telegram_id = ?`).bind(OWNER_ID).run();
    await env.DB.prepare(`DELETE FROM admin_reject_drafts WHERE telegram_id = ?`).bind(OWNER_ID).run();
    await send(env, chatId, "Cancelled.");
    return true;
  }

  const rejectDraft = await env.DB.prepare(`SELECT submission_id FROM admin_reject_drafts WHERE telegram_id = ?`).bind(OWNER_ID).first();
  if (rejectDraft) {
    await env.DB.prepare(`DELETE FROM admin_reject_drafts WHERE telegram_id = ?`).bind(OWNER_ID).run();
    if (text.length < 3) { await send(env, chatId, "❌ Reason too short. Submission left pending."); return true; }
    await rejectSubmission(env, rejectDraft.submission_id, text, { adminChatId: chatId });
    return true;
  }

  return false;
}

export async function handleAdminCallback(env, chatId, user, data) {
  if (String(user.id) !== OWNER_ID) return false;

  if (data.startsWith("bc_")) {
    if (await handleBroadcastCallback(env, chatId, data)) return true;
  }

  if (data.startsWith("adm_verify_approve_")) { await approveSubmission(env, Number(data.replace("adm_verify_approve_", "")), { adminChatId: chatId }); return true; }
  if (data.startsWith("adm_verify_reject_")) {
    const id = Number(data.replace("adm_verify_reject_", ""));
    await env.DB.prepare(`INSERT OR REPLACE INTO admin_reject_drafts (telegram_id, submission_id) VALUES (?, ?)`).bind(OWNER_ID, id).run();
    await send(env, chatId, `Send the rejection reason for submission #${id}.\n\nOr send /cancel to abort.`);
    return true;
  }
  if (data.startsWith("adm_report_pause_")) { await pauseTaskFromReport(env, chatId, Number(data.replace("adm_report_pause_", ""))); return true; }
  if (data.startsWith("adm_report_dismiss_")) { await dismissReport(env, chatId, Number(data.replace("adm_report_dismiss_", ""))); return true; }

  return false;
}

// ---------- Web API ----------
export async function handleAdminApi(request, env) {
  const auth = await requireOwner(request
import { showBroadcastMenu, handleBroadcastCallback, handleBroadcastContent } from "./broadcast.js";
import {
  listSupportTickets, getSupportTicket, adminSendReplyToUser,
  closeSupportTicket, proxyTelegramFile
} from "./support.js";
import { handleOrdersApi } from "./orders.js";

const OWNER_ID = "8323896060";
const PAUSE_MS = 100;
const BATCH_SIZE = 25;
const bad = message => Response.json({ error: message }, { status: 400 });
const esc = v => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const sleep = ms => new Promise(r => setTimeout(r, ms));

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
  await env.DB.prepare(`INSERT INTO admin_audit_logs (admin_id, action, target, previous_value, new_value, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`)
    .bind(String(adminId), action, String(target), String(previous ?? ""), String(next ?? ""), reason).run();
}

async function scalar(env, sql) {
  try { const row = await env.DB.prepare(sql).first(); return row ? Object.values(row)[0] || 0 : 0; } catch { return 0; }
}

async function approveSubmission(env, submissionId, { adminChatId = null } = {}) {
  const row = await env.DB.prepare(`SELECT s.id, s.task_id, s.telegram_id, s.status, t.reward, t.title, t.campaign_id, c.status AS campaign_status, c.advertiser_id FROM task_submissions s JOIN tasks t ON t.id = s.task_id JOIN campaigns c ON c.id = t.campaign_id WHERE s.id = ?`).bind(submissionId).first();
  if (!row || !["pending", "pending_admin", "escalated"].includes(row.status)) return { ok: false };
  if (row.campaign_status !== "active") {
    await env.DB.prepare(`UPDATE task_submissions SET status = 'rejected', admin_note = 'Campaign inactive', reviewed_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(submissionId).run();
    return { ok: false };
  }
  const prevStatus = row.status;
  const claim = await env.DB.prepare(`UPDATE task_submissions SET status = 'credited', reviewed_at = CURRENT_TIMESTAMP WHERE id = ? AND status = ?`).bind(submissionId, prevStatus).run();
  if (!claim.meta || claim.meta.changes !== 1) return { ok: false };
  const uid = String(row.telegram_id); const reward = Number(row.reward);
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
  if (finished) steps.push(
    env.DB.prepare(`UPDATE campaign_reserves SET status = 'completed' WHERE campaign_id = ?`).bind(row.campaign_id),
    env.DB.prepare(`UPDATE campaigns SET status = 'completed' WHERE id = ?`).bind(row.campaign_id),
    env.DB.prepare(`UPDATE tasks SET status = 'completed' WHERE campaign_id = ?`).bind(row.campaign_id)
  );
  await env.DB.batch(steps);
  await send(env, uid, `✅ Your proof for task #${row.task_id} was approved.\n+${reward.toLocaleString()} DRAGON credited.`);
  if (adminChatId) await send(env, adminChatId, `✅ Submission #${submissionId} approved.`);
  return { ok: true };
}

async function rejectSubmission(env, submissionId, reason, { adminChatId = null } = {}) {
  const claim = await env.DB.prepare(`UPDATE task_submissions SET status = 'rejected', admin_note = ?, reviewed_at = CURRENT_TIMESTAMP WHERE id = ? AND status IN ('pending', 'pending_admin', 'escalated')`).bind(reason, submissionId).run();
  if (!claim.meta || claim.meta.changes !== 1) return { ok: false };
  const row = await env.DB.prepare(`SELECT telegram_id, task_id FROM task_submissions WHERE id = ?`).bind(submissionId).first();
  if (row) await send(env, String(row.telegram_id), `❌ Your submission for task #${row.task_id} was rejected.\n\n<b>Reason:</b> ${esc(reason)}`);
  if (adminChatId) await send(env, adminChatId, `❌ Submission #${submissionId} rejected.`);
  return { ok: true };
}

// No auto-credit for any proof. Advertiser-pending proofs past 24h are escalated to admin.
export async function sweepExpiredSubmissions(env) {
  const now = Math.floor(Date.now() / 1000);
  const rows = await env.DB.prepare(`SELECT id FROM task_submissions WHERE status = 'pending_advertiser' AND advertiser_due_at IS NOT NULL AND advertiser_due_at <= ? ORDER BY id ASC LIMIT 50`).bind(now).all();
  for (const r of rows.results || []) {
    try {
      await env.DB.prepare(`UPDATE task_submissions SET status = 'escalated', escalated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending_advertiser'`).bind(r.id).run();
    } catch (err) {}
  }
}

async function pauseTaskFromReport(env, chatId, reportId) {
  const report = await env.DB.prepare(`SELECT r.id, r.task_id, t.campaign_id, c.advertiser_id FROM task_reports r JOIN tasks t ON t.id = r.task_id JOIN campaigns c ON c.id = t.campaign_id WHERE r.id = ? AND r.status = 'open'`).bind(reportId).first();
  if (!report) return;
  await env.DB.batch([
    env.DB.prepare(`UPDATE tasks SET status = 'paused' WHERE id = ?`).bind(report.task_id),
    env.DB.prepare(`UPDATE campaigns SET status = 'paused' WHERE id = ? AND status = 'active'`).bind(report.campaign_id),
    env.DB.prepare(`UPDATE task_reports SET status = 'resolved' WHERE id = ?`).bind(report.id)
  ]);
  if (report.advertiser_id) await send(env, String(report.advertiser_id), `⚠️ Your campaign #${report.campaign_id} has been paused.`);
  if (chatId) await send(env, chatId, `🚫 Task #${report.task_id} and campaign #${report.campaign_id} paused.`);
}

async function dismissReport(env, chatId, reportId) {
  await env.DB.prepare(`UPDATE task_reports SET status = 'resolved' WHERE id = ? AND status = 'open'`).bind(reportId).run();
  if (chatId) await send(env, chatId, `🗑 Report #${reportId} dismissed.`);
}

// ---------- BROADCAST RUNS (Admin panel, batched) ----------

async function broadcastTargets(env, target, specificId) {
  if (target === "specific") return specificId ? [specificId] : [];
  if (target === "chats") {
    const rows = await env.DB.prepare(`SELECT chat_id FROM bot_chats WHERE can_post = 1 ORDER BY chat_id`).all();
    return (rows.results || []).map(r => String(r.chat_id));
  }
  const rows = await env.DB.prepare(`SELECT telegram_id FROM users ORDER BY telegram_id`).all();
  return (rows.results || []).map(r => String(r.telegram_id));
}

// Sends one batch of a run, starting at next_index, then saves progress
async function runBroadcastBatch(env, runId) {
  const run = await env.DB.prepare(`SELECT id, target, status, done, sent, failed, next_index, payload_text, payload_photo, specific_id FROM broadcast_runs WHERE id = ?`).bind(runId).first();
  if (!run) return { error: "Run not found" };
  if (run.status !== "running") return { ok: true, finished: true };

  const targets = await broadcastTargets(env, run.target, run.specific_id || "");
  const start = Number(run.next_index || 0);
  const slice = targets.slice(start, start + BATCH_SIZE);

  let sent = Number(run.sent || 0), failed = Number(run.failed || 0), done = Number(run.done || 0);
  for (const t of slice) {
    const body = run.payload_photo
      ? { chat_id: t, photo: run.payload_photo, caption: run.payload_text || "", parse_mode: "HTML" }
      : { chat_id: t, text: run.payload_text || "", parse_mode: "HTML" };
    const res = await tgCall(env, run.payload_photo ? "sendPhoto" : "sendMessage", body);
    if (res.ok) sent++;
    else {
      failed++;
      if (run.target === "chats") await env.DB.prepare(`UPDATE bot_chats SET can_post = 0 WHERE chat_id = ?`).bind(t).run();
    }
    done++;
    await sleep(PAUSE_MS);
  }

  const next = start + slice.length;
  const finished = next >= targets.length;
  await env.DB.prepare(`UPDATE broadcast_runs SET done = ?, sent = ?, failed = ?, next_index = ?, total = ?, status = ?, finished_at = ? WHERE id = ?`)
    .bind(done, sent, failed, next, targets.length, finished ? "finished" : "running", finished ? Math.floor(Date.now() / 1000) : null, runId).run();
  return { ok: true, finished };
}

async function startBroadcastRun(env, adminId, request) {
  const { target, text, photo_id, photo_url, specific_id } = await request.json();
  const photo = photo_id || photo_url || null;
  if (!text && !photo) return bad("Text or image required.");
  if (target === "specific" && !specific_id) return bad("Chat ID or @username required.");

  const targets = await broadcastTargets(env, target, String(specific_id || "").trim());
  if (!targets.length) return bad("No targets found for this choice.");

  const ins = await env.DB.prepare(`INSERT INTO broadcast_runs (target, total, done, sent, failed, status, started_at, next_index, payload_text, payload_photo, specific_id) VALUES (?, ?, 0, 0, 0, 'running', ?, 0, ?, ?, ?)`)
    .bind(target, targets.length, Math.floor(Date.now() / 1000), text || "", photo || null, String(specific_id || "").trim() || null).run();
  const runId = ins.meta.last_row_id;

  await writeAudit(env, adminId, "broadcast_" + target, "run#" + runId, "", String(targets.length), "Admin panel broadcast");
  return Response.json({ ok: true, runId, total: targets.length });
}

async function broadcastStatus(env, runId) {
  const row = await env.DB.prepare(`SELECT id, target, total, done, sent, failed, status, started_at, finished_at FROM broadcast_runs WHERE id = ?`).bind(Number(runId)).first();
  if (!row) return Response.json({ error: "Run not found" }, { status: 404 });
  const seconds = Math.round(((row.finished_at || Math.floor(Date.now() / 1000)) - row.started_at));
  return Response.json({ ...row, seconds });
}

// ---------- BONUS POOL (new user welcome bonus, funded from owner balance) ----------

async function getPool(env) {
  return env.DB.prepare(`SELECT id, total, remaining, bonus_per_user, status, reason, claims, updated_at FROM bonus_pool WHERE id = 1`).first();
}

async function bonusFund(env, adminId, body) {
  const amount = Number(body.amount);
  const bonusPer = Number(body.bonus_per_user);
  const reason = String(body.reason || "").trim();
  if (!Number.isSafeInteger(amount) || amount <= 0) return bad("Pool amount must be a positive whole number.");
  if (!Number.isSafeInteger(bonusPer) || bonusPer <= 0) return bad("Bonus per user must be a positive whole number.");
  if (bonusPer > amount) return bad("Bonus per user cannot be more than the pool amount.");
  if (reason.length < 3) return bad("Reason required (min 3 chars).");

  const pool = await getPool(env);
  if (pool && pool.status === "active") return bad("Pool is already active. Stop it before funding again.");

  const move = await env.DB.prepare(`UPDATE balances SET available = available - ? WHERE telegram_id = ? AND available >= ?`)
    .bind(amount, adminId, amount).run();
  if (!move.meta || move.meta.changes !== 1) return bad("Your main balance is too low to fund this pool.");

  await env.DB.batch([
    env.DB.prepare(`UPDATE bonus_pool SET total = ?, remaining = ?, bonus_per_user = ?, status = 'paused', reason = ?, claims = 0, updated_at = CURRENT_TIMESTAMP WHERE id = 1`)
      .bind(amount, amount, bonusPer, reason),
    env.DB.prepare(`DELETE FROM bonus_claims`),
    env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`)
      .bind(adminId, -amount, "Bonus pool funded: " + reason)
  ]);
  await writeAudit(env, adminId, "bonus_fund", "bonus_pool", "", String(amount), reason);
  return Response.json({ ok: true, status: "paused", total: amount, remaining: amount, bonus_per_user: bonusPer });
}

async function bonusSetStatus(env, adminId, body) {
  const action = String(body.action || "");
  const reason = String(body.reason || "").trim();
  if (reason.length < 3) return bad("Reason required (min 3 chars).");
  const pool = await getPool(env);
  if (!pool) return bad("Pool not found.");

  if (action === "resume") {
    if (Number(pool.remaining) <= 0 || Number(pool.bonus_per_user) <= 0) return bad("Pool is not funded. Fund it first.");
    await env.DB.prepare(`UPDATE bonus_pool SET status = 'active', updated_at = CURRENT_TIMESTAMP WHERE id = 1`).run();
  } else if (action === "pause") {
    await env.DB.prepare(`UPDATE bonus_pool SET status = 'paused', updated_at = CURRENT_TIMESTAMP WHERE id = 1`).run();
  } else if (action === "stop") {
    await env.DB.prepare(`UPDATE bonus_pool SET status = 'stopped', updated_at = CURRENT_TIMESTAMP WHERE id = 1`).run();
  } else {
    return bad("Action must be pause, resume, or stop.");
  }
  await writeAudit(env, adminId, "bonus_" + action, "bonus_pool", pool.status, action === "resume" ? "active" : action === "pause" ? "paused" : "stopped", reason);
  return Response.json({ ok: true, status: action === "resume" ? "active" : action === "pause" ? "paused" : "stopped" });
}

// ---------- ADMIN CALLBACKS (bot chat buttons) ----------

export async function handleAdminMessage(env, message) {
  const fromId = String(message.from.id);
  if (fromId !== OWNER_ID) return false;
  const chatId = message.chat.id;
  const text = (message.text || "").trim();
  if (await handleBroadcastContent(env, message)) return true;
  if (text === "/admin") { await send(env, chatId, "🛡 <b>DRAGON ADMIN CONTROL CENTER</b>", { inline_keyboard: [[{ text: "🛡 Open Admin Panel", web_app: { url: `${env.PUBLIC_BASE_URL}/admin.html` } }]] }); return true; }
  if (text === "/broadcast") { await showBroadcastMenu(env, chatId); return true; }
  if (text === "/cancel") {
    await env.DB.prepare(`DELETE FROM broadcast_drafts WHERE telegram_id = ?`).bind(OWNER_ID).run();
    await env.DB.prepare(`DELETE FROM admin_reject_drafts WHERE telegram_id = ?`).bind(OWNER_ID).run();
    await send(env, chatId, "Cancelled.");
    return true;
  }
  const rejectDraft = await env.DB.prepare(`SELECT submission_id FROM admin_reject_drafts WHERE telegram_id = ?`).bind(OWNER_ID).first();
  if (rejectDraft) {
    await env.DB.prepare(`DELETE FROM admin_reject_drafts WHERE telegram_id = ?`).bind(OWNER_ID).run();
    if (text.length < 3) { await send(env, chatId, "❌ Reason too short."); return true; }
    await rejectSubmission(env, rejectDraft.submission_id, text, { adminChatId: chatId });
    return true;
  }
  return false;
}

export async function handleAdminCallback(env, chatId, user, data) {
  if (String(user.id) !== OWNER_ID) return false;
  if (data.startsWith("bc_")) { if (await handleBroadcastCallback(env, chatId, data)) return true; }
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

// ---------- ADMIN API ----------

export async function handleAdminApi(request, env, ctx) {
  const auth = await requireOwner(request, env);
  if (auth.response) return auth.response;
  const adminId = String(auth.user.id);
  const url = new URL(request.url);
  const path = url.pathname;

  try {
    if (path.startsWith("/admin-api/orders") || path.startsWith("/admin-api/chats")) return await handleOrdersApi(request, env, path);

    if (path === "/admin-api/file" && request.method === "GET") {
      const fileId = url.searchParams.get("file_id") || "";
      if (!fileId) return bad("Missing file_id");
      return await proxyTelegramFile(env, fileId);
    }
    if (path === "/admin-api/overview" && request.method === "GET") {
      return Response.json({
        totalUsers: await scalar(env, "SELECT COUNT(*) FROM users"),
        activeUsers: await scalar(env, "SELECT COUNT(*) FROM users WHERE status = 'active'"),
        suspendedUsers: await scalar(env, "SELECT COUNT(*) FROM users WHERE status = 'suspended'"),
        activeCampaigns: await scalar(env, "SELECT COUNT(*) FROM campaigns WHERE status = 'active'"),
        pendingSubmissions: await scalar(env, "SELECT COUNT(*) FROM task_submissions WHERE status IN ('pending', 'pending_admin', 'escalated')"),
        openReports: await scalar(env, "SELECT COUNT(*) FROM task_reports WHERE status = 'open'"),
        openTickets: await scalar(env, "SELECT COUNT(*) FROM support_tickets WHERE status = 'open'")
      });
    }
    if (path === "/admin-api/users" && request.method === "GET") {
      const q = (url.searchParams.get("q") || "").trim().replace(/^@/, "");
      const rows = await env.DB.prepare(`SELECT u.telegram_id, u.username, u.first_name, u.joined_at, u.status, u.new_user_credited, COALESCE(b.available, 0) AS available FROM users u LEFT JOIN balances b ON b.telegram_id = u.telegram_id WHERE u.telegram_id LIKE ? OR u.username LIKE ? OR u.first_name LIKE ? ORDER BY u.joined_at DESC LIMIT 1000`).bind(`%${q}%`, `%${q}%`, `%${q}%`).all();
      return Response.json({ results: rows.results || [] });
    }
    if (path === "/admin-api/user" && request.method === "GET") {
      const id = String(url.searchParams.get("id") || "");
      const user = await env.DB.prepare(`SELECT telegram_id, username, first_name, joined_at, status, new_user_credited FROM users WHERE telegram_id = ?`).bind(id).first();
      if (!user) return Response.json({ error: "Not found" }, { status: 404 });
      const balance = await env.DB.prepare(`SELECT available FROM balances WHERE telegram_id = ?`).bind(id).first();
      return Response.json({ user, balance: balance || { available: 0 } });
    }
    if (path === "/admin-api/status" && request.method === "POST") {
      const body = await request.json();
      const id = String(body.id || "");
      const reason = String(body.reason || "").trim();
      const next = body.action === "reactivate" ? "active" : body.action === "suspend" ? "suspended" : null;
      if (!id || !next) return bad("Invalid request.");
      if (reason.length < 3) return bad("Reason too short.");
      if (id === OWNER_ID) return bad("Owner cannot be suspended.");
      const current = await env.DB.prepare(`SELECT status FROM users WHERE telegram_id = ?`).bind(id).first();
      if (!current) return Response.json({ error: "User not found" }, { status: 404 });
      await env.DB.prepare(`UPDATE users SET status = ? WHERE telegram_id = ?`).bind(next, id).run();
      if (next === "active") {
        await env.DB.prepare(`UPDATE users SET earn_block_until = 0 WHERE telegram_id = ?`).bind(id).run();
        await env.DB.prepare(`UPDATE membership_watch SET status = 'pardoned' WHERE telegram_id = ? AND status = 'failed'`).bind(id).run();
        await send(env, id, "✅ Your account has been reactivated by support.");
      } else {
        await send(env, id, `🚫 Your account has been suspended.\n\n<b>Reason:</b> ${esc(reason)}`);
      }
      await writeAudit(env, adminId, body.action, id, current.status, next, reason);
      return Response.json({ ok: true, status: next });
    }
    if (path === "/admin-api/adjust" && request.method === "POST") {
      const body = await request.json();
      const id = String(body.id || "").trim();
      const amount = Number(body.amount);
      const reason = String(body.reason || "").trim();
      const direction = body.direction === "debit" ? "debit" : "credit";
      if (!id || !Number.isSafeInteger(amount) || amount <= 0 || reason.length < 3) return bad("Invalid data");
      const delta = direction === "debit" ? -amount : amount;
      const before = await env.DB.prepare(`SELECT available FROM balances WHERE telegram_id = ?`).bind(id).first();
      const prev = Number(before?.available || 0);
      if (prev + delta < 0) return bad("Would make balance negative.");
      await env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(id).run();
      await env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(delta, id).run();
      await env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`).bind(id, delta, `Admin ${direction}: ${reason}`).run();
      const newBalance = prev + delta;
      if (direction === "credit") await send(env, id, `💰 <b>Balance Credited!</b>\n\nAdded <b>${amount.toLocaleString()} DRAGON</b>.\n\n<b>Reason:</b> ${esc(reason)}\n<b>New Balance:</b> ${newBalance.toLocaleString()} DRAGON`);
      else await send(env, id, `⚠️ <b>Balance Adjusted</b>\n\nDeducted <b>${amount.toLocaleString()} DRAGON</b>.\n\n<b>Reason:</b> ${esc(reason)}\n<b>New Balance:</b> ${newBalance.toLocaleString()} DRAGON`);
      return Response.json({ ok: true, newBalance });
    }
    if (path === "/admin-api/submissions" && request.method === "GET") {
      const status = url.searchParams.get("status") || "pending";
      const rows = await env.DB.prepare(`SELECT s.id, s.task_id, s.telegram_id, s.status, s.proof_file_id, s.escalated_at, t.title, t.reward FROM task_submissions s JOIN tasks t ON t.id = s.task_id WHERE s.status = ? ORDER BY s.id DESC LIMIT 50`).bind(status).all();
      return Response.json({ results: rows.results || [] });
    }
    if (path === "/admin-api/submissions/approve" && request.method === "POST") { const { id } = await request.json(); await approveSubmission(env, Number(id)); return Response.json({ ok: true }); }
    if (path === "/admin-api/submissions/reject" && request.method === "POST") { const { id, reason } = await request.json(); await rejectSubmission(env, Number(id), String(reason)); return Response.json({ ok: true }); }
    if (path === "/admin-api/reports" && request.method === "GET") {
      const rows = await env.DB.prepare(`SELECT r.id, r.task_id, r.reporter_id, r.reason, t.title FROM task_reports r JOIN tasks t ON t.id = r.task_id WHERE r.status = 'open' ORDER BY r.id DESC`).all();
      return Response.json({ results: rows.results || [] });
    }
    if (path === "/admin-api/reports/pause" && request.method === "POST") { const { id } = await request.json(); await pauseTaskFromReport(env, null, Number(id)); return Response.json({ ok: true }); }
    if (path === "/admin-api/reports/dismiss" && request.method === "POST") { const { id } = await request.json(); await dismissReport(env, null, Number(id)); return Response.json({ ok: true }); }

    // Broadcast: upload image, start run, send one batch per call, poll status
    if (path === "/admin-api/broadcast/upload-photo" && request.method === "POST") {
      const body = await request.json();
      const base64 = String(body.file_base64 || "");
      const mime = String(body.mime || "image/jpeg");
      if (!base64) return bad("No image data.");
      let bytes;
      try { const binary = atob(base64); bytes = new Uint8Array(binary.length); for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i); } catch { return bad("Invalid image data."); }
      const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
      const form = new FormData();
      form.append("chat_id", OWNER_ID);
      form.append("photo", new File([bytes], "photo." + ext, { type: mime }));
      const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendPhoto`, { method: "POST", body: form });
      const data = await res.json();
      if (!data.ok) return bad("Upload failed.");
      const photos = data.result?.photo || [];
      const fileId = photos.length ? photos[photos.length - 1].file_id : null;
      if (!fileId) return bad("No file_id returned.");
      return Response.json({ ok: true, file_id: fileId });
    }
    if (path === "/admin-api/broadcast/start" && request.method === "POST") {
      return startBroadcastRun(env, adminId, request);
    }
    if (path === "/admin-api/broadcast/batch" && request.method === "POST") {
      const body = await request.json();
      const result = await runBroadcastBatch(env, Number(body.runId));
      if (result.error) return bad(result.error);
      return Response.json(result);
    }
    if (path === "/admin-api/broadcast/status" && request.method === "GET") {
      return broadcastStatus(env, url.searchParams.get("id"));
    }

    // Bonus pool
    if (path === "/admin-api/bonus/status" && request.method === "GET") {
      const pool = await getPool(env);
      const claims = await scalar(env, "SELECT COUNT(*) FROM bonus_claims");
      return Response.json({ ...(pool || {}), claims });
    }
    if (path === "/admin-api/bonus/fund" && request.method === "POST") {
      return bonusFund(env, adminId, await request.json());
    }
    if (path === "/admin-api/bonus/set-status" && request.method === "POST") {
      return bonusSetStatus(env, adminId, await request.json());
    }

    // Force Channels
    if (path === "/admin-api/force-channels" && request.method === "GET") {
      const main = await env.DB.prepare(`SELECT id, username, title, created_at FROM force_channels WHERE is_main = 1 LIMIT 1`).first();
      const extras = await env.DB.prepare(`SELECT id, username, title, created_at FROM force_channels WHERE is_main = 0 ORDER BY id ASC`).all();
      return Response.json({ main: main || null, extras: extras.results || [] });
    }
    if (path === "/admin-api/force-channels/add" && request.method === "POST") {
      const body = await request.json();
      const raw = String(body.username || "").trim();
      const title = String(body.title || "").trim();
      if (!raw) return bad("Username required.");
      const m = raw.match(/^(?:https?:\/\/)?(?:t\.me\/)?@?([A-Za-z][A-Za-z0-9_]{4,})$/i);
      if (!m) return bad("Invalid link.");
      const username = "@" + m[1];
      const existing = await env.DB.prepare(`SELECT id FROM force_channels WHERE LOWER(username) = LOWER(?)`).bind(username).first();
      if (existing) return bad("Already in force list.");
      try { await env.DB.prepare(`INSERT INTO force_channels (username, title, is_main) VALUES (?, ?, 0)`).bind(username, title).run(); } catch { return bad("Already exists."); }
      await writeAudit(env, adminId, "force_channel_add", username, "", "added", "Admin added force channel");
      return Response.json({ ok: true, username });
    }
    if (path === "/admin-api/force-channels/edit" && request.method === "POST") {
      const body = await request.json();
      const id = Number(body.id);
      const raw = String(body.username || "").trim();
      const title = String(body.title || "").trim();
      if (!id || !raw) return bad("Invalid.");
      const old = await env.DB.prepare(`SELECT id, username, title, is_main FROM force_channels WHERE id = ?`).bind(id).first();
      if (!old) return bad("Force channel not found.");
      const m = raw.match(/^(?:https?:\/\/)?(?:t\.me\/)?@?([A-Za-z][A-Za-z0-9_]{4,})$/i);
      if (!m) return bad("Invalid link.");
      const username = "@" + m[1];
      const conflict = await env.DB.prepare(`SELECT id FROM force_channels WHERE LOWER(username) = LOWER(?) AND id != ?`).bind(username, id).first();
      if (conflict) return bad("Username already used.");
      await env.DB.prepare(`UPDATE force_channels SET username = ?, title = ? WHERE id = ?`).bind(username, title, id).run();
      await writeAudit(env, adminId, "force_channel_edit", id, old.username, username, "Admin edited");
      return Response.json({ ok: true, username });
    }
    if (path === "/admin-api/force-channels/remove" && request.method === "POST") {
      const body = await request.json();
      const id = Number(body.id);
      if (!id) return bad("Invalid id.");
      const row = await env.DB.prepare(`SELECT username, is_main FROM force_channels WHERE id = ?`).bind(id).first();
      if (!row) return bad("Not found.");
      if (row.is_main === 1) return bad("Main force channel cannot be deleted. Edit it instead.");
      await env.DB.prepare(`DELETE FROM force_channels WHERE id = ?`).bind(id).run();
      await writeAudit(env, adminId, "force_channel_remove", row.username, "present", "removed", "Admin removed");
      return Response.json({ ok: true });
    }

    // Bulk Credit
    if (path === "/admin-api/bulk-credit" && request.method === "POST") {
      const body = await request.json();
      const amount = Number(body.amount);
      const scope = body.scope === "7days" ? "7days" : body.scope === "all" ? "all" : "new";
      const reason = String(body.reason || "").trim();
      if (!Number.isSafeInteger(amount) || amount <= 0) return bad("Amount must be positive.");
      if (reason.length < 3) return bad("Reason required (min 3 chars).");
      let rows;
      if (scope === "all") rows = await env.DB.prepare(`SELECT telegram_id FROM users`).all();
      else if (scope === "7days") rows = await env.DB.prepare(`SELECT telegram_id FROM users WHERE new_user_credited = 0 AND joined_at >= datetime('now', '-7 days')`).all();
      else rows = await env.DB.prepare(`SELECT telegram_id FROM users WHERE new_user_credited = 0`).all();
      const users = rows.results || [];
      let credited = 0;
      for (const u of users) {
        const uid = String(u.telegram_id);
        if (scope !== "all") {
          const claim = await env.DB.prepare(`UPDATE users SET new_user_credited = 1 WHERE telegram_id = ? AND new_user_credited = 0`).bind(uid).run();
          if (!claim.meta || claim.meta.changes !== 1) continue;
        } else {
          await env.DB.prepare(`UPDATE users SET new_user_credited = 1 WHERE telegram_id = ?`).bind(uid).run();
        }
        await env.DB.batch([
          env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(uid),
          env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(amount, uid),
          env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`).bind(uid, amount, `Admin bulk credit (${scope}): ${reason}`)
        ]);
        await send(env, uid, `🎁 <b>Balance Credited!</b>\n\nAn admin added <b>${amount.toLocaleString()} DRAGON</b>.\n\n<b>Reason:</b> ${esc(reason)}\n\nTap /start to continue.`);
        credited++;
        if (credited % 20 === 0) await sleep(500);
      }
      await writeAudit(env, adminId, "bulk_credit_" + scope, "users", "", String(credited), `${reason} (${amount} each)`);
      return Response.json({ ok: true, credited, amount, total: credited * amount });
    }

    // Support
    if (path === "/admin-api/support/tickets" && request.method === "GET") {
      const status = url.searchParams.get("status") || "open";
      const category = url.searchParams.get("category") || "all";
      return Response.json({ results: await listSupportTickets(env, status, category) });
    }
    if (path === "/admin-api/support/ticket" && request.method === "GET") {
      const id = Number(url.searchParams.get("id") || 0);
      const data = await getSupportTicket(env, id);
      if (!data) return Response.json({ error: "Not found" }, { status: 404 });
      return Response.json(data);
    }
    if (path === "/admin-api/support/reply" && request.method === "POST") {
      const body = await request.json();
      const ticketId = Number(body.ticket_id);
      const userId = String(body.user_id || "");
      const text = String(body.text || "").trim();
      if (!userId || !text) return bad("User and text required.");
      const res = await adminSendReplyToUser(env, ticketId, userId, text);
      if (!res.ok) return bad("Telegram failed: " + (res.description || "unknown"));
      return Response.json({ ok: true });
    }
    if (path === "/admin-api/support/close" && request.method === "POST") {
      const body = await request.json();
      const ticketId = Number(body.ticket_id);
      if (!ticketId) return bad("Invalid ticket.");
      await closeSupportTicket(env, ticketId);
      return Response.json({ ok: true });
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  } catch (err) {
    return Response.json({ error: "Server error: " + String(err?.message || err) }, { status: 500 });
  }
}

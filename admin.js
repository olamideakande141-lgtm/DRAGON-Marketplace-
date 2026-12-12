const OWNER_ID = "8323896060";
const HOLD_SECONDS = 12 * 3600;

// ---------- Helpers ----------

const bad = message => Response.json({ error: message }, { status: 400 });

const esc = v => String(v ?? "")
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;");

async function verifyWebApp(initData, botToken) {
  if (!initData || !botToken) return null;

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;

  params.delete("hash");

  const checkString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const encoder = new TextEncoder();

  const secretKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode("WebAppData"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const secret = await crypto.subtle.sign("HMAC", secretKey, encoder.encode(botToken));

  const key = await crypto.subtle.importKey(
    "raw",
    secret,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const calculated = await crypto.subtle.sign("HMAC", key, encoder.encode(checkString));

  const calculatedHash = [...new Uint8Array(calculated)]
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");

  if (calculatedHash !== hash) return null;

  const authDate = Number(params.get("auth_date"));
  if (!authDate || Date.now() / 1000 - authDate > 86400) return null;

  try {
    return JSON.parse(params.get("user"));
  } catch {
    return null;
  }
}

async function tgCall(env, method, data) {
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data)
  });
  const result = await response.json();
  if (!result.ok) console.log("ADMIN TELEGRAM ERROR", method, JSON.stringify(result));
  return result;
}

function send(env, chatId, text, keyboard = null) {
  const data = { chat_id: chatId, text, parse_mode: "HTML" };
  if (keyboard) data.reply_markup = keyboard;
  return tgCall(env, "sendMessage", data);
}

async function requireOwner(request, env) {
  const initData = request.headers.get("X-Telegram-Init-Data");
  const user = await verifyWebApp(initData, env.BOT_TOKEN);

  if (!user?.id) {
    return { response: Response.json({ error: "Invalid Telegram session" }, { status: 401 }) };
  }

  if (String(user.id) !== OWNER_ID) {
    console.log("ADMIN API FORBIDDEN", String(user.id));
    return { response: Response.json({ error: "Forbidden" }, { status: 403 }) };
  }

  return { user };
}

async function writeAudit(env, adminId, action, target, previous, next, reason) {
  await env.DB.prepare(`
    INSERT INTO admin_audit_logs
      (admin_id, action, target, previous_value, new_value, reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
  `).bind(
    String(adminId),
    action,
    String(target),
    String(previous ?? ""),
    String(next ?? ""),
    reason
  ).run();
}

async function scalar(env, sql, ...binds) {
  try {
    const stmt = env.DB.prepare(sql);
    const row = await (binds.length ? stmt.bind(...binds) : stmt).first();
    return row ? Object.values(row)[0] || 0 : 0;
  } catch (err) {
    console.log("ADMIN STAT ERROR", sql, String(err));
    return 0;
  }
}

// ---------- Submissions: approve / reject ----------

// Approves one submission. Returns { ok, code?, reward?, userId? }.
// Sends user a notification always; sends admin confirmation only if adminChatId is set.
async function approveSubmission(env, submissionId, { adminChatId = null, reason = "" } = {}) {
  const row = await env.DB.prepare(`
    SELECT s.id, s.task_id, s.telegram_id, s.status,
           t.reward, t.title, t.campaign_id,
           c.status AS campaign_status, c.advertiser_id
    FROM task_submissions s
    JOIN tasks t ON t.id = s.task_id
    JOIN campaigns c ON c.id = t.campaign_id
    WHERE s.id = ?
  `).bind(submissionId).first();

  if (!row) return { ok: false, code: "not_found" };
  if (row.status !== "pending") return { ok: false, code: "already_reviewed" };

  if (row.campaign_status !== "active") {
    await env.DB.prepare(`
      UPDATE task_submissions
      SET status = 'rejected', admin_note = 'Campaign no longer active', reviewed_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'pending'
    `).bind(submissionId).run();
    if (adminChatId) await send(env, adminChatId, `⚠️ Submission #${submissionId} rejected automatically — campaign is not active.`);
    return { ok: false, code: "campaign_inactive" };
  }

  const claim = await env.DB.prepare(`
    UPDATE task_submissions SET status = 'credited', reviewed_at = CURRENT_TIMESTAMP
    WHERE id = ? AND status = 'pending'
  `).bind(submissionId).run();

  if (!claim.meta || claim.meta.changes !== 1) return { ok: false, code: "already_reviewed" };

  const uid = String(row.telegram_id);
  const reward = Number(row.reward);

  const spend = await env.DB.prepare(`
    UPDATE campaign_reserves SET spent = spent + ?
    WHERE campaign_id = ? AND status = 'active' AND spent + ? <= reserved
  `).bind(reward, row.campaign_id, reward).run();

  if (!spend.meta || spend.meta.changes !== 1) {
    await env.DB.prepare(`
      UPDATE task_submissions
      SET status = 'rejected', admin_note = 'Campaign funds exhausted', reviewed_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).bind(submissionId).run();
    if (adminChatId) await send(env, adminChatId, `⚠️ Submission #${submissionId} rejected — campaign funds exhausted.`);
    return { ok: false, code: "no_funds" };
  }

  const after = await env.DB.prepare(`
    SELECT reserved, spent FROM campaign_reserves WHERE campaign_id = ?
  `).bind(row.campaign_id).first();
  const finished = after && after.spent >= after.reserved;

  const steps = [
    env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(uid),
    env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(reward, uid),
    env.DB.prepare(`
      UPDATE balances SET reserved = reserved - ? WHERE telegram_id = ?
    `).bind(reward, String(row.advertiser_id)),
    env.DB.prepare(`
      INSERT INTO ledger (telegram_id, amount, description, created_at)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    `).bind(uid, reward, "Task reward: " + row.title),
    env.DB.prepare(`
      UPDATE referrals SET reward_status = 'qualified', qualified_at = CURRENT_TIMESTAMP
      WHERE referred_id = ? AND reward_status = 'pending'
    `).bind(uid)
  ];

  if (finished) {
    steps.push(
      env.DB.prepare(`UPDATE campaign_reserves SET status = 'completed' WHERE campaign_id = ?`).bind(row.campaign_id),
      env.DB.prepare(`UPDATE campaigns SET status = 'completed' WHERE id = ?`).bind(row.campaign_id),
      env.DB.prepare(`UPDATE tasks SET status = 'completed' WHERE campaign_id = ?`).bind(row.campaign_id)
    );
  }

  await env.DB.batch(steps);

  await send(
    env,
    uid,
    `✅ Your proof for task #${row.task_id} was approved.\n+${reward.toLocaleString()} DRAGON credited to your balance.`
  );

  if (adminChatId) {
    await send(env, adminChatId, `✅ Submission #${submissionId} approved. +${reward.toLocaleString()} DRAGON to user ${uid}.`);
  }

  return { ok: true, reward, userId: uid };
}

async function rejectSubmission(env, submissionId, reason, { adminChatId = null } = {}) {
  const claim = await env.DB.prepare(`
    UPDATE task_submissions
    SET status = 'rejected', admin_note = ?, reviewed_at = CURRENT_TIMESTAMP
    WHERE id = ? AND status = 'pending'
  `).bind(reason, submissionId).run();

  if (!claim.meta || claim.meta.changes !== 1) {
    if (adminChatId) await send(env, adminChatId, `Submission #${submissionId} was already reviewed.`);
    return { ok: false, code: "already_reviewed" };
  }

  const row = await env.DB.prepare(`
    SELECT telegram_id, task_id FROM task_submissions WHERE id = ?
  `).bind(submissionId).first();

  if (row) {
    await send(
      env,
      String(row.telegram_id),
      `❌ Your submission for task #${row.task_id} was rejected.\n\n<b>Reason:</b> ${esc(reason)}\n\nNo reward was paid.`
    );
  }

  if (adminChatId) {
    await send(env, adminChatId, `❌ Submission #${submissionId} rejected.`);
  }

  return { ok: true };
}

// Runs on the hourly cron. Auto-approves anything past its 12-hour review_due_at
// that the admin has not already rejected. Users are notified; admin is not spammed.
export async function sweepExpiredSubmissions(env) {
  const now = Math.floor(Date.now() / 1000);
  const rows = await env.DB.prepare(`
    SELECT id FROM task_submissions
    WHERE status = 'pending' AND review_due_at <= ?
    ORDER BY id ASC
    LIMIT 50
  `).bind(now).all();

  let approved = 0;
  for (const r of rows.results || []) {
    try {
      const res = await approveSubmission(env, r.id);
      if (res.ok) approved++;
    } catch (err) {
      console.log("SWEEP APPROVE FAILED", r.id, String(err));
    }
  }
  if (approved) console.log("SWEEP AUTO-APPROVED", approved);
}

// ---------- Reports: pause / dismiss ----------

async function pauseTaskFromReport(env, chatId, reportId) {
  const report = await env.DB.prepare(`
    SELECT r.id, r.task_id, r.reporter_id,
           t.campaign_id, t.title, c.advertiser_id
    FROM task_reports r
    JOIN tasks t ON t.id = r.task_id
    JOIN campaigns c ON c.id = t.campaign_id
    WHERE r.id = ? AND r.status = 'open'
  `).bind(reportId).first();

  if (!report) return send(env, chatId, "Report not found or already resolved.");

  await env.DB.batch([
    env.DB.prepare(`UPDATE tasks SET status = 'paused' WHERE id = ?`).bind(report.task_id),
    env.DB.prepare(`UPDATE campaigns SET status = 'paused' WHERE id = ? AND status = 'active'`).bind(report.campaign_id),
    env.DB.prepare(`UPDATE task_reports SET status = 'resolved' WHERE id = ?`).bind(report.id)
  ]);

  await writeAudit(env, OWNER_ID, "report_pause_task", report.task_id, "active", "paused", "Report #" + report.id);

  if (report.advertiser_id) {
    await send(
      env,
      String(report.advertiser_id),
      `⚠️ Your campaign #${report.campaign_id} has been paused for a compliance review.\n\nContact support for details.`
    );
  }

  return send(
    env,
    chatId,
    `🚫 Task #${report.task_id} and campaign #${report.campaign_id} paused. Advertiser notified.`
  );
}

async function dismissReport(env, chatId, reportId) {
  const r = await env.DB.prepare(`
    UPDATE task_reports SET status = 'resolved' WHERE id = ? AND status = 'open'
  `).bind(reportId).run();

  if (!r.meta || r.meta.changes !== 1) {
    return send(env, chatId, "Report not found or already resolved.");
  }

  await writeAudit(env, OWNER_ID, "report_dismiss", reportId, "open", "resolved", "Dismissed by owner");

  return send(env, chatId, `🗑 Report #${reportId} dismissed.`);
}

// ---------- Bot-side queues ----------

async function showPendingSubmissions(env, chatId) {
  const rows = await env.DB.prepare(`
    SELECT id, task_id, telegram_id, proof_file_id, submitted_at, review_due_at
    FROM task_submissions
    WHERE status = 'pending'
    ORDER BY id ASC
    LIMIT 10
  `).all();

  const list = rows.results || [];
  if (!list.length) return send(env, chatId, "✅ No pending submissions.");

  for (const s of list) {
    const now = Math.floor(Date.now() / 1000);
    const dueIn = Math.max(0, Number(s.review_due_at) - now);
    const h = Math.floor(dueIn / 3600);
    const m = Math.floor((dueIn % 3600) / 60);

    await tgCall(env, "sendPhoto", {
      chat_id: chatId,
      photo: s.proof_file_id,
      caption: `📥 Submission #${s.id}\nTask #${s.task_id} · User ${s.telegram_id}\nAuto-credit in ${h}h ${m}m if not rejected.`
    });

    await send(env, chatId, "Approve or reject?", {
      inline_keyboard: [[
        { text: "✅ Approve", callback_data: `adm_verify_approve_${s.id}` },
        { text: "❌ Reject", callback_data: `adm_verify_reject_${s.id}` }
      ]]
    });
  }
}

async function showOpenReports(env, chatId) {
  const rows = await env.DB.prepare(`
    SELECT r.id, r.task_id, r.reporter_id, r.reason, r.created_at, t.title
    FROM task_reports r
    JOIN tasks t ON t.id = r.task_id
    WHERE r.status = 'open'
    ORDER BY r.id ASC
    LIMIT 20
  `).all();

  const list = rows.results || [];
  if (!list.length) return send(env, chatId, "✅ No open reports.");

  for (const r of list) {
    await send(
      env,
      chatId,
      `🚩 <b>Report #${r.id}</b>\nTask #${r.task_id} · ${esc(r.title)}\nReporter: <code>${r.reporter_id}</code>\nFiled: ${r.created_at}\n\n${esc(r.reason || "(no reason given)")}`,
      {
        inline_keyboard: [
          [{ text: "🚫 Pause Task & Campaign", callback_data: `adm_report_pause_${r.id}` }],
          [{ text: "🗑 Dismiss Report", callback_data: `adm_report_dismiss_${r.id}` }]
        ]
      }
    );
  }
}

// ---------- Owner commands (messages) ----------
// Returns true if handled, false otherwise. index.js must check the return value.

export async function handleAdminMessage(env, message) {
  const fromId = String(message.from.id);
  if (fromId !== OWNER_ID) return false;

  const chatId = message.chat.id;
  const text = (message.text || "").trim();

  // A reject reason is pending for this admin — capture it now.
  const rejectDraft = await env.DB.prepare(`
    SELECT submission_id FROM admin_reject_drafts WHERE telegram_id = ?
  `).bind(OWNER_ID).first();

  if (rejectDraft) {
    if (text === "/cancel") {
      await env.DB.prepare(`DELETE FROM admin_reject_drafts WHERE telegram_id = ?`).bind(OWNER_ID).run();
      await send(env, chatId, "Rejection cancelled.");
      return true;
    }

    await env.DB.prepare(`DELETE FROM admin_reject_drafts WHERE telegram_id = ?`).bind(OWNER_ID).run();

    if (text.length < 3) {
      await send(env, chatId, "❌ Reason too short. Submission left pending. Try again from /pending.");
      return true;
    }

    await rejectSubmission(env, rejectDraft.submission_id, text, { adminChatId: chatId });
    return true;
  }

  if (text === "/admin") {
    await send(
      env,
      chatId,
      "🛡 <b>DRAGON ADMIN CONTROL CENTER</b>\n\n" +
      "<b>Commands:</b>\n" +
      "/admin — open panel\n" +
      "/pending — review task proofs\n" +
      "/reports — open task reports\n" +
      "/sweep — run auto-approve sweep\n" +
      "/cancel — abort current prompt",
      {
        inline_keyboard: [[
          { text: "🛡 Open Admin Panel", web_app: { url: `${env.PUBLIC_BASE_URL}/admin.html` } }
        ]]
      }
    );
    return true;
  }

  if (text === "/pending") {
    await showPendingSubmissions(env, chatId);
    return true;
  }

  if (text === "/reports") {
    await showOpenReports(env, chatId);
    return true;
  }

  if (text === "/sweep") {
    await send(env, chatId, "⏳ Running sweep...");
    await sweepExpiredSubmissions(env);
    await send(env, chatId, "✅ Sweep complete.");
    return true;
  }

  return false;
}

// ---------- Owner commands (callbacks) ----------
// Returns true if handled. index.js must check the return value.

export async function handleAdminCallback(env, chatId, user, data) {
  if (String(user.id) !== OWNER_ID) return false;

  if (data.startsWith("adm_verify_open_")) {
    const taskId = Number(data.replace("adm_verify_open_", ""));
    await showPendingSubmissions(env, chatId); // show full queue; simple and safe
    return true;
  }

  if (data.startsWith("adm_verify_approve_")) {
    const id = Number(data.replace("adm_verify_approve_", ""));
    await approveSubmission(env, id, { adminChatId: chatId });
    return true;
  }

  if (data.startsWith("adm_verify_reject_")) {
    const id = Number(data.replace("adm_verify_reject_", ""));
    await env.DB.prepare(`
      INSERT OR REPLACE INTO admin_reject_drafts (telegram_id, submission_id) VALUES (?, ?)
    `).bind(OWNER_ID, id).run();
    await send(
      env,
      chatId,
      `Send the rejection reason for submission #${id}. It will be shown to the user.\n\nOr send /cancel to abort.`
    );
    return true;
  }

  if (data.startsWith("adm_report_pause_")) {
    await pauseTaskFromReport(env, chatId, Number(data.replace("adm_report_pause_", "")));
    return true;
  }

  if (data.startsWith("adm_report_dismiss_")) {
    await dismissReport(env, chatId, Number(data.replace("adm_report_dismiss_", "")));
    return true;
  }

  return false;
}

// ---------- Web API handlers ----------

async function overview(env) {
  return Response.json({
    totalUsers: await scalar(env, "SELECT COUNT(*) FROM users"),
    activeUsers: await scalar(env, "SELECT COUNT(*) FROM users WHERE status = 'active'"),
    suspendedUsers: await scalar(env, "SELECT COUNT(*) FROM users WHERE status = 'suspended'"),
    dragonCredited: await scalar(env, "SELECT COALESCE(SUM(amount), 0) FROM ledger WHERE amount > 0"),
    dragonDebited: await scalar(env, "SELECT COALESCE(-SUM(amount), 0) FROM ledger WHERE amount < 0"),
    dragonAvailable: await scalar(env, "SELECT COALESCE(SUM(available), 0) FROM balances"),
    activeCampaigns: await scalar(env, "SELECT COUNT(*) FROM campaigns WHERE status = 'active'"),
    pendingCampaigns: await scalar(env, "SELECT COUNT(*) FROM campaigns WHERE status = 'pending_validation'"),
    adCompletions: await scalar(env, "SELECT COUNT(*) FROM ad_events WHERE status IN ('test_rewarded', 'rewarded')"),
    referrals: await scalar(env, "SELECT COUNT(*) FROM referrals"),
    pendingSubmissions: await scalar(env, "SELECT COUNT(*) FROM task_submissions WHERE status = 'pending'"),
    openReports: await scalar(env, "SELECT COUNT(*) FROM task_reports WHERE status = 'open'")
  });
}

async function searchUsers(env, q) {
  const term = q.trim().replace(/^@/, "");
  const rows = await env.DB.prepare(`
    SELECT telegram_id, username, first_name, joined_at, status
    FROM users
    WHERE telegram_id LIKE ? OR username LIKE ?
    ORDER BY joined_at DESC
    LIMIT 20
  `).bind(`%${term}%`, `%${term}%`).all();

  return Response.json({ results: rows.results || [] });
}

async function userDetail(env, id) {
  const userId = String(id);

  const user = await env.DB.prepare(`
    SELECT telegram_id, username, first_name, joined_at, status
    FROM users WHERE telegram_id = ?
  `).bind(userId).first();

  if (!user) return Response.json({ error: "User not found" }, { status: 404 });

  const balance = await env.DB.prepare(`
    SELECT available, test_credits FROM balances WHERE telegram_id = ?
  `).bind(userId).first();

  const ledger = await env.DB.prepare(`
    SELECT amount, description, created_at
    FROM ledger WHERE telegram_id = ?
    ORDER BY id DESC LIMIT 20
  `).bind(userId).all();

  const referrals = await env.DB.prepare(`
    SELECT referred_id, created_at
    FROM referrals WHERE referrer_id = ?
    ORDER BY created_at DESC LIMIT 20
  `).bind(userId).all();

  return Response.json({
    user,
    balance: balance || { available: 0, test_credits: 0 },
    ledger: ledger.results || [],
    referrals: referrals.results || []
  });
}

async function setStatus(request, env, adminId) {
  const body = await request.json();
  const id = String(body.id || "");
  const reason = String(body.reason || "").trim();
  const next = body.action === "reactivate" ? "active" : body.action === "suspend" ? "suspended" : null;

  if (!id || !next) return bad("Invalid request.");
  if (reason.length < 5) return bad("Reason must be at least 5 characters.");
  if (id === OWNER_ID) return bad("The owner account cannot be suspended.");

  const current = await env.DB.prepare(`
    SELECT status FROM users WHERE telegram_id = ?
  `).bind(id).first();

  if (!current) return Response.json({ error: "User not found" }, { status: 404 });

  await env.DB.prepare(`
    UPDATE users SET status = ? WHERE telegram_id = ?
  `).bind(next, id).run();

  await writeAudit(env, adminId, body.action, id, current.status, next, reason);

  return Response.json({ ok: true, status: next });
}

async function adjustBalance(request, env, adminId) {
  const body = await request.json();
  const id = String(body.id || "").trim();
  const amount = Number(body.amount);
  const reason = String(body.reason || "").trim();
  const direction = body.direction === "debit" ? "debit" : "credit";

  if (!/^\d{5,15}$/.test(id)) return bad("Enter a valid Telegram ID.");
  if (!Number.isSafeInteger(amount) || amount <= 0) return bad("Amount must be a whole number above 0.");
  if (reason.length < 5) return bad("Reason must be at least 5 characters.");

  const user = await env.DB.prepare(`
    SELECT telegram_id FROM users WHERE telegram_id = ?
  `).bind(id).first();

  if (!user) return Response.json({ error: "User not found" }, { status: 404 });

  await env.DB.prepare(`
    INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)
  `).bind(id).run();

  const before = await env.DB.prepare(`
    SELECT available FROM balances WHERE telegram_id = ?
  `).bind(id).first();

  const previous = Number(before?.available || 0);
  const delta = direction === "debit" ? -amount : amount;
  const next = previous + delta;

  if (next < 0) return bad("This debit would make the balance negative.");

  const update = await env.DB.prepare(`
    UPDATE balances SET available = available + ?
    WHERE telegram_id = ? AND available + ? >= 0
  `).bind(delta, id, delta).run();

  if (!update.meta || update.meta.changes !== 1) {
    return bad("The balance changed during this request. Please try again.");
  }

  await env.DB.prepare(`
    INSERT INTO ledger (telegram_id, amount, description, created_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
  `).bind(id, delta, `Admin ${direction}: ${reason}`).run();

  await writeAudit(env, adminId, `balance_${direction}`, id, previous, next, reason);

  return Response.json({ ok: true, previous, new: next });
}

async function listCampaigns(env) {
  const rows = await env.DB.prepare(`
    SELECT id, advertiser_id, campaign_type, destination, quantity, total_cost, status, created_at
    FROM campaigns ORDER BY id DESC LIMIT 50
  `).all();

  return Response.json({ results: rows.results || [] });
}

async function listAudit(env) {
  const rows = await env.DB.prepare(`
    SELECT admin_id, action, target, previous_value, new_value, reason, created_at
    FROM admin_audit_logs ORDER BY id DESC LIMIT 50
  `).all();

  return Response.json({ results: rows.results || [] });
}

async function listSubmissions(env, status) {
  const where = status === "all" ? "" : "WHERE s.status = ?";
  const binds = status === "all" ? [] : [status];

  const stmt = env.DB.prepare(`
    SELECT s.id, s.task_id, s.telegram_id, s.status, s.admin_note,
           s.proof_file_id, s.submitted_at, s.review_due_at, s.reviewed_at,
           t.title, t.reward
    FROM task_submissions s
    JOIN tasks t ON t.id = s.task_id
    ${where}
    ORDER BY s.id DESC LIMIT 100
  `);
  const rows = await (binds.length ? stmt.bind(...binds) : stmt).all();
  return Response.json({ results: rows.results || [] });
}

async function listReports(env, status) {
  const s = status || "open";
  const rows = await env.DB.prepare(`
    SELECT r.id, r.task_id, r.reporter_id, r.reason, r.status, r.created_at,
           t.title, t.campaign_id
    FROM task_reports r
    JOIN tasks t ON t.id = r.task_id
    WHERE r.status = ?
    ORDER BY r.id DESC LIMIT 100
  `).bind(s).all();
  return Response.json({ results: rows.results || [] });
}

// ---------- Router ----------

export async function handleAdminApi(request, env) {
  const auth = await requireOwner(request, env);
  if (auth.response) return auth.response;

  const adminId = String(auth.user.id);
  const url = new URL(request.url);
  const path = url.pathname;

  try {
    if (path === "/admin-api/overview" && request.method === "GET") return overview(env);
    if (path === "/admin-api/users" && request.method === "GET") {
      return searchUsers(env, url.searchParams.get("q") || "");
    }
    if (path === "/admin-api/user" && request.method === "GET") {
      return userDetail(env, url.searchParams.get("id") || "");
    }
    if (path === "/admin-api/status" && request.method === "POST") {
      return setStatus(request, env, adminId);
    }
    if (path === "/admin-api/adjust" && request.method === "POST") {
      return adjustBalance(request, env, adminId);
    }
    if (path === "/admin-api/campaigns" && request.method === "GET") return listCampaigns(env);
    if (path === "/admin-api/audit" && request.method === "GET") return listAudit(env);

    // ---- New endpoints for the 12-hour review + reports queue ----
    if (path === "/admin-api/submissions" && request.method === "GET") {
      return listSubmissions(env, url.searchParams.get("status") || "pending");
    }
    if (path === "/admin-api/submissions/approve" && request.method === "POST") {
      const body = await request.json();
      const id = Number(body.id);
      if (!id) return bad("Invalid submission id.");
      const result = await approveSubmission(env, id);
      await writeAudit(env, adminId, "submission_approve", id, "pending", result.ok ? "credited" : result.code, "");
      return Response.json({ ok: result.ok, ...result });
    }
    if (path === "/admin-api/submissions/reject" && request.method === "POST") {
      const body = await request.json();
      const id = Number(body.id);
      const reason = String(body.reason || "").trim();
      if (!id || reason.length < 3) return bad("Invalid id or reason.");
      const result = await rejectSubmission(env, id, reason);
      await writeAudit(env, adminId, "submission_reject", id, "pending", "rejected", reason);
      return Response.json({ ok: result.ok, ...result });
    }
    if (path === "/admin-api/reports" && request.method === "GET") {
      return listReports(env, url.searchParams.get("status") || "open");
    }
    if (path === "/admin-api/reports/pause" && request.method === "POST") {
      const body = await request.json();
      const id = Number(body.id);
      if (!id) return bad("Invalid report id.");
      await pauseTaskFromReport(env, OWNER_ID, id);
      return Response.json({ ok: true });
    }
    if (path === "/admin-api/reports/dismiss" && request.method === "POST") {
      const body = await request.json();
      const id = Number(body.id);
      if (!id) return bad("Invalid report id.");
      await dismissReport(env, OWNER_ID, id);
      return Response.json({ ok: true });
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  } catch (err) {
    console.log("ADMIN API ERROR", String(err && err.stack ? err.stack : err));
    return Response.json({ error: "Server error. Check the Worker logs." }, { status: 500 });
  }
}
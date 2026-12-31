// orders.js - Admin panel: orders fulfilment and chat invite links
const OWNER_ID = "8323896060";
const bad = m => Response.json({ error: m }, { status: 400 });

async function tg(env, method, data) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
  });
  return r.json();
}

async function setup(env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS banned_users (telegram_id TEXT PRIMARY KEY, reason TEXT, created_at TEXT)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS hidden_proofs (submission_id INTEGER PRIMARY KEY)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS completion_notices (campaign_id INTEGER PRIMARY KEY)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS invite_links (chat_id TEXT PRIMARY KEY, title TEXT, link TEXT NOT NULL, created_at TEXT)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS order_links (campaign_id INTEGER PRIMARY KEY, chat_id TEXT, link TEXT)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS order_joins (campaign_id INTEGER, user_id TEXT, PRIMARY KEY (campaign_id, user_id))`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS admin_deliveries (id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id INTEGER, quantity INTEGER, amount INTEGER, note TEXT, created_at TEXT)`)
  ]);
}

// Telegram only sends chat_member updates when the webhook asks for them
async function enableJoinTracking(env) {
  const info = await tg(env, "getWebhookInfo", {});
  const url = info.result?.url;
  if (!url || !env.WEBHOOK_SECRET) return false;
  const allowed = info.result.allowed_updates || [];
  if (allowed.includes("chat_member")) return true;
  const r = await tg(env, "setWebhook", {
    url, secret_token: env.WEBHOOK_SECRET,
    allowed_updates: ["message", "callback_query", "message_reaction", "my_chat_member", "chat_member"]
  });
  return r.ok;
}

export async function recordOrderJoin(env, update) {
  const name = update.invite_link?.name || "";
  const status = update.new_chat_member?.status;
  if (!name.startsWith("order-") || status !== "member") return;
  if (!["left", "kicked"].includes(update.old_chat_member?.status)) return;
  await setup(env);
  const campaignId = Number(name.slice(6));
  const row = await env.DB.prepare(`SELECT chat_id FROM order_links WHERE campaign_id = ?`).bind(campaignId).first();
  if (!row || row.chat_id !== String(update.chat.id)) return;
  await env.DB.prepare(`INSERT OR IGNORE INTO order_joins (campaign_id, user_id) VALUES (?, ?)`)
    .bind(campaignId, String(update.new_chat_member.user.id)).run();
}

// Joiners who were already paid through an in-bot task are not counted again
async function verifiedJoins(env, campaignId) {
  const row = await env.DB.prepare(`
    SELECT COUNT(*) AS n FROM order_joins j WHERE j.campaign_id = ?
    AND NOT EXISTS (SELECT 1 FROM task_claims c JOIN tasks t ON t.id = c.task_id
                    WHERE t.campaign_id = j.campaign_id AND c.telegram_id = j.user_id)
  `).bind(campaignId).first();
  return Number(row?.n || 0);
}

async function adminDelivered(env, campaignId) {
  const row = await env.DB.prepare(`SELECT COALESCE(SUM(quantity), 0) AS n FROM admin_deliveries WHERE campaign_id = ?`).bind(campaignId).first();
  return Number(row?.n || 0);
}

async function getOrder(env, id) {
  return env.DB.prepare(`
    SELECT c.id, c.advertiser_id, c.campaign_type, c.destination, c.quantity, c.unit_price, c.status,
           r.reserved, r.spent, u.username, u.first_name
    FROM campaigns c JOIN campaign_reserves r ON r.campaign_id = c.id
    LEFT JOIN users u ON u.telegram_id = c.advertiser_id
    WHERE c.id = ?
  `).bind(id).first();
}

// Dates from the panel are only used when they look like YYYY-MM-DD
function dateRange(params) {
  const ok = d => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
  const from = params.get("from"), to = params.get("to");
  return ok(from) && ok(to) ? { from, to } : null;
}

async function listProofs(env, status) {
  // Only proofs that need the admin: submitted by the advertiser, or escalated
  const where = status === "escalated" ? "s.status = 'escalated'"
    : status === "pending_admin" ? "s.status = 'pending_admin'" : "s.status IN ('pending_admin', 'escalated')";
  const rows = await env.DB.prepare(`
    SELECT s.id, s.task_id, s.telegram_id, s.status, s.proof_file_id, t.title, t.reward,
           c.advertiser_id, p.instructions, p.reference_screenshots
    FROM task_submissions s JOIN tasks t ON t.id = s.task_id JOIN campaigns c ON c.id = t.campaign_id
    LEFT JOIN task_proofs p ON p.task_id = s.task_id
    WHERE ${where} AND s.id NOT IN (SELECT submission_id FROM hidden_proofs)
    ORDER BY s.id DESC LIMIT 30
  `).all();
  return Response.json({ results: rows.results || [] });
}

// Screenshots were sent to the main bot, so they are read with its token
async function proofFile(env, fileId) {
  const f = await tg(env, "getFile", { file_id: fileId });
  if (!f.ok) return bad("File not found.");
  const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`);
  if (!r.ok) return bad("Could not download the file.");
  return new Response(r.body, { headers: { "Content-Type": "image/jpeg" } });
}

// Removes a finished proof from the panel. The record stays, so it cannot be paid twice
async function deleteProof(env, id) {
  const s = await env.DB.prepare(`SELECT status FROM task_submissions WHERE id = ?`).bind(id).first();
  if (!s || !["credited", "rejected"].includes(s.status)) return bad("Only paid or rejected proofs can be deleted.");
  await env.DB.prepare(`INSERT OR IGNORE INTO hidden_proofs (submission_id) VALUES (?)`).bind(id).run();
  return Response.json({ ok: true });
}

// Runs on the cron: tells each advertiser once when an order is fully delivered
export async function notifyCompleted(env) {
  await setup(env);
  const done = `FROM campaigns c JOIN campaign_reserves r ON r.campaign_id = c.id WHERE c.status = 'completed' AND r.spent >= r.reserved`;
  const started = await env.DB.prepare(`SELECT 1 FROM completion_notices WHERE campaign_id = 0`).first();
  if (!started) {
    // First run: orders finished before today's update are not announced
    await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO completion_notices (campaign_id) SELECT c.id ${done}`),
      env.DB.prepare(`INSERT OR IGNORE INTO completion_notices (campaign_id) VALUES (0)`)
    ]);
    return;
  }
  const rows = await env.DB.prepare(`SELECT c.id, c.advertiser_id, c.quantity ${done}
    AND c.id NOT IN (SELECT campaign_id FROM completion_notices) LIMIT 20`).all();
  for (const c of rows.results || []) {
    const claim = await env.DB.prepare(`INSERT OR IGNORE INTO completion_notices (campaign_id) VALUES (?)`).bind(c.id).run();
    if (claim.meta?.changes !== 1) continue;
    const manual = await adminDelivered(env, c.id);
    await tg(env, "sendMessage", {
      chat_id: c.advertiser_id,
      text: `✅ Your order #${c.id} is completed.\nTotal delivered: ${c.quantity}` + (manual ? ` (added by admin: ${manual})` : "")
    });
  }
}

async function setBan(env, id, ban, reason) {
  if (!id || id === OWNER_ID) return bad("This user cannot be banned.");
  if (!ban) {
    await env.DB.prepare(`DELETE FROM banned_users WHERE telegram_id = ?`).bind(id).run();
    return Response.json({ banned: false });
  }
  if (reason.length < 3) return bad("Enter a reason (min 3 characters).");
  await env.DB.prepare(`INSERT OR REPLACE INTO banned_users (telegram_id, reason, created_at) VALUES (?, ?, CURRENT_TIMESTAMP)`).bind(id, reason).run();
  await tg(env, "sendMessage", { chat_id: id, text: "⛔ You have been banned.\nReason: " + reason });
  return Response.json({ banned: true });
}

async function listOrders(env, days, range) {
  const since = days === 1 ? `date(c.created_at) = date('now')`
    : `c.created_at >= datetime('now', '-${days === 7 ? 7 : 30} days')`;
  const rows = await env.DB.prepare(`
    SELECT c.id FROM campaigns c WHERE c.status IN ('active','paused')
    AND ${range ? `date(c.created_at) BETWEEN '${range.from}' AND '${range.to}' AND c.created_at >= datetime('now', '-30 days')` : since}
    ORDER BY c.id DESC LIMIT 60
  `).all();
  const results = [];
  for (const r of rows.results || []) {
    const o = await getOrder(env, r.id);
    if (!o || !o.unit_price) continue;
    results.push({
      ...o,
      delivered: Math.floor(o.spent / o.unit_price),
      remaining: Math.floor((o.reserved - o.spent) / o.unit_price),
      joins: ["channel", "group"].includes(o.campaign_type) ? await verifiedJoins(env, o.id) : null
    });
  }
  return Response.json({ results });
}

async function makeOrderLink(env, id) {
  const o = await getOrder(env, id);
  if (!o || !["channel", "group"].includes(o.campaign_type)) return bad("Only group and channel orders have invite links.");
  const old = await env.DB.prepare(`SELECT link FROM order_links WHERE campaign_id = ?`).bind(o.id).first();
  if (old) return Response.json({ link: old.link });
  const username = String(o.destination).match(/t\.me\/([A-Za-z0-9_]+)/)?.[1];
  const chat = await tg(env, "getChat", { chat_id: "@" + username });
  if (!chat.ok) return bad("Chat not found.");
  if (!(await enableJoinTracking(env))) return bad("Could not turn on join tracking. Check WEBHOOK_SECRET.");
  const made = await tg(env, "createChatInviteLink", { chat_id: chat.result.id, name: "order-" + o.id });
  if (!made.ok) return bad(made.description);
  await env.DB.prepare(`INSERT INTO order_links (campaign_id, chat_id, link) VALUES (?, ?, ?)`)
    .bind(o.id, String(chat.result.id), made.result.invite_link).run();
  return Response.json({ link: made.result.invite_link });
}

async function stats(env, days, dates) {
  const one = async sql => Number((await env.DB.prepare(sql).first())?.n || 0);
  const range = col => dates ? `date(${col}) BETWEEN '${dates.from}' AND '${dates.to}'`
    : days === 1 ? `date(${col}) = date('now')`
    : days ? `${col} >= datetime('now', '-${days === 7 ? 7 : 30} days')` : `1 = 1`;
  const sum = where => one(`SELECT COALESCE(SUM(amount), 0) AS n FROM ledger WHERE ${range('created_at')} AND ${where}`);
  const top = await env.DB.prepare(`
    SELECT l.telegram_id, u.first_name, u.username, SUM(l.amount) AS earned
    FROM ledger l LEFT JOIN users u ON u.telegram_id = l.telegram_id
    WHERE ${range('l.created_at')} AND l.amount > 0 AND l.description LIKE '%reward%'
    GROUP BY l.telegram_id ORDER BY earned DESC LIMIT 10
  `).all();
  return Response.json({
    groups: [
      ["👥 Users", [
        ["Total users", await one(`SELECT COUNT(*) AS n FROM users`)],
        ["New users", await one(`SELECT COUNT(*) AS n FROM users WHERE ${range('joined_at')}`)],
        ["Referrals", await one(`SELECT COUNT(*) AS n FROM referrals WHERE ${range('created_at')}`)],
        ["Qualified referrals (all time)", await one(`SELECT COUNT(*) AS n FROM referrals WHERE reward_status IN ('qualified','paid')`)]
      ]],
      ["📦 Tasks and orders", [
        ["Active tasks", await one(`SELECT COUNT(*) AS n FROM tasks WHERE status = 'active'`)],
        ["Active orders", await one(`SELECT COUNT(*) AS n FROM campaigns WHERE status = 'active'`)],
        ["Completed orders", await one(`SELECT COUNT(*) AS n FROM campaigns WHERE status = 'completed' AND ${range('created_at')}`)]
      ]],
      ["💰 DRAGON", [
        ["Earned by users", await sum(`amount > 0 AND description LIKE '%reward%'`)],
        ["Admin credit", await sum(`(description LIKE 'Admin credit%' OR description LIKE 'Admin bulk credit%')`)]
      ]],
      ["🛎 Waiting for you", [
        ["Pending proofs", await one(`SELECT COUNT(*) AS n FROM task_submissions WHERE status IN ('pending','pending_admin','escalated')`)],
        ["Open reports", await one(`SELECT COUNT(*) AS n FROM task_reports WHERE status = 'open'`)],
        ["Open tickets", await one(`SELECT COUNT(*) AS n FROM support_tickets WHERE status = 'open'`)]
      ]]
    ],
    top: top.results || []
  });
}

// Manual delivery: only unpaid joins through the order link, with no messages sent
async function addDelivery(env, id, quantity) {
  const o = await getOrder(env, id);
  if (!o || o.status !== "active" || !["channel", "group"].includes(o.campaign_type)) return bad("Only active group and channel orders.");
  if (!Number.isSafeInteger(quantity) || quantity <= 0) return bad("Enter a whole number above 0.");
  const free = (await verifiedJoins(env, o.id)) - (await adminDelivered(env, o.id));
  if (quantity > free) return bad(`Only ${Math.max(free, 0)} unpaid joins through this order's link.`);
  const amount = quantity * Number(o.unit_price);
  const spend = await env.DB.prepare(`UPDATE campaign_reserves SET spent = spent + ? WHERE campaign_id = ? AND status = 'active' AND spent + ? <= reserved`)
    .bind(amount, o.id, amount).run();
  if (spend.meta?.changes !== 1) return bad("That is more than the order has remaining.");

  const log = (user, value, text) => env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`).bind(user, value, text);
  const steps = [
    env.DB.prepare(`UPDATE balances SET reserved = reserved - ? WHERE telegram_id = ?`).bind(amount, String(o.advertiser_id)),
    env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(OWNER_ID),
    env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(amount, OWNER_ID),
    log(OWNER_ID, amount, `Admin delivery for order #${o.id}`),
    log(String(o.advertiser_id), 0, `Order #${o.id}: ${quantity} joins added by admin`),
    env.DB.prepare(`INSERT INTO admin_deliveries (campaign_id, quantity, amount, note, created_at) VALUES (?, ?, ?, 'order link joins', CURRENT_TIMESTAMP)`)
      .bind(o.id, quantity, amount)
  ];
  if (o.spent + amount >= o.reserved) steps.push(
    env.DB.prepare(`UPDATE campaign_reserves SET status = 'completed' WHERE campaign_id = ?`).bind(o.id),
    env.DB.prepare(`UPDATE campaigns SET status = 'completed' WHERE id = ?`).bind(o.id),
    env.DB.prepare(`UPDATE tasks SET status = 'completed' WHERE campaign_id = ?`).bind(o.id)
  );
  await env.DB.batch(steps);
  return Response.json({ ok: true });
}

async function listChats(env) {
  const rows = await env.DB.prepare(`SELECT chat_id FROM bot_chats ORDER BY chat_id LIMIT 30`).all();
  const results = [];
  for (const r of rows.results || []) {
    const chat = await tg(env, "getChat", { chat_id: r.chat_id });
    if (!chat.ok || chat.result.type === "private") continue;
    const link = await env.DB.prepare(`SELECT link, created_at FROM invite_links WHERE chat_id = ?`).bind(String(chat.result.id)).first();
    results.push({ chat_id: String(chat.result.id), title: chat.result.title, type: chat.result.type, link: link?.link || null, created_at: link?.created_at || null });
  }
  return Response.json({ results });
}

async function chatLink(env, chatId, revoke) {
  const old = await env.DB.prepare(`SELECT link FROM invite_links WHERE chat_id = ?`).bind(chatId).first();
  if (revoke) {
    if (!old) return bad("No active link.");
    const r = await tg(env, "revokeChatInviteLink", { chat_id: chatId, invite_link: old.link });
    if (!r.ok) return bad(r.description);
    await env.DB.prepare(`DELETE FROM invite_links WHERE chat_id = ?`).bind(chatId).run();
    return Response.json({ ok: true });
  }
  const chat = await tg(env, "getChat", { chat_id: chatId });
  if (!chat.ok) return bad("Chat not found.");
  const made = await tg(env, "createChatInviteLink", { chat_id: chatId, name: "DRAGON bot" });
  if (!made.ok) return bad(made.description);
  if (old) await tg(env, "revokeChatInviteLink", { chat_id: chatId, invite_link: old.link });
  await env.DB.prepare(`INSERT OR REPLACE INTO invite_links (chat_id, title, link, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`)
    .bind(chatId, chat.result.title || "", made.result.invite_link).run();
  return Response.json({ link: made.result.invite_link });
}

// Called from admin.js after the owner check
export async function handleOrdersApi(request, env, path) {
  await setup(env);
  if (path === "/admin-api/orders" && request.method === "GET") return listOrders(env, Number(new URL(request.url).searchParams.get("days")) || 30, dateRange(new URL(request.url).searchParams));
  if (path === "/admin-api/chats" && request.method === "GET") return listChats(env);
  if (path === "/admin-api/orders/stats" && request.method === "GET") return stats(env, Number(new URL(request.url).searchParams.get("days") ?? 1), dateRange(new URL(request.url).searchParams));
  if (path === "/admin-api/orders/ban" && request.method === "GET") {
    const row = await env.DB.prepare(`SELECT 1 FROM banned_users WHERE telegram_id = ?`).bind(new URL(request.url).searchParams.get("id") || "").first();
    return Response.json({ banned: !!row });
  }
  if (path === "/admin-api/orders/file" && request.method === "GET") return proofFile(env, new URL(request.url).searchParams.get("id") || "");
  if (path === "/admin-api/orders/proofs" && request.method === "GET") return listProofs(env, new URL(request.url).searchParams.get("status"));
  if (request.method !== "POST") return Response.json({ error: "Not found" }, { status: 404 });
  const body = await request.json();
  if (path === "/admin-api/orders/deliver") return addDelivery(env, Number(body.id), Number(body.quantity));
  if (path === "/admin-api/orders/proofs/delete") return deleteProof(env, Number(body.id));
  if (path === "/admin-api/orders/ban") return setBan(env, String(body.id || ""), !!body.ban, String(body.reason || "").trim());
  if (path === "/admin-api/orders/link") return makeOrderLink(env, Number(body.id));
  if (path === "/admin-api/chats/create") return chatLink(env, String(body.chat_id), false);
  if (path === "/admin-api/chats/revoke") return chatLink(env, String(body.chat_id), true);
  return Response.json({ error: "Not found" }, { status: 404 });
}

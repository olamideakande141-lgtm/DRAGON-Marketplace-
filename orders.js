// orders.js - Admin panel: orders fulfilment and chat invite links
const OWNER_ID = "8323896060";
const TYPES = ["channel", "group", "views"];
const bad = m => Response.json({ error: m }, { status: 400 });

async function tg(env, method, data) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
  });
  return r.json();
}

async function setup(env) {
  await env.DB.batch([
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

async function listOrders(env) {
  const rows = await env.DB.prepare(`
    SELECT c.id FROM campaigns c WHERE c.status = 'active' AND c.campaign_type IN ('channel','group','views','premium7','premium30')
    ORDER BY c.id DESC LIMIT 50
  `).all();
  const results = [];
  for (const r of rows.results || []) {
    const o = await getOrder(env, r.id);
    if (!o || !o.unit_price) continue;
    const link = await env.DB.prepare(`SELECT link FROM order_links WHERE campaign_id = ?`).bind(o.id).first();
    const delivered = Math.floor(o.spent / o.unit_price);
    results.push({
      ...o, delivered,
      remaining: Math.floor((o.reserved - o.spent) / o.unit_price),
      link: link?.link || null,
      joins: !["channel", "group"].includes(o.campaign_type) ? null : await verifiedJoins(env, o.id),
      byAdmin: await adminDelivered(env, o.id)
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

async function addDelivery(env, id, quantity, note) {
  const o = await getOrder(env, id);
  if (!o || o.status !== "active" || !TYPES.includes(o.campaign_type)) return bad("Order is not active.");
  if (!Number.isSafeInteger(quantity) || quantity <= 0) return bad("Enter a whole number above 0.");
  if (note.length < 3) return bad("Enter where these came from (min 3 characters).");
  if (o.campaign_type !== "views") {
    const free = (await verifiedJoins(env, o.id)) - (await adminDelivered(env, o.id));
    if (quantity > free) return bad(`Only ${Math.max(free, 0)} verified joins are unpaid on this order's link.`);
  }
  const amount = quantity * Number(o.unit_price);
  const spend = await env.DB.prepare(`UPDATE campaign_reserves SET spent = spent + ? WHERE campaign_id = ? AND status = 'active' AND spent + ? <= reserved`)
    .bind(amount, o.id, amount).run();
  if (!spend.meta || spend.meta.changes !== 1) return bad("That is more than the order has remaining.");

  const steps = [
    env.DB.prepare(`UPDATE balances SET reserved = reserved - ? WHERE telegram_id = ?`).bind(amount, String(o.advertiser_id)),
    env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(OWNER_ID),
    env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(amount, OWNER_ID),
    env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`)
      .bind(OWNER_ID, amount, `Admin delivery for order #${o.id}: ${note}`),
    env.DB.prepare(`INSERT INTO admin_deliveries (campaign_id, quantity, amount, note, created_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)`)
      .bind(o.id, quantity, amount, note)
  ];
  const finished = o.spent + amount >= o.reserved;
  if (finished) steps.push(
    env.DB.prepare(`UPDATE campaign_reserves SET status = 'completed' WHERE campaign_id = ?`).bind(o.id),
    env.DB.prepare(`UPDATE campaigns SET status = 'completed' WHERE id = ?`).bind(o.id),
    env.DB.prepare(`UPDATE tasks SET status = 'completed' WHERE campaign_id = ?`).bind(o.id)
  );
  await env.DB.batch(steps);
  const left = Math.floor((o.reserved - o.spent - amount) / o.unit_price);
  if (finished) {
    const total = Math.round(o.reserved / o.unit_price);
    const manual = await adminDelivered(env, o.id);
    await tg(env, "sendMessage", {
      chat_id: o.advertiser_id,
      text: `✅ Your order #${o.id} is completed.\nTotal: ${total} (added by admin: ${manual})`
    });
  }
  return Response.json({ ok: true, remaining: left });
}

async function stats(env) {
  const one = async sql => Number((await env.DB.prepare(sql).first())?.n || 0);
  const today = `date(created_at) = date('now')`;
  const sum = like => one(`SELECT COALESCE(SUM(amount), 0) AS n FROM ledger WHERE ${today} AND description LIKE '${like}'`);
  const top = await env.DB.prepare(`
    SELECT l.telegram_id, u.first_name, u.username, SUM(l.amount) AS earned
    FROM ledger l LEFT JOIN users u ON u.telegram_id = l.telegram_id
    WHERE date(l.created_at) = date('now') AND l.amount > 0 AND l.description LIKE '%reward%'
    GROUP BY l.telegram_id ORDER BY earned DESC LIMIT 10
  `).all();
  return Response.json({
    cards: [
      ["New users today", await one(`SELECT COUNT(*) AS n FROM users WHERE date(joined_at) = date('now')`)],
      ["Active tasks", await one(`SELECT COUNT(*) AS n FROM tasks WHERE status = 'active'`)],
      ["Active orders", await one(`SELECT COUNT(*) AS n FROM campaigns WHERE status = 'active'`)],
      ["Orders completed", await one(`SELECT COUNT(*) AS n FROM campaigns WHERE status = 'completed'`)],
      ["All referrals", await one(`SELECT COUNT(*) AS n FROM referrals`)],
      ["Referrals today", await one(`SELECT COUNT(*) AS n FROM referrals WHERE ${today}`)],
      ["Qualified referrals", await one(`SELECT COUNT(*) AS n FROM referrals WHERE reward_status IN ('qualified','paid')`)],
      ["Earned by users today", await one(`SELECT COALESCE(SUM(amount), 0) AS n FROM ledger WHERE ${today} AND amount > 0 AND description LIKE '%reward%'`)],
      ["Admin credit today", (await sum('Admin credit%')) + (await sum('Admin bulk credit%'))],
      ["Admin order income today", await sum('Admin delivery%')]
    ],
    top: top.results || []
  });
}

async function listChats(env) {
  const rows = await env.DB.prepare(`SELECT chat_id FROM bot_chats ORDER BY chat_id LIMIT 30`).all();
  const results = [];
  for (const r of rows.results || []) {
    const chat = await tg(env, "getChat", { chat_id: r.chat_id });
    if (!chat.ok || chat.result.type === "private") continue;
    const link = await env.DB.prepare(`SELECT link FROM invite_links WHERE chat_id = ?`).bind(String(chat.result.id)).first();
    results.push({ chat_id: String(chat.result.id), title: chat.result.title, type: chat.result.type, link: link?.link || null });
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
  if (path === "/admin-api/orders" && request.method === "GET") return listOrders(env);
  if (path === "/admin-api/chats" && request.method === "GET") return listChats(env);
  if (path === "/admin-api/orders/stats" && request.method === "GET") return stats(env);
  if (request.method !== "POST") return Response.json({ error: "Not found" }, { status: 404 });
  const body = await request.json();
  if (path === "/admin-api/orders/link") return makeOrderLink(env, Number(body.id));
  if (path === "/admin-api/orders/deliver") return addDelivery(env, Number(body.id), Number(body.quantity), String(body.note || "").trim());
  if (path === "/admin-api/chats/create") return chatLink(env, String(body.chat_id), false);
  if (path === "/admin-api/chats/revoke") return chatLink(env, String(body.chat_id), true);
  return Response.json({ error: "Not found" }, { status: 404 });
}

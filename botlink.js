// botlink.js - bot promotion: referral link step and the earner's task list
import { startProofUpload } from "./verify.js";

const INSTRUCTIONS = "Open it using the task button, then send a screenshot.";
const esc = v => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function tg(env, method, data) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
  });
  return r.json();
}

const send = (env, chatId, text, buttons) =>
  tg(env, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML", reply_markup: { inline_keyboard: buttons } });

export function askReferral(env, chatId, type) {
  const example = type === "miniapp" ? "https://t.me/YourBot/appname?startapp=123456789" : "https://t.me/YourBot?start=123456789";
  const name = type === "miniapp" ? "Mini App" : "bot";
  return send(env, chatId,
    `🔗 <b>Send your referral link for this ${name}</b>\n\nExample: <code>${example}</code>\n\nOr tap Skip to use the plain link.`,
    [[{ text: "⏭ Skip", callback_data: "promo_refskip" }], [{ text: "✖️ Cancel", callback_data: "promo_cancel" }]]);
}

export function skipReferral(env, chatId, user, draft) {
  return startProofUpload(env, chatId, user, { ...draft, description: INSTRUCTIONS });
}

export function saveReferral(env, chatId, user, draft, text) {
  const mini = draft.campaign_type === "miniapp";
  const plain = draft.destination.replace("https://t.me/", "");
  const link = String(text).trim().replace(/^(?:https?:\/\/)?t\.me\//i, "");
  const [path, query] = link.split("?");
  const param = mini ? /^startapp=[A-Za-z0-9_-]{1,512}$/ : /^start=[A-Za-z0-9_-]{1,64}$/;
  if (path.toLowerCase() !== plain.toLowerCase() || !param.test(query || "")) {
    const example = `https://t.me/${plain}?${mini ? "startapp" : "start"}=123`;
    return send(env, chatId, `❌ Send a referral link like <code>${example}</code>, or tap Skip.`,
      [[{ text: "⏭ Skip", callback_data: "promo_refskip" }], [{ text: "✖️ Cancel", callback_data: "promo_cancel" }]]);
  }
  return skipReferral(env, chatId, user, { ...draft, destination: `https://t.me/${path}?${query}` });
}

// Counts exactly what listBotTasks would show this user
export async function countBotTasks(env, user, kind) {
  const uid = String(user.id);
  const row = await env.DB.prepare(`
    SELECT COUNT(*) AS n
    FROM tasks t
    JOIN campaigns c ON c.id = t.campaign_id
    JOIN campaign_reserves r ON r.campaign_id = c.id
    JOIN task_proofs p ON p.task_id = t.id
    WHERE t.status = 'active' AND t.kind = ? AND c.status = 'active' AND r.status = 'active'
      AND r.spent + t.reward <= r.reserved AND c.advertiser_id != ?
      AND NOT EXISTS (SELECT 1 FROM task_submissions s WHERE s.task_id = t.id AND s.telegram_id = ?)
  `).bind(kind, uid, uid).first();
  return Number(row?.n || 0);
}

// Tasks this user can still do
function openTasks(env, kind, uid, extra, ...binds) {
  return env.DB.prepare(`
    SELECT t.id, t.title, t.reward, t.kind, t.chat_username, t.display_url, p.instructions, p.reference_screenshots
    FROM tasks t
    JOIN campaigns c ON c.id = t.campaign_id
    JOIN campaign_reserves r ON r.campaign_id = c.id
    JOIN task_proofs p ON p.task_id = t.id
    WHERE t.status = 'active' AND c.status = 'active' AND r.status = 'active'
      AND r.spent + t.reward <= r.reserved AND c.advertiser_id != ?
      AND NOT EXISTS (SELECT 1 FROM task_submissions s WHERE s.task_id = t.id AND s.telegram_id = ?)
      AND ${extra}
    ORDER BY t.id DESC LIMIT 20
  `).bind(uid, uid, ...binds);
}

// One message with a button for each task
export async function listBotTasks(env, chatId, user, kind = "bot_start") {
  const rows = await openTasks(env, kind, String(user.id), "t.kind = ?", kind).all();
  const list = rows.results || [];
  const back = [{ text: "⬅️ Back to Bots", callback_data: "earn_cat_bots" }];
  if (!list.length) return send(env, chatId, "No tasks available right now.", [back]);
  const title = kind === "miniapp_action" ? "📱 <b>Bots with Web App</b>" : "🤖 <b>Ordinary Bots</b>";
  return send(env, chatId, `${title}\n\nTap a task to open it.`,
    [...list.map(t => [{ text: `+${t.reward} · ${t.title}`, callback_data: `bot_open_${t.id}` }]), back]);
}

export async function showBotTask(env, chatId, user, taskId) {
  const t = await openTasks(env, null, String(user.id), "t.kind IN ('bot_start','miniapp_action') AND t.id = ?", Number(taskId)).first();
  if (!t) return send(env, chatId, "This task is no longer available.", [[{ text: "⬅️ Back to Bots", callback_data: "earn_cat_bots" }]]);

  const refs = JSON.parse(t.reference_screenshots || "[]");
  for (let i = 0; i < refs.length; i++) {
    await tg(env, "sendPhoto", { chat_id: chatId, photo: refs[i], caption: `Example ${i + 1} of ${refs.length}` });
  }
  const mini = t.kind === "miniapp_action";
  return send(env, chatId, `📋 <b>${esc(t.title)}</b>\nReward: ${t.reward} DRAGON\n\n${esc(t.instructions)}`, [
    [{ text: mini ? "🧩 Open Mini App" : "🚀 Start Bot", url: t.display_url || `https://t.me/${t.chat_username}` }],
    [{ text: "📸 Send Proof", callback_data: `proof_send_${t.id}` }],
    [{ text: "🚩 Report This Task", callback_data: `proof_report_${t.id}` }],
    [{ text: "⬅️ Back to list", callback_data: mini ? "earn_cat_bots_webapp" : "earn_cat_bots_ordinary" }]
  ]);
}

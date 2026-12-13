// ads.js
export const AD_REWARD = 100;

export async function startAdSession(env, telegramId, sessionId) {
  await env.DB.prepare(`
    INSERT INTO ad_events (session_id, telegram_id, provider, created_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
  `).bind(sessionId, String(telegramId), env.AD_PROVIDER || "adexium").run();
}

export async function markClientComplete(env, telegramId, sessionId) {
  const row = await env.DB.prepare(`
    SELECT * FROM ad_events WHERE session_id = ? AND telegram_id = ?
  `).bind(sessionId, String(telegramId)).first();
  if (!row) return { ok: false, reason: "unknown_session" };

  await env.DB.prepare(`
    UPDATE ad_events SET client_ok = 1 WHERE session_id = ?
  `).bind(sessionId).run();

  return finalizeIfBoth(env, sessionId);
}

export async function providerPostback(env, params) {
  if (!env.AD_POSTBACK_SECRET || params.secret !== env.AD_POSTBACK_SECRET) {
    return new Response("Forbidden", { status: 403 });
  }

  const sessionId = String(params.session_id || params.ymid || params.txid || "");
  const eventType = String(params.event_type || params.event || "complete").toLowerCase();

  if (!sessionId || eventType !== "complete") return new Response("OK");

  const row = await env.DB.prepare(`
    SELECT session_id FROM ad_events WHERE session_id = ?
  `).bind(sessionId).first();
  if (!row) return new Response("OK");

  await env.DB.prepare(`
    UPDATE ad_events SET provider_ok = 1 WHERE session_id = ?
  `).bind(sessionId).run();

  await finalizeIfBoth(env, sessionId);
  return new Response("OK");
}

async function finalizeIfBoth(env, sessionId) {
  const row = await env.DB.prepare(`
    SELECT client_ok, provider_ok, telegram_id, status
    FROM ad_events WHERE session_id = ?
  `).bind(sessionId).first();
  if (!row) return { ok: false };
  if (row.status !== "pending") return { ok: true, already: true };
  if (!row.client_ok || !row.provider_ok) return { ok: true, pending: true };

  const isTest = env.ADS_TEST_MODE === "true";
  const finalStatus = isTest ? "test_rewarded" : "rewarded";

  const claim = await env.DB.prepare(`
    UPDATE ad_events SET status = ?
    WHERE session_id = ? AND client_ok = 1 AND provider_ok = 1 AND status = 'pending'
  `).bind(finalStatus, sessionId).run();
  if (!claim.meta || claim.meta.changes !== 1) return { ok: true, pending: true };

  const uid = String(row.telegram_id);

  if (isTest) {
    await env.DB.prepare(`
      UPDATE balances SET test_credits = test_credits + ? WHERE telegram_id = ?
    `).bind(AD_REWARD, uid).run();
    return { ok: true, test: true, reward: AD_REWARD };
  }

  await env.DB.batch([
    env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(AD_REWARD, uid),
    env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`)
      .bind(uid, AD_REWARD, "Rewarded ad")
  ]);
  return { ok: true, rewarded: true, reward: AD_REWARD };
}
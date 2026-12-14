// ads.js
export const AD_REWARD = 100;

export async function startAdSession(env, telegramId, sessionId) {
  await env.DB.prepare(`
    INSERT INTO ad_events (session_id, telegram_id, provider, created_at)
    VALUES (?, ?, 'tonads', CURRENT_TIMESTAMP)
  `).bind(sessionId, String(telegramId)).run();
}

export async function markClientComplete(env, telegramId, sessionId) {
  const row = await env.DB.prepare(`
    SELECT * FROM ad_events WHERE session_id = ? AND telegram_id = ?
  `).bind(sessionId, String(telegramId)).first();
  
  if (!row) return { ok: false, reason: "unknown_session" };
  if (row.status === "rewarded" || row.status === "test_rewarded") return { ok: true, already: true };

  const isTest = env.ADS_TEST_MODE === "true";
  const finalStatus = isTest ? "test_rewarded" : "rewarded";

  const claim = await env.DB.prepare(`
    UPDATE ad_events SET status = ?, client_ok = 1 WHERE session_id = ? AND telegram_id = ?
  `).bind(finalStatus, sessionId, String(telegramId)).run();
  
  if (!claim.meta || claim.meta.changes !== 1) return { ok: true, already: true };

  const uid = String(telegramId);

  if (isTest) {
    await env.DB.prepare(`
      UPDATE balances SET test_credits = test_credits + ? WHERE telegram_id = ?
    `).bind(AD_REWARD, uid).run();
    return { ok: true, test: true, reward: AD_REWARD };
  }

  await env.DB.batch([
    env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(AD_REWARD, uid),
    env.DB.prepare(`INSERT INTO ledger (telegram_id, amount, description, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`)
      .bind(uid, AD_REWARD, "TON Ads reward")
  ]);
  return { ok: true, rewarded: true, reward: AD_REWARD };
}

export async function providerPostback(env, params) {
  // If TON Ads gives you a postback URL in the future, you can handle it here
  return new Response("OK");
}
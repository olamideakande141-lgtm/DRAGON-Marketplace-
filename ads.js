// ads.js
export const AD_REWARD = 100;
export const AD_COOLDOWN_SEC = 240; // 4 minutes

export async function getAdCooldown(env, telegramId) {
  const row = await env.DB.prepare(`
    SELECT CAST(strftime('%s', created_at) AS INTEGER) AS ts
    FROM ad_events
    WHERE telegram_id = ? AND status = 'rewarded'
    ORDER BY id DESC LIMIT 1
  `).bind(String(telegramId)).first();

  if (!row || !row.ts) return 0;
  const now = Math.floor(Date.now() / 1000);
  return Math.max(0, AD_COOLDOWN_SEC - (now - Number(row.ts)));
}

export async function startAdSession(env, telegramId, sessionId) {
  const uid = String(telegramId);

  const cooldownLeft = await getAdCooldown(env, uid);
  if (cooldownLeft > 0) {
    return {
      ok: false,
      cooldownLeft,
      error: "Cooldown active. Please wait before watching another ad."
    };
  }

  try {
    await env.DB.prepare(`
      INSERT INTO ad_events (session_id, telegram_id, provider, status, created_at)
      VALUES (?, ?, 'tonads', 'pending', CURRENT_TIMESTAMP)
    `).bind(sessionId, uid).run();
    return { ok: true };
  } catch {
    return { ok: false, error: "Duplicate session" };
  }
}

export async function markClientComplete(env, telegramId, sessionId) {
  const uid = String(telegramId);

  const row = await env.DB.prepare(`
    SELECT * FROM ad_events WHERE session_id = ? AND telegram_id = ?
  `).bind(sessionId, uid).first();

  if (!row) return { ok: false, reason: "unknown_session" };

  // Already credited (double click / retry)
  if (row.status === "rewarded") {
    const cooldownLeft = await getAdCooldown(env, uid);
    const bal = await env.DB.prepare(`SELECT available FROM balances WHERE telegram_id = ?`).bind(uid).first();
    return {
      ok: true,
      already: true,
      rewarded: true,
      reward: AD_REWARD,
      cooldownLeft,
      available: bal?.available || 0
    };
  }

  // Claim this session once. Reset created_at so cooldown starts from claim time.
  const claim = await env.DB.prepare(`
    UPDATE ad_events
    SET status = 'rewarded', client_ok = 1, provider_ok = 1, created_at = CURRENT_TIMESTAMP
    WHERE session_id = ? AND telegram_id = ? AND status != 'rewarded'
  `).bind(sessionId, uid).run();

  if (!claim.meta || claim.meta.changes !== 1) {
    const cooldownLeft = await getAdCooldown(env, uid);
    return { ok: true, already: true, rewarded: true, reward: AD_REWARD, cooldownLeft };
  }

  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO balances (telegram_id) VALUES (?)`).bind(uid),
    env.DB.prepare(`UPDATE balances SET available = available + ? WHERE telegram_id = ?`).bind(AD_REWARD, uid),
    env.DB.prepare(`
      INSERT INTO ledger (telegram_id, amount, description, created_at)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    `).bind(uid, AD_REWARD, "TON Ads reward")
  ]);

  const bal = await env.DB.prepare(`SELECT available FROM balances WHERE telegram_id = ?`).bind(uid).first();

  return {
    ok: true,
    rewarded: true,
    reward: AD_REWARD,
    cooldownLeft: AD_COOLDOWN_SEC,
    available: bal?.available || 0
  };
}

export async function providerPostback(env, params) {
  // Placeholder if TON Ads adds a server postback later
  return new Response("OK");
}
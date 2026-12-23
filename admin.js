export async function processAdminBroadcastQueue(env) {
  const job = await env.DB.prepare(`
    SELECT id, message_text, photo, status
    FROM admin_broadcast_jobs
    WHERE status IN ('queued', 'sending')
    ORDER BY id ASC
    LIMIT 1
  `).first();

  if (!job) return;

  await env.DB.prepare(`
    UPDATE admin_broadcast_jobs
    SET status = 'sending', updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).bind(job.id).run();

  const batch = await env.DB.prepare(`
    SELECT target_id
    FROM admin_broadcast_recipients
    WHERE job_id = ? AND status = 'pending'
    ORDER BY target_id ASC
    LIMIT 40
  `).bind(job.id).all();

  const recipients = batch.results || [];

  for (const recipient of recipients) {
    const chatId = String(recipient.target_id);

    try {
      const method = job.photo ? "sendPhoto" : "sendMessage";
      const payload = job.photo
        ? {
            chat_id: chatId,
            photo: job.photo,
            caption: job.message_text || "",
            parse_mode: "HTML"
          }
        : {
            chat_id: chatId,
            text: job.message_text,
            parse_mode: "HTML",
            disable_web_page_preview: false
          };

      const response = await fetch(
        `https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        }
      );

      const result = await response.json();

      if (!response.ok || !result.ok) {
        throw new Error(result.description || `HTTP ${response.status}`);
      }

      await env.DB.prepare(`
        UPDATE admin_broadcast_recipients
        SET status = 'sent', error = ''
        WHERE job_id = ? AND target_id = ? AND status = 'pending'
      `).bind(job.id, chatId).run();

      await env.DB.prepare(`
        UPDATE admin_broadcast_jobs
        SET sent = sent + 1, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).bind(job.id).run();

    } catch (error) {
      await env.DB.prepare(`
        UPDATE admin_broadcast_recipients
        SET status = 'failed', error = ?
        WHERE job_id = ? AND target_id = ? AND status = 'pending'
      `).bind(String(error?.message || error).slice(0, 500), job.id, chatId).run();

      await env.DB.prepare(`
        UPDATE admin_broadcast_jobs
        SET failed = failed + 1, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).bind(job.id).run();
    }

    await new Promise(resolve => setTimeout(resolve, 50));
  }

  const remaining = await env.DB.prepare(`
    SELECT COUNT(*) AS count
    FROM admin_broadcast_recipients
    WHERE job_id = ? AND status = 'pending'
  `).bind(job.id).first();

  if (Number(remaining?.count || 0) === 0) {
    await env.DB.prepare(`
      UPDATE admin_broadcast_jobs
      SET status = 'completed', updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).bind(job.id).run();
  }
}
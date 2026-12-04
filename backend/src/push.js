import { buildPushPayload } from '@block65/webcrypto-web-push';
import { log, Problem, query, rows } from './db.js';

// Installed Chrome on Android uses FCM. Restrict endpoints before sending any outbound request.
export function subscription(input) {
  let url;
  try { url = new URL(input?.endpoint); } catch { throw new Problem('Invalid notification subscription'); }
  if (url.origin !== 'https://fcm.googleapis.com' || url.username || url.password ||
      url.search || url.hash || !/^\/(?:fcm|wp)\/send\/[A-Za-z0-9:_-]+$/.test(url.pathname) ||
      !/^[A-Za-z0-9_-]{87}$/.test(input.keys?.p256dh || '') || !/^[A-Za-z0-9_-]{22}$/.test(input.keys?.auth || '')) {
    throw new Problem('Use Chrome on Android to enable alerts');
  }
  return { endpoint: url.href, expirationTime: input.expirationTime ?? null, keys: input.keys };
}

export async function deliverPush(db, env) {
  const messages = await rows(db, 'SELECT * FROM outbox WHERE due<=? ORDER BY due LIMIT 4', Date.now());
  if (!messages.length) return;
  const target = await query(db, 'SELECT json FROM push_subs LIMIT 1').first('json');
  for (const message of messages) {
    let ok = false, delay = 60_000;
    try {
      if (target) {
        const sub = subscription(JSON.parse(target));
        const data = JSON.parse(message.json);
        const route = data.route || {};
        const payload = await buildPushPayload({
          data: JSON.stringify({ ...data, title: data.title.slice(0, 160), body: (data.body || '').slice(0, 800),
            route, tag: data.tag || message.id }),
          options: { ttl: 3600, urgency: 'high' },
        }, sub, {
          subject: env.VAPID_SUBJECT, publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY,
        });
        const response = await fetch(sub.endpoint, { ...payload, redirect: 'error', signal: AbortSignal.timeout(6_000) });
        await response.body?.cancel();
        if ([404, 410].includes(response.status)) {
          await db.batch([
            query(db, 'DELETE FROM push_subs WHERE endpoint=?', sub.endpoint),
            log(db, 'Notification subscription expired. Turn on alerts again.', 'warn'),
          ]);
        }
        ok = response.ok || [404, 410].includes(response.status);
        if (response.status === 429) delay = Math.max(delay, (Number(response.headers.get('Retry-After')) || 0) * 1000);
      } else ok = true;
    } catch {
      // Network and push-service errors are retried without logging payloads or subscription URLs.
    }
    if (ok || message.attempts >= 5) {
      await db.batch([
        query(db, 'DELETE FROM outbox WHERE id=?', message.id),
        ...(!ok ? [log(db, 'An Android notification could not be delivered.', 'warn')] : []),
      ]);
    } else {
      await query(db, 'UPDATE outbox SET due=?, attempts=attempts+1 WHERE id=?', Date.now() + delay, message.id).run();
    }
  }
}

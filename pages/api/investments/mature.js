// pages/api/investments/mature.js — scheduled maturity + expiry sweep.
// Moves `active` investments whose maturity_date has passed to `matured` and
// expires payments that never completed. Idempotent; safe to run as often as you like.
// Call it from any scheduler (e.g. a daily Vercel Cron) with
//   Authorization: Bearer <CRON_SECRET>
// The API also runs the same sweep whenever investments are read, so correctness
// never depends on the scheduler.
import { db, markMaturedInvestments, expireStalePayments } from '../../../lib/investments';

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed.' });
  }
  const supplied = req.headers.authorization?.replace(/^Bearer\s+/i, '') || req.query.secret;
  if (!process.env.CRON_SECRET || supplied !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized.' });
  }
  const d = db();
  if (!d) return res.status(503).json({ error: 'Database is not configured.' });

  const matured = await markMaturedInvestments(d);
  const expired = await expireStalePayments(d);
  return res.status(200).json({ success: true, matured, expiredPayments: expired, checked_at: new Date().toISOString() });
}

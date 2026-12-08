import { createClient } from '@supabase/supabase-js';

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed.' });
  }

  const supplied = req.headers.authorization?.replace(/^Bearer\s+/i, '') || req.query.secret;
  if (!process.env.CRON_SECRET || supplied !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized.' });
  }

  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return res.status(503).json({ error: 'Database is not configured.' });
  }

  try {
    const supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY,
      { auth: { persistSession: false } }
    );

    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('investments')
      .update({ status: 'matured', updated_at: now })
      .eq('payment_status', 'paid')
      .eq('status', 'active')
      .lte('maturity_date', now)
      .select('id,user_id');

    if (error) {
      console.error('[investment-maturity-cron]', error.message);
      return res.status(500).json({ error: 'Unable to update matured investments.' });
    }

    return res.status(200).json({
      success: true,
      matured: (data || []).length,
      checked_at: now
    });
  } catch (error) {
    console.error('[investment-maturity-cron]', error);
    return res.status(500).json({ error: 'An unexpected server error occurred.' });
  }
}

// pages/api/investments/admin/withdrawals.js — admin Withdrawal Management list.
import { db, isAdminRequest, markMaturedInvestments } from '../../../../lib/investments';

const num = v => Number(v || 0);

export default async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) { res.setHeader('Allow', 'GET, POST'); return res.status(405).json({ error: 'Method not allowed.' }); }
  if (!isAdminRequest(req)) return res.status(403).json({ error: 'Unauthorized' });
  const d = db();
  if (!d) return res.status(503).json({ error: 'Service unavailable.' });

  await markMaturedInvestments(d);
  const status = String(req.query.status || req.body?.status || 'all');

  let query = d.from('investment_withdrawals').select('*').order('requested_at', { ascending: false }).limit(500);
  if (status !== 'all') query = query.eq('status', status);
  const { data: rows, error } = await query;
  if (error) {
    console.error('[investments/admin/withdrawals]', error.message);
    return res.status(500).json({ error: 'Could not load withdrawals. Has db/investment-wah-kes.sql been run?' });
  }

  const wds = rows || [];
  const invIds = [...new Set(wds.map(w => w.investment_id))];
  const userIds = [...new Set(wds.map(w => w.user_id))];
  const [invRes, userRes] = await Promise.all([
    invIds.length ? d.from('investments').select('*').in('id', invIds) : { data: [] },
    userIds.length ? d.from('users').select('id,full_name,email,phone').in('id', userIds) : { data: [] },
  ]);
  const invs = Object.fromEntries((invRes.data || []).map(i => [i.id, i]));
  const users = Object.fromEntries((userRes.data || []).map(u => [u.id, u]));

  return res.json({
    withdrawals: wds.map(w => {
      const i = invs[w.investment_id] || {};
      const u = users[w.user_id] || {};
      return {
        id: w.id, status: w.status, userId: w.user_id,
        customerName: u.full_name || '', customerEmail: u.email || '', accountPhone: u.phone || '', payoutPhone: w.mpesa_phone || '',
        investmentId: w.investment_id, reference: i.investment_reference || '', package: i.package_name || '',
        principal: num(i.principal_amount), interest: num(i.interest_amount), rate: num(i.annual_interest_rate),
        investmentStatus: i.investment_status || '', paymentStatus: i.payment_status || '', mpesaReceipt: i.mpesa_receipt || '',
        maturityDate: i.maturity_date || null,
        // Server-verified maturity so the admin sees the same check the approval enforces.
        matured: Boolean(i.maturity_date) && i.payment_status === 'successful' && new Date(i.maturity_date).getTime() <= Date.now(),
        amount: num(w.withdrawal_amount), fee: num(w.withdrawal_fee), netAmount: num(w.net_amount),
        adminNotes: w.admin_notes || '', payoutReceipt: w.payout_receipt || '', adminId: w.admin_id || '',
        requestedAt: w.requested_at, approvedAt: w.approved_at, rejectedAt: w.rejected_at, paidAt: w.paid_at,
      };
    }),
  });
}

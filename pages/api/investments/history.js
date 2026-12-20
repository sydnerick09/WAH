// pages/api/investments/history.js — the logged-in customer's investments, withdrawals and totals.
// Customers can only ever read rows where user_id equals their own signed session user.
import { db, authUserId, markMaturedInvestments } from '../../../lib/investments';

const LIVE_WITHDRAWAL = ['pending_admin_approval', 'approved', 'processing', 'paid'];

export default async function handler(req, res) {
  if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return res.status(405).json({ error: 'Method not allowed.' }); }
  const userId = authUserId(req);
  if (!userId) return res.status(401).json({ error: 'Please log in again.' });
  const d = db();
  if (!d) return res.status(503).json({ error: 'Service unavailable.' });

  await markMaturedInvestments(d);   // keep maturity current even if the cron has not run

  const [invRes, wdRes] = await Promise.all([
    d.from('investments').select('*').eq('user_id', userId).order('created_at', { ascending: false }).limit(200),
    d.from('investment_withdrawals').select('*').eq('user_id', userId).order('requested_at', { ascending: false }).limit(200),
  ]);
  if (invRes.error || wdRes.error) {
    console.error('[investments/history]', invRes.error?.message || wdRes.error?.message);
    return res.status(500).json({ error: 'Could not load your investments. Please try again.' });
  }
  const withdrawals = wdRes.data || [];
  const liveWithdrawal = new Set(withdrawals.filter(w => LIVE_WITHDRAWAL.includes(w.status)).map(w => w.investment_id));
  const now = Date.now();

  const investments = (invRes.data || []).map(i => ({
    id: i.id, reference: i.investment_reference, package: i.package_name,
    principal: Number(i.principal_amount), rate: Number(i.annual_interest_rate),
    interest: Number(i.interest_amount), maturityAmount: Number(i.maturity_amount), durationMonths: i.duration_months,
    paymentStatus: i.payment_status, status: i.investment_status, mpesaReceipt: i.mpesa_receipt || null,
    createdAt: i.created_at, paymentConfirmedAt: i.payment_confirmed_at, maturityDate: i.maturity_date,
    // Computed by the server so the browser never decides eligibility.
    canWithdraw: i.payment_status === 'successful' && ['active', 'matured'].includes(i.investment_status)
      && Boolean(i.maturity_date) && new Date(i.maturity_date).getTime() <= now && !liveWithdrawal.has(i.id),
  }));
  const refById = Object.fromEntries(investments.map(i => [i.id, i]));

  const live = investments.filter(i => i.paymentStatus === 'successful');
  const summary = {
    totalInvested: live.reduce((s, i) => s + i.principal, 0),
    activeCount: live.filter(i => i.status === 'active').length,
    expectedInterest: live.filter(i => i.status !== 'completed').reduce((s, i) => s + i.interest, 0),
    withdrawableCount: investments.filter(i => i.canWithdraw).length,
    withdrawableAmount: investments.filter(i => i.canWithdraw).reduce((s, i) => s + i.maturityAmount, 0),
    paidOut: withdrawals.filter(w => w.status === 'paid').reduce((s, w) => s + Number(w.net_amount), 0),
  };

  return res.json({
    investments,
    withdrawals: withdrawals.map(w => ({
      id: w.id, investmentId: w.investment_id, reference: refById[w.investment_id]?.reference || null,
      amount: Number(w.withdrawal_amount), fee: Number(w.withdrawal_fee), netAmount: Number(w.net_amount),
      phone: w.mpesa_phone, status: w.status, adminNotes: w.status === 'rejected' ? (w.admin_notes || null) : null,
      payoutReceipt: w.payout_receipt || null, requestedAt: w.requested_at, approvedAt: w.approved_at, paidAt: w.paid_at,
    })),
    summary,
  });
}

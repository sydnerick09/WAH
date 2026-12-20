// pages/api/investments/admin/overview.js — admin Investment Overview + Records.
// Auth: the same ADMIN_SECRET as the rest of the admin panel (x-admin-secret header
// or adminSecret in the body).
import { db, isAdminRequest, markMaturedInvestments, expireStalePayments } from '../../../../lib/investments';

const num = v => Number(v || 0);

export default async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) { res.setHeader('Allow', 'GET, POST'); return res.status(405).json({ error: 'Method not allowed.' }); }
  if (!isAdminRequest(req)) return res.status(403).json({ error: 'Unauthorized' });
  const d = db();
  if (!d) return res.status(503).json({ error: 'Service unavailable.' });

  await markMaturedInvestments(d);
  await expireStalePayments(d);

  const q = String(req.query.q || req.body?.q || '').trim().toLowerCase().slice(0, 80);
  const statusFilter = String(req.query.status || req.body?.status || 'all');

  const [allRes, recentRes, payRes, wdRes] = await Promise.all([
    d.from('investments').select('principal_amount,interest_amount,maturity_amount,payment_status,investment_status').limit(20000),
    d.from('investments').select('*').order('created_at', { ascending: false }).limit(500),
    d.from('investment_payments').select('*').eq('payment_status', 'pending').order('created_at', { ascending: false }).limit(200),
    d.from('investment_withdrawals').select('status').limit(20000),
  ]);
  const firstError = allRes.error || recentRes.error || payRes.error || wdRes.error;
  if (firstError) {
    console.error('[investments/admin/overview]', firstError.message);
    return res.status(500).json({ error: 'Could not load investment data. Has db/investment-wah-kes.sql been run?' });
  }

  const all = allRes.data || [];
  const paid = all.filter(i => i.payment_status === 'successful');
  const summary = {
    totalInvestments: all.length,
    totalInvestedCapital: paid.reduce((s, i) => s + num(i.principal_amount), 0),
    activeInvestments: all.filter(i => i.investment_status === 'active').length,
    maturedInvestments: all.filter(i => ['matured', 'withdrawal_requested'].includes(i.investment_status)).length,
    pendingPayments: all.filter(i => i.payment_status === 'pending').length,
    successfulPayments: paid.length,
    totalExpectedReturns: paid.reduce((s, i) => s + num(i.interest_amount), 0),
    outstandingPayout: paid.filter(i => i.investment_status !== 'completed').reduce((s, i) => s + num(i.maturity_amount), 0),
    pendingWithdrawals: (wdRes.data || []).filter(w => w.status === 'pending_admin_approval').length,
    needsReview: (payRes.data || []).filter(p => p.needs_review).length,
  };

  // Attach customer details.
  const rows = recentRes.data || [];
  const ids = [...new Set([...rows.map(r => r.user_id), ...(payRes.data || []).map(p => p.user_id)])];
  const users = {};
  if (ids.length) {
    const { data } = await d.from('users').select('id,full_name,email,phone').in('id', ids);
    (data || []).forEach(u => { users[u.id] = u; });
  }
  const who = id => users[id] || {};

  let investments = rows.map(i => ({
    id: i.id, reference: i.investment_reference, userId: i.user_id,
    customerName: who(i.user_id).full_name || '', customerEmail: who(i.user_id).email || '', customerPhone: who(i.user_id).phone || '',
    package: i.package_name, principal: num(i.principal_amount), rate: num(i.annual_interest_rate),
    interest: num(i.interest_amount), maturityAmount: num(i.maturity_amount),
    paymentStatus: i.payment_status, status: i.investment_status, mpesaReceipt: i.mpesa_receipt || null, mpesaPhone: i.mpesa_phone || null,
    createdAt: i.created_at, paymentConfirmedAt: i.payment_confirmed_at, maturityDate: i.maturity_date,
  }));
  if (statusFilter !== 'all') investments = investments.filter(i => i.status === statusFilter);
  if (q) investments = investments.filter(i => [i.reference, i.customerName, i.customerEmail, i.customerPhone, i.mpesaReceipt, i.package]
    .some(v => String(v || '').toLowerCase().includes(q)));

  const pendingPayments = (payRes.data || []).map(p => ({
    id: p.id, reference: p.payment_reference, userId: p.user_id, customerName: who(p.user_id).full_name || '',
    amount: num(p.amount), phone: p.phone_number, status: p.payment_status, needsReview: Boolean(p.needs_review),
    reviewNote: p.review_note || null, resultDesc: p.result_desc || null, createdAt: p.created_at,
  }));

  return res.json({ summary, investments, pendingPayments });
}

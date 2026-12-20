// pages/api/investments/withdraw.js — customer withdrawal REQUEST for a matured investment.
// This only creates a `pending_admin_approval` record. No payout is ever sent
// automatically: an administrator approves it and pays manually, then marks it paid.
import { isValidMsisdn, normalizePhone } from '../../../lib/daraja';
import { db, authUserId, sendWithdrawalEmail } from '../../../lib/investments';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function handler(req, res) {
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ success: false, message: 'Method not allowed.' }); }
  const userId = authUserId(req);
  if (!userId) return res.status(401).json({ success: false, message: 'Please log in again.' });
  const d = db();
  if (!d) return res.status(503).json({ success: false, message: 'Service unavailable.' });

  const investmentId = String(req.body?.investmentId || '');
  if (!UUID_RE.test(investmentId)) return res.status(400).json({ success: false, message: 'Select an investment to withdraw.' });

  // Payout number: the one supplied, else the number used to invest, else the account phone.
  const { data: inv } = await d.from('investments').select('mpesa_phone').eq('id', investmentId).eq('user_id', userId).maybeSingle();
  if (!inv) return res.status(404).json({ success: false, message: 'Investment not found.' });
  let phone = req.body?.phone ? normalizePhone(req.body.phone) : normalizePhone(inv.mpesa_phone || '');
  if (!isValidMsisdn(phone)) {
    const { data: user } = await d.from('users').select('phone').eq('id', userId).maybeSingle();
    phone = normalizePhone(user?.phone || '');
  }
  if (!isValidMsisdn(phone)) return res.status(400).json({ success: false, needsPhone: true, message: 'Enter the M-PESA number to receive your payout.' });

  // Atomic, race-safe eligibility + insert (see inv_request_withdrawal in the migration).
  const { data, error } = await d.rpc('inv_request_withdrawal', { p_user_id: userId, p_investment_id: investmentId, p_phone: phone });
  if (error) {
    console.error('[investments/withdraw]', error.message);
    return res.status(500).json({ success: false, message: 'Could not submit your request. Please try again.' });
  }

  switch (data?.status) {
    case 'requested':
      sendWithdrawalEmail(d, data.withdrawal_id, 'pending_admin_approval').catch(() => {});
      return res.status(201).json({ success: true, withdrawalId: data.withdrawal_id, amount: Number(data.amount),
        message: 'Withdrawal request submitted. It is now waiting for administrator approval — no payout has been made yet.' });
    case 'not_matured':
      return res.status(409).json({ success: false, message: 'This investment has not matured yet.', maturityDate: data.maturity_date });
    case 'not_paid':
      return res.status(409).json({ success: false, message: 'This investment has no confirmed payment.' });
    case 'already_requested':
      return res.status(409).json({ success: false, message: 'A withdrawal has already been requested for this investment.' });
    case 'not_found':
      return res.status(404).json({ success: false, message: 'Investment not found.' });
    default:
      return res.status(409).json({ success: false, message: 'This investment is not eligible for withdrawal.' });
  }
}

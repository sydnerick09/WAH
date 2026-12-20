// pages/api/investments/status.js
//   GET  /api/investments/status                  → packages + registered phone + config flags
//   GET  /api/investments/status?reference=INV-…  → live status of one investment (verifies with Daraja if pending)
//   POST /api/investments/status {action:'cancel', reference} → release a prompt the customer abandoned
//
// The browser only DISPLAYS what this route returns; it never decides success.
import { isConfigured } from '../../../lib/daraja';
import {
  db, authUserId, PACKAGES, DURATION_MONTHS, reconcilePayment, markMaturedInvestments, logAudit,
} from '../../../lib/investments';

const REF_RE = /^INV-[A-Z0-9]{8}$/;

function shape(inv, pay) {
  return {
    reference: inv.investment_reference, package: inv.package_name, principal: Number(inv.principal_amount),
    rate: Number(inv.annual_interest_rate), interest: Number(inv.interest_amount), maturityAmount: Number(inv.maturity_amount),
    investmentStatus: inv.investment_status, paymentStatus: inv.payment_status, mpesaReceipt: inv.mpesa_receipt || null,
    createdAt: inv.created_at, paymentConfirmedAt: inv.payment_confirmed_at, maturityDate: inv.maturity_date,
    payment: pay ? {
      status: pay.payment_status, receipt: pay.mpesa_receipt || null, needsReview: Boolean(pay.needs_review),
      message: pay.result_desc || null,
    } : null,
  };
}

export default async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) { res.setHeader('Allow', 'GET, POST'); return res.status(405).json({ error: 'Method not allowed.' }); }
  const userId = authUserId(req);
  if (!userId) return res.status(401).json({ error: 'Please log in again.' });
  const d = db();
  if (!d) return res.status(503).json({ error: 'Service unavailable.' });

  if (req.method === 'GET' && !req.query.reference) {
    const { data: user } = await d.from('users').select('phone').eq('id', userId).maybeSingle();
    return res.json({ packages: PACKAGES, durationMonths: DURATION_MONTHS, currency: 'KES', withdrawalFee: 0, phone: user?.phone || '', mpesaConfigured: isConfigured() });
  }

  const reference = String(req.query.reference || req.body?.reference || '').trim().toUpperCase();
  if (!REF_RE.test(reference)) return res.status(400).json({ error: 'Invalid investment reference.' });

  await markMaturedInvestments(d);
  const { data: inv } = await d.from('investments').select('*').eq('investment_reference', reference).eq('user_id', userId).maybeSingle();
  if (!inv) return res.status(404).json({ error: 'Investment not found.' });
  let { data: pay } = await d.from('investment_payments').select('*').eq('investment_id', inv.id).maybeSingle();

  if (req.method === 'POST') {
    if (req.body?.action !== 'cancel') return res.status(400).json({ error: 'Unknown action.' });
    if (!pay || pay.payment_status !== 'pending') return res.status(409).json({ error: 'This payment is no longer pending.' });
    if (pay.needs_review) return res.status(409).json({ error: 'This payment is under review by an administrator and cannot be cancelled.' });
    if (Date.now() - new Date(pay.created_at).getTime() < 2 * 60 * 1000) {
      return res.status(409).json({ error: 'Please wait about two minutes for the M-PESA prompt to expire before cancelling.' });
    }
    pay = await reconcilePayment(d, pay);   // a verified result always wins over a manual cancel
    if (pay.payment_status === 'pending') {
      await d.rpc('inv_fail_payment', {
        p_checkout_request_id: pay.checkout_request_id, p_status: 'cancelled', p_result_code: 'customer',
        p_result_desc: 'Cancelled by customer before payment was confirmed.', p_callback: null,
      });
      await logAudit(d, { event: 'payment_cancelled_by_customer', actorType: 'customer', actorId: userId, userId, investmentId: inv.id });
    }
  } else if (pay?.payment_status === 'pending') {
    pay = await reconcilePayment(d, pay);
  }

  const { data: fresh } = await d.from('investments').select('*').eq('id', inv.id).maybeSingle();
  const { data: freshPay } = await d.from('investment_payments').select('*').eq('investment_id', inv.id).maybeSingle();
  return res.json({ investment: shape(fresh || inv, freshPay || pay) });
}

// pages/api/investments/admin/reconcile.js — resolve an investment payment that
// is stuck pending or flagged for review (lost callback, amount mismatch, …).
//
//   action: 'confirm' — activate it using the real M-PESA receipt from your
//                       statement. Safaricom is asked first (STK Query); if it
//                       cannot confirm, `manualVerified: true` is required.
//   action: 'cancel'  — release a pending payment that was never paid.
import { stkQuery } from '../../../../lib/daraja';
import { db, isAdminRequest, logAudit, logAdminAction, sendActivationEmail } from '../../../../lib/investments';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RECEIPT_RE = /^[A-Z0-9]{8,14}$/;

export default async function handler(req, res) {
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ success: false, error: 'Method not allowed.' }); }
  if (!isAdminRequest(req)) return res.status(403).json({ success: false, error: 'Unauthorized' });
  const d = db();
  if (!d) return res.status(503).json({ success: false, error: 'Service unavailable.' });

  const paymentId = String(req.body?.paymentId || '');
  const action = String(req.body?.action || '');
  if (!UUID_RE.test(paymentId)) return res.status(400).json({ success: false, error: 'Invalid payment.' });
  const { data: pay } = await d.from('investment_payments').select('*').eq('id', paymentId).maybeSingle();
  if (!pay || !pay.checkout_request_id) return res.status(404).json({ success: false, error: 'Payment not found.' });

  if (action === 'cancel') {
    const { data, error } = await d.rpc('inv_fail_payment', {
      p_checkout_request_id: pay.checkout_request_id, p_status: 'cancelled', p_result_code: 'admin',
      p_result_desc: 'Cancelled by administrator.', p_callback: null,
    });
    if (error || !['cancelled'].includes(data?.status)) {
      return res.status(409).json({ success: false, error: 'Only a pending payment can be cancelled.' });
    }
    await d.from('mpesa_transactions').update({ status: 'failed', result_desc: 'Cancelled by administrator', updated_at: new Date().toISOString() })
      .eq('checkout_request_id', pay.checkout_request_id).neq('status', 'success');
    await logAdminAction(d, { action: 'investment_payment_cancel', entityId: pay.payment_reference, detail: 'Pending investment payment cancelled' });
    return res.json({ success: true });
  }

  if (action !== 'confirm') return res.status(400).json({ success: false, error: 'Unknown action.' });
  if (pay.payment_status === 'successful') return res.status(409).json({ success: false, error: 'This payment is already confirmed.' });

  const receipt = String(req.body?.receipt || '').trim().toUpperCase();
  if (!RECEIPT_RE.test(receipt)) return res.status(400).json({ success: false, error: 'Enter the M-PESA receipt exactly as shown on the payment SMS or statement.' });

  // Ask Safaricom first; only fall back to the administrator's own verification explicitly.
  let safaricomConfirmed = false;
  let safaricomNote = '';
  try {
    const { data } = await stkQuery(pay.checkout_request_id);
    if (data && String(data.ResultCode) === '0') safaricomConfirmed = true;
    else safaricomNote = data?.ResultDesc || data?.errorMessage || 'Safaricom did not confirm this request.';
  } catch (e) { safaricomNote = 'Could not reach Safaricom.'; }
  if (!safaricomConfirmed && req.body?.manualVerified !== true) {
    return res.status(409).json({ success: false, needsManualVerification: true,
      error: `Safaricom could not confirm this payment (${safaricomNote}). If you have verified the receipt in your M-PESA statement, confirm manual verification to continue.` });
  }

  const { data, error } = await d.rpc('inv_confirm_payment', {
    p_checkout_request_id: pay.checkout_request_id, p_receipt: receipt, p_paid_amount: null,
    p_callback: { reconciledBy: 'admin', safaricomConfirmed, note: safaricomNote || null },
    p_allow_recover: true, p_actor_type: 'admin', p_actor_id: 'admin',
  });
  if (error) {
    console.error('[investments/admin/reconcile]', error.message);
    return res.status(500).json({ success: false, error: 'Could not confirm the payment. Please try again.' });
  }
  if (data?.status === 'duplicate_receipt') return res.status(409).json({ success: false, error: 'That M-PESA receipt is already recorded on another payment.' });
  if (data?.status !== 'activated') return res.status(409).json({ success: false, error: `The payment could not be confirmed (${data?.status || 'unknown'}).` });

  await d.from('mpesa_transactions').update({ status: 'success', mpesa_receipt: receipt, result_code: '0', result_desc: 'Reconciled by administrator', updated_at: new Date().toISOString() })
    .eq('checkout_request_id', pay.checkout_request_id);
  await logAudit(d, { event: 'payment_reconciled_by_admin', actorType: 'admin', actorId: 'admin', userId: pay.user_id,
    investmentId: pay.investment_id, details: { receipt, safaricomConfirmed } });
  await logAdminAction(d, { action: 'investment_payment_reconcile', entityId: pay.payment_reference, detail: `Confirmed with receipt ${receipt}${safaricomConfirmed ? '' : ' (manual verification)'}` });
  sendActivationEmail(d, data.investment_id).catch(() => {});
  return res.json({ success: true });
}

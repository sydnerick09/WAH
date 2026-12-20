// pages/api/investments/create.js — start a new investment and its M-PESA STK Push.
//
// Reuses the EXISTING Daraja client (lib/daraja.js) and shared M-PESA ledger
// (lib/mpesaStore.js). The investment is created as `pending_payment` and only the
// verified callback (see completeInvestmentStk) can activate it — never the STK
// initiation response. Package, rate, interest and maturity are all decided here.
import { isConfigured, isValidMsisdn, normalizePhone, stkPush, darajaConfig } from '../../../lib/daraja';
import { createTransaction } from '../../../lib/mpesaStore';
import {
  db, authUserId, getPackage, validateInvestmentAmount, calculateReturns, DURATION_MONTHS,
  generateReference, logAudit, reconcilePayment, expireStalePayments,
} from '../../../lib/investments';

async function abortPending(d, investmentId, paymentId, desc) {
  await d.from('investment_payments').update({ payment_status: 'failed', result_desc: String(desc).slice(0, 300) }).eq('id', paymentId).eq('payment_status', 'pending');
  await d.from('investments').update({ payment_status: 'failed', investment_status: 'cancelled' }).eq('id', investmentId).eq('investment_status', 'pending_payment');
}

// Retry a transient write once so a brief DB hiccup does not strand a paid request.
async function retry(fn) {
  const first = await fn();
  if (!first?.error) return first;
  await new Promise(r => setTimeout(r, 300));
  return fn();
}

export default async function handler(req, res) {
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ success: false, message: 'Method not allowed.' }); }

  const userId = authUserId(req);
  if (!userId) return res.status(401).json({ success: false, message: 'Please log in again.' });

  const d = db();
  if (!d) return res.status(503).json({ success: false, message: 'Service unavailable.' });
  if (!isConfigured()) return res.status(503).json({ success: false, configured: false, message: 'M-Pesa is not configured yet.' });
  if (!darajaConfig().callbackSecret) {
    // Without the shared secret anyone could forge a "payment successful" callback.
    return res.status(503).json({ success: false, message: 'Investments are temporarily unavailable (payment callback security is not configured).' });
  }

  // 1. Validate the package and amount against the server-side rules.
  const pkg = getPackage(req.body?.packageName);
  const check = validateInvestmentAmount(pkg, req.body?.amount);
  if (!check.ok) return res.status(400).json({ success: false, message: check.error });
  const amount = check.amount;

  // 2. Customer + M-PESA number (registered number by default).
  const { data: user, error: userError } = await d.from('users').select('id,full_name,email,phone,task_submissions').eq('id', userId).maybeSingle();
  if (userError) return res.status(500).json({ success: false, message: 'Could not load your account. Please try again.' });
  if (!user) return res.status(401).json({ success: false, message: 'Please log in again.' });
  if (user.task_submissions?._suspended) {
    return res.status(403).json({ success: false, message: 'Your account is on hold, so new investments are paused. Please contact support.' });
  }
  const phone = normalizePhone(req.body?.phone || user.phone || '');
  if (!isValidMsisdn(phone)) {
    return res.status(400).json({ success: false, needsPhone: true, message: 'Enter a valid Safaricom M-PESA number (07XX… or 2547XX…).' });
  }

  // 3. One unpaid investment at a time. Settle/expire anything stale first.
  await expireStalePayments(d);
  const { data: openPayments } = await d.from('investment_payments').select('*')
    .eq('user_id', userId).eq('payment_status', 'pending').order('created_at', { ascending: false }).limit(1);
  if (openPayments?.length) {
    const settled = await reconcilePayment(d, openPayments[0]);
    if (settled.payment_status === 'pending') {
      return res.status(409).json({
        success: false, pendingExists: true, reference: settled.payment_reference,
        needsReview: Boolean(settled.needs_review),
        message: 'You already have an investment awaiting M-PESA payment. Complete it or wait for it to be confirmed before starting another.',
      });
    }
  }

  // 4. Server-side money maths and a server-generated reference.
  const { interest, maturity } = calculateReturns(amount, pkg.rate, DURATION_MONTHS);
  let investment = null;
  for (let attempt = 0; attempt < 5 && !investment; attempt += 1) {
    const reference = generateReference();
    const { data, error } = await d.from('investments').insert({
      user_id: userId, package_name: pkg.name, principal_amount: amount, annual_interest_rate: pkg.rate,
      duration_months: DURATION_MONTHS, interest_amount: interest, maturity_amount: maturity, currency: 'KES',
      investment_reference: reference, payment_status: 'pending', investment_status: 'pending_payment', mpesa_phone: phone,
    }).select('*').single();
    if (!error) { investment = data; break; }
    if (error.code === '23505' && /one_pending/.test(error.message || '')) {
      return res.status(409).json({ success: false, pendingExists: true, message: 'You already have an investment awaiting M-PESA payment.' });
    }
    if (error.code !== '23505') {
      console.error('[investments/create] insert failed:', error.message);
      return res.status(500).json({ success: false, message: 'Could not start your investment. Please try again.' });
    }
    // otherwise: reference collision → loop and generate another
  }
  if (!investment) return res.status(500).json({ success: false, message: 'Could not start your investment. Please try again.' });

  const { data: payment, error: paymentError } = await d.from('investment_payments').insert({
    user_id: userId, investment_id: investment.id, payment_reference: investment.investment_reference,
    amount, phone_number: phone, payment_status: 'pending',
  }).select('*').single();
  if (paymentError) {
    await d.from('investments').update({ payment_status: 'failed', investment_status: 'cancelled' }).eq('id', investment.id);
    console.error('[investments/create] payment row failed:', paymentError.message);
    return res.status(500).json({ success: false, message: 'Could not start your investment. Please try again.' });
  }

  await logAudit(d, { event: 'investment_created', actorType: 'customer', actorId: userId, userId, investmentId: investment.id,
    details: { reference: investment.investment_reference, package: pkg.name, amount, interest, maturity, phone } });

  // 5. Existing Daraja STK Push (the investment reference is the AccountReference).
  let stk;
  try {
    stk = await stkPush({ phone, amount, accountRef: investment.investment_reference, description: 'WAH Investment' });
  } catch (error) {
    await abortPending(d, investment.id, payment.id, error.message);
    await logAudit(d, { event: 'stk_error', actorType: 'system', userId, investmentId: investment.id, details: { error: String(error.message).slice(0, 200) } });
    return res.status(502).json({ success: false, retryable: true, message: 'We could not reach M-PESA. Please check your phone for an M-PESA prompt or SMS before trying again.' });
  }
  if (!stk.ok || !stk.data?.CheckoutRequestID) {
    const reason = stk.data?.errorMessage || stk.data?.ResponseDescription || 'M-PESA could not start the payment prompt.';
    await abortPending(d, investment.id, payment.id, reason);
    await logAudit(d, { event: 'stk_rejected', actorType: 'safaricom', userId, investmentId: investment.id, details: { reason: String(reason).slice(0, 200) } });
    return res.status(502).json({ success: false, retryable: true, message: `${reason} Please try again.` });
  }

  // 6. Persist the checkout identifiers. The prompt is already on the phone, so on
  //    failure we must NOT cancel or invite a second payment.
  const checkoutId = stk.data.CheckoutRequestID;
  const merchantId = stk.data.MerchantRequestID || null;
  const [ledger, payUpdate, invUpdate] = await Promise.all([
    createTransaction({ checkoutRequestId: checkoutId, merchantRequestId: merchantId, userId, purpose: 'investment', amount, phone }),
    retry(() => d.from('investment_payments').update({ checkout_request_id: checkoutId, merchant_request_id: merchantId }).eq('id', payment.id)),
    retry(() => d.from('investments').update({ checkout_request_id: checkoutId }).eq('id', investment.id)),
  ]);
  if (!ledger?.ok || payUpdate?.error || invUpdate?.error) {
    console.error('[investments/create] prompt sent but tracking failed:', ledger?.error, payUpdate?.error?.message, invUpdate?.error?.message);
    return res.status(503).json({
      success: false, paymentMayBePending: true, reference: investment.investment_reference, checkoutRequestId: checkoutId,
      message: 'The M-PESA prompt was sent, but confirmation tracking is delayed. Do not pay again. Please wait and contact support if the status does not update.',
    });
  }

  await logAudit(d, { event: 'stk_initiated', actorType: 'customer', actorId: userId, userId, investmentId: investment.id,
    details: { checkoutRequestId: checkoutId, merchantRequestId: merchantId, amount } });

  return res.status(201).json({
    success: true, reference: investment.investment_reference, investmentId: investment.id, checkoutRequestId: checkoutId,
    packageName: pkg.name, amount, interest, maturityAmount: maturity,
    message: stk.data.CustomerMessage || 'Check your phone and enter your M-PESA PIN to complete the payment.',
  });
}



// pages/api/mpesa/stk-push.js — initiate a Lipa na M-PESA (STK) payment.
// The amount is decided SERVER-SIDE for fixed prices (activation/premium); the
// client can never set its own price. Requires a valid session token.
import { createClient } from '@supabase/supabase-js';
import { verifyToken } from '../../../lib/token';
import { isConfigured, stkPush, isValidMsisdn, normalizePhone } from '../../../lib/daraja';
import { createTransaction } from '../../../lib/mpesaStore';
import { getWithdrawalFee, isSupportedWithdrawalMethod } from '../../../lib/withdrawalFees';
import { FEES } from '../../../lib/fees';
import { findActiveWithdrawal, ACTIVE_WITHDRAWAL_MESSAGE } from '../../../lib/withdrawalAuto';

const ACTIVATION_FEE = 50;
const PREMIUM_FEE    = Number(FEES.premiumSubscriptionKes);
const TRAINING_FEE   = Number(FEES.trainingKes);
const PROFILE_FEE    = Number(FEES.profileUpdateKes || 0);

function adminDb() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return url && key ? createClient(url, key, { auth: { persistSession: false } }) : null;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ success: false, message: 'Method not allowed' });
  if (!isConfigured()) return res.status(503).json({ success: false, configured: false, message: 'M-Pesa is not configured yet.' });

  const uid = verifyToken(req.body?.authToken);
  if (!uid) return res.status(401).json({ success: false, message: 'Please log in again.' });

  const purpose = String(req.body?.purpose || '').trim();
  const phone   = String(req.body?.phone || '');
  if (!isValidMsisdn(phone)) return res.json({ success: false, message: 'Enter a valid Safaricom number (07XX… or 2547XX…).' });

  const db = adminDb();
  if (!db) return res.status(503).json({ success: false, message: 'Service unavailable.' });
  const { data: u } = await db.from('users').select('balance,completed_tasks,task_submissions').eq('id', uid).maybeSingle();
  if (!u) return res.status(401).json({ success: false, message: 'Please log in again.' });

  // Canonical, server-side amount per purpose.
  let amount = 0;
  let pendingWithdrawal = null;   // details saved server-side so the withdrawal is created automatically
  if (purpose === 'activation' || purpose === 'activation_topup') {
    amount = Math.max(0, ACTIVATION_FEE - Number(u.balance || 0));
    if (amount <= 0) return res.json({ success: false, message: 'Your balance already covers activation.' });
  } else if (purpose === 'premium' || purpose === 'premium_topup') {
    const { count: approvedWithdrawalCount, error: withdrawalCheckError } = await db.from('withdrawal_requests')
      .select('id', { count: 'exact', head: true }).eq('user_id', uid)
      .in('status', ['approved', 'paid', 'successful', 'success']);
    if (withdrawalCheckError || Number(approvedWithdrawalCount || 0) < 1) {
      return res.status(403).json({ success: false, message: 'You can subscribe to Premium only after the admin approves your withdrawal.' });
    }
    amount = PREMIUM_FEE;
  } else if (purpose === 'training') {
    amount = TRAINING_FEE;
  } else if (purpose === 'profile_change') {
    if (PROFILE_FEE <= 0) return res.json({ success: false, message: 'Profile updates are currently free.' });
    amount = PROFILE_FEE;
  } else if (purpose === 'withdrawal_fee' || purpose.endsWith('_withdrawal_fee')) {
    const withdrawalMethod = String(req.body?.withdrawalMethod || '').toLowerCase();
    const requestedFee = Math.round(Number(req.body?.amount) || 0);

    // One withdrawal at a time: block BEFORE the client is charged anything.
    if (await findActiveWithdrawal(db, uid)) {
      return res.json({ success: false, activeWithdrawal: true, message: ACTIVE_WITHDRAWAL_MESSAGE });
    }

    // Mobile withdrawal fees are calculated server-side from the selected
    // withdrawal amount, never from a fee amount supplied by the browser.
    if (isSupportedWithdrawalMethod(withdrawalMethod)) {
      const requestedWithdrawalAmount = Number(u.balance || 0);
      const availableBalance = Number(u.balance || 0);
      if (!Number.isInteger(requestedWithdrawalAmount) || requestedWithdrawalAmount < 100 || requestedWithdrawalAmount > 40000) {
        return res.json({ success: false, message: 'Your full available balance must be between KES 100 and KES 40,000 for mobile withdrawals.' });
      }
      const earningCredits = Array.isArray(u.task_submissions?._unwithdrawnCredits) ? u.task_submissions._unwithdrawnCredits : [];
      const exemptBalance = Math.min(availableBalance, earningCredits.filter(x => x?.sourceType === 'general_knowledge' || String(x?.taskId || '').startsWith('gk_')).reduce((sum, x) => sum + Math.max(0, Number(x.amount || 0)), 0));
      const chargeableBalance = Math.max(0, availableBalance - exemptBalance);
      const expectedFee = chargeableBalance > 0 ? getWithdrawalFee(chargeableBalance, withdrawalMethod) : 0;
      if (expectedFee === null) {
        return res.json({ success: false, message: 'This withdrawal method is unavailable for the selected amount.' });
      }
      if (requestedFee !== expectedFee) {
        return res.json({ success: false, message: `Invalid fee amount. The required ${withdrawalMethod === 'airtel' ? 'Airtel' : 'M-Pesa'} withdrawal fee for this amount is KES ${expectedFee.toLocaleString()}.` });
      }
      amount = expectedFee;

      if (Number(u.completed_tasks || 0) < 1) {
        return res.json({ success: false, message: 'You must have at least one task approved and credited to your balance before you can withdraw. Please apply for an available task first.' });
      }

      // Withdrawal details typed by the client. Saved on the server so the request
      // is created automatically when Safaricom confirms the fee (even if the
      // client closes the page). Older cached pages may not send them.
      const wd = req.body?.withdrawalDetails;
      if (wd && typeof wd === 'object') {
        const fullName = String(wd.fullName || '').trim().slice(0, 80);
        const wdPhone  = String(wd.phone || '').trim().slice(0, 20);
        const idNumber = String(wd.idNumber || '').trim().slice(0, 20);
        if (!fullName) return res.json({ success: false, message: 'Account holder name is required.' });
        if (!isValidMsisdn(wdPhone)) return res.json({ success: false, message: 'Enter a valid withdrawal phone number.' });
        if (!/^\d{8,10}$/.test(idNumber)) return res.json({ success: false, message: 'National ID must be 8 to 10 digits.' });
        pendingWithdrawal = { fullName, phone: wdPhone, idNumber, amount: requestedWithdrawalAmount, method: withdrawalMethod, createdAt: Date.now() };
      }
    } else {
      // Existing bank/international flows may use a bank-specific fee. Keep
      // their existing validation unchanged.
      if (!(requestedFee >= 500 && requestedFee <= 100000)) return res.json({ success: false, message: 'Invalid fee amount.' });
      amount = requestedFee;
    }
  } else {
    return res.json({ success: false, message: 'Unknown payment purpose.' });
  }

  try {
    const { ok, data } = await stkPush({ phone, amount, accountRef: 'GwenoHub', description: purpose.slice(0, 18) });
    if (!ok) {
      return res.json({ success: false, message: data?.errorMessage || data?.ResponseDescription || 'Could not start the M-Pesa prompt. Please try again.' });
    }
    // Save the withdrawal details and the transaction together so the callback
    // always finds both, however quickly Safaricom replies.
    const savePending = async () => {
      if (!pendingWithdrawal) return;
      try {
        const { data: fresh } = await db.from('users').select('task_submissions').eq('id', uid).maybeSingle();
        const subs = { ...(fresh?.task_submissions || {}) };
        const map = {};
        const cutoff = Date.now() - 3 * 24 * 60 * 60 * 1000;
        for (const [k, v] of Object.entries(subs._pendingWd || {})) if (Number(v?.createdAt || 0) > cutoff) map[k] = v;
        map[data.CheckoutRequestID] = pendingWithdrawal;
        subs._pendingWd = map;
        await db.from('users').update({ task_submissions: subs }).eq('id', uid);
      } catch (e) { console.error('[stk-push] could not save withdrawal details:', e?.message || e); }
    };
    const [stored] = await Promise.all([
      createTransaction({
        checkoutRequestId: data.CheckoutRequestID,
        merchantRequestId: data.MerchantRequestID,
        userId: uid, purpose, amount, phone: normalizePhone(phone),
      }),
      savePending(),
    ]);
    if (!stored?.ok) {
      // The prompt has already been sent to the phone. Never invite the client
      // to pay again just because transaction tracking failed to save.
      console.error('[stk-push] payment prompt started but transaction record failed:', stored?.error || 'unknown database error');
      return res.status(503).json({
        success: false, paymentMayBePending: true, checkoutRequestId: data.CheckoutRequestID,
        message: 'The M-Pesa prompt was sent, but confirmation tracking is delayed. Do not pay again. Please wait and contact support if the status does not update.',
      });
    }
    return res.json({ success: true, checkoutRequestId: data.CheckoutRequestID, amount, customerMessage: data.CustomerMessage });
  } catch (e) {
    console.error('[stk-push]', e.message);
    return res.status(500).json({ success: false, message: 'M-Pesa error. Please try again.' });
  }
}

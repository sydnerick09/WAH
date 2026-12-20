// lib/investments.js — SERVER-ONLY helpers for the WAH Investment Programme.
//
// This module REUSES the existing Daraja client (lib/daraja.js) and the shared
// M-PESA ledger (lib/mpesaStore.js). It adds only the investment-specific rules:
// package validation, server-side interest maths, payment settlement and audit
// logging. Money-critical state changes run inside Postgres functions defined in
// db/investment-wah-kes.sql so they are atomic and idempotent.
import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';
import { stkQuery } from './daraja';
import { verifyToken } from './token';
import { createEmailTransport, emailConfigured } from './emailTransport';

// ── Packages (single source of truth; the browser only ever displays these) ──
export const DURATION_MONTHS = 3;
export const PACKAGES = [
  { name: 'Starter',      min: 2000,  max: 4000,  rate: 15, months: DURATION_MONTHS },
  { name: 'Intermediate', min: 4001,  max: 7000,  rate: 20, months: DURATION_MONTHS },
  { name: 'Pro',          min: 7001,  max: 10000, rate: 35, months: DURATION_MONTHS },
  { name: 'Executive',    min: 10001, max: 30000, rate: 50, months: DURATION_MONTHS },
];

export function getPackage(name) {
  return PACKAGES.find(p => p.name.toLowerCase() === String(name || '').trim().toLowerCase()) || null;
}

// Interest = Principal × (Annual Rate / 100) × (3 / 12), computed in whole cents.
export function calculateReturns(principal, rate, months = DURATION_MONTHS) {
  const cents = Math.round((principal * rate * months) / 12); // = principal*rate*months/12 cents
  const interest = cents / 100;
  const maturity = Math.round(principal * 100 + cents) / 100;
  return { interest, maturity };
}

// Returns { ok, error?, amount? } — amount must be a whole-KES number inside the package range.
export function validateInvestmentAmount(pkg, rawAmount) {
  if (!pkg) return { ok: false, error: 'Choose a valid investment package.' };
  const amount = Number(rawAmount);
  if (!Number.isFinite(amount) || !Number.isInteger(amount)) {
    return { ok: false, error: 'Enter a whole-number amount in KES (no decimals).' };
  }
  if (amount < pkg.min || amount > pkg.max) {
    return { ok: false, error: `The ${pkg.name} package accepts KES ${pkg.min.toLocaleString('en-KE')} to KES ${pkg.max.toLocaleString('en-KE')}.` };
  }
  return { ok: true, amount };
}

// ── Infrastructure ───────────────────────────────────────────────────────────
export function db() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false } });
}

const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I confusion
export function generateReference() {
  const bytes = crypto.randomBytes(8);
  let out = 'INV-';
  for (let i = 0; i < 8; i += 1) out += REF_ALPHABET[bytes[i] % REF_ALPHABET.length];
  return out; // 12 chars — also fits Daraja's 12-char AccountReference limit
}

// Customer session: Authorization: Bearer <token>, or authToken in the body/query.
export function authUserId(req) {
  const header = String(req.headers?.authorization || '').replace(/^Bearer\s+/i, '').trim();
  const token = header || req.body?.authToken || req.query?.authToken || '';
  return verifyToken(token);
}

// Administrator: same shared ADMIN_SECRET the rest of the admin panel uses
// (header x-admin-secret or adminSecret in the body), compared in constant time.
export function isAdminRequest(req) {
  const expected = String(process.env.ADMIN_SECRET || '');
  if (!expected) return false;
  const supplied = String(req.headers?.['x-admin-secret'] || req.body?.adminSecret || '');
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function maskPhone(p) {
  const s = String(p || '');
  return s.length > 6 ? `${s.slice(0, 5)}***${s.slice(-3)}` : s;
}

// ── Audit logging (best-effort; never blocks the money path) ─────────────────
export async function logAudit(d, { event, actorType = 'system', actorId = null, userId = null, investmentId = null, withdrawalId = null, details = {} }) {
  try {
    await d.from('investment_audit_logs').insert({
      event, actor_type: actorType, actor_id: actorId ? String(actorId) : null,
      user_id: userId ? String(userId) : null, investment_id: investmentId, withdrawal_id: withdrawalId, details,
    });
  } catch (_) { /* audit must never break a payment */ }
}

// Mirror administrator actions into the existing admin "Audit Log" tab.
export async function logAdminAction(d, { action, entityId, detail }) {
  try {
    await d.from('admin_actions').insert({
      action, entity: 'investment', entity_id: entityId != null ? String(entityId) : null,
      detail: String(detail || '').slice(0, 300),
    });
  } catch (_) { /* best-effort */ }
}

// ── Maturity / expiry sweeps (idempotent; safe to call from reads and cron) ──
export async function markMaturedInvestments(d) {
  try { const { data } = await d.rpc('inv_mature_investments'); return Number(data || 0); }
  catch (_) { return 0; }
}
export async function expireStalePayments(d, hours = 48) {
  try { const { data } = await d.rpc('inv_expire_stale_payments', { p_hours: hours }); return Number(data || 0); }
  catch (_) { return 0; }
}

// ── Payment settlement (called by the existing M-PESA callback flow) ─────────
const PENDING_RESULT = /still under processing|being processed|processing|in progress|pending|request timed out|timeout|timed out/i;

async function updateLedger(d, checkoutRequestId, patch) {
  try {
    await d.from('mpesa_transactions').update({ ...patch, updated_at: new Date().toISOString() })
      .eq('checkout_request_id', checkoutRequestId).neq('status', 'success');
  } catch (e) { console.error('[investments] ledger update failed:', e?.message || e); }
}

async function findPayment(d, checkoutRequestId) {
  // The callback can beat the insert made by /api/investments/create — wait briefly.
  for (let i = 0; i < 8; i += 1) {
    const { data } = await d.from('investment_payments').select('*').eq('checkout_request_id', checkoutRequestId).maybeSingle();
    if (data) return data;
    await new Promise(r => setTimeout(r, 500));
  }
  return null;
}

// Settles ONE Safaricom result (callback or status query) for an investment.
// Only a verified success WITH an M-PESA receipt and a matching amount can
// activate an investment. Returns { applied, alreadyDone, pending, failed, error }.
export async function completeInvestmentStk({
  checkoutRequestId, resultCode, resultDesc, receipt = null,
  callbackAmount = null, merchantRequestId = null, rawCallback = null,
}) {
  const d = db();
  if (!d) return { applied: false, error: 'DB not configured' };

  const payment = await findPayment(d, checkoutRequestId);
  if (!payment) {
    await logAudit(d, { event: 'unknown_callback_reference', actorType: 'safaricom',
      details: { checkoutRequestId, resultCode, resultDesc: String(resultDesc || '').slice(0, 200) } });
    return { applied: false, error: 'Unknown investment payment reference' };
  }
  if (payment.payment_status === 'successful') {
    await logAudit(d, { event: 'duplicate_callback_ignored', actorType: 'safaricom', userId: payment.user_id,
      investmentId: payment.investment_id, details: { checkoutRequestId } });
    return { applied: false, alreadyDone: true };
  }

  // The callback must belong to the STK request we initiated.
  if (merchantRequestId && payment.merchant_request_id && merchantRequestId !== payment.merchant_request_id) {
    await d.from('investment_payments').update({ needs_review: true, review_note: 'Callback MerchantRequestID did not match the initiated request.' }).eq('id', payment.id);
    await logAudit(d, { event: 'merchant_request_mismatch', actorType: 'safaricom', userId: payment.user_id,
      investmentId: payment.investment_id, details: { expected: payment.merchant_request_id, received: merchantRequestId } });
    return { applied: false, pending: true, error: 'Merchant request mismatch' };
  }

  const description = String(resultDesc || '').trim();
  const success = Number(resultCode) === 0;

  if (!success) {
    // Safaricom sometimes reports an in-flight request as a non-zero code: keep pending.
    if (PENDING_RESULT.test(description) && !rawCallback) {
      await d.from('investment_payments').update({ result_code: String(resultCode ?? ''), result_desc: description.slice(0, 300) }).eq('id', payment.id);
      return { applied: false, pending: true };
    }
    const status = Number(resultCode) === 1032 ? 'cancelled' : 'failed';
    const { data, error } = await d.rpc('inv_fail_payment', {
      p_checkout_request_id: checkoutRequestId, p_status: status,
      p_result_code: String(resultCode ?? ''), p_result_desc: description, p_callback: rawCallback,
    });
    if (error) return { applied: false, error: error.message };
    if (data?.status === 'failed' || data?.status === 'cancelled') {
      await updateLedger(d, checkoutRequestId, { status: 'failed', result_code: String(resultCode ?? ''), result_desc: description || 'Payment not completed' });
    }
    return { applied: false, failed: true };
  }

  // ── Success path ─────────────────────────────────────────────────────────
  const officialReceipt = String(receipt || '').trim();
  if (!officialReceipt) {
    // A status query proves nothing about the receipt. Never activate without it.
    const ageMs = Date.now() - new Date(payment.created_at).getTime();
    const patch = { result_code: '0', result_desc: 'Safaricom reports success; awaiting M-PESA receipt confirmation.' };
    if (rawCallback || ageMs > 10 * 60 * 1000) {
      patch.needs_review = true;
      patch.review_note = 'Safaricom reports success but no M-PESA receipt was received. Reconcile using the receipt from your M-PESA statement.';
    }
    await d.from('investment_payments').update(patch).eq('id', payment.id);
    return { applied: false, pending: true };
  }

  const { data, error } = await d.rpc('inv_confirm_payment', {
    p_checkout_request_id: checkoutRequestId, p_receipt: officialReceipt,
    p_paid_amount: callbackAmount != null && callbackAmount !== '' ? Number(callbackAmount) : null,
    p_callback: rawCallback,
  });
  if (error) {
    console.error('[investments] confirm failed:', error.message);
    return { applied: false, pending: true, error: error.message };
  }

  switch (data?.status) {
    case 'activated':
      await updateLedger(d, checkoutRequestId, { status: 'success', mpesa_receipt: officialReceipt.toUpperCase(), result_code: '0', result_desc: 'Success' });
      sendActivationEmail(d, data.investment_id).catch(() => {});
      return { applied: true };
    case 'duplicate':
      return { applied: false, alreadyDone: true };
    default:
      // amount_mismatch / duplicate_receipt / not_pending / investment_not_pending / unknown:
      // the investment is NOT activated and the payment is flagged for admin review.
      console.error('[investments] payment held for review:', data?.status, checkoutRequestId);
      await updateLedger(d, checkoutRequestId, { result_desc: `Held for admin review: ${data?.status || 'unverified'}` });
      return { applied: false, pending: true, error: data?.status || 'Payment held for review' };
  }
}

// Status-query fallback for a pending payment (used by the status route and cron).
export async function reconcilePayment(d, payment) {
  if (!payment || payment.payment_status !== 'pending' || !payment.checkout_request_id) return payment;
  if (Date.now() - new Date(payment.created_at).getTime() < 20 * 1000) return payment; // let the callback arrive first
  try {
    const { data } = await stkQuery(payment.checkout_request_id);
    if (data && data.ResultCode !== undefined && String(data.ResultCode) !== '') {
      await completeInvestmentStk({
        checkoutRequestId: payment.checkout_request_id,
        resultCode: data.ResultCode, resultDesc: data.ResultDesc,
      });
      const { data: fresh } = await d.from('investment_payments').select('*').eq('id', payment.id).maybeSingle();
      return fresh || payment;
    }
  } catch (_) { /* leave pending; the client keeps polling */ }
  return payment;
}

// ── Emails (best-effort; never reverse a payment) ────────────────────────────
const kes = n => `KES ${Number(n || 0).toLocaleString('en-KE', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
const fmtDate = v => (v ? new Date(v).toLocaleDateString('en-KE', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Nairobi' }) : '—');

async function send(to, subject, text) {
  if (!to || !emailConfigured()) return;
  let transport;
  try {
    transport = createEmailTransport('transactional');
    await transport.sendMail({ to, subject, text });
  } catch (e) { console.error('[investments-email]', e?.message || e); }
  finally { try { transport?.close(); } catch (_) {} }
}

export async function sendActivationEmail(d, investmentId) {
  const { data: inv } = await d.from('investments').select('*').eq('id', investmentId).maybeSingle();
  if (!inv) return;
  const { data: user } = await d.from('users').select('full_name,email,unsubscribed').eq('id', inv.user_id).maybeSingle();
  if (!user?.email || user.unsubscribed) return;
  await send(user.email, 'Your WAH investment is now active',
    `Hello ${user.full_name || 'Client'},\n\nYour M-PESA payment was received and your investment is active.\n\n` +
    `Reference: ${inv.investment_reference}\nPackage: ${inv.package_name}\nAmount invested: ${kes(inv.principal_amount)}\n` +
    `Interest rate: ${inv.annual_interest_rate}% per annum (${inv.duration_months} months)\nExpected interest: ${kes(inv.interest_amount)}\n` +
    `Maturity amount: ${kes(inv.maturity_amount)}\nM-PESA receipt: ${inv.mpesa_receipt}\nMaturity date: ${fmtDate(inv.maturity_date)}\n\n` +
    `You can request a withdrawal after the maturity date. Withdrawals are reviewed and paid manually by our team; the withdrawal fee is KES 0.\n\nGWENO Support`);
}

export async function sendWithdrawalEmail(d, withdrawalId, status) {
  const { data: wd } = await d.from('investment_withdrawals').select('*').eq('id', withdrawalId).maybeSingle();
  if (!wd) return;
  const { data: user } = await d.from('users').select('full_name,email,unsubscribed').eq('id', wd.user_id).maybeSingle();
  if (!user?.email || user.unsubscribed) return;
  const lines = {
    pending_admin_approval: 'We received your withdrawal request. It is waiting for administrator review. No payout has been made yet.',
    approved: 'Your withdrawal was approved. Our team will now send the payout to your M-PESA number manually. You will be notified when it is paid.',
    processing: 'Your withdrawal is being processed by our team.',
    rejected: `Your withdrawal request was not approved.${wd.admin_notes ? `\nReason: ${wd.admin_notes}` : ''}\nYour investment remains available and you may submit a new request.`,
    paid: `Your payout has been sent to your M-PESA number.\nM-PESA receipt: ${wd.payout_receipt}`,
  };
  await send(user.email, status === 'paid' ? 'Your investment payout has been sent' : 'Investment withdrawal update',
    `Hello ${user.full_name || 'Client'},\n\n${lines[status] || `Status: ${status}`}\n\nAmount: ${kes(wd.net_amount)} (withdrawal fee: KES 0)\n\nGWENO Support`);
}

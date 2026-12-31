import { createClient } from '@supabase/supabase-js';
import { TASKS } from '../../lib/tasks';
import { verifyUnsubToken } from '../../lib/unsubToken';
import { sendApprovalEmail } from '../../lib/approvalEmail';
import { isEmail, isPhone, nonEmpty, isPositiveNumber, clean } from '../../lib/validate';
import { hashPassword, verifyPassword } from '../../lib/password';
import { issueToken, verifyToken, issueResetToken, verifyResetToken, peekUid } from '../../lib/token';
import { computeXp, levelInfo } from '../../lib/gamification';
import { sendResetEmail } from '../../lib/resetEmail';
import { createEmailTransport } from '../../lib/emailTransport';
import { getWithdrawalFee, isSupportedWithdrawalMethod } from '../../lib/withdrawalFees';
import { FEES } from '../../lib/fees';
import { findActiveWithdrawal, ACTIVE_WITHDRAWAL_MESSAGE, sendWithdrawalEmails } from '../../lib/withdrawalAuto';
import { completeStk } from '../../lib/mpesaStore';
import { sendSubscriptionEmail } from '../../lib/subscriptionEmail';

function getAdmin() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );
}

const ONE_MONTH_MS = 30 * 24 * 60 * 60 * 1000;
const PREMIUM_FEE = Number(FEES.premiumSubscriptionKes || 0);
const AGENT_REWARD_MILESTONE = 10;
const AGENT_REWARD_KES = 25000;
const AGENT_CLIENT_COMMISSION_KES = 434;

async function awardClientReferral(db, referredUser) {
  const referrerId = referredUser?.referred_by;
  if (!referrerId || String(referrerId) === String(referredUser.id)) return null;
  const { data: referrer, error: lookupError } = await db.from('users')
    .select('id,full_name,email,balance,referral_count,task_submissions').eq('id', referrerId).maybeSingle();
  if (lookupError) throw lookupError;
  if (!referrer || referrer.task_submissions?._agent?.status === 'active') return null;

  const refSubs = { ...(referrer.task_submissions || {}) };
  const rewarded = { ...(refSubs._clientReferralRewards || {}) };
  const referredId = String(referredUser.id);
  if (rewarded[referredId]) return { alreadyRewarded: true, referrer };

  rewarded[referredId] = { amount: 70, at: Date.now() };
  refSubs._clientReferralRewards = rewarded;
  const { data: updatedReferrer, error: rewardError } = await db.from('users').update({
    balance: Number(referrer.balance || 0) + 70,
    referral_count: Number(referrer.referral_count || 0) + 1,
    task_submissions: refSubs,
  }).eq('id', referrer.id).select('id,full_name,email,balance,referral_count').single();
  if (rewardError) throw rewardError;

  if (updatedReferrer?.email) {
    try {
      const mailer = createEmailTransport('transactional');
      await mailer.sendMail({
        to: updatedReferrer.email,
        subject: 'You earned KES 70 from a successful GWENO referral',
        text: `Hello ${updatedReferrer.full_name || 'Client'},\n\nYour referral has successfully activated their GWENO account. KES 70 has been credited to your main earnings balance.\n\nReferral: ${referredUser.full_name || 'New client'}\nReward: KES 70\nYour updated balance: KES ${Number(updatedReferrer.balance || 0).toLocaleString('en-KE')}\n\nThank you for growing GWENO.\nGWENO Team`,
      });
      try { mailer.close(); } catch (_) {}
    } catch (mailError) { console.error('[client-referral-reward-email]', mailError?.message || mailError); }
  }
  return { referrer: updatedReferrer };
}

function applyAgentMilestoneRewards(agent, qualifiedCount) {
  const count = Math.max(0, Math.floor(Number(qualifiedCount) || 0));
  const earnedMilestones = Array.isArray(agent.rewardedMilestones) ? agent.rewardedMilestones.map(Number) : [];
  const eligibleMilestones = Math.floor(count / AGENT_REWARD_MILESTONE);
  let rewardsAdded = 0;
  for (let milestone = 1; milestone <= eligibleMilestones; milestone++) {
    if (earnedMilestones.includes(milestone)) continue;
    earnedMilestones.push(milestone); rewardsAdded += AGENT_REWARD_KES;
  }
  agent.rewardedMilestones = earnedMilestones.sort((a,b) => a-b);
  if (rewardsAdded > 0) {
    agent.availableCommission = Number(agent.availableCommission || 0) + rewardsAdded;
    agent.totalCommissionEarned = Number(agent.totalCommissionEarned || 0) + rewardsAdded;
    agent.lastRewardAddedAt = Date.now();
  }
  return { rewardsAdded, milestones: agent.rewardedMilestones };
}

// ── Bulk withdrawal (balances ≥ KES 25,000 → bank only) ───────────────────────
const BULK_THRESHOLD_KES  = 1500;   // at/above this, standard M-Pesa is unavailable
const BANK_FEE_USD        = 25;      // "other countries" withdrawal fee (converted live to KES)
const MPESA_FEE_KES       = 650;     // one previously-paid M-Pesa withdrawal fee
const MAX_FEE_DEDUCTIONS  = 3;       // admin may credit up to three KES 650 fees (KES 1,950)
const DEFAULT_TILL        = process.env.MPESA_TILL || '1545320';  // M-Pesa Buy Goods till (admin-editable)

// Live USD→KES rate (never hardcoded). Fetched per request; falls back to a
// clearly-flagged approximate value only if the rate service is unreachable so
// the flow never hard-fails.
async function fetchUsdToKes() {
  try {
    const r = await fetch('https://open.er-api.com/v6/latest/USD', { signal: AbortSignal.timeout(6000) });
    const j = await r.json();
    const kes = Number(j?.rates?.KES);
    if (kes && kes > 0) return { rate: kes, live: true };
  } catch (_) { /* fall through to fallback */ }
  return { rate: 129, live: false };
}

// Server-authoritative bulk fee breakdown. The user declares how many M-Pesa
// withdrawal fees they've paid; the credited count is always clamped to
// [0, MAX_FEE_DEDUCTIONS] server-side so no one can claim more than two. The
// recorded history is returned alongside for auditing/transparency.
async function computeBulkQuote(u, declaredFees) {
  const balance      = Number(u.balance || 0);
  const subs         = u.task_submissions || {};
  const recordedFees = Math.max(0, Number(subs._mpesaFeesPaid || 0));
  // The admin-verified count drives the credit (up to MAX_FEE_DEDUCTIONS = 3).
  // The client's own declaration is kept for reference but can't raise the
  // credit, so clients can't over-claim — the admin decides how many apply.
  const declared     = Math.max(0, Math.floor(Number(declaredFees) || 0));
  const eligible     = Math.max(0, Math.min(recordedFees, MAX_FEE_DEDUCTIONS));
  const { rate, live } = await fetchUsdToKes();
  const convertedKes = Math.round(BANK_FEE_USD * rate);
  const deductionKes = eligible * MPESA_FEE_KES;
  const amountDueKes = Math.max(0, convertedKes - deductionKes);
  return {
    balance, feeUsd: BANK_FEE_USD, rate: Math.round(rate * 100) / 100, rateLive: live,
    convertedKes, recordedFees, declaredFees: declared, eligibleDeductions: eligible,
    perFeeKes: MPESA_FEE_KES, maxDeductions: MAX_FEE_DEDUCTIONS,
    deductionKes, amountDueKes,
  };
}

// The password hash is never returned in any response (not even to the admin
// panel) so it can't leak or be accidentally re-submitted. Admins reset
// passwords via a write-only "new password" field.
function norm(row) {
  if (!row) return null;
  const subs = row.task_submissions ?? {};

  const actAt      = subs._act ?? null;
  const actExpires = actAt ? actAt + ONE_MONTH_MS : null;
  const activated  = actAt !== null && (!actExpires || Date.now() <= actExpires);

  const paidAt      = row.premium_paid_at ?? null;
  const premExpires = paidAt ? paidAt + ONE_MONTH_MS : null;
  const premium     = (row.premium ?? false) && paidAt !== null && (!premExpires || Date.now() <= premExpires);

  const suspended     = subs._suspended ?? false;
  const suspendedAt   = subs._suspendedAt ?? null;
  const suspendReason = subs._suspendReason ?? '';

  const quiz  = subs._quiz  ?? null;
  const ptest = subs._ptest ?? null;

  // Extended profile fields live in task_submissions._profile (no schema change,
  // mirrors the existing _act/_quiz/_suspended pattern).
  const profile = subs._profile ?? {};

  return {
    id:               row.id,
    fullName:         row.full_name        ?? '',
    email:            row.email            ?? '',
    phone:            row.phone            ?? '',
    country:          row.country          ?? '',
    password:         '',
    username:         profile.username     ?? '',
    avatar:           profile.avatar       ?? '',
    address:          profile.address      ?? '',
    postalCode:       profile.postalCode   ?? '',
    state:            profile.state        ?? '',
    activated,
    activatedAt:      actAt,
    activatedExpiresAt: actExpires,
    premium,
    premiumPaidAt:    paidAt,
    premiumExpiresAt: premExpires,
    balance:          Number(row.balance   ?? 0),
    referralCount:   Number(row.referral_count  ?? 0),
    referredBy:      row.referred_by      ?? null,
    completedTasks:  Number(row.completed_tasks ?? 0),
    activeBids:      Number(row.active_bids     ?? 0),
    taskSubmissions: row.task_submissions  ?? {},
    createdAt:       row.created_at,
    suspended,
    suspendedAt,
    suspendReason,
    quizDone:        quiz !== null,
    quizScore:       Number(quiz?.score  ?? 0),
    quizEarned:      Number(quiz?.earned ?? 0),
    premiumBalance:  Number(subs._pbal   ?? 0),
    premiumTestDone: ptest !== null,
    premiumTestScore: Number(ptest?.score ?? 0),
    mpesaFeesPaid:   Math.max(0, Number(subs._mpesaFeesPaid ?? 0)),
    streak:          Math.max(0, Number(subs._streak?.count ?? 0)),
    lastLoginDay:    subs._streak?.lastDay ?? null,
    notifications:   Array.isArray(subs._notifs) ? subs._notifs : [],
    agent:            subs._agent ?? null,
    agentReferralCode: subs._agent?.code ?? null,
  };
}

function maskWithdrawalPhone(phone, country = '') {
  const raw = String(phone || '').trim();
  if (!raw) return '';
  const prefix = raw.startsWith('+') ? '+' : '';
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  const visibleStart = String(country || '').trim().toLowerCase() === 'kenya' ? 2 : 3;
  if (digits.length <= visibleStart + 2) return `${prefix}${'*'.repeat(Math.max(1, digits.length - 2))}`;
  return `${prefix}${digits.slice(0, visibleStart)}*****${digits.slice(-2)}`;
}

function maskBankAccount(accountNumber) {
  const raw = String(accountNumber || '').trim();
  if (!raw) return '';
  const chars = raw.replace(/\s+/g, '');
  if (chars.length <= 4) return '*'.repeat(chars.length);
  return `${chars.slice(0, 2)}****${chars.slice(-2)}`;
}

function parseBankWithdrawal(row) {
  const raw = String(row?.id_number || '');
  if (!raw.startsWith('__BANK_WITHDRAWAL__')) return null;
  try {
    const bank = JSON.parse(raw.slice('__BANK_WITHDRAWAL__'.length));
    if (bank && bank.kind === 'bank') return bank;
  } catch (_) { /* legacy/non-bank value */ }
  return null;
}

function parseAgentCommission(row) {
  const raw = String(row?.id_number || '');
  if (!raw.startsWith('__AGENT_COMMISSION__')) return null;
  try { const payload = JSON.parse(raw.slice('__AGENT_COMMISSION__'.length)); return payload && payload.kind === 'agent_commission' ? payload : null; } catch (_) { return null; }
}

function normWd(row) {
  if (!row) return null;
  const agentCommission = parseAgentCommission(row);
  const parsedBank = parseBankWithdrawal(row);
  // Agent withdrawal details are stored in the metadata marker. Do not treat
  // every agent request as a bank transfer: M-Pesa agent requests use the same
  // marker but carry a phone number and National ID instead.
  const agentBank = agentCommission?.method === 'bank' ? agentCommission : null;
  const bank = parsedBank || agentBank;
  const country = bank?.country || row.country || '';
  const isAgentCommission = Boolean(agentCommission);
  const isAgentMpesa = isAgentCommission && agentCommission.method === 'mpesa';
  return {
    id:          row.id,
    userId:      row.user_id,
    fullName:    row.full_name,
    // The admin panel needs the complete destination number to verify and pay
    // agent M-Pesa requests. Ordinary client withdrawal numbers remain masked.
    phone:       isAgentMpesa ? (agentCommission.phone || row.phone || '') : maskWithdrawalPhone(row.phone, country),
    rawPhone:    row.phone || '',
    idNumber:    isAgentMpesa ? (agentCommission.nationalId || '') : (bank || isAgentCommission ? '' : row.id_number),
    isAgentCommission,
    agentCountry: agentCommission?.country || '',
    amount:      Number(row.amount || 0),
    status:      row.status      ?? 'pending',
    rejectReason: row.reject_reason ?? '',
    deadline:    row.deadline,
    requestedAt: row.requested_at,
    updatedAt:   row.updated_at  ?? null,
    withdrawalMethod: isAgentMpesa ? 'safaricom' : (bank ? 'bank' : (row.withdrawal_method || 'mpesa')),
    bankName: bank?.bankName || '',
    accountName: bank?.accountName || '',
    accountNumber: bank ? String(bank.accountNumber || '') : '',
    branch: bank?.branch || '',
    swift: bank?.swift || '',
    country,
  };
}

function normManualWd(row) {
  if (!row) return null;
  return {
    id:        row.id,
    name:      row.full_name ?? '',
    phone:     row.phone_masked ?? '',
    country:   row.country ?? '',
    amount:    Number(row.amount || 0),
    status:    row.status ?? 'pending',
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? null,
    isDemo:   !!row.is_demo,
  };
}

function validManualWithdrawalStatus(status) {
  return ['pending', 'successful', 'failed'].includes(String(status || '').toLowerCase());
}

function cleanManualWithdrawalName(value) {
  return clean(value, 80).trim();
}

function cleanMaskedPhone(value) {
  return clean(value, 30).trim();
}

// Always show a recent-looking posted date (within the last 6 days), stable
// per task and relative to today, so the marketplace never looks stale. Runs
// server-side on every request, so the dates refresh automatically each day —
// the real `created_at` is kept separately for expiry/ordering logic.
function freshDatePosted(row) {
  const key = String(row.id ?? row.title ?? '');
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  const d = new Date();
  d.setDate(d.getDate() - (h % 6)); // 0 to 5 days ago
  return d.toLocaleDateString('en-KE', { year: 'numeric', month: 'short', day: 'numeric' });
}

// A rolling future deadline (7 to 14 days out), stable per task and relative to
// today, so admin-created tasks always show a due date that stays in the future.
function freshDueDate(row) {
  const key = String(row.id ?? row.title ?? '');
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  const d = new Date();
  d.setDate(d.getDate() + 7 + (h % 8)); // 7 to 14 days ahead
  return d.toLocaleDateString('en-KE', { year: 'numeric', month: 'short', day: 'numeric' });
}

// Proposals are capped at a small word count to avoid bulk text (mirrors the
// client-side limit on the application form).
function clampWords(s, max = 40) {
  const t = String(s || '').trim();
  const words = t.split(/\s+/).filter(Boolean);
  return words.length <= max ? t : words.slice(0, max).join(' ');
}

// Admin-managed task (stored in the `tasks` table). Shape matches lib/tasks.js
// so it can be shown on the dashboard alongside the built-in tasks.
function normTask(row) {
  if (!row) return null;
  return {
    id:          row.id,
    title:       row.title       ?? '',
    description: row.description ?? '',
    category:    row.category    ?? 'General',
    poster:      row.poster      ?? 'Gweno Hub',
    location:    row.location    ?? 'Remote',
    questions:   Array.isArray(row.questions) ? row.questions : [],
    payment:     Number(row.payment ?? 0),   // reward
    slots:       Number(row.slots   ?? 0),    // limit (0 = unlimited)
    claimed:     Number(row.claimed ?? 0),
    active:      row.active ?? true,
    datePosted:  freshDatePosted(row),
    dueDate:     freshDueDate(row),
    createdAt:   row.created_at,
    // User-posted marketplace tasks encode the creator in the id: "<uid>~<rand>".
    userPosted:  String(row.id || '').includes('~'),
    creatorId:   String(row.id || '').includes('~') ? String(row.id).split('~')[0] : null,
  };
}

function normSub(row) {
  if (!row) return null;
  return {
    id:        row.id,
    userId:    row.user_id,
    email:     row.user_email,
    name:      row.user_name,
    taskId:    row.task_id,
    taskTitle: row.task_title,
    reward:    Number(row.reward || 0),
    note:      row.note   ?? '',
    status:    row.status ?? 'pending',
    reason:    row.reason ?? '',
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? null,
  };
}

// Task application / proposal (stored in the `applications` table).
function normApp(row) {
  if (!row) return null;
  return {
    id:        row.id,
    userId:    row.user_id,
    email:     row.user_email,
    name:      row.user_name,
    taskId:    row.task_id,
    taskTitle: row.task_title,
    message:   row.message ?? '',
    extra:     row.extra   ?? '',
    status:    row.status  ?? 'pending',
    reason:    row.reason  ?? '',
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? null,
  };
}

function normAction(row) {
  if (!row) return null;
  return {
    id:        row.id,
    action:    row.action ?? '',
    entity:    row.entity ?? '',
    entityId:  row.entity_id ?? '',
    detail:    row.detail ?? '',
    actor:     row.actor  ?? 'admin',
    createdAt: row.created_at,
  };
}

// Best-effort audit-trail write. Never throws (a missing table must not break
// the action it is logging).
async function logAction(db, { action, entity, entityId, detail }) {
  try {
    await db.from('admin_actions').insert({
      action, entity, entity_id: entityId != null ? String(entityId) : null, detail: detail || '',
    });
  } catch (_) { /* audit is best-effort */ }
}

// In-app notification for a user. Stored in task_submissions._notifs (capped)
// so no schema change is needed. Best-effort; never throws.
async function pushNotif(db, userId, { type, title, body }) {
  if (!userId) return;
  try {
    const { data: u } = await db.from('users').select('task_submissions').eq('id', userId).maybeSingle();
    if (!u) return;
    const subs = { ...(u.task_submissions || {}) };
    const list = Array.isArray(subs._notifs) ? subs._notifs : [];
    list.unshift({ id: `${Date.now()}${Math.random().toString(36).slice(2, 6)}`, type, title, body: body || '', read: false, at: Date.now() });
    subs._notifs = list.slice(0, 40);
    await db.from('users').update({ task_submissions: subs }).eq('id', userId);
  } catch (_) { /* best-effort */ }
}

// ── Rate limiting (Supabase-backed fixed window; no external service) ─────────
// Fails OPEN: if the `rate_limits` table is missing or any query errors, we
// never block, so this can't lock legitimate users out.
function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown';
}
function tooManyMsg(retryAfter) {
  const mins = Math.max(1, Math.ceil((retryAfter || 60) / 60));
  return `Too many attempts. Please try again in about ${mins} minute${mins === 1 ? '' : 's'}.`;
}
async function rlCheck(db, bucket, limit, windowMs) {
  try {
    const { data: row } = await db.from('rate_limits').select('count,window_start').eq('bucket', bucket).maybeSingle();
    if (!row) return { blocked: false };
    const elapsed = Date.now() - new Date(row.window_start).getTime();
    if (elapsed > windowMs) return { blocked: false };
    if (row.count >= limit) return { blocked: true, retryAfter: Math.ceil((windowMs - elapsed) / 1000) };
    return { blocked: false };
  } catch (_) { return { blocked: false }; }
}
async function rlHit(db, bucket, windowMs) {
  try {
    const now = Date.now();
    const { data: row } = await db.from('rate_limits').select('count,window_start').eq('bucket', bucket).maybeSingle();
    if (!row || now - new Date(row.window_start).getTime() > windowMs) {
      await db.from('rate_limits').upsert({ bucket, count: 1, window_start: new Date(now).toISOString() });
    } else {
      await db.from('rate_limits').update({ count: row.count + 1 }).eq('bucket', bucket);
    }
  } catch (_) { /* best-effort */ }
}
async function rlClear(db, bucket) {
  try { await db.from('rate_limits').delete().eq('bucket', bucket); } catch (_) {}
}

// Ops that act on a single user's own data. For these we IGNORE any user id in
// the request body and derive the authenticated user id from the signed session
// token, so a caller can never read or modify another user's data.
const USER_SCOPED = new Set([
  'getUser', 'activateUser', 'awardQuiz', 'awardPremiumTest',
  'upgradePremiumWithBalance', 'activateWithBalance', 'upgradeToPremium',
  'submitTask', 'createBid', 'createWithdrawal', 'getWithdrawal',
  'updateWithdrawal', 'listUserSubmissions', 'listUserApplications',
  'createApplication',
  'updateProfile', 'updateAvatar', 'changeContact', 'deleteAccount',
  'recordMpesaFee', 'bulkWithdrawalQuote', 'submitBulkWithdrawal', 'checkWithdrawalEligibility',
  'submitReview', 'checkPremiumEligibility', 'submitAgentApplication', 'getAgentDashboard', 'requestAgentCommissionWithdrawal',
]);

export const config = { api: { bodyParser: { sizeLimit: '8mb' } } };

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  const db = getAdmin();
  const { op, ...p } = req.body;

  // Authenticate + authorize user-scoped ops from the token (not the body).
  if (USER_SCOPED.has(op)) {
    const uid = verifyToken(p.authToken);
    if (!uid) return res.status(401).json({ error: 'Unauthorized', authRequired: true });
    p.userId = uid;   // ops read userId
    p.id     = uid;   // getUser reads id
    delete p.email;   // force uid-based lookups (no email-based bypass)
  }

  try {
    switch (op) {

      case 'registerUser': {
        // Rate-limit mass sign-ups per IP (lenient — abuse only). Fails open.
        {
          const bucket = `register:${clientIp(req)}`;
          const chk = await rlCheck(db, bucket, 30, 60 * 60 * 1000); // 30 / hour
          if (chk.blocked) return res.json({ success: false, message: tooManyMsg(chk.retryAfter) });
          await rlHit(db, bucket, 60 * 60 * 1000);
        }

        const { activated, premium, premiumPaidAt, balance,
                referralCount } = p;
        let referredBy = p.referredBy || null;
        const requestedAgentCode = clean(p.agentCode, 40).toUpperCase();
        if (requestedAgentCode) {
          const { data: possibleAgents } = await db.from('users').select('id,task_submissions');
          const foundAgent = (possibleAgents || []).find(x => String(x.task_submissions?._agent?.code || '').toUpperCase() === requestedAgentCode && x.task_submissions?._agent?.status === 'active');
          if (foundAgent) referredBy = foundAgent.id;
        }

        // Server-side validation + sanitization (authoritative — never trust
        // the client). Reject malformed input before touching the database.
        const fullName = clean(p.fullName, 80);
        const email    = clean(p.email, 120).toLowerCase();
        const phone    = clean(p.phone, 20);
        const country  = clean(p.country, 60);
        const universityCollege = clean(p.universityCollege || '', 120);
        const password = String(p.password ?? '');
        if (!nonEmpty(fullName)) return res.json({ success: false, message: 'Full name is required.' });
        if (!isEmail(email))     return res.json({ success: false, message: 'A valid email address is required.' });
        if (!isPhone(phone))     return res.json({ success: false, message: 'A valid phone number is required.' });
        if (!nonEmpty(country))  return res.json({ success: false, message: 'Please select a country.' });
        if (password.length < 8) return res.json({ success: false, message: 'Password must be at least 8 characters.' });

        // One account per email (case-insensitive)
        const { data: existing } = await db.from('users')
          .select('id').ilike('email', email).limit(1);
        if (existing && existing.length) return res.json({ success: false, message: 'Email already registered.' });

        const id = Date.now().toString();
        // Store optional University/College in task_submissions._profile (no schema migration).
        const initialSubs = universityCollege
          ? { _profile: { universityCollege } }
          : {};
        const { data, error } = await db.from('users').insert({
          id, full_name: fullName, email, phone, country, password: hashPassword(password),
          activated, premium, premium_paid_at: premiumPaidAt,
          balance, referral_count: referralCount, referred_by: referredBy,
          completed_tasks: 0, active_bids: 0, task_submissions: initialSubs,
        }).select().single();

        if (error) return res.json({ success: false, message: error.message });

        if (referredBy && referredBy !== id) {
          // Ordinary client referral rewards are issued only after the referred
          // client completes the KES 50 activation flow. Active-agent notices remain separate.
          // Registration email goes only to the direct referrer when that referrer is an active agent.
          // Ancestor agents receive commission emails only after a qualifying withdrawal approval.
          try {
            const { data: directReferrer } = await db.from('users')
              .select('id,full_name,email,task_submissions').eq('id', referredBy).maybeSingle();
            if (directReferrer?.task_submissions?._agent?.status === 'active' && directReferrer.email) {
              await createEmailTransport('support').sendMail({
                to: directReferrer.email,
                subject: 'A client joined through your Gweno agent link',
                text: `Hello ${directReferrer.full_name || 'Agent'},\n\nA new client, ${fullName}, has registered directly through your agent referral link. This registration does not yet earn commission. The client qualifies when their withdrawal is approved by the Gweno Hub admin team.\n\nGweno Hub Team`,
              });
            }
          } catch (referralMailError) { console.error('[agent-referral-join-email]', referralMailError?.message || referralMailError); }
        }

        return res.json({ success: true, user: norm(data), authToken: issueToken(data.id) });
      }

      case 'migrateUser': {
        const u = p.user;
        if (!u?.id) return res.json({ data: null });

        // Return existing record if already in Supabase (by id or email)
        const { data: byId } = await db.from('users')
          .select('*').eq('id', u.id).maybeSingle();
        if (byId) return res.json({ data: norm(byId), authToken: issueToken(byId.id) });

        const { data: byEmail } = await db.from('users')
          .select('*').eq('email', u.email).maybeSingle();
        if (byEmail) return res.json({ data: norm(byEmail), authToken: issueToken(byEmail.id) });

        const { data: inserted, error: insertErr } = await db.from('users').insert({
          id:               u.id,
          full_name:        u.fullName        ?? u.full_name        ?? '',
          email:            u.email           ?? '',
          phone:            u.phone           ?? '',
          country:          u.country         ?? '',
          password:         u.password        ?? '',
          activated:        Boolean(u.activated),
          premium:          Boolean(u.premium),
          premium_paid_at:  u.premiumPaidAt   ?? u.premium_paid_at  ?? null,
          balance:          Number(u.balance  ?? 0),
          referral_count:   Number(u.referralCount ?? u.referral_count ?? 0),
          referred_by:      u.referredBy      ?? u.referred_by      ?? null,
          completed_tasks:  Number(u.completedTasks ?? u.completed_tasks ?? 0),
          active_bids:      Number(u.activeBids     ?? u.active_bids     ?? 0),
          task_submissions: u.taskSubmissions ?? u.task_submissions  ?? {},
        }).select().single();

        if (insertErr) return res.json({ data: null, error: insertErr.message });
        return res.json({ data: norm(inserted), authToken: issueToken(inserted.id) });
      }

      case 'loginUser': {
        const email    = clean(p.email, 120).toLowerCase();
        const password = String(p.password ?? '');
        if (!isEmail(email) || !password) return res.json({ success: false, message: 'Invalid email or password.' });

        // Brute-force protection per account: block after too many FAILED
        // attempts in the window (keyed by email, not IP, to avoid punishing
        // users behind shared/carrier IPs). Successful logins reset the counter.
        const WINDOW = 15 * 60 * 1000;
        const rlBucket = `login:${email}`;
        const chk = await rlCheck(db, rlBucket, 10, WINDOW); // 10 failures / 15 min
        if (chk.blocked) return res.json({ success: false, message: tooManyMsg(chk.retryAfter) });

        // Look up by email (case-insensitive), then verify the password against
        // its hash. Never query by password directly.
        const { data: rows } = await db.from('users').select('*').ilike('email', email).limit(5);
        const data = (rows || []).find(r => String(r.email).toLowerCase() === email);
        if (!data) { await rlHit(db, rlBucket, WINDOW); return res.json({ success: false, message: 'Invalid email or password.' }); }

        const { ok, legacy } = verifyPassword(password, data.password);
        if (!ok) { await rlHit(db, rlBucket, WINDOW); return res.json({ success: false, message: 'Invalid email or password.' }); }

        // Success — clear the failure counter, then upgrade any legacy plaintext
        // password to a hash.
        await rlClear(db, rlBucket);
        if (legacy) {
          try { await db.from('users').update({ password: hashPassword(password) }).eq('id', data.id); } catch (_) {}
        }
        return res.json({ success: true, user: norm(data), authToken: issueToken(data.id) });
      }

      case 'requestPasswordReset': {
        // Public. Always responds the same way so it never reveals whether an
        // account exists (no user enumeration). Rate-limited per email + per IP
        // to prevent email bombing / abuse.
        const email = clean(p.email, 120).toLowerCase();
        const genericOk = { success: true };
        if (!isEmail(email)) return res.json(genericOk);

        const WINDOW = 60 * 60 * 1000;
        const ipBucket    = `pwreset-ip:${clientIp(req)}`;
        const emailBucket = `pwreset-email:${email}`;
        const ipChk = await rlCheck(db, ipBucket, 12, WINDOW);   // 12 / hr / IP
        const emChk = await rlCheck(db, emailBucket, 5, WINDOW);  //  5 / hr / email
        if (ipChk.blocked || emChk.blocked) return res.json(genericOk);
        await rlHit(db, ipBucket, WINDOW);
        await rlHit(db, emailBucket, WINDOW);

        const { data: rows } = await db.from('users')
          .select('id,email,full_name,password').ilike('email', email).limit(5);
        const u = (rows || []).find(r => String(r.email).toLowerCase() === email);
        if (u) {
          const token = issueResetToken(u.id, u.password);
          const configuredBase = process.env.PUBLIC_BASE_URL || process.env.NEXT_PUBLIC_BASE_URL;
          const requestHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
          const requestProto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
          const base = String(configuredBase || (requestHost ? `${requestProto}://${requestHost}` : 'https://gweno.business')).replace(/\/$/, '');
          const resetUrl = `${base}/reset-password?token=${encodeURIComponent(token)}`;
          const delivery = await sendResetEmail({ userEmail: u.email, userName: u.full_name, resetUrl });
          if (!delivery?.success) {
            console.error('[password-reset] email delivery failed:', delivery?.message || 'Unknown mail error');
            // The message is generic and does not reveal whether the account exists.
            return res.status(503).json({ success: false, message: 'We could not send the reset email right now. Please try again shortly.' });
          }
        }
        return res.json(genericOk);
      }

      case 'resetPassword': {
        // Public. Verifies the reset token against the user's CURRENT password
        // hash (so the link is single-use + 30-min), then sets the new password.
        const token       = String(p.token || '');
        const newPassword = String(p.newPassword ?? '');
        const badLink = { success: false, error: 'This reset link is invalid or has expired. Please request a new one.' };
        if (newPassword.length < 8) return res.json({ success: false, error: 'Password must be at least 8 characters.' });

        const uid = peekUid(token);
        if (!uid) return res.json(badLink);
        const { data: u } = await db.from('users').select('id,password').eq('id', uid).maybeSingle();
        if (!u) return res.json(badLink);

        const verified = verifyResetToken(token, u.password);
        if (!verified || verified !== String(u.id)) return res.json(badLink);

        const { error } = await db.from('users').update({ password: hashPassword(newPassword) }).eq('id', u.id);
        if (error) return res.json({ success: false, error: 'Could not reset your password. Please try again.' });
        return res.json({ success: true });
      }

      case 'getUser': {
        const { data } = await db.from('users')
          .select('*').eq('id', p.id).maybeSingle();
        return res.json({ data: norm(data) });
      }

      case 'activateUser': {
        const { userId, amountPaid } = p;
        const { data: u } = await db.from('users')
          .select('*').eq('id', userId).maybeSingle();
        if (!u) return res.json({ data: null });

        const updatedSubs = { ...(u.task_submissions || {}), _act: Date.now() };
        const { data: updated } = await db.from('users').update({
          activated:        true,
          task_submissions: updatedSubs,
          balance:          (u.balance || 0) + Number(amountPaid),
        }).eq('id', userId).select().single();

        try { if (updated?.email) await createEmailTransport('subscription').sendMail({ to: updated.email, subject: 'Your Gweno Hub account is activated', text: `Hello ${updated.full_name || 'Client'},\n\nYour Gweno Hub account has been activated successfully. Your activation fee of KSh 50 has been applied. You can now sign in and continue to your dashboard.\n\nDashboard: ${(process.env.PUBLIC_BASE_URL || 'https://gweno.business').replace(/\/$/, '')}/dashboard\n\nGweno Hub Team` }); } catch (e) { console.error('[activation-confirmation-email]', e?.message || e); }

        if (updated && u.referred_by && u.referred_by !== userId) {
          try { await awardClientReferral(db, { ...u, id: userId }); }
          catch (referralError) { console.error('[activateUser-referral]', referralError?.message || referralError); }
        }

        return res.json({ data: norm(updated) });
      }

      case 'awardQuiz': {
        const { userId, correctCount } = p;
        const count  = Math.max(0, Math.min(5, Number(correctCount) || 0));
        const earned = count * 10;
        const { data: u } = await db.from('users')
          .select('*').eq('id', userId).maybeSingle();
        if (!u) return res.json({ data: null });

        const subs = { ...(u.task_submissions || {}) };
        if (subs._quiz) return res.json({ data: norm(u) });   // already claimed

        subs._quiz = { score: count, earned, at: Date.now() };
        const { data: updated } = await db.from('users').update({
          task_submissions: subs,
          balance:          (u.balance || 0) + earned,
        }).eq('id', userId).select().single();
        return res.json({ data: norm(updated) });
      }

      case 'awardPremiumTest': {
        const { userId, correctCount } = p;
        const count  = Math.max(0, Math.min(5, Number(correctCount) || 0));
        const earned = count * 42;
        const { data: u } = await db.from('users')
          .select('*').eq('id', userId).maybeSingle();
        if (!u) return res.json({ data: null });

        const subs = { ...(u.task_submissions || {}) };
        if (subs._ptest) return res.json({ data: norm(u) });   // already taken

        subs._ptest = { score: count, earned, at: Date.now() };
        subs._pbal  = Number(subs._pbal || 0) + earned;
        const { data: updated } = await db.from('users').update({
          task_submissions: subs,
        }).eq('id', userId).select().single();
        return res.json({ data: norm(updated) });
      }

      case 'upgradePremiumWithBalance': {
        const { userId } = p;
        const { count: approvedWithdrawalCount, error: withdrawalCheckError } = await db.from('withdrawal_requests')
          .select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('status', 'approved');
        if (withdrawalCheckError || Number(approvedWithdrawalCount || 0) < 1) return res.json({ data: null, error: 'You can subscribe to Premium only after the admin approves your withdrawal.' });
        const { data: u } = await db.from('users')
          .select('*').eq('id', userId).maybeSingle();
        if (!u) return res.json({ data: null });

        const subs     = { ...(u.task_submissions || {}) };
        const pbal     = Number(subs._pbal || 0);
        if (pbal < PREMIUM_FEE) return res.json({ data: null, error: `You need at least KES ${PREMIUM_FEE} in your Premium balance to subscribe.` });
        const consumed = PREMIUM_FEE;
        subs._pbal     = pbal - consumed;
        const { data: updated, error: updateError } = await db.from('users').update({
          premium:          true,
          premium_paid_at:  Date.now(),
          task_submissions: subs,
        }).eq('id', userId).select().single();
        if (updateError) return res.json({ data: null, error: updateError.message });
        try { if (updated?.email) await createEmailTransport('transactional').sendMail({ to: updated.email, subject: 'Your Gweno Hub Premium Is Active', text: `Hello ${updated.full_name || 'Client'},\n\nYour Premium subscription is now active. KES ${PREMIUM_FEE} has been applied from your Premium balance.\n\nDashboard: ${(process.env.PUBLIC_BASE_URL || 'https://gweno.business').replace(/\/$/, '')}/dashboard\n\nGWENO Hub Team` }); }
        catch (mailErr) { console.error('[premium-balance-email]', mailErr?.message || mailErr); }
        return res.json({ data: norm(updated) });
      }

      case 'activateWithBalance': {
        const { userId } = p;
        const { data: u } = await db.from('users')
          .select('*').eq('id', userId).maybeSingle();
        if (!u) return res.json({ data: null, error: 'User not found.' });
        const existingAct = Number(u.task_submissions?._act || 0);
        if (existingAct && Date.now() <= existingAct + ONE_MONTH_MS) return res.json({ data: norm(u) });

        const balance  = Number(u.balance || 0);
        if (balance < 50) return res.json({ data: null, error: 'Your balance is below KES 50. Top up the difference before activating.' });
        const consumed = 50;
        const subs = { ...(u.task_submissions || {}), _act: Date.now() };
        const { data: updated } = await db.from('users').update({
          activated:        true,
          task_submissions: subs,
          balance:          balance - consumed,
        }).eq('id', userId).select().single();

        try { if (updated?.email) await createEmailTransport('subscription').sendMail({ to: updated.email, subject: 'Your Gweno Hub account is activated', text: `Hello ${updated.full_name || 'Client'},\n\nYour Gweno Hub account has been activated successfully. Your activation fee of KSh 50 has been deducted from your balance. You can now sign in and continue to your dashboard.\n\nDashboard: ${(process.env.PUBLIC_BASE_URL || 'https://gweno.business').replace(/\/$/, '')}/dashboard\n\nGweno Hub Team` }); } catch (e) { console.error('[activation-confirmation-email]', e?.message || e); }

        if (updated && u.referred_by && u.referred_by !== userId) {
          try { await awardClientReferral(db, { ...u, id: userId }); }
          catch (referralError) { console.error('[activateWithBalance-referral]', referralError?.message || referralError); }
        }
        return res.json({ data: norm(updated) });
      }

      case 'upgradeToPremium': {
        const { count: approvedWithdrawalCount, error: withdrawalCheckError } = await db.from('withdrawal_requests')
          .select('id', { count: 'exact', head: true }).eq('user_id', p.userId).eq('status', 'approved');
        if (withdrawalCheckError || Number(approvedWithdrawalCount || 0) < 1) return res.json({ data: null, error: 'You can subscribe to Premium only after the admin approves your withdrawal.' });
        const { data, error } = await db.from('users').update({
          premium: true, premium_paid_at: Date.now(),
        }).eq('id', p.userId).select().single();
        if (error) return res.json({ data: null, error: error.message });
        try { if (data?.email) await createEmailTransport('transactional').sendMail({ to: data.email, subject: 'Your Gweno Hub Premium Is Active', text: `Hello ${data.full_name || 'Client'},\n\nYour Premium subscription is now active.\n\nDashboard: ${(process.env.PUBLIC_BASE_URL || 'https://gweno.business').replace(/\/$/, '')}/dashboard\n\nGWENO Hub Team` }); }
        catch (mailErr) { console.error('[premium-upgrade-email]', mailErr?.message || mailErr); }
        return res.json({ data: norm(data) });
      }

      case 'submitTask': {
        const { userId, taskId, rewardAmount } = p;
        const key = String(taskId);
        const { data: u } = await db.from('users')
          .select('*').eq('id', userId).maybeSingle();
        if (!u) return res.json({ success: false, message: 'User not found.' });

        const subs = u.task_submissions || {};
        if (subs._agent?.status === 'active') return res.json({ success: false, error: 'Agent accounts cannot participate in ordinary tasks.' });
        if (subs._suspended) return res.json({ success: false, error: 'Your account is on hold. You can still view your balance and request a withdrawal, but earning activities are paused until the hold is released.' });
        if (subs[key]) {
          return res.json({
            success: false,
            alreadySubmitted: true,
            message: `Already submitted on ${new Date(subs[key].submittedAt).toLocaleDateString('en-KE', { dateStyle: 'medium' })}.`,
          });
        }

        // Enforce max 3 completed tasks per rolling 24 hours (server-side).
        const sinceMs = Date.now() - 24 * 60 * 60 * 1000;
        let recentCount = 0;
        for (const [k, v] of Object.entries(subs)) {
          if (k.startsWith('_')) continue;
          const ts = v && v.submittedAt ? new Date(v.submittedAt).getTime() : 0;
          if (ts >= sinceMs) recentCount += 1;
        }
        if (recentCount >= 3) {
          return res.json({
            success: false,
            message: 'You have reached the limit of 3 tasks in a 24-hour period. Please try again after the restriction period elapses.',
          });
        }

        subs[key] = { submittedAt: new Date().toISOString(), reward: rewardAmount };
        const { data: updated } = await db.from('users').update({
          task_submissions: subs,
          completed_tasks:  (u.completed_tasks || 0) + 1,
          balance:          (u.balance || 0) + rewardAmount,
        }).eq('id', userId).select().single();

        return res.json({ success: true, user: norm(updated) });
      }

      case 'createBid': {
        const { data: u } = await db.from('users')
          .select('active_bids,task_submissions').eq('id', p.userId).maybeSingle();
        if (!u) return res.json({ data: null });
        if (u.task_submissions?._agent?.status === 'active') return res.json({ data: null, error: 'Agent accounts cannot participate in ordinary tasks.' });
        if (u.task_submissions?._suspended) return res.json({ data: null, error: 'Your account is on hold. You can still view your balance and request a withdrawal, but earning activities are paused until the hold is released.' });
        const { data } = await db.from('users').update({
          active_bids: (u.active_bids || 0) + 1,
        }).eq('id', p.userId).select().single();
        return res.json({ data: norm(data) });
      }

      case 'checkPremiumEligibility': {
        // The Premium page sends authToken. Resolve the account securely from
        // that token and continue to recognise a previously approved withdrawal
        // after the admin marks it paid.
        const premiumUid = verifyToken(p.authToken);
        if (!premiumUid) return res.status(401).json({ success: false, eligible: false, error: 'Please log in again.' });
        const { count, error } = await db.from('withdrawal_requests').select('id', { count: 'exact', head: true })
          .eq('user_id', premiumUid).in('status', ['approved', 'paid', 'successful', 'success']);
        if (error) return res.json({ success: false, eligible: false, error: 'Could not verify withdrawal approval yet.' });
        return res.json({ success: true, eligible: Number(count || 0) > 0, approvedWithdrawals: Number(count || 0) });
      }

      case 'getWithdrawalFeeQuote': {
        const uid = verifyToken(p.authToken);
        if (!uid) return res.status(403).json({ success: false, error: 'Unauthorized' });
        const method = String(p.method || 'mpesa').toLowerCase();
        if (!['mpesa', 'airtel'].includes(method)) return res.json({ success: false, error: 'Unsupported withdrawal method.' });
        const { data: account, error: accountError } = await db.from('users').select('balance,task_submissions').eq('id', uid).maybeSingle();
        if (accountError || !account) return res.json({ success: false, error: accountError?.message || 'Account not found.' });
        const balance = Math.max(0, Number(account.balance || 0));
        const credits = Array.isArray(account.task_submissions?._unwithdrawnCredits) ? account.task_submissions._unwithdrawnCredits : [];
        const exemptBalance = Math.min(balance, credits.filter(x => x?.sourceType === 'general_knowledge' || String(x?.taskId || '').startsWith('gk_')).reduce((sum, x) => sum + Math.max(0, Number(x.amount || 0)), 0));
        const chargeableBalance = Math.max(0, balance - exemptBalance);
        const fee = chargeableBalance > 0 ? getWithdrawalFee(chargeableBalance, method) : 0;
        return res.json({ success: true, balance, exemptBalance, chargeableBalance, fee: fee == null ? null : fee, fullyExempt: chargeableBalance <= 0 });
      }

      case 'getAvailableVerifiedWithdrawalFee': {
        const uid = verifyToken(p.authToken);
        if (!uid) return res.status(403).json({ success: false, error: 'Unauthorized' });
        if (await findActiveWithdrawal(db, uid)) return res.json({ success: false, error: ACTIVE_WITHDRAWAL_MESSAGE });
        const expectedFee = Number(p.expectedFee);
        let darajaQuery = db.from('mpesa_transactions').select('id,checkout_request_id,amount,purpose,status,verify_status,result_code,result_desc,mpesa_receipt,withdrawal_id,created_at')
          .eq('user_id', uid).eq('purpose', 'withdrawal_fee').eq('status', 'success').is('withdrawal_id', null)
          .order('created_at', { ascending: false }).limit(20);
        if (Number.isFinite(expectedFee) && expectedFee > 0) darajaQuery = darajaQuery.eq('amount', Math.round(expectedFee));
        const { data: darajaFees, error: darajaError } = await darajaQuery;
        if (darajaError) return res.json({ success: false, error: darajaError.message });
        // A confirmed Daraja success (ResultCode 0) does not need a separate
        // admin verification marker. Restrict reuse to the exact fee amount.
        const darajaFee = (darajaFees || [])[0];   // already filtered: status success, unused, this user
        const { data: tillFees, error: tillError } = await db.from('payment_events').select('id,amount,type,status,verify_status,created_at')
          .eq('user_id', uid).eq('type', 'withdrawal_fee').eq('status', 'success').eq('verify_status', 'verified')
          .order('created_at', { ascending: false }).limit(10);
        if (tillError) return res.json({ success: false, error: tillError.message });
        const tillFee = (tillFees || []).find(row => row.verify_status === 'verified');
        const fee = darajaFee
          ? { checkoutRequestId: darajaFee.checkout_request_id, amount: Number(darajaFee.amount || 0), manuallyVerified: String(darajaFee.result_desc || '').startsWith('Manually verified by admin') }
          : tillFee ? { checkoutRequestId: `e${tillFee.id}`, amount: Number(tillFee.amount || 0), manuallyVerified: true } : null;
        return res.json({ success: true, fee });
      }

      // Admin can manually verify an already-received payment. Daraja transactions
      // go through the same idempotent success handler as a normal callback.
      // Unverify changes only the verification marker; it never reverses payment effects.
      case 'checkWithdrawalEligibility': {
        const { data: account } = await db.from('users').select('completed_tasks').eq('id', p.userId).maybeSingle();
        const completed = Number(account?.completed_tasks || 0) > 0;
        return res.json({ success: true, eligible: completed, completedTasks: Number(account?.completed_tasks || 0) });
      }

      case 'createWithdrawal': {
        const userId   = clean(p.userId, 64);
        const { data: earningAccount } = await db.from('users').select('completed_tasks,balance,task_submissions').eq('id', userId).maybeSingle();
        if (Number(earningAccount?.completed_tasks || 0) < 1) {
          return res.json({ data: null, error: 'You must have at least one task approved and credited to your balance before you can withdraw. Please apply for an available task first.' });
        }   // from the verified session token
        const method   = clean(p.method, 20) || 'mpesa';
        const fullName = clean(p.fullName, 80);
        const phone    = clean(p.phone, 20);
        const idNumber = clean(p.idNumber, 120); // international packs bank details here
        // Mobile withdrawals always use the entire current available balance; client-supplied amounts are ignored.
        const amount   = ['mpesa', 'safaricom', 'airtel'].includes(clean(p.method, 20) || 'mpesa')
          ? Number(earningAccount?.balance || 0) : Number(p.amount);
        const feeRef   = clean(p.feeRef, 64);    // STK CheckoutRequestID of the paid fee
        // Reject malformed withdrawal requests server-side.
        if (!nonEmpty(userId))          return res.json({ data: null, error: 'Missing user.' });
        if (!nonEmpty(fullName))        return res.json({ data: null, error: 'Account holder name is required.' });
        if (!['mpesa', 'safaricom', 'airtel'].includes(method)) return res.json({ data: null, error: 'Unsupported withdrawal method.' });
        if (['mpesa', 'safaricom', 'airtel'].includes(method) && !isPhone(phone)) return res.json({ data: null, error: 'A valid phone number is required.' });
        if (!isPositiveNumber(amount))  return res.json({ data: null, error: 'A valid amount is required.' });
        if (['mpesa', 'safaricom', 'airtel'].includes(method) && (!Number.isInteger(amount) || amount < 1 || amount > 40000)) {
          return res.json({ data: null, error: 'Your full available mobile-withdrawal balance must be between KES 1 and KES 40,000.' });
        }

        // ── Enforce a real, verified, single-use Daraja withdrawal-fee payment ──
        // The fee must have been paid via M-Pesa STK (recorded server-side by the
        // Daraja callback in mpesa_transactions), belong to THIS user, and not
        // already be linked to another withdrawal. Cannot be bypassed by the client.
        const creditsForFee = Array.isArray(earningAccount?.task_submissions?._unwithdrawnCredits) ? earningAccount.task_submissions._unwithdrawnCredits : [];
        const exemptForFee = Math.min(amount, creditsForFee.filter(x => x?.sourceType === 'general_knowledge' || String(x?.taskId || '').startsWith('gk_')).reduce((sum, x) => sum + Math.max(0, Number(x.amount || 0)), 0));
        const chargeableForFee = Math.max(0, amount - exemptForFee);
        const expectedMobileFee = isSupportedWithdrawalMethod(method) && chargeableForFee > 0 ? getWithdrawalFee(chargeableForFee, method) : 0;
        if (!nonEmpty(feeRef) && expectedMobileFee === 0) {
          if (await findActiveWithdrawal(db, userId)) return res.json({ data:null, error:ACTIVE_WITHDRAWAL_MESSAGE });
          // Earnings from the designated general-knowledge tasks are exempt.
          const deadline = Date.now() + 2 * 60 * 60 * 1000;
          const { data: exemptWd, error: exemptErr } = await db.from('withdrawal_requests').insert({ user_id:userId, full_name:fullName, phone, id_number:idNumber, amount, status:'pending', withdrawal_method:method, deadline, requested_at:new Date().toISOString() }).select().single();
          if (exemptErr) return res.json({ data:null, error:exemptErr.message });
          await logAction(db, { action:'withdrawal_fee_exempt', entity:'withdrawal', entityId:exemptWd.id, detail:`method:${method} amount:${amount} exempt:${exemptForFee}` });
          try { const { data: account } = await db.from('users').select('email,full_name').eq('id',userId).maybeSingle(); await sendWithdrawalEmails(db,{withdrawalId:exemptWd.id,fullName,accountName:account?.full_name,email:account?.email,amount,method,phone,feeAmount:0,receipt:'',checkoutRequestId:''}); } catch(mailErr) { console.error('[withdrawal-email]',mailErr?.message||mailErr); }
          return res.json({ data:normWd(exemptWd) });
        }
        if (!nonEmpty(feeRef)) {
          await logAction(db, { action: 'withdrawal_fee_missing', entity: 'withdrawal', entityId: userId, detail: `method:${method} — no fee reference` });
          return res.json({ data: null, error: 'A verified withdrawal-fee payment is required before submitting.' });
        }
        let fee = null;
        let feeSource = 'daraja';
        if (feeRef.startsWith('e')) {
          feeSource = 'event';
          const { data: eventFee } = await db.from('payment_events').select('*').eq('id', feeRef.slice(1)).maybeSingle();
          if (eventFee) fee = { ...eventFee, purpose: eventFee.type, user_id: eventFee.user_id, withdrawal_id: eventFee.verify_status === 'consumed' ? 'consumed' : null, status: eventFee.status, amount: eventFee.amount };
        } else {
          const { data: darajaFee } = await db.from('mpesa_transactions').select('*').eq('checkout_request_id', feeRef).maybeSingle();
          fee = darajaFee;
        }
        // The server may already have created this withdrawal automatically when the
        // fee was confirmed. Return it instead of failing with "fee already used".
        if (feeSource === 'daraja' && fee && String(fee.user_id) === String(userId) && fee.purpose === 'withdrawal_fee') {
          let linkedId = fee.withdrawal_id;
          for (let i = 0; linkedId === 'creating' && i < 5; i += 1) {
            await new Promise(r => setTimeout(r, 700));
            const { data: again } = await db.from('mpesa_transactions').select('withdrawal_id').eq('id', fee.id).maybeSingle();
            linkedId = again?.withdrawal_id;
          }
          if (linkedId && linkedId !== 'creating') {
            const { data: existingWd } = await db.from('withdrawal_requests').select('*').eq('id', linkedId).eq('user_id', userId).maybeSingle();
            if (existingWd) return res.json({ data: normWd(existingWd) });
          }
        }
        // One withdrawal at a time: wait for the admin to approve the current one.
        if (await findActiveWithdrawal(db, userId)) {
          return res.json({ data: null, error: ACTIVE_WITHDRAWAL_MESSAGE });
        }
        // Reuse expectedMobileFee calculated above for the same full-balance fee check.
        // Daraja's successful STK result is the verification; no admin click is
        // required. The manual Till/event ledger still requires admin verification.
        const feeVerified = feeSource === 'event'
          ? fee?.verify_status === 'verified'
          : fee?.status === 'success';   // same rule as the earlier version: a paid (success) fee is enough
        const feeOk = fee && fee.status === 'success' && fee.purpose === 'withdrawal_fee'
          && String(fee.user_id) === String(userId) && !fee.withdrawal_id && feeVerified
          && (!isSupportedWithdrawalMethod(method) || (expectedMobileFee !== null && Number(fee.amount) === expectedMobileFee));
        if (!feeOk) {
          const reason = !fee ? 'not-found'
            : fee.status !== 'success' ? `not-paid:${fee.status || 'unknown'}`
            : fee.purpose !== 'withdrawal_fee' ? `wrong-purpose:${fee.purpose || 'empty'}`
            : fee.withdrawal_id ? 'already-used'
            : String(fee.user_id) !== String(userId) ? 'wrong-user'
            : (isSupportedWithdrawalMethod(method) && expectedMobileFee !== null && Number(fee.amount) !== expectedMobileFee)
              ? `amount-mismatch:expected-${expectedMobileFee}-actual-${Number(fee.amount)}`
            : !feeVerified ? 'payment-not-confirmed-by-provider'
            : 'invalid';
          await logAction(db, { action: 'withdrawal_fee_verify_failed', entity: 'withdrawal', entityId: userId, detail: `method:${method} fee:${feeRef} reason:${reason} status:${fee?.status || 'missing'} purpose:${fee?.purpose || 'missing'} user:${fee?.user_id || 'missing'} amount:${fee?.amount ?? 'missing'} expected:${expectedMobileFee ?? 'n/a'} receipt:${fee?.mpesa_receipt || 'missing'}` });
          return res.json({ data: null, error: 'Your withdrawal-fee payment could not be verified. Please do not pay again. Refresh the page or contact support with your M-Pesa receipt.' });
        }

        const deadline = Date.now() + 2 * 60 * 60 * 1000;
        const { data, error } = await db.from('withdrawal_requests').insert({
          user_id:      userId,
          full_name:    fullName,
          phone,
          id_number:    idNumber,
          amount,
          status:       'pending',
          withdrawal_method: method,
          deadline,
          requested_at: new Date().toISOString(),
        }).select().single();
        if (error) return res.json({ data: null, error: error.message });

        // Consume the fee payment so one verified fee cannot fund multiple withdrawals.
        if (feeSource === 'event') {
          await db.from('payment_events').update({ verify_status: 'consumed', updated_at: new Date().toISOString() }).eq('id', fee.id);
        } else {
          await db.from('mpesa_transactions').update({ withdrawal_id: String(data.id) }).eq('id', fee.id);
        }
        await logAction(db, { action: 'withdrawal_fee_verified', entity: 'withdrawal', entityId: data.id,
          detail: `method:${method} user:${userId} fee_tx:${feeRef} receipt:${fee.mpesa_receipt || fee.reference || '—'} amount:KES ${fee.amount}` });

        // Admin + client emails (shared helper; failures are written to the Audit log).
        try {
          const { data: account } = await db.from('users').select('email,full_name').eq('id', userId).maybeSingle();
          await sendWithdrawalEmails(db, {
            withdrawalId: data.id, fullName, accountName: account?.full_name, email: account?.email,
            amount, method, phone, feeAmount: fee.amount, receipt: fee.mpesa_receipt || fee.reference || '', checkoutRequestId: feeRef,
          });
        } catch (mailErr) { console.error('[withdrawal-email] notification setup failed:', mailErr?.message || mailErr); }

        return res.json({ data: normWd(data) });
      }

      case 'getWithdrawal': {
        const { data } = await db.from('withdrawal_requests')
          .select('*').eq('user_id', p.userId)
          .order('requested_at', { ascending: false }).limit(1).maybeSingle();
        return res.json({ data: normWd(data) });
      }

      case 'updateWithdrawal': {
        // Only the owner may update their own withdrawal (p.userId is the token uid).
        const { data: wd } = await db.from('withdrawal_requests')
          .select('user_id').eq('id', p.requestId).maybeSingle();
        if (!wd || String(wd.user_id) !== String(p.userId)) return res.json({ data: null });
        const { data } = await db.from('withdrawal_requests')
          .update({ status: p.status, updated_at: new Date().toISOString() })
          .eq('id', p.requestId).select().single();
        return res.json({ data: normWd(data) });
      }

      // ─── Bulk withdrawal (balances ≥ KES 25,000) ──────────────────────────
      // Record a successfully-paid M-Pesa withdrawal fee. Deduped by the
      // Paystack reference so a page reload can't double-count.
      case 'recordMpesaFee': {
        const ref = clean(p.reference, 120);
        const { data: u } = await db.from('users')
          .select('task_submissions').eq('id', p.userId).maybeSingle();
        if (!u) return res.json({ success: false });
        const subs = { ...(u.task_submissions || {}) };
        const refs = Array.isArray(subs._mpesaFeeRefs) ? subs._mpesaFeeRefs : [];
        if (ref && refs.includes(ref)) {
          return res.json({ success: true, duplicate: true, mpesaFeesPaid: Number(subs._mpesaFeesPaid || 0) });
        }
        subs._mpesaFeesPaid = Math.max(0, Number(subs._mpesaFeesPaid || 0)) + 1;
        if (ref) subs._mpesaFeeRefs = [...refs, ref].slice(-20);
        await db.from('users').update({ task_submissions: subs }).eq('id', p.userId);
        await logAction(db, { action: 'mpesa_fee_paid', entity: 'user', entityId: p.userId,
          detail: `count:${subs._mpesaFeesPaid}${ref ? ` ref:${ref}` : ''}` });
        return res.json({ success: true, mpesaFeesPaid: subs._mpesaFeesPaid });
      }

      // ── Gamification: daily-login streak (server-dated, once per UTC day) ──
      case 'recordDailyLogin': {
        const { data: u } = await db.from('users')
          .select('task_submissions').eq('id', p.userId).maybeSingle();
        if (!u) return res.json({ success: false });
        const subs = { ...(u.task_submissions || {}) };
        const s = (subs._streak && typeof subs._streak === 'object') ? { ...subs._streak } : { count: 0, lastDay: null };
        const today = new Date().toISOString().slice(0, 10);
        const yday  = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
        let isNewDay = false, bonusXp = 0;
        if (s.lastDay !== today) {
          isNewDay  = true;
          s.count   = (s.lastDay === yday) ? Math.max(0, Number(s.count || 0)) + 1 : 1;
          s.lastDay = today;
          bonusXp   = 20 + Math.min(Number(s.count), 7) * 5;   // escalating, caps at day 7
          subs._streak = s;
          await db.from('users').update({ task_submissions: subs }).eq('id', p.userId);
          await logAction(db, { action: 'daily_login', entity: 'user', entityId: p.userId, detail: `streak:${s.count} bonusXp:${bonusXp}` });
        }
        return res.json({ success: true, streak: Math.max(0, Number(s.count || 0)), isNewDay, bonusXp, lastDay: s.lastDay });
      }

      // ── Gamification: leaderboard, top players by server-derived XP ──
      case 'gamificationLeaderboard': {
        const limit = Math.max(1, Math.min(25, Number(p.limit) || 10));
        const { data: rows } = await db.from('users')
          .select('id, full_name, completed_tasks, referral_count, balance, premium, premium_paid_at, task_submissions')
          .limit(1000);
        const ranked = (rows || []).map(r => {
          const gu = norm(r);
          const xp = computeXp(gu);
          const parts = String(r.full_name || 'Member').trim().split(/\s+/);
          const name = parts[0] + (parts[1] ? ` ${parts[1][0].toUpperCase()}.` : '');
          return { id: r.id, name, xp, level: levelInfo(xp).name, tasks: gu.completedTasks };
        }).sort((a, b) => b.xp - a.xp).slice(0, limit)
          .map((e, i) => ({ ...e, rank: i + 1 }));
        return res.json({ data: ranked });
      }

      // ── Public app settings (currently just the M-Pesa Buy Goods till) ──
      case 'getSettings': {
        let till = DEFAULT_TILL;
        try {
          const { data } = await db.from('app_settings').select('value').eq('key', 'mpesa_till').maybeSingle();
          if (data?.value) till = String(data.value);
        } catch (_) { /* table missing → fall back to default */ }
        return res.json({ till });
      }

      // ── Admin: update a global setting (e.g. the M-Pesa till number) ──
      case 'adminSetSetting': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) {
          return res.status(403).json({ error: 'Unauthorized' });
        }
        const key   = clean(p.key, 40);
        const value = String(p.value ?? '').replace(/[^0-9]/g, '').slice(0, 12);   // till = digits only
        if (!key)   return res.json({ success: false, error: 'Missing setting key.' });
        if (!value) return res.json({ success: false, error: 'Enter a valid till number.' });
        try {
          const { error } = await db.from('app_settings')
            .upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: 'key' });
          if (error) return res.json({ success: false, error: `${error.message} (run db/admin-tables.sql to create app_settings)` });
          await logAction(db, { action: 'setting_update', entity: 'settings', entityId: key, detail: value });
          return res.json({ success: true, key, value });
        } catch (e) {
          return res.json({ success: false, error: e.message });
        }
      }

      // Server-authoritative fee quote for a bulk withdrawal (live FX + capped
      // deductions from recorded history). Audited on every request.
      case 'bulkWithdrawalQuote': {
        // Shared fee quote for bulk (>= threshold) and the international flow.
        // The bulk balance gate is skipped for the international context.
        const isIntl = p.context === 'international';
        const { data: u } = await db.from('users')
          .select('*').eq('id', p.userId).maybeSingle();
        if (!u) return res.json({ success: false, error: 'User not found.' });
        if (!isIntl && Number(u.balance || 0) < BULK_THRESHOLD_KES) {
          return res.json({ success: false, eligible: false, error: 'Balance is below the bulk-withdrawal threshold.' });
        }
        const q = await computeBulkQuote(u, p.declaredFees);
        await logAction(db, { action: `${isIntl ? 'international' : 'bulk'}_withdrawal_quote`, entity: 'user', entityId: p.userId,
          detail: `bal:${q.balance} rate:${q.rate}${q.rateLive ? '' : '(fallback)'} usd:${q.feeUsd} converted:${q.convertedKes} declared:${q.declaredFees} recorded:${q.recordedFees} deductions:${q.eligibleDeductions} deductionKes:${q.deductionKes} due:${q.amountDueKes}` });
        return res.json({ success: true, eligible: true, ...q });
      }

      // Validate bank details, recompute the quote server-side (authoritative),
      // and log the full bulk request for auditing. Returns the final breakdown.
      case 'submitBulkWithdrawal': {
        const isIntl = p.context === 'international';
        const { data: u } = await db.from('users')
          .select('*').eq('id', p.userId).maybeSingle();
        if (Number(u?.completed_tasks || 0) < 1) {
          return res.json({ success: false, eligible: false, error: 'You must have at least one task approved and credited to your balance before you can withdraw. Please apply for an available task first.' });
        }
        if (!u) return res.json({ success: false, error: 'User not found.' });
        if (await findActiveWithdrawal(db, p.userId)) return res.json({ success: false, eligible: false, error: ACTIVE_WITHDRAWAL_MESSAGE });
        if (!isIntl && Number(u.balance || 0) < BULK_THRESHOLD_KES) {
          return res.json({ success: false, eligible: false, error: 'Balance is below the bulk-withdrawal threshold.' });
        }
        const bankName      = clean(p.bankName, 80);
        const accountName   = clean(p.accountName, 80);
        const accountNumber = clean(p.accountNumber, 40);
        const branch        = clean(p.branch, 80);
        const swift         = clean(p.swift, 40);
        if (!nonEmpty(bankName) || !nonEmpty(accountName) || !nonEmpty(accountNumber)) {
          return res.json({ success: false, error: 'Bank name, account name and account number are required.' });
        }
        const q = await computeBulkQuote(u, p.declaredFees);
        const bankPayload = {
          kind: 'bank',
          bankName, accountName, accountNumber, branch, swift,
          country: isIntl ? (clean(p.country, 80) || 'International') : 'Kenya',
        };
        const { data: bankWd, error: bankWdErr } = await db.from('withdrawal_requests').insert({
          user_id: p.userId,
          full_name: accountName,
          phone: clean(p.phone, 40),
          id_number: `__BANK_WITHDRAWAL__${JSON.stringify(bankPayload)}`,
          amount: Number(p.amount || q.amountDueKes || 0),
          status: 'pending',
          deadline: Date.now() + 2 * 60 * 60 * 1000,
          requested_at: new Date().toISOString(),
        }).select().single();
        if (bankWdErr) return res.json({ success: false, error: bankWdErr.message });
        await logAction(db, { action: 'bulk_withdrawal_request', entity: 'user', entityId: p.userId, entityRef: bankWd.id,
          detail: `bank:${bankName} acct:${accountName}/${accountNumber}${branch ? ` branch:${branch}` : ''}${swift ? ` swift:${swift}` : ''} | bal:${q.balance} rate:${q.rate}${q.rateLive ? '' : '(fallback)'} converted:${q.convertedKes} declared:${q.declaredFees} recorded:${q.recordedFees} deductions:${q.eligibleDeductions}x${q.perFeeKes} due:${q.amountDueKes}` });
        return res.json({ success: true, withdrawalId: bankWd.id, ...q, bank: { bankName, accountName, accountNumber, branch, swift } });
      }

      case 'inviteAgent': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        const { data: u } = await db.from('users').select('*').eq('id', String(p.userId)).maybeSingle();
        if (!u) return res.json({ success: false, error: 'Client not found.' });
        const subs = { ...(u.task_submissions || {}) };
        const agent = { ...(subs._agent || {}) };
        if (agent.status === 'active') return res.json({ success: false, error: 'This account is already an active agent.' });
        if (agent.status === 'pending') return res.json({ success: false, error: 'This client already has an application awaiting review.' });
        agent.invitedAt = Date.now(); agent.status = 'invited'; agent.application = agent.application?.status === 'pending' ? agent.application : null;
        subs._agent = agent;
        const { error } = await db.from('users').update({ task_submissions: subs }).eq('id', u.id);
        if (error) return res.json({ success: false, error: error.message });
        try {
          const transport = createEmailTransport('support');
          const base = (process.env.PUBLIC_BASE_URL || 'https://gweno.business').replace(/\/$/, '');
          await transport.sendMail({ to: u.email, subject: 'You are invited to apply as a Gweno Hub agent', text: `Hello ${u.full_name || 'Client'},\n\nYou have been selected and invited to apply to become a Gweno Hub agent. Sign in to your account and complete the agent application form on your dashboard. You will remain a normal client while your application is pending.\n\nApply here: ${base}/agent-application\n\nGweno Hub Team` });
        } catch (e) { return res.json({ success: true, warning: 'Invitation saved, but the email could not be sent. Check the configured email provider.', emailError: e?.message || '' }); }
        await logAction(db, { action: 'agent_invited', entity: 'user', entityId: u.id, detail: `invited:${u.email}` });
        return res.json({ success: true });
      }

      case 'submitAgentApplication': {
        const { data: u } = await db.from('users').select('*').eq('id', p.userId).maybeSingle();
        if (!u) return res.json({ success: false, error: 'Account not found.' });
        const subs = { ...(u.task_submissions || {}) }, a = { ...(subs._agent || {}) };
        if (!a.invitedAt) return res.json({ success: false, error: 'You must be invited by an administrator before applying.' });
        if (a.status === 'active') return res.json({ success: false, error: 'You are already an active agent.' });
        const f = p.application || {};
        const required = ['fullName','email','phone','citizenship','representCountry','nationalId','dateOfBirth','address','education','experience','availability','cvName','cvData'];
        for (const key of required) if (!String(f[key] || '').trim()) return res.json({ success: false, error: `Please complete ${key}.` });
        if (!/\.(pdf|doc|docx|rtf|txt)$/i.test(String(f.cvName || ''))) return res.json({ success: false, error: 'Upload a PDF, DOC, DOCX, RTF, or TXT CV.' });
        if (Buffer.byteLength(String(f.cvData || ''), 'utf8') > 7 * 1024 * 1024 || !/^data:[^;]+;base64,/.test(String(f.cvData || ''))) return res.json({ success: false, error: 'The CV file is invalid or exceeds the 5 MB limit.' });
        if (f.citizenship === 'Kenya' && !String(f.kraPin || '').trim()) return res.json({ success: false, error: 'KRA PIN is required for applicants in Kenya.' });
        const birth = new Date(String(f.dateOfBirth || '')); const ageLimit = new Date(); ageLimit.setFullYear(ageLimit.getFullYear() - 18);
        if (!Number.isFinite(birth.getTime()) || birth > ageLimit) return res.json({ success: false, error: 'Applicants must be at least 18 years old.' });
        if (!f.confirmEligibility || !f.agreeResponsibilities) return res.json({ success: false, error: 'Please confirm the eligibility requirements and agent responsibilities.' });
        const storedApplication = { ...f }; delete storedApplication.cvData;
        a.status = 'pending'; a.application = { ...storedApplication, status: 'pending', submittedAt: Date.now() };
        subs._agent = a;
        const { error } = await db.from('users').update({ task_submissions: subs }).eq('id', u.id);
        if (error) return res.json({ success: false, error: error.message });
        const adminTo = process.env.ADMIN_EMAIL || process.env.NOTIFY_EMAIL || 'businesshub.comke@gmail.com';
        try {
          const transport = createEmailTransport('support');
          const summary = `New agent application\nName: ${f.fullName}\nEmail: ${f.email}\nPhone: ${f.phone}\nCitizenship: ${f.citizenship}\nCountry represented: ${f.representCountry}\nCounty: ${f.county || 'N/A'}\nNational ID: ${f.nationalId}\nKRA PIN: ${f.kraPin || 'N/A'}\nDate of birth: ${f.dateOfBirth}\nAddress: ${f.address}\nEducation: ${f.education}\nExperience: ${f.experience}\nAvailability: ${f.availability}\nCV: ${f.cvName}\n\nReview the application in the Gweno admin panel.`;
          await transport.sendMail({ to: adminTo, subject: `Agent application: ${f.fullName}`, text: summary, attachments: [{ filename: String(f.cvName).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0,100), content: String(f.cvData).replace(/^data:[^;]+;base64,/, ''), encoding: 'base64' }] });
        } catch (e) { console.error('[agent-application-email]', e?.message || e); }
        await logAction(db, { action: 'agent_application_submitted', entity: 'user', entityId: u.id, detail: `application:${f.email}` });
        return res.json({ success: true, data: norm({ ...u, task_submissions: subs }) });
      }

      case 'adminListAgents': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        const { data: rows, error } = await db.from('users').select('*').order('created_at', { ascending: false });
        if (error) return res.json({ data: [], error: error.message });
        const allRows = rows || []; const byId = new Map(allRows.map(x => [String(x.id), x]));
        const agents = allRows.filter(u => u.task_submissions?._agent).map(u => {
          const descendants = new Set(); let changed = true;
          while (changed) { changed = false; for (const client of allRows) if (!descendants.has(String(client.id)) && (String(client.referred_by || '') === String(u.id) || descendants.has(String(client.referred_by || '')))) { descendants.add(String(client.id)); changed = true; } }
          const qualified = new Set((u.task_submissions._agent.qualifiedClientIds || []).map(String));
          const eatNow = new Date(Date.now()+3*60*60*1000); eatNow.setUTCHours(0,0,0,0); eatNow.setUTCDate(eatNow.getUTCDate()-((eatNow.getUTCDay()+6)%7)); const weekStartMs=eatNow.getTime()-3*60*60*1000;
          const calculatedWeekQualified=[...qualified].filter(id=>{const c=byId.get(String(id));return Number(c?.task_submissions?._agentQualifiedAt||0)>=weekStartMs;}).length;
          const currentWeekQualified=Number.isFinite(Number(u.task_submissions._agent.currentWeekQualifiedOverride))?Number(u.task_submissions._agent.currentWeekQualifiedOverride):calculatedWeekQualified;
          return { ...norm(u), currentWeekQualified, agent: u.task_submissions._agent, recruitedClients: [...descendants].map(id => { const c = byId.get(id); return c ? { id:c.id, fullName:c.full_name, email:c.email, createdAt:c.created_at, qualified:qualified.has(String(c.id)), qualifiedAt:c.task_submissions?._agentQualifiedAt || null } : null; }).filter(Boolean) };
        });
        return res.json({ data: agents });
      }

      case 'adminEditAgentMetrics': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ success:false, error:'Unauthorized' });
        const { data: u } = await db.from('users').select('id,task_submissions').eq('id', String(p.userId)).maybeSingle();
        if (!u) return res.json({ success:false, error:'Agent not found.' });
        const subs = { ...(u.task_submissions || {}) }; const a = { ...(subs._agent || {}) };
        if (!a.status) return res.json({ success:false, error:'This account has no agent record.' });
        const previousQualifiedCount = Number.isFinite(Number(a.qualifiedCountOverride)) ? Number(a.qualifiedCountOverride) : new Set((a.qualifiedClientIds || []).map(String)).size;
        const commissionBefore = ['pendingCommission','availableCommission','totalCommissionEarned'].map(f => Number(a[f] || 0));
        const fields = ['qualifiedCountOverride','currentWeekQualifiedOverride','pendingCommission','availableCommission','totalCommissionEarned','paidCommission'];
        for (const field of fields) {
          if (p[field] === undefined || p[field] === null || p[field] === '') continue;
          const value = Number(p[field]);
          if (!Number.isFinite(value) || value < 0 || (field.includes('Override') && !Number.isInteger(value))) return res.json({ success:false, error:`Invalid value for ${field}.` });
          a[field] = value;
        }
        const addedClients = Math.max(0, Number(a.qualifiedCountOverride ?? previousQualifiedCount) - previousQualifiedCount);
        const commissionAfter = ['pendingCommission','availableCommission','totalCommissionEarned'].map(f => Number(a[f] || 0));
        let commissionCredited = (commissionAfter[0] + commissionAfter[1]) - (commissionBefore[0] + commissionBefore[1]);
        // Credit the standard commission for added clients, unless the commission figures were edited by hand.
        if (addedClients > 0 && commissionAfter.every((v, i) => v === commissionBefore[i])) {
          commissionCredited = addedClients * AGENT_CLIENT_COMMISSION_KES;
          a.pendingCommission = commissionAfter[0] + commissionCredited;
          a.totalCommissionEarned = commissionAfter[2] + commissionCredited;
        }
        const effectiveQualifiedCount = Number.isFinite(Number(a.qualifiedCountOverride)) ? Number(a.qualifiedCountOverride) : (a.qualifiedClientIds || []).length;
        const rewardResult = applyAgentMilestoneRewards(a, effectiveQualifiedCount);
        a.manualMetricUpdatedAt = Date.now(); a.manualMetricUpdatedBy = 'admin'; a.manualMetricNote = clean(p.note || '', 300);
        subs._agent = a;
        const { error } = await db.from('users').update({ task_submissions: subs }).eq('id', u.id);
        if (error) return res.json({ success:false, error:error.message });
        try {
          const { data: owner } = await db.from('users').select('email,full_name').eq('id',u.id).maybeSingle();
          if (owner?.email && Number(a.qualifiedCountOverride ?? previousQualifiedCount) !== previousQualifiedCount) {
            const newCount = Number(a.qualifiedCountOverride);
            const joined = addedClients === 1 ? 'One of your clients has joined' : `${addedClients} of your clients have joined`;
            const earned = commissionCredited > 0 ? ` You have earned KSh ${commissionCredited.toLocaleString('en-KE')} in commission.` : '';
            const subject = addedClients > 0 ? (commissionCredited > 0 ? 'Gweno agent commission earned' : 'A client joined your Gweno agent team') : 'Your Gweno agent client count has been updated';
            const message = addedClients > 0
              ? `${joined}.${earned} Your qualified-client total is now ${newCount}.`
              : `Your qualified-client total is now ${newCount}.`;
            await createEmailTransport('support').sendMail({ to:owner.email, subject, text:`Hello ${owner.full_name || 'Agent'},\n\n${message}\n\nAgent dashboard: ${(process.env.PUBLIC_BASE_URL || 'https://gweno.business').replace(/\/$/, '')}/agent-dashboard\n\nGweno Hub Team` });
          }
          if (owner?.email && rewardResult.rewardsAdded > 0) await createEmailTransport('support').sendMail({ to:owner.email, subject:'Gweno Hub agent reward added to your commission balance', text:`Hello ${owner.full_name || 'Agent'},\n\nYour qualifying client count now meets one or more 10-client reward milestones. KSh ${rewardResult.rewardsAdded.toLocaleString('en-KE')} has been added to your available commission balance. Each set of 10 qualified clients earns KSh 25,000, and each milestone is credited only once.\n\nOpen your agent dashboard: ${(process.env.PUBLIC_BASE_URL || 'https://gweno.business').replace(/\/$/, '')}/agent-dashboard\n\nGweno Hub Team` });
        } catch(mailError) { console.error('[agent-metric-email]',mailError?.message||mailError); }
        await logAction(db, { action:'agent_metrics_manually_updated', entity:'user', entityId:u.id, detail:JSON.stringify({ fields, note:a.manualMetricNote, rewardsAdded:rewardResult.rewardsAdded }) });
        return res.json({ success:true, agent:a, rewardsAdded:rewardResult.rewardsAdded });
      }

      case 'adminReviewAgentApplication': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        const { data: u } = await db.from('users').select('*').eq('id', String(p.userId)).maybeSingle();
        if (!u) return res.json({ success: false, error: 'Client not found.' });
        const subs = { ...(u.task_submissions || {}) }, a = { ...(subs._agent || {}) };
        if (!a.application || !['pending','invited'].includes(a.status)) return res.json({ success: false, error: 'No pending agent application was found.' });
        if (p.decision === 'approve') {
          a.status = 'active'; a.approvedAt = Date.now(); a.startedAt = Date.now();
          a.code = a.code || `GW${String(u.id).replace(/\D/g, '').slice(-6).padStart(6,'0')}${Math.random().toString(36).slice(2,5).toUpperCase()}`;
          a.application.status = 'approved'; a.application.reviewedAt = Date.now(); a.application.reviewNote = String(p.note || '').slice(0,500);
          a.qualifiedClientIds = Array.isArray(a.qualifiedClientIds) ? a.qualifiedClientIds : [];
          a.pendingCommission = Number(a.pendingCommission || 0); a.availableCommission = Number(a.availableCommission || 0); a.totalCommissionEarned = Number(a.totalCommissionEarned || 0); a.paidCommission = Number(a.paidCommission || 0);
        } else {
          a.status = 'declined'; a.declinedAt = Date.now(); a.application.status = 'declined'; a.application.reviewedAt = Date.now(); a.application.reviewNote = String(p.note || '').slice(0,500);
        }
        subs._agent = a;
        const { error } = await db.from('users').update({ task_submissions: subs }).eq('id', u.id);
        if (error) return res.json({ success: false, error: error.message });
        try { const transport = createEmailTransport('support'); await transport.sendMail({ to: u.email, subject: p.decision === 'approve' ? 'Your Gweno Hub agent application is approved' : 'Update on your Gweno Hub agent application', text: `Hello ${u.full_name || 'Applicant'},\n\n${p.decision === 'approve' ? `Your agent application has been approved. Your agent referral link is ${(process.env.PUBLIC_BASE_URL || 'https://gweno.business').replace(/\/$/, '')}/register?agent=${a.code}. Your agent dashboard is now available after signing in. You can request a bank commission withdrawal once you have at least 10 qualified clients whose withdrawals have been approved.` : `Your agent application has not been approved at this time. You remain a normal Gweno Hub client and may be invited to apply again in the future.`}\n\n${p.note ? `Admin note: ${p.note}\n\n` : ''}Gweno Hub Team` }); } catch (_) {}
        await logAction(db, { action: `agent_application_${p.decision === 'approve' ? 'approved' : 'declined'}`, entity: 'user', entityId: u.id, detail: String(p.note || '') });
        return res.json({ success: true, data: norm({ ...u, task_submissions: subs }) });
      }

      case 'getAgentDashboard': {
        const { data: u } = await db.from('users').select('*').eq('id', p.userId).maybeSingle();
        const userSubs = { ...(u?.task_submissions || {}) }; const a = { ...(userSubs._agent || {}) };
        if (!u || a.status !== 'active') return res.json({ success: false, error: 'Agent access is not active.' });
        const effectiveQualifiedCount = Number.isFinite(Number(a.qualifiedCountOverride)) ? Number(a.qualifiedCountOverride) : new Set((a.qualifiedClientIds || []).map(String)).size;
        // Commission becomes withdrawable when the 10-client requirement is met;
        // elapsed time is not an eligibility condition.
        if (effectiveQualifiedCount >= 10 && Number(a.pendingCommission || 0) > 0) { a.availableCommission = Number(a.availableCommission || 0) + Number(a.pendingCommission || 0); a.pendingCommission = 0; userSubs._agent = a; await db.from('users').update({ task_submissions: userSubs }).eq('id', u.id); }
        const { data: all } = await db.from('users').select('id,full_name,email,phone,country,referred_by,created_at,task_submissions');
        const rows = all || []; const byId = new Map(rows.map(x => [String(x.id), x]));
        const descendants = new Set(); let changed = true;
        while (changed) { changed = false; for (const x of rows) if (!descendants.has(String(x.id)) && (String(x.referred_by || '') === String(u.id) || descendants.has(String(x.referred_by || '')))) { descendants.add(String(x.id)); changed = true; } }
        const clients = [...descendants].map(id => byId.get(id)).filter(Boolean);
        const qualified = Array.isArray(a.qualifiedClientIds) ? a.qualifiedClientIds : [];
        const start = Number(a.startedAt || Date.now()); const eatNow = new Date(Date.now() + 3*60*60*1000); eatNow.setUTCHours(0,0,0,0); const day = (eatNow.getUTCDay()+6)%7; eatNow.setUTCDate(eatNow.getUTCDate()-day); const weekStartMs = eatNow.getTime() - 3*60*60*1000;
        const weekQualified = qualified.filter(id => { const c = byId.get(String(id)); const qAt = c?.task_submissions?._agentQualifiedAt; return qAt && Number(qAt) >= weekStartMs; }).length;
        const weeklyMap = {};
        for (const id of qualified) { const c = byId.get(String(id)); const qAt = Number(c?.task_submissions?._agentQualifiedAt || 0); if (!qAt) continue; const local = new Date(qAt + 3*60*60*1000); local.setUTCHours(0,0,0,0); local.setUTCDate(local.getUTCDate() - ((local.getUTCDay()+6)%7)); const key = local.toISOString().slice(0,10); weeklyMap[key] = (weeklyMap[key] || 0) + 1; }
        const firstWeekDate = new Date(start + 3*60*60*1000); firstWeekDate.setUTCHours(0,0,0,0); firstWeekDate.setUTCDate(firstWeekDate.getUTCDate()-((firstWeekDate.getUTCDay()+6)%7));
        const currentWeekDate = new Date(weekStartMs + 3*60*60*1000); currentWeekDate.setUTCHours(0,0,0,0);
        const weeklyHistory = []; for (let cursor = new Date(firstWeekDate); cursor <= currentWeekDate; cursor.setUTCDate(cursor.getUTCDate()+7)) { const key=cursor.toISOString().slice(0,10); const count=Number(weeklyMap[key]||0); weeklyHistory.push({weekStart:key,qualified:count,target:10,shortfall:Math.max(0,10-count)}); } weeklyHistory.reverse();
        const weekKey = new Date(weekStartMs).toISOString().slice(0,10); const eatDay = new Date(Date.now()+3*60*60*1000).getUTCDay();
        if (eatDay >= 5 && weekQualified < 10 && a.lastTargetReminderWeek !== weekKey) {
          try { await createEmailTransport('support').sendMail({ to:u.email, subject:'Gweno Hub agent weekly performance reminder', text:`Hello ${u.full_name || 'Agent'},\n\nYou currently have ${weekQualified} qualified client(s) for this week. Your weekly target is 10 clients whose withdrawals have been approved. Your account remains active, but your current shortfall is recorded for administrative review. Please continue recruiting and guiding clients through the process.\n\nGweno Hub Team` }); a.lastTargetReminderWeek = weekKey; userSubs._agent = a; await db.from('users').update({task_submissions:userSubs}).eq('id',u.id); } catch (e) { console.error('[agent-target-reminder]',e?.message||e); }
        }
        return res.json({ success: true, agent: a, clients: clients.map(c => ({ id:c.id, fullName:c.full_name, email:c.email, country:c.country, createdAt:c.created_at, qualified:qualified.includes(String(c.id)), qualifiedAt:c.task_submissions?._agentQualifiedAt || null })), qualifiedCount: effectiveQualifiedCount, weekQualified: Number.isFinite(Number(a.currentWeekQualifiedOverride)) ? Number(a.currentWeekQualifiedOverride) : weekQualified, weeklyHistory, target: 10, startDate: start, balances: { pending: Number(a.pendingCommission||0), available: Number(a.availableCommission||0), total: Number(a.totalCommissionEarned||0), paid: Number(a.paidCommission||0) }, phone: u.phone || '', fullName: u.full_name || '', country: u.country || '' });
      }

      case 'requestAgentCommissionWithdrawal': {
        const { data: u } = await db.from('users').select('*').eq('id', p.userId).maybeSingle();
        const subs = { ...(u?.task_submissions || {}) }, a = { ...(subs._agent || {}) };
        if (!u || a.status !== 'active') return res.json({ success: false, error: 'Active agent account required.' });
        const qualifiedCountForGate = Math.max(0, Math.floor(Number.isFinite(Number(a.qualifiedCountOverride)) ? Number(a.qualifiedCountOverride) : new Set((a.qualifiedClientIds || []).map(String)).size));
        if (qualifiedCountForGate < 10) {
          return res.json({ success:false,error:`You need at least 10 qualified clients before you can withdraw. You currently have ${qualifiedCountForGate}.` });
        }
        if (qualifiedCountForGate % 10 !== 0) {
          const nextMilestone = qualifiedCountForGate + (10 - (qualifiedCountForGate % 10));
          return res.json({ success:false,error:`You cannot withdraw yet. Agent withdrawals are available only when your qualified-client total is exactly divisible by 10 (10, 20, 30, 40, and so on). You currently have ${qualifiedCountForGate}; you need ${nextMilestone - qualifiedCountForGate} more qualified client(s) to reach ${nextMilestone}.` });
        }
        if (Number(a.pendingCommission || 0) > 0) { a.availableCommission = Number(a.availableCommission || 0) + Number(a.pendingCommission || 0); a.pendingCommission = 0; }
        const amount = Math.floor(Number(a.availableCommission || 0));
        if (amount <= 0) return res.json({ success:false,error:'There is no available commission balance to withdraw.' });
        const method = clean(p.method || 'bank', 20).toLowerCase();
        let bankName = '', accountName = '', accountNumber = '', nationalId = '', phone = '';
        if (method === 'bank') {
          bankName = clean(p.bankName || '', 100);
          accountName = clean(p.accountName || '', 100);
          accountNumber = clean(p.accountNumber || '', 30).replace(/\D/g, '');
          if (!bankName || !accountName || !/^\d{5,30}$/.test(accountNumber)) return res.json({ success:false,error:'Select a bank, enter the account holder’s full name, and enter a valid account number (5–30 digits).' });
        } else if (method === 'mpesa') {
          nationalId = clean(p.nationalId || '', 9).replace(/\D/g, '');
          const digits = clean(p.phone || '', 24).replace(/\D/g, '');
          if (!/^\d{8,9}$/.test(nationalId)) return res.json({ success:false,error:'Enter a valid Kenyan national ID number containing 8–9 digits.' });
          if (!/^(?:07|01)\d{8}$/.test(digits) && !/^254(?:7|1)\d{8}$/.test(digits)) return res.json({ success:false,error:'Enter a valid Safaricom number in 07…, 01…, or 254… format.' });
          phone = digits.startsWith('0') ? '254' + digits.slice(1) : digits;
        } else return res.json({ success:false,error:'Choose M-Pesa or bank withdrawal.' });
        const { data: pending } = await db.from('withdrawal_requests').select('id,status,id_number').eq('user_id', u.id).in('status', ['pending','processing','approved']);
        if ((pending || []).some(x => String(x.id_number || '').startsWith('__AGENT_COMMISSION__'))) return res.json({ success:false,error:'You already have an agent commission withdrawal being processed.' });
        const withdrawalPayload = method === 'bank'
          ? { kind:'agent_commission', method:'bank', code:a.code || '', amount, bankName, accountName, accountNumber, fee:0 }
          : { kind:'agent_commission', method:'mpesa', code:a.code || '', amount, nationalId, phone, fee:0 };
        const marker = '__AGENT_COMMISSION__' + JSON.stringify(withdrawalPayload);
        // Do not write the optional country column: older Supabase schemas may not expose it.
        const { data: wd, error } = await db.from('withdrawal_requests').insert({ user_id:u.id, full_name:method === 'bank' ? accountName : (u.full_name || 'Agent'), phone:method === 'mpesa' ? phone : '', id_number:marker, amount, status:'pending', withdrawal_method:method === 'mpesa' ? 'safaricom' : 'bank', deadline:Date.now()+2*60*60*1000, requested_at:new Date().toISOString() }).select().single();
        if (error) return res.json({ success:false,error:error.message });
        a.availableCommission = Math.max(0, Number(a.availableCommission || 0) - amount);
        a.withdrawalHistory = [...(a.withdrawalHistory || []), { id:wd.id, amount, status:'pending', requestedAt:wd.requested_at, method, bankName, accountName, accountNumber, nationalId, phone, fee:0 }];
        subs._agent = a; const { error: balanceError } = await db.from('users').update({ task_submissions:subs }).eq('id',u.id);
        if (balanceError) { await db.from('withdrawal_requests').delete().eq('id',wd.id); return res.json({success:false,error:balanceError.message}); }
        const baseUrl = (process.env.PUBLIC_BASE_URL || 'https://gweno.business').replace(/\/$/, '');
        const details = method === 'bank' ? `Method: Bank transfer\nBank: ${bankName}\nAccount holder: ${accountName}\nAccount number: ${accountNumber}` : `Method: M-Pesa\nSafaricom number: ${phone}\nNational ID: ${nationalId}`;
        try { const to=process.env.ADMIN_EMAIL||process.env.NOTIFY_EMAIL||'businesshub.comke@gmail.com'; await createEmailTransport('withdrawal').sendMail({to,subject:`Agent commission withdrawal request — ${u.full_name || 'Agent'}`,text:`Agent: ${u.full_name || 'Agent'}\nEmail: ${u.email}\nAmount: KES ${amount.toLocaleString('en-KE')}\n${details}\nWithdrawal ID: ${wd.id}\nAgent fee: KES 0\nStatus: Pending admin verification\n\nReview this request in the Gweno admin panel.` }); } catch(mailError) { console.error('[agent-withdrawal-admin-email]',mailError?.message||mailError); }
        try { if(u.email) await createEmailTransport('withdrawal').sendMail({to:u.email,subject:'Gweno Hub agent withdrawal request received',text:`Hello ${u.full_name || 'Agent'},\n\nYour agent commission withdrawal request has been received.\n\nAmount requested: KSh ${amount.toLocaleString('en-KE')}\n${details}\nWithdrawal fee: KSh 0\nStatus: Pending admin review\nReference: ${wd.id}\n\nNo fee has been charged. The administrator must verify and approve your request before sending the funds. Approval alone does not mean payment has been sent. You will receive another update when it is marked as paid.\n\nAgent dashboard: ${baseUrl}/agent-dashboard\n\nGweno Hub Team` }); } catch(mailError) { console.error('[agent-withdrawal-email]',mailError?.message||mailError); }
        return res.json({success:true,withdrawalId:wd.id,amount,fee:0});
      }

      case 'listUsers': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) {
          return res.status(403).json({ error: 'Unauthorized' });
        }
        const { data: rows, error: listErr } = await db.from('users')
          .select('*').order('created_at', { ascending: false });
        if (listErr) return res.json({ data: [], error: listErr.message });
        return res.json({ data: (rows || []).map(norm) });
      }

      case 'adminUpdateUser': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) {
          return res.status(403).json({ error: 'Unauthorized' });
        }
        const { userId, balance, premium, premiumPaidAt, activatedAt, clearActivation } = p;
        let holdEmailUser = null;
        let holdEmailChanged = false;

        const updates = {};
        let previousBalance = null;
        if (balance !== undefined) {
          const { data: beforeBalance } = await db.from('users').select('balance,email,full_name').eq('id', userId).maybeSingle();
          previousBalance = Number(beforeBalance?.balance || 0);
          updates.balance = Number(balance);
        }
        if (premium   !== undefined) updates.premium    = Boolean(premium);
        if (premiumPaidAt !== undefined) updates.premium_paid_at = premiumPaidAt;
        if (p.fullName !== undefined && p.fullName.trim()) updates.full_name = p.fullName.trim();
        if (p.email    !== undefined && p.email.trim())    updates.email     = p.email.trim();
        if (p.phone    !== undefined)                      updates.phone     = p.phone.trim();
        if (p.password !== undefined && String(p.password).trim()) updates.password = hashPassword(String(p.password).trim());

        if (clearActivation || activatedAt !== undefined || p.suspended !== undefined || p.mpesaFeesPaid !== undefined) {
          const { data: cur } = await db.from('users')
            .select('task_submissions').eq('id', userId).maybeSingle();
          const subs = { ...(cur?.task_submissions || {}) };

          if (clearActivation) delete subs._act;
          else if (activatedAt !== undefined) subs._act = activatedAt;

          if (p.suspended !== undefined) {
            holdEmailChanged = Boolean(subs._suspended) !== Boolean(p.suspended);
            subs._suspended   = Boolean(p.suspended);
            subs._suspendedAt = p.suspended ? Date.now() : null;
            subs._suspendReason = p.suspendReason ?? '';
          }

          // Admin-verified count of KES 650 M-Pesa fees the client actually paid.
          // This is the ceiling for bulk/international fee credits, so a client
          // can't claim more deductions than the admin has recorded.
          if (p.mpesaFeesPaid !== undefined) {
            subs._mpesaFeesPaid = Math.max(0, Math.min(3, Math.floor(Number(p.mpesaFeesPaid) || 0)));
          }

          updates.task_submissions = subs;
        }

        const { data: updated, error: updErr } = await db.from('users')
          .update(updates).eq('id', userId).select().single();
        if (updErr) return res.json({ success: false, error: updErr.message });

        // Notify the account holder when an admin-entered balance increase is committed.
        // The message describes the balance change without attributing it to an administrator.
        if (balance !== undefined && Number(updated.balance || 0) > Number(previousBalance || 0) && updated.email && updated.task_submissions?._agent) {
          const credited = Number(updated.balance || 0) - Number(previousBalance || 0);
          try {
            await createEmailTransport('support').sendMail({
              to: updated.email,
              subject: 'Your Gweno Hub account balance has increased',
              text: `Hello ${updated.full_name || 'Agent'},\\n\\nYour account balance has been increased successfully.\\n\\nAmount credited: KSh ${credited.toLocaleString('en-KE')}\\nUpdated balance: KSh ${Number(updated.balance || 0).toLocaleString('en-KE')}\\n\\nGweno Hub Team`
            });
          } catch (balanceMailError) {
            console.error('[agent-balance-increase-email]', balanceMailError?.message || balanceMailError);
          }
        }

        // Notify the account holder only when the hold state actually changes.
        // Reuse the existing configured SMTP transport; no new environment keys.
        let emailSent = false;
        let warning = '';
        if (p.suspended !== undefined && holdEmailChanged) {
          const recipient = updated?.email;
          if (recipient) {
            const isHeld = Boolean(p.suspended);
            const reason = String(p.suspendReason || '').trim();
            const baseUrl = (process.env.PUBLIC_BASE_URL || 'https://gweno.business').replace(/\/$/, '');
            const subject = isHeld ? 'Gweno Hub agent account placed on hold' : 'Gweno Hub agent account hold released';
            const text = isHeld
              ? `Hello ${updated.full_name || 'Agent'},\n\nYour Gweno Hub agent account has temporarily been placed on hold.\n\nReason: ${reason || 'An account review is required.'}\n\nWhile the hold is active, earning activities are paused. Please follow the instructions above and contact support if you need clarification. Your account can still be accessed to view the available information.\n\nAgent dashboard: ${baseUrl}/agent-dashboard\nSupport: businesshub.comke@gmail.com\n\nGweno Hub Team`
              : `Hello ${updated.full_name || 'Agent'},\n\nYour Gweno Hub agent account hold has been released. You may now resume your normal agent activities.\n\nAgent dashboard: ${baseUrl}/agent-dashboard\nSupport: businesshub.comke@gmail.com\n\nGweno Hub Team`;
            try {
              await createEmailTransport('withdrawal').sendMail({ to: recipient, subject, text });
              emailSent = true;
            } catch (mailError) {
              warning = 'Account status was updated, but the email could not be sent. Check the existing SMTP configuration.';
              console.error('[agent-hold-email]', mailError?.message || mailError);
            }
          } else {
            warning = 'Account status was updated, but this agent has no email address.';
          }
        }
        return res.json({ success: true, user: norm(updated), emailSent, ...(warning ? { warning } : {}) });
      }

      case 'adminListManualWithdrawals': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) {
          return res.status(403).json({ error: 'Unauthorized' });
        }
        const { data, error } = await db.from('manual_withdrawals')
          .select('id,full_name,phone_masked,country,amount,status,created_at,updated_at,is_demo')
          .order('created_at', { ascending: false });
        if (error) return res.json({ data: [], error: error.message });
        return res.json({ data: (data || []).map(normManualWd) });
      }

      case 'adminCreateManualWithdrawal': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) {
          return res.status(403).json({ error: 'Unauthorized' });
        }
        const name = cleanManualWithdrawalName(p.fullName);
        const phone = cleanMaskedPhone(p.phone);
        const country = cleanManualWithdrawalName(p.country);
        const amount = Number(p.amount);
        const status = String(p.status || 'pending').toLowerCase();
        if (!name) return res.json({ success: false, error: 'Name is required.' });
        if (!phone) return res.json({ success: false, error: 'Masked phone number is required.' });
        if (!country) return res.json({ success: false, error: 'Country is required.' });
        if (!(amount > 0) || !Number.isFinite(amount)) return res.json({ success: false, error: 'Amount must be greater than 0.' });
        if (!validManualWithdrawalStatus(status)) return res.json({ success: false, error: 'Invalid withdrawal status.' });

        // A client cannot have another non-failed manual withdrawal within 24 hours.
        // A failed withdrawal may be followed by one new attempt; after that attempt,
        // the new pending/successful record blocks another withdrawal until 24 hours pass.
        const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        const { data: recent, error: recentErr } = await db.from('manual_withdrawals')
          .select('id,status,created_at').eq('phone_masked', phone)
          .gte('created_at', since).order('created_at', { ascending: false }).limit(1);
        if (recentErr) return res.json({ success: false, error: recentErr.message });
        const latest = recent?.[0];
        if (latest && latest.status !== 'failed') {
          return res.json({ success: false, error: 'This masked phone number already has a withdrawal within the last 24 hours. It cannot be withdrawn twice in one day.' });
        }
        if (latest && latest.status === 'failed' && status === 'failed') {
          return res.json({ success: false, error: 'A failed withdrawal cannot be recorded twice within 24 hours. The next attempt must be pending or successful.' });
        }

        const { data, error } = await db.from('manual_withdrawals').insert({
          full_name: name,
          phone_masked: phone,
          country,
          amount,
          status,
        }).select('id,full_name,phone_masked,country,amount,status,created_at,updated_at').single();
        if (error) return res.json({ success: false, error: error.message });
        return res.json({ success: true, data: normManualWd(data) });
      }

      case 'adminUpdateManualWithdrawal': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) {
          return res.status(403).json({ error: 'Unauthorized' });
        }
        if (!p.requestId) return res.json({ success: false, error: 'Missing manual withdrawal ID.' });
        const { data: current, error: currentErr } = await db.from('manual_withdrawals')
          .select('*').eq('id', p.requestId).maybeSingle();
        if (currentErr) return res.json({ success: false, error: currentErr.message });
        if (!current) return res.json({ success: false, error: 'Manual withdrawal not found.' });

        const name = cleanManualWithdrawalName(p.fullName !== undefined ? p.fullName : current.full_name);
        const phone = cleanMaskedPhone(p.phone !== undefined ? p.phone : current.phone_masked);
        const country = cleanManualWithdrawalName(p.country !== undefined ? p.country : current.country);
        const amount = Number(p.amount !== undefined ? p.amount : current.amount);
        const status = String(p.status !== undefined ? p.status : current.status).toLowerCase();
        if (!name) return res.json({ success: false, error: 'Name is required.' });
        if (!phone) return res.json({ success: false, error: 'Masked phone number is required.' });
        if (!country) return res.json({ success: false, error: 'Country is required.' });
        if (!(amount > 0) || !Number.isFinite(amount)) return res.json({ success: false, error: 'Amount must be greater than 0.' });
        if (!validManualWithdrawalStatus(status)) return res.json({ success: false, error: 'Invalid withdrawal status.' });

        // Do not run the duplicate-create guard when editing an existing record.
        // Admins must be able to correct Pending/Failed to Successful after payment.

        const { data, error } = await db.from('manual_withdrawals').update({
          full_name: name,
          phone_masked: phone,
          country,
          amount,
          status,
          updated_at: new Date().toISOString(),
        }).eq('id', p.requestId).select('id,full_name,phone_masked,country,amount,status,created_at,updated_at').single();
        if (error) return res.json({ success: false, error: error.message });
        return res.json({ success: true, data: normManualWd(data) });
      }

      case 'adminGenerateDemoManualWithdrawals': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) {
          return res.status(403).json({ error: 'Unauthorized' });
        }

        const count = Math.max(1, Math.min(400, Math.floor(Number(p.count) || 10)));
        const intervalMinutes = Math.max(1, Math.min(1440, Math.floor(Number(p.intervalMinutes) || 30)));
        const minAmount = Math.max(1, Number(p.minAmount) || 1000);
        const maxAmount = Math.max(minAmount, Number(p.maxAmount) || 10000);

        // Generated entries are DEMONSTRATION records, not real customer payments.
        // Country-specific name pools keep names aligned with the assigned country.
        const countries = [
          { country: 'Kenya', code: '+254', flag: '🇰🇪', method: 'mpesa', first: ['Brian','Mary','Kevin','Faith','Daniel','Amina','Wanjiku','Omondi','Otieno','Njeri','Kamau','Achieng','Kiptoo','Mwangi','Wairimu','Mutua','Kibet','Muthoni','Nyambura','Ouma'], last: ['Otieno','Wanjiku','Mwangi','Njeri','Ouma','Achieng','Kiptoo','Kamau','Mutua','Kibet','Muthoni','Nyambura','Omondi','Odhiambo','Wairimu','Kariuki','Chebet','Maina','Njoroge','Wambui'] },
          { country: 'Uganda', code: '+256', flag: '🇺🇬', method: 'bank', first: ['Samuel','Sarah','Joseph','Diana','Moses','Chantal','Aisha','Brian','Grace','Patrick','Miriam','Isaac','Ruth','Peter','Esther','Daniel','Joan','David'], last: ['Kato','Namukasa','Okello','Namusoke','Niyonzima','Nakato','Ssemanda','Kakooza','Akena','Tumusiime','Atim','Mugisha','Nabirye','Byaruhanga','Ocen','Kiconco'] },
          { country: 'Tanzania', code: '+255', flag: '🇹🇿', method: 'bank', first: ['Juma','Neema','Baraka','Asha','Hassan','Rehema','Zawadi','Mariam','Hamisi','Salma','Joseph','Amani','Fatuma','Omari','Hadija','Nuru'], last: ['Mushi','Mrema','Mwinyi','Mwakalinga','Mhando','Kweka','Msuya','Mashauri','Juma','Massawe','Nyerere','Bakari','Said','Magesa','Mwakipesile','Selemani'] },
          { country: 'Rwanda', code: '+250', flag: '🇷🇼', method: 'bank', first: ['Eric','Grace','Patrick','Claudine','Jean','Alice','Emmanuel','Aline','Chantal','Diane','Samuel','Yvonne','Pacifique','Diane','Beatrice','Olivier'], last: ['Habimana','Uwase','Niyonzima','Mukamana','Ndayisenga','Nkurunziza','Mugabo','Ingabire','Mutesi','Iradukunda','Bizimana','Uwamahoro','Nsengimana','Kayitesi','Munyaneza','Rukundo'] },
          { country: 'Burundi', code: '+257', flag: '🇧🇮', method: 'bank', first: ['Jean','Alice','Aline','Patrick','Chantal','Eric','Diane','Emmanuel','Odette','Nadia','Samuel','Claudine'], last: ['Ndayisenga','Nkurunziza','Niyonkuru','Nshimirimana','Nahimana','Ntahomvukiye','Manirakiza','Irakoze','Niyonzima','Barutwanayo','Bizimana','Niyibizi'] },
          { country: 'South Sudan', code: '+211', flag: '🇸🇸', method: 'bank', first: ['James','Mary','Deng','Rebecca','Peter','Nyandeng','Grace','John','Sarah','Mabior','Akol','Joseph'], last: ['Deng','Nyandeng','Garang','Atem','Ajak','Bol','Kuol','Lual','Manyang','Akot','Majok','Malual'] },
          { country: 'Ghana', code: '+233', flag: '🇬🇭', method: 'bank', first: ['Kwame','Ama','Kofi','Akosua','Yaw','Abena','Kojo','Efua','Nana','Adwoa','Kwesi','Esi'], last: ['Mensah','Owusu','Boateng','Asante','Osei','Appiah','Agyeman','Addo','Antwi','Acheampong','Amankwah','Frimpong'] },
          { country: 'Nigeria', code: '+234', flag: '🇳🇬', method: 'bank', first: ['Chinedu','Adaeze','Emeka','Ngozi','Tunde','Adebayo','Chioma','Ifeoma','Oluwaseun','Bola','Uche','Amaka'], last: ['Okafor','Adeyemi','Okonkwo','Eze','Balogun','Nwosu','Ibrahim','Afolabi','Olawale','Obi','Abubakar','Akinyemi'] },
          { country: 'South Africa', code: '+27', flag: '🇿🇦', method: 'bank', first: ['Thabo','Lerato','Sipho','Nomsa','Mandla','Zanele','Naledi','Bongani','Ayanda','Lindiwe','Kagiso','Nandi'], last: ['Nkosi','Dlamini','Mokoena','Ndlovu','Khumalo','Mthembu','Mahlangu','Naidoo','Pillay','Molefe','Maseko','Zulu'] },
          { country: 'Zambia', code: '+260', flag: '🇿🇲', method: 'bank', first: ['Chanda','Bwalya','Mwila','Mwamba','Thandiwe','Mutinta','Lusungu','Tembo','Misozi','Natasha'], last: ['Banda','Phiri','Zulu','Mwanza','Tembo','Sakala','Mulenga','Chileshe','Mumba','Kapasa'] },
          { country: 'Malawi', code: '+265', flag: '🇲🇼', method: 'bank', first: ['Chisomo','Tadala','Thoko','Yamikani','Mphatso','Memory','Blessings','Peter','Grace','Limbani'], last: ['Banda','Phiri','Moyo','Chirwa','Kamanga','Gondwe','Nkhoma','Zgambo','Kachale','Mvula'] },
          { country: 'Ethiopia', code: '+251', flag: '🇪🇹', method: 'bank', first: ['Abebe','Hana','Dawit','Mekdes','Tesfaye','Selam','Meron','Samuel','Liya','Mulu'], last: ['Bekele','Tadesse','Kebede','Haile','Alemu','Demissie','Girma','Assefa','Worku','Mekonnen'] },
        ];
        const rows = [];
        const base = Date.now();
        const statusForIndex = (i) => i % 10 < 6 ? 'successful' : i % 10 < 9 ? 'pending' : 'failed';
        for (let i = 0; i < count; i++) {
          const c = countries[i % countries.length];
          const cycle = Math.floor(i / countries.length);
          const first = c.first[(cycle * 7 + i) % c.first.length];
          const last = c.last[(cycle * 11 + i) % c.last.length];
          const fullName = `${first} ${last}`;
          const local = String(100000000 + ((i * 7919 + base) % 900000000));
          const phone = `${c.code}${local.slice(0, 3)}*****${local.slice(-2)}`;
          const amount = Math.round((minAmount + ((i * 1379) % Math.max(1, Math.floor(maxAmount - minAmount + 1)))) * 100) / 100;
          rows.push({
            full_name: fullName, phone_masked: phone, country: c.country, amount,
            status: statusForIndex(i), is_demo: true,
            created_at: new Date(base - (count - 1 - i) * intervalMinutes * 60 * 1000).toISOString(),
            updated_at: new Date().toISOString(),
          });
        }

        const { data, error } = await db.from('manual_withdrawals')
          .insert(rows)
          .select('id,full_name,phone_masked,country,amount,status,created_at,updated_at,is_demo');
        if (error) return res.json({ success: false, error: error.message });
        return res.json({ success: true, data: (data || []).map(normManualWd), count: data?.length || 0 });
      }

      case 'adminDeleteManualWithdrawal': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) {
          return res.status(403).json({ error: 'Unauthorized' });
        }
        if (!p.requestId) return res.json({ success: false, error: 'Missing manual withdrawal ID.' });
        const { error } = await db.from('manual_withdrawals').delete().eq('id', p.requestId);
        if (error) return res.json({ success: false, error: error.message });
        return res.json({ success: true });
      }

      case 'listPublicManualWithdrawals': {
        const { data, error } = await db.from('manual_withdrawals')
          .select('id,full_name,phone_masked,country,amount,status,created_at,updated_at,is_demo')
          .order('created_at', { ascending: false }).limit(200);
        if (error) return res.json({ data: [], error: error.message });
        return res.json({ data: (data || []).map(normManualWd) });
      }

      case 'adminListWithdrawals': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) {
          return res.status(403).json({ error: 'Unauthorized' });
        }
        const { data: wRows, error: wErr } = await db.from('withdrawal_requests')
          .select('*').order('requested_at', { ascending: false });
        if (wErr) return res.json({ data: [], error: wErr.message });
        return res.json({ data: (wRows || []).map(normWd) });
      }

      case 'adminUpdateWithdrawal': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) {
          return res.status(403).json({ error: 'Unauthorized' });
        }
        // Capture the previous status so approval-triggered actions only run on the
        // first transition to approved, not when an admin saves an already-approved row.
        const { data: previousWithdrawal } = await db.from('withdrawal_requests')
          .select('id,status,id_number,user_id').eq('id', p.requestId).maybeSingle();
        const newlyApprovedNormalWithdrawal = p.status === 'approved'
          && previousWithdrawal?.status !== 'approved'
          && !String(previousWithdrawal?.id_number || '').startsWith('__AGENT_COMMISSION__');
        if ((p.status === 'paid' || p.status === 'processing') && previousWithdrawal?.status !== p.status) {
          return res.json({ success: false, error: p.status === 'paid'
            ? 'To confirm a manual payment, use the Mark as Paid button after sending the money.'
            : 'Automatic B2C payouts are disabled. Please handle the payment manually.' });
        }
        const wUpdates = { updated_at: new Date().toISOString() };
        if (p.status   !== undefined) wUpdates.status    = p.status;
        if (p.amount   !== undefined) wUpdates.amount    = Number(p.amount);
        if (p.phone    !== undefined) wUpdates.phone     = p.phone;
        if (p.idNumber !== undefined) wUpdates.id_number = p.idNumber;
        if (p.fullName !== undefined) wUpdates.full_name = p.fullName;
        if (p.rejectReason !== undefined) wUpdates.reject_reason = p.rejectReason;
        let { data: wUp, error: wUpErr } = await db.from('withdrawal_requests')
          .update(wUpdates).eq('id', p.requestId).select().single();
        // If the reject_reason column hasn't been added yet, retry without it so
        // approve/reject/save still work (the reason just won't be stored).
        if (wUpErr && /reject_reason/.test(wUpErr.message || '')) {
          delete wUpdates.reject_reason;
          ({ data: wUp, error: wUpErr } = await db.from('withdrawal_requests')
            .update(wUpdates).eq('id', p.requestId).select().single());
        }
        if (wUpErr) return res.json({ success: false, error: wUpErr.message });
        if (newlyApprovedNormalWithdrawal && wUp.user_id && !String(wUp.id_number || '').startsWith('__AGENT_COMMISSION__')) {
          try {
            const { data: target } = await db.from('users').select('id,referred_by,task_submissions').eq('id', wUp.user_id).maybeSingle();
            if (target) {
              const ts = { ...(target.task_submissions || {}) };
              if (!ts._agentQualifiedAt) { ts._agentQualifiedAt = Date.now(); await db.from('users').update({ task_submissions: ts }).eq('id', target.id); }
              const { data: all } = await db.from('users').select('id,referred_by,task_submissions');
              const byId = new Map((all || []).map(x => [String(x.id), x])); let parent = String(target.referred_by || ''); const seen = new Set();
              while (parent && !seen.has(parent)) {
                seen.add(parent); const ancestor = byId.get(parent); if (!ancestor) break;
                const aSubs = { ...(ancestor.task_submissions || {}) }; const a = { ...(aSubs._agent || {}) };
                if (a.status === 'active' && !a.qualifiedClientIds?.map(String).includes(String(target.id))) {
                  a.qualifiedClientIds = [...(a.qualifiedClientIds || []), String(target.id)];
                  if (Number.isFinite(Number(a.qualifiedCountOverride))) a.qualifiedCountOverride = Number(a.qualifiedCountOverride) + 1;
                  if (Number.isFinite(Number(a.currentWeekQualifiedOverride))) a.currentWeekQualifiedOverride = Number(a.currentWeekQualifiedOverride) + 1;
                  a.pendingCommission = Number(a.pendingCommission || 0) + 434;
                  a.totalCommissionEarned = Number(a.totalCommissionEarned || 0) + 434;
                  const countForReward = Number.isFinite(Number(a.qualifiedCountOverride)) ? Number(a.qualifiedCountOverride) : a.qualifiedClientIds.length;
                  const rewardResult = applyAgentMilestoneRewards(a, countForReward);
                  aSubs._agent = a; await db.from('users').update({ task_submissions: aSubs }).eq('id', ancestor.id);
                  try { if (ancestor.email) await createEmailTransport('support').sendMail({ to: ancestor.email, subject: rewardResult.rewardsAdded > 0 ? 'Gweno Hub agent reward earned' : 'Gweno agent commission earned', text: `Hello ${ancestor.full_name || 'Agent'},\n\nA client in your referral network has had a withdrawal approved. KSh 434 has been added to your pending agent commission. The same client earns commission only once, regardless of future withdrawals.${rewardResult.rewardsAdded > 0 ? `\n\nCongratulations. You reached a 10-client reward milestone and KSh ${rewardResult.rewardsAdded.toLocaleString('en-KE')} has also been added to your available commission balance. Every additional set of 10 qualified clients earns another KSh 25,000.\n\nAgent dashboard: ${(process.env.PUBLIC_BASE_URL || 'https://gweno.business').replace(/\/$/, '')}/agent-dashboard` : ''}\n\nGweno Hub Team` }); } catch (commissionMailError) { console.error('[agent-commission-email]', commissionMailError?.message || commissionMailError); }
                }
                parent = String(ancestor.referred_by || '');
              }
            }
          } catch (commissionError) { console.error('[agent-commission]', commissionError?.message || commissionError); }
        }
        if (p.status === 'declined' && String(wUp.id_number || '').startsWith('__AGENT_COMMISSION__')) {
          try { const { data: owner } = await db.from('users').select('task_submissions').eq('id',wUp.user_id).maybeSingle(); if(owner){ const subs={...(owner.task_submissions||{})}; const a={...(subs._agent||{})}; if(!(a.withdrawalHistory||[]).some(x=>String(x.id)===String(wUp.id)&&x.status==='refunded')) { a.availableCommission=Number(a.availableCommission||0)+Number(wUp.amount||0); a.withdrawalHistory=(a.withdrawalHistory||[]).map(x=>String(x.id)===String(wUp.id)?{...x,status:'declined',refundedAt:Date.now()}:x); subs._agent=a; await db.from('users').update({task_submissions:subs}).eq('id',wUp.user_id); } } } catch(_){}
        }
        if (p.status !== undefined) {
          try {
            const { data: owner } = await db.from('users').select('email,full_name,premium,premium_paid_at,task_submissions').eq('id', wUp.user_id).maybeSingle();
            if (owner?.email) {
              const transport = createEmailTransport('withdrawal');
              const statusText = String(wUp.status || p.status);
              const isNewApproval = newlyApprovedNormalWithdrawal;
              const premiumPaidAt = Number(owner.premium_paid_at || 0);
              const hasActivePremium = Boolean(owner.premium && premiumPaidAt && Date.now() <= premiumPaidAt + ONE_MONTH_MS);
              const unwithdrawn = Array.isArray(owner.task_submissions?._unwithdrawnCredits) ? owner.task_submissions._unwithdrawnCredits : [];
              const exemptEarnings = unwithdrawn.filter(x => x?.sourceType === 'general_knowledge' || String(x?.taskId || '').startsWith('gk_')).reduce((sum,x) => sum + Math.max(0,Number(x.amount || 0)),0);
              const nonExemptEarnings = Math.max(0, Number(wUp.amount || 0) - Math.min(Number(wUp.amount || 0), exemptEarnings));
              const needsPremium = isNewApproval && !hasActivePremium && nonExemptEarnings > 0;
              const baseUrl = (process.env.PUBLIC_BASE_URL || 'https://gweno.business').replace(/\/$/, '');
              const premiumText = needsPremium
                ? `\n\nYour withdrawal request has been approved by our withdrawal team. To proceed with receiving your funds, please upgrade to Gweno Hub Premium within 24 hours of your withdrawal time to avoid decline if you have not already done so. Sign in to your account and open the Premium Upgrade section: ${baseUrl}/premium\n\nPlease note that approval of the withdrawal request is not itself confirmation that payment has been sent. You will receive a further update when your payment status changes.`
                : '';
              const premiumHtml = needsPremium
                ? `<p>Your withdrawal request has been approved by our administration team. To proceed with receiving your funds, please upgrade to <strong>Gweno Hub Premium</strong> if you have not already done so. Sign in and open the <a href=\"${baseUrl}/premium\">Premium Upgrade section</a>.</p><p>Approval of the withdrawal request is not itself confirmation that payment has been sent. You will receive a further update when your payment status changes.</p>`
                : '';
              await transport.sendMail({
                to: owner.email,
                subject: needsPremium ? 'Withdrawal approved — Premium upgrade required to receive funds' : `Withdrawal status update: ${statusText}`,
                text: `Hello ${owner.full_name || wUp.full_name || 'Client'},\n\nYour withdrawal request for KES ${Number(wUp.amount || 0).toLocaleString('en-KE')} has been updated to: ${statusText}.\n\nReference: ${wUp.id}${premiumText}\n\nGweno Hub Team`,
                html: `<p>Hello ${String(owner.full_name || wUp.full_name || 'Client').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')},</p><p>Your withdrawal request for <strong>KES ${Number(wUp.amount || 0).toLocaleString('en-KE')}</strong> has been updated to: <strong>${statusText.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}</strong>.</p><p>Reference: ${String(wUp.id).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}</p>${premiumHtml}<p>Gweno Hub Team</p>`,
              });
            }
          } catch (mailErr) { console.error('[withdrawal-email] status notice failed:', mailErr?.message || mailErr); }
        }
        return res.json({ success: true, data: normWd(wUp) });
      }

      case 'adminMarkWithdrawalPaid': {
        // Manual payout: admin has sent the money via their M-Pesa Business
        // account, now marks it paid and the user's balance is deducted.
        // Idempotent via the status guard so a double-click can't double-deduct.
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        const { data: wd } = await db.from('withdrawal_requests').select('*').eq('id', p.requestId).maybeSingle();
        if (!wd) return res.json({ success: false, error: 'Withdrawal request not found.' });
        if (wd.status === 'paid') return res.json({ success: false, error: 'This withdrawal is already marked paid.' });
        if (wd.status === 'declined') return res.json({ success: false, error: 'This withdrawal was declined. Change its status only after reviewing the request.' });
        if (String(wd.id_number || '').startsWith('__AGENT_COMMISSION__') && wd.status !== 'approved') return res.json({ success:false, error:'Approve this agent withdrawal before marking it as paid.' });
        if (wd.status === 'processing') return res.json({ success: false, error: 'This request has a legacy B2C payout marked as processing. Verify its M-Pesa result first to avoid paying twice; if no payout occurred, return it to Pending before marking it paid manually.' });

        const amount = Number(wd.amount || 0);
        if (wd.user_id && amount > 0) {
          const { data: u } = await db.from('users').select('balance,task_submissions').eq('id', wd.user_id).maybeSingle();
          if (u) {
            const userSubs = { ...(u.task_submissions || {}) };
            if (String(wd.id_number || '').startsWith('__AGENT_COMMISSION__')) {
              const a = { ...(userSubs._agent || {}) }; a.paidCommission = Number(a.paidCommission || 0) + amount;
              a.withdrawalHistory = (a.withdrawalHistory || []).map(x => String(x.id) === String(wd.id) ? { ...x, status:'paid', paidAt:Date.now() } : x); userSubs._agent = a;
              await db.from('users').update({ task_submissions: userSubs }).eq('id', wd.user_id);
            } else {
              const oldBalance = Number(u.balance || 0); const newBalance = Math.max(0, oldBalance - amount);
              // Consume the oldest tracked earnings first so a later withdrawal
              // cannot reuse an already-paid general-knowledge exemption.
              let remainingToConsume = amount;
              const credits = (Array.isArray(userSubs._unwithdrawnCredits) ? userSubs._unwithdrawnCredits : [])
                .map(item => ({ ...item, amount: Math.max(0, Number(item.amount || 0)) }))
                .sort((a,b) => Number(a.creditedAt || 0) - Number(b.creditedAt || 0));
              const remainingCredits = credits.map(item => {
                const consumed = Math.min(item.amount, remainingToConsume);
                remainingToConsume -= consumed;
                return { ...item, amount: item.amount - consumed };
              }).filter(item => item.amount > 0);
              userSubs._unwithdrawnCredits = newBalance > 0 ? remainingCredits : [];
              await db.from('users').update({ balance: newBalance, task_submissions: userSubs }).eq('id', wd.user_id);
            }
          }
        }
        const { data: updated, error } = await db.from('withdrawal_requests')
          .update({ status: 'paid', updated_at: new Date().toISOString() }).eq('id', p.requestId).select().single();
        if (error) return res.json({ success: false, error: error.message });
        await logAction(db, { action: 'withdrawal_marked_paid', entity: 'withdrawal', entityId: p.requestId,
          detail: `KES ${amount} to ${wd.phone || ''} (manual M-Pesa) — balance deducted` });
        try {
          const { data: owner } = await db.from('users').select('email,full_name').eq('id', wd.user_id).maybeSingle();
          if (owner?.email) await createEmailTransport('withdrawal').sendMail({
            to: owner.email, subject: 'Your GWENO Hub withdrawal has been marked as paid',
            text: `Hello ${owner.full_name || wd.full_name || 'Client'},\n\nYour ${String(wd.id_number || '').startsWith('__AGENT_COMMISSION__') ? 'agent commission ' : ''}withdrawal request for KES ${amount.toLocaleString('en-KE')} has been marked as PAID by the GWENO Hub team.\nReference: ${wd.id}\n\nIf the funds have not arrived, please contact support and provide this reference.\n\nGWENO Hub Team`,
          });
        } catch (mailErr) { console.error('[withdrawal-paid-email]', mailErr?.message || mailErr); }
        return res.json({ success: true, data: normWd(updated) });
      }

      case 'adminPayoutWithdrawal': {
        // GWENO withdrawals are paid manually outside the app. Keep this legacy
        // operation disabled so a UI call or stale client cannot trigger a real B2C payout.
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        return res.json({ success: false, error: 'Automatic M-Pesa B2C payouts are disabled. Send the payment manually, then use Mark as Paid in the Withdrawals section.' });
      }

      case 'adminDeleteWithdrawal': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) {
          return res.status(403).json({ error: 'Unauthorized' });
        }
        const { error: delErr } = await db.from('withdrawal_requests')
          .delete().eq('id', p.requestId);
        if (delErr) return res.json({ success: false, error: delErr.message });
        return res.json({ success: true });
      }

      case 'adminDeleteUser': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) {
          return res.status(403).json({ error: 'Unauthorized' });
        }
        if (!p.userId) return res.json({ success: false, error: 'No user id provided.' });
        const { error: delErr } = await db.from('users').delete().eq('id', p.userId);
        if (delErr) return res.json({ success: false, error: delErr.message });
        return res.json({ success: true });
      }

      case 'adminDeleteUsersById': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) {
          return res.status(403).json({ error: 'Unauthorized' });
        }
        const ids = [...new Set((Array.isArray(p.userIds) ? p.userIds : [])
          .map(id => String(id || '').trim()).filter(Boolean))];
        if (!ids.length) return res.json({ success: false, error: 'Select at least one client.' });
        if (ids.length > 500) return res.json({ success: false, error: 'Select no more than 500 accounts at a time.' });
        const { data: matched, error: selErr } = await db.from('users').select('id').in('id', ids);
        if (selErr) return res.json({ success: false, error: selErr.message });
        const foundIds = (matched || []).map(row => row.id);
        if (foundIds.length) {
          const { error: delErr } = await db.from('users').delete().in('id', foundIds);
          if (delErr) return res.json({ success: false, error: delErr.message });
        }
        return res.json({ success: true, deleted: foundIds.length });
      }

      case 'adminDeleteUsersByEmail': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) {
          return res.status(403).json({ error: 'Unauthorized' });
        }
        // Normalise the pasted list to a unique, lower-cased set of exact addresses
        const targets = new Set(
          (p.emails || []).map(e => String(e).trim().toLowerCase()).filter(Boolean)
        );
        if (!targets.size) return res.json({ success: false, error: 'No emails provided.' });

        // Match case-insensitively in JS so we only ever delete EXACT addresses
        const { data: rows, error: selErr } = await db.from('users').select('id,email');
        if (selErr) return res.json({ success: false, error: selErr.message });

        const matched  = (rows || []).filter(r => targets.has(String(r.email || '').trim().toLowerCase()));
        const ids      = matched.map(r => r.id);
        const foundSet = new Set(matched.map(r => String(r.email || '').trim().toLowerCase()));
        const notFound = [...targets].filter(t => !foundSet.has(t));

        if (ids.length) {
          const { error: bulkErr } = await db.from('users').delete().in('id', ids);
          if (bulkErr) return res.json({ success: false, error: bulkErr.message });
        }
        return res.json({
          success: true,
          deleted: ids.length,
          deletedEmails: matched.map(r => r.email),
          notFound,
        });
      }

      // ─── Task management ──────────────────────────────────────────────────
      case 'listTasks': {
        // Public: active admin-created tasks for the dashboard/submit page.
        // Offer tasks expire 9 hours after creation (handled server-side).
        const { data, error } = await db.from('tasks')
          .select('*').eq('active', true).order('created_at', { ascending: false });
        if (error) return res.json({ data: [], error: error.message });
        const OFFER_WINDOW_MS = 9 * 60 * 60 * 1000;
        const nowMs = Date.now();
        const live = (data || []).filter(t => {
          if (String(t.id).startsWith('offer_') && t.created_at
              && nowMs - new Date(t.created_at).getTime() > OFFER_WINDOW_MS) return false;
          return true;
        });
        return res.json({ data: live.map(normTask) });
      }

      // ── Marketplace (Phase A): user-posted tasks ──────────────────────────
      // Identity is derived from the signed session token; the creator is
      // encoded in the task id ("<uid>~<rand>") so ownership needs no schema
      // change and can be authorized on edit/delete.
      case 'createUserTask': {
        const uid = verifyToken(p.authToken);
        if (!uid) return res.status(403).json({ error: 'Unauthorized' });
        const title = clean(p.title, 120);
        if (!nonEmpty(title)) return res.json({ success: false, error: 'Task title is required.' });
        const reward = Math.floor(Number(p.reward) || 0);
        if (!(reward > 0))       return res.json({ success: false, error: 'Enter a valid reward amount.' });
        if (reward > 1000000)    return res.json({ success: false, error: 'Reward amount is too high.' });
        const category    = clean(p.category, 40) || 'General';
        const description = clean(p.description, 2000);
        const instructions = clean(p.instructions, 2000);
        const deadline    = clean(p.deadline, 40);
        const workers     = Math.max(1, Math.min(50, Math.floor(Number(p.workers) || 1)));

        const { data: u } = await db.from('users').select('full_name, balance').eq('id', uid).maybeSingle();
        if (!u) return res.status(403).json({ error: 'Unauthorized' });

        // Escrow: the creator pre-funds the full payout (reward × workers). The
        // amount is held out of their balance now and released to workers on
        // approval (or refunded if the task is removed with unclaimed slots).
        const hold    = reward * workers;
        const balance = Number(u.balance || 0);
        if (balance < hold) {
          return res.json({ success: false, error: `Insufficient balance. Funding this task needs KES ${hold.toLocaleString('en-KE')} (reward × workers); your balance is KES ${balance.toLocaleString('en-KE')}.` });
        }

        // Anti-spam: cap active postings + block duplicate titles by the same user.
        const { count } = await db.from('tasks')
          .select('id', { count: 'exact', head: true }).like('id', `${uid}~%`).eq('active', true);
        if ((count || 0) >= 15) return res.json({ success: false, error: 'You already have 15 active posted tasks. Remove some first.' });
        const { data: dup } = await db.from('tasks')
          .select('id').like('id', `${uid}~%`).eq('title', title).eq('active', true).limit(1);
        if (dup && dup.length) return res.json({ success: false, error: 'You already have an active task with this title.' });

        const id = `${uid}~${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
        const fullDesc  = deadline ? `${description}\n\nDeadline: ${deadline}` : description;
        const questions = instructions ? [instructions] : [];
        const { data, error } = await db.from('tasks').insert({
          id, title, description: fullDesc, category,
          poster: clean(u.full_name, 80) || 'Member', location: 'Remote',
          questions, payment: reward, slots: workers, active: true,
        }).select().single();
        if (error) return res.json({ success: false, error: error.message });

        // Debit the escrow only after the task row was created successfully.
        await db.from('users').update({ balance: balance - hold }).eq('id', uid);
        await logAction(db, { action: 'user_task_posted', entity: 'task', entityId: id, detail: `by:${uid} reward:${reward} workers:${workers} escrow:${hold} "${title}"` });
        return res.json({ success: true, task: normTask(data), escrowHeld: hold });
      }

      case 'listMyTasks': {
        const uid = verifyToken(p.authToken);
        if (!uid) return res.status(403).json({ error: 'Unauthorized' });
        const { data, error } = await db.from('tasks')
          .select('*').like('id', `${uid}~%`).order('created_at', { ascending: false });
        if (error) return res.json({ data: [], error: error.message });
        return res.json({ data: (data || []).map(normTask) });
      }

      case 'deleteMyTask': {
        const uid = verifyToken(p.authToken);
        if (!uid) return res.status(403).json({ error: 'Unauthorized' });
        const taskId = String(p.taskId || '');
        if (!taskId.startsWith(`${uid}~`)) return res.status(403).json({ error: 'You can only remove your own tasks.' });
        // Refund the escrow that hasn't been paid out yet: reward × unclaimed slots.
        const { data: t } = await db.from('tasks').select('payment, slots, claimed').eq('id', taskId).maybeSingle();
        if (!t) return res.json({ success: false, error: 'Task not found.' });
        const refund = Math.max(0, Number(t.payment || 0) * (Number(t.slots || 0) - Number(t.claimed || 0)));
        const { error } = await db.from('tasks').delete().eq('id', taskId);
        if (error) return res.json({ success: false, error: error.message });
        if (refund > 0) {
          const { data: u } = await db.from('users').select('balance').eq('id', uid).maybeSingle();
          if (u) await db.from('users').update({ balance: Number(u.balance || 0) + refund }).eq('id', uid);
        }
        await logAction(db, { action: 'user_task_removed', entity: 'task', entityId: taskId, detail: `by:${uid} refund:${refund}` });
        return res.json({ success: true, refund });
      }

      // ── Marketplace review (Phase B): the task CREATOR reviews submissions to
      // their own tasks. Approving releases escrow to the worker; rejecting or
      // requesting corrections notifies the worker with a reason. ─────────────
      case 'listMyReviewSubmissions': {
        const uid = verifyToken(p.authToken);
        if (!uid) return res.status(403).json({ error: 'Unauthorized' });
        const { data, error } = await db.from('submissions')
          .select('*').like('task_id', `${uid}~%`).order('created_at', { ascending: false }).limit(200);
        if (error) return res.json({ data: [], error: error.message });
        return res.json({ data: (data || []).map(normSub) });
      }

      case 'reviewSubmission': {
        const uid = verifyToken(p.authToken);
        if (!uid) return res.status(403).json({ error: 'Unauthorized' });
        const status = p.status;
        const allowed = ['approved', 'rejected', 'correction'];
        if (!allowed.includes(status)) return res.json({ success: false, error: 'Invalid status.' });
        const { data: sub } = await db.from('submissions').select('*').eq('id', p.submissionId).maybeSingle();
        if (!sub) return res.json({ success: false, error: 'Submission not found.' });
        // Authorization: the submission's task must belong to this creator.
        if (!String(sub.task_id || '').startsWith(`${uid}~`)) {
          return res.status(403).json({ error: 'You can only review submissions to your own tasks.' });
        }
        const reason = clean(p.reason, 500);
        const reward = Number(sub.reward || 0);
        const isNewApproval = status === 'approved' && sub.status !== 'approved';

        if (isNewApproval) {
          // Enforce the worker cap: never pay out more than the funded slots.
          const { data: t } = await db.from('tasks').select('slots, claimed').eq('id', sub.task_id).maybeSingle();
          if (t && Number(t.claimed || 0) >= Number(t.slots || 0)) {
            return res.json({ success: false, error: 'All funded worker slots for this task are already filled.' });
          }
          if (sub.user_id && reward > 0) {
            const { data: w } = await db.from('users').select('balance, completed_tasks').eq('id', sub.user_id).maybeSingle();
            if (w) {
              const { data: ledgerUser } = await db.from('users').select('task_submissions').eq('id', sub.user_id).maybeSingle();
              const ledgerSubs = { ...(ledgerUser?.task_submissions || {}) };
              const ledgerCredits = Array.isArray(ledgerSubs._unwithdrawnCredits) ? ledgerSubs._unwithdrawnCredits : [];
              if (!ledgerCredits.some(item => String(item.id) === String(sub.id))) ledgerCredits.push({ id: String(sub.id), amount: reward, creditedAt: Date.now(), taskId: String(sub.task_id || ''), sourceType: 'existing_task' });
              ledgerSubs._unwithdrawnCredits = ledgerCredits;
              const { error: rewardError } = await db.from('users').update({
                balance:         Number(w.balance || 0) + reward,
                completed_tasks: Number(w.completed_tasks || 0) + 1,
                task_submissions: ledgerSubs,
              }).eq('id', sub.user_id);
              if (rewardError) return res.json({ success: false, error: `Could not credit task earnings: ${rewardError.message}` });
            }
          }
          if (t) await db.from('tasks').update({ claimed: Number(t.claimed || 0) + 1 }).eq('id', sub.task_id);
        }

        const updates = { status, updated_at: new Date().toISOString() };
        if (p.reason !== undefined) updates.reason = reason;
        const { data: updated, error } = await db.from('submissions').update(updates).eq('id', p.submissionId).select().single();
        if (error) return res.json({ success: false, error: error.message });

        // Notify the worker of the outcome.
        const tt = sub.task_title || 'your task';
        if (status === 'approved') {
          await pushNotif(db, sub.user_id, { type: 'approved', title: 'Submission approved — you got paid', body: `Your work on "${tt}" was approved and KES ${reward.toLocaleString('en-KE')} was credited to your balance.` });
        } else if (status === 'rejected') {
          await pushNotif(db, sub.user_id, { type: 'rejected', title: 'Submission rejected', body: `Your work on "${tt}" was rejected.${reason ? ` Reason: ${reason}` : ''}` });
        } else {
          await pushNotif(db, sub.user_id, { type: 'correction', title: 'Corrections requested', body: `The creator asked for changes on "${tt}".${reason ? ` ${reason}` : ''}` });
        }
        // Email the worker for every creator review result. Email failure must
        // not undo the saved review or the balance credit.
        try {
          const { data: worker } = await db.from('users').select('email,full_name').eq('id', sub.user_id).maybeSingle();
          if (worker?.email) {
            const base = (process.env.PUBLIC_BASE_URL || 'https://gweno.business').replace(/\/$/, '');
            const subject = status === 'approved' ? 'Your task was verified and approved' : status === 'rejected' ? 'Update on your task submission' : 'Corrections required for your task';
            const outcome = status === 'approved'
              ? `Your submission for "${tt}" was approved and KES ${reward.toLocaleString('en-KE')} was credited to your balance.`
              : status === 'rejected'
                ? `Your submission for "${tt}" was rejected.${reason ? ` Reason: ${reason}` : ''}`
                : `Your submission for "${tt}" needs corrections.${reason ? ` Reason: ${reason}` : ''} Please open the relevant task in your dashboard and submit the corrected work.`;
            await createEmailTransport('transactional').sendMail({
              to: worker.email, subject,
              text: `Hello ${worker.full_name || 'Client'},\n\n${outcome}\n\nDashboard: ${base}/dashboard\n\nGWENO Hub Team`,
            });
          }
        } catch (mailErr) { console.error('[creator-review-email]', mailErr?.message || mailErr); }
        await logAction(db, { action: `creator_review_${status}`, entity: 'submission', entityId: p.submissionId, detail: `by:${uid} task:${sub.task_id} worker:${sub.user_id} reward:${reward}${reason ? ` reason:${reason}` : ''}` });
        return res.json({ success: true, submission: normSub(updated) });
      }

      // ── Payment ledger ────────────────────────────────────────────────────
      // Record a payment attempt (idempotent by provider+reference). Used by the
      // manual M-Pesa Till flow so every payment is persisted + auditable, not
      // just emailed. Daraja STK/B2C keep their own detailed mpesa_transactions.
      case 'logPayment': {
        const uid = verifyToken(p.authToken);
        if (!uid) return res.status(401).json({ error: 'Unauthorized' });
        const type     = clean(p.type, 40) || 'other';
        const amount   = Math.max(0, Number(p.amount) || 0);
        const provider = clean(p.provider, 30) || 'mpesa_till';
        const phone    = clean(p.phone, 30);
        const reference = clean(p.reference, 120) || `till:${uid}:${type}:${amount}`;
        try {
          const { data: ex } = await db.from('payment_events')
            .select('id').eq('provider', provider).eq('reference', reference).maybeSingle();
          if (ex) {
            await db.from('payment_events').update({ status: 'pending', updated_at: new Date().toISOString() }).eq('id', ex.id);
            return res.json({ success: true, id: ex.id, duplicate: true });
          }
          const { data, error } = await db.from('payment_events').insert({
            user_id: uid, type, amount, currency: 'KES', provider, reference, phone,
            status: 'pending', verify_status: 'unverified',
          }).select().single();
          if (error) return res.json({ success: false, error: error.message });
          await logAction(db, { action: 'payment_pending', entity: 'payment', entityId: reference, detail: `${provider} ${type} KES ${amount} by:${uid}` });
          return res.json({ success: true, id: data?.id });
        } catch (e) {
          return res.json({ success: false, error: e?.message || 'Ledger unavailable' });
        }
      }

      // Admin unified transactions view (merges the Daraja ledger + payment_events).
      case 'adminVerifyTransaction': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ success: false, error: 'Unauthorized' });
        const txId = String(p.transactionId || '');
        const action = p.verifyAction === 'unverify' ? 'unverify' : 'verify';
        const now = new Date().toISOString();
        if (txId.startsWith('m')) {
          const id = txId.slice(1);
          const { data: tx, error: txError } = await db.from('mpesa_transactions').select('*').eq('id', id).maybeSingle();
          if (txError || !tx) return res.json({ success: false, error: 'Transaction not found.' });
          if (action === 'unverify') {
            const { error } = await db.from('mpesa_transactions').update({ verify_status: 'unverified', updated_at: now }).eq('id', id);
            if (error) return res.json({ success: false, error: error.message });
            await logAction(db, { action: 'payment_unverified', entity: 'payment', entityId: id, detail: `purpose:${tx.purpose || ''} reference:${tx.checkout_request_id || ''}` });
            return res.json({ success: true, verifyStatus: 'unverified', status: tx.status, message: 'Marked unverified. No payment effects were reversed.' });
          }
          if (tx.status !== 'success') {
            const result = await completeStk({ checkoutRequestId: tx.checkout_request_id, resultCode: 0, resultDesc: 'Manually verified by admin', receipt: tx.mpesa_receipt || '' });
            if (result?.error) return res.json({ success: false, error: result.error });
            if (result?.failed && !result?.applied && !result?.alreadyDone) return res.json({ success: false, error: 'Could not apply the normal payment success process.' });
          }
          const { error: markError } = await db.from('mpesa_transactions').update({ verify_status: 'verified', result_desc: 'Manually verified by admin', updated_at: now }).eq('id', id);
          if (markError) return res.json({ success: false, error: markError.message });
          await logAction(db, { action: 'payment_manually_verified', entity: 'payment', entityId: id, detail: `purpose:${tx.purpose || ''} reference:${tx.checkout_request_id || ''} amount:${tx.amount || 0}` });
          if (String(tx.purpose || '') === 'withdrawal_fee' && tx.user_id) {
            try {
              const { data: user } = await db.from('users').select('email,full_name').eq('id', tx.user_id).maybeSingle();
              if (user?.email) {
                const transporter = createEmailTransport('withdrawal');
                const base = (process.env.PUBLIC_BASE_URL || 'https://gweno.business').replace(/\/$/, '');
                await transporter.sendMail({
                  to: user.email,
                  subject: 'Your withdrawal fee has been verified — no further payment required',
                  text: `Hello ${user.full_name || 'Gweno client'},\n\nOur admin team has verified your withdrawal-fee payment of KES ${Number(tx.amount || 0).toLocaleString('en-KE')}. You do not need to pay this fee again.\n\nPlease sign in to your GWENO account and open ${base}/withdraw. Enter and submit your withdrawal details. The system will use your already-verified fee payment. If you already submitted details, please return to Withdraw and submit them again if the request is not showing.\n\nGweno Hub Team`,
                });
              }
            } catch (mailError) { console.error('[admin-verify] withdrawal recovery email failed:', mailError?.message || mailError); }
          }
          return res.json({ success: true, verifyStatus: 'verified', status: 'successful', message: 'Payment verified and normal success processing invoked.' });
        }
        if (txId.startsWith('e')) {
          const id = txId.slice(1);
          const { data: event, error: eventError } = await db.from('payment_events').select('*').eq('id', id).maybeSingle();
          if (eventError || !event) return res.json({ success: false, error: 'Transaction not found.' });
          if (action === 'unverify') {
            const { error } = await db.from('payment_events').update({ verify_status: 'unverified', updated_at: now }).eq('id', id);
            if (error) return res.json({ success: false, error: error.message });
            await logAction(db, { action: 'payment_unverified', entity: 'payment', entityId: id, detail: `type:${event.type || ''} reference:${event.reference || ''} amount:${event.amount || 0}` });
            return res.json({ success: true, verifyStatus: 'unverified', status: event.status, message: 'Marked unverified. Previously applied account changes were not reversed.' });
          }
          const type = String(event.type || '').toLowerCase();
          const amount = Number(event.amount || 0);
          let user = null;
          if (event.user_id) {
            const { data, error: userError } = await db.from('users').select('*').eq('id', event.user_id).maybeSingle();
            if (userError) return res.json({ success: false, error: userError.message });
            user = data;
          }
          if (event.status === 'success' && event.verify_status === 'verified'
              && ['premium', 'premium_membership'].includes(type) && user?.premium && user?.premium_paid_at) {
            return res.json({ success: true, verifyStatus: 'verified', status: 'successful', message: 'This payment is already verified and Premium is active.' });
          }
          if (['premium', 'premium_membership'].includes(type)) {
            if (amount !== PREMIUM_FEE) return res.json({ success: false, error: `Premium verification requires a KES ${PREMIUM_FEE} payment; this record is KES ${amount}.` });
            if (!user) return res.json({ success: false, error: 'The account linked to this payment could not be found.' });
            const { count, error: eligibilityError } = await db.from('withdrawal_requests').select('id', { count: 'exact', head: true }).eq('user_id', event.user_id).eq('status', 'approved');
            if (eligibilityError || Number(count || 0) < 1) return res.json({ success: false, error: 'Premium can only be activated after an admin-approved withdrawal. The payment has not been applied; please review the account eligibility.' });
            const { error: premiumError } = await db.from('users').update({ premium: true, premium_paid_at: Date.now() }).eq('id', event.user_id);
            if (premiumError) return res.json({ success: false, error: premiumError.message });
            try {
              const emailResult = await sendSubscriptionEmail({ email: user.email, name: user.full_name, type: 'premium', wasPremium: Boolean(user.premium_paid_at) });
              if (!emailResult?.success) console.error('[admin-verify-event] premium email not sent:', emailResult?.message || 'unknown email error');
            } catch (mailError) { console.error('[admin-verify-event] premium email error:', mailError?.message || mailError); }
          } else if (['registration', 'activation', 'activation_topup'].includes(type)) {
            if (!user) return res.json({ success: false, error: 'The account linked to this payment could not be found.' });
            if (amount <= 0 || amount > 50) return res.json({ success: false, error: 'Activation payment amount is invalid.' });
            const subs = { ...(user.task_submissions || {}) };
            const priorActAt = Number(subs._act || 0);
            const alreadyActive = Boolean(priorActAt && Date.now() <= priorActAt + 30 * 24 * 60 * 60 * 1000);
            if (!alreadyActive) {
              subs._act = Date.now();
              const { error: activationError } = await db.from('users').update({ activated: true, task_submissions: subs, balance: Math.max(0, Number(user.balance || 0) + amount - 50) }).eq('id', event.user_id);
              if (activationError) return res.json({ success: false, error: activationError.message });
              try {
                if (user.email) await createEmailTransport('subscription').sendMail({ to: user.email, subject: 'Your Gweno Hub account is activated', text: `Hello ${user.full_name || 'Client'},

Your account activation payment of KES ${amount} has been manually verified. Your account is now activated.

Dashboard: ${(process.env.PUBLIC_BASE_URL || 'https://gweno.business').replace(/\/$/, '')}/dashboard

Gweno Hub Team` });
              } catch (mailError) { console.error('[admin-verify-event] activation email error:', mailError?.message || mailError); }
            }
          } else if (type === 'withdrawal_fee') {
            if (!user) return res.json({ success: false, error: 'The account linked to this payment could not be found.' });
            try {
              if (user.email) await createEmailTransport('withdrawal').sendMail({ to: user.email, subject: 'Your withdrawal fee has been verified — no further payment required', text: `Hello ${user.full_name || 'Gweno client'},

Our admin team has verified your withdrawal-fee payment of KES ${amount.toLocaleString('en-KE')}. You do not need to pay this fee again. Sign in to your GWENO account and continue to Withdrawals to submit your details.

Gweno Hub Team` });
            } catch (mailError) { console.error('[admin-verify-event] withdrawal fee email error:', mailError?.message || mailError); }
          }
          const { error } = await db.from('payment_events').update({ verify_status: 'verified', status: 'success', updated_at: now }).eq('id', id);
          if (error) return res.json({ success: false, error: error.message });
          await logAction(db, { action: 'payment_manually_verified', entity: 'payment', entityId: id, detail: `type:${event.type || ''} reference:${event.reference || ''} amount:${event.amount || 0}` });
          return res.json({ success: true, verifyStatus: 'verified', status: 'successful', message: type === 'premium' || type === 'premium_membership' ? 'Payment verified and Premium activated.' : type === 'registration' || type === 'activation' || type === 'activation_topup' ? 'Payment verified and activation applied.' : 'Transaction marked successful and verified.' });
        }
        return res.json({ success: false, error: 'Unsupported transaction reference.' });
      }

      // Admin unified transactions view (merges the Daraja ledger + payment_events).
      case 'adminListTransactions': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        const mapDStatus = s => ({ success: 'successful', pending: 'pending', failed: 'failed', timeout: 'pending', cancelled: 'cancelled' }[s] || s || 'pending');
        let daraja = [], events = [];
        try { const { data } = await db.from('mpesa_transactions').select('*').order('created_at', { ascending: false }).limit(500); daraja = data || []; } catch (_) {}
        try { const { data } = await db.from('payment_events').select('*').order('created_at', { ascending: false }).limit(500); events = data || []; } catch (_) {}
        const fromDaraja = daraja.map(r => ({
          id: `m${r.id}`, provider: 'daraja', type: r.purpose || '', amount: Number(r.amount || 0), currency: 'KES',
          reference: (() => { const rc = String(r.mpesa_receipt || r.receipt || '').trim(); return rc && !/^ADMIN-VERIFIED-/i.test(rc) ? rc : (r.checkout_request_id || ''); })(),
          receiptConfirmed: Boolean(String(r.mpesa_receipt || r.receipt || '').trim() && !/^ADMIN-VERIFIED-/i.test(String(r.mpesa_receipt || r.receipt || ''))),
          checkoutRequestId: r.checkout_request_id || '', phone: r.phone || '', email: '',
          userId: r.user_id || '', status: mapDStatus(r.status),
          verifyStatus: (String(r.result_code) === '0' || r.status === 'success') ? 'verified' : 'unverified',
          resultDescription: r.result_desc || '', resultCode: r.result_code ?? '',
          createdAt: r.created_at,
        }));
        const fromEvents = events.map(r => ({
          id: `e${r.id}`, provider: r.provider || '', type: r.type || '', amount: Number(r.amount || 0), currency: r.currency || 'KES',
          reference: r.reference || '', phone: r.phone || '', email: r.email || '', userId: r.user_id || '',
          status: r.status || 'pending', verifyStatus: r.verify_status || 'unverified', resultDescription: r.result_desc || '', resultCode: r.result_code ?? '', createdAt: r.created_at,
        }));
        let all = [...fromDaraja, ...fromEvents].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        if (p.provider) all = all.filter(t => t.provider === p.provider);
        if (p.type)     all = all.filter(t => t.type === p.type);
        if (p.status)   all = all.filter(t => t.status === p.status);
        return res.json({ data: all.slice(0, 600) });
      }

      // ── Notifications ─────────────────────────────────────────────────────
      case 'markNotificationsRead': {
        const uid = verifyToken(p.authToken);
        if (!uid) return res.status(403).json({ error: 'Unauthorized' });
        const { data: u } = await db.from('users').select('task_submissions').eq('id', uid).maybeSingle();
        if (!u) return res.json({ success: false });
        const subs = { ...(u.task_submissions || {}) };
        if (Array.isArray(subs._notifs) && subs._notifs.length) {
          subs._notifs = subs._notifs.map(n => ({ ...n, read: true }));
          await db.from('users').update({ task_submissions: subs }).eq('id', uid);
        }
        return res.json({ success: true });
      }

      case 'adminListTasks': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        const { data, error } = await db.from('tasks')
          .select('*').order('created_at', { ascending: false });
        if (error) return res.json({ data: [], error: error.message });
        return res.json({ data: (data || []).map(normTask) });
      }

      case 'adminCreateTask': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        if (!p.title || !String(p.title).trim()) return res.json({ success: false, error: 'Title is required.' });
        const id = 'task_' + Date.now();
        const { data, error } = await db.from('tasks').insert({
          id,
          title:       String(p.title).trim(),
          description: p.description ?? '',
          category:    p.category ?? 'General',
          poster:      p.poster   ?? 'Gweno Hub',
          location:    p.location ?? 'Remote',
          questions:   Array.isArray(p.questions) ? p.questions : [],
          payment:     Number(p.payment ?? 0),
          slots:       Number(p.slots ?? 0),
          active:      p.active !== undefined ? Boolean(p.active) : true,
        }).select().single();
        if (error) return res.json({ success: false, error: error.message });
        return res.json({ success: true, task: normTask(data) });
      }

      case 'adminUpdateTask': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        const updates = {};
        ['title', 'description', 'category', 'poster', 'location'].forEach(k => {
          if (p[k] !== undefined) updates[k] = p[k];
        });
        if (p.payment   !== undefined) updates.payment = Number(p.payment);
        if (p.slots     !== undefined) updates.slots   = Number(p.slots);
        if (p.active    !== undefined) updates.active  = Boolean(p.active);
        if (p.questions !== undefined) updates.questions = Array.isArray(p.questions) ? p.questions : [];
        const { data, error } = await db.from('tasks')
          .update(updates).eq('id', p.taskId).select().single();
        if (error) return res.json({ success: false, error: error.message });
        return res.json({ success: true, task: normTask(data) });
      }

      case 'adminDeleteTask': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        const taskId = String(p.taskId || '');
        // If it's a user-posted (community) task, refund the creator's unpaid
        // escrow before removing it (admin fraud/dispute removal).
        if (taskId.includes('~')) {
          const creator = taskId.split('~')[0];
          const { data: t } = await db.from('tasks').select('payment, slots, claimed').eq('id', taskId).maybeSingle();
          if (t) {
            const refund = Math.max(0, Number(t.payment || 0) * (Number(t.slots || 0) - Number(t.claimed || 0)));
            if (refund > 0) {
              const { data: u } = await db.from('users').select('balance').eq('id', creator).maybeSingle();
              if (u) await db.from('users').update({ balance: Number(u.balance || 0) + refund }).eq('id', creator);
              await pushNotif(db, creator, { type: 'refund', title: 'Task removed — escrow refunded', body: `An admin removed your task and KES ${refund.toLocaleString('en-KE')} of unused escrow was refunded to your balance.` });
            }
          }
        }
        const { error } = await db.from('tasks').delete().eq('id', taskId);
        if (error) return res.json({ success: false, error: error.message });
        await logAction(db, { action: 'admin_task_removed', entity: 'task', entityId: taskId, detail: taskId.includes('~') ? 'community task (escrow refunded)' : 'admin task' });
        return res.json({ success: true });
      }

      case 'adminSeedTasks': {
        // One-time migration: copy the built-in starter tasks into the DB so
        // they become editable/deletable. Skips titles that are already present.
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        const { data: existing, error: exErr } = await db.from('tasks').select('title');
        if (exErr) return res.json({ success: false, error: exErr.message });
        const have = new Set((existing || []).map(r => r.title));
        const rows = TASKS.filter(t => !have.has(t.title)).map(t => ({
          id:          'task_seed_' + t.id,
          title:       t.title,
          description: t.description ?? '',
          category:    t.category ?? 'General',
          poster:      t.poster   ?? 'Gweno Hub',
          location:    t.location ?? 'Remote',
          questions:   Array.isArray(t.questions) ? t.questions : [],
          payment:     Number(t.payment ?? 0),
          slots:       0,
          active:      true,
        }));
        if (!rows.length) return res.json({ success: true, inserted: 0, message: 'Already migrated.' });
        const { error: insErr } = await db.from('tasks').insert(rows);
        if (insErr) return res.json({ success: false, error: insErr.message });
        return res.json({ success: true, inserted: rows.length });
      }

      // ─── Task applications (proposals) ────────────────────────────────────
      case 'createApplication': {
        // Public: a user submits a proposal to work on a task. One active
        // (pending/approved) application per user per task.
        // Sanitize + validate server-side.
        const userId    = clean(p.userId, 64);
        const taskId    = clean(p.taskId, 64);
        const userEmail = clean(p.userEmail, 120);
        const userName  = clean(p.userName, 80);
        const taskTitle = clean(p.taskTitle, 160);
        const message   = clean(p.message, 600);
        const extra     = clean(p.extra, 600);
        if (!nonEmpty(userId) || !nonEmpty(taskId)) return res.json({ success: false, error: 'Missing user or task.' });
        if (!nonEmpty(message)) return res.json({ success: false, error: 'A proposal message is required.' });
        const { data: applicant } = await db.from('users').select('task_submissions').eq('id', userId).maybeSingle();
        if (applicant?.task_submissions?._agent?.status === 'active') return res.json({ success: false, error: 'Agent accounts cannot apply for ordinary tasks.' });
        if (applicant?.task_submissions?._suspended) return res.json({ success: false, error: 'Your account is on hold. You can still view your balance and request a withdrawal, but earning activities are paused until the hold is released.' });

        const { data: prior } = await db.from('applications')
          .select('id,status').eq('user_id', userId).eq('task_id', taskId)
          .order('created_at', { ascending: false }).limit(1).maybeSingle();
        if (prior && (prior.status === 'pending' || prior.status === 'approved')) {
          return res.json({
            success: false,
            alreadyApplied: true,
            status: prior.status,
            message: prior.status === 'approved'
              ? 'Your application for this task is already approved.'
              : 'You already have an application awaiting review for this task.',
          });
        }

        const { data, error } = await db.from('applications').insert({
          user_id:    userId,
          user_email: userEmail,
          user_name:  userName,
          task_id:    taskId,
          task_title: taskTitle,
          message:    clampWords(message, 40),
          extra:      extra ? clampWords(extra, 40) : '',
          status:     'pending',
        }).select().single();
        if (error) return res.json({ success: false, error: error.message });
        return res.json({ success: true, application: normApp(data) });
      }

      case 'listUserApplications': {
        // Public: a user's own applications, so the dashboard knows which tasks
        // are unlocked / pending / need attention.
        const { userId, email } = p;
        let query = db.from('applications').select('*');
        if (userId)     query = query.eq('user_id', userId);
        else if (email) query = query.eq('user_email', email);
        else return res.json({ data: [] });
        const { data, error } = await query.order('created_at', { ascending: false });
        if (error) return res.json({ data: [], error: error.message });
        return res.json({ data: (data || []).map(normApp) });
      }


      // ── Client reviews ─────────────────────────────────────────────────────
      case 'submitReview': {
        const reviewText = clean(p.reviewText, 1200);
        if (!nonEmpty(reviewText)) return res.json({ success: false, error: 'Review text is required.' });
        if (reviewText.length < 10) return res.json({ success: false, error: 'Please write a little more about your experience.' });

        // Identity is always taken from the authenticated database user. The
        // client never supplies or controls the public name/phone/country.
        const { data: u, error: userErr } = await db.from('users')
          .select('id,full_name,phone,country').eq('id', p.userId).maybeSingle();
        if (userErr || !u) return res.json({ success: false, error: 'User account could not be found.' });

        const { data, error } = await db.from('reviews').insert({
          user_id:    u.id,
          full_name:  clean(u.full_name, 80),
          phone:      clean(u.phone, 30),
          country:    clean(u.country, 60),
          review_text: reviewText,
          status:     'pending',
        }).select('id,status,created_at').single();

        if (error) return res.json({ success: false, error: error.message });
        await logAction(db, {
          action: 'review_submitted', entity: 'review', entityId: data.id,
          detail: `${u.full_name || ''}, ${u.country || ''}`,
        });
        return res.json({ success: true, review: {
          id: data.id, status: data.status, createdAt: data.created_at,
        }});
      }

      case 'listApprovedReviews': {
        const { data: rows, error } = await db.from('reviews')
          .select('id,user_id,full_name,phone,country,review_text,status,created_at,approved_at')
          .eq('status', 'approved')
          .order('approved_at', { ascending: false, nullsFirst: false })
          .order('created_at', { ascending: false })
          .limit(200);
        if (error) return res.json({ data: [], error: error.message });

        // Return only the fields the public page needs. Phone numbers are masked
        // on the server so the raw number never reaches the browser.
        const maskPublicPhone = (phone) => {
          const raw = String(phone || '').replace(/[^0-9+]/g, '');
          if (!raw) return '';
          const digits = raw.replace(/\D/g, '');
          if (digits.length <= 6) return raw.replace(/\d/g, '*');
          const prefix = raw.startsWith('+') ? '+' : '';
          const visibleStart = digits.slice(0, Math.min(5, digits.length - 4));
          const ending = digits.slice(-2);
          return `${prefix}${visibleStart}*****${ending}`;
        };

        return res.json({ data: (rows || []).map(r => ({
          id: r.id,
          name: r.full_name || 'Client',
          phone: maskPublicPhone(r.phone),
          country: r.country || '',
          text: r.review_text || '',
          status: 'approved',
          createdAt: r.created_at,
          approvedAt: r.approved_at,
          kind: 'real',
        })) });
      }


      case 'adminListReviews': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        const { data, error } = await db.from('reviews')
          .select('id,user_id,full_name,phone,country,review_text,status,created_at,approved_at,approved_by')
          .order('created_at', { ascending: false });
        if (error) return res.json({ data: [], error: error.message });
        return res.json({ data: (data || []).map(r => ({
          id: r.id,
          userId: r.user_id,
          name: r.full_name || '—',
          phone: r.phone || '—',
          country: r.country || '—',
          text: r.review_text || '',
          status: r.status || 'pending',
          createdAt: r.created_at,
          approvedAt: r.approved_at,
          approvedBy: r.approved_by,
        })) });
      }

      case 'adminUpdateReview': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        const reviewId = clean(p.reviewId, 100);
        const status = clean(p.status, 20);
        const allowed = ['pending', 'approved', 'rejected'];
        if (!reviewId) return res.json({ success: false, error: 'Missing review ID.' });
        if (!allowed.includes(status)) return res.json({ success: false, error: 'Invalid review status.' });

        const updates = { status };
        if (status === 'approved') {
          updates.approved_at = new Date().toISOString();
          updates.approved_by = 'admin';
        } else {
          updates.approved_at = null;
          updates.approved_by = null;
        }

        const { data, error } = await db.from('reviews')
          .update(updates).eq('id', reviewId).select().single();
        if (error) return res.json({ success: false, error: error.message });
        await logAction(db, {
          action: `review_${status}`, entity: 'review', entityId: reviewId,
          detail: `${data?.full_name || ''}, ${data?.country || ''}`,
        });
        return res.json({ success: true, review: {
          id: data.id, status: data.status, approvedAt: data.approved_at,
        }});
      }

      case 'adminListApplications': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        const { data, error } = await db.from('applications')
          .select('*').order('created_at', { ascending: false });
        if (error) return res.json({ data: [], error: error.message });
        return res.json({ data: (data || []).map(normApp) });
      }

      case 'adminUpdateApplication': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        const { applicationId, status, reason } = p;
        const allowed = ['pending', 'approved', 'rejected', 'correction'];
        if (!allowed.includes(status)) return res.json({ success: false, error: 'Invalid status.' });
        const updates = { status, updated_at: new Date().toISOString() };
        if (reason !== undefined) updates.reason = String(reason || '');
        const { data, error } = await db.from('applications')
          .update(updates).eq('id', applicationId).select().single();
        if (error) return res.json({ success: false, error: error.message });
        await logAction(db, {
          action: `application_${status}`, entity: 'application', entityId: applicationId,
          detail: `${data?.task_title || ''}, ${data?.user_email || ''}${reason ? `, ${reason}` : ''}`,
        });
        if (status !== 'pending') {
          try {
            const email = data?.user_email;
            if (email) await createEmailTransport('support').sendMail({
              to: email,
              subject: status === 'approved' ? 'Your Gweno Hub task application was approved' : status === 'correction' ? 'Action required on your Gweno Hub task application' : 'Update on your Gweno Hub task application',
              text: `Hello ${data?.user_name || 'Client'},\n\nYour application for “${data?.task_title || 'the selected task'}” has been updated to: ${status}.\n${reason ? `Admin note: ${reason}\n` : ''}${status === 'approved' ? 'Please sign in to your dashboard to review the next steps.' : status === 'correction' ? 'Please review the note above and make the requested corrections.' : 'You can review available tasks in your dashboard.'}\n\nGweno Hub Team`,
            });
          } catch (mailErr) { console.error('[task-application-email]', mailErr?.message || mailErr); }
        }
        return res.json({ success: true, application: normApp(data) });
      }

      case 'adminListActions': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        const { data, error } = await db.from('admin_actions')
          .select('*').order('created_at', { ascending: false }).limit(300);
        if (error) return res.json({ data: [], error: error.message });
        return res.json({ data: (data || []).map(normAction) });
      }

      case 'unsubscribeUser': {
        // Public but token-protected. Broadcast opt-out must not disable password
        // resets, security notices, or transactional account email.
        const { uid, token } = p;
        if (!verifyUnsubToken(uid, token)) return res.json({ success: false, error: 'Invalid or expired unsubscribe link.' });
        const { data: user, error: readError } = await db.from('users').select('task_submissions').eq('id', uid).maybeSingle();
        if (readError || !user) return res.json({ success: false, error: 'Could not update email preferences. Please contact support.' });
        const submissions = { ...(user.task_submissions || {}), _marketingUnsubscribed: true };
        const { error } = await db.from('users').update({ task_submissions: submissions }).eq('id', uid);
        if (error) return res.json({ success: false, error: 'Could not update email preferences. Please contact support.' });
        await logAction(db, { action: 'unsubscribe', entity: 'user', entityId: uid, detail: 'User opted out of promotional/broadcast emails' });
        return res.json({ success: true });
      }

      // ─── Submitted-task review ────────────────────────────────────────────
      case 'adminListSubmissions': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        const { data, error } = await db.from('submissions')
          .select('*').order('created_at', { ascending: false });
        if (error) return res.json({ data: [], error: error.message });
        return res.json({ data: (data || []).map(normSub) });
      }

      case 'adminUpdateSubmission': {
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        const { submissionId, status, reason } = p;
        const allowed = ['pending', 'approved', 'rejected', 'correction'];
        if (!allowed.includes(status)) return res.json({ success: false, error: 'Invalid status.' });
        const { data: sub } = await db.from('submissions')
          .select('*').eq('id', submissionId).maybeSingle();
        if (!sub) return res.json({ success: false, error: 'Submission not found.' });

        // Approving a not-yet-approved submission credits the reward to the user.
        // Capture the details needed for the confirmation email, and whether the
        // balance credit actually succeeded (the email must only go out if it did).
        const isNewApproval = status === 'approved' && sub.status !== 'approved';
        const reward = Number(sub.reward || 0);
        let creditUser = null;   // { email, name, newBalance, unsubscribed } when credited
        if (isNewApproval) {
          const isGeneralKnowledge = String(sub.task_id || '').startsWith('gk_');
          if (isGeneralKnowledge) {
            // A database function locks the submission and user row, enforces the
            // collective rolling 24-hour cap, and credits exactly once atomically.
            const { data: result, error: rpcError } = await db.rpc('gweno_approve_general_knowledge_submission', { p_submission_id: Number(sub.id) });
            if (rpcError) return res.json({ success: false, error: `Could not approve this general-knowledge task: ${rpcError.message}. Apply the GWENO general-knowledge migration first.` });
            if (!result?.success) return res.json({ success: false, error: result?.error || 'The client has reached the limit of three general-knowledge tasks in 24 hours.' });
            const { data: u } = await db.from('users').select('email,full_name,unsubscribed').eq('id', sub.user_id).maybeSingle();
            creditUser = { email: u?.email, name: u?.full_name, previousBalance: Number(result.previous_balance || 0), newBalance: Number(result.new_balance || 0), unsubscribed: !!u?.unsubscribed };
          } else {
            if (sub.user_id && reward > 0) {
              const { data: u } = await db.from('users')
                .select('balance,completed_tasks,email,full_name,unsubscribed,task_submissions').eq('id', sub.user_id).maybeSingle();
              if (u) {
                const newBalance = Number(u.balance || 0) + reward;
                const userSubs = { ...(u.task_submissions || {}) };
                const credits = Array.isArray(userSubs._unwithdrawnCredits) ? userSubs._unwithdrawnCredits : [];
                const creditId = String(sub.id);
                if (!credits.some(item => String(item.id) === creditId)) credits.push({ id: creditId, amount: reward, creditedAt: Date.now(), reminderSentAt: null, taskId: String(sub.task_id || ''), sourceType: 'existing_task' });
                userSubs._unwithdrawnCredits = credits;
                const { error: balErr } = await db.from('users').update({ balance: newBalance, completed_tasks: Number(u.completed_tasks || 0) + 1, task_submissions: userSubs }).eq('id', sub.user_id);
                if (balErr) return res.json({ success: false, error: `Could not credit task earnings: ${balErr.message}` });
                creditUser = { email: u.email, name: u.full_name, previousBalance: Number(u.balance || 0), newBalance, unsubscribed: !!u.unsubscribed };
              }
            }
            if (sub.task_id) {
              const { data: t } = await db.from('tasks').select('claimed').eq('id', sub.task_id).maybeSingle();
              if (t) await db.from('tasks').update({ claimed: Number(t.claimed || 0) + 1 }).eq('id', sub.task_id);
            }
          }
        }

        // Commit the status change (this is the "approval committed" step).
        const updates = { status, updated_at: new Date().toISOString() };
        if (reason !== undefined) updates.reason = String(reason || '');
        const { data: updated, error } = await db.from('submissions')
          .update(updates).eq('id', submissionId).select().single();
        if (error) return res.json({ success: false, error: error.message });
        await logAction(db, {
          action: `submission_${status}`, entity: 'submission', entityId: submissionId,
          detail: `${sub.task_title || ''}, ${sub.user_email || ''}${reason ? `, ${reason}` : ''}`,
        });

        // Auto-send the "Task Approved & Earnings Credited" email, only after a
        // successful new approval whose balance credit committed. Email failure
        // never rolls back the approval; it's logged so the admin can resend.
        let email = null;
        if (isNewApproval && creditUser && creditUser.email) {
          const amtStr = `KES ${reward.toLocaleString('en-KE')}`;
          try {
            const mail = await sendApprovalEmail({
              userEmail: creditUser.email, userName: creditUser.name,
              taskName: sub.task_title, amount: reward, previousBalance: creditUser.previousBalance, updatedBalance: creditUser.newBalance,
            });
            email = { attempted: true, sent: !!mail.success, status: mail.success ? 'Sent' : 'Failed', message: mail.message || '' };
          } catch (e) {
            email = { attempted: true, sent: false, status: 'Failed', message: e?.message || 'Send error' };
          }
          await logAction(db, {
            action: 'approval_email', entity: 'submission', entityId: submissionId,
            detail: `user:${sub.user_id} task:${sub.task_id} amount:${amtStr} status:${email.status}${email.message ? ` (${email.message})` : ''}`,
          });
        }

        return res.json({ success: true, submission: normSub(updated), email });
      }

      case 'adminResendApprovalEmail': {
        // Manually re-send the approval/payment-confirmation email for an
        // already-approved submission (e.g. after an earlier delivery failure).
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        const { submissionId } = p;
        const { data: sub } = await db.from('submissions')
          .select('*').eq('id', submissionId).maybeSingle();
        if (!sub) return res.json({ success: false, error: 'Submission not found.' });
        if (sub.status !== 'approved') return res.json({ success: false, error: 'Only approved submissions can have an approval email sent.' });

        const { data: u } = await db.from('users')
          .select('balance,email,full_name,unsubscribed').eq('id', sub.user_id).maybeSingle();
        if (!u || !u.email) return res.json({ success: false, error: 'User email not found.' });

        const reward = Number(sub.reward || 0);
        const amtStr = `KES ${reward.toLocaleString('en-KE')}`;
        if (u.unsubscribed) {
          await logAction(db, { action: 'approval_email_resend', entity: 'submission', entityId: submissionId,
            detail: `user:${sub.user_id} task:${sub.task_id} amount:${amtStr} status:Skipped (unsubscribed)` });
          return res.json({ success: false, unsubscribed: true, error: 'This user has unsubscribed from emails.' });
        }

        const mail = await sendApprovalEmail({
          userEmail: u.email, userName: u.full_name,
          taskName: sub.task_title, amount: reward, previousBalance: Math.max(0, Number(u.balance || 0) - reward), updatedBalance: Number(u.balance || 0),
        });
        await logAction(db, { action: 'approval_email_resend', entity: 'submission', entityId: submissionId,
          detail: `user:${sub.user_id} task:${sub.task_id} amount:${amtStr} status:${mail.success ? 'Sent' : 'Failed'}${mail.message ? ` (${mail.message})` : ''}` });
        return res.json({ success: !!mail.success, message: mail.message });
      }

      case 'adminClearTasks': {
        // Delete ALL tasks so a fresh set can be created with current dates.
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        const { data: before } = await db.from('tasks').select('id');
        const { error } = await db.from('tasks').delete().not('id', 'is', null);
        if (error) return res.json({ success: false, error: error.message });
        return res.json({ success: true, deleted: (before || []).length });
      }

      case 'adminMigratePremiumBalances': {
        // One-time: move any leftover premium-test balance (_pbal) into each
        // user's main dashboard balance, then drop the _pbal key. Idempotent.
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        const { data: rows, error: selErr } = await db.from('users').select('id,balance,task_submissions');
        if (selErr) return res.json({ success: false, error: selErr.message });
        let migrated = 0;
        let totalMoved = 0;
        for (const u of (rows || [])) {
          const subs = { ...(u.task_submissions || {}) };
          const pbal = Number(subs._pbal || 0);
          if (pbal > 0) {
            delete subs._pbal;
            const { error: updErr } = await db.from('users').update({
              balance: Number(u.balance || 0) + pbal,
              task_submissions: subs,
            }).eq('id', u.id);
            if (!updErr) { migrated += 1; totalMoved += pbal; }
          }
        }
        return res.json({ success: true, migrated, totalMoved });
      }

      case 'listUserSubmissions': {
        // A user's own submissions (used by the dashboard to show "already
        // submitted / already done" and auto-clear after 3 hours).
        const { userId, email } = p;
        let query = db.from('submissions').select('id,task_id,task_title,status,reason,note,created_at,updated_at');
        if (userId)      query = query.eq('user_id', userId);
        else if (email)  query = query.eq('user_email', email);
        else return res.json({ data: [] });
        const { data, error } = await query;
        if (error) return res.json({ data: [], error: error.message });
        // The dashboard shows "already submitted/done", then the task clears
        // 3 hours after submission, that timing is decided here (server-side).
        const CLEAR_MS = 3 * 60 * 60 * 1000;
        const nowMs = Date.now();
        return res.json({ data: (data || []).map(r => ({
          id:        r.id,
          taskId:    r.task_id,
          taskTitle: r.task_title,
          status:    r.status,
          reason:    r.reason || '',
          note:      r.note || '',
          updatedAt: r.updated_at || null,
          createdAt: r.created_at,   // used only to pick the latest submission per task
          cleared:   r.created_at ? (nowMs - new Date(r.created_at).getTime() > CLEAR_MS) : false,
        })) });
      }

      case 'adminSeedOfferTasks': {
        // Launch a fresh batch of 15 limited-time OFFER tasks (KES 2,000 to 4,200).
        // No premium needed, one submission each (slots=1), 9-hour window (from
        // created_at). Re-running replaces the batch and restarts the 9 hours.
        if (p.adminSecret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Unauthorized' });
        await db.from('tasks').delete().like('id', 'offer%');
        const OFFERS = [
          { title: 'Write 3 Instagram captions for a coffee shop',        category: 'Writing',       payment: 2000 },
          { title: 'Transcribe a 5-minute audio clip',                    category: 'Transcription', payment: 2200 },
          { title: 'Summarize a 2-page article into 150 words',           category: 'Writing',       payment: 2400 },
          { title: 'Format a 3-page document neatly',                     category: 'Admin',         payment: 2500 },
          { title: 'Enter 50 rows of product data into a spreadsheet',    category: 'Data Entry',    payment: 2600 },
          { title: 'Translate 200 words from English to Swahili',         category: 'Translation',   payment: 2800 },
          { title: 'Complete a 10-question market research survey',        category: 'Survey',        payment: 2900 },
          { title: 'Proofread a 400-word blog post',                      category: 'Admin',         payment: 3000 },
          { title: 'Research and list 8 competitor prices',               category: 'Research',      payment: 3200 },
          { title: 'Write a 250-word product description',                category: 'Writing',       payment: 3400 },
          { title: 'Test a mobile app and report 5 bugs',                 category: 'Testing',       payment: 3600 },
          { title: 'Create 5 short-form video content ideas',             category: 'Marketing',     payment: 3800 },
          { title: 'Voice-record a clear 1-minute script',                category: 'Audio',         payment: 4000 },
          { title: 'Build a 6-question onboarding quiz',                  category: 'Education',     payment: 4100 },
          { title: 'Design a simple logo concept for a boutique',         category: 'Design',        payment: 4200 },
        ];
        const rows = OFFERS.map((o, i) => ({
          id:          `offer_${i + 1}`,
          title:       o.title,
          description: `${o.title}. Limited-time OFFER, no premium needed and first come, first served (only one person can complete each offer). Submit your completed work the same way as any other task before the offer ends.`,
          category:    o.category,
          poster:      'Gweno Hub • Offer',
          location:    'Remote',
          questions:   [],
          payment:     o.payment,
          slots:       1,
          claimed:     0,
          active:      true,
        }));
        const { error } = await db.from('tasks').insert(rows);
        if (error) return res.json({ success: false, error: error.message });
        return res.json({ success: true, inserted: rows.length });
      }

      // ─── Profile (self-service) ───────────────────────────────────────────
      case 'updateProfile': {
        // Username is freely editable. Full Name is NOT changed here — it now
        // requires the kes 480 profile-change fee (handled in changeContact).
        // Extended fields (address, postalCode, state) are stored in _profile so
        // the page can round-trip them, but the UI keeps them read-only.
        const userId = clean(p.userId, 64);
        if (!nonEmpty(userId)) return res.json({ success: false, error: 'Missing user.' });

        const { data: u } = await db.from('users')
          .select('task_submissions').eq('id', userId).maybeSingle();
        if (!u) return res.json({ success: false, error: 'User not found.' });

        const updates = {};   // full_name intentionally not settable here (fee-gated)

        const subs    = { ...(u.task_submissions || {}) };
        const profile = { ...(subs._profile || {}) };
        if (p.username   !== undefined) profile.username   = clean(p.username, 40);
        if (p.address    !== undefined) profile.address    = clean(p.address, 160);
        if (p.postalCode !== undefined) profile.postalCode = clean(p.postalCode, 20);
        if (p.state      !== undefined) profile.state      = clean(p.state, 80);
        subs._profile = profile;
        updates.task_submissions = subs;

        const { data: updated, error } = await db.from('users')
          .update(updates).eq('id', userId).select().single();
        if (error) return res.json({ success: false, error: error.message });
        try {
          const { data: contact } = await db.from('users').select('email,full_name').eq('id', userId).maybeSingle();
          if (contact?.email) await createEmailTransport('support').sendMail({ to: contact.email, subject: 'Your Gweno Hub profile was updated', text: `Hello ${contact.full_name || 'Client'},\n\nYour profile has been updated successfully. Fields changed: ${Object.keys(profile).filter(k => p[k] !== undefined).join(', ') || 'profile details'}. If you did not make this change, please contact Gweno Hub support.\n\nGweno Hub Team` });
        } catch (mailErr) { console.error('[profile-update-email]', mailErr?.message || mailErr); }
        return res.json({ success: true, user: norm(updated) });
      }

      case 'updateAvatar': {
        const userId = clean(p.userId, 64);
        const avatar = String(p.avatar ?? '');
        if (!nonEmpty(userId)) return res.json({ success: false, error: 'Missing user.' });
        // Accept only image data URLs, and cap the stored size (~3MB of base64).
        if (avatar && !/^data:image\/(png|jpeg|jpg|webp);base64,/.test(avatar)) {
          return res.json({ success: false, error: 'Unsupported image format.' });
        }
        if (avatar.length > 3_000_000) {
          return res.json({ success: false, error: 'Image is too large after processing.' });
        }
        const { data: u } = await db.from('users')
          .select('task_submissions').eq('id', userId).maybeSingle();
        if (!u) return res.json({ success: false, error: 'User not found.' });

        const subs    = { ...(u.task_submissions || {}) };
        const profile = { ...(subs._profile || {}) };
        profile.avatar = avatar;          // '' clears it back to initials
        subs._profile  = profile;

        const { data: updated, error } = await db.from('users')
          .update({ task_submissions: subs }).eq('id', userId).select().single();
        if (error) return res.json({ success: false, error: error.message });
        try {
          const { data: contact } = await db.from('users').select('email,full_name').eq('id', userId).maybeSingle();
          if (contact?.email) await createEmailTransport('support').sendMail({ to: contact.email, subject: 'Your Gweno Hub profile picture was updated', text: `Hello ${contact.full_name || 'Client'},\n\nYour profile picture was updated successfully. If you did not make this change, please contact Gweno Hub support.\n\nGweno Hub Team` });
        } catch (mailErr) { console.error('[profile-avatar-email]', mailErr?.message || mailErr); }
        return res.json({ success: true, user: norm(updated) });
      }

      case 'changeContact': {
        // Changing personal name / email / phone requires a verified, single-use
        // kes 480 profile-change fee paid via Daraja (recorded by the STK callback
        // in mpesa_transactions). Values arrive as newFullName/newEmail/newPhone
        // (the uid-based auth guard strips a body `email`). Cannot be bypassed.
        const userId = clean(p.userId, 64);
        if (!nonEmpty(userId)) return res.json({ success: false, error: 'Missing user.' });

        const profileFee = Math.max(0, Number(FEES.profileUpdateKes || 0));
        const feeRef = clean(p.feeRef, 120);
        let fee = null;
        if (profileFee > 0) {
          if (!nonEmpty(feeRef)) return res.json({ success: false, needsFee: true, error: `A KES ${profileFee} profile-update fee is required.` });
          const result = await db.from('mpesa_transactions').select('*').eq('checkout_request_id', feeRef).maybeSingle();
          fee = result.data;
          const feeOk = fee && fee.status === 'success' && fee.purpose === 'profile_change'
            && Math.round(Number(fee.amount)) === profileFee && String(fee.user_id) === String(userId) && !fee.withdrawal_id;
          if (!feeOk) {
            const reason = !fee ? 'not-found' : fee.status !== 'success' ? 'not-paid'
              : fee.withdrawal_id ? 'already-used' : String(fee.user_id) !== String(userId) ? 'wrong-user' : 'invalid';
            await logAction(db, { action: 'profile_fee_verify_failed', entity: 'user', entityId: userId, detail: `fee:${feeRef} reason:${reason}` });
            return res.json({ success: false, needsFee: true, error: `Your KES ${profileFee} payment could not be verified.` });
          }
        }

        const updates = {};
        if (p.newFullName !== undefined && p.newFullName !== '') {
          const fullName = clean(p.newFullName, 80);
          if (!nonEmpty(fullName)) return res.json({ success: false, error: 'Full name cannot be empty.' });
          updates.full_name = fullName;
        }
        if (p.newEmail !== undefined && p.newEmail !== '') {
          const email = clean(p.newEmail, 120).toLowerCase();
          if (!isEmail(email)) return res.json({ success: false, error: 'A valid email address is required.' });
          const { data: existing } = await db.from('users').select('id').ilike('email', email).limit(2);
          if ((existing || []).some(r => String(r.id) !== String(userId))) {
            return res.json({ success: false, error: 'That email is already in use by another account.' });
          }
          updates.email = email;
        }
        if (p.newPhone !== undefined && p.newPhone !== '') {
          const phone = clean(p.newPhone, 20);
          if (!isPhone(phone)) return res.json({ success: false, error: 'A valid phone number is required.' });
          updates.phone = phone;
        }
        if (Object.keys(updates).length === 0) return res.json({ success: false, error: 'Nothing to update.' });

        const { data: updated, error } = await db.from('users')
          .update(updates).eq('id', userId).select().single();
        if (error) return res.json({ success: false, error: error.message });
        // Consume a paid fee only when the central profile-update fee is enabled.
        if (fee) await db.from('mpesa_transactions').update({ withdrawal_id: `profile:${Date.now()}` }).eq('id', fee.id);
        await logAction(db, { action: 'profile_changed', entity: 'user', entityId: userId, detail: `${Object.keys(updates).join(',')} fee:${profileFee}` });
        try {
          const notifyEmail = updated?.email;
          if (notifyEmail) await createEmailTransport('support').sendMail({ to: notifyEmail, subject: 'Your Gweno Hub profile was updated', text: `Hello ${updated.full_name || 'Client'},\n\nYour profile was updated successfully. Fields changed: ${Object.keys(updates).join(', ')}. If you did not make this change, contact Gweno Hub support immediately.\n\nGweno Hub Team` });
        } catch (mailErr) { console.error('[profile-contact-update-email]', mailErr?.message || mailErr); }
        return res.json({ success: true, user: norm(updated) });
      }

      case 'deleteAccount': {
        // Self-service permanent deletion, keyed by the session user id. Best-effort
        // cleanup of the user's related rows first, then the user record itself.
        const userId = clean(p.userId, 64);
        if (!nonEmpty(userId)) return res.json({ success: false, error: 'Missing user.' });
        try { await db.from('submissions').delete().eq('user_id', userId); } catch (_) {}
        try { await db.from('applications').delete().eq('user_id', userId); } catch (_) {}
        try { await db.from('withdrawal_requests').delete().eq('user_id', userId); } catch (_) {}
        const { error } = await db.from('users').delete().eq('id', userId);
        if (error) return res.json({ success: false, error: error.message });
        return res.json({ success: true });
      }

      default:
        return res.status(400).json({ error: `Unknown op: ${op}` });
    }
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
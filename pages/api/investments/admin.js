import { createClient } from '@supabase/supabase-js';
import { createEmailTransport } from '../../../lib/emailTransport';

const db = () => createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false } }
);

function addMonths(value, months) {
  const date = new Date(value);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth() + 1,
    0
  )).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return date;
}

async function sendConfirmation(user, investment) {
  if (!user?.email || !process.env.SMTP_PASS) return;
  let transport;
  try {
    transport = createEmailTransport('transactional');
    await transport.sendMail({
      to: user.email,
      subject: 'Your GWENO investment is confirmed',
      text: `Dear ${user.full_name || 'Client'},\n\nYour investment payment has been confirmed.\n\nInvestment ID: ${investment.id}\nPlan: ${investment.plan_name || 'Investment'}\nAmount: $${Number(investment.principal).toFixed(2)}\nInterest rate: ${investment.annual_rate}% per annum\nPeriod: ${investment.duration_months} months\nExpected interest: $${Number(investment.expected_interest).toFixed(2)}\nMaturity amount: $${Number(investment.maturity_amount).toFixed(2)}\nInvestment date: ${investment.investment_date}\nMaturity date: ${investment.maturity_date}\n\nWithdrawals are available only after maturity and subject to processing.\n\nKind regards,\nCustomer Support Team`
    });
  } catch (error) {
    console.error('[investment-confirmation]', error.message);
  } finally {
    try { transport?.close(); } catch (error) {}
  }
}

async function sendWithdrawalUpdate(user, withdrawal, status) {
  if (!user?.email || !process.env.SMTP_PASS) return;
  let transport;
  try {
    transport = createEmailTransport('transactional');
    await transport.sendMail({
      to: user.email,
      subject: status === 'successful'
        ? 'Investment withdrawal completed'
        : 'Investment withdrawal update',
      text: `Hello ${user.full_name || 'Client'},\n\nYour investment withdrawal ${withdrawal.id} status is ${status}. Amount: $${Number(withdrawal.payout_amount).toFixed(2)}.\n\nGWENO Support`
    });
  } catch (error) {
    console.error('[investment-withdrawal-email]', error.message);
  } finally {
    try { transport?.close(); } catch (error) {}
  }
}

export default async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed.' });
  }

  // NOTE: This preserves the existing ADMIN_SECRET mechanism. See the handoff
  // notes: a browser-supplied shared secret should be replaced with real admin
  // session authentication before this is considered production-secure.
  if (!process.env.ADMIN_SECRET || req.headers['x-admin-secret'] !== process.env.ADMIN_SECRET) {
    return res.status(403).json({ error: 'Unauthorized.' });
  }
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return res.status(503).json({ error: 'Database unavailable.' });
  }

  try {
    const supabase = db();

    if (req.method === 'GET') {
      const rawQuery = String(req.query.q || '').trim().slice(0, 80);
      // Avoid Supabase .or() filter syntax injection through user-entered search text.
      const queryText = rawQuery.replace(/[(),%_*\\]/g, ' ').replace(/\s+/g, ' ').trim();
      let usersQuery = supabase.from('users')
        .select('id,full_name,email,phone')
        .order('created_at', { ascending: false })
        .limit(1000);

      if (queryText) {
        const pattern = `%${queryText}%`;
        usersQuery = usersQuery.or(`full_name.ilike.${pattern},email.ilike.${pattern},phone.ilike.${pattern}`);
      }

      const [
        { data: users, error: usersError },
        { data: investments, error: investmentsError },
        { data: withdrawals, error: withdrawalsError }
      ] = await Promise.all([
        usersQuery,
        supabase.from('investments')
          .select('*,investment_plans(name),investment_payments(*)')
          .order('created_at', { ascending: false })
          .limit(1000),
        supabase.from('investment_withdrawals')
          .select('*,investments(*,investment_plans(name))')
          .order('requested_at', { ascending: false })
          .limit(1000)
      ]);

      const error = usersError || investmentsError || withdrawalsError;
      if (error) return res.status(500).json({ error: error.message });

      const investmentRows = investments || [];
      const paidRows = investmentRows.filter(item => item.payment_status === 'paid');
      const pendingRows = investmentRows.filter(item => item.payment_status === 'pending');
      return res.status(200).json({
        users: users || [],
        investments: investmentRows,
        withdrawals: withdrawals || [],
        summary: {
          totalInvestedUsd: paidRows.reduce((sum, item) => sum + Number(item.principal || 0), 0),
          expectedInterestUsd: paidRows.reduce((sum, item) => sum + Number(item.expected_interest || 0), 0),
          paidCount: paidRows.length,
          pendingCount: pendingRows.length,
          pendingPayoutCount: (withdrawals || []).filter(item => ['pending', 'processing'].includes(item.status)).length
        }
      });
    }

    const body = req.body || {};
    const action = String(body.action || '');

    if (action === 'create') {
      const userId = String(body.userId || '');
      const amount = Math.round(Number(body.amount) * 100) / 100;
      const duration = Number(body.duration || 3);

      if (!userId || !Number.isFinite(amount) || amount < 20 || amount > 300 || duration !== 3) {
        return res.status(400).json({
          error: 'Select a client, an amount between $20 and $300, and a three-month term.'
        });
      }

      const { data: user, error: userError } = await supabase
        .from('users').select('id,full_name,email,phone').eq('id', userId).maybeSingle();
      if (userError) return res.status(500).json({ error: userError.message });
      if (!user) return res.status(404).json({ error: 'Client not found.' });

      const { data: plans, error: plansError } = await supabase
        .from('investment_plans').select('*').eq('is_active', true);
      if (plansError) return res.status(500).json({ error: plansError.message });

      const plan = (plans || []).find(item =>
        amount >= Number(item.min_amount) && amount <= Number(item.max_amount)
      );
      if (!plan) return res.status(400).json({ error: 'No active plan matches this amount.' });

      const rate = body.rate === undefined ? Number(plan.annual_interest_rate) : Number(body.rate);
      if (!Number.isFinite(rate) || rate < 0 || rate > 1000) {
        return res.status(400).json({ error: 'Invalid annual interest rate.' });
      }

      const interest = Math.round(amount * rate / 100 * duration / 12 * 100) / 100;
      const maturityAmount = Math.round((amount + interest) * 100) / 100;
      const paid = body.paymentStatus === 'paid';
      const paymentReference = String(body.paymentReference || '').trim();

      if (paid && !paymentReference) {
        return res.status(400).json({ error: 'A verified payment reference is required before marking as paid.' });
      }

      const now = new Date();
      const maturity = addMonths(now, duration);

      const { data: investment, error: insertError } = await supabase
        .from('investments')
        .insert({
          user_id: userId,
          plan_id: plan.id,
          principal: amount,
          annual_rate: rate,
          expected_interest: interest,
          maturity_amount: maturityAmount,
          investment_date: paid ? now.toISOString() : null,
          maturity_date: paid ? maturity.toISOString() : null,
          duration_months: duration,
          payment_method: String(body.paymentMethod || 'Admin credit').slice(0, 80),
          payment_reference: paymentReference ? paymentReference.slice(0, 120) : null,
          payment_status: paid ? 'paid' : 'pending',
          status: paid ? 'active' : 'pending_payment',
          created_by_admin: true,
          created_by: 'admin'
        })
        .select('*')
        .single();

      if (insertError) return res.status(500).json({ error: insertError.message });

      if (paid) {
        const { error: ledgerError } = await supabase.from('investment_payments').insert({
          investment_id: investment.id,
          user_id: userId,
          gateway: String(body.paymentMethod || 'manual').slice(0, 80),
          gateway_reference: paymentReference,
          amount,
          currency: 'USD',
          status: 'successful',
          gateway_response: { verifiedByAdmin: true, note: 'Manually verified by administrator' }
        });
        if (ledgerError) {
          await supabase.from('investments').update({
            payment_status: 'pending', status: 'pending_payment',
            investment_date: null, maturity_date: null, payment_reference: null
          }).eq('id', investment.id);
          return res.status(500).json({ error: 'Investment created but payment ledger could not be saved. It has been returned to pending.' });
        }
      }

      await supabase.from('investment_audit_logs').insert({
        investment_id: investment.id,
        user_id: userId,
        action: 'admin_created',
        actor_id: 'admin',
        details: { payment_status: investment.payment_status, reference: paymentReference || null }
      });

      if (paid) await sendConfirmation(user, { ...investment, plan_name: plan.name });

      return res.status(201).json({ success: true, investment });
    }

    if (action === 'confirm_payment') {
      const investmentId = String(body.investmentId || '');
      const reference = String(body.paymentReference || '').trim();
      if (!investmentId || !reference) {
        return res.status(400).json({ error: 'Investment ID and verified payment reference are required.' });
      }

      const { data: investment, error: lookupError } = await supabase
        .from('investments').select('*').eq('id', investmentId).maybeSingle();
      if (lookupError) return res.status(500).json({ error: lookupError.message });
      if (!investment) return res.status(404).json({ error: 'Investment not found.' });
      const { data: pendingDaraja, error: pendingPaymentError } = await supabase
        .from('investment_payments').select('id')
        .eq('investment_id', investmentId).eq('gateway', 'daraja_stk').eq('status', 'pending').limit(1);
      if (pendingPaymentError) return res.status(500).json({ error: pendingPaymentError.message });
      if (pendingDaraja?.length) {
        return res.status(409).json({ error: 'A Daraja payment is still pending. Wait for the Safaricom callback; do not manually activate this investment.' });
      }
      if (investment.payment_status === 'paid') {
        return res.status(200).json({
          success: true,
          investment,
          message: 'This investment is already confirmed.'
        });
      }
      if (investment.payment_status !== 'pending') {
        return res.status(409).json({ error: 'Only pending investments can be confirmed.' });
      }

      const now = new Date();
      const maturity = addMonths(now, Number(investment.duration_months || 3));
      const { data: updated, error: updateError } = await supabase
        .from('investments')
        .update({
          payment_status: 'paid',
          status: 'active',
          payment_reference: reference.slice(0, 120),
          investment_date: now.toISOString(),
          maturity_date: maturity.toISOString(),
          updated_at: now.toISOString()
        })
        .eq('id', investmentId)
        .eq('payment_status', 'pending')
        .select('*')
        .maybeSingle();

      if (updateError) return res.status(500).json({ error: updateError.message });
      if (!updated) return res.status(409).json({ error: 'Payment status changed; reload and check the investment.' });

      const { error: ledgerError } = await supabase.from('investment_payments').insert({
        investment_id: investmentId,
        user_id: investment.user_id,
        gateway: 'manual_admin_verified',
        gateway_reference: reference.slice(0, 120),
        amount: investment.principal,
        currency: 'USD',
        status: 'successful',
        gateway_response: { verifiedByAdmin: true, note: 'Manual confirmation after independent payment verification' }
      });
      if (ledgerError) {
        await supabase.from('investments').update({
          payment_status: 'pending', status: 'pending_payment',
          payment_reference: null, investment_date: null, maturity_date: null
        }).eq('id', investmentId).eq('payment_status', 'paid').eq('payment_reference', reference);
        return res.status(500).json({ error: 'Could not save the payment audit record. Investment activation was rolled back.' });
      }

      const { data: user, error: userError } = await supabase
        .from('users').select('full_name,email').eq('id', investment.user_id).maybeSingle();
      if (userError) console.error('[investment-user-lookup]', userError.message);

      await supabase.from('investment_audit_logs').insert({
        investment_id: investmentId,
        user_id: investment.user_id,
        action: 'payment_confirmed_admin',
        actor_id: 'admin',
        details: { reference }
      });

      await sendConfirmation(user, updated);
      return res.status(200).json({ success: true, investment: updated });
    }

    if (action === 'edit') {
      const investmentId = String(body.investmentId || '');
      if (!investmentId) return res.status(400).json({ error: 'Investment ID is required.' });
      const { data: current, error: currentError } = await supabase.from('investments')
        .select('*').eq('id', investmentId).maybeSingle();
      if (currentError) return res.status(500).json({ error: currentError.message });
      if (!current) return res.status(404).json({ error: 'Investment not found.' });
      if (['withdrawn', 'withdrawal_pending'].includes(current.status)) {
        return res.status(409).json({ error: 'A withdrawal-locked investment cannot be edited.' });
      }
      const { data: pendingDarajaEdit, error: pendingDarajaEditError } = await supabase
        .from('investment_payments').select('id')
        .eq('investment_id', investmentId).eq('gateway', 'daraja_stk').eq('status', 'pending').limit(1);
      if (pendingDarajaEditError) return res.status(500).json({ error: pendingDarajaEditError.message });
      if (pendingDarajaEdit?.length) return res.status(409).json({ error: 'This investment has a pending Safaricom payment and cannot be edited until that payment resolves.' });
      const principal = body.amount === undefined ? Number(current.principal) : Math.round(Number(body.amount) * 100) / 100;
      const annualRate = body.rate === undefined ? Number(current.annual_rate) : Number(body.rate);
      const duration = Number(current.duration_months || 3);
      if (!Number.isFinite(principal) || principal < 20 || principal > 300 ||
          !Number.isFinite(annualRate) || annualRate < 0 || annualRate > 1000) {
        return res.status(400).json({ error: 'Amount must be $20–$300 and annual rate must be valid.' });
      }
      const interest = Math.round(principal * annualRate / 100 * duration / 12 * 100) / 100;
      const maturityAmount = Math.round((principal + interest) * 100) / 100;
      const maturityDate = body.maturityDate ? new Date(body.maturityDate) :
        (current.maturity_date ? new Date(current.maturity_date) : null);
      if (maturityDate && Number.isNaN(maturityDate.getTime())) {
        return res.status(400).json({ error: 'Invalid maturity date.' });
      }
      const now = new Date().toISOString();
      const patch = {
        principal, annual_rate: annualRate, expected_interest: interest,
        maturity_amount: maturityAmount,
        maturity_date: maturityDate ? maturityDate.toISOString() : null,
        payment_amount_kes: current.payment_status === 'pending' && current.exchange_rate_usd_kes
          ? Math.ceil(principal * Number(current.exchange_rate_usd_kes))
          : current.payment_amount_kes,
        updated_at: now
      };
      const { data: updated, error: updateError } = await supabase.from('investments')
        .update(patch).eq('id', investmentId).select('*').single();
      if (updateError) return res.status(500).json({ error: updateError.message });
      await supabase.from('investment_audit_logs').insert({
        investment_id: investmentId, user_id: current.user_id,
        action: 'admin_edited', actor_id: 'admin',
        details: { before: { principal: current.principal, annual_rate: current.annual_rate, maturity_date: current.maturity_date }, after: patch }
      });
      return res.status(200).json({ success: true, investment: updated, message: 'Investment updated.' });
    }

    if (action === 'withdrawal_status') {
      const withdrawalId = String(body.withdrawalId || '');
      const status = String(body.status || '');
      const allowed = ['processing', 'successful', 'failed', 'rejected'];

      const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      if (!uuidPattern.test(withdrawalId) || !allowed.includes(status)) {
        return res.status(400).json({ error: 'Invalid withdrawal or payout status.' });
      }

      const { data: withdrawal, error: lookupError } = await supabase
        .from('investment_withdrawals').select('*').eq('id', withdrawalId).maybeSingle();
      if (lookupError) return res.status(500).json({ error: lookupError.message });
      if (!withdrawal) return res.status(404).json({ error: 'Withdrawal not found.' });
      if (withdrawal.status === 'successful') {
        return res.status(409).json({ error: 'This withdrawal has already been marked successful.' });
      }

      const payoutReference = String(body.payoutReference || '').trim();
      if (status === 'successful' && !payoutReference) {
        return res.status(400).json({ error: 'A payout confirmation reference is required.' });
      }

      const { data: transition, error: transitionError } = await supabase.rpc(
        'set_investment_withdrawal_status',
        {
          p_withdrawal_id: withdrawalId,
          p_status: status,
          p_payout_reference: payoutReference || null
        }
      );
      if (transitionError) return res.status(500).json({ error: transitionError.message });
      if (!transition?.success) {
        const reason = transition?.reason || 'withdrawal_transition_failed';
        return res.status(reason === 'withdrawal_not_found' ? 404 : 409).json({ error: reason.replace(/_/g, ' ') });
      }
      const { data: updated, error: updatedError } = await supabase
        .from('investment_withdrawals').select('*').eq('id', withdrawalId).single();
      if (updatedError) return res.status(500).json({ error: updatedError.message });

      const { data: user } = await supabase.from('users')
        .select('full_name,email').eq('id', withdrawal.user_id).maybeSingle();
      await sendWithdrawalUpdate(user, updated, status);

      return res.status(200).json({ success: true, withdrawal: updated });
    }

    return res.status(400).json({ error: 'Unknown action.' });
  } catch (error) {
    console.error('[investment-admin-api]', error);
    return res.status(500).json({ error: 'An unexpected server error occurred.' });
  }
}

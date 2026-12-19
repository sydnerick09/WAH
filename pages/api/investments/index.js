import { createClient } from '@supabase/supabase-js';
import { verifyToken } from '../../../lib/token';
import { createEmailTransport } from '../../../lib/emailTransport';
import { isConfigured, isInvestmentCallbackConfigured, isValidMsisdn, normalizePhone, stkPush } from '../../../lib/daraja';
import { createTransaction } from '../../../lib/mpesaStore';

const db = () => createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false } }
);

let rateCache = { value: null, at: 0 };
async function getUsdKesRate() {
  const fixed = Number(process.env.USD_KES_RATE || 0);
  if (Number.isFinite(fixed) && fixed > 0) return { rate: fixed, source: 'configured' };
  if (rateCache.value && Date.now() - rateCache.at < 15 * 60 * 1000) {
    return { rate: rateCache.value, source: 'live-cache' };
  }
  const endpoint = process.env.USD_KES_RATE_URL || 'https://open.er-api.com/v6/latest/USD';
  const response = await fetch(endpoint, { headers: { Accept: 'application/json' } });
  const payload = await response.json().catch(() => ({}));
  const rate = Number(payload?.rates?.KES || payload?.conversion_rates?.KES || payload?.KES);
  if (!response.ok || !Number.isFinite(rate) || rate <= 0) {
    throw new Error('Live USD/KES exchange rate is unavailable. Configure USD_KES_RATE.');
  }
  rateCache = { value: rate, at: Date.now() };
  return { rate, source: 'live' };
}

function addMonths(date, months) {
  const result = new Date(date);
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result;
}

async function sendMail(to, subject, text) {
  if (!to || !process.env.SMTP_PASS) return;
  let transport;
  try {
    transport = createEmailTransport('transactional');
    await transport.sendMail({ to, subject, text });
  } catch (error) {
    console.error('[investment-email]', error.message);
  } finally {
    try { transport?.close(); } catch (_) {}
  }
}

export default async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed.' });
  }
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return res.status(503).json({ error: 'Database is not configured.' });
  }
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '') || req.body?.authToken;
  const userId = verifyToken(token);
  if (!userId) return res.status(401).json({ error: 'Please log in again.' });

  try {
    const supabase = db();
    if (req.method === 'GET') {
      const [{ data: plans, error: plansError }, { data: investments, error: investmentsError },
        { data: withdrawals, error: withdrawalsError }] = await Promise.all([
        supabase.from('investment_plans').select('*').eq('is_active', true).order('min_amount'),
        supabase.from('investments').select('*,investment_plans(name),investment_payments(*)')
          .eq('user_id', userId).order('created_at', { ascending: false }),
        supabase.from('investment_withdrawals').select('*').eq('user_id', userId)
          .order('requested_at', { ascending: false })
      ]);
      const error = plansError || investmentsError || withdrawalsError;
      if (error) return res.status(500).json({ error: error.message });
      let exchange;
      try { exchange = await getUsdKesRate(); }
      catch (e) { exchange = { rate: Number(process.env.USD_KES_RATE || 0), source: 'unavailable', error: e.message }; }
      return res.status(200).json({
        plans: plans || [], investments: investments || [], withdrawals: withdrawals || [],
        exchangeRate: exchange.rate, exchangeRateSource: exchange.source,
        mpesaConfigured: isConfigured()
      });
    }

    const action = String(req.body?.action || '');
    if (action === 'create') {
      const amount = Math.round(Number(req.body.amount) * 100) / 100;
      if (!Number.isFinite(amount) || amount < 20 || amount > 300) {
        return res.status(400).json({ error: 'Investment amount must be between $20 and $300.' });
      }
      if (!isConfigured()) return res.status(503).json({ error: 'Daraja STK Push is not configured on the server. Check DARAJA_CONSUMER_KEY, DARAJA_CONSUMER_SECRET, DARAJA_PASSKEY and DARAJA_SHORTCODE in Vercel, then redeploy.' });
      if (!isInvestmentCallbackConfigured()) return res.status(503).json({ error: 'The investment payment callback is not secured/configured. Set DARAJA_CALLBACK_BASE_URL to this deployed HTTPS site and set a long random DARAJA_CALLBACK_SECRET in Vercel, then redeploy.' });
      const [{ data: user, error: userError }, exchangeResult] = await Promise.all([
        supabase.from('users').select('id,full_name,email,phone').eq('id', userId).maybeSingle(),
        getUsdKesRate().then(value => ({ value })).catch(error => ({ error }))
      ]);
      if (exchangeResult.error) return res.status(503).json({ error: `Cannot calculate the KES payment amount: ${exchangeResult.error.message}` });
      const exchange = exchangeResult.value;
      if (userError) return res.status(500).json({ error: userError.message });
      if (!user) return res.status(404).json({ error: 'Client account not found.' });
      const phone = normalizePhone(req.body?.phone || '');
      if (!isValidMsisdn(phone)) return res.status(400).json({ error: 'Enter a valid Safaricom number (07…, 01… or 254…).' });

      const { data: plans, error: planError } = await supabase.from('investment_plans')
        .select('*').eq('is_active', true).order('min_amount');
      if (planError) return res.status(500).json({ error: planError.message });
      const plan = (plans || []).find(item => amount >= Number(item.min_amount) && amount <= Number(item.max_amount));
      if (!plan) return res.status(400).json({ error: 'No active investment plan matches this amount.' });
      const duration = Number(plan.lock_months || 3);
      const rate = Number(plan.annual_interest_rate);
      if (!Number.isFinite(rate) || rate < 0 || !Number.isInteger(duration) || duration <= 0) {
        return res.status(500).json({ error: 'The selected investment plan has invalid settings.' });
      }

      // One pending payment at a time prevents repeated prompts for the same client.
      const { data: pending, error: pendingError } = await supabase.from('investments')
        .select('id').eq('user_id', userId).eq('payment_status', 'pending').eq('status', 'pending_payment').limit(1);
      if (pendingError) return res.status(500).json({ error: pendingError.message });
      if (pending?.length) return res.status(409).json({ error: 'You already have an investment awaiting payment. Check its status before starting another.' });

      const interest = Math.round(amount * rate / 100 * duration / 12 * 100) / 100;
      const maturityAmount = Math.round((amount + interest) * 100) / 100;
      const kesAmount = Math.ceil(amount * exchange.rate);
      if (!Number.isFinite(kesAmount) || kesAmount < 1) return res.status(503).json({ error: 'The USD/KES exchange rate is invalid. Configure USD_KES_RATE in Vercel.' });
      const { data: reservation, error: reservationError } = await supabase.rpc(
        'create_pending_investment',
        {
          p_user_id: userId,
          p_plan_id: plan.id,
          p_principal: amount,
          p_annual_rate: rate,
          p_interest: interest,
          p_maturity_amount: maturityAmount,
          p_duration_months: duration,
          p_payment_amount_kes: kesAmount,
          p_exchange_rate: exchange.rate,
          p_phone: phone
        }
      );
      if (reservationError) return res.status(500).json({ error: reservationError.message });
      if (!reservation?.success) {
        return res.status(409).json({ error: 'You already have an investment awaiting payment. Check its status before starting another.' });
      }
      const investment = {
        ...reservation.investment,
        investment_plans: { name: plan.name }
      };

      let stk;
      try {
        stk = await stkPush({
          phone, amount: kesAmount, accountRef: `INV${String(investment.id).replace(/-/g, '').slice(0, 8)}`,
          description: `Investment ${investment.id.slice(0, 8)}`
        });
      } catch (error) {
        await supabase.from('investments').update({ payment_status: 'failed', status: 'cancelled' }).eq('id', investment.id);
        throw error;
      }
      if (!stk.ok || !stk.data?.CheckoutRequestID) {
        await supabase.from('investments').update({ payment_status: 'failed', status: 'cancelled' }).eq('id', investment.id);
        console.error('[investment-stk] Daraja rejected STK request:', { status: stk.status, responseCode: stk.data?.ResponseCode, errorCode: stk.data?.errorCode, errorMessage: stk.data?.errorMessage, responseDescription: stk.data?.ResponseDescription });
        return res.status(502).json({ error: stk.data?.errorMessage || stk.data?.ResponseDescription || `Safaricom did not accept the STK Push request (HTTP ${stk.status || 'unknown'}). Check the Vercel function logs for [investment-stk].` });
      }

      const checkoutId = stk.data.CheckoutRequestID;
      const saved = await createTransaction({
        checkoutRequestId: checkoutId, merchantRequestId: stk.data.MerchantRequestID,
        userId, purpose: 'investment', amount: kesAmount, phone, investmentId: investment.id
      });
      if (!saved?.ok) {
        console.error('[investment-stk] prompt started but transaction persistence failed', saved?.error);
        return res.status(503).json({ success: false, paymentMayBePending: true, checkoutRequestId: checkoutId,
          error: 'Safaricom prompt was sent. Do not retry or pay again; contact support if the status does not update.' });
      }
      const { error: paymentError } = await supabase.from('investment_payments').insert({
        investment_id: investment.id, user_id: userId, gateway: 'daraja_stk',
        gateway_reference: checkoutId, checkout_request_id: checkoutId,
        merchant_request_id: stk.data.MerchantRequestID || null,
        amount: kesAmount, currency: 'KES', phone,
        customer_name: user.full_name || null, customer_email: user.email || null,
        status: 'pending', gateway_response: {
          merchantRequestId: stk.data.MerchantRequestID, checkoutRequestId: checkoutId,
          customerMessage: stk.data.CustomerMessage || null
        }
      });
      if (paymentError) {
        console.error('[investment-stk] payment row persistence failed', paymentError.message);
        return res.status(503).json({ success: false, paymentMayBePending: true, checkoutRequestId: checkoutId,
          error: 'The payment prompt was sent but tracking is delayed. Do not pay again; contact support.' });
      }
      await supabase.from('investment_audit_logs').insert({
        investment_id: investment.id, user_id: userId, action: 'daraja_stk_initiated',
        actor_id: userId, details: { checkoutRequestId: checkoutId, kesAmount, usdAmount: amount, phone }
      });
      return res.status(201).json({
        success: true, investment, checkoutRequestId: checkoutId, kesAmount,
        usdAmount: amount, exchangeRate: exchange.rate,
        message: stk.data.CustomerMessage || 'Safaricom accepted the STK Push request. Check your phone and enter your M-PESA PIN to authorize payment.'
      });
    }

    if (action === 'withdraw') {
      const investmentId = String(req.body?.investmentId || '');
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(investmentId)) return res.status(400).json({ error: 'Investment ID is required.' });
      const { data: investment, error: lookupError } = await supabase.from('investments')
        .select('*').eq('id', investmentId).eq('user_id', userId).maybeSingle();
      if (lookupError) return res.status(500).json({ error: lookupError.message });
      if (!investment) return res.status(404).json({ error: 'Investment not found.' });
      if (investment.payment_status !== 'paid') return res.status(409).json({ error: 'This investment has not been paid and activated.' });
      if (!investment.maturity_date || new Date(investment.maturity_date).getTime() > Date.now()) {
        return res.status(409).json({ error: 'This investment has not matured yet.', maturity_date: investment.maturity_date });
      }
      if (!['matured', 'active'].includes(investment.status)) return res.status(409).json({ error: 'Investment is not eligible for withdrawal.' });
      const { data: withdrawal, error: withdrawalError } = await supabase.from('investment_withdrawals').insert({
        investment_id: investment.id, user_id: userId, principal: investment.principal,
        interest: investment.expected_interest, withdrawal_fee: 0,
        payout_amount: investment.maturity_amount, status: 'pending'
      }).select('*').single();
      if (withdrawalError) {
        if (withdrawalError.code === '23505' || /duplicate|unique/i.test(withdrawalError.message || '')) {
          return res.status(409).json({ error: 'A withdrawal already exists for this investment.' });
        }
        return res.status(500).json({ error: withdrawalError.message });
      }
      const { data: lockedInvestment, error: updateError } = await supabase.from('investments').update({
        status: 'withdrawal_pending', updated_at: new Date().toISOString()
      }).eq('id', investment.id).eq('user_id', userId)
        .in('status', ['matured', 'active']).select('id').maybeSingle();
      if (updateError || !lockedInvestment) {
        await supabase.from('investment_withdrawals').delete().eq('id', withdrawal.id).eq('status', 'pending');
        return res.status(updateError ? 500 : 409).json({ error: updateError?.message || 'Investment status changed. Refresh and try again.' });
      }
      const { data: user } = await supabase.from('users').select('full_name,email').eq('id', userId).maybeSingle();
      await sendMail(user?.email, 'Investment withdrawal request received',
        `Hello ${user?.full_name || 'Client'},\n\nWe received your withdrawal request for investment ${investment.id}. Amount: $${Number(investment.maturity_amount).toFixed(2)}. The payout is pending processing and is not yet completed.\n\nGWENO Support`);
      return res.status(201).json({ success: true, withdrawal });
    }
    return res.status(400).json({ error: 'Unknown action.' });
  } catch (error) {
    console.error('[investments-api]', error);
    return res.status(503).json({ error: error.message || 'An unexpected server error occurred.' });
  }
}

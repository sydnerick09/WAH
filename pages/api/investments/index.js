import { createClient } from '@supabase/supabase-js';
import { verifyToken } from '../../../lib/token';
import { createEmailTransport } from '../../../lib/emailTransport';

const db = () => createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false } }
);

function addMonths(date, months) {
  const result = new Date(date);
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(
    result.getUTCFullYear(),
    result.getUTCMonth() + 1,
    0
  )).getUTCDate();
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
    try { transport?.close(); } catch (error) {}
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
      const [
        { data: plans, error: plansError },
        { data: investments, error: investmentsError },
        { data: withdrawals, error: withdrawalsError }
      ] = await Promise.all([
        supabase.from('investment_plans')
          .select('*').eq('is_active', true).order('min_amount'),
        supabase.from('investments')
          .select('*,investment_plans(name)')
          .eq('user_id', userId).order('created_at', { ascending: false }),
        supabase.from('investment_withdrawals')
          .select('*').eq('user_id', userId).order('requested_at', { ascending: false })
      ]);

      const error = plansError || investmentsError || withdrawalsError;
      if (error) return res.status(500).json({ error: error.message });

      return res.status(200).json({
        plans: plans || [],
        investments: investments || [],
        withdrawals: withdrawals || []
      });
    }

    const action = String(req.body?.action || '');

    if (action === 'create') {
      const amount = Math.round(Number(req.body.amount) * 100) / 100;
      if (!Number.isFinite(amount) || amount < 20 || amount > 300) {
        return res.status(400).json({ error: 'Investment amount must be between $20 and $300.' });
      }

      const { data: plans, error: planError } = await supabase
        .from('investment_plans')
        .select('*')
        .eq('is_active', true)
        .order('min_amount');

      if (planError) return res.status(500).json({ error: planError.message });

      const plan = (plans || []).find(item =>
        amount >= Number(item.min_amount) && amount <= Number(item.max_amount)
      );
      if (!plan) {
        return res.status(400).json({ error: 'No active investment plan matches this amount.' });
      }

      const duration = Number(plan.lock_months || 3);
      const rate = Number(plan.annual_interest_rate);
      if (!Number.isFinite(rate) || rate < 0 || !Number.isInteger(duration) || duration <= 0) {
        return res.status(500).json({ error: 'The selected investment plan has invalid settings.' });
      }

      const interest = Math.round(amount * rate / 100 * duration / 12 * 100) / 100;
      const maturityAmount = Math.round((amount + interest) * 100) / 100;

      const { data: row, error } = await supabase.from('investments').insert({
        user_id: userId,
        plan_id: plan.id,
        principal: amount,
        annual_rate: rate,
        expected_interest: interest,
        maturity_amount: maturityAmount,
        duration_months: duration,
        payment_status: 'pending',
        status: 'pending_payment',
        created_by_admin: false
      }).select('*,investment_plans(name)').single();

      if (error) return res.status(500).json({ error: error.message });

      return res.status(201).json({
        success: true,
        investment: row,
        message: 'Investment created as pending payment. It activates only after verified payment.'
      });
    }

    if (action === 'withdraw') {
      const investmentId = String(req.body?.investmentId || '');
      if (!investmentId) return res.status(400).json({ error: 'Investment ID is required.' });

      const { data: investment, error: lookupError } = await supabase
        .from('investments')
        .select('*')
        .eq('id', investmentId)
        .eq('user_id', userId)
        .maybeSingle();

      if (lookupError) return res.status(500).json({ error: lookupError.message });
      if (!investment) return res.status(404).json({ error: 'Investment not found.' });
      if (investment.payment_status !== 'paid') {
        return res.status(409).json({ error: 'This investment has not been paid and activated.' });
      }
      if (!investment.maturity_date || new Date(investment.maturity_date).getTime() > Date.now()) {
        return res.status(409).json({
          error: 'This investment has not matured yet.',
          maturity_date: investment.maturity_date
        });
      }
      if (!['matured', 'active'].includes(investment.status)) {
        return res.status(409).json({ error: 'Investment is not eligible for withdrawal.' });
      }

      const { data: withdrawal, error: withdrawalError } = await supabase
        .from('investment_withdrawals')
        .insert({
          investment_id: investment.id,
          user_id: userId,
          principal: investment.principal,
          interest: investment.expected_interest,
          withdrawal_fee: 0,
          payout_amount: investment.maturity_amount,
          status: 'pending'
        })
        .select('*')
        .single();

      if (withdrawalError) {
        if (withdrawalError.code === '23505' || /duplicate|unique/i.test(withdrawalError.message || '')) {
          return res.status(409).json({ error: 'A withdrawal already exists for this investment.' });
        }
        return res.status(500).json({ error: withdrawalError.message });
      }

      const { error: updateError } = await supabase
        .from('investments')
        .update({ status: 'withdrawal_pending', updated_at: new Date().toISOString() })
        .eq('id', investment.id)
        .eq('user_id', userId);

      if (updateError) {
        console.error('[investment-withdrawal-status]', updateError.message);
        // The withdrawal record is authoritative; the admin page can still process it.
      }

      const { data: user } = await supabase
        .from('users')
        .select('full_name,email')
        .eq('id', userId)
        .maybeSingle();

      await sendMail(
        user?.email,
        'Investment withdrawal request received',
        `Hello ${user?.full_name || 'Client'},\n\nWe received your withdrawal request for investment ${investment.id}. Amount: $${Number(investment.maturity_amount).toFixed(2)}. The payout is pending processing and is not yet completed.\n\nGWENO Support`
      );

      return res.status(201).json({ success: true, withdrawal });
    }

    return res.status(400).json({ error: 'Unknown action.' });
  } catch (error) {
    console.error('[investments-api]', error);
    return res.status(500).json({ error: 'An unexpected server error occurred.' });
  }
}

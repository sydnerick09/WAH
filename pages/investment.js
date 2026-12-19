import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { getToken } from '../lib/auth';

const EMPTY_DATA = { plans: [], investments: [], withdrawals: [], exchangeRate: 0, exchangeRateSource: 'unavailable', mpesaConfigured: false };
const cardStyle = {
  background: '#fff',
  border: '1px solid #e5e7eb',
  borderRadius: 14,
  padding: 18,
  marginBottom: 14
};

export default function Investment() {
  const [data, setData] = useState(EMPTY_DATA);
  const [amount, setAmount] = useState('20');
  const [phone, setPhone] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState('');
  const [paymentState, setPaymentState] = useState('idle');
  const [checkoutRequestId, setCheckoutRequestId] = useState('');

  const load = useCallback(async () => {
    try {
      const token = getToken();
      if (!token) {
        setMsg('Please log in to view your investments.');
        return;
      }

      const response = await fetch('/api/investments', {
        headers: { Authorization: `Bearer ${token}` }
      });
      const result = await response.json();

      if (!response.ok) {
        setMsg(result.error || 'Unable to load investments.');
        return;
      }

      setData({
        plans: Array.isArray(result.plans) ? result.plans : [],
        investments: Array.isArray(result.investments) ? result.investments : [],
        withdrawals: Array.isArray(result.withdrawals) ? result.withdrawals : [],
        exchangeRate: Number(result.exchangeRate || 0),
        exchangeRateSource: result.exchangeRateSource || 'unavailable',
        mpesaConfigured: Boolean(result.mpesaConfigured)
      });
      setMsg('');
    } catch (error) {
      setMsg('Network error. Unable to load investments.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    const pendingCheckouts = data.investments.flatMap(item =>
      (item.investment_payments || [])
        .filter(payment => payment.gateway === 'daraja_stk' && payment.status === 'pending' && payment.checkout_request_id)
        .map(payment => payment.checkout_request_id)
    );
    if (!pendingCheckouts.length) return undefined;
    const timer = setInterval(async () => {
      const token = getToken();
      if (token) {
        await Promise.all(pendingCheckouts.map(checkoutRequestId =>
          fetch('/api/mpesa/stk-status', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ authToken: token, checkoutRequestId })
          }).catch(() => null)
        ));
      }
      await load();
    }, 10000);
    return () => clearInterval(timer);
  }, [data.investments, load]);

  // Verify the exact checkout created by this page through the existing
  // Daraja status endpoint. A browser timeout is not treated as a failure.
  useEffect(() => {
    if (!checkoutRequestId) return undefined;
    let stopped = false;
    let timer;
    let attempts = 0;
    const check = async () => {
      if (stopped) return;
      attempts += 1;
      try {
        const response = await fetch('/api/mpesa/stk-status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ authToken: getToken(), checkoutRequestId })
        });
        const result = await response.json().catch(() => ({}));
        if (stopped) return;
        if (result.status === 'success') {
          setPaymentState('success');
          setMsg(`Payment confirmed${result.receipt ? ` (M-PESA receipt: ${result.receipt})` : ''}. Your investment is now active.`);
          setCheckoutRequestId('');
          await load();
          return;
        }
        if (result.status === 'failed' || result.status === 'cancelled') {
          setPaymentState('failed');
          setMsg(result.resultDescription || 'M-PESA payment was cancelled or unsuccessful. No completed investment was recorded.');
          setCheckoutRequestId('');
          await load();
          return;
        }
      } catch (_) {
        // Continue checking the same checkout; never create a second prompt.
      }
      if (!stopped && attempts < 40) timer = setTimeout(check, 3000);
      else if (!stopped) {
        setPaymentState('pending');
        setMsg('Payment is still awaiting Safaricom confirmation. Do not pay again; this page will show the result when you check your investment history.');
      }
    };
    check();
    return () => { stopped = true; clearTimeout(timer); };
  }, [checkoutRequestId, load]);

  const preview = useMemo(() => {
    const value = Number(amount);
    if (!Number.isFinite(value) || value < 20 || value > 300) return null;

    const plan = data.plans.find(
      item => value >= Number(item.min_amount) && value <= Number(item.max_amount)
    );
    if (!plan) return null;

    const months = Number(plan.lock_months || 3);
    const interest = Math.round(
      value * Number(plan.annual_interest_rate) / 100 * months / 12 * 100
    ) / 100;

    return { plan, interest, total: Math.round((value + interest) * 100) / 100, months, kes: data.exchangeRate > 0 ? Math.ceil(value * data.exchangeRate) : null };
  }, [amount, data.plans, data.exchangeRate]);

  async function createInvestment() {
    const value = Number(amount);
    const normalizedPhone = phone.trim();
    if (!/^(?:\+?254|0)?[71]\d{8}$/.test(normalizedPhone.replace(/[\s\-()]/g, ''))) {
      setMsg('Enter a valid M-Pesa phone number (07XX XXX XXX or 2547XX XXX XXX).');
      return;
    }
    if (!Number.isFinite(value) || !preview) {
      setMsg('Enter an amount that matches an available investment plan.');
      return;
    }

    setBusy(true);
    setMsg('');
    try {
      const response = await fetch('/api/investments', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${getToken()}`
        },
        body: JSON.stringify({ action: 'create', amount: value, phone: normalizedPhone })
      });
      const result = await response.json();
      if (result.checkoutRequestId && (response.ok || result.paymentMayBePending)) {
        setCheckoutRequestId(result.checkoutRequestId);
        setPaymentState('waiting');
        setMsg(result.message || 'M-PESA prompt sent. Enter your PIN on your phone, then wait for confirmation.');
        await load();
      } else {
        setPaymentState('failed');
        setMsg(result.error || 'Unable to start the investment payment.');
        if (response.ok) await load();
      }
    } catch (error) {
      setMsg('Network error. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  async function requestWithdrawal(investmentId) {
    if (!confirm('Submit a withdrawal request for this matured investment?')) return;

    setBusy(true);
    setMsg('');
    try {
      const response = await fetch('/api/investments', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${getToken()}`
        },
        body: JSON.stringify({ action: 'withdraw', investmentId })
      });
      const result = await response.json();
      setMsg(response.ok
        ? 'Withdrawal request submitted. The payout is not complete until it is processed.'
        : (result.error || 'Unable to submit withdrawal request.'));
      await load();
    } catch (error) {
      setMsg('Network error. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  const money = value => '$' + Number(value || 0).toFixed(2);
  const paidInvestments = data.investments.filter(item => item.payment_status === 'paid');
  const totalInvested = paidInvestments.reduce((sum, item) => sum + Number(item.principal || 0), 0);
  const expectedInterest = paidInvestments.reduce((sum, item) => sum + Number(item.expected_interest || 0), 0);
  const activeCount = data.investments.filter(item => item.status === 'active').length;
  const maturedCount = data.investments.filter(
    item => ['matured', 'withdrawal_pending'].includes(item.status)
  ).length;

  return (
    <>
    <style jsx global>{`
      html, body { max-width: 100%; overflow-x: hidden; }
      .investment-page { width: min(1050px, 100%); box-sizing: border-box; padding: clamp(12px, 3vw, 22px); }
      .investment-page input, .investment-page button, .investment-page select { font: inherit; }
      .investment-page input { font-size: 16px; min-height: 46px; border: 1px solid #cbd5e1; border-radius: 9px; box-sizing: border-box; }
      .investment-page input:focus { outline: 3px solid rgba(20,108,67,.18); border-color: #146c43; }
      .investment-page button { min-height: 48px; font-weight: 700; touch-action: manipulation; }
      .investment-page label { display: block; font-weight: 600; }
      @media (max-width: 640px) { .investment-page { margin: 10px auto !important; } .investment-page section { padding: 15px !important; } .investment-page table { min-width: 760px; } }
    `}</style>
    <main className="investment-page" style={{
      maxWidth: 1050,
      margin: '30px auto',
      padding: 18,
      color: '#172033',
      fontFamily: 'Arial, sans-serif'
    }}>
      <Link href="/dashboard">← Dashboard</Link>
      <h1>Investment dashboard</h1>
      <p>Track your investments, expected returns and maturity dates.</p>

      {loading && <p>Loading investments…</p>}

      <section style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))',
        gap: 12
      }}>
        {[
          ['Total invested', money(totalInvested)],
          ['Expected interest', money(expectedInterest)],
          ['Active investments', activeCount],
          ['Matured / pending payout', maturedCount]
        ].map(([label, value]) => (
          <div style={cardStyle} key={label}>
            <small>{label}</small>
            <h2>{value}</h2>
          </div>
        ))}
      </section>

      <section style={cardStyle}>
        <h2>Invest now</h2>
        {!data.mpesaConfigured && <p role="alert">M-PESA investment payments are not configured yet. Please contact support.</p>}
        <label>
          Investment amount (USD)
          <input
            type="number"
            min="20"
            max="300"
            step="0.01"
            value={amount}
            onChange={event => setAmount(event.target.value)}
            style={{
              display: 'block',
              padding: 10,
              marginTop: 8,
              width: '100%',
              maxWidth: 260
            }}
          />
        </label>

        <label style={{ display: 'block', marginTop: 14 }}>
          M-Pesa registered phone number
          <input
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            value={phone}
            onChange={event => setPhone(event.target.value)}
            placeholder="07XX XXX XXX"
            disabled={busy}
            style={{
              display: 'block',
              padding: 10,
              marginTop: 8,
              width: '100%',
              maxWidth: 320,
              boxSizing: 'border-box'
            }}
          />
        </label>

        {data.exchangeRate > 0 && (
          <p style={{ fontSize: 13, color: '#555' }}>
            Live exchange rate: 1 USD = KES {Number(data.exchangeRate).toFixed(4)}
            {data.exchangeRateSource === 'configured' ? ' (configured rate)' : ' (live rate)'}
          </p>
        )}
        {preview ? (
          <p>
            <b>{preview.plan.name}</b> · {preview.plan.annual_interest_rate}% p.a. · {preview.months} months
            <br />
            Investment amount: <b>{money(Number(amount))}</b>
            <br />
            M-PESA payment amount: <b>{preview.kes === null ? 'Exchange rate unavailable' : 'KES ' + preview.kes.toLocaleString('en-KE')}</b>
            <br />
            Expected interest: {money(preview.interest)}
            <br />
            Maturity value: <b>{money(preview.total)}</b>
          </p>
        ) : (
          <p>Enter an amount between $20 and $300 that matches an active plan.</p>
        )}

        <button
          type="button"
          disabled={!preview || !preview.kes || !phone.trim() || busy || loading || !data.mpesaConfigured || Boolean(checkoutRequestId) || paymentState === 'pending' || paymentState === 'waiting'}
          onClick={createInvestment}
          style={{
            padding: '12px 22px',
            background: '#146c43',
            color: '#fff',
            border: 0,
            borderRadius: 8,
            cursor: !preview || !preview.kes || !phone.trim() || busy || loading || !data.mpesaConfigured || Boolean(checkoutRequestId) || paymentState === 'pending' || paymentState === 'waiting' ? 'not-allowed' : 'pointer'
          }}
        >
          {busy ? 'Sending M-PESA prompt…' : paymentState === 'waiting' || paymentState === 'pending' ? 'Payment awaiting confirmation…' : 'Continue Payment with M-PESA / Invest'}
        </button>
        <p style={{ fontSize: 13, color: '#666' }}>
          New investments remain pending until payment is independently verified.
          After you confirm, an M-PESA STK Push is sent to the phone number you entered. Enter your M-Pesa PIN on your phone. Your investment activates only after Safaricom&apos;s successful callback is verified.
        </p>
      </section>

      <section style={cardStyle}>
        <h2>Investment history</h2>
        {!data.investments.length ? (
          <p>No investments yet.</p>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table width="100%" cellPadding="9">
              <thead>
                <tr>
                  <th align="left">Plan / ID</th>
                  <th>Principal</th>
                  <th>Interest</th>
                  <th>Maturity value</th>
                  <th>M-PESA paid</th>
                  <th>Maturity date</th>
                  <th>Progress</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {data.investments.map(item => {
                  const canWithdraw =
                    item.payment_status === 'paid' &&
                    item.maturity_date &&
                    new Date(item.maturity_date).getTime() <= Date.now() &&
                    ['active', 'matured'].includes(item.status);

                  return (
                    <tr key={item.id} style={{ borderTop: '1px solid #eee' }}>
                      <td>
                        {item.investment_plans?.name || 'Investment'}
                        <br />
                        <small>{String(item.id).slice(0, 8)}</small>
                      </td>
                      <td>{money(item.principal)}</td>
                      <td>{money(item.expected_interest)}</td>
                      <td>{money(item.maturity_amount)}</td>
                      <td>{item.payment_amount_kes ? 'KES ' + Number(item.payment_amount_kes).toLocaleString('en-KE') : '—'}</td>
                      <td>
                        {item.maturity_date
                          ? new Date(item.maturity_date).toLocaleDateString()
                          : 'Awaiting payment'}
                      </td>
                      <td>
                        {item.payment_status === 'paid' && item.investment_date && item.maturity_date ? (
                          <div style={{ minWidth: 90 }}>
                            <progress
                              value={Math.max(0, Math.min(100,
                                ((Date.now() - new Date(item.investment_date).getTime()) /
                                (new Date(item.maturity_date).getTime() - new Date(item.investment_date).getTime())) * 100
                              ))}
                              max="100"
                            />
                            <small>{Math.max(0, Math.min(100, Math.floor(
                              ((Date.now() - new Date(item.investment_date).getTime()) /
                              (new Date(item.maturity_date).getTime() - new Date(item.investment_date).getTime())) * 100
                            )))}%</small>
                          </div>
                        ) : '—'}
                      </td>
                      <td>
                        {String(item.status || '').replace(/_/g, ' ')}
                        {item.payment_status === 'pending' && <small style={{ display: 'block' }}>Awaiting M-PESA confirmation</small>}
                        {item.investment_payments?.map(payment => (
                          <small key={payment.id} style={{ display: 'block' }}>
                            M-PESA: {payment.status} · {payment.mpesa_receipt || payment.checkout_request_id || payment.gateway_reference || 'Reference pending'}
                          </small>
                        ))}
                      </td>
                      <td>
                        {canWithdraw ? (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => requestWithdrawal(item.id)}
                          >
                            Withdraw
                          </button>
                        ) : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section id="withdrawals" style={cardStyle}>
        <h2>Withdrawal history</h2>
        {data.withdrawals.length ? data.withdrawals.map(withdrawal => (
          <p key={withdrawal.id}>
            {String(withdrawal.id).slice(0, 8)} · {money(withdrawal.payout_amount)} · {withdrawal.status}
          </p>
        )) : <p>No withdrawal requests.</p>}
      </section>

      {msg && (
        <p role="status" style={{
          padding: 12,
          background: paymentState === 'failed' ? '#fef2f2' : '#eef7f0',
          color: paymentState === 'failed' ? '#991b1b' : '#166534',
          borderRadius: 8
        }}>
          {msg}
        </p>
      )}
    </main>
    </>
  );
}

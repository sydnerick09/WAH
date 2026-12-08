import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { getToken } from '../lib/auth';

const EMPTY_DATA = { plans: [], investments: [], withdrawals: [] };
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
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState('');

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
        withdrawals: Array.isArray(result.withdrawals) ? result.withdrawals : []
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

    return { plan, interest, total: Math.round((value + interest) * 100) / 100, months };
  }, [amount, data.plans]);

  async function createInvestment() {
    const value = Number(amount);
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
        body: JSON.stringify({ action: 'create', amount: value })
      });
      const result = await response.json();
      setMsg(response.ok
        ? (result.message || 'Investment created and is awaiting verified payment.')
        : (result.error || 'Unable to create investment.'));

      if (response.ok) await load();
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
    <main style={{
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

        {preview ? (
          <p>
            <b>{preview.plan.name}</b> · {preview.plan.annual_interest_rate}% p.a. · {preview.months} months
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
          disabled={!preview || busy || loading}
          onClick={createInvestment}
          style={{
            padding: '12px 22px',
            background: '#146c43',
            color: '#fff',
            border: 0,
            borderRadius: 8,
            cursor: !preview || busy ? 'not-allowed' : 'pointer'
          }}
        >
          {busy ? 'Please wait…' : 'Create investment'}
        </button>
        <p style={{ fontSize: 13, color: '#666' }}>
          New investments remain pending until payment is independently verified.
          This form does not collect or confirm payment.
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
                  <th>Maturity date</th>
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
                      <td>
                        {item.maturity_date
                          ? new Date(item.maturity_date).toLocaleDateString()
                          : 'Awaiting payment'}
                      </td>
                      <td>{String(item.status || '').replace(/_/g, ' ')}</td>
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
          background: '#eef7f0',
          borderRadius: 8
        }}>
          {msg}
        </p>
      )}
    </main>
  );
}

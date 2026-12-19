import { useCallback, useState } from 'react';
import Link from 'next/link';

const EMPTY_DATA = { users: [], investments: [], withdrawals: [], summary: {} };

export default function AdminInvestments() {
  const [secret, setSecret] = useState('');
  const [q, setQ] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [minAmount, setMinAmount] = useState('');
  const [maxAmount, setMaxAmount] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [data, setData] = useState(EMPTY_DATA);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    userId: '',
    amount: '20',
    rate: '',
    paymentStatus: 'pending',
    paymentMethod: 'Manual / external',
    paymentReference: ''
  });
  const [msg, setMsg] = useState('');

  const load = useCallback(async () => {
    if (!secret) return;
    setBusy(true);
    try {
      const response = await fetch(
        '/api/investments/admin?q=' + encodeURIComponent(q),
        { headers: { 'x-admin-secret': secret } }
      );
      const result = await response.json();

      if (!response.ok) {
        setMsg(result.error || 'Unable to load administration data.');
        return;
      }

      setData({
        users: Array.isArray(result.users) ? result.users : [],
        investments: Array.isArray(result.investments) ? result.investments : [],
        withdrawals: Array.isArray(result.withdrawals) ? result.withdrawals : [],
        summary: result.summary || {}
      });
      setMsg('');
    } catch (error) {
      setMsg('Network error. Unable to load administration data.');
    } finally {
      setBusy(false);
    }
  }, [secret, q]);


  async function act(body) {
    if (!secret) {
      setMsg('Enter the admin credential first.');
      return;
    }

    setBusy(true);
    setMsg('');
    try {
      const response = await fetch('/api/investments/admin', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-admin-secret': secret
        },
        body: JSON.stringify(body)
      });
      const result = await response.json();
      setMsg(response.ok
        ? (result.message || 'Saved successfully.')
        : (result.error || 'The operation failed.'));
      if (response.ok) await load();
    } catch (error) {
      setMsg('Network error. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  const money = value => '$' + Number(value || 0).toFixed(2);
  const matchedUserIds = new Set(data.users
    .filter(user => !q || `${user.full_name || ''} ${user.email || ''} ${user.id}`.toLowerCase().includes(q.toLowerCase()))
    .map(user => user.id));
  const visibleInvestments = data.investments.filter(item => {
    const clientMatches = !q || matchedUserIds.has(item.user_id) || String(item.user_id).toLowerCase().includes(q.toLowerCase());
    const amount = Number(item.principal || 0);
    const amountMatches = (minAmount === '' || amount >= Number(minAmount)) &&
      (maxAmount === '' || amount <= Number(maxAmount));
    const date = item.investment_date ? new Date(item.investment_date).getTime() : new Date(item.created_at).getTime();
    const fromMatches = !dateFrom || date >= new Date(`${dateFrom}T00:00:00`).getTime();
    const toMatches = !dateTo || date <= new Date(`${dateTo}T23:59:59`).getTime();
    const statusMatches = statusFilter === 'all' || item.status === statusFilter || item.payment_status === statusFilter;
    return clientMatches && amountMatches && fromMatches && toMatches && statusMatches;
  });

  function addInvestment() {
    const amount = Number(form.amount);
    const rate = form.rate === '' ? undefined : Number(form.rate);

    if (!form.userId) return setMsg('Select a client first.');
    if (!Number.isFinite(amount) || amount < 20 || amount > 300) {
      return setMsg('Investment amount must be between $20 and $300.');
    }
    if (rate !== undefined && (!Number.isFinite(rate) || rate < 0 || rate > 1000)) {
      return setMsg('Enter a valid annual interest rate.');
    }
    if (form.paymentStatus === 'paid' && !form.paymentReference.trim()) {
      return setMsg('Enter the independently verified payment reference before marking this investment as paid.');
    }

    act({
      action: 'create',
      ...form,
      rate,
      amount
    });
  }

  return (
    <main style={{
      maxWidth: 1200,
      margin: '25px auto',
      padding: 18,
      fontFamily: 'Arial, sans-serif',
      color: '#172033'
    }}>
      <Link href="/admin">← Admin panel</Link>
      <h1>Investment management</h1>
      <p>Review client investments, M-Pesa STK Push transactions, verified receipts and maturity payouts.</p>

      {!secret ? (
        <section>
          <p>Enter the existing ADMIN_SECRET to access investment administration.</p>
          <form onSubmit={event => { event.preventDefault(); load(); }}>
            <input
              type="password"
              value={secret}
              onChange={event => setSecret(event.target.value)}
              placeholder="Admin secret"
              autoComplete="current-password"
              style={{ padding: 10 }}
            />
            <button type="submit" disabled={!secret || busy}>Open</button>
          </form>
        </section>
      ) : (
        <>
          <section style={{
            padding: 16,
            border: '1px solid #ddd',
            borderRadius: 12,
            marginBottom: 16
          }}>
            <h2>Add investment for client</h2>
            <input
              placeholder="Search name, email or user ID"
              value={q}
              onChange={event => setQ(event.target.value)}
              onKeyDown={event => event.key === 'Enter' && load()}
              style={{ padding: 9, width: '100%', maxWidth: 400 }}
            />
            <button type="button" onClick={load} disabled={busy}>Search clients</button>

            <select
              value={form.userId}
              onChange={event => setForm({ ...form, userId: event.target.value })}
              style={{
                display: 'block',
                padding: 9,
                margin: '12px 0',
                width: '100%',
                maxWidth: 500
              }}
            >
              <option value="">Select client</option>
              {data.users.map(user => (
                <option key={user.id} value={user.id}>
                  {user.full_name} · {user.email} · {user.id}
                </option>
              ))}
            </select>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                type="number"
                min="20"
                max="300"
                step="0.01"
                placeholder="Amount USD"
                value={form.amount}
                onChange={event => setForm({ ...form, amount: event.target.value })}
              />
              <input
                type="number"
                min="0"
                max="1000"
                step="0.01"
                placeholder="Annual rate (blank = plan rate)"
                value={form.rate}
                onChange={event => setForm({ ...form, rate: event.target.value })}
              />
              <input
                placeholder="Payment method"
                value={form.paymentMethod}
                onChange={event => setForm({ ...form, paymentMethod: event.target.value })}
              />
              <input
                placeholder="Payment reference"
                value={form.paymentReference}
                onChange={event => setForm({ ...form, paymentReference: event.target.value })}
              />
              <select
                value={form.paymentStatus}
                onChange={event => setForm({ ...form, paymentStatus: event.target.value })}
              >
                <option value="pending">Pending / unpaid</option>
                <option value="paid">Paid / verified credit</option>
              </select>
              <button type="button" onClick={addInvestment} disabled={busy || !form.userId}>
                Add investment
              </button>
            </div>
            <small>
              Only mark an investment paid after independently confirming receipt.
              Pending investments do not accrue maturity.
            </small>
          </section>

          <section style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(150px,1fr))', gap: 10, margin: '16px 0' }}>
            {[
              ['Total invested', money(data.summary.totalInvestedUsd)],
              ['Expected interest', money(data.summary.expectedInterestUsd)],
              ['Paid investments', data.summary.paidCount || 0],
              ['Awaiting payment', data.summary.pendingCount || 0],
              ['Pending payouts', data.summary.pendingPayoutCount || 0]
            ].map(([label, value]) => <div key={label} style={{ border: '1px solid #ddd', borderRadius: 10, padding: 12 }}><small>{label}</small><div style={{ fontSize: 20, fontWeight: 700 }}>{value}</div></div>)}
          </section>

          <h2>All investments ({visibleInvestments.length})</h2>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', margin: '12px 0' }}>
            <label>Minimum USD <input type="number" value={minAmount} onChange={event => setMinAmount(event.target.value)} style={{ width: 100 }} /></label>
            <label>Maximum USD <input type="number" value={maxAmount} onChange={event => setMaxAmount(event.target.value)} style={{ width: 100 }} /></label>
            <label>From <input type="date" value={dateFrom} onChange={event => setDateFrom(event.target.value)} /></label>
            <label>To <input type="date" value={dateTo} onChange={event => setDateTo(event.target.value)} /></label>
            <label>Filter by status{' '}
            <select value={statusFilter} onChange={event => setStatusFilter(event.target.value)}>
              <option value="all">All statuses</option>
              <option value="pending_payment">Pending payment</option>
              <option value="active">Active</option>
              <option value="matured">Matured</option>
              <option value="withdrawal_pending">Withdrawal pending</option>
              <option value="withdrawn">Withdrawn</option>
              <option value="failed">Payment failed</option>
              <option value="paid">Payment paid</option>
            </select>
            </label>
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table width="100%" cellPadding="8">
              <thead>
                <tr>
                  <th>Client</th>
                  <th>Investment ID</th>
                  <th>Plan</th>
                  <th>Principal</th>
                  <th>Interest</th>
                  <th>Payout</th>
                  <th>Investment date</th>
                  <th>Maturity</th>
                  <th>Payment</th>
                  <th>Payment amount</th>
                  <th>M-Pesa phone</th>
                  <th>Daraja receipt / checkout</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {visibleInvestments.map(item => (
                  <tr key={item.id} style={{ borderTop: '1px solid #ddd' }}>
                    <td>
                      {data.users.find(user => user.id === item.user_id)?.full_name || String(item.user_id || '').slice(0, 8)}
                      <small style={{ display: 'block' }}>{data.users.find(user => user.id === item.user_id)?.email || ''}</small>
                    </td>
                    <td>{String(item.id).slice(0, 8)}</td>
                    <td>{item.investment_plans?.name || '—'}</td>
                    <td>{money(item.principal)}</td>
                    <td>{money(item.expected_interest)}</td>
                    <td>{money(item.maturity_amount)}</td>
                    <td>{item.investment_date ? new Date(item.investment_date).toLocaleDateString() : '—'}</td>
                    <td>{item.maturity_date ? new Date(item.maturity_date).toLocaleDateString() : '—'}</td>
                    <td><b>{item.payment_status || 'unknown'}</b>{item.payment_method && <small style={{ display: 'block' }}>{item.payment_method}</small>}</td>
                    <td>{item.payment_amount_kes ? `KES ${Number(item.payment_amount_kes).toLocaleString()}` : '—'}{item.exchange_rate_usd_kes && <small style={{ display: 'block' }}>Rate: {Number(item.exchange_rate_usd_kes).toFixed(4)}</small>}</td>
                    <td>{item.customer_phone || item.investment_payments?.[0]?.phone || '—'}</td>
                    <td>
                      {item.investment_payments?.map(payment => (
                        <div key={payment.id}>
                          <div>Receipt: {payment.mpesa_receipt || 'Pending'}</div>
                          <small style={{ display: 'block' }}>Checkout: {payment.checkout_request_id || payment.gateway_reference || '—'}</small>
                          <small style={{ display: 'block' }}>Merchant: {payment.merchant_request_id || '—'}</small>
                          <small style={{ display: 'block' }}>{payment.gateway} · {payment.status} · {payment.currency || 'KES'} {payment.amount} · {payment.phone || '—'}</small>
                          <small style={{ display: 'block' }}>{payment.customer_name || ''} {payment.customer_email || ''}</small>
                          {payment.gateway_response?.callbackDescription && <small style={{ display: 'block' }}>Callback: {payment.gateway_response.callbackDescription}</small>}
                        </div>
                      ))}
                    </td>
                    <td>{item.status}</td>
                    <td>
                      {!['withdrawn', 'withdrawal_pending'].includes(item.status) && (
                        <button type="button" disabled={busy} onClick={() => {
                          const amount = prompt('New principal amount in USD', String(item.principal));
                          if (amount === null) return;
                          const rate = prompt('Annual interest rate (%)', String(item.annual_rate));
                          if (rate === null) return;
                          const maturityDate = item.maturity_date
                            ? prompt('Maturity date (ISO date/time)', new Date(item.maturity_date).toISOString())
                            : '';
                          if (maturityDate === null) return;
                          act({ action: 'edit', investmentId: item.id, amount: Number(amount), rate: Number(rate), maturityDate: maturityDate || null });
                        }}>Edit</button>
                      )}
                      {item.payment_status !== 'paid' && !item.investment_payments?.some(payment => payment.gateway === 'daraja_stk' && payment.status === 'pending') ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            const reference = prompt('Enter independently verified payment reference');
                            if (reference && reference.trim()) {
                              act({
                                action: 'confirm_payment',
                                investmentId: item.id,
                                paymentReference: reference.trim()
                              });
                            }
                          }}
                        >
                          Confirm verified payment
                        </button>
                      ) : item.payment_status === 'paid' ? 'Paid' : <small>Awaiting Safaricom callback — manual confirmation disabled</small>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h2>Withdrawal payout management</h2>
          {data.withdrawals.map(withdrawal => (
            <div
              key={withdrawal.id}
              style={{ padding: 12, borderBottom: '1px solid #ddd' }}
            >
              <div>
                <b>{withdrawal.id}</b> · {money(withdrawal.payout_amount)} · {withdrawal.status}
                <br />
                Client: {withdrawal.user_id} · Requested: {withdrawal.requested_at ? new Date(withdrawal.requested_at).toLocaleString() : '—'}
                {withdrawal.investments && <div>Investment: {withdrawal.investments.id} · Principal {money(withdrawal.investments.principal)} · Interest {money(withdrawal.investments.expected_interest)} · Maturity {withdrawal.investments.maturity_date ? new Date(withdrawal.investments.maturity_date).toLocaleDateString() : '—'}</div>}
                {withdrawal.payout_reference && <div>Payout reference: {withdrawal.payout_reference}</div>}
              </div>
              <select
                value={withdrawal.status}
                disabled={busy || ['successful', 'rejected'].includes(withdrawal.status)}
                onChange={event => {
                  const status = event.target.value;
                  let payoutReference;
                  if (status === 'successful') {
                    payoutReference = prompt('Enter payout confirmation reference');
                    if (!payoutReference || !payoutReference.trim()) return;
                    payoutReference = payoutReference.trim();
                  }
                  act({
                    action: 'withdrawal_status',
                    withdrawalId: withdrawal.id,
                    status,
                    payoutReference
                  });
                }}
              >
                <option value="pending">pending</option>
                <option value="processing">processing</option>
                <option value="successful">successful</option>
                <option value="failed">failed</option>
                <option value="rejected">rejected</option>
              </select>
            </div>
          ))}
        </>
      )}

      {busy && <p>Processing…</p>}
      {msg && <p role="status" style={{ padding: 12, background: '#eef7f0', borderRadius: 8 }}>{msg}</p>}
    </main>
  );
}

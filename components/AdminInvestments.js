// components/AdminInvestments.js — "Investments" tab of the existing admin panel.
// Sub-views: Overview · Investment Records · Withdrawals · Payments to review.
// Every action goes through /api/investments/admin/* which re-checks ADMIN_SECRET.
// Withdrawal approval never pays: the administrator sends the M-PESA payout manually,
// then marks it paid with the real receipt.
import { useCallback, useEffect, useMemo, useState } from 'react';
import Icon from './Icon';

const kes = n => `KES ${Number(n || 0).toLocaleString('en-KE', { maximumFractionDigits: 2 })}`;
const fmt = v => (v ? new Date(v).toLocaleString('en-KE', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
const fmtDay = v => (v ? new Date(v).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');

const INV = {
  pending_payment: ['Awaiting payment', 'is-pending'], active: ['Active', 'is-active'], matured: ['Matured', 'is-matured'],
  withdrawal_requested: ['Withdrawal requested', 'is-requested'], completed: ['Completed', 'is-done'], cancelled: ['Cancelled', 'is-bad'],
};
const WD = {
  pending_admin_approval: ['Pending approval', 'is-requested'], approved: ['Approved — payout due', 'is-matured'],
  processing: ['Processing payout', 'is-matured'], paid: ['Paid', 'is-done'], rejected: ['Rejected', 'is-bad'],
};
const PAY = { pending: ['Pending', 'is-pending'], successful: ['Successful', 'is-done'], failed: ['Failed', 'is-bad'], cancelled: ['Cancelled', 'is-bad'] };

const Badge = ({ map, v }) => { const [label, cls] = map[v] || [v, 'is-pending']; return <span className={`inv-badge ${cls}`}>{label}</span>; };

function Stat({ icon, label, value, accent }) {
  return (
    <div className={`inv-stat${accent ? ' is-accent' : ''}`}>
      <div className="inv-stat-icon"><Icon name={icon} size={20} /></div>
      <div><div className="inv-stat-num">{value}</div><div className="inv-stat-label">{label}</div></div>
    </div>
  );
}

function Modal({ title, onClose, busy, children }) {
  return (
    <div className="modal-overlay" role="dialog" aria-modal="true" aria-label={title} onClick={e => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="modal-card" style={{ maxWidth: 480 }}>
        <div className="modal-header">
          <div className="modal-title">{title}</div>
          <button className="modal-close" onClick={() => !busy && onClose()} aria-label="Close">×</button>
        </div>
        <div className="inv-modal-body">{children}</div>
      </div>
    </div>
  );
}

function copy(text) { try { navigator.clipboard?.writeText(String(text)); } catch (_) {} }

export default function AdminInvestments({ secret }) {
  const [view, setView] = useState('overview');
  const [data, setData] = useState({ summary: null, investments: [], pendingPayments: [] });
  const [withdrawals, setWithdrawals] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [flash, setFlash] = useState(null);
  const [q, setQ] = useState('');
  const [invStatus, setInvStatus] = useState('all');
  const [wdStatus, setWdStatus] = useState('all');
  const [modal, setModal] = useState(null);   // { kind, item, notes, receipt, ack, busy, error, manual }

  const call = useCallback(async (path, body) => {
    const res = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': secret },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, json };
  }, [secret]);

  const load = useCallback(async () => {
    setLoading(true);
    const [o, w] = await Promise.all([call('/api/investments/admin/overview'), call('/api/investments/admin/withdrawals')]);
    if (!o.ok || !w.ok) setError(o.json.error || w.json.error || 'Could not load investment data.');
    else { setError(''); setData(o.json); setWithdrawals(w.json.withdrawals || []); }
    setLoading(false);
  }, [call]);
  useEffect(() => { load(); }, [load]);

  const sum = data.summary || {};
  const review = data.pendingPayments || [];
  const flaggedCount = review.filter(p => p.needsReview).length;

  const invRows = useMemo(() => {
    const s = q.trim().toLowerCase();
    return (data.investments || []).filter(i => (invStatus === 'all' || i.status === invStatus)
      && (!s || [i.reference, i.customerName, i.customerEmail, i.customerPhone, i.mpesaReceipt, i.package].some(v => String(v || '').toLowerCase().includes(s))));
  }, [data.investments, q, invStatus]);
  const wdRows = useMemo(() => withdrawals.filter(w => wdStatus === 'all' || w.status === wdStatus), [withdrawals, wdStatus]);
  const pendingWd = withdrawals.filter(w => w.status === 'pending_admin_approval').length;

  function exportCsv() {
    const head = ['Reference', 'Customer', 'Email', 'Phone', 'Package', 'Principal', 'Rate %', 'Interest', 'Maturity amount', 'M-PESA receipt', 'Invested', 'Matures', 'Payment', 'Status'];
    const rows = invRows.map(i => [i.reference, i.customerName, i.customerEmail, i.customerPhone, i.package, i.principal, i.rate, i.interest, i.maturityAmount, i.mpesaReceipt || '', i.paymentConfirmedAt || i.createdAt, i.maturityDate || '', i.paymentStatus, i.status]);
    const csv = [head, ...rows].map(r => r.map(c => `"${String(c ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = `investments-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
  }

  // ── actions ──────────────────────────────────────────────────────────────
  async function wdAction(w, action, extra = {}) {
    const r = await call('/api/investments/admin/process-withdrawal', { withdrawalId: w.id, action, ...extra });
    if (r.ok && r.json.success) { setFlash({ type: 'ok', text: `Withdrawal ${w.reference}: ${action === 'mark_paid' ? 'marked as paid' : action === 'processing' ? 'marked as processing' : action === 'approve' ? 'approved — now send the M-PESA payout manually' : 'rejected'}.` }); await load(); return { ok: true }; }
    return { ok: false, error: r.json.error || 'Action failed.' };
  }

  async function submitModal() {
    if (!modal || modal.busy) return;
    setModal(m => ({ ...m, busy: true, error: '' }));
    let result;
    if (modal.kind === 'reject') result = await wdAction(modal.item, 'reject', { notes: modal.notes });
    else if (modal.kind === 'paid') result = await wdAction(modal.item, 'mark_paid', { payoutReceipt: modal.receipt, notes: modal.notes });
    else if (modal.kind === 'confirm') {
      const r = await call('/api/investments/admin/reconcile', { paymentId: modal.item.id, action: 'confirm', receipt: modal.receipt, manualVerified: Boolean(modal.manual) });
      if (r.ok && r.json.success) { setFlash({ type: 'ok', text: `Payment ${modal.item.reference} confirmed and the investment is now active.` }); await load(); result = { ok: true }; }
      else { result = { ok: false, error: r.json.error }; if (r.json.needsManualVerification) setModal(m => ({ ...m, needsManual: true })); }
    } else if (modal.kind === 'cancelPay') {
      const r = await call('/api/investments/admin/reconcile', { paymentId: modal.item.id, action: 'cancel' });
      if (r.ok && r.json.success) { setFlash({ type: 'ok', text: `Payment ${modal.item.reference} cancelled.` }); await load(); result = { ok: true }; }
      else result = { ok: false, error: r.json.error };
    }
    if (result?.ok) setModal(null);
    else setModal(m => ({ ...m, busy: false, error: result?.error || 'Action failed.' }));
  }

  const Tabs = (
    <div className="inv-subtabs" role="tablist">
      {[['overview', 'Overview'], ['records', 'Investment Records'], ['withdrawals', 'Withdrawals', pendingWd], ['payments', 'Payments to Review', review.length]].map(([k, label, n]) => (
        <button key={k} role="tab" aria-selected={view === k} className="inv-subtab" onClick={() => setView(k)}>
          {label}{n ? <span className="dot">{n}</span> : null}
        </button>
      ))}
      <span style={{ flex: 1 }} />
      <button className="inv-btn is-ghost is-sm" onClick={load} disabled={loading}><Icon name="refresh" size={14} /> {loading ? 'Loading…' : 'Refresh'}</button>
    </div>
  );

  return (
    <div className="inv-admin">
      <h2 style={{ fontFamily: "'Poppins', sans-serif", fontSize: 22, fontWeight: 700, margin: '0 0 4px' }}>Investment Management</h2>
      <p style={{ fontSize: 13.5, color: 'var(--gray)', margin: '0 0 18px' }}>Monitor KES investments, reconcile M-PESA payments and process manual withdrawals. Every action here is written to the Audit Log.</p>
      {Tabs}
      {error && <div className="inv-notice is-err" style={{ marginBottom: 16 }}><Icon name="warning" size={18} /><div>{error}</div></div>}
      {flash && <div className={`inv-notice is-${flash.type}`} style={{ marginBottom: 16 }}><Icon name={flash.type === 'ok' ? 'check' : 'warning'} size={18} /><div style={{ flex: 1 }}>{flash.text}</div><button onClick={() => setFlash(null)} style={{ background: 'none', color: 'inherit' }} aria-label="Dismiss"><Icon name="x" size={16} /></button></div>}

      {/* ── Overview ── */}
      {view === 'overview' && (
        <>
          <div className="inv-stats">
            <Stat icon="briefcase" label="Total investments" value={sum.totalInvestments ?? 0} />
            <Stat icon="cash" label="Total invested capital" value={kes(sum.totalInvestedCapital)} />
            <Stat icon="zap" label="Active investments" value={sum.activeInvestments ?? 0} />
            <Stat icon="check" label="Matured investments" value={sum.maturedInvestments ?? 0} />
            <Stat icon="clock" label="Pending payments" value={sum.pendingPayments ?? 0} />
            <Stat icon="smartphone" label="Successful payments" value={sum.successfulPayments ?? 0} />
            <Stat icon="chart" label="Expected investment returns" value={kes(sum.totalExpectedReturns)} />
            <Stat icon="cash" label="Outstanding payout (principal + interest)" value={kes(sum.outstandingPayout)} />
            <Stat icon="warning" label="Withdrawals awaiting approval" value={sum.pendingWithdrawals ?? 0} accent={sum.pendingWithdrawals > 0} />
            <Stat icon="shield" label="Payments flagged for review" value={sum.needsReview ?? 0} accent={sum.needsReview > 0} />
          </div>
          {(sum.pendingWithdrawals > 0 || flaggedCount > 0) && (
            <div className="inv-banner" style={{ background: '#fff', borderColor: 'var(--gray-light)', color: 'var(--black)' }}>
              <Icon name="info" size={18} />
              <div>
                {sum.pendingWithdrawals > 0 && <div><b>{sum.pendingWithdrawals}</b> withdrawal request(s) are waiting for your review. <button className="inv-link-btn" onClick={() => setView('withdrawals')}>Open withdrawals</button></div>}
                {flaggedCount > 0 && <div><b>{flaggedCount}</b> payment(s) were held for manual verification. <button className="inv-link-btn" onClick={() => setView('payments')}>Review payments</button></div>}
              </div>
            </div>
          )}
        </>
      )}

      {/* ── Investment records ── */}
      {view === 'records' && (
        <>
          <div className="inv-toolbar">
            <input className="inv-input" placeholder="Search customer, reference, receipt…" value={q} onChange={e => setQ(e.target.value)} />
            <select className="inv-input" value={invStatus} onChange={e => setInvStatus(e.target.value)}>
              <option value="all">All statuses</option>
              {Object.entries(INV).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}
            </select>
            <span className="spacer" />
            <button className="inv-btn is-ghost is-sm" onClick={exportCsv} disabled={!invRows.length}>Export CSV</button>
          </div>
          <div className="inv-table-wrap"><div className="inv-table-scroll">
            <table className="inv-table">
              <thead><tr><th>Customer</th><th>Package</th><th className="num">Principal</th><th className="num">Rate</th><th className="num">Interest</th><th className="num">Maturity amt</th><th>Payment ref</th><th>M-PESA receipt</th><th>Invested</th><th>Matures</th><th>Status</th></tr></thead>
              <tbody>
                {invRows.length === 0 && <tr><td colSpan={11}><div className="inv-empty" style={{ padding: 28 }}>{loading ? 'Loading…' : 'No investments match.'}</div></td></tr>}
                {invRows.map(i => (
                  <tr key={i.id}>
                    <td data-label="Customer"><div className="inv-cell-main">{i.customerName || i.userId}</div><div className="inv-cell-sub">{i.customerPhone || i.mpesaPhone} · {i.customerEmail}</div></td>
                    <td data-label="Package">{i.package}</td>
                    <td data-label="Principal" className="num">{kes(i.principal)}</td>
                    <td data-label="Rate" className="num">{i.rate}%</td>
                    <td data-label="Interest" className="num">{kes(i.interest)}</td>
                    <td data-label="Maturity amt" className="num"><b>{kes(i.maturityAmount)}</b></td>
                    <td data-label="Payment ref"><span className="inv-ref">{i.reference}</span><div className="inv-cell-sub"><Badge map={PAY} v={i.paymentStatus} /></div></td>
                    <td data-label="M-PESA receipt">{i.mpesaReceipt || '—'}</td>
                    <td data-label="Invested">{fmtDay(i.paymentConfirmedAt || i.createdAt)}</td>
                    <td data-label="Matures">{fmtDay(i.maturityDate)}</td>
                    <td data-label="Status"><Badge map={INV} v={i.status} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div></div>
        </>
      )}

      {/* ── Withdrawals ── */}
      {view === 'withdrawals' && (
        <>
          <div className="inv-banner">
            <Icon name="warning" size={18} />
            <div><b>Approving does not pay the customer.</b> After approving, send the M-PESA payout manually from your own phone or till, then click <b>Mark as paid</b> and enter the real M-PESA receipt. Only then does the customer see “Paid”.</div>
          </div>
          <div className="inv-toolbar">
            <select className="inv-input" value={wdStatus} onChange={e => setWdStatus(e.target.value)}>
              <option value="all">All withdrawals</option>
              {Object.entries(WD).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </div>
          <div className="inv-table-wrap"><div className="inv-table-scroll">
            <table className="inv-table" style={{ minWidth: 1180 }}>
              <thead><tr><th>Customer</th><th>M-PESA number</th><th>Investment</th><th className="num">Principal / interest</th><th className="num">Withdrawal</th><th>Requested</th><th>Status</th><th>Payout receipt</th><th>Actions</th></tr></thead>
              <tbody>
                {wdRows.length === 0 && <tr><td colSpan={9}><div className="inv-empty" style={{ padding: 28 }}>{loading ? 'Loading…' : 'No withdrawal requests.'}</div></td></tr>}
                {wdRows.map(w => (
                  <tr key={w.id}>
                    <td data-label="Customer"><div className="inv-cell-main">{w.customerName || w.userId}</div><div className="inv-cell-sub">{w.customerEmail}</div></td>
                    <td data-label="M-PESA number"><div className="inv-cell-main">{w.payoutPhone}</div>{w.accountPhone && w.accountPhone !== w.payoutPhone && <div className="inv-cell-sub">Account: {w.accountPhone}</div>}</td>
                    <td data-label="Investment"><span className="inv-ref">{w.reference}</span><div className="inv-cell-sub">{w.package} · {w.rate}% · {w.matured ? 'Matured ✓' : <span style={{ color: '#b42318' }}>Not matured</span>}</div></td>
                    <td data-label="Principal / interest" className="num">{kes(w.principal)}<div className="inv-cell-sub">+ {kes(w.interest)}</div></td>
                    <td data-label="Withdrawal" className="num"><b>{kes(w.netAmount)}</b><div className="inv-cell-sub">Fee KES {w.fee}</div></td>
                    <td data-label="Requested">{fmt(w.requestedAt)}</td>
                    <td data-label="Status"><Badge map={WD} v={w.status} />{w.adminNotes && <div className="inv-cell-sub" style={{ maxWidth: 200, whiteSpace: 'normal' }}>{w.adminNotes}</div>}</td>
                    <td data-label="Payout receipt">{w.payoutReceipt ? <><b>{w.payoutReceipt}</b><div className="inv-cell-sub">{fmt(w.paidAt)}</div></> : '—'}</td>
                    <td data-label="Actions" className="inv-td-full">
                      <div className="inv-wd-actions">
                        {w.status === 'pending_admin_approval' && <>
                          <button className="inv-btn is-sm" disabled={!w.matured} title={w.matured ? '' : 'Investment has not matured'} onClick={async () => { const r = await wdAction(w, 'approve'); if (!r.ok) setFlash({ type: 'err', text: r.error }); }}>Approve</button>
                          <button className="inv-btn is-danger is-sm" onClick={() => setModal({ kind: 'reject', item: w, notes: '' })}>Reject</button>
                        </>}
                        {w.status === 'approved' && <>
                          <button className="inv-btn is-ghost is-sm" onClick={async () => { const r = await wdAction(w, 'processing'); if (!r.ok) setFlash({ type: 'err', text: r.error }); }}>Mark processing</button>
                          <button className="inv-btn is-green is-sm" onClick={() => setModal({ kind: 'paid', item: w, receipt: '', notes: '', ack: false })}>Mark as paid</button>
                          <button className="inv-btn is-danger is-sm" onClick={() => setModal({ kind: 'reject', item: w, notes: '' })}>Reject</button>
                        </>}
                        {w.status === 'processing' && <button className="inv-btn is-green is-sm" onClick={() => setModal({ kind: 'paid', item: w, receipt: '', notes: '', ack: false })}>Mark as paid</button>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div></div>
        </>
      )}

      {/* ── Payments to review ── */}
      {view === 'payments' && (
        <>
          <div className="inv-banner">
            <Icon name="info" size={18} />
            <div>Investments activate only from a verified Safaricom callback. Payments listed here are still pending — most are waiting for the customer’s PIN. Ones marked <b>Needs review</b> were held (for example amount mismatch or a missing receipt). Confirm only after checking the receipt on your M-PESA statement.</div>
          </div>
          <div className="inv-table-wrap"><div className="inv-table-scroll">
            <table className="inv-table" style={{ minWidth: 960 }}>
              <thead><tr><th>Customer</th><th>Reference</th><th className="num">Amount</th><th>Phone</th><th>Started</th><th>Note</th><th>Actions</th></tr></thead>
              <tbody>
                {review.length === 0 && <tr><td colSpan={7}><div className="inv-empty" style={{ padding: 28 }}>{loading ? 'Loading…' : 'No pending payments.'}</div></td></tr>}
                {review.map(p => (
                  <tr key={p.id}>
                    <td data-label="Customer"><div className="inv-cell-main">{p.customerName || p.userId}</div></td>
                    <td data-label="Reference"><span className="inv-ref">{p.reference}</span>{p.needsReview && <div className="inv-cell-sub"><span className="inv-badge is-bad">Needs review</span></div>}</td>
                    <td data-label="Amount" className="num"><b>{kes(p.amount)}</b></td>
                    <td data-label="Phone">{p.phone}</td>
                    <td data-label="Started">{fmt(p.createdAt)}</td>
                    <td data-label="Note" style={{ maxWidth: 260, whiteSpace: 'normal' }}>{p.reviewNote || p.resultDesc || '—'}</td>
                    <td data-label="Actions" className="inv-td-full"><div className="inv-wd-actions">
                      <button className="inv-btn is-green is-sm" onClick={() => setModal({ kind: 'confirm', item: p, receipt: '', manual: false })}>Confirm with receipt</button>
                      <button className="inv-btn is-danger is-sm" onClick={() => setModal({ kind: 'cancelPay', item: p })}>Cancel</button>
                    </div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div></div>
        </>
      )}

      {/* ── Modals ── */}
      {modal?.kind === 'reject' && (
        <Modal title="Reject withdrawal" onClose={() => setModal(null)} busy={modal.busy}>
          <p className="inv-card-sub">{modal.item.customerName} · {modal.item.reference} · {kes(modal.item.netAmount)}. The investment returns to “Matured” so the customer can submit a new request.</p>
          <div className="inv-field"><label className="inv-label" htmlFor="rj">Reason (shown to the customer)</label>
            <textarea id="rj" className="inv-input" rows={3} value={modal.notes} onChange={e => setModal(m => ({ ...m, notes: e.target.value }))} placeholder="e.g. Please confirm your M-PESA number" /></div>
          {modal.error && <div className="inv-notice is-err" style={{ marginBottom: 12 }}>{modal.error}</div>}
          <div className="inv-modal-actions">
            <button className="inv-btn is-ghost" onClick={() => setModal(null)} disabled={modal.busy}>Back</button>
            <button className="inv-btn is-danger" onClick={submitModal} disabled={modal.busy || !modal.notes.trim()}>{modal.busy ? 'Rejecting…' : 'Reject withdrawal'}</button>
          </div>
        </Modal>
      )}

      {modal?.kind === 'paid' && (
        <Modal title="Mark withdrawal as paid" onClose={() => setModal(null)} busy={modal.busy}>
          <div className="inv-payout-box">
            <div className="row"><span>Send to</span><span><button className="inv-copy" style={{ color: '#fff' }} onClick={() => copy(modal.item.payoutPhone)}>{modal.item.payoutPhone}</button></span></div>
            <div className="row"><span>Customer</span><span>{modal.item.customerName}</span></div>
            <div className="row"><span>Amount</span><span className="big">{kes(modal.item.netAmount)}</span></div>
          </div>
          <div className="inv-field"><label className="inv-label" htmlFor="pr">M-PESA payout receipt</label>
            <input id="pr" className="inv-input" value={modal.receipt} onChange={e => setModal(m => ({ ...m, receipt: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '') }))} placeholder="e.g. SLK4X9ABCD" maxLength={14} />
            <div className="inv-hint">The receipt from the M-PESA message you received after sending the money.</div></div>
          <div className="inv-field"><label className="inv-label" htmlFor="pn">Notes (optional)</label>
            <input id="pn" className="inv-input" value={modal.notes} onChange={e => setModal(m => ({ ...m, notes: e.target.value }))} /></div>
          <label className="inv-check"><input type="checkbox" checked={modal.ack} onChange={e => setModal(m => ({ ...m, ack: e.target.checked }))} /> I have sent {kes(modal.item.netAmount)} to {modal.item.payoutPhone} and the receipt above is correct.</label>
          {modal.error && <div className="inv-notice is-err" style={{ marginBottom: 12 }}>{modal.error}</div>}
          <div className="inv-modal-actions">
            <button className="inv-btn is-ghost" onClick={() => setModal(null)} disabled={modal.busy}>Back</button>
            <button className="inv-btn is-green" onClick={submitModal} disabled={modal.busy || !modal.ack || modal.receipt.length < 8}>{modal.busy ? 'Saving…' : 'Confirm — mark as paid'}</button>
          </div>
        </Modal>
      )}

      {modal?.kind === 'confirm' && (
        <Modal title="Confirm investment payment" onClose={() => setModal(null)} busy={modal.busy}>
          <div className="inv-modal-summary">
            <div className="inv-preview-row"><span>Reference</span><span>{modal.item.reference}</span></div>
            <div className="inv-preview-row"><span>Customer</span><span>{modal.item.customerName}</span></div>
            <div className="inv-preview-row"><span>Expected amount</span><span>{kes(modal.item.amount)}</span></div>
          </div>
          <div className="inv-field"><label className="inv-label" htmlFor="cr">M-PESA receipt from your statement</label>
            <input id="cr" className="inv-input" value={modal.receipt} onChange={e => setModal(m => ({ ...m, receipt: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '') }))} maxLength={14} />
            <div className="inv-hint">Safaricom is asked to verify the request first. The investment activates and its 3-month term starts now.</div></div>
          {modal.needsManual && (
            <label className="inv-check"><input type="checkbox" checked={modal.manual} onChange={e => setModal(m => ({ ...m, manual: e.target.checked }))} /> Safaricom could not confirm this request, but I have verified this receipt and amount on our M-PESA statement.</label>
          )}
          {modal.error && <div className="inv-notice is-err" style={{ marginBottom: 12 }}>{modal.error}</div>}
          <div className="inv-modal-actions">
            <button className="inv-btn is-ghost" onClick={() => setModal(null)} disabled={modal.busy}>Back</button>
            <button className="inv-btn is-green" onClick={submitModal} disabled={modal.busy || modal.receipt.length < 8 || (modal.needsManual && !modal.manual)}>{modal.busy ? 'Confirming…' : 'Confirm & activate'}</button>
          </div>
        </Modal>
      )}

      {modal?.kind === 'cancelPay' && (
        <Modal title="Cancel pending payment" onClose={() => setModal(null)} busy={modal.busy}>
          <p className="inv-card-sub">Cancel {modal.item.reference} ({kes(modal.item.amount)})? Only do this if the customer did not pay. The customer can then start a new investment.</p>
          {modal.error && <div className="inv-notice is-err" style={{ marginBottom: 12 }}>{modal.error}</div>}
          <div className="inv-modal-actions">
            <button className="inv-btn is-ghost" onClick={() => setModal(null)} disabled={modal.busy}>Back</button>
            <button className="inv-btn is-danger" onClick={submitModal} disabled={modal.busy}>{modal.busy ? 'Cancelling…' : 'Cancel payment'}</button>
          </div>
        </Modal>
      )}
    </div>
  );
}

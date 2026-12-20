// pages/investment.js — customer Investment dashboard (reached from the hamburger menu).
//
// The browser only DISPLAYS state. Package rules come from /api/investments/status,
// every amount is recalculated and validated on the server, and payment / withdrawal
// success is whatever the backend reports — never decided here.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Head from 'next/head';
import FlowShell from '../components/FlowShell';
import Icon from '../components/Icon';
import { FlowSkeleton } from '../components/Skeleton';
import { useUser } from '../lib/useUser';
import { getToken } from '../lib/auth';

// ── helpers ──────────────────────────────────────────────────────────────────
const kes = n => `KES ${Number(n || 0).toLocaleString('en-KE', { maximumFractionDigits: 2 })}`;
const fmtDate = v => (v ? new Date(v).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
const MS_DAY = 24 * 60 * 60 * 1000;

function calc(principal, rate, months) {
  const cents = Math.round((principal * rate * months) / 12);
  return { interest: cents / 100, maturity: Math.round(principal * 100 + cents) / 100 };
}
function addMonths(date, months) {
  const d = new Date(date);
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + months);
  d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
  return d;
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken() || ''}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

const INV_STATUS = {
  pending_payment:      { label: 'Awaiting payment',     cls: 'is-pending' },
  active:               { label: 'Active',               cls: 'is-active' },
  matured:              { label: 'Matured',              cls: 'is-matured' },
  withdrawal_requested: { label: 'Withdrawal requested', cls: 'is-requested' },
  completed:            { label: 'Completed',            cls: 'is-done' },
  cancelled:            { label: 'Cancelled',            cls: 'is-bad' },
};
const WD_STATUS = {
  pending_admin_approval: { label: 'Awaiting approval',  cls: 'is-requested', step: 0 },
  approved:               { label: 'Approved',           cls: 'is-matured',   step: 1 },
  processing:             { label: 'Payout processing',  cls: 'is-matured',   step: 1 },
  paid:                   { label: 'Paid',               cls: 'is-done',      step: 2 },
  rejected:               { label: 'Rejected',           cls: 'is-bad',       step: -1 },
};

function Badge({ map, value }) {
  const s = map[value] || { label: value, cls: 'is-pending' };
  return <span className={`inv-badge ${s.cls}`}>{s.label}</span>;
}

function Notice({ type = 'info', icon, children, onClose }) {
  const icons = { ok: 'check', err: 'warning', info: 'info' };
  return (
    <div className={`inv-notice is-${type}`} role={type === 'err' ? 'alert' : 'status'}>
      <Icon name={icon || icons[type]} size={18} />
      <div style={{ flex: 1, minWidth: 0 }}>{children}</div>
      {onClose && <button onClick={onClose} aria-label="Dismiss" style={{ background: 'none', color: 'inherit', display: 'flex' }}><Icon name="x" size={16} /></button>}
    </div>
  );
}

function Empty({ icon, title, text, action }) {
  return (
    <div className="inv-empty">
      <div className="inv-empty-icon"><Icon name={icon} size={24} /></div>
      <h4>{title}</h4>
      <p>{text}</p>
      {action}
    </div>
  );
}

// ── payment tracker ──────────────────────────────────────────────────────────
function PaymentTracker({ track, onDismiss, onCancel, onRetry }) {
  const pay = track.payment || {};
  const failed = ['failed', 'cancelled'].includes(track.paymentStatus);
  const success = track.paymentStatus === 'successful';
  const review = Boolean(pay.needsReview);
  // 0 sent · 1 PIN · 2 verifying · 3 active — derived purely from backend state.
  // (the prompt is already on the phone once a tracker exists, so we start at step 1)
  const stage = success ? 4 : failed ? 1 : review ? 2 : 1;
  const steps = ['Prompt sent', 'Enter M-PESA PIN', 'Verifying payment', 'Investment active'];

  return (
    <section className="inv-track" aria-live="polite">
      <div className="inv-track-head">
        <h3 className="inv-track-title">
          {success ? 'Payment confirmed — your investment is active'
            : failed ? (track.paymentStatus === 'cancelled' ? 'Payment cancelled' : 'Payment was not completed')
            : review ? 'Payment received — verification in progress'
            : 'Waiting for your M-PESA payment'}
        </h3>
        <span className="inv-ref">{track.reference}</span>
      </div>

      <ol className="inv-steps">
        {steps.map((label, i) => {
          const cls = success ? 'is-done' : failed && i === 1 ? 'is-fail' : i < stage ? 'is-done' : i === stage ? 'is-now' : '';
          return (
            <li key={label} className={`inv-step ${cls}`}>
              <span className="inv-step-bar" />
              {label}
            </li>
          );
        })}
      </ol>

      <div style={{ marginTop: 16 }}>
        {success && (
          <Notice type="ok">
            <b>{kes(track.principal)}</b> in the <b>{track.package}</b> package is now earning. M-PESA receipt <b>{pay.receipt || track.mpesaReceipt}</b>.
            Matures on <b>{fmtDate(track.maturityDate)}</b> at <b>{kes(track.maturityAmount)}</b>.
          </Notice>
        )}
        {failed && <Notice type="err">{pay.message || 'The payment was not completed, so no investment was created. You have not been invested — you can try again.'}</Notice>}
        {!success && !failed && !review && (
          <Notice type="info" icon="smartphone">
            A prompt was sent to your phone. Enter your <b>M-PESA PIN</b> to authorise {track.principal ? <b>{kes(track.principal)}</b> : 'the payment'}. This page updates automatically once Safaricom confirms.
          </Notice>
        )}
        {review && !success && (
          <Notice type="info" icon="clock">
            Safaricom has responded and our team is verifying the payment details. Your investment will activate as soon as that is complete. You do not need to pay again.
          </Notice>
        )}
      </div>

      <div style={{ display: 'flex', gap: 10, marginTop: 16, flexWrap: 'wrap' }}>
        {(success || failed) && <button className="inv-btn is-ghost is-sm" onClick={onDismiss}>Close</button>}
        {failed && <button className="inv-btn is-sm" onClick={onRetry}>Try again</button>}
        {!success && !failed && !review && track.canCancel && <button className="inv-btn is-ghost is-sm" onClick={onCancel}>I didn’t get a prompt — cancel</button>}
      </div>
    </section>
  );
}

// ── page ─────────────────────────────────────────────────────────────────────
export default function InvestmentPage() {
  const { ready } = useUser();

  const [cfg, setCfg] = useState(null);
  const [hist, setHist] = useState({ investments: [], withdrawals: [], summary: {} });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [tab, setTab] = useState('invest');
  const [pkgName, setPkgName] = useState('');
  const [amount, setAmount] = useState('');
  const [phone, setPhone] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);       // { type, text }
  const [track, setTrack] = useState(null);         // live payment tracker
  const [wd, setWd] = useState(null);               // withdrawal modal { inv, phone, busy, error }
  const investRef = useRef(null);

  const loadHistory = useCallback(async () => {
    const r = await api('/api/investments/history');
    if (r.ok) setHist({ investments: r.data.investments || [], withdrawals: r.data.withdrawals || [], summary: r.data.summary || {} });
    return r;
  }, []);

  // Initial load
  useEffect(() => {
    if (!ready) return undefined;
    let alive = true;
    (async () => {
      const [c, h] = await Promise.all([api('/api/investments/status'), loadHistory()]);
      if (!alive) return;
      if (!c.ok || !h.ok) {
        setLoadError(c.data?.error || h.data?.error || 'We could not load your investments. Please refresh the page.');
      } else {
        setCfg(c.data);
        setPhone(c.data.phone || '');
        if (c.data.packages?.length) setPkgName(c.data.packages[0].name);
        // Resume tracking an unpaid investment after a refresh.
        const open = (h.data.investments || []).find(i => i.status === 'pending_payment');
        if (open) setTrack({ reference: open.reference, package: open.package, principal: open.principal, maturityAmount: open.maturityAmount, paymentStatus: 'pending', seenPending: true, createdAt: open.createdAt, canCancel: false });
      }
      setLoading(false);
    })();
    return () => { alive = false; };
  }, [ready, loadHistory]);

  // Poll the backend while a payment is awaiting confirmation.
  const trackRef = track?.reference;
  const trackDone = track && track.paymentStatus !== 'pending';
  useEffect(() => {
    if (!trackRef || trackDone) return undefined;
    let alive = true;
    let timer;
    const tick = async () => {
      const r = await api(`/api/investments/status?reference=${encodeURIComponent(trackRef)}`);
      if (!alive) return;
      if (r.ok && r.data.investment) {
        const inv = r.data.investment;
        setTrack(t => t && t.reference === trackRef ? {
          ...t, ...inv, paymentStatus: inv.paymentStatus, seenPending: true,
          canCancel: Date.now() - new Date(inv.createdAt).getTime() > 2 * 60 * 1000 && !(inv.payment?.needsReview),
        } : t);
        if (inv.paymentStatus !== 'pending') { await loadHistory(); return; }
      }
      timer = setTimeout(tick, 4000);
    };
    timer = setTimeout(tick, 3500);
    return () => { alive = false; clearTimeout(timer); };
  }, [trackRef, trackDone, loadHistory]);

  // ── derived ────────────────────────────────────────────────────────────────
  const packages = cfg?.packages || [];
  const pkg = packages.find(p => p.name === pkgName) || null;
  const numAmount = Number(amount);

  const amountState = useMemo(() => {
    if (!pkg || amount === '') return { valid: false, message: '' };
    if (!Number.isInteger(numAmount)) return { valid: false, message: 'Enter a whole number of shillings.' };
    if (numAmount < pkg.min || numAmount > pkg.max) {
      const fits = packages.find(p => numAmount >= p.min && numAmount <= p.max);
      return { valid: false, message: `${pkg.name} accepts ${kes(pkg.min)} – ${kes(pkg.max)}.`, suggest: fits && fits.name !== pkg.name ? fits : null };
    }
    return { valid: true, message: '' };
  }, [pkg, amount, numAmount, packages]);

  const preview = useMemo(() => {
    if (!pkg || !amountState.valid) return null;
    const { interest, maturity } = calc(numAmount, pkg.rate, pkg.months);
    return { interest, maturity, date: addMonths(new Date(), pkg.months) };
  }, [pkg, amountState.valid, numAmount]);

  const phoneOk = /^(?:\+?254|0)?[71]\d{8}$/.test(phone.replace(/[\s\-()]/g, ''));
  const hasOpenPayment = Boolean(track && track.paymentStatus === 'pending');
  const withdrawable = hist.investments.filter(i => i.canWithdraw);
  const s = hist.summary || {};

  function choosePackage(p, scroll = true) {
    setPkgName(p.name);
    setNotice(null);
    if (!(numAmount >= p.min && numAmount <= p.max)) setAmount(String(p.min));
    setTab('invest');
    if (scroll) requestAnimationFrame(() => investRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }

  async function startInvestment(e) {
    e?.preventDefault();
    if (busy || !preview || !phoneOk) return;
    setBusy(true);
    setNotice(null);
    try {
      const r = await api('/api/investments/create', { method: 'POST', body: { packageName: pkg.name, amount: numAmount, phone } });
      if (r.ok && r.data.success) {
        setTrack({
          reference: r.data.reference, package: r.data.packageName, principal: r.data.amount, maturityAmount: r.data.maturityAmount,
          paymentStatus: 'pending', seenPending: false, createdAt: new Date().toISOString(), canCancel: false,
        });
        setAmount('');
        loadHistory();
        setNotice({ type: 'info', text: r.data.message });
      } else if (r.status === 409 && r.data.pendingExists && r.data.reference) {
        setTrack({ reference: r.data.reference, package: '', principal: 0, paymentStatus: 'pending', seenPending: true, createdAt: new Date().toISOString(), canCancel: false, payment: { needsReview: r.data.needsReview } });
        setNotice({ type: 'info', text: r.data.message });
      } else {
        setNotice({ type: 'err', text: r.data.message || r.data.error || 'We could not start your investment. Please try again.' });
      }
    } catch (_) {
      setNotice({ type: 'err', text: 'Network problem. Please check your connection and try again. If you received an M-PESA prompt, do not pay twice — check the status below first.' });
    } finally {
      setBusy(false);
    }
  }

  async function cancelPending() {
    if (!track) return;
    const r = await api('/api/investments/status', { method: 'POST', body: { action: 'cancel', reference: track.reference } });
    if (r.ok) { await loadHistory(); setTrack(null); setNotice({ type: 'info', text: 'The pending payment was released. You can start a new investment.' }); }
    else setNotice({ type: 'err', text: r.data.error || 'Could not cancel this payment right now.' });
  }

  async function submitWithdrawal() {
    if (!wd || wd.busy) return;
    setWd(w => ({ ...w, busy: true, error: '' }));
    try {
      const r = await api('/api/investments/withdraw', { method: 'POST', body: { investmentId: wd.inv.id, phone: wd.phone } });
      if (r.ok && r.data.success) {
        setWd(null);
        setNotice({ type: 'ok', text: r.data.message });
        await loadHistory();
        setTab('withdrawals');
      } else {
        setWd(w => ({ ...w, busy: false, error: r.data.message || 'Could not submit your request.' }));
        if (r.status === 409) loadHistory();
      }
    } catch (_) {
      setWd(w => ({ ...w, busy: false, error: 'Network problem. Please try again.' }));
    }
  }

  // ── render ─────────────────────────────────────────────────────────────────
  if (!ready || loading) {
    return (
      <FlowShell title="Investments" subtitle="Loading your account…" icon="chart" maxWidth={1120}>
        <FlowSkeleton rows={4} maxWidth={1120} />
      </FlowShell>
    );
  }

  return (
    <FlowShell title="Investments" subtitle="3-month fixed-term investment packages" icon="chart" maxWidth={1120}>
      <Head><title>Investments · GWENO Hub</title></Head>
      <div className="inv-page">
        {loadError && <Notice type="err">{loadError}</Notice>}

        {/* Hero */}
        <section className="inv-hero">
          <div className="inv-hero-text">
            <div className="inv-eyebrow">WAH Investment Programme</div>
            <h2>Put your savings to work in 3 months.</h2>
            <p>Choose a package, pay securely with M-PESA and earn simple interest on your investment. Matured investments are withdrawn to your M-PESA number.</p>
            <div className="inv-chips">
              <span className="inv-chip"><Icon name="smartphone" size={14} /> Pay with M-PESA</span>
              <span className="inv-chip"><Icon name="shield" size={14} /> Verified payments only</span>
              <span className="inv-chip"><Icon name="cash" size={14} /> KES 0 withdrawal fee</span>
            </div>
          </div>
          <div className="inv-hero-figure">
            <div className="num">Up to {Math.max(...packages.map(p => p.rate), 0)}%</div>
            <div className="label">annual interest rate</div>
          </div>
        </section>

        {/* Summary */}
        <section className="inv-stats" aria-label="Investment summary">
          <div className="inv-stat"><div className="inv-stat-icon"><Icon name="briefcase" size={20} /></div><div><div className="inv-stat-num">{kes(s.totalInvested)}</div><div className="inv-stat-label">Total invested</div></div></div>
          <div className="inv-stat"><div className="inv-stat-icon"><Icon name="zap" size={20} /></div><div><div className="inv-stat-num">{s.activeCount || 0}</div><div className="inv-stat-label">Active investments</div></div></div>
          <div className="inv-stat"><div className="inv-stat-icon"><Icon name="chart" size={20} /></div><div><div className="inv-stat-num">{kes(s.expectedInterest)}</div><div className="inv-stat-label">Expected interest</div></div></div>
          <div className={`inv-stat${s.withdrawableCount ? ' is-accent' : ''}`}><div className="inv-stat-icon"><Icon name="cash" size={20} /></div><div><div className="inv-stat-num">{kes(s.withdrawableAmount)}</div><div className="inv-stat-label">Ready to withdraw</div></div></div>
        </section>

        {notice && <Notice type={notice.type} onClose={() => setNotice(null)}>{notice.text}</Notice>}
        {track && (
          <PaymentTracker
            track={track}
            onDismiss={() => setTrack(null)}
            onCancel={cancelPending}
            onRetry={() => { setTrack(null); setTab('invest'); }}
          />
        )}

        {/* Tabs */}
        <div className="inv-tabs" role="tablist" aria-label="Investment sections">
          {[
            ['invest', 'Invest', null],
            ['investments', 'My Investments', hist.investments.length || null],
            ['withdrawals', 'My Withdrawals', hist.withdrawals.length || null],
          ].map(([key, label, count]) => (
            <button key={key} role="tab" aria-selected={tab === key} className="inv-tab" onClick={() => setTab(key)}>
              {label}{count ? <span className="inv-tab-count">{count}</span> : null}
            </button>
          ))}
        </div>

        {/* ── Invest tab ── */}
        {tab === 'invest' && (
          <>
            <section>
              <div className="inv-section-head">
                <div>
                  <h3 className="inv-section-title">Investment packages</h3>
                  <p className="inv-section-sub">Every package runs for {cfg?.durationMonths || 3} months. Higher amounts unlock higher annual rates.</p>
                </div>
              </div>
              <div className="inv-packages" role="radiogroup" aria-label="Investment package">
                {packages.map(p => {
                  const ex = calc(p.min, p.rate, p.months);
                  const selected = p.name === pkgName;
                  return (
                    <div key={p.name} role="radio" aria-checked={selected} tabIndex={0} className={`inv-pkg${selected ? ' is-selected' : ''}`}
                      onClick={() => choosePackage(p)}
                      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choosePackage(p); } }}>
                      {p.rate === Math.max(...packages.map(x => x.rate)) && <span className="inv-pkg-tag">Highest rate</span>}
                      <span className="inv-pkg-name">{p.name}</span>
                      <span>
                        <span className="inv-pkg-rate" style={{ display: 'block' }}>{p.rate}<small>%</small></span>
                      </span>
                      <span className="inv-pkg-rate-label">per annum</span>
                      <ul className="inv-pkg-list">
                        <li><span>Minimum</span><span>{kes(p.min)}</span></li>
                        <li><span>Maximum</span><span>{kes(p.max)}</span></li>
                        <li><span>Duration</span><span>{p.months} months</span></li>
                        <li><span>Example</span><span>{kes(p.min)} → {kes(ex.maturity)}</span></li>
                      </ul>
                      <span className="inv-pkg-cta">{selected ? 'Selected' : 'Select package'} <Icon name={selected ? 'check' : 'arrowRight'} size={15} /></span>
                    </div>
                  );
                })}
              </div>
            </section>

            <section ref={investRef} className="inv-invest-grid" style={{ scrollMarginTop: 16 }}>
              <form className="inv-card" onSubmit={startInvestment} noValidate>
                <h3 className="inv-card-title">Invest with M-PESA</h3>
                <p className="inv-card-sub">Enter your amount and confirm the M-PESA prompt on your phone. Your investment starts only after Safaricom confirms the payment.</p>

                <div className="inv-field">
                  <label className="inv-label" htmlFor="inv-pkg">Package</label>
                  <select id="inv-pkg" className="inv-input" value={pkgName} onChange={e => { const p = packages.find(x => x.name === e.target.value); if (p) choosePackage(p, false); }}>
                    {packages.map(p => <option key={p.name} value={p.name}>{p.name} — {p.rate}% p.a. ({kes(p.min)} to {kes(p.max)})</option>)}
                  </select>
                </div>

                <div className="inv-field">
                  <label className="inv-label" htmlFor="inv-amount">Amount to invest</label>
                  <div className="inv-input-wrap">
                    <span className="inv-input-prefix">KES</span>
                    <input id="inv-amount" className={`inv-input has-prefix${amount !== '' && !amountState.valid ? ' is-error' : ''}`} inputMode="numeric" type="number"
                      min={pkg?.min} max={pkg?.max} step="1" placeholder={pkg ? String(pkg.min) : ''} value={amount}
                      onChange={e => setAmount(e.target.value.replace(/[^\d]/g, ''))} aria-describedby="inv-amount-hint" />
                  </div>
                  <div id="inv-amount-hint" className={`inv-hint${amount !== '' && !amountState.valid ? ' is-error' : ''}`}>
                    {amountState.message || (pkg ? `${pkg.name}: ${kes(pkg.min)} – ${kes(pkg.max)}` : '')}
                    {amountState.suggest && <> {' '}<button type="button" className="inv-link-btn" onClick={() => choosePackage(amountState.suggest, false)}>Switch to {amountState.suggest.name}</button></>}
                  </div>
                  {pkg && (
                    <div className="inv-quick">
                      {[pkg.min, Math.round((pkg.min + pkg.max) / 2 / 500) * 500, pkg.max].filter((v, i, a) => a.indexOf(v) === i).map(v => (
                        <button type="button" key={v} onClick={() => setAmount(String(v))}>{kes(v)}</button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="inv-field">
                  <label className="inv-label" htmlFor="inv-phone">M-PESA number</label>
                  <input id="inv-phone" className={`inv-input${phone && !phoneOk ? ' is-error' : ''}`} type="tel" inputMode="tel" autoComplete="tel" placeholder="07XX XXX XXX" value={phone} onChange={e => setPhone(e.target.value)} />
                  <div className={`inv-hint${phone && !phoneOk ? ' is-error' : ''}`}>{phone && !phoneOk ? 'Enter a valid Safaricom number (07XX… or 2547XX…).' : 'The payment prompt is sent to this number. It defaults to your registered number.'}</div>
                </div>

                <button type="submit" className="inv-btn-pay" disabled={busy || hasOpenPayment || !preview || !phoneOk || !cfg?.mpesaConfigured}>
                  {busy ? <><span className="inv-spin" /> Sending M-PESA prompt…</> : <><Icon name="smartphone" size={18} /> {preview ? `Pay ${kes(numAmount)} with M-PESA` : 'Pay with M-PESA'}</>}
                </button>
                {!cfg?.mpesaConfigured && <div className="inv-hint is-error" style={{ marginTop: 10 }}>M-PESA payments are not available right now. Please try again later.</div>}
                {hasOpenPayment && <div className="inv-hint" style={{ marginTop: 10 }}>You have a payment awaiting confirmation above. Finish or cancel it before starting another.</div>}
              </form>

              <aside className="inv-card" aria-label="Return calculator">
                <h3 className="inv-card-title">Your return</h3>
                <p className="inv-card-sub">Simple interest on your principal for the full 3-month term. Final figures are calculated by our server when you pay.</p>
                {preview ? (
                  <>
                    <div className="inv-preview">
                      <div className="inv-preview-row"><span>Package</span><span>{pkg.name} · {pkg.rate}% p.a.</span></div>
                      <div className="inv-preview-row"><span>Principal</span><span>{kes(numAmount)}</span></div>
                      <div className="inv-preview-row"><span>Expected interest</span><span>+ {kes(preview.interest)}</span></div>
                      <div className="inv-preview-row"><span>Maturity period</span><span>{pkg.months} months</span></div>
                      <div className="inv-preview-row"><span>Estimated maturity date</span><span>{fmtDate(preview.date)}</span></div>
                      <div className="inv-preview-row"><span>Withdrawal fee</span><span>KES 0</span></div>
                    </div>
                    <div className="inv-preview-total">
                      <div><div className="label">Total at maturity</div></div>
                      <div className="num">{kes(preview.maturity)}</div>
                    </div>
                    <p className="inv-fineprint" style={{ marginTop: 12 }}>Your maturity date is counted from the moment your M-PESA payment is confirmed.</p>
                  </>
                ) : (
                  <div className="inv-preview-empty"><Icon name="chart" size={28} /><div style={{ marginTop: 10 }}>Choose a package and enter an amount to preview your interest and maturity amount.</div></div>
                )}
              </aside>
            </section>

            <section>
              <div className="inv-section-head"><h3 className="inv-section-title">How it works</h3></div>
              <div className="inv-how">
                {[
                  ['Choose a package', 'Pick the package that matches your amount, from KES 2,000 up to KES 30,000.'],
                  ['Pay with M-PESA', 'Approve the STK prompt with your PIN. Only a verified payment activates your investment.'],
                  ['Earn for 3 months', 'Interest is simple interest on your principal, with the maturity date shown on your dashboard.'],
                  ['Withdraw at maturity', 'Request a withdrawal once matured. Our team reviews it and pays your M-PESA number manually — KES 0 fee.'],
                ].map(([t, d], i) => (
                  <div className="inv-how-step" key={t}><div className="inv-how-num">{i + 1}</div><h4>{t}</h4><p>{d}</p></div>
                ))}
              </div>
            </section>
          </>
        )}

        {/* ── My investments ── */}
        {tab === 'investments' && (
          <section>
            <div className="inv-section-head">
              <div><h3 className="inv-section-title">My investments</h3><p className="inv-section-sub">Statuses are updated by our system after Safaricom confirms each payment.</p></div>
              {withdrawable.length > 0 && <span className="inv-badge is-matured">{withdrawable.length} ready to withdraw</span>}
            </div>
            <div className="inv-table-wrap">
              {hist.investments.length === 0 ? (
                <Empty icon="briefcase" title="No investments yet" text="Your investments will appear here after you pay with M-PESA."
                  action={<button className="inv-btn" onClick={() => setTab('invest')}>Start investing</button>} />
              ) : (
                <div className="inv-table-scroll">
                  <table className="inv-table">
                    <thead><tr>
                      <th>Reference</th><th>Package</th><th className="num">Invested</th><th className="num">Expected return</th><th className="num">Maturity amount</th>
                      <th>Invested on</th><th>Matures</th><th>Status</th><th />
                    </tr></thead>
                    <tbody>
                      {hist.investments.map(i => {
                        const start = i.paymentConfirmedAt ? new Date(i.paymentConfirmedAt).getTime() : null;
                        const end = i.maturityDate ? new Date(i.maturityDate).getTime() : null;
                        const pct = start && end ? Math.max(0, Math.min(100, ((Date.now() - start) / (end - start)) * 100)) : 0;
                        const daysLeft = end ? Math.ceil((end - Date.now()) / MS_DAY) : null;
                        return (
                          <tr key={i.id}>
                            <td data-label="Reference"><div className="inv-cell-main">{i.reference}</div>{i.mpesaReceipt && <div className="inv-cell-sub">M-PESA {i.mpesaReceipt}</div>}</td>
                            <td data-label="Package"><div className="inv-cell-main">{i.package}</div><div className="inv-cell-sub">{i.rate}% p.a. · {i.durationMonths} months</div></td>
                            <td data-label="Invested" className="num">{kes(i.principal)}</td>
                            <td data-label="Expected return" className="num">+ {kes(i.interest)}</td>
                            <td data-label="Maturity amount" className="num"><b>{kes(i.maturityAmount)}</b></td>
                            <td data-label="Invested on">{i.paymentConfirmedAt ? fmtDate(i.paymentConfirmedAt) : fmtDate(i.createdAt)}</td>
                            <td data-label="Matures">
                              {i.maturityDate ? fmtDate(i.maturityDate) : '—'}
                              {i.status === 'active' && daysLeft > 0 && (<><div className="inv-cell-sub">{daysLeft} day{daysLeft === 1 ? '' : 's'} left</div><div className="inv-progress"><i style={{ width: `${pct}%` }} /></div></>)}
                            </td>
                            <td data-label="Status"><Badge map={INV_STATUS} value={i.status} /></td>
                            <td data-label="">
                              {i.canWithdraw && <button className="inv-btn is-green is-sm" onClick={() => setWd({ inv: i, phone: cfg?.phone || '', busy: false, error: '' })}>Withdraw</button>}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>
        )}

        {/* ── My withdrawals ── */}
        {tab === 'withdrawals' && (
          <section>
            <div className="inv-section-head">
              <div><h3 className="inv-section-title">My withdrawals</h3><p className="inv-section-sub">Withdrawals are reviewed and paid manually by our team. “Paid” appears only after the payout is sent and its M-PESA receipt is recorded.</p></div>
            </div>
            <div className="inv-table-wrap">
              {hist.withdrawals.length === 0 ? (
                <Empty icon="cash" title="No withdrawals yet" text={withdrawable.length ? 'You have matured investments ready to withdraw.' : 'Once an investment matures you can request a withdrawal here.'}
                  action={withdrawable.length ? <button className="inv-btn" onClick={() => setTab('investments')}>View investments</button> : null} />
              ) : (
                <div className="inv-table-scroll">
                  <table className="inv-table" style={{ minWidth: 860 }}>
                    <thead><tr><th>Investment</th><th className="num">Amount</th><th>Requested</th><th>Progress</th><th>Status</th><th>Payout confirmation</th></tr></thead>
                    <tbody>
                      {hist.withdrawals.map(w => {
                        const st = WD_STATUS[w.status] || { step: 0 };
                        return (
                          <tr key={w.id}>
                            <td data-label="Investment"><div className="inv-cell-main">{w.reference || '—'}</div><div className="inv-cell-sub">To {w.phone}</div></td>
                            <td data-label="Amount" className="num"><b>{kes(w.netAmount)}</b><div className="inv-cell-sub">Fee: KES {w.fee}</div></td>
                            <td data-label="Requested">{fmtDate(w.requestedAt)}</td>
                            <td data-label="Progress">
                              {w.status === 'rejected' ? <span className="inv-cell-sub">Not approved</span> : (
                                <div className="inv-timeline">
                                  <span className="on">Requested</span><i className={st.step >= 1 ? 'on' : ''} />
                                  <span className={st.step >= 1 ? 'on' : ''}>Approved</span><i className={st.step >= 2 ? 'on' : ''} />
                                  <span className={st.step >= 2 ? 'on' : ''}>Paid</span>
                                </div>
                              )}
                            </td>
                            <td data-label="Status"><Badge map={WD_STATUS} value={w.status} /></td>
                            <td data-label="Payout confirmation">
                              {w.status === 'paid' ? <><div className="inv-cell-main">M-PESA {w.payoutReceipt}</div><div className="inv-cell-sub">{fmtDate(w.paidAt)}</div></>
                                : w.status === 'rejected' ? <span className="inv-cell-sub">{w.adminNotes || 'Contact support for details.'}</span>
                                : <span className="inv-cell-sub">{w.status === 'pending_admin_approval' ? 'Awaiting administrator review' : 'Manual payout pending'}</span>}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>
        )}

        <p className="inv-fineprint">Investing involves committing your money for the full term. Interest is calculated as simple interest on your principal for 3 months at your package’s annual rate. All amounts are in Kenyan Shillings (KES). Withdrawals are available only after maturity and are processed manually by an administrator.</p>
      </div>

      {/* Withdrawal modal */}
      {wd && (
        <div className="modal-overlay" role="dialog" aria-modal="true" aria-label="Request withdrawal" onClick={e => { if (e.target === e.currentTarget && !wd.busy) setWd(null); }}>
          <div className="modal-card" style={{ maxWidth: 460 }}>
            <div className="modal-header">
              <div className="modal-title">Request withdrawal</div>
              <button className="modal-close" onClick={() => !wd.busy && setWd(null)} aria-label="Close">×</button>
            </div>
            <div className="inv-modal-body">
              <div className="inv-modal-summary">
                <div className="inv-preview-row"><span>Investment</span><span>{wd.inv.reference}</span></div>
                <div className="inv-preview-row"><span>Principal</span><span>{kes(wd.inv.principal)}</span></div>
                <div className="inv-preview-row"><span>Interest</span><span>+ {kes(wd.inv.interest)}</span></div>
                <div className="inv-preview-row"><span>Withdrawal fee</span><span>KES 0</span></div>
                <div className="inv-preview-row"><span><b>You receive</b></span><span><b>{kes(wd.inv.maturityAmount)}</b></span></div>
              </div>
              <div className="inv-field">
                <label className="inv-label" htmlFor="wd-phone">M-PESA number for payout</label>
                <input id="wd-phone" className="inv-input" type="tel" inputMode="tel" placeholder="07XX XXX XXX" value={wd.phone} onChange={e => setWd(w => ({ ...w, phone: e.target.value }))} />
                <div className="inv-hint">Leave as is to use your investment number.</div>
              </div>
              <Notice type="info">An administrator will review your request and send the payout to this number manually. It is not paid instantly, and the status here changes to “Paid” only after the payout is confirmed.</Notice>
              {wd.error && <div style={{ marginTop: 12 }}><Notice type="err">{wd.error}</Notice></div>}
              <div className="inv-modal-actions" style={{ marginTop: 16 }}>
                <button className="inv-btn is-ghost" onClick={() => setWd(null)} disabled={wd.busy}>Cancel</button>
                <button className="inv-btn is-green" onClick={submitWithdrawal} disabled={wd.busy}>{wd.busy ? <><span className="inv-spin" /> Submitting…</> : 'Submit request'}</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </FlowShell>
  );
}

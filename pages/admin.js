import Link from 'next/link';
import { useState, useEffect } from 'react';

const ONE_MONTH_MS = 30 * 24 * 60 * 60 * 1000;

const BROADCAST_DEFAULT_SUBJECT = 'Welcome to Gweno Hub';
const BROADCAST_DEFAULT_BODY = `Dear Client,
Welcome to Gweno Hub! We are delighted to have you as part of our community.

We have been working hard to improve our services and address your concerns. We are pleased to introduce a few simple steps that will make it easier for you to manage your Activation Fee and Premium Fee at your convenience.

We also encourage you to carefully complete the available tasks and assessments, as they provide genuine earning opportunities that can help you cover your activation and premium fees.

For your security, we kindly ask you to withdraw your earnings promptly. In line with our policies, Gweno Hub does not hold clients' funds. We operate as a secure bridge between clients and service providers, not as a bank.

Our mission is to create opportunities, empower our community, and give back to society through a reliable and transparent platform.

Thank you for choosing Gweno Hub. We look forward to supporting your success.`;

async function dbProxy(op, params = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const r = await fetch('/api/db', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op, ...params }),
      signal: controller.signal,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok && !data.error) data.error = `Request failed (${r.status}).`;
    return data;
  } catch (err) {
    if (err?.name === 'AbortError') throw new Error('The server took too long to respond. Please try again.');
    throw new Error('Could not connect to the server. Check your connection and try again.');
  } finally {
    clearTimeout(timer);
  }
}

// Sends the "Task Submission Returned for Corrections" email to one user.
async function sendCorrectionEmail({ secret, taskName, userName, userEmail, userId, reason }) {
  try {
    const r = await fetch('/api/correction-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ adminSecret: secret, taskName, userName, userEmail, userId, reason }),
    });
    return r.json();
  } catch (e) {
    return { success: false, message: 'Network error sending email.' };
  }
}

function fmtDate(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' });
}

function daysLeft(paidAt) {
  if (!paidAt) return null;
  const left = Math.ceil((paidAt + ONE_MONTH_MS - Date.now()) / (1000 * 60 * 60 * 24));
  return left > 0 ? left : 0;
}

const STATUS_COLORS = {
  pending:    { bg: '#f3f4f6', color: '#374151' },
  approved:   { bg: '#e5e7eb', color: '#1f2937' },
  declined:   { bg: '#e5e7eb', color: '#1f2937' },
  processing: { bg: '#e5e7eb', color: '#1f2937' },
  paid:       { bg: '#111827', color: '#ffffff' },
};

// Flat monochrome icons for the account Hold / Release control.
function HoldIcon({ size = 14 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ verticalAlign: 'middle', flexShrink: 0 }}>
      <rect x="6" y="4" width="4" height="16" rx="1" /><rect x="14" y="4" width="4" height="16" rx="1" />
    </svg>
  );
}
function ReleaseIcon({ size = 14 }) {   // play glyph = resume / release
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ verticalAlign: 'middle', flexShrink: 0 }}>
      <polygon points="6 3 20 12 6 21 6 3" />
    </svg>
  );
}

// ─── Hold Confirmation Modal ──────────────────────────────────────────────────
// Places an account on hold (or releases it) with a reason shown to the client.
function SuspendModal({ modal, reason, setReason, onConfirm, onCancel }) {
  if (!modal) return null;
  const isHolding = modal.action === 'suspend';
  return (
    <div className="admin-modal-overlay" style={styles.modalOverlay}>
      <div className="admin-modal-card" style={styles.modalCard}>
        <div style={{ background: '#111827', borderRadius: '12px 12px 0 0', padding: '20px 24px', color: '#fff' }}>
          <div style={{ fontFamily: 'Poppins, sans-serif', fontWeight: 700, fontSize: 17, display: 'flex', alignItems: 'center', gap: 8 }}>
            {isHolding ? <><HoldIcon size={17} /> Hold Account</> : <><ReleaseIcon size={17} /> Release Account</>}
          </div>
          <div style={{ fontSize: 13, opacity: 0.85, marginTop: 4 }}>
            {modal.user.fullName}, {modal.user.email}
          </div>
        </div>
        <div style={{ padding: 24 }}>
          {isHolding ? (
            <>
              <p style={{ fontSize: 14, color: '#374151', marginBottom: 14 }}>
                This places the account on hold. The client can still sign in, view their balance, and request a withdrawal, but earning activities remain paused until the hold is released.
              </p>
              <label style={{ fontSize: 13, fontWeight: 600, color: '#374151', display: 'block', marginBottom: 6 }}>
                Reason for hold (shown to client)
              </label>
              <textarea
                style={{ ...styles.input, marginBottom: 0, minHeight: 72, resize: 'vertical', fontFamily: 'inherit' }}
                placeholder="e.g. Verification pending, or violation of terms of service"
                value={reason}
                onChange={e => setReason(e.target.value)}
                autoFocus
              />
            </>
          ) : (
            <p style={{ fontSize: 14, color: '#374151' }}>
              This will release the hold and restore full access to <strong>{modal.user.fullName}</strong>&apos;s account immediately.
            </p>
          )}
          <div className="admin-action-row" style={{ display: 'flex', gap: 10, marginTop: 20 }}>
            <button style={{ ...styles.btn, background: '#111827', flex: 1, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 8 }} onClick={onConfirm}>
              {isHolding ? <><HoldIcon size={15} /> Place on Hold</> : <><ReleaseIcon size={15} /> Release</>}
            </button>
            <button style={{ ...styles.btn, background: '#64748B', flex: 1 }} onClick={onCancel}>Cancel</button>
          </div>
        </div>
      </div>
    </div>
  );
}


// ─── Individual Client Email Modal ────────────────────────────────────────────
function SendEmailModal({ modal, secret, onClose }) {
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState(null);

  useEffect(() => {
    if (modal) {
      setSubject('');
      setBody('');
      setResult(null);
    }
  }, [modal]);

  if (!modal) return null;

  async function sendEmail(e) {
    e.preventDefault();
    if (!subject.trim() || !body.trim()) {
      setResult({ ok: false, text: 'Subject and message cannot be empty.' });
      return;
    }

    setSending(true);
    setResult(null);

    try {
      const r = await fetch('/api/admin/send-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          adminSecret: secret,
          to: modal.user.email,
          name: modal.user.fullName || '',
          subject: subject.trim(),
          body: body.trim(),
        }),
      });

      const data = await r.json();
      if (data.success) {
        setResult({ ok: true, text: data.message || `Gmail SMTP accepted the email request for ${modal.user.email}. Check the deployment logs if delivery fails.` });
        setTimeout(() => onClose(), 1200);
      } else {
        setResult({ ok: false, text: data.message || data.error || 'Failed to send email.' });
      }
    } catch (err) {
      setResult({ ok: false, text: err.message || 'Network error.' });
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="admin-modal-overlay" style={styles.modalOverlay}>
      <div className="admin-modal-card" style={{ ...styles.modalCard, maxWidth: 560 }}>
        <div style={{ background: '#111827', borderRadius: '12px 12px 0 0', padding: '20px 24px', color: '#fff' }}>
          <div style={{ fontFamily: 'Poppins, sans-serif', fontWeight: 700, fontSize: 17 }}>
            ✉️ Email Client
          </div>
          <div style={{ fontSize: 13, opacity: 0.85, marginTop: 5 }}>
            {modal.user.fullName || 'Client'} · {modal.user.email}
          </div>
        </div>

        <form onSubmit={sendEmail} style={{ padding: 24 }}>
          <label style={styles.fieldLabel}>Recipient</label>
          <input
            style={{ ...styles.input, background: '#F1F5F9' }}
            value={modal.user.email || ''}
            readOnly
          />

          <label style={styles.fieldLabel}>Subject</label>
          <input
            style={styles.input}
            value={subject}
            onChange={e => setSubject(e.target.value)}
            placeholder="Email subject"
            autoFocus
          />

          <label style={styles.fieldLabel}>Message</label>
          <textarea
            style={{ ...styles.input, minHeight: 220, resize: 'vertical', fontFamily: 'Manrope, sans-serif', lineHeight: 1.6 }}
            value={body}
            onChange={e => setBody(e.target.value)}
            placeholder="Write your message to this client..."
          />

          {result && (
            <p style={{ margin: '10px 0 0', fontSize: 13, fontWeight: 600, color: result.ok ? '#166534' : '#b91c1c' }}>
              {result.text}
            </p>
          )}

          <div className="admin-action-row" style={{ display: 'flex', gap: 10, marginTop: 18 }}>
            <button
              type="submit"
              style={{ ...styles.btn, flex: 1 }}
              disabled={sending || !!result?.ok}
            >
              {sending ? 'Sending…' : '✉️ Send Email'}
            </button>
            <button
              type="button"
              style={{ ...styles.btn, background: '#64748B', flex: 1 }}
              disabled={sending}
              onClick={onClose}
            >
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ─── Users Table ──────────────────────────────────────────────────────────────
function UsersTab({ users, secret, onRefresh }) {
  const [search,       setSearch]       = useState('');
  const [edits,        setEdits]        = useState({});
  const [saving,       setSaving]       = useState({});
  const [msg,          setMsg]          = useState({});
  const [suspendModal, setSuspendModal] = useState(null);
  const [suspendReason, setSuspendReason] = useState('');
  const [emailModal, setEmailModal] = useState(null);
  const [selectedUserIds, setSelectedUserIds] = useState([]);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [holdDays, setHoldDays] = useState('30');
  const [holdPreviewUsers, setHoldPreviewUsers] = useState([]);
  const [holdSelectedIds, setHoldSelectedIds] = useState([]);
  const [holdReason, setHoldReason] = useState('Your account has been placed on hold because approved task earnings have remained unwithdrawn beyond the selected period. You may still sign in, view your balance, and request a withdrawal. Earning activities are paused until the hold is released.');
  const [holdBusy, setHoldBusy] = useState(false);
  const [holdResult, setHoldResult] = useState('');

  function setEdit(uid, field, val) {
    setEdits(prev => ({ ...prev, [uid]: { ...(prev[uid] || {}), [field]: val } }));
  }
  function getEdit(uid, field, fallback) {
    const e = edits[uid];
    return e && field in e ? e[field] : fallback;
  }

  async function saveUser(user) {
    const e = edits[user.id] || {};
    const balance     = e.balance     !== undefined ? Number(e.balance)     : user.balance;
    const premium     = e.premium     !== undefined ? e.premium             : user.premium;
    const premiumDays = e.premiumDays !== undefined ? Number(e.premiumDays) : null;

    const params = {
      adminSecret: secret,
      userId:      user.id,
      balance,
      premium,
      fullName: getEdit(user.id, 'fullName', user.fullName),
      email:    getEdit(user.id, 'email',    user.email),
      phone:    getEdit(user.id, 'phone',    user.phone || ''),
      mpesaFeesPaid: Number(getEdit(user.id, 'mpesaFeesPaid', user.mpesaFeesPaid ?? 0)),
    };

    // Only send a password when the admin actually typed a new one (write-only
    // reset; stored hashes are never fetched or displayed).
    const newPassword = getEdit(user.id, 'password', '').trim();
    if (newPassword) params.password = newPassword;

    if (premiumDays !== null && premium) {
      params.premiumPaidAt = Date.now() - (ONE_MONTH_MS - premiumDays * 24 * 60 * 60 * 1000);
    } else if (!premium) {
      params.premiumPaidAt = null;
    }

    const actEdit = e.activatedDays;
    if (actEdit !== undefined) {
      if (Number(actEdit) <= 0) params.clearActivation = true;
      else params.activatedAt = Date.now() - (ONE_MONTH_MS - Number(actEdit) * 24 * 60 * 60 * 1000);
    }

    setSaving(prev => ({ ...prev, [user.id]: true }));
    const res = await dbProxy('adminUpdateUser', params);
    setSaving(prev => ({ ...prev, [user.id]: false }));

    if (res.success) {
      setMsg(prev => ({ ...prev, [user.id]: { type: 'ok', text: 'Saved!' } }));
      setEdits(prev => { const n = { ...prev }; delete n[user.id]; return n; });
      await onRefresh();
    } else {
      setMsg(prev => ({ ...prev, [user.id]: { type: 'err', text: res.error || 'Failed.' } }));
    }
    setTimeout(() => setMsg(prev => { const n = { ...prev }; delete n[user.id]; return n; }), 3000);
  }

  async function confirmSuspend() {
    const { user, action } = suspendModal;
    setSuspendModal(null);
    setSaving(prev => ({ ...prev, [user.id]: true }));
    const res = await dbProxy('adminUpdateUser', {
      adminSecret:   secret,
      userId:        user.id,
      suspended:     action === 'suspend',
      suspendReason: action === 'suspend' ? suspendReason : '',
    });
    setSaving(prev => ({ ...prev, [user.id]: false }));
    setSuspendReason('');
    if (res.success) {
      setMsg(prev => ({ ...prev, [user.id]: { type: 'ok', text: action === 'suspend' ? 'Account on hold!' : 'Hold released!' } }));
      await onRefresh();
    } else {
      setMsg(prev => ({ ...prev, [user.id]: { type: 'err', text: res.error || 'Failed.' } }));
    }
    setTimeout(() => setMsg(prev => { const n = { ...prev }; delete n[user.id]; return n; }), 3000);
  }

  async function deleteUser(user) {
    if (!confirm(`Permanently delete ${user.fullName || user.email || 'this account'} from the database?\n\nThis removes the account entirely and cannot be undone.`)) return;
    setSaving(prev => ({ ...prev, [user.id]: true }));
    const res = await dbProxy('adminDeleteUser', { adminSecret: secret, userId: user.id });
    setSaving(prev => ({ ...prev, [user.id]: false }));
    if (res.success) {
      await onRefresh();
    } else {
      setMsg(prev => ({ ...prev, [user.id]: { type: 'err', text: res.error || 'Delete failed.' } }));
      setTimeout(() => setMsg(prev => { const n = { ...prev }; delete n[user.id]; return n; }), 3000);
    }
  }

  function toggleUserSelected(userId) {
    setSelectedUserIds(prev => prev.includes(userId) ? prev.filter(id => id !== userId) : [...prev, userId]);
  }

  function toggleAllFiltered() {
    const ids = filtered.map(user => user.id);
    const allSelected = ids.length > 0 && ids.every(id => selectedUserIds.includes(id));
    setSelectedUserIds(prev => allSelected ? prev.filter(id => !ids.includes(id)) : [...new Set([...prev, ...ids])]);
  }

  async function deleteSelectedUsers() {
    const ids = selectedUserIds.filter(id => users.some(user => user.id === id));
    if (!ids.length) return;
    if (!confirm(`Permanently delete ${ids.length} selected account(s)?\\n\\nThis cannot be undone.`)) return;
    setBulkDeleting(true);
    try {
      const res = await dbProxy('adminDeleteUsersById', { adminSecret: secret, userIds: ids });
      if (res.success) {
        setSelectedUserIds([]);
        alert(`Deleted ${res.deleted || 0} account(s).`);
        await onRefresh();
      } else {
        alert(res.error || 'Could not delete the selected accounts.');
      }
    } catch (err) {
      alert(err?.message || 'Could not delete the selected accounts.');
    } finally {
      setBulkDeleting(false);
    }
  }

  const filtered = users.filter(u => {
    const q = search.toLowerCase();
    return !q || u.fullName?.toLowerCase().includes(q) || u.email?.toLowerCase().includes(q) || u.phone?.includes(q);
  });

  async function previewBalanceAge() {
    setHoldBusy(true); setHoldResult('');
    try {
      const r = await fetch('/api/admin/bulk-hold', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ adminSecret: secret, action: 'preview', days: Number(holdDays) }) });
      const data = await r.json();
      if (!r.ok || !data.success) throw new Error(data.error || 'Could not find matching accounts.');
      setHoldPreviewUsers(data.users || []);
      setHoldSelectedIds((data.users || []).map(u => u.id));
      setHoldResult(`${(data.users || []).length} account(s) match the selected age threshold.`);
    } catch (e) { setHoldResult(e.message || 'Could not find matching accounts.'); }
    finally { setHoldBusy(false); }
  }

  async function applyBulkHold() {
    if (!holdSelectedIds.length) { setHoldResult('Select at least one client.'); return; }
    if (!holdReason.trim()) { setHoldResult('Enter a reason for the hold.'); return; }
    if (!confirm(`Place ${holdSelectedIds.length} selected account(s) on hold and email the reason to each client?`)) return;
    setHoldBusy(true); setHoldResult('');
    try {
      const r = await fetch('/api/admin/bulk-hold', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ adminSecret: secret, action: 'hold', days: Number(holdDays), userIds: holdSelectedIds, reason: holdReason }) });
      const data = await r.json();
      if (!r.ok || !data.success) throw new Error(data.error || 'Bulk hold failed.');
      setHoldResult(data.message || 'Bulk hold completed.');
      await onRefresh();
      await previewBalanceAge();
    } catch (e) { setHoldResult(e.message || 'Bulk hold failed.'); }
    finally { setHoldBusy(false); }
  }

  return (
    <>
      <SendEmailModal modal={emailModal} secret={secret} onClose={() => setEmailModal(null)} />

      <SuspendModal
        modal={suspendModal}
        reason={suspendReason}
        setReason={setSuspendReason}
        onConfirm={confirmSuspend}
        onCancel={() => { setSuspendModal(null); setSuspendReason(''); }}
      />

      <div style={styles.searchWrap}>
        <input
          style={{ ...styles.input, maxWidth: 360, margin: 0 }}
          placeholder="Search by name, email or phone…"
          value={search}
          onChange={e => setSearch(e.target.value)}
        />
        <span style={{ fontSize: 13, color: '#64748B', marginLeft: 12 }}>{filtered.length} users</span>
        <button type="button" style={{ ...styles.btn, width: 'auto', padding: '8px 14px' }} onClick={toggleAllFiltered}>
          {filtered.length > 0 && filtered.every(user => selectedUserIds.includes(user.id)) ? 'Deselect visible' : 'Select visible'}
        </button>
        <button type="button" style={{ ...styles.btn, width: 'auto', padding: '8px 14px', background: '#b91c1c' }}
          disabled={bulkDeleting || selectedUserIds.length === 0} onClick={deleteSelectedUsers}>
          {bulkDeleting ? 'Deleting…' : `Delete selected (${selectedUserIds.length})`}
        </button>
      </div>

      <section style={{ border: '1px solid #D1D5DB', borderRadius: 12, padding: 16, margin: '14px 0', background: '#F9FAFB' }}>
        <h3 style={{ margin: '0 0 8px', fontSize: 16, color: '#111827' }}>Bulk Hold: Older Unwithdrawn Earnings</h3>
        <p style={{ margin: '0 0 12px', fontSize: 12, color: '#4B5563' }}>Find clients whose tracked approved earnings have remained unwithdrawn for the selected period. Clients can still sign in, view their balance and request withdrawals; earning activities are paused until you release the hold.</p>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <label htmlFor="bulk-hold-days" style={{ fontSize: 13, fontWeight: 600 }}>Balance age:</label>
          <select id="bulk-hold-days" value={holdDays} onChange={e => setHoldDays(e.target.value)} style={{ ...styles.input, width: 'auto', margin: 0 }}>
            <option value="5">5 days</option><option value="7">7 days</option><option value="14">14 days</option><option value="21">21 days</option><option value="30">1 month (30 days)</option><option value="60">2 months (60 days)</option><option value="90">3 months (90 days)</option><option value="180">6 months (180 days)</option><option value="365">12 months (365 days)</option>
          </select>
          <button type="button" style={{ ...styles.btn, width: 'auto' }} onClick={previewBalanceAge} disabled={holdBusy}>{holdBusy ? 'Working…' : 'Find matching clients'}</button>
        </div>
        {holdPreviewUsers.length > 0 && <>
          <div style={{ marginTop: 14, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 13 }}>{holdSelectedIds.length} of {holdPreviewUsers.length} selected</strong>
            <button type="button" style={{ ...styles.btn, width: 'auto', padding: '6px 10px' }} onClick={() => setHoldSelectedIds(holdSelectedIds.length === holdPreviewUsers.length ? [] : holdPreviewUsers.map(u => u.id))}>{holdSelectedIds.length === holdPreviewUsers.length ? 'Deselect all' : 'Select all matching'}</button>
          </div>
          <div style={{ maxHeight: 220, overflow: 'auto', marginTop: 8, border: '1px solid #E5E7EB', borderRadius: 8, background: '#fff' }}>
            {holdPreviewUsers.map(u => <label key={u.id} style={{ display: 'flex', gap: 10, padding: '9px 10px', borderBottom: '1px solid #F3F4F6', alignItems: 'center', fontSize: 12 }}>
              <input type="checkbox" checked={holdSelectedIds.includes(u.id)} onChange={e => setHoldSelectedIds(prev => e.target.checked ? [...prev, u.id] : prev.filter(id => id !== u.id))} />
              <span style={{ flex: 1 }}><strong>{u.fullName || 'Client'}</strong><br />{u.email || 'No email'}</span>
              <span>KES {Number(u.balance || 0).toLocaleString()}<br /><span style={{ color: '#6B7280' }}>{u.oldestCreditAt ? `${Math.floor((Date.now() - Number(u.oldestCreditAt)) / 86400000)} days old` : ''}</span></span>
            </label>)}
          </div>
          <label style={{ display: 'block', margin: '12px 0 6px', fontSize: 13, fontWeight: 600 }}>Reason to send to every selected client</label>
          <textarea value={holdReason} onChange={e => setHoldReason(e.target.value)} style={{ ...styles.input, minHeight: 82, resize: 'vertical', marginBottom: 10 }} />
          <button type="button" style={{ ...styles.btn, width: 'auto', background: '#111827' }} onClick={applyBulkHold} disabled={holdBusy || !holdSelectedIds.length}>{holdBusy ? 'Applying hold…' : `Place selected on hold and email (${holdSelectedIds.length})`}</button>
        </>}
        {holdResult && <p role="status" style={{ margin: '10px 0 0', fontSize: 12, color: '#374151' }}>{holdResult}</p>}
      </section>

      <div className="admin-table-wrap" style={styles.tableWrap}>
        <table style={styles.table}>
          <thead>
            <tr>
              <th style={styles.th}><input aria-label="Select all visible clients" type="checkbox"
                checked={filtered.length > 0 && filtered.every(user => selectedUserIds.includes(user.id))}
                onChange={toggleAllFiltered} /></th>
              {['Name / Email / Phone / Password', 'Dates', 'Balance (KES)', 'Activation', 'Premium', 'Status', 'Actions'].map(h => (
                <th key={h} style={styles.th}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filtered.map(user => {
              const actDays  = daysLeft(user.activatedAt);
              const premDays = daysLeft(user.premiumPaidAt);
              const isPrem   = user.premium;
              const isAct    = user.activated;
              const isSusp   = user.suspended;
              const m        = msg[user.id];
              const isSaving = saving[user.id];

              const balVal       = getEdit(user.id, 'balance',       user.balance);
              const premVal      = getEdit(user.id, 'premium',       isPrem);
              const actDaysEdit  = getEdit(user.id, 'activatedDays', actDays ?? (isAct ? 30 : 0));
              const premDaysEdit = getEdit(user.id, 'premiumDays',   premDays ?? (isPrem ? 30 : 0));

              return (
                <tr key={user.id} style={{ ...styles.tr, background: isSusp ? '#f9fafb' : undefined }}>
                  <td style={styles.td}><input aria-label={`Select ${user.fullName || user.email || 'client'}`} type="checkbox"
                    checked={selectedUserIds.includes(user.id)} onChange={() => toggleUserSelected(user.id)} /></td>
                  {/* Name / Email / Phone */}
                  <td style={styles.td}>
                    {isSusp && <span style={{ ...styles.badge, background: '#111827', color: '#fff', fontSize: 10, marginBottom: 6, display: 'inline-flex', alignItems: 'center', gap: 4 }}><HoldIcon size={10} /> ON HOLD</span>}
                    <div style={{ fontSize: 11, color: '#64748B', marginBottom: 2 }}>Full Name</div>
                    <input
                      style={{ ...styles.numInput, width: '100%', marginBottom: 6 }}
                      value={getEdit(user.id, 'fullName', user.fullName || '')}
                      onChange={e => setEdit(user.id, 'fullName', e.target.value)}
                      placeholder="Full name"
                    />
                    <div style={{ fontSize: 11, color: '#64748B', marginBottom: 2 }}>Email</div>
                    <input
                      style={{ ...styles.numInput, width: '100%', marginBottom: 6 }}
                      type="email"
                      value={getEdit(user.id, 'email', user.email || '')}
                      onChange={e => setEdit(user.id, 'email', e.target.value)}
                      placeholder="Email"
                    />
                     <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                       <input
                         style={{ ...styles.numInput, width: '100%' }}
                         value={getEdit(user.id, 'phone', user.phone || '')}
                         onChange={e => setEdit(user.id, 'phone', e.target.value)}
                         placeholder="Phone"
                       />
                       {user.phone && (
                         <a
                           href={`https://wa.me/${String(user.phone).replace(/\D/g, '').replace(/^0/, '254')}`}
                           target="_blank"
                           rel="noopener noreferrer"
                           title="Chat on WhatsApp"
                           aria-label={`Chat with ${user.fullName || user.phone} on WhatsApp`}
                           style={{
                             width: 34,
                             height: 34,
                             minWidth: 34,
                             borderRadius: 6,
                             background: '#25D366',
                             color: '#fff',
                             display: 'inline-flex',
                             alignItems: 'center',
                             justifyContent: 'center',
                             textDecoration: 'none',
                           }}
                         >
                           <svg viewBox="0 0 32 32" width="18" height="18" fill="currentColor" aria-hidden="true">
                             <path d="M16 3C8.82 3 3 8.82 3 16c0 2.29.59 4.45 1.71 6.37L3.05 29l6.82-1.63A12.94 12.94 0 0 0 16 29c7.18 0 13-5.82 13-13S23.18 3 16 3zm0 23.5c-2.04 0-4.03-.55-5.76-1.59l-.41-.24-4.05.97.99-3.95-.27-.43A10.46 10.46 0 1 1 16 26.5zm5.73-7.84c-.31-.16-1.84-.91-2.12-1.01-.28-.1-.49-.16-.7.16-.21.31-.8 1.01-.98 1.22-.18.21-.36.23-.67.08-.31-.16-1.31-.48-2.5-1.53-.92-.82-1.54-1.83-1.72-2.14-.18-.31-.02-.48.14-.64.14-.14.31-.36.47-.54.16-.18.21-.31.31-.52.1-.21.05-.39-.03-.54-.08-.16-.7-1.69-.96-2.31-.25-.6-.51-.52-.7-.53h-.6c-.21 0-.54.08-.83.39-.28.31-1.08 1.05-1.08 2.56s1.11 2.97 1.26 3.18c.16.21 2.18 3.33 5.28 4.67.74.32 1.32.51 1.77.65.74.23 1.41.2 1.94.12.59-.09 1.84-.75 2.1-1.48.26-.73.26-1.36.18-1.49-.08-.13-.28-.21-.59-.36z"/>
                           </svg>
                         </a>
                       )}
                     </div>
                    <div style={{ fontSize: 11, color: '#64748B', margin: '6px 0 2px' }}>🔑 Reset password</div>
                    <input
                      type="password"
                      autoComplete="new-password"
                      style={{ ...styles.numInput, width: '100%', fontFamily: 'monospace', color: '#111827', fontWeight: 600 }}
                      value={getEdit(user.id, 'password', '')}
                      onChange={e => setEdit(user.id, 'password', e.target.value)}
                      placeholder="Leave blank to keep"
                    />
                    <div style={{ fontSize: 10, color: '#94A3B8', marginTop: 2 }}>Passwords are hashed and can&apos;t be viewed. Type a new one to reset it.</div>
                    <div style={{ fontSize: 11, color: '#94A3B8', marginTop: 4 }}>{user.country || '—'}</div>
                    {isSusp && user.suspendReason && (
                      <div style={{ fontSize: 11, color: '#1f2937', marginTop: 2 }}>Reason: {user.suspendReason}</div>
                    )}
                  </td>

                  {/* Dates */}
                  <td style={{ ...styles.td, minWidth: 180 }}>
                    <div style={styles.dateRow}><span style={styles.dateLabel}>Joined</span><span style={styles.dateVal}>{fmtDate(user.createdAt)}</span></div>
                    <div style={styles.dateRow}><span style={styles.dateLabel}>Activated</span><span style={styles.dateVal}>{fmtDate(user.activatedAt)}</span></div>
                    <div style={styles.dateRow}><span style={styles.dateLabel}>Premium paid</span><span style={styles.dateVal}>{fmtDate(user.premiumPaidAt)}</span></div>
                    {isSusp && <div style={styles.dateRow}><span style={{ ...styles.dateLabel, color: '#1f2937' }}>On hold since</span><span style={styles.dateVal}>{fmtDate(user.suspendedAt)}</span></div>}
                  </td>

                  {/* Balance + verified M-Pesa fee count */}
                  <td style={styles.td}>
                    <input type="number" min="0" style={styles.numInput} value={balVal}
                      onChange={e => setEdit(user.id, 'balance', e.target.value)} />
                    <div style={{ fontSize: 11, color: '#64748B', margin: '10px 0 3px' }}>M-Pesa fees paid (×650)</div>
                    <select
                      style={{ ...styles.numInput, width: 70 }}
                      value={getEdit(user.id, 'mpesaFeesPaid', user.mpesaFeesPaid ?? 0)}
                      title="Verified number of KES 650 M-Pesa fees this client has paid. This is the credit applied on a bank/international withdrawal (KES 650 × count, up to 3 = KES 1,950); the client pays the remaining amount."
                      onChange={e => setEdit(user.id, 'mpesaFeesPaid', e.target.value)}
                    >
                      <option value={0}>0</option>
                      <option value={1}>1</option>
                      <option value={2}>2</option>
                      <option value={3}>3</option>
                    </select>
                    <div style={{ fontSize: 10, color: '#94A3B8', marginTop: 3 }}>KES 650 × count credited</div>
                  </td>

                  {/* Activation */}
                  <td style={styles.td}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span style={{ ...styles.badge, background: isAct ? '#e5e7eb' : '#e5e7eb', color: isAct ? '#1f2937' : '#1f2937' }}>
                        {isAct ? 'Active' : 'Inactive'}
                      </span>
                      <input type="number" min="0" max="3" style={{ ...styles.numInput, width: 54 }}
                        value={actDaysEdit} title="Days remaining (0 = deactivate)"
                        onChange={e => setEdit(user.id, 'activatedDays', e.target.value)} />
                      <span style={{ fontSize: 11, color: '#64748B' }}>days</span>
                    </div>
                  </td>

                  {/* Premium */}
                  <td style={styles.td}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', marginBottom: 6 }}>
                      <input type="checkbox" checked={premVal}
                        onChange={e => setEdit(user.id, 'premium', e.target.checked)}
                        style={{ width: 16, height: 16, accentColor: '#111827' }} />
                      <span style={{ fontSize: 13 }}>{premVal ? 'ON' : 'OFF'}</span>
                    </label>
                    {premVal && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <input type="number" min="1" max="30" style={{ ...styles.numInput, width: 54 }}
                          value={premDaysEdit} title="Days remaining"
                          onChange={e => setEdit(user.id, 'premiumDays', e.target.value)} />
                        <span style={{ fontSize: 11, color: '#64748B' }}>days</span>
                      </div>
                    )}
                  </td>

                  {/* Status badge */}
                  <td style={styles.td}>
                    <span style={{ ...styles.badge, background: isSusp ? '#111827' : isAct ? '#e5e7eb' : '#F1F5F9', color: isSusp ? '#fff' : isAct ? '#1f2937' : '#64748B', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      {isSusp ? <><HoldIcon size={11} /> On Hold</> : isAct ? 'Active' : 'Inactive'}
                    </span>
                    {isPrem && !isSusp && (
                      <span style={{ ...styles.badge, background: '#f3f4f6', color: '#1f2937', display: 'block', marginTop: 4 }}>⭐ Premium</span>
                    )}
                  </td>

                  {/* Actions */}
                  <td style={styles.td}>
                    <button style={{ ...styles.btn, padding: '7px 14px', fontSize: 12, width: '100%' }}
                      disabled={isSaving} onClick={() => saveUser(user)}>
                      {isSaving ? 'Saving…' : 'Save'}
                    </button>
                    <button style={{ ...styles.btn, padding: '7px 14px', fontSize: 12, width: '100%', marginTop: 6, background: '#0f766e' }} disabled={isSaving || user.agent?.status === 'active' || user.agent?.status === 'pending'} onClick={async () => { if (!confirm(`Invite ${user.fullName || user.email} to apply as a Gweno agent?`)) return; const r = await dbProxy('inviteAgent', { adminSecret: secret, userId: user.id }); setMsg(prev => ({ ...prev, [user.id]: { type: r.success ? 'ok' : 'err', text: r.success ? (r.warning || 'Agent invitation sent.') : (r.error || 'Invitation failed.') } })); await onRefresh(); }}>♙ {user.agent?.status === 'active' ? 'Active Agent' : user.agent?.status === 'pending' ? 'Application Pending' : user.agent?.status === 'invited' ? 'Resend Agent Invite' : 'Invite as Agent'}</button>
                    <button
                      style={{ ...styles.btn, padding: '7px 14px', fontSize: 12, width: '100%', marginTop: 6, background: '#4b5563', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}
                      disabled={isSaving || !user.email}
                      onClick={() => setEmailModal({ user })}
                    >
                      ✉️ Send Email
                    </button>
                    <button style={{ ...styles.btn, padding: '7px 14px', fontSize: 12, width: '100%', marginTop: 6, background: '#374151', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}
                      disabled={isSaving}
                      onClick={() => { setSuspendReason(''); setSuspendModal({ user, action: isSusp ? 'unsuspend' : 'suspend' }); }}>
                      {isSusp ? <><ReleaseIcon size={13} /> Release</> : <><HoldIcon size={13} /> Hold</>}
                    </button>
                    <button style={{ ...styles.btn, padding: '7px 14px', fontSize: 12, width: '100%', marginTop: 6, background: '#111827' }}
                      disabled={isSaving}
                      onClick={() => deleteUser(user)}>
                      🗑️ Delete
                    </button>
                    {m && <p style={{ marginTop: 6, fontSize: 12, color: m.type === 'ok' ? '#1f2937' : '#1f2937' }}>{m.text}</p>}
                  </td>
                </tr>
              );
            })}
            {filtered.length === 0 && (
              <tr><td colSpan={8} style={{ ...styles.td, textAlign: 'center', color: '#94A3B8' }}>No users found.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}

// ─── Manual Withdrawal Records ────────────────────────────────────────────────
function ManualWithdrawalsSection({ manualWithdrawals, secret, onRefresh }) {
  const [form, setForm] = useState({ fullName: '', phone: '', country: '', amount: '', status: 'pending' });
  const [demoForm, setDemoForm] = useState({ count: 10, intervalMinutes: 30, minAmount: 1000, maxAmount: 10000 });
  const [edits, setEdits] = useState({});
  const [saving, setSaving] = useState({});
  const [deleting, setDeleting] = useState({});
  const [generating, setGenerating] = useState(false);
  const [msg, setMsg] = useState(null);

  function setEdit(id, field, value) {
    setEdits(prev => ({ ...prev, [id]: { ...(prev[id] || {}), [field]: value } }));
  }
  function getEdit(id, field, fallback) {
    const e = edits[id];
    return e && field in e ? e[field] : fallback;
  }

  async function createManualWithdrawal(e) {
    e.preventDefault();
    setMsg(null);
    const res = await dbProxy('adminCreateManualWithdrawal', {
      adminSecret: secret,
      fullName: form.fullName,
      phone: form.phone,
      country: form.country,
      amount: form.amount,
      status: form.status,
    });
    if (res.success) {
      setForm({ fullName: '', phone: '', country: '', amount: '', status: 'pending' });
      setMsg({ type: 'ok', text: 'Manual withdrawal added.' });
      await onRefresh();
    } else {
      setMsg({ type: 'err', text: res.error || 'Could not add manual withdrawal.' });
    }
  }

  async function generateDemoWithdrawals(e) {
    e.preventDefault();
    setMsg(null);
    setGenerating(true);
    const res = await dbProxy('adminGenerateDemoManualWithdrawals', {
      adminSecret: secret,
      count: demoForm.count,
      intervalMinutes: demoForm.intervalMinutes,
      minAmount: demoForm.minAmount,
      maxAmount: demoForm.maxAmount,
    });
    setGenerating(false);
    if (res.success) {
      setMsg({ type: 'ok', text: `${res.count || demoForm.count} withdrawal records generated and posted publicly.` });
      await onRefresh();
    } else {
      setMsg({ type: 'err', text: res.error || 'Could not generate demo withdrawals.' });
    }
  }

  async function saveManualWithdrawal(wd) {
    const e = edits[wd.id] || {};
    setSaving(prev => ({ ...prev, [wd.id]: true }));
    const res = await dbProxy('adminUpdateManualWithdrawal', {
      adminSecret: secret,
      requestId: wd.id,
      fullName: getEdit(wd.id, 'fullName', wd.name),
      phone: getEdit(wd.id, 'phone', wd.phone),
      country: getEdit(wd.id, 'country', wd.country),
      amount: getEdit(wd.id, 'amount', wd.amount),
      status: getEdit(wd.id, 'status', wd.status),
    });
    setSaving(prev => ({ ...prev, [wd.id]: false }));
    if (res.success) {
      setEdits(prev => { const n = { ...prev }; delete n[wd.id]; return n; });
      setMsg({ type: 'ok', text: 'Manual withdrawal updated.' });
      await onRefresh();
    } else {
      setMsg({ type: 'err', text: res.error || 'Could not update manual withdrawal.' });
    }
  }

  async function deleteManualWithdrawal(wd) {
    if (!confirm(`Delete manual withdrawal for ${wd.name}?`)) return;
    setDeleting(prev => ({ ...prev, [wd.id]: true }));
    const res = await dbProxy('adminDeleteManualWithdrawal', { adminSecret: secret, requestId: wd.id });
    setDeleting(prev => ({ ...prev, [wd.id]: false }));
    if (!res.success) setMsg({ type: 'err', text: res.error || 'Could not delete manual withdrawal.' });
    else setMsg({ type: 'ok', text: 'Manual withdrawal deleted.' });
    await onRefresh();
  }

  return (
    <section style={{ margin: '20px 32px 0', background: '#fff', border: '1px solid #E2E8F0', borderRadius: 12, overflow: 'hidden' }}>
      <div style={{ padding: '18px 20px', borderBottom: '1px solid #E2E8F0' }}>
        <div style={{ fontFamily: 'Poppins, sans-serif', fontWeight: 700, fontSize: 16 }}>Manual Withdrawal Records</div>
        <div style={{ marginTop: 4, color: '#64748B', fontSize: 12 }}>
          Add withdrawals that you have handled manually. These records also appear on the public withdrawal reviews page.
        </div>
      </div>

      <form onSubmit={createManualWithdrawal} style={{ padding: 20, display: 'grid', gridTemplateColumns: '1.2fr 1fr 1fr .8fr 1fr auto', gap: 10, alignItems: 'end' }}>
        <div>
          <label style={styles.fieldLabel}>Name</label>
          <input style={{ ...styles.input, marginBottom: 0 }} value={form.fullName} onChange={e => setForm({ ...form, fullName: e.target.value })} placeholder="Client name" required />
        </div>
        <div>
          <label style={styles.fieldLabel}>Masked phone number</label>
          <input style={{ ...styles.input, marginBottom: 0 }} value={form.phone} onChange={e => setForm({ ...form, phone: e.target.value })} placeholder="07*****1234" required />
        </div>
        <div>
          <label style={styles.fieldLabel}>Country</label>
          <input style={{ ...styles.input, marginBottom: 0 }} value={form.country} onChange={e => setForm({ ...form, country: e.target.value })} placeholder="Kenya" required />
        </div>
        <div>
          <label style={styles.fieldLabel}>Amount (KES)</label>
          <input type="number" min="1" step="0.01" style={{ ...styles.input, marginBottom: 0 }} value={form.amount} onChange={e => setForm({ ...form, amount: e.target.value })} placeholder="5000" required />
        </div>
        <div>
          <label style={styles.fieldLabel}>Status</label>
          <select style={{ ...styles.input, marginBottom: 0 }} value={form.status} onChange={e => setForm({ ...form, status: e.target.value })}>
            <option value="pending">Pending</option>
            <option value="successful">Successful</option>
            <option value="failed">Failed</option>
          </select>
        </div>
        <button type="submit" style={{ ...styles.btn, height: 44, padding: '10px 16px', whiteSpace: 'nowrap' }}>+ Add Withdrawal</button>
      </form>

      <form onSubmit={generateDemoWithdrawals} style={{ margin: '0 20px 18px', padding: 14, border: '1px solid #E2E8F0', borderRadius: 10, background: '#F8FAFC', display: 'grid', gridTemplateColumns: '1fr 1.2fr 1fr 1fr auto', gap: 10, alignItems: 'end' }}>
        <div style={{ gridColumn: '1 / -1' }}>
          <div style={{ fontWeight: 700, fontSize: 13 }}>Demo Client Generator</div>
          <div style={{ marginTop: 3, color: '#64748B', fontSize: 11 }}>Publishes generated withdrawal records publicly using the same format as manually posted withdrawals.</div>
        </div>
        <div>
          <label style={styles.fieldLabel}>Clients</label>
          <input type="number" min="1" max="50" style={{ ...styles.input, marginBottom: 0 }} value={demoForm.count} onChange={e => setDemoForm({ ...demoForm, count: e.target.value })} />
        </div>
        <div>
          <label style={styles.fieldLabel}>Interval (minutes)</label>
          <input type="number" min="1" max="1440" style={{ ...styles.input, marginBottom: 0 }} value={demoForm.intervalMinutes} onChange={e => setDemoForm({ ...demoForm, intervalMinutes: e.target.value })} />
        </div>
        <div>
          <label style={styles.fieldLabel}>Min amount (KES)</label>
          <input type="number" min="1" step="1" style={{ ...styles.input, marginBottom: 0 }} value={demoForm.minAmount} onChange={e => setDemoForm({ ...demoForm, minAmount: e.target.value })} />
        </div>
        <div>
          <label style={styles.fieldLabel}>Max amount (KES)</label>
          <input type="number" min="1" step="1" style={{ ...styles.input, marginBottom: 0 }} value={demoForm.maxAmount} onChange={e => setDemoForm({ ...demoForm, maxAmount: e.target.value })} />
        </div>
        <button type="submit" disabled={generating} style={{ ...styles.btn, height: 44, padding: '10px 16px', whiteSpace: 'nowrap' }}>{generating ? 'Generating…' : 'Generate Demo Clients'}</button>
      </form>

      {msg && <div style={{ padding: '0 20px 14px', fontSize: 12, fontWeight: 700, color: msg.type === 'ok' ? '#166534' : '#b91c1c' }}>{msg.text}</div>}

      <div style={{ overflowX: 'auto' }}>
        <table style={styles.table}>
          <thead>
            <tr>
              {['Name', 'Masked Phone', 'Country', 'Amount (KES)', 'Status', 'Created', 'Actions'].map(h => <th key={h} style={styles.th}>{h}</th>)}
            </tr>
          </thead>
          <tbody>
            {manualWithdrawals.map(wd => {
              const isSaving = saving[wd.id];
              const isDeleting = deleting[wd.id];
              return (
                <tr key={wd.id} style={styles.tr}>
                  <td style={styles.td}>
                    <input style={{ ...styles.numInput, width: 170 }} value={getEdit(wd.id, 'fullName', wd.name)} onChange={e => setEdit(wd.id, 'fullName', e.target.value)} />
                  </td>
                  <td style={styles.td}><input style={{ ...styles.numInput, width: 150 }} value={getEdit(wd.id, 'phone', wd.phone)} onChange={e => setEdit(wd.id, 'phone', e.target.value)} /></td>
                  <td style={styles.td}><input style={{ ...styles.numInput, width: 130 }} value={getEdit(wd.id, 'country', wd.country)} onChange={e => setEdit(wd.id, 'country', e.target.value)} /></td>
                  <td style={styles.td}><input type="number" min="1" step="0.01" style={{ ...styles.numInput, width: 110 }} value={getEdit(wd.id, 'amount', wd.amount)} onChange={e => setEdit(wd.id, 'amount', e.target.value)} /></td>
                  <td style={styles.td}>
                    <select style={{ ...styles.numInput, width: 125, fontWeight: 700 }} value={getEdit(wd.id, 'status', wd.status)} onChange={e => setEdit(wd.id, 'status', e.target.value)}>
                      <option value="pending">Pending</option>
                      <option value="successful">Successful</option>
                      <option value="failed">Failed</option>
                    </select>
                  </td>
                  <td style={{ ...styles.td, whiteSpace: 'nowrap', fontSize: 11 }}>{fmtDate(wd.createdAt ? new Date(wd.createdAt).getTime() : null)}</td>
                  <td style={styles.td}>
                    <button style={{ ...styles.btn, padding: '7px 10px', fontSize: 12, marginBottom: 6 }} disabled={isSaving || isDeleting} onClick={() => saveManualWithdrawal(wd)}>{isSaving ? 'Saving…' : 'Save'}</button>
                    <button style={{ ...styles.btn, padding: '7px 10px', fontSize: 12, background: '#4b5563' }} disabled={isSaving || isDeleting} onClick={() => deleteManualWithdrawal(wd)}>{isDeleting ? 'Deleting…' : 'Delete'}</button>
                  </td>
                </tr>
              );
            })}
            {manualWithdrawals.length === 0 && <tr><td colSpan={7} style={{ ...styles.td, textAlign: 'center', color: '#94A3B8' }}>No manual withdrawals added yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ─── Withdrawals Table ────────────────────────────────────────────────────────
function WithdrawalsTab({ withdrawals, manualWithdrawals, secret, onRefresh }) {
  const [search,  setSearch]  = useState('');
  const [edits,   setEdits]   = useState({});
  const [saving,  setSaving]  = useState({});
  const [msg,     setMsg]     = useState({});
  const [deleting, setDeleting] = useState({});
  const [methodFilter, setMethodFilter] = useState('all');

  // GWENO uses manual payouts: admins send funds outside the app, then confirm payment here.

  function setEdit(id, field, val) {
    setEdits(prev => ({ ...prev, [id]: { ...(prev[id] || {}), [field]: val } }));
  }
  function getEdit(id, field, fallback) {
    const e = edits[id];
    return e && field in e ? e[field] : fallback;
  }

  async function saveWithdrawal(wd) {
    const e = edits[wd.id] || {};
    setSaving(prev => ({ ...prev, [wd.id]: true }));
    const res = await dbProxy('adminUpdateWithdrawal', {
      adminSecret: secret,
      requestId:   wd.id,
      status:       getEdit(wd.id, 'status',   wd.status),
      amount:       getEdit(wd.id, 'amount',   wd.amount),
      fullName:     getEdit(wd.id, 'fullName', wd.fullName),
      rejectReason: getEdit(wd.id, 'rejectReason', wd.rejectReason || ''),
    });
    setSaving(prev => ({ ...prev, [wd.id]: false }));
    if (res.success) {
      setMsg(prev => ({ ...prev, [wd.id]: { type: 'ok', text: 'Saved!' } }));
      setEdits(prev => { const n = { ...prev }; delete n[wd.id]; return n; });
      await onRefresh();
    } else {
      setMsg(prev => ({ ...prev, [wd.id]: { type: 'err', text: res.error || 'Failed.' } }));
    }
    setTimeout(() => setMsg(prev => { const n = { ...prev }; delete n[wd.id]; return n; }), 3000);
  }

  async function deleteWithdrawal(wd) {
    if (!confirm(`Delete withdrawal request from ${wd.fullName}?`)) return;
    setDeleting(prev => ({ ...prev, [wd.id]: true }));
    await dbProxy('adminDeleteWithdrawal', { adminSecret: secret, requestId: wd.id });
    setDeleting(prev => ({ ...prev, [wd.id]: false }));
    await onRefresh();
  }

  async function setStatus(wd, status) {
    const params = { adminSecret: secret, requestId: wd.id, status };
    if (status === 'declined') {
      const reason = prompt(`Reason for rejecting ${wd.fullName || 'this'} withdrawal? (optional)`, wd.rejectReason || '');
      if (reason === null) return;            // cancelled
      params.rejectReason = reason;
    } else if (status === 'approved') {
      params.rejectReason = '';               // clear any old reason on approval
    }
    setSaving(prev => ({ ...prev, [wd.id]: true }));
    const res = await dbProxy('adminUpdateWithdrawal', params);
    setSaving(prev => ({ ...prev, [wd.id]: false }));
    if (res.success) {
      setMsg(prev => ({ ...prev, [wd.id]: { type: 'ok', text: status === 'approved' ? 'Approved!' : 'Rejected!' } }));
      await onRefresh();
    } else {
      setMsg(prev => ({ ...prev, [wd.id]: { type: 'err', text: res.error || 'Failed.' } }));
    }
    setTimeout(() => setMsg(prev => { const n = { ...prev }; delete n[wd.id]; return n; }), 3000);
  }

  // Manual payout confirmation: admin has already sent the money via their
  // M-Pesa Business account; this marks it paid and deducts the user's balance.
  async function markPaid(wd) {
    const recipientDetails = wd.isAgentCommission
      ? (wd.withdrawalMethod === 'bank'
        ? `${wd.accountName} at ${wd.bankName || 'the selected bank'} (account ${wd.accountNumber})`
        : `${wd.phone} via M-Pesa (National ID ${wd.idNumber || 'not supplied'})`)
      : `${wd.phone} via your M-Pesa Business account`;
    if (!confirm(`Confirm you have SENT KES ${Number(wd.amount).toLocaleString()} to ${recipientDetails}.\n\nThis marks the request paid. This action cannot be undone.`)) return;
    setSaving(prev => ({ ...prev, [wd.id]: true }));
    const res = await dbProxy('adminMarkWithdrawalPaid', { adminSecret: secret, requestId: wd.id });
    setSaving(prev => ({ ...prev, [wd.id]: false }));
    if (res.success) {
      setMsg(prev => ({ ...prev, [wd.id]: { type: 'ok', text: '✅ Marked paid — balance deducted.' } }));
      await onRefresh();
    } else {
      setMsg(prev => ({ ...prev, [wd.id]: { type: 'err', text: res.error || 'Failed.' } }));
    }
    setTimeout(() => setMsg(prev => { const n = { ...prev }; delete n[wd.id]; return n; }), 4000);
  }

  const filtered = withdrawals.filter(w => {
    const q = search.toLowerCase();
    const methodOk = methodFilter === 'all' || w.withdrawalMethod === methodFilter;
    return methodOk && (!q || w.fullName?.toLowerCase().includes(q) || w.phone?.includes(q) || w.status?.includes(q) || w.bankName?.toLowerCase().includes(q) || w.accountNumber?.includes(q));
  });

  return (
    <>
      <ManualWithdrawalsSection manualWithdrawals={manualWithdrawals} secret={secret} onRefresh={onRefresh} />
      <div style={styles.searchWrap}>
        <input
          style={{ ...styles.input, maxWidth: 360, margin: 0 }}
          placeholder="Search by name, phone or status…"
          value={search}
          onChange={e => setSearch(e.target.value)}
        />
        <span style={{ fontSize: 13, color: '#64748B', marginLeft: 12 }}>{filtered.length} requests</span>
        <div style={{ display: 'flex', gap: 6, marginLeft: 'auto' }}>
          {[['all', 'All withdrawals'], ['mpesa', 'M-Pesa'], ['safaricom', 'Safaricom'], ['bank', 'Bank']].map(([key, label]) => (
            <button key={key} onClick={() => setMethodFilter(key)} style={{
              ...styles.btn, width: 'auto', padding: '7px 12px', fontSize: 12,
              background: methodFilter === key ? '#111827' : '#E5E7EB',
              color: methodFilter === key ? '#fff' : '#374151'
            }}>{label}</button>
          ))}
        </div>
      </div>

      <div className="admin-table-wrap" style={styles.tableWrap}>
        <table style={styles.table}>
          <thead>
            <tr>
              {['Client Name', 'Withdrawal Details', 'Amount (KES)', 'Status', 'Dates', 'Actions'].map(h => (
                <th key={h} style={styles.th}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filtered.map(wd => {
              const sc       = STATUS_COLORS[wd.status] || STATUS_COLORS.pending;
              const isSaving = saving[wd.id];
              const isDel    = deleting[wd.id];
              const m        = msg[wd.id];

              return (
                <tr key={wd.id} style={styles.tr}>

                  {/* Name */}
                  <td style={styles.td}>
                    <input style={{ ...styles.numInput, width: 160 }} value={getEdit(wd.id, 'fullName', wd.fullName || '')}
                      onChange={e => setEdit(wd.id, 'fullName', e.target.value)} />
                    <div style={{ fontSize: 11, color: '#94A3B8', marginTop: 4 }}>ID: {wd.userId}</div>
                  </td>

                  {/* Withdrawal details: phone is masked; bank account is masked */}
                  <td style={styles.td}>
                    <div style={{ fontSize: 11, color: '#64748B', marginBottom: 3 }}>Method</div>
                    <div style={{ fontWeight: 700, fontSize: 12, marginBottom: 6 }}>{wd.withdrawalMethod === 'bank' ? 'Bank' : wd.withdrawalMethod === 'safaricom' ? 'Safaricom' : 'M-Pesa'}</div>
                    {wd.withdrawalMethod === 'bank' ? (
                      <>
                        <div style={{ fontSize: 11, color: '#64748B' }}>Bank</div>
                        <div style={{ fontSize: 12, marginBottom: 5 }}>{wd.bankName || '—'}</div>
                        <div style={{ fontSize: 11, color: '#64748B' }}>Account name</div>
                        <div style={{ fontSize: 12, marginBottom: 5 }}>{wd.accountName || '—'}</div>
                        <div style={{ fontSize: 11, color: '#64748B' }}>Account number / IBAN</div>
                        <div style={{ fontWeight: 700, letterSpacing: 1, wordBreak: 'break-word' }}>{wd.accountNumber || '—'}</div>
                        {wd.country && <div style={{ fontSize: 12, marginTop: 4 }}>Country: {wd.country}</div>}
                        {wd.branch && <div style={{ fontSize: 12 }}>Branch: {wd.branch}</div>}
                        {wd.swift && <div style={{ fontSize: 12 }}>SWIFT/BIC: {wd.swift}</div>}
                      </>
                    ) : (
                      <>
                        <div style={{ fontSize: 11, color: '#64748B' }}>{wd.withdrawalMethod === 'safaricom' ? 'Safaricom Phone' : 'Phone'}</div>
                        <div style={{ fontWeight: 700 }}>{wd.phone || '—'}</div>
                        <div style={{ fontSize: 11, color: '#64748B', marginTop: 5 }}>National ID</div>
                        <div style={{ fontSize: 12 }}>{wd.idNumber || '—'}</div>
                      </>
                    )}
                  </td>

                  {/* Amount */}
                  <td style={styles.td}>
                    <input type="number" min="0" style={{ ...styles.numInput, width: 110 }}
                      value={getEdit(wd.id, 'amount', wd.amount)}
                      onChange={e => setEdit(wd.id, 'amount', e.target.value)} />
                  </td>

                  {/* Status */}
                  <td style={styles.td}>
                    <select
                      style={{ ...styles.numInput, width: 120, background: sc.bg, color: sc.color, fontWeight: 600 }}
                      value={getEdit(wd.id, 'status', wd.status)}
                      onChange={e => setEdit(wd.id, 'status', e.target.value)}
                    >
                      <option value="pending">Pending Manual Payment</option>
                      <option value="approved">Approved</option>
                      <option value="declined">Declined</option>
                      <option value="paid" disabled>Paid — use Mark as Paid</option>
                      <option value="processing" disabled>Processing (legacy)</option>
                    </select>
                    <textarea
                      style={{ ...styles.numInput, width: 130, marginTop: 6, minHeight: 42, resize: 'vertical', fontSize: 12 }}
                      value={getEdit(wd.id, 'rejectReason', wd.rejectReason || '')}
                      onChange={e => setEdit(wd.id, 'rejectReason', e.target.value)}
                      placeholder="Reason for rejection"
                    />
                  </td>

                  {/* Dates */}
                  <td style={{ ...styles.td, minWidth: 160 }}>
                    <div style={styles.dateRow}><span style={styles.dateLabel}>Requested</span><span style={styles.dateVal}>{fmtDate(wd.requestedAt)}</span></div>
                    <div style={styles.dateRow}><span style={styles.dateLabel}>Updated</span><span style={styles.dateVal}>{fmtDate(wd.updatedAt)}</span></div>
                    {wd.deadline && <div style={styles.dateRow}><span style={styles.dateLabel}>Deadline</span><span style={styles.dateVal}>{fmtDate(wd.deadline)}</span></div>}
                  </td>

                  {/* Actions */}
                  <td style={styles.td}>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button style={{ ...styles.btn, padding: '7px 10px', fontSize: 12, flex: 1, background: '#374151' }}
                        disabled={isSaving || isDel} onClick={() => setStatus(wd, 'approved')}>
                        ✅ Approve
                      </button>
                      <button style={{ ...styles.btn, padding: '7px 10px', fontSize: 12, flex: 1, background: '#374151' }}
                        disabled={isSaving || isDel} onClick={() => setStatus(wd, 'declined')}>
                        ❌ Reject
                      </button>
                    </div>
                    <button style={{ ...styles.btn, padding: '7px 14px', fontSize: 12, width: '100%', marginTop: 6, background: '#065F46' }}
                      disabled={isSaving || isDel || wd.status === 'paid' || wd.status === 'declined' || wd.status === 'processing'} onClick={() => markPaid(wd)}
                      title="After you send the money manually, confirm it here; the request will be marked paid and the balance deducted">
                      {wd.status === 'paid' ? '✅ Paid' : '✅ Mark as Paid (manual)'}
                    </button>
                    <button style={{ ...styles.btn, padding: '7px 14px', fontSize: 12, width: '100%', marginTop: 6 }}
                      disabled={isSaving || isDel} onClick={() => saveWithdrawal(wd)}>
                      {isSaving ? 'Saving…' : 'Save edits'}
                    </button>
                    <button style={{ ...styles.btn, padding: '7px 14px', fontSize: 12, width: '100%', marginTop: 6, background: '#4b5563' }}
                      disabled={isSaving || isDel} onClick={() => deleteWithdrawal(wd)}>
                      {isDel ? 'Deleting…' : 'Delete'}
                    </button>
                    {m && <p style={{ marginTop: 6, fontSize: 12, color: m.type === 'ok' ? '#1f2937' : '#1f2937' }}>{m.text}</p>}
                  </td>
                </tr>
              );
            })}
            {filtered.length === 0 && (
              <tr><td colSpan={6} style={{ ...styles.td, textAlign: 'center', color: '#94A3B8' }}>No withdrawal requests found.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}

// ─── Client Reviews Tab ─────────────────────────────────────────────────────
function ReviewsTab({ secret }) {
  const [reviews, setReviews] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState({});
  const [filter, setFilter] = useState('pending');
  const [msg, setMsg] = useState({});

  async function load() {
    const res = await dbProxy('adminListReviews', { adminSecret: secret });
    setLoaded(true);
    if (res.error) { setErr(res.error); setReviews([]); return; }
    setErr(''); setReviews(res.data || []);
  }

  useEffect(() => { load(); /* eslint-disable-next-line */ }, []);

  async function updateStatus(review, status) {
    setBusy(p => ({ ...p, [review.id]: true }));
    setMsg(p => { const n = { ...p }; delete n[review.id]; return n; });
    const res = await dbProxy('adminUpdateReview', {
      adminSecret: secret,
      reviewId: review.id,
      status,
    });
    setBusy(p => ({ ...p, [review.id]: false }));
    if (res.success) {
      setMsg(p => ({ ...p, [review.id]: { ok: true, text: `Review ${status}.` } }));
      await load();
    } else {
      setMsg(p => ({ ...p, [review.id]: { ok: false, text: res.error || 'Failed.' } }));
    }
  }

  const counts = reviews.reduce((m, r) => { m[r.status] = (m[r.status] || 0) + 1; return m; }, {});
  const filtered = filter === 'all' ? reviews : reviews.filter(r => r.status === filter);

  return (
    <div style={{ padding: '20px 32px' }}>
      {err && (
        <div style={{ background: '#f9fafb', border: '1px solid #e5e7eb', borderRadius: 10, padding: '12px 16px', marginBottom: 16, color: '#1f2937', fontSize: 13, maxWidth: 820 }}>
          ⚠️ Could not load reviews: <strong>{err}</strong>. If this mentions a missing table, run the one-time SQL in <code>db/admin-tables.sql</code> in your Supabase SQL editor.
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
        {[['all', 'All'], ['pending', 'Pending'], ['approved', 'Approved'], ['rejected', 'Rejected']].map(([k, label]) => (
          <button key={k} onClick={() => setFilter(k)}
            style={{ padding: '7px 14px', borderRadius: 999, border: '1.5px solid ' + (filter === k ? '#111827' : '#E2E8F0'),
              background: filter === k ? '#111827' : '#fff', color: filter === k ? '#fff' : '#475569', fontWeight: 600, fontSize: 13, cursor: 'pointer' }}>
            {label}{k !== 'all' && counts[k] ? ` (${counts[k]})` : ''}
          </button>
        ))}
        <button style={{ ...styles.btn, padding: '7px 14px', fontSize: 13, width: 'auto', marginLeft: 'auto' }} onClick={load}>Refresh</button>
      </div>

      <div style={{ fontSize: 13, color: '#64748B', marginBottom: 10 }}>
        {loaded ? `${filtered.length} review${filtered.length === 1 ? '' : 's'}` : 'Loading…'} · approved reviews are shown on the public withdrawal/reviews page.
      </div>

      <div className="admin-table-wrap" style={styles.tableWrap}>
        <table style={styles.table}>
          <thead><tr>{['Client', 'Country', 'Phone', 'Review', 'Submitted', 'Status', 'Actions'].map(h => <th key={h} style={styles.th}>{h}</th>)}</tr></thead>
          <tbody>
            {filtered.map(r => {
              const b = busy[r.id];
              const m = msg[r.id];
              return (
                <tr key={r.id} style={styles.tr}>
                  <td style={styles.td}>
                    <div style={{ fontWeight: 700, fontSize: 13 }}>{r.name || '—'}</div>
                    <div style={{ fontSize: 10, color: '#94A3B8' }}>ID: {r.userId || '—'}</div>
                  </td>
                  <td style={styles.td}>{r.country || '—'}</td>
                  <td style={{ ...styles.td, whiteSpace: 'nowrap' }}>{r.phone || '—'}</td>
                  <td style={{ ...styles.td, maxWidth: 420, whiteSpace: 'pre-wrap', fontSize: 12.5, color: '#334155' }}>{r.text || '—'}</td>
                  <td style={{ ...styles.td, whiteSpace: 'nowrap', fontSize: 12 }}>{fmtDate(r.createdAt ? new Date(r.createdAt).getTime() : null)}</td>
                  <td style={styles.td}><span style={{ ...styles.badge, background: STATUS_COLORS[r.status]?.bg || '#f3f4f6', color: STATUS_COLORS[r.status]?.color || '#374151' }}>{r.status}</span></td>
                  <td style={{ ...styles.td, minWidth: 160 }}>
                    {r.status !== 'approved' && (
                      <button style={{ ...styles.btn, padding: '6px 10px', fontSize: 11, width: 'auto', marginRight: 6 }} disabled={b} onClick={() => updateStatus(r, 'approved')}>
                        {b ? 'Saving…' : 'Approve'}
                      </button>
                    )}
                    {r.status !== 'rejected' && (
                      <button style={{ ...styles.btn, padding: '6px 10px', fontSize: 11, width: 'auto', background: '#6b7280' }} disabled={b} onClick={() => updateStatus(r, 'rejected')}>
                        Reject
                      </button>
                    )}
                    {r.status !== 'pending' && (
                      <button style={{ ...styles.btn, padding: '6px 10px', fontSize: 11, width: 'auto', background: '#9ca3af', marginLeft: 6 }} disabled={b} onClick={() => updateStatus(r, 'pending')}>
                        Pending
                      </button>
                    )}
                    {m && <div style={{ marginTop: 6, fontSize: 11, color: '#374151' }}>{m.text}</div>}
                  </td>
                </tr>
              );
            })}
            {loaded && filtered.length === 0 && !err && (
              <tr><td colSpan={7} style={{ ...styles.td, textAlign: 'center', color: '#94A3B8' }}>No reviews with this status.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ─── Broadcast Email Tab ──────────────────────────────────────────────────────
function BroadcastTab({ secret, userCount }) {
  const [subject, setSubject] = useState(BROADCAST_DEFAULT_SUBJECT);
  const [body,    setBody]    = useState(BROADCAST_DEFAULT_BODY);
  const [sending, setSending] = useState(false);
  const [recipientType, setRecipientType] = useState('all');
  const [result,  setResult]  = useState(null);

  async function send(test) {
    if (!body.trim() || !subject.trim()) {
      setResult({ ok: false, text: 'Subject and message cannot be empty.' });
      return;
    }
    const groupLabel = ({ all: 'all eligible clients', active: 'clients with currently activated accounts', inactive: 'clients without a current activation', premium: 'current Premium subscribers', basic: 'clients without a current Premium subscription' })[recipientType] || 'selected clients';
    if (!test && !confirm(`Send this email to ${groupLabel}? This cannot be undone.`)) {
      return;
    }
    setSending(true);
    setResult(null);
    try {
      const r = await fetch('/api/broadcast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ adminSecret: secret, subject, body, test, recipientType }),
      });
      const responseText = await r.text();
      let data;
      try {
        data = responseText ? JSON.parse(responseText) : {};
      } catch (_) {
        const preview = responseText.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 220);
        throw new Error(preview || `The broadcast API returned a non-JSON response (HTTP ${r.status}). Check the Vercel deployment logs.`);
      }
      if (!r.ok && !data.message) {
        data.message = `Broadcast request failed with HTTP ${r.status}.`;
      }
      if (data.requiresVerifiedSender) {
        setResult({ ok: false, text: data.message || 'Configure Gmail SMTP in Vercel before sending broadcasts.' });
      } else if (typeof data.sent === 'number' && typeof data.failed === 'number') {
        const summary = test
          ? `Test email: Gmail SMTP accepted ${data.sent}; ${data.failed} failed.`
          : `Gmail SMTP accepted ${data.sent} email(s); ${data.failed} failed out of ${data.total} eligible client(s). Acceptance does not guarantee inbox delivery.`;
        const examples = Array.isArray(data.errors) && data.errors.length
          ? ` First errors: ${data.errors.slice(0, 3).map(item => `${item.email}: ${item.error}`).join(' | ')}`
          : '';
        setResult({ ok: data.failed === 0 && data.sent > 0, text: `${summary}${examples}` });
      } else if (data.success) {
        setResult({ ok: true, text: data.message || 'Email request accepted by Gmail SMTP.' });
      } else {
        setResult({ ok: false, text: data.message || 'Failed to send.' });
      }
    } catch (err) {
      setResult({ ok: false, text: err.message || 'Network error.' });
    }
    setSending(false);
  }

  return (
    <div style={{ padding: '20px 32px', maxWidth: 720 }}>
      <div style={{ background: '#fff', borderRadius: 12, boxShadow: '0 2px 8px rgba(0,0,0,0.06)', padding: 24 }}>
        <div style={{ fontFamily: 'Poppins, sans-serif', fontWeight: 700, fontSize: 17, color: '#111827', marginBottom: 4 }}>
          📣 Email Client Groups
        </div>
        <p style={{ fontSize: 13, color: '#64748B', marginBottom: 20 }}>
          Choose a client group. Activation and Premium status are checked against the account records, expired 30-day periods are excluded, and clients who unsubscribed or have invalid/duplicate email addresses are skipped. Send a test to yourself before sending to a group.
        </p>

        <label style={{ fontSize: 13, fontWeight: 600, color: '#374151', display: 'block', marginBottom: 6 }}>Recipient group</label>
        <select style={{ ...styles.input, marginBottom: 16 }} value={recipientType} onChange={e => setRecipientType(e.target.value)}>
          <option value="all">All clients</option>
          <option value="active">Clients with activated accounts (current)</option>
          <option value="inactive">Clients without activated accounts (current)</option>
          <option value="premium">Current Premium subscribers</option>
          <option value="basic">Clients without current Premium</option>
        </select>

        <div style={{ background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: 8, padding: '10px 12px', marginBottom: 16, fontSize: 13, color: '#475569' }}>
          <strong style={{ color: '#334155' }}>Selected audience:</strong> {{ all: 'All eligible clients', active: 'Currently activated accounts', inactive: 'No current activation', premium: 'Current Premium subscriptions', basic: 'No current Premium subscription' }[recipientType]}. Unsubscribed clients are always excluded.
        </div>

        <label style={{ fontSize: 13, fontWeight: 600, color: '#374151', display: 'block', marginBottom: 6 }}>Subject</label>
        <input style={{ ...styles.input, marginBottom: 16 }} value={subject} onChange={e => setSubject(e.target.value)} />

        <label style={{ fontSize: 13, fontWeight: 600, color: '#374151', display: 'block', marginBottom: 6 }}>Message</label>
        <textarea
          style={{ ...styles.input, minHeight: 260, resize: 'vertical', fontFamily: 'Manrope, sans-serif', lineHeight: 1.6 }}
          value={body}
          onChange={e => setBody(e.target.value)}
        />

        <div className="admin-action-row" style={{ display: 'flex', gap: 12, marginTop: 8 }}>
          <button
            style={{ ...styles.btn, background: '#64748B', flex: 1 }}
            disabled={sending}
            onClick={() => send(true)}
          >
            {sending ? 'Sending…' : '✉️ Send test to myself'}
          </button>
          <button
            style={{ ...styles.btn, flex: 2 }}
            disabled={sending}
            onClick={() => send(false)}
          >
            {sending ? 'Sending…' : `📣 Send to selected group`}
          </button>
        </div>

        {result && (
          <p style={{ marginTop: 16, fontSize: 14, fontWeight: 600, color: result.ok ? '#1f2937' : '#1f2937' }}>
            {result.text}
          </p>
        )}
      </div>
    </div>
  );
}

// ─── Task Management Tab ──────────────────────────────────────────────────────
const TASK_CATEGORIES = ['Writing','Research','Data Entry','Design','Marketing','Transcription','Translation','Survey','Testing','Audio','Education','Admin','General'];

function TasksTab({ secret }) {
  const [tasks,   setTasks]   = useState([]);
  const [loaded,  setLoaded]  = useState(false);
  const [err,     setErr]     = useState('');
  const [edits,   setEdits]   = useState({});
  const [saving,  setSaving]  = useState({});
  const [msg,     setMsg]     = useState({});
  const [creating, setCreating] = useState(false);
  const [nt, setNt] = useState({ title: '', category: 'Writing', payment: '', slots: '', description: '' });

  async function load() {
    const res = await dbProxy('adminListTasks', { adminSecret: secret });
    setLoaded(true);
    if (res.error) { setErr(res.error); setTasks([]); return; }
    setErr(''); setTasks(res.data || []);
  }
  useEffect(() => { load(); /* eslint-disable-next-line */ }, []);

  function setEdit(id, f, v) { setEdits(p => ({ ...p, [id]: { ...(p[id] || {}), [f]: v } })); }
  function getEdit(id, f, fb) { const e = edits[id]; return e && f in e ? e[f] : fb; }
  function flash(id, m) { setMsg(p => ({ ...p, [id]: m })); setTimeout(() => setMsg(p => { const n = { ...p }; delete n[id]; return n; }), 3000); }

  async function createTask() {
    if (!nt.title.trim()) { flash('_new', { type: 'err', text: 'Title is required.' }); return; }
    setCreating(true);
    const res = await dbProxy('adminCreateTask', {
      adminSecret: secret, title: nt.title, category: nt.category,
      payment: Number(nt.payment) || 0, slots: Number(nt.slots) || 0, description: nt.description,
    });
    setCreating(false);
    if (res.success) { setNt({ title: '', category: 'Writing', payment: '', slots: '', description: '' }); await load(); flash('_new', { type: 'ok', text: 'Task created!' }); }
    else flash('_new', { type: 'err', text: res.error || 'Failed.' });
  }

  async function saveTask(t) {
    setSaving(p => ({ ...p, [t.id]: true }));
    const res = await dbProxy('adminUpdateTask', {
      adminSecret: secret, taskId: t.id,
      title:       getEdit(t.id, 'title', t.title),
      category:    getEdit(t.id, 'category', t.category),
      description: getEdit(t.id, 'description', t.description),
      payment:     Number(getEdit(t.id, 'payment', t.payment)),
      slots:       Number(getEdit(t.id, 'slots', t.slots)),
      active:      getEdit(t.id, 'active', t.active),
    });
    setSaving(p => ({ ...p, [t.id]: false }));
    if (res.success) { setEdits(p => { const n = { ...p }; delete n[t.id]; return n; }); await load(); flash(t.id, { type: 'ok', text: 'Saved!' }); }
    else flash(t.id, { type: 'err', text: res.error || 'Failed.' });
  }

  async function deleteTask(t) {
    if (!confirm(`Delete task "${t.title}"? This removes it from the dashboard.`)) return;
    setSaving(p => ({ ...p, [t.id]: true }));
    await dbProxy('adminDeleteTask', { adminSecret: secret, taskId: t.id });
    setSaving(p => ({ ...p, [t.id]: false }));
    await load();
  }

  async function launchOffers() {
    if (!confirm('Launch a fresh batch of 15 OFFER tasks (KES 2,000 to 4,200)?\n\nNo premium needed, one submission each, and they run for 9 hours. This replaces any current offer batch and restarts the 9-hour window.')) return;
    setCreating(true);
    const res = await dbProxy('adminSeedOfferTasks', { adminSecret: secret });
    setCreating(false);
    if (res.success) { await load(); flash('_new', { type: 'ok', text: `Launched ${res.inserted} offer tasks!` }); }
    else flash('_new', { type: 'err', text: res.error || 'Failed.' });
  }

  const nm = msg._new;

  return (
    <div style={{ padding: '20px 32px' }}>
      {/* Offer launcher */}
      <div style={{ background: '#f9fafb', border: '1px solid #e5e7eb', borderRadius: 12, padding: '16px 20px', marginBottom: 20, maxWidth: 820, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
        <div>
          <div style={{ fontFamily: 'Poppins, sans-serif', fontWeight: 700, fontSize: 15, color: '#374151' }}>🔥 Limited-time Offer Tasks</div>
          <div style={{ fontSize: 12.5, color: '#4b5563', marginTop: 2 }}>15 tasks · KES 2,000 to 4,200 · no premium needed · one submission each · 9-hour window.</div>
        </div>
        <button style={{ ...styles.btn, background: '#4b5563', width: 'auto', padding: '10px 18px', fontSize: 14, whiteSpace: 'nowrap' }} disabled={creating} onClick={launchOffers}>
          {creating ? 'Working…' : 'Launch 15 Offer Tasks'}
        </button>
      </div>

      {/* Create form */}
      <div style={{ background: '#fff', borderRadius: 12, boxShadow: '0 2px 8px rgba(0,0,0,0.06)', padding: 24, marginBottom: 20, maxWidth: 820 }}>
        <div style={{ fontFamily: 'Poppins, sans-serif', fontWeight: 700, fontSize: 17, color: '#111827', marginBottom: 14 }}>➕ Create Task</div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <div style={{ gridColumn: '1 / -1' }}>
            <label style={styles.fieldLabel}>Title</label>
            <input style={{ ...styles.input, margin: 0 }} value={nt.title} onChange={e => setNt({ ...nt, title: e.target.value })} placeholder="e.g. Write 5 product descriptions" />
          </div>
          <div>
            <label style={styles.fieldLabel}>Category</label>
            <select style={{ ...styles.input, margin: 0 }} value={nt.category} onChange={e => setNt({ ...nt, category: e.target.value })}>
              {TASK_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
          <div style={{ display: 'flex', gap: 12 }}>
            <div style={{ flex: 1 }}>
              <label style={styles.fieldLabel}>Reward (KES)</label>
              <input type="number" min="0" style={{ ...styles.input, margin: 0 }} value={nt.payment} onChange={e => setNt({ ...nt, payment: e.target.value })} placeholder="1500" />
            </div>
            <div style={{ flex: 1 }}>
              <label style={styles.fieldLabel}>Limit (0 = ∞)</label>
              <input type="number" min="0" style={{ ...styles.input, margin: 0 }} value={nt.slots} onChange={e => setNt({ ...nt, slots: e.target.value })} placeholder="0" />
            </div>
          </div>
          <div style={{ gridColumn: '1 / -1' }}>
            <label style={styles.fieldLabel}>Description</label>
            <textarea style={{ ...styles.input, margin: 0, minHeight: 90, resize: 'vertical' }} value={nt.description} onChange={e => setNt({ ...nt, description: e.target.value })} placeholder="What should the worker do?" />
          </div>
        </div>
        <button style={{ ...styles.btn, marginTop: 14, maxWidth: 220 }} disabled={creating} onClick={createTask}>
          {creating ? 'Creating…' : '➕ Create Task'}
        </button>
        {nm && <span style={{ marginLeft: 12, fontSize: 13, fontWeight: 600, color: nm.type === 'ok' ? '#1f2937' : '#1f2937' }}>{nm.text}</span>}
      </div>

      {err && (
        <div style={{ background: '#f9fafb', border: '1px solid #e5e7eb', borderRadius: 10, padding: '12px 16px', marginBottom: 16, color: '#1f2937', fontSize: 13, maxWidth: 820 }}>
          ⚠️ Could not load tasks: <strong>{err}</strong>. If this mentions a missing table, run the one-time SQL in <code>db/admin-tables.sql</code> in your Supabase SQL editor.
        </div>
      )}

      <div style={{ fontSize: 13, color: '#64748B', marginBottom: 10 }}>
        {loaded ? `${tasks.length} custom task${tasks.length === 1 ? '' : 's'}` : 'Loading…'} · the built-in starter tasks live in code and aren&apos;t listed here.
      </div>

      <div className="admin-table-wrap" style={styles.tableWrap}>
        <table style={styles.table}>
          <thead><tr>{['Title / Description', 'Category', 'Reward (KES)', 'Limit / Claimed', 'Live?', 'Actions'].map(h => <th key={h} style={styles.th}>{h}</th>)}</tr></thead>
          <tbody>
            {tasks.map(t => {
              const m = msg[t.id]; const busy = saving[t.id];
              return (
                <tr key={t.id} style={styles.tr}>
                  <td style={{ ...styles.td, minWidth: 240 }}>
                    <input style={{ ...styles.numInput, width: '100%', marginBottom: 6 }} value={getEdit(t.id, 'title', t.title)} onChange={e => setEdit(t.id, 'title', e.target.value)} />
                    <textarea style={{ ...styles.numInput, width: '100%', minHeight: 54, resize: 'vertical' }} value={getEdit(t.id, 'description', t.description)} onChange={e => setEdit(t.id, 'description', e.target.value)} />
                  </td>
                  <td style={styles.td}>
                    <select style={{ ...styles.numInput, width: 120 }} value={getEdit(t.id, 'category', t.category)} onChange={e => setEdit(t.id, 'category', e.target.value)}>
                      {TASK_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </td>
                  <td style={styles.td}>
                    <input type="number" min="0" style={{ ...styles.numInput, width: 90 }} value={getEdit(t.id, 'payment', t.payment)} onChange={e => setEdit(t.id, 'payment', e.target.value)} />
                  </td>
                  <td style={styles.td}>
                    <input type="number" min="0" style={{ ...styles.numInput, width: 70 }} value={getEdit(t.id, 'slots', t.slots)} onChange={e => setEdit(t.id, 'slots', e.target.value)} title="0 = unlimited" />
                    <div style={{ fontSize: 11, color: '#94A3B8', marginTop: 4 }}>{t.claimed || 0} claimed</div>
                  </td>
                  <td style={styles.td}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                      <input type="checkbox" checked={getEdit(t.id, 'active', t.active)} onChange={e => setEdit(t.id, 'active', e.target.checked)} style={{ width: 16, height: 16, accentColor: '#111827' }} />
                      <span style={{ fontSize: 12 }}>{getEdit(t.id, 'active', t.active) ? 'On' : 'Off'}</span>
                    </label>
                  </td>
                  <td style={styles.td}>
                    <button style={{ ...styles.btn, padding: '7px 14px', fontSize: 12, width: '100%' }} disabled={busy} onClick={() => saveTask(t)}>{busy ? 'Saving…' : 'Save'}</button>
                    <button style={{ ...styles.btn, padding: '7px 14px', fontSize: 12, width: '100%', marginTop: 6, background: '#111827' }} disabled={busy} onClick={() => deleteTask(t)}>🗑️ Delete</button>
                    {m && <p style={{ marginTop: 6, fontSize: 12, color: m.type === 'ok' ? '#1f2937' : '#1f2937' }}>{m.text}</p>}
                  </td>
                </tr>
              );
            })}
            {loaded && tasks.length === 0 && !err && (
              <tr><td colSpan={6} style={{ ...styles.td, textAlign: 'center', color: '#94A3B8' }}>No custom tasks yet, create one above.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ─── Submitted-Task Review Tab ────────────────────────────────────────────────
const SUB_COLORS = { pending: { bg: '#f3f4f6', color: '#374151' }, approved: { bg: '#e5e7eb', color: '#1f2937' }, rejected: { bg: '#e5e7eb', color: '#1f2937' }, correction: { bg: '#e5e7eb', color: '#374151' } };

function SubmissionsTab({ secret }) {
  const [subs,   setSubs]   = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [err,    setErr]    = useState('');
  const [busy,   setBusy]   = useState({});
  const [msg,    setMsg]    = useState({});
  const [correcting, setCorrecting] = useState(null);
  const [reason, setReason] = useState('');

  async function load() {
    const res = await dbProxy('adminListSubmissions', { adminSecret: secret });
    setLoaded(true);
    if (res.error) { setErr(res.error); setSubs([]); return; }
    setErr(''); setSubs(res.data || []);
  }
  useEffect(() => { load(); /* eslint-disable-next-line */ }, []);

  function flash(id, m) { setMsg(p => ({ ...p, [id]: m })); setTimeout(() => setMsg(p => { const n = { ...p }; delete n[id]; return n; }), 4000); }

  async function act(s, status) {
    if (status === 'approved' && !confirm(`Approve this submission and credit KES ${Number(s.reward).toLocaleString()} to ${s.name || s.email || 'the user'}?`)) return;
    setBusy(p => ({ ...p, [s.id]: true }));
    const res = await dbProxy('adminUpdateSubmission', { adminSecret: secret, submissionId: s.id, status });
    setBusy(p => ({ ...p, [s.id]: false }));
    await load();
    // On approval, surface the auto-sent confirmation email's delivery status.
    if (status === 'approved' && res?.email) {
      if (res.email.sent) flash(s.id, { type: 'ok', text: '✅ Approved, confirmation email sent.' });
      else flash(s.id, { type: 'err', text: `Approved & credited, but email ${String(res.email.status || 'failed').toLowerCase()}. Use “Resend”.` });
    } else if (status === 'approved') {
      flash(s.id, { type: 'ok', text: '✅ Approved & credited.' });
    }
  }

  async function resendApproval(s) {
    setBusy(p => ({ ...p, [s.id]: true }));
    const res = await dbProxy('adminResendApprovalEmail', { adminSecret: secret, submissionId: s.id });
    setBusy(p => ({ ...p, [s.id]: false }));
    if (res.success) flash(s.id, { type: 'ok', text: '✉️ Approval email resent.' });
    else flash(s.id, { type: 'err', text: res.error || res.message || 'Email sending failed.' });
  }

  function openCorrection(s) { setCorrecting(s.id); setReason(s.reason || ''); setMsg(p => { const n = { ...p }; delete n[s.id]; return n; }); }

  async function sendCorrection(s) {
    setBusy(p => ({ ...p, [s.id]: true }));
    const mail = await sendCorrectionEmail({ secret, taskName: s.taskTitle, userName: s.name, userEmail: s.email, userId: s.userId, reason });
    await dbProxy('adminUpdateSubmission', { adminSecret: secret, submissionId: s.id, status: 'correction', reason });
    setBusy(p => ({ ...p, [s.id]: false }));
    setCorrecting(null);
    await load();
    if (mail.success) flash(s.id, { type: 'ok', text: '✉️ Correction email sent.' });
    else flash(s.id, { type: 'err', text: mail.message || (mail.unsubscribed ? 'User unsubscribed.' : 'Email not sent (status still updated).') });
  }

  return (
    <div style={{ padding: '20px 32px' }}>
      {err && (
        <div style={{ background: '#f9fafb', border: '1px solid #e5e7eb', borderRadius: 10, padding: '12px 16px', marginBottom: 16, color: '#1f2937', fontSize: 13, maxWidth: 820 }}>
          ⚠️ Could not load submissions: <strong>{err}</strong>. If this mentions a missing table, run the one-time SQL in <code>db/admin-tables.sql</code> in your Supabase SQL editor.
        </div>
      )}
      <div style={{ fontSize: 13, color: '#64748B', marginBottom: 10 }}>
        {loaded ? `${subs.length} submission${subs.length === 1 ? '' : 's'}` : 'Loading…'} · approving a task credits its reward to the user&apos;s balance. Use ✉️ Corrections to return work for fixes.
      </div>
      <div className="admin-table-wrap" style={styles.tableWrap}>
        <table style={styles.table}>
          <thead><tr>{['Worker', 'Task', 'Reward (KES)', 'Note', 'Submitted', 'Status', 'Actions'].map(h => <th key={h} style={styles.th}>{h}</th>)}</tr></thead>
          <tbody>
            {subs.map(s => {
              const sc = SUB_COLORS[s.status] || SUB_COLORS.pending; const b = busy[s.id]; const m = msg[s.id];
              return (
                <tr key={s.id} style={styles.tr}>
                  <td style={styles.td}><div style={{ fontWeight: 700, fontSize: 13 }}>{s.name || '—'}</div><div style={{ fontSize: 11, color: '#64748B' }}>{s.email || '—'}</div></td>
                  <td style={{ ...styles.td, maxWidth: 220 }}>{s.taskTitle || '—'}</td>
                  <td style={styles.td}><strong style={{ color: '#374151' }}>{Number(s.reward).toLocaleString()}</strong></td>
                  <td style={{ ...styles.td, maxWidth: 200, fontSize: 12, color: '#475569' }}>{s.note || '—'}{s.reason ? <div style={{ marginTop: 4, color: '#374151' }}><strong>Correction:</strong> {s.reason}</div> : null}</td>
                  <td style={styles.td}>{fmtDate(s.createdAt ? new Date(s.createdAt).getTime() : null)}</td>
                  <td style={styles.td}><span style={{ ...styles.badge, background: sc.bg, color: sc.color }}>{s.status}</span></td>
                  <td style={{ ...styles.td, minWidth: 210 }}>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button style={{ ...styles.btn, padding: '7px 10px', fontSize: 12, width: 'auto', background: '#374151' }} disabled={b || s.status === 'approved'} onClick={() => act(s, 'approved')}>✅ Approve</button>
                      <button style={{ ...styles.btn, padding: '7px 10px', fontSize: 12, width: 'auto', background: '#374151' }} disabled={b || s.status === 'rejected'} onClick={() => act(s, 'rejected')}>❌ Reject</button>
                      <button style={{ ...styles.btn, padding: '7px 10px', fontSize: 12, width: 'auto', background: '#4b5563' }} disabled={b} onClick={() => openCorrection(s)}>✉️ Corrections</button>
                      {s.status === 'approved' && (
                        <button style={{ ...styles.btn, padding: '7px 10px', fontSize: 12, width: 'auto', background: '#111827' }} disabled={b} onClick={() => resendApproval(s)} title="Resend the approval & earnings-credited email">✉️ Resend approval</button>
                      )}
                    </div>
                    {correcting === s.id && (
                      <div style={{ marginTop: 8, background: '#f9fafb', border: '1px solid #d1d5db', borderRadius: 8, padding: 10 }}>
                        <div style={{ fontSize: 11, fontWeight: 700, color: '#374151', marginBottom: 4 }}>Reason for correction (editable)</div>
                        <textarea value={reason} onChange={e => setReason(e.target.value)} rows={3}
                          placeholder="Explain what needs to be corrected…"
                          style={{ ...styles.input, marginBottom: 8, minHeight: 60, resize: 'vertical', fontFamily: 'inherit' }} />
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button style={{ ...styles.btn, padding: '6px 10px', fontSize: 12, width: 'auto', background: '#4b5563' }} disabled={b} onClick={() => sendCorrection(s)}>Send Email</button>
                          <button style={{ ...styles.btn, padding: '6px 10px', fontSize: 12, width: 'auto', background: '#94A3B8' }} onClick={() => setCorrecting(null)}>Cancel</button>
                        </div>
                        <div style={{ fontSize: 11, color: '#374151', marginTop: 6 }}>Task name is inserted automatically. Sends to {s.email || 'the user'}.</div>
                      </div>
                    )}
                    {m && <p style={{ marginTop: 6, fontSize: 12, color: m.type === 'ok' ? '#1f2937' : '#1f2937' }}>{m.text}</p>}
                  </td>
                </tr>
              );
            })}
            {loaded && subs.length === 0 && !err && (
              <tr><td colSpan={7} style={{ ...styles.td, textAlign: 'center', color: '#94A3B8' }}>No submissions yet.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ─── Clean Invalid Emails Tab ─────────────────────────────────────────────────
function CleanupTab({ secret, onRefresh }) {
  const [text,   setText]   = useState('');
  const [busy,   setBusy]   = useState(false);
  const [result, setResult] = useState(null);

  // Parse whatever is pasted (commas, spaces, or newlines) into unique valid emails
  const emails = Array.from(new Set(
    text.split(/[\s,;]+/).map(s => s.trim().toLowerCase())
      .filter(s => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s))
  ));

  async function run() {
    if (!emails.length) { setResult({ ok: false, text: 'No valid email addresses found in the box.' }); return; }
    if (!confirm(`Permanently delete ${emails.length} email account(s) from the database?\n\nThis cannot be undone.`)) return;
    setBusy(true);
    setResult(null);
    const r = await dbProxy('adminDeleteUsersByEmail', { adminSecret: secret, emails });
    setBusy(false);
    if (r.success) {
      setResult({ ok: true, deleted: r.deleted, notFound: r.notFound || [], deletedEmails: r.deletedEmails || [] });
      if (r.deleted > 0) { setText(''); await onRefresh?.(); }
    } else {
      setResult({ ok: false, text: r.error || 'Delete failed.' });
    }
  }

  return (
    <div style={{ padding: '20px 32px', maxWidth: 720 }}>
      <div style={{ background: '#fff', borderRadius: 12, boxShadow: '0 2px 8px rgba(0,0,0,0.06)', padding: 24 }}>
        <div style={{ fontFamily: 'Poppins, sans-serif', fontWeight: 700, fontSize: 17, color: '#1f2937', marginBottom: 4 }}>
          🧹 Remove Invalid / Bounced Emails
        </div>
        <p style={{ fontSize: 13, color: '#64748B', marginBottom: 8 }}>
          Paste the addresses that bounced (the ones your “Mail Delivery Subsystem” failure notices list). One per line, or separated by commas, mixed text is fine, only valid email addresses are picked up.
        </p>
        <p style={{ fontSize: 12.5, color: '#1f2937', background: '#f9fafb', border: '1px solid #e5e7eb', borderRadius: 8, padding: '8px 12px', marginBottom: 16 }}>
          ⚠️ This <strong>permanently deletes</strong> the matching accounts. It only removes <strong>exact</strong> address matches, so double-check before deleting.
        </p>

        <textarea
          style={{ ...styles.input, minHeight: 220, resize: 'vertical', fontFamily: 'monospace', fontSize: 13, lineHeight: 1.5 }}
          value={text}
          onChange={e => setText(e.target.value)}
          placeholder={'ghost123@example.com\nnotreal@fake.com\n...'}
        />
        <div style={{ fontSize: 12.5, color: '#64748B', marginBottom: 12 }}>
          <strong>{emails.length}</strong> valid address{emails.length === 1 ? '' : 'es'} detected.
        </div>

        <button
          style={{ ...styles.btn, background: '#1f2937' }}
          disabled={busy || emails.length === 0}
          onClick={run}
        >
          {busy ? 'Deleting…' : `🗑️ Delete ${emails.length} account${emails.length === 1 ? '' : 's'} from database`}
        </button>

        {result && (
          <div style={{ marginTop: 16, fontSize: 14 }}>
            {result.ok ? (
              <>
                <p style={{ fontWeight: 700, color: '#1f2937' }}>
                  ✅ Deleted {result.deleted} account{result.deleted === 1 ? '' : 's'}.
                </p>
                {result.notFound.length > 0 && (
                  <p style={{ color: '#374151', marginTop: 6 }}>
                    {result.notFound.length} address{result.notFound.length === 1 ? ' was' : 'es were'} not in the database (nothing to delete): {result.notFound.join(', ')}
                  </p>
                )}
              </>
            ) : (
              <p style={{ fontWeight: 600, color: '#1f2937' }}>{result.text}</p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Task Applications (Proposals) Tab ────────────────────────────────────────
const APP_COLORS = {
  pending:    { bg: '#f3f4f6', color: '#374151' },
  approved:   { bg: '#e5e7eb', color: '#1f2937' },
  rejected:   { bg: '#e5e7eb', color: '#1f2937' },
  correction: { bg: '#e5e7eb', color: '#374151' },
};

function ApplicationsTab({ secret }) {
  const [apps,    setApps]    = useState([]);
  const [loaded,  setLoaded]  = useState(false);
  const [err,     setErr]     = useState('');
  const [busy,    setBusy]    = useState({});
  const [msg,     setMsg]     = useState({});
  const [filter,  setFilter]  = useState('all');
  const [correcting, setCorrecting] = useState(null);  // application id whose correction box is open
  const [reason,  setReason]  = useState('');

  async function load() {
    const res = await dbProxy('adminListApplications', { adminSecret: secret });
    setLoaded(true);
    if (res.error) { setErr(res.error); setApps([]); return; }
    setErr(''); setApps(res.data || []);
  }
  useEffect(() => { load(); /* eslint-disable-next-line */ }, []);

  function flash(id, m) { setMsg(p => ({ ...p, [id]: m })); setTimeout(() => setMsg(p => { const n = { ...p }; delete n[id]; return n; }), 4000); }

  async function setStatus(a, status) {
    if (status === 'approved' && !confirm(`Approve ${a.name || a.email || 'this applicant'}'s proposal for "${a.taskTitle}"? This unlocks the task for them.`)) return;
    let rejectReason = '';
    if (status === 'rejected') {
      rejectReason = prompt(`Reason for rejecting this application? (optional, shown to the user)`, a.reason || '') || '';
    }
    setBusy(p => ({ ...p, [a.id]: true }));
    const res = await dbProxy('adminUpdateApplication', { adminSecret: secret, applicationId: a.id, status, reason: rejectReason });
    setBusy(p => ({ ...p, [a.id]: false }));
    if (res.success) { await load(); flash(a.id, { type: 'ok', text: status === 'approved' ? 'Approved, task unlocked.' : 'Updated.' }); }
    else flash(a.id, { type: 'err', text: res.error || 'Failed.' });
  }

  function openCorrection(a) {
    setCorrecting(a.id);
    setReason(a.reason || '');
    setMsg(p => { const n = { ...p }; delete n[a.id]; return n; });
  }

  async function sendCorrection(a) {
    setBusy(p => ({ ...p, [a.id]: true }));
    // 1) email the user   2) mark the application "correction" (+ audit log)
    const mail = await sendCorrectionEmail({ secret, taskName: a.taskTitle, userName: a.name, userEmail: a.email, userId: a.userId, reason });
    await dbProxy('adminUpdateApplication', { adminSecret: secret, applicationId: a.id, status: 'correction', reason });
    setBusy(p => ({ ...p, [a.id]: false }));
    setCorrecting(null);
    await load();
    if (mail.success) flash(a.id, { type: 'ok', text: '✉️ Correction email sent.' });
    else flash(a.id, { type: 'err', text: mail.message || (mail.unsubscribed ? 'User unsubscribed.' : 'Email not sent (status still updated).') });
  }

  const counts = apps.reduce((m, a) => { m[a.status] = (m[a.status] || 0) + 1; return m; }, {});
  const filtered = filter === 'all' ? apps : apps.filter(a => a.status === filter);

  return (
    <div style={{ padding: '20px 32px' }}>
      {err && (
        <div style={{ background: '#f9fafb', border: '1px solid #e5e7eb', borderRadius: 10, padding: '12px 16px', marginBottom: 16, color: '#1f2937', fontSize: 13, maxWidth: 820 }}>
          ⚠️ Could not load applications: <strong>{err}</strong>. If this mentions a missing table, run the one-time SQL in <code>db/admin-tables.sql</code> in your Supabase SQL editor.
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
        {[['all', 'All'], ['pending', 'Pending'], ['approved', 'Approved'], ['correction', 'Correction'], ['rejected', 'Rejected']].map(([k, label]) => (
          <button key={k} onClick={() => setFilter(k)}
            style={{ padding: '7px 14px', borderRadius: 999, border: '1.5px solid ' + (filter === k ? '#111827' : '#E2E8F0'),
              background: filter === k ? '#111827' : '#fff', color: filter === k ? '#fff' : '#475569', fontWeight: 600, fontSize: 13, cursor: 'pointer' }}>
            {label}{k !== 'all' && counts[k] ? ` (${counts[k]})` : ''}
          </button>
        ))}
      </div>
      <div style={{ fontSize: 13, color: '#64748B', marginBottom: 10 }}>
        {loaded ? `${filtered.length} application${filtered.length === 1 ? '' : 's'}` : 'Loading…'} · approving a proposal unlocks the task for the applicant.
      </div>
      <div className="admin-table-wrap" style={styles.tableWrap}>
        <table style={styles.table}>
          <thead><tr>{['Applicant', 'Task', 'Proposal', 'Submitted', 'Status', 'Actions'].map(h => <th key={h} style={styles.th}>{h}</th>)}</tr></thead>
          <tbody>
            {filtered.map(a => {
              const sc = APP_COLORS[a.status] || APP_COLORS.pending; const b = busy[a.id]; const m = msg[a.id];
              return (
                <tr key={a.id} style={styles.tr}>
                  <td style={styles.td}>
                    <div style={{ fontWeight: 700, fontSize: 13 }}>{a.name || '—'}</div>
                    <div style={{ fontSize: 11, color: '#64748B' }}>{a.email || '—'}</div>
                    <div style={{ fontSize: 10, color: '#94A3B8' }}>ID: {a.userId || '—'}</div>
                  </td>
                  <td style={{ ...styles.td, maxWidth: 200 }}>{a.taskTitle || '—'}</td>
                  <td style={{ ...styles.td, maxWidth: 320, fontSize: 12.5, color: '#334155' }}>
                    <div style={{ whiteSpace: 'pre-wrap' }}>{a.message || '—'}</div>
                    {a.extra ? <div style={{ marginTop: 6, paddingTop: 6, borderTop: '1px dashed #E2E8F0', color: '#64748B' }}><strong>Extra:</strong> {a.extra}</div> : null}
                    {a.reason ? <div style={{ marginTop: 6, color: '#374151' }}><strong>Reason:</strong> {a.reason}</div> : null}
                  </td>
                  <td style={styles.td}>{fmtDate(a.createdAt ? new Date(a.createdAt).getTime() : null)}</td>
                  <td style={styles.td}><span style={{ ...styles.badge, background: sc.bg, color: sc.color }}>{a.status}</span></td>
                  <td style={{ ...styles.td, minWidth: 220 }}>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button style={{ ...styles.btn, padding: '6px 10px', fontSize: 12, width: 'auto', background: '#374151' }} disabled={b || a.status === 'approved'} onClick={() => setStatus(a, 'approved')}>✅ Approve</button>
                      <button style={{ ...styles.btn, padding: '6px 10px', fontSize: 12, width: 'auto', background: '#374151' }} disabled={b || a.status === 'rejected'} onClick={() => setStatus(a, 'rejected')}>❌ Reject</button>
                      <button style={{ ...styles.btn, padding: '6px 10px', fontSize: 12, width: 'auto', background: '#4b5563' }} disabled={b} onClick={() => openCorrection(a)}>✉️ Corrections</button>
                    </div>
                    {correcting === a.id && (
                      <div style={{ marginTop: 8, background: '#f9fafb', border: '1px solid #d1d5db', borderRadius: 8, padding: 10 }}>
                        <div style={{ fontSize: 11, fontWeight: 700, color: '#374151', marginBottom: 4 }}>Reason for correction (editable)</div>
                        <textarea value={reason} onChange={e => setReason(e.target.value)} rows={3}
                          placeholder="Explain what needs to be corrected…"
                          style={{ ...styles.input, marginBottom: 8, minHeight: 60, resize: 'vertical', fontFamily: 'inherit' }} />
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button style={{ ...styles.btn, padding: '6px 10px', fontSize: 12, width: 'auto', background: '#4b5563' }} disabled={b} onClick={() => sendCorrection(a)}>Send Email</button>
                          <button style={{ ...styles.btn, padding: '6px 10px', fontSize: 12, width: 'auto', background: '#94A3B8' }} onClick={() => setCorrecting(null)}>Cancel</button>
                        </div>
                        <div style={{ fontSize: 11, color: '#374151', marginTop: 6 }}>Task name is inserted automatically. Sends to {a.email || 'the user'}.</div>
                      </div>
                    )}
                    {m && <p style={{ marginTop: 6, fontSize: 12, color: m.type === 'ok' ? '#1f2937' : '#1f2937' }}>{m.text}</p>}
                  </td>
                </tr>
              );
            })}
            {loaded && filtered.length === 0 && !err && (
              <tr><td colSpan={6} style={{ ...styles.td, textAlign: 'center', color: '#94A3B8' }}>No applications{filter === 'all' ? ' yet' : ` with status "${filter}"`}.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ─── Audit Log Tab ────────────────────────────────────────────────────────────
function AuditTab({ secret }) {
  const [rows,   setRows]   = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [err,    setErr]    = useState('');

  async function load() {
    const res = await dbProxy('adminListActions', { adminSecret: secret });
    setLoaded(true);
    if (res.error) { setErr(res.error); setRows([]); return; }
    setErr(''); setRows(res.data || []);
  }
  useEffect(() => { load(); /* eslint-disable-next-line */ }, []);

  return (
    <div style={{ padding: '20px 32px' }}>
      {err && (
        <div style={{ background: '#f9fafb', border: '1px solid #e5e7eb', borderRadius: 10, padding: '12px 16px', marginBottom: 16, color: '#1f2937', fontSize: 13, maxWidth: 820 }}>
          ⚠️ Could not load the audit log: <strong>{err}</strong>. If this mentions a missing table, run the one-time SQL in <code>db/admin-tables.sql</code>.
        </div>
      )}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
        <div style={{ fontSize: 13, color: '#64748B' }}>{loaded ? `${rows.length} recent action${rows.length === 1 ? '' : 's'}` : 'Loading…'} · newest first.</div>
        <button style={{ ...styles.btn, padding: '7px 14px', fontSize: 13, width: 'auto' }} onClick={load}>Refresh</button>
      </div>
      <div className="admin-table-wrap" style={styles.tableWrap}>
        <table style={styles.table}>
          <thead><tr>{['When', 'Action', 'Entity', 'Detail'].map(h => <th key={h} style={styles.th}>{h}</th>)}</tr></thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.id} style={styles.tr}>
                <td style={{ ...styles.td, whiteSpace: 'nowrap' }}>{fmtDate(r.createdAt ? new Date(r.createdAt).getTime() : null)}</td>
                <td style={styles.td}><span style={{ ...styles.badge, background: '#f3f4f6', color: '#1f2937' }}>{r.action}</span></td>
                <td style={styles.td}>{r.entity}{r.entityId ? ` #${r.entityId}` : ''}</td>
                <td style={{ ...styles.td, maxWidth: 420, fontSize: 12.5, color: '#475569' }}>{r.detail || '—'}</td>
              </tr>
            ))}
            {loaded && rows.length === 0 && !err && (
              <tr><td colSpan={4} style={{ ...styles.td, textAlign: 'center', color: '#94A3B8' }}>No admin actions logged yet.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ─── Payment Settings (M-Pesa Buy Goods till) ─────────────────────────────────
function TillSettingsBar({ secret }) {
  const [till,   setTill]   = useState('');
  const [saving, setSaving] = useState(false);
  const [msg,    setMsg]    = useState(null);

  useEffect(() => {
    dbProxy('getSettings').then(d => setTill(String(d?.till ?? '1545320'))).catch(() => setTill('1545320'));
  }, []);

  async function save() {
    setSaving(true); setMsg(null);
    const res = await dbProxy('adminSetSetting', { adminSecret: secret, key: 'mpesa_till', value: till });
    setSaving(false);
    setMsg(res?.success ? { ok: true, text: 'Till saved!' } : { ok: false, text: res?.error || 'Save failed.' });
    setTimeout(() => setMsg(null), 6000);
  }

  return (
    <div className="admin-settings-bar" style={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: 12, padding: '14px 18px', marginBottom: 16, display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
      <div style={{ fontFamily: 'Poppins, sans-serif', fontWeight: 700, fontSize: 14, color: '#111827', whiteSpace: 'nowrap' }}>
        M-Pesa Buy Goods Till
      </div>
      <input
        style={{ ...styles.numInput, width: 150, fontSize: 15, letterSpacing: 1, fontWeight: 700 }}
        value={till}
        inputMode="numeric"
        onChange={e => setTill(e.target.value.replace(/[^0-9]/g, '').slice(0, 12))}
        placeholder="1545320"
      />
      <button style={{ ...styles.btn, width: 'auto', padding: '8px 18px', fontSize: 13 }} disabled={saving} onClick={save}>
        {saving ? 'Saving…' : 'Save Till'}
      </button>
      <span style={{ fontSize: 12.5, color: '#64748B', flex: 1, minWidth: 200 }}>
        Used for Premium &amp; withdrawal-fee payments — clients pay this till, then notify support.
      </span>
      {msg && <span style={{ fontSize: 13, fontWeight: 700, color: msg.ok ? '#166534' : '#b91c1c' }}>{msg.text}</span>}
    </div>
  );
}

// ─── Main Admin Panel ─────────────────────────────────────────────────────────
// ─── Payments / Transactions Tab ──────────────────────────────────────────────
function TransactionsTab({ secret }) {
  const [rows,     setRows]     = useState([]);
  const [loaded,   setLoaded]   = useState(false);
  const [err,      setErr]      = useState('');
  const [provider, setProvider] = useState('');
  const [type,     setType]     = useState('');
  const [status,   setStatus]   = useState('');
  const [verifying, setVerifying] = useState('');
  const [actionMessage, setActionMessage] = useState('');

  async function load() {
    setLoaded(false);
    const res = await dbProxy('adminListTransactions', {
      adminSecret: secret,
      provider: provider || undefined, type: type || undefined, status: status || undefined,
    });
    setLoaded(true);
    if (res.error) { setErr(res.error); setRows([]); return; }
    setErr(''); setRows(res.data || []);
  }
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [provider, type, status]);

  const providerLabel = { daraja: 'Daraja (M-Pesa)', paystack: 'Paystack', mpesa_till: 'M-Pesa Till' };

  async function verifyTransaction(t) {
    if (!t?.id || verifying) return;
    const unverify = t.verifyStatus === 'verified';
    const confirmText = unverify
      ? 'Mark this transaction as unverified? Any completed payment effects will remain unchanged.'
      : 'Verify this transaction? For Daraja payments, this runs the normal successful-payment processing. Only do this after confirming the client was charged.';
    if (typeof window !== 'undefined' && !window.confirm(confirmText)) return;
    setVerifying(t.id); setActionMessage('');
    try {
      const result = await dbProxy('adminVerifyTransaction', { adminSecret: secret, transactionId: t.id, verifyAction: unverify ? 'unverify' : 'verify' });
      if (!result.success) { setActionMessage(result.error || 'Could not update transaction.'); return; }
      setActionMessage(result.message || 'Transaction updated.');
      await load();
    } catch (e) {
      setActionMessage(e?.message || 'Could not update transaction.');
    } finally { setVerifying(''); }
  }

  return (
    <div style={{ padding: '20px 32px' }}>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 16, alignItems: 'center' }}>
        <select style={{ ...styles.input, maxWidth: 190, margin: 0 }} value={provider} onChange={e => setProvider(e.target.value)}>
          <option value="">All providers</option>
          <option value="daraja">Daraja (M-Pesa)</option>
          <option value="paystack">Paystack</option>
          <option value="mpesa_till">M-Pesa Till</option>
        </select>
        <select style={{ ...styles.input, maxWidth: 190, margin: 0 }} value={type} onChange={e => setType(e.target.value)}>
          <option value="">All types</option>
          <option value="registration">Registration</option>
          <option value="premium">Premium</option>
          <option value="withdrawal_fee">Withdrawal fee</option>
          <option value="training">Training</option>
          <option value="other">Other</option>
        </select>
        <select style={{ ...styles.input, maxWidth: 170, margin: 0 }} value={status} onChange={e => setStatus(e.target.value)}>
          <option value="">All statuses</option>
          <option value="pending">Pending</option>
          <option value="successful">Successful</option>
          <option value="failed">Failed</option>
          <option value="cancelled">Cancelled</option>
          <option value="reversed">Reversed</option>
        </select>
        <button style={{ ...styles.btn, width: 'auto', padding: '9px 16px' }} onClick={load}>Refresh</button>
        <span style={{ fontSize: 13, color: '#64748B' }}>{loaded ? `${rows.length} transactions` : 'Loading…'}</span>
      </div>

      {actionMessage && <div role="status" style={{ background: '#f3f4f6', border: '1px solid #d1d5db', borderRadius: 8, padding: '10px 12px', marginBottom: 12, fontSize: 13 }}>{actionMessage}</div>}

      {err && (
        <div style={{ background: '#f9fafb', border: '1px solid #e5e7eb', borderRadius: 10, padding: '12px 16px', marginBottom: 16, color: '#1f2937', fontSize: 13, maxWidth: 820 }}>
          Could not load transactions: <strong>{err}</strong>. If this mentions a missing table, run <code>db/payments-tables.sql</code> in your Supabase SQL editor.
        </div>
      )}

      <div className="admin-table-wrap" style={styles.tableWrap}>
        <table style={styles.table}>
          <thead><tr>{['User', 'Type', 'Amount', 'Provider', 'Reference', 'Status', 'Result details', 'Verify', 'Date'].map(h => <th key={h} style={styles.th}>{h}</th>)}</tr></thead>
          <tbody>
            {rows.map(t => (
              <tr key={t.id} style={styles.tr}>
                <td style={{ ...styles.td, fontFamily: 'monospace', fontSize: 11 }}>{t.userId || '—'}</td>
                <td style={styles.td}>{t.type || '—'}</td>
                <td style={styles.td}><strong>{t.currency} {Number(t.amount).toLocaleString()}</strong></td>
                <td style={styles.td}>{providerLabel[t.provider] || t.provider || '—'}</td>
                <td style={{ ...styles.td, fontFamily: 'monospace', fontSize: 11, maxWidth: 170, overflow: 'hidden', textOverflow: 'ellipsis' }}>{t.reference || '—'}</td>
                <td style={styles.td}><span style={{ ...styles.badge, background: t.status === 'successful' ? '#e5e7eb' : '#f3f4f6', color: '#111827' }}>{t.status}</span></td>
                <td style={{ ...styles.td, minWidth: 180, maxWidth: 280, fontSize: 11, whiteSpace: 'normal' }}>{t.resultDescription || (t.status === 'pending' ? 'Awaiting final confirmation. If money was received outside STK, verify the payment manually after checking the receipt.' : '—')}{t.resultCode !== '' && t.resultCode !== null && t.resultCode !== undefined ? <div style={{ color: '#64748B', marginTop: 3 }}>Code: {String(t.resultCode)}</div> : null}</td>
                <td style={styles.td}><div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-start' }}><span style={{ fontSize: 11, color: '#64748B' }}>{t.verifyStatus || 'unverified'}</span><button type="button" style={{ ...styles.btn, width: 'auto', padding: '5px 8px', fontSize: 11, opacity: verifying === t.id ? 0.6 : 1 }} disabled={!!verifying} onClick={() => verifyTransaction(t)}>{verifying === t.id ? 'Working…' : t.verifyStatus === 'verified' ? 'Unverify' : 'Verify'}</button></div></td>
                <td style={{ ...styles.td, fontSize: 12, whiteSpace: 'nowrap' }}>{fmtDate(t.createdAt ? new Date(t.createdAt).getTime() : null)}</td>
              </tr>
            ))}
            {loaded && rows.length === 0 && !err && (
              <tr><td colSpan={9} style={{ ...styles.td, textAlign: 'center', color: '#94A3B8' }}>No transactions match these filters.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function AgentsTab({ secret, onRefresh }) {
 const [agents,setAgents]=useState([]);const [busy,setBusy]=useState(false);const [notice,setNotice]=useState('');
 async function load(){setBusy(true);const r=await dbProxy('adminListAgents',{adminSecret:secret});setAgents(r.data||[]);if(r.error)setNotice(r.error);setBusy(false);}useEffect(()=>{load();},[]);
 async function review(u,decision){const note=window.prompt(decision==='approve'?'Optional approval note:':'Reason for declining (optional):','')||'';if(!confirm(`${decision==='approve'?'Approve':'Decline'} the agent application for ${u.fullName||u.email}?`))return;const r=await dbProxy('adminReviewAgentApplication',{adminSecret:secret,userId:u.id,decision,note});setNotice(r.success?`Application ${decision==='approve'?'approved':'declined'}.`:r.error||'Action failed.');await load();await onRefresh();}
 async function editMetrics(u){const a=u.agent||{};const ask=(label,key,def)=>window.prompt(label,String(def??0));const values={};const specs=[['Qualified clients','qualifiedCountOverride',a.qualifiedCountOverride??(a.qualifiedClientIds||[]).length],['This week qualified clients','currentWeekQualifiedOverride',a.currentWeekQualifiedOverride??u.currentWeekQualified??0],['Pending commission (KES)','pendingCommission',a.pendingCommission??0],['Available commission (KES)','availableCommission',a.availableCommission??0],['Total commission earned (KES)','totalCommissionEarned',a.totalCommissionEarned??0],['Paid commission (KES)','paidCommission',a.paidCommission??0]];for(const [label,key,def] of specs){const v=ask(label,key,def);if(v===null)return;values[key]=v;}const note=window.prompt('Reason for this manual adjustment (optional):','')||'';const r=await dbProxy('adminEditAgentMetrics',{adminSecret:secret,userId:u.id,...values,note});setNotice(r.success?'Agent figures updated.':r.error||'Could not update agent figures.');await load();await onRefresh();}
 async function toggleAgentHold(u){const holding=!u.suspended;const defaultReason=holding?'Your agent account has temporarily been placed on hold while we review your account. Please contact Gweno Hub support if you need clarification.':'Your agent account hold has been lifted. You may resume your normal agent activities.';const reason=holding?(window.prompt('Reason to include in the hold email:',defaultReason)):'';if(holding&&reason===null)return;if(!confirm(`${holding?'Place':'Release'} ${u.fullName||u.email} ${holding?'on hold':'from hold'}? An email notification will be sent.`))return;setBusy(true);const r=await dbProxy('adminUpdateUser',{adminSecret:secret,userId:u.id,suspended:holding,suspendReason:reason||defaultReason});setNotice(r.success?(r.warning||`Agent account ${holding?'placed on hold':'released'}. Email notification ${r.emailSent?'sent':'could not be confirmed'}.`):r.error||'Could not update agent hold.');await load();await onRefresh();setBusy(false);}
 return <section style={{padding:20}}><div style={{display:'flex',justifyContent:'space-between',alignItems:'center'}}><h2>Agent applications and monitoring</h2><button style={styles.btn} onClick={load} disabled={busy}>{busy?'Loading…':'Refresh'}</button></div>{notice&&<p>{notice}</p>}<div style={{overflowX:'auto'}}><table style={styles.table}><thead><tr>{['Client','Status','Country / County','Qualified clients','Commission','Referral link','Review'].map(x=><th key={x} style={styles.th}>{x}</th>)}</tr></thead><tbody>{agents.map(u=>{const a=u.agent||{};const f=a.application||{};return <tr key={u.id}><td style={styles.td}>{u.fullName}<br/><small>{u.email}</small></td><td style={styles.td}>{a.status||'—'}<br/><small>{f.submittedAt?new Date(f.submittedAt).toLocaleDateString():''}</small>{a.status==='active'&&<div style={{marginTop:5,fontSize:12}}>This week: {u.currentWeekQualified||0}/10{(u.currentWeekQualified||0)<10?' · Shortfall recorded':''}</div>}</td><td style={styles.td}>{f.representCountry||u.country||'—'}{f.county?` / ${f.county}`:''}</td><td style={styles.td}>{Number.isFinite(Number(a.qualifiedCountOverride))?Number(a.qualifiedCountOverride):(a.qualifiedClientIds||[]).length}<details><summary>View recruited clients ({(u.recruitedClients||[]).length})</summary><div style={{maxHeight:180,overflow:'auto'}}>{(u.recruitedClients||[]).map(c=><div key={c.id} style={{padding:'4px 0',borderBottom:'1px solid #e2e8f0'}}>{c.fullName||c.email}<br/><small>{c.email} · {c.qualified?'Qualified':'Not qualified'}</small></div>)}</div></details></td><td style={styles.td}>Total KES {Number(a.totalCommissionEarned||0).toLocaleString()}<br/>Pending KES {Number(a.pendingCommission||0).toLocaleString()}<br/>Available KES {Number(a.availableCommission||0).toLocaleString()}<details><summary>Commission payments ({(a.withdrawalHistory||[]).length})</summary>{(a.withdrawalHistory||[]).map(w=><div key={w.id} style={{padding:'4px 0',borderBottom:'1px solid #e2e8f0'}}>KES {Number(w.amount||0).toLocaleString()} · {w.status}<br/><small>{w.requestedAt?new Date(w.requestedAt).toLocaleDateString():''}</small></div>)}</details></td><td style={styles.td}>{a.code?`${(typeof window!=='undefined'?window.location.origin:'https://gweno.business')}/register?agent=${a.code}`:'Not assigned'}</td><td style={styles.td}>{a.status==='pending'&&<><button style={{...styles.btn,marginBottom:5}} onClick={()=>review(u,'approve')}>Approve</button><button style={{...styles.btn,background:'#b91c1c'}} onClick={()=>review(u,'decline')}>Decline</button></>}{a.status==='declined'&&<span>Can be invited again from Users</span>}{a.status==='active'&&<><span>{u.suspended?'On hold':'Active'}</span><div style={{marginTop:8}}><button style={{...styles.btn,fontSize:12,background:u.suspended?'#0f766e':'#991b1b'}} onClick={()=>toggleAgentHold(u)} disabled={busy}>{u.suspended?'▶ Release':'Ⅱ Hold'}</button></div></> }<div style={{marginTop:8}}><button style={{...styles.btn,fontSize:12}} onClick={()=>editMetrics(u)}>Edit figures</button></div></td></tr>})}{!agents.length&&<tr><td colSpan={7} style={styles.td}>No agent invitations or applications found.</td></tr>}</tbody></table></div><p style={{fontSize:12,color:'#64748b'}}>Applications are stored with the account record. CVs are also emailed to the configured admin email. Weekly qualification is based on distinct clients with admin-approved withdrawals.</p></section>
}

export default function AdminPanel() {
  const [secret,      setSecret]      = useState('');
  const [authed,      setAuthed]      = useState(false);
  const [authErr,     setAuthErr]     = useState('');
  const [users,       setUsers]       = useState([]);
  const [withdrawals, setWithdrawals] = useState([]);
  const [manualWithdrawals, setManualWithdrawals] = useState([]);
  const [loading,     setLoading]     = useState(false);
  const [tab,         setTab]         = useState('users');

  async function handleLogin(e) {
    e.preventDefault();
    setLoading(true);
    setAuthErr('');
    const enteredSecret = secret.trim();
    try {
      // Validate the password using the users endpoint first. Optional withdrawal
      // tables must never prevent an otherwise valid admin from opening the panel.
      const uRes = await dbProxy('listUsers', { adminSecret: enteredSecret });
      if (uRes.error === 'Unauthorized' || uRes.status === 403) {
        setAuthErr('Wrong admin password.');
        return;
      }
      if (uRes.error || !Array.isArray(uRes.data)) {
        setAuthErr(uRes.error || 'Could not load admin data. Please try again.');
        return;
      }
      setSecret(enteredSecret);
      setUsers(uRes.data);
      setAuthed(true);

      // Load secondary panels after opening the admin panel, independently.
      Promise.allSettled([
        dbProxy('adminListWithdrawals', { adminSecret: enteredSecret }),
        dbProxy('adminListManualWithdrawals', { adminSecret: enteredSecret }),
      ]).then(([wResult, mwResult]) => {
        if (wResult.status === 'fulfilled' && Array.isArray(wResult.value.data)) setWithdrawals(wResult.value.data);
        if (mwResult.status === 'fulfilled' && Array.isArray(mwResult.value.data)) setManualWithdrawals(mwResult.value.data);
      });
    } catch (err) {
      setAuthErr(err?.message || 'Could not verify the admin password. Please try again.');
    } finally {
      setLoading(false);
    }
  }

  async function refresh() {
    try {
      const results = await Promise.allSettled([
        dbProxy('listUsers', { adminSecret: secret }),
        dbProxy('adminListWithdrawals', { adminSecret: secret }),
        dbProxy('adminListManualWithdrawals', { adminSecret: secret }),
      ]);
      const [uRes, wRes, mwRes] = results.map(r => r.status === 'fulfilled' ? r.value : null);
      if (uRes && Array.isArray(uRes.data)) setUsers(uRes.data);
      if (wRes && Array.isArray(wRes.data)) setWithdrawals(wRes.data);
      if (mwRes && Array.isArray(mwRes.data)) setManualWithdrawals(mwRes.data);
    } catch (err) {
      console.error('Admin refresh failed:', err);
    }
  }

  if (!authed) {
    return (
      <div className="gw-admin-login" style={styles.loginWrap}>
        <div className="gw-admin-login-card" style={styles.loginCard}>
          <div className="gw-admin-logo" style={styles.logo}>GWENO HUB</div>
          <p style={styles.loginSub}>Admin Panel</p>
          <form onSubmit={handleLogin}>
            <input style={styles.input} type="password" placeholder="Admin password"
              value={secret} onChange={e => setSecret(e.target.value)} autoFocus />
            {authErr && <p style={styles.err}>{authErr}</p>}
            <button style={styles.btn} disabled={loading}>
              {loading ? 'Checking…' : 'Enter Admin Panel'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className="gw-admin" style={styles.wrap}>
      <div className="gw-admin-header" style={styles.header}>
        <div>
          <div className="gw-admin-logo" style={styles.logo}>GWENO HUB</div>
          <p style={{ color: '#64748B', fontSize: 13, marginTop: 2 }}>Admin, Full Database Manager</p>
        </div>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <Link href="/admin-investments" style={{ ...styles.btn, textDecoration: 'none', padding: '8px 18px', fontSize: 13, width: 'auto' }}>
            Investment management
          </Link>
          <button style={{ ...styles.btn, padding: '8px 18px', fontSize: 13, width: 'auto' }} onClick={refresh}>
            Refresh
          </button>
        </div>
      </div>

      <TillSettingsBar secret={secret} />

      {/* Tabs */}
      <div className="gw-admin-tabs" style={styles.tabs}>
        {[
          { key: 'users',        label: `👤 Users (${users.length})` },
          { key: 'agents',       label: '♙ Agents' },
          { key: 'withdrawals',  label: `💸 Withdrawals (${withdrawals.length})` },
          { key: 'reviews',      label: '⭐ Reviews' },
          { key: 'transactions', label: '💳 Transactions' },
          { key: 'tasks',        label: '📋 Tasks' },
          { key: 'applications', label: '📝 Applications' },
          { key: 'submissions',  label: '📥 Submissions' },
          { key: 'audit',        label: '🧾 Audit Log' },
          { key: 'broadcast',    label: '📣 Broadcast' },
          { key: 'cleanup',      label: '🧹 Clean Emails' },
        ].map(t => (
          <button key={t.key} style={{ ...styles.tabBtn, ...(tab === t.key ? styles.tabBtnActive : {}) }}
            onClick={() => setTab(t.key)}>
            {t.label}
          </button>
        ))}
      </div>

      <div className="admin-tab-panel">
        {tab === 'agents'       && <AgentsTab secret={secret} onRefresh={refresh} />}
        {tab === 'users'        && <UsersTab        users={users}             secret={secret} onRefresh={refresh} />}
        {tab === 'withdrawals'  && <WithdrawalsTab  withdrawals={withdrawals} manualWithdrawals={manualWithdrawals} secret={secret} onRefresh={refresh} />}
        {tab === 'reviews'      && <ReviewsTab      secret={secret} />}
        {tab === 'transactions' && <TransactionsTab secret={secret} />}
        {tab === 'tasks'        && <TasksTab        secret={secret} />}
        {tab === 'applications' && <ApplicationsTab secret={secret} />}
        {tab === 'submissions'  && <SubmissionsTab  secret={secret} />}
        {tab === 'audit'        && <AuditTab        secret={secret} />}
        {tab === 'broadcast'    && <BroadcastTab    secret={secret} userCount={users.length} />}
        {tab === 'cleanup'      && <CleanupTab      secret={secret} onRefresh={refresh} />}
      </div>
    </div>
  );
}

const styles = {
  loginWrap: { minHeight: '100vh', background: '#F8FAFC', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'Manrope, sans-serif' },
  loginCard: { background: '#fff', borderRadius: 16, padding: '40px 36px', boxShadow: '0 8px 24px rgba(0,0,0,0.10)', width: '100%', maxWidth: 380, textAlign: 'center' },
  logo:      { fontFamily: 'Poppins, sans-serif', fontWeight: 800, fontSize: 22, color: '#111827', letterSpacing: 1, marginBottom: 4 },
  loginSub:  { fontSize: 13, color: '#64748B', marginBottom: 24 },
  input: {
    display: 'block', width: '100%', padding: '11px 14px',
    border: '1.5px solid #E2E8F0', borderRadius: 10, fontSize: 14,
    fontFamily: 'Manrope, sans-serif', marginBottom: 12,
    background: '#F8FAFC', color: '#111827', boxSizing: 'border-box',
  },
  numInput: {
    padding: '7px 10px', border: '1.5px solid #E2E8F0', borderRadius: 8,
    fontSize: 13, fontFamily: 'Manrope, sans-serif', background: '#F8FAFC', color: '#111827',
  },
  fieldLabel: { display: 'block', fontSize: 12, fontWeight: 600, color: '#475569', marginBottom: 5 },
  err: { color: '#1f2937', fontSize: 13, marginBottom: 10 },
  btn: {
    display: 'block', width: '100%', padding: '12px',
    background: '#111827', color: '#fff', borderRadius: 10,
    fontWeight: 700, fontSize: 15, fontFamily: 'Poppins, sans-serif',
    cursor: 'pointer', border: 'none', transition: 'background 0.2s',
  },
  wrap:      { minHeight: '100vh', background: '#F8FAFC', fontFamily: 'Manrope, sans-serif', paddingBottom: 40 },
  header:    { background: '#fff', borderBottom: '1px solid #E2E8F0', padding: '18px 32px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', position: 'sticky', top: 0, zIndex: 10 },
  tabs:      { display: 'flex', gap: 0, padding: '0 32px', background: '#fff', borderBottom: '2px solid #E2E8F0' },
  tabBtn:    { padding: '14px 24px', fontSize: 14, fontWeight: 600, fontFamily: 'Poppins, sans-serif', background: 'none', border: 'none', cursor: 'pointer', color: '#64748B', borderBottom: '3px solid transparent', marginBottom: -2 },
  tabBtnActive: { color: '#111827', borderBottomColor: '#111827' },
  searchWrap: { padding: '20px 32px 0', display: 'flex', alignItems: 'center' },
  tableWrap:  { padding: '16px 32px', overflowX: 'auto' },
  table:      { width: '100%', borderCollapse: 'collapse', background: '#fff', borderRadius: 12, overflow: 'hidden', boxShadow: '0 2px 8px rgba(0,0,0,0.06)' },
  th:         { background: '#111827', color: '#fff', fontFamily: 'Poppins, sans-serif', fontWeight: 600, fontSize: 12, padding: '13px 14px', textAlign: 'left', whiteSpace: 'nowrap' },
  tr:         { borderBottom: '1px solid #F1F5F9' },
  td:         { padding: '13px 14px', fontSize: 13, verticalAlign: 'top' },
  badge:      { display: 'inline-block', padding: '3px 10px', borderRadius: 20, fontSize: 11, fontWeight: 600 },
  dateRow:    { display: 'flex', gap: 6, alignItems: 'baseline', marginBottom: 3 },
  dateLabel:  { fontSize: 10, fontWeight: 700, color: '#94A3B8', textTransform: 'uppercase', minWidth: 72 },
  dateVal:    { fontSize: 11, color: '#374151' },
  modalOverlay: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100 },
  modalCard:    { background: '#fff', borderRadius: 12, boxShadow: '0 20px 60px rgba(0,0,0,0.25)', width: '100%', maxWidth: 440, overflow: 'hidden' },
};

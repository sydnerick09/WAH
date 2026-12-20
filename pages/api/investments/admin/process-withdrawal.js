// pages/api/investments/admin/process-withdrawal.js
// Administrator actions on a withdrawal: approve | reject | processing | mark_paid.
//
// Approving does NOT pay. The administrator sends the M-PESA payout manually from
// their own phone/till, then returns here with `mark_paid` and the real M-PESA
// receipt. The state machine itself lives in Postgres (inv_admin_process_withdrawal).
import { db, isAdminRequest, logAdminAction, sendWithdrawalEmail } from '../../../../lib/investments';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TARGET = { approve: 'approved', reject: 'rejected', processing: 'processing', mark_paid: 'paid' };

const MESSAGES = {
  not_found: [404, 'Withdrawal not found.'],
  not_matured: [409, 'The investment has not matured (or has no confirmed payment), so it cannot be approved.'],
  reason_required: [400, 'A reason is required to reject a withdrawal.'],
  receipt_required: [400, 'Enter the real M-PESA payout receipt (8–14 letters/numbers) to mark this withdrawal as paid.'],
  duplicate_receipt: [409, 'That payout receipt has already been used on another withdrawal.'],
  bad_action: [400, 'Unknown action.'],
};

export default async function handler(req, res) {
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ success: false, error: 'Method not allowed.' }); }
  if (!isAdminRequest(req)) return res.status(403).json({ success: false, error: 'Unauthorized' });
  const d = db();
  if (!d) return res.status(503).json({ success: false, error: 'Service unavailable.' });

  const withdrawalId = String(req.body?.withdrawalId || '');
  const action = String(req.body?.action || '');
  if (!UUID_RE.test(withdrawalId)) return res.status(400).json({ success: false, error: 'Invalid withdrawal.' });
  if (!TARGET[action]) return res.status(400).json({ success: false, error: 'Unknown action.' });

  const { data, error } = await d.rpc('inv_admin_process_withdrawal', {
    p_withdrawal_id: withdrawalId, p_action: action, p_admin: 'admin',
    p_notes: String(req.body?.notes || '').slice(0, 500) || null,
    p_receipt: String(req.body?.payoutReceipt || '').slice(0, 30) || null,
  });
  if (error) {
    console.error('[investments/admin/process-withdrawal]', error.message);
    return res.status(500).json({ success: false, error: 'Could not update the withdrawal. Please try again.' });
  }
  if (data?.status === 'invalid_transition') {
    return res.status(409).json({ success: false, error: `This withdrawal is already "${data.current}" and cannot be moved with "${action}".` });
  }
  if (data?.status !== 'ok') {
    const [code, message] = MESSAGES[data?.status] || [409, 'The withdrawal could not be updated.'];
    return res.status(code).json({ success: false, error: message });
  }

  await logAdminAction(d, {
    action: `investment_withdrawal_${action}`, entityId: withdrawalId,
    detail: `${action} → ${TARGET[action]}${req.body?.payoutReceipt ? ` receipt ${String(req.body.payoutReceipt).toUpperCase()}` : ''}${req.body?.notes ? ` — ${String(req.body.notes).slice(0, 120)}` : ''}`,
  });
  sendWithdrawalEmail(d, withdrawalId, TARGET[action]).catch(() => {});
  return res.json({ success: true, withdrawal: data.withdrawal });
}

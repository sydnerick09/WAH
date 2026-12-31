// pages/api/submit-task.js
// Receives multipart/form-data upload, emails file attachment to admin.

import formidable from "formidable";
import fs from "fs";
import { createEmailTransport } from "../../lib/emailTransport";
import { createClient } from "@supabase/supabase-js";
import { verifyToken } from "../../lib/token";

export const config = {
  api: {
    bodyParser: false,
  },
};

function escHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, message: "Method not allowed" });
  }

  // ── 1. Parse multipart form ───────────────────────────────────────────────
  const form = formidable({
    maxFileSize: 5 * 1024 * 1024,
    keepExtensions: true,
  });

  let fields, files;
  try {
    [fields, files] = await form.parse(req);
  } catch (err) {
    console.error("[submit-task] Form parse error:", err);
    return res.status(400).json({ success: false, message: "Failed to parse upload." });
  }

  // ── 2. Extract fields safely ──────────────────────────────────────────────
  const get = (f) => (Array.isArray(fields[f]) ? fields[f][0] : fields[f] || "N/A");
  const taskId    = get("taskId");
  const taskTitle = get("taskTitle") || "Unknown Task";
  const taskPayment  = get("taskPayment");
  const taskCategory = get("taskCategory");
  const userId    = get("userId");
  const userEmail = get("userEmail");
  const userName  = get("userName");
  const note      = get("note");
  const correctionSubmissionId = get("correctionSubmissionId") !== "N/A" ? String(get("correctionSubmissionId")) : "";

  // ── 2a. Authenticate: in production derive the user id from the signed token
  // so a submission can never be attributed to another user via a spoofed form
  // field. (Local dev has no token/DB, so this is skipped there.)
  let effectiveUserId = userId;
  if (process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
    const uid = verifyToken(get("authToken"));
    if (!uid) return res.status(401).json({ success: false, message: "Please sign in again." });
    effectiveUserId = uid;
    try {
      const holdDb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
      const { data: holdUser } = await holdDb.from("users").select("task_submissions").eq("id", effectiveUserId).maybeSingle();
      if (holdUser?.task_submissions?._agent?.status === "active") return res.status(403).json({ success: false, message: "Agent accounts cannot submit ordinary tasks." });
      if (holdUser?.task_submissions?._suspended) {
        return res.status(403).json({ success: false, message: "Your account is on hold. You can still view your balance and request a withdrawal, but earning activities are paused until the hold is released." });
      }

      // ── Daily task limit: max 3 completed submissions per rolling 24 hours ──
      // Server-side only so it cannot be bypassed by refresh / re-login.
      // Submissions are stored in users.task_submissions as a map of taskId → { submittedAt }.
      const sinceMs = Date.now() - 24 * 60 * 60 * 1000;
      const subsMap = holdUser?.task_submissions || {};
      let recentCount = 0;
      for (const [k, v] of Object.entries(subsMap)) {
        if (k.startsWith("_")) continue; // skip meta keys (_agent, _suspended, etc.)
        const ts = v && v.submittedAt ? new Date(v.submittedAt).getTime() : 0;
        if (ts >= sinceMs) recentCount += 1;
      }
      if (recentCount >= 3) {
        return res.status(429).json({
          success: false,
          message: "You have reached the limit of 3 tasks in a 24-hour period. Please try again after the restriction period elapses.",
        });
      }
    } catch (_) { /* continue only if the hold status cannot be checked */ }
  }

  // ── 2b. Proposal gate, regular tasks require an APPROVED application ──────
  // Offer tasks (offer_…) are exempt. Best-effort: if the DB isn't configured we
  // can't verify, so we don't block (matches the rest of this endpoint).
  const isOfferTask = String(taskId || "").startsWith("offer_") || String(taskId || "").includes("~");
  if (!isOfferTask && taskId && taskId !== "N/A" && effectiveUserId && effectiveUserId !== "N/A"
      && process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
    try {
      const gate = createClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL,
        process.env.SUPABASE_SERVICE_ROLE_KEY,
        { auth: { persistSession: false } }
      );
      const { data: appRow, error: appErr } = await gate.from("applications")
        .select("status").eq("user_id", effectiveUserId).eq("task_id", String(taskId))
        .eq("status", "approved").limit(1).maybeSingle();
      // Only block when we can positively confirm there is no approved proposal.
      if (!appErr && !appRow) {
        return res.status(403).json({ success: false, message: "An approved proposal is required before you can submit this task." });
      }
    } catch (_) { /* verification unavailable, fall through */ }
  }

  // Format the task's payment for the email (so admin sees what the task costs)
  const paymentNum = Number(taskPayment);
  const paymentDisplay =
    taskPayment && taskPayment !== "N/A" && !Number.isNaN(paymentNum)
      ? `KES ${paymentNum.toLocaleString("en-KE")}`
      : "N/A";

  // ── 3. Get uploaded file ──────────────────────────────────────────────────
  const uploadedFile = files.file?.[0] || files.file;
  if (!uploadedFile) {
    return res.status(400).json({ success: false, message: "No file received." });
  }

  const filePath = uploadedFile.filepath;
  const fileName = uploadedFile.originalFilename || `submission-${Date.now()}`;
  const mimeType = uploadedFile.mimetype || "application/octet-stream";

  // ── 4. Validate file type, no images (matches client-side restriction) ───
  const allowedTypes = [
    "application/pdf",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.ms-excel",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.ms-powerpoint",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "text/plain",
    "text/csv",
    "audio/mpeg",
    "audio/mp3",
    "video/mp4",
    "application/zip",
    "application/x-rar-compressed",
    "application/vnd.rar",
    // images (screenshots of completed work)
    "image/png",
    "image/jpeg",
    "image/jpg",
    "image/gif",
    "image/webp",
  ];

  if (!allowedTypes.includes(mimeType)) {
    try { fs.unlinkSync(filePath); } catch (_) {}
    return res.status(400).json({ success: false, message: "Unsupported file type. Please upload a document, image, audio, video or zip." });
  }

  // ── 5. Read file ──────────────────────────────────────────────────────────
  let fileBuffer;
  try {
    fileBuffer = await fs.promises.readFile(filePath);
  } catch (err) {
    console.error("[submit-task] File read error:", err);
    return res.status(500).json({ success: false, message: "File processing failed." });
  }

  // ── 6. Gmail SMTP transport ───────────────────────────────────────────────────
  let transporter = null;
  try { transporter = createEmailTransport('admin'); }
  catch (err) { console.error('[submit-task] Gmail SMTP configuration error:', err?.message || err); }

  const destination = process.env.NOTIFY_EMAIL || process.env.ADMIN_EMAIL || process.env.SMTP_REPLY_TO_EMAIL || "businesshub.comke@gmail.com";

  // ── 7. Send email ─────────────────────────────────────────────────────────
  const mailOptions = {
    to: destination,
    replyTo: userEmail && userEmail !== "N/A" ? userEmail : undefined,
    subject: `${correctionSubmissionId ? "[Corrected Task Submission]" : "[Task Submission]"} ${taskTitle} (${paymentDisplay}), ${userName !== "N/A" ? userName : "User " + userId}`,
    html: `
      <h2>New Task Submission</h2>
      <table cellpadding="8" style="border-collapse:collapse;font-family:Inter,sans-serif;font-size:14px;">
        <tr><td><strong>Task ID</strong></td><td>${escHtml(taskId)}</td></tr>
        <tr><td><strong>Task Title</strong></td><td>${escHtml(taskTitle)}</td></tr>
        <tr><td><strong>Task Payment</strong></td><td><strong style="color:#374151;">${escHtml(paymentDisplay)}</strong></td></tr>
        <tr><td><strong>Category</strong></td><td>${escHtml(taskCategory)}</td></tr>
        <tr><td><strong>Name</strong></td><td>${escHtml(userName)}</td></tr>
        <tr><td><strong>User ID</strong></td><td>${escHtml(userId)}</td></tr>
        <tr><td><strong>User Email</strong></td><td>${escHtml(userEmail)}</td></tr>
        <tr><td valign="top"><strong>Note</strong></td><td><pre style="margin:0;font-family:inherit;white-space:pre-wrap;">${escHtml(note)}</pre></td></tr>
        <tr><td><strong>File Name</strong></td><td>${escHtml(fileName)}</td></tr>
        <tr><td><strong>Submitted At</strong></td><td>${new Date().toLocaleString("en-KE")}</td></tr>
      </table>
      <p>The submitted file is attached.</p>
    `,
    attachments: [{ filename: fileName, content: fileBuffer, contentType: mimeType }],
  };

  let emailSent = Boolean(transporter);
  try {
    if (!transporter) throw new Error('Gmail SMTP is not configured.');
    await transporter.sendMail(mailOptions);
    console.log(`[submit-task] Email sent to ${destination}`);
  } catch (err) {
    emailSent = false;
    console.error("[submit-task] Email send error:", err);
  }

  // Auto-reply confirmation to the client uses the no-reply sender.
  if (userEmail && userEmail !== "N/A") {
    let clientTransporter;
    try {
      clientTransporter = createEmailTransport("noreply");
      await clientTransporter.sendMail({
        to: userEmail,
        subject: `We received your submission, ${taskTitle}`,
        html: `
          <div style="font-family:Inter,Arial,sans-serif;font-size:15px;color:#111827;line-height:1.6;">
            <p>Hi ${escHtml(userName !== "N/A" ? userName : "there")},</p>
            <p>Thank you, we’ve received your submission for <strong>${escHtml(taskTitle)}</strong> with your attached file <strong>${escHtml(fileName)}</strong>. Our team will review it and get back to you.</p>
            <p>Warm regards,<br/>The Gweno Hub Team</p>
          </div>`,
      });
    } catch (err) {
      console.error("[submit-task] client auto-reply error:", err.message);
    } finally {
      try { clientTransporter.close(); } catch (_) {}
    }
  }

  // ── 7b. Log the submission for admin review (approve/reject) ───────────────
  // Best-effort: if the `submissions` table or DB isn't configured, submission
  // still succeeds, this just won't appear in the admin review list.
  try {
    if (process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
      const db = createClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL,
        process.env.SUPABASE_SERVICE_ROLE_KEY,
        { auth: { persistSession: false } }
      );
      if (correctionSubmissionId) {
        // Only the owner can resubmit, and only while that exact submission is awaiting correction.
        const { data: prior, error: priorErr } = await db.from("submissions")
          .select("id,user_id,task_id,status")
          .eq("id", correctionSubmissionId)
          .eq("user_id", effectiveUserId)
          .eq("task_id", String(taskId))
          .maybeSingle();
        if (priorErr || !prior || prior.status !== "correction") {
          return res.status(403).json({ success: false, message: "This submission is not available for correction. Please open the correction link from your email." });
        }
        const { error: updateErr } = await db.from("submissions").update({
          user_email: userEmail !== "N/A" ? userEmail : null,
          user_name: userName !== "N/A" ? userName : null,
          task_title: taskTitle,
          reward: !Number.isNaN(paymentNum) ? paymentNum : 0,
          note: note !== "N/A" ? note : "",
          status: "pending",
          reason: "",
          updated_at: new Date().toISOString(),
        }).eq("id", correctionSubmissionId);
        if (updateErr) throw updateErr;
      } else {
        await db.from("submissions").insert({
          user_id: effectiveUserId !== "N/A" ? effectiveUserId : null,
          user_email: userEmail !== "N/A" ? userEmail : null,
          user_name: userName !== "N/A" ? userName : null,
          task_id: taskId !== "N/A" ? taskId : null,
          task_title: taskTitle,
          reward: !Number.isNaN(paymentNum) ? paymentNum : 0,
          note: note !== "N/A" ? note : "",
          status: "pending",
        });
      }

      // Offer tasks are one-submission-only, mark claimed so the offer is
      // removed from everyone else's dashboard once someone submits it.
      if (taskId && taskId !== "N/A" && taskId.startsWith("offer_")) {
        const { data: t } = await db.from("tasks").select("claimed").eq("id", taskId).maybeSingle();
        if (t) await db.from("tasks").update({ claimed: Number(t.claimed || 0) + 1 }).eq("id", taskId);
      }

      // Community (user-posted) task: notify the CREATOR that work was submitted
      // for their review. Creator id is encoded in the task id ("<uid>~<rand>").
      if (taskId && taskId !== "N/A" && taskId.includes("~")) {
        const creatorId = taskId.split("~")[0];
        try {
          const { data: cu } = await db.from("users").select("task_submissions").eq("id", creatorId).maybeSingle();
          if (cu) {
            const subs = { ...(cu.task_submissions || {}) };
            const list = Array.isArray(subs._notifs) ? subs._notifs : [];
            list.unshift({ id: `${Date.now()}${Math.random().toString(36).slice(2, 6)}`, type: "submission", title: "New submission to review", body: `${userName !== "N/A" ? userName : "A worker"} submitted work for "${taskTitle}". Review it in Pending Reviews.`, read: false, at: Date.now() });
            subs._notifs = list.slice(0, 40);
            await db.from("users").update({ task_submissions: subs }).eq("id", creatorId);
          }
        } catch (_) { /* best-effort */ }
      }
    }
  } catch (err) {
    console.error("[submit-task] submission log error:", err.message);
  }

  try { transporter?.close(); } catch (_) {}

  // ── 8. Cleanup temp file ───────────────────────────────────────────────────
  try { await fs.promises.unlink(filePath); } catch (_) {}

  return res.status(200).json({ success: true, emailSent });
}

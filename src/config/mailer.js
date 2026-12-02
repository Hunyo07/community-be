import nodemailer from 'nodemailer';
import { env } from './env.js';

// This file configures Gmail email sending for OTPs and account status notices.
// Exported helpers check credentials and send the different message types the app needs.

// Nodemailer transport that sends mail through Gmail using app credentials from env.
export const mailer = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: env.mail.user,
    pass: env.mail.appPassword
  },
  tls: {
    rejectUnauthorized: !env.mail.allowSelfSigned
  }
});

// Stops email sends early if Gmail credentials are missing from the environment.
export const assertMailerConfigured = () => {
  if (!env.mail.user || !env.mail.appPassword) {
    throw Object.assign(
      new Error('Gmail OTP is not configured. Add GMAIL_USER and GMAIL_APP_PASSWORD to server/.env, then restart the server.'),
      { statusCode: 503 }
    );
  }
};

// Sends the one-time password email used during resident registration.
export const sendOtpEmail = async ({ to, otp }) => {
  assertMailerConfigured();

  try {
    await mailer.sendMail({
      from: `"CommUnity Registration" <${env.mail.user}>`,
      to,
      subject: 'Your CommUnity registration OTP',
      text: `Your CommUnity verification code is ${otp}. It expires in ${env.mail.otpExpiresMinutes} minutes.`,
      html: `
        <div style="font-family:Arial,sans-serif;color:#1F2937">
          <h2 style="color:#174F82">CommUnity email verification</h2>
          <p>Your one-time password is:</p>
          <p style="font-size:28px;font-weight:700;letter-spacing:4px;color:#174F82">${otp}</p>
          <p>This code expires in ${env.mail.otpExpiresMinutes} minutes.</p>
        </div>
      `
    });
  } catch (error) {
    if (error.message?.includes('self-signed certificate')) {
      throw Object.assign(
        new Error('Gmail SMTP certificate is not trusted by Node. For local development, set GMAIL_ALLOW_SELF_SIGNED=true in server/.env and restart the server.'),
        { statusCode: 503 }
      );
    }

    throw error;
  }
};

// Sends the one-time password email used when a user resets their password.
export const sendPasswordResetOtpEmail = async ({ to, otp }) => {
  assertMailerConfigured();

  try {
    await mailer.sendMail({
      from: `"CommUnity Security" <${env.mail.user}>`,
      to,
      subject: 'Your CommUnity password reset OTP',
      text: `Your CommUnity password reset code is ${otp}. It expires in ${env.mail.otpExpiresMinutes} minutes.`,
      html: `
        <div style="font-family:Arial,sans-serif;color:#1F2937">
          <h2 style="color:#174F82">CommUnity password reset</h2>
          <p>Use this one-time password to reset your account password:</p>
          <p style="font-size:28px;font-weight:700;letter-spacing:4px;color:#174F82">${otp}</p>
          <p>This code expires in ${env.mail.otpExpiresMinutes} minutes.</p>
        </div>
      `
    });
  } catch (error) {
    if (error.message?.includes('self-signed certificate')) {
      throw Object.assign(
        new Error('Gmail SMTP certificate is not trusted by Node. For local development, set GMAIL_ALLOW_SELF_SIGNED=true in server/.env and restart the server.'),
        { statusCode: 503 }
      );
    }

    throw error;
  }
};

// Keeps resident-supplied and staff-supplied text from being treated as HTML.
const escapeHtml = (value) => String(value ?? '')
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#39;');

// Drops blank checklist labels before they are written into an email.
const checklistLabels = (failedChecks) => (Array.isArray(failedChecks) ? failedChecks : [])
  .map((item) => String(item ?? '').trim())
  .filter(Boolean);

// Emails a resident when staff approve, reject, or ask them to correct their account.
export const sendAccountStatusEmail = async ({
  to,
  name,
  status,
  reason = '',
  failedChecks = []
}) => {
  assertMailerConfigured();

  const approved = status === 'Active' || status === 'Verified';
  const safeName = String(name ?? '').trim() || 'Resident';
  const detail = String(reason ?? '').trim();
  const checks = checklistLabels(failedChecks);
  const explainsDecision = status === 'Rejected' || status === 'Needs Correction';

  let subject = 'Your CommUnity account update';
  let message = `Your resident account status is now ${status}.`;
  let description = '';

  if (approved) {
    subject = 'Your CommUnity account has been approved';
    message = 'Your resident account has been approved. You can now sign in to CommUnity and submit document requests.';
  } else if (status === 'Rejected') {
    subject = 'Your CommUnity residence registration was rejected';
    message = 'Your resident account registration was rejected after document review. Your account stays inactive, so you cannot sign in.';
    description = detail || 'Please contact your barangay office for assistance.';
  } else if (status === 'Needs Correction') {
    message = 'Your resident account needs correction before approval.';
    description = detail || 'Please upload a clearer selfie with your valid ID or contact your barangay office.';
  } else if (detail) {
    message = `${message} Reason: ${detail}`;
  }

  const textParts = [`Hello ${safeName},`, '', message];
  if (explainsDecision) {
    textParts.push('', 'Description:', description);
  }
  if (explainsDecision && checks.length > 0) {
    textParts.push('', 'Items that did not pass:', ...checks.map((item) => `- ${item}`));
  }

  const descriptionHtml = explainsDecision
    ? `<h3 style="margin:24px 0 8px;font-size:16px">Description</h3><p>${escapeHtml(description)}</p>`
    : '';
  const checksHtml = explainsDecision && checks.length > 0
    ? `<h3 style="margin:24px 0 8px;font-size:16px">Items that did not pass</h3><ul>${checks.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`
    : '';

  await mailer.sendMail({
    from: `"CommUnity Verification" <${env.mail.user}>`,
    to,
    subject,
    text: textParts.join('\n'),
    html: `
      <div style="font-family:Arial,sans-serif;color:#1F2937">
        <h2 style="color:#174F82">CommUnity account verification</h2>
        <p>Hello ${escapeHtml(safeName)},</p>
        <p>${escapeHtml(message)}</p>
        ${descriptionHtml}
        ${checksHtml}
      </div>
    `
  });
};

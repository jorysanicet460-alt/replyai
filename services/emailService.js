// services/emailService.js — Wrapper Resend + templates HTML
const axios = require('axios');
const fs    = require('fs');
const path  = require('path');

const RESEND_URL     = 'https://api.resend.com/emails';
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const FROM_EMAIL     = process.env.FROM_EMAIL || 'ReplyAI <no-reply@answersly.app>';
const APP_URL        = process.env.APP_URL    || 'https://answersly.app';

// Garde-fou : refuser explicitement onboarding@resend.dev en production
if (/resend\.dev/i.test(FROM_EMAIL)) {
  console.warn('[Email] ⚠️  FROM_EMAIL utilise resend.dev — bloqué en mode test. Configure ton domaine vérifié dans .env');
}

const LOG_FILE = path.join(__dirname, '..', 'data', 'email_log.json');

// ── Logging persistant des emails envoyés ────────────────────────────────────
function logEmail(entry) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    let log = [];
    try { log = JSON.parse(fs.readFileSync(LOG_FILE, 'utf8')); } catch {}
    log.push({ ts: Date.now(), ...entry });
    fs.writeFileSync(LOG_FILE, JSON.stringify(log.slice(-500), null, 2));
  } catch (e) { /* silent */ }
}

// ── sendEmail générique avec retry ────────────────────────────────────────────
async function sendEmail(to, subject, html, text) {
  if (!RESEND_API_KEY) {
    console.warn('[Email] RESEND_API_KEY manquante — envoi simulé');
    logEmail({ to, subject, status: 'skipped', reason: 'missing_api_key' });
    return { success: false, skipped: true };
  }

  const payload = {
    from:    FROM_EMAIL,
    to:      Array.isArray(to) ? to : [to],
    subject,
    html,
    text:    text || stripHtml(html),
  };

  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { data } = await axios.post(RESEND_URL, payload, {
        headers: {
          'Authorization': `Bearer ${RESEND_API_KEY}`,
          'Content-Type':  'application/json',
        },
        timeout: 10000,
      });
      console.log(`[Email] ✓ "${subject}" → ${to}  from=${FROM_EMAIL}  id=${data.id}`);
      logEmail({ to, subject, from: FROM_EMAIL, status: 'sent', id: data.id, attempt });
      return { success: true, id: data.id };
    } catch (err) {
      lastErr = err;
      const status = err.response?.status;
      const body   = err.response?.data;
      console.warn(`[Email] tentative ${attempt}/2 échouée  (status=${status})`);
      if (body) console.warn('[Email] Resend response :', JSON.stringify(body, null, 2));
      else      console.warn('[Email] Erreur réseau :', err.message);
      if (attempt < 2) await sleep(800);
    }
  }
  const finalDetail = lastErr.response?.data?.message
                   || lastErr.response?.data?.name
                   || lastErr.message;
  const finalStatus = lastErr.response?.status;
  console.error(`[Email] ✗ Échec final → ${to} (${subject})  status=${finalStatus}  : ${finalDetail}`);
  logEmail({
    to, subject, from: FROM_EMAIL,
    status: 'failed',
    http_status: finalStatus,
    error: finalDetail,
    body: lastErr.response?.data,
  });
  return { success: false, status: finalStatus, error: finalDetail };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const stripHtml = h => String(h || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
const escapeHtml = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ── Layout HTML commun ────────────────────────────────────────────────────────
function layout(content) {
  return `<!DOCTYPE html>
<html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:32px 16px;background:#f6f7fb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Oxygen,Ubuntu,sans-serif;color:#1f2937;">
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="max-width:520px;width:100%;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(15,23,42,0.06);">
    <tr><td style="padding:28px 32px 8px;">
      <div style="display:flex;align-items:center;gap:8px;">
        <div style="width:36px;height:36px;background:linear-gradient(135deg,#6366f1,#a855f7);border-radius:10px;text-align:center;line-height:36px;color:#fff;font-weight:700;font-size:18px;">R</div>
        <span style="font-size:18px;font-weight:800;letter-spacing:-0.01em;color:#111827;">ReplyAI</span>
      </div>
    </td></tr>
    ${content}
    <tr><td style="padding:24px 32px 32px;border-top:1px solid #f1f2f7;text-align:center;">
      <p style="margin:0;color:#9ca3af;font-size:12px;line-height:1.5;">
        Tu reçois cet email parce que tu as un compte sur ReplyAI.<br>
        <a href="${APP_URL}" style="color:#6366f1;text-decoration:none;">${APP_URL.replace(/^https?:\/\//, '')}</a>
      </p>
    </td></tr>
  </table>
</body></html>`;
}

function button(label, url) {
  return `<a href="${url}" style="display:inline-block;background:linear-gradient(135deg,#6366f1,#8b5cf6);color:#ffffff;padding:14px 28px;border-radius:10px;text-decoration:none;font-weight:600;font-size:15px;">${label}</a>`;
}

// ── Welcome email ─────────────────────────────────────────────────────────────
async function sendWelcomeEmail(to) {
  const html = layout(`
    <tr><td style="padding:8px 32px 0;">
      <h1 style="margin:16px 0 8px;font-size:24px;color:#111827;letter-spacing:-0.01em;">Bienvenue sur ReplyAI 🎉</h1>
      <p style="margin:0;color:#4b5563;font-size:15px;line-height:1.65;">
        Ton compte est créé. Tu peux maintenant générer des réponses claires et adaptées à n'importe quel email en quelques secondes.
      </p>
    </td></tr>
    <tr><td style="padding:24px 32px;text-align:center;">${button('Accéder à l\'app →', APP_URL)}</td></tr>
    <tr><td style="padding:0 32px 16px;">
      <h3 style="margin:0 0 12px;color:#374151;font-size:14px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;">En 3 étapes</h3>
      <ol style="margin:0;padding-left:20px;color:#4b5563;font-size:14px;line-height:1.85;">
        <li>Colle un message reçu (email, SMS, Slack…)</li>
        <li>Choisis un objectif et un ton</li>
        <li>L'IA rédige la réponse parfaite — prête à envoyer</li>
      </ol>
    </td></tr>
    <tr><td style="padding:8px 32px 24px;">
      <p style="margin:0;color:#9ca3af;font-size:13px;line-height:1.5;">
        Une question ? Réponds simplement à cet email, on lit tout.
      </p>
    </td></tr>`);

  return sendEmail(to, 'Bienvenue sur ReplyAI 🎉', html);
}

// ── Reset password email ──────────────────────────────────────────────────────
async function sendResetPasswordEmail(to, token) {
  const url = `${APP_URL}/?reset=${encodeURIComponent(token)}`;
  const html = layout(`
    <tr><td style="padding:8px 32px 0;">
      <h1 style="margin:16px 0 8px;font-size:22px;color:#111827;letter-spacing:-0.01em;">Réinitialiser ton mot de passe</h1>
      <p style="margin:0;color:#4b5563;font-size:15px;line-height:1.65;">
        Tu as demandé à réinitialiser ton mot de passe ReplyAI.<br>
        Clique sur le bouton ci-dessous pour en choisir un nouveau&nbsp;:
      </p>
    </td></tr>
    <tr><td style="padding:24px 32px;text-align:center;">${button('Réinitialiser mon mot de passe', url)}</td></tr>
    <tr><td style="padding:0 32px 24px;">
      <p style="margin:0 0 12px;color:#9ca3af;font-size:13px;line-height:1.6;">
        Le lien expire dans <strong style="color:#6b7280;">1 heure</strong>.<br>
        Si le bouton ne fonctionne pas, copie cette URL dans ton navigateur :
      </p>
      <p style="margin:0;padding:10px 12px;background:#f6f7fb;border-radius:8px;color:#6366f1;font-size:12px;word-break:break-all;font-family:ui-monospace,monospace;">
        ${escapeHtml(url)}
      </p>
      <p style="margin:18px 0 0;color:#9ca3af;font-size:12px;line-height:1.55;">
        Tu n'es pas à l'origine de cette demande&nbsp;? Tu peux ignorer cet email — ton mot de passe ne sera pas modifié.
      </p>
    </td></tr>`);

  return sendEmail(to, 'Réinitialisation de votre mot de passe', html);
}

module.exports = { sendEmail, sendWelcomeEmail, sendResetPasswordEmail };

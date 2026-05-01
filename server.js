require('dotenv').config();
const express  = require('express');
const axios    = require('axios');
const cors     = require('cors');
const bcrypt   = require('bcryptjs');
const jwt      = require('jsonwebtoken');
const crypto   = require('crypto');
const fs       = require('fs');
const path     = require('path');
const { sendWelcomeEmail, sendResetPasswordEmail } = require('./services/emailService');

const app  = express();
const PORT       = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET;
const JWT_EXPIRY = '7d';

if (!JWT_SECRET) {
  console.error('[ReplyAI] FATAL: JWT_SECRET manquant dans .env');
  process.exit(1);
}

// ── Storage : JSON file ──────────────────────────────────────────────────────
const DATA_DIR   = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

function loadUsers() {
  try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); }
  catch { return []; }
}
function saveUsers(users) {
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), 'utf8');
}

// ── Middleware ────────────────────────────────────────────────────────────────
app.use(express.json({ limit: '20kb' }));
app.use(cors({ origin: '*', methods: ['POST', 'GET', 'OPTIONS'] }));

// ── Auth middleware ──────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Non authentifié.' });
  }
  try {
    const token   = auth.slice(7);
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch {
    return res.status(401).json({ error: 'Session expirée — reconnecte-toi.' });
  }
}

// Optional auth — req.user défini SI token valide, sinon null
function optionalAuth(req, res, next) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    try {
      const decoded = jwt.verify(auth.slice(7), JWT_SECRET);
      req.user = decoded;
    } catch { /* token invalide → traité comme anonyme */ }
  }
  next();
}

// ── Validation helpers ───────────────────────────────────────────────────────
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validateCredentials(email, password) {
  if (!email || !password)             return 'Email et mot de passe requis.';
  if (typeof email !== 'string')       return 'Email invalide.';
  if (typeof password !== 'string')    return 'Mot de passe invalide.';
  email = email.trim().toLowerCase();
  if (!EMAIL_RE.test(email))           return 'Format d\'email invalide.';
  if (email.length > 254)              return 'Email trop long.';
  if (password.length < 6)             return 'Mot de passe trop court (6 caractères min).';
  if (password.length > 72)            return 'Mot de passe trop long (72 caractères max).';
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// AUTH ROUTES
// ─────────────────────────────────────────────────────────────────────────────

// POST /api/register
app.post('/api/register', async (req, res) => {
  const error = validateCredentials(req.body.email, req.body.password);
  if (error) return res.status(400).json({ error });

  const email    = req.body.email.trim().toLowerCase();
  const password = req.body.password;

  const users = loadUsers();
  if (users.find(u => u.email === email)) {
    return res.status(409).json({ error: 'Un compte existe déjà avec cet email.' });
  }

  const hash = await bcrypt.hash(password, 10);
  users.push({
    id:            Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    email,
    password_hash: hash,
    created_at:    Date.now(),
  });
  saveUsers(users);

  // Email de bienvenue — fire-and-forget (n'empêche pas la création du compte)
  sendWelcomeEmail(email).catch(err => console.warn('[Email] Welcome failed:', err.message));

  return res.status(201).json({
    success: true,
    message: 'Compte créé avec succès. Tu peux maintenant te connecter.',
  });
});

// POST /api/forgot-password
// Toujours 200 pour éviter l'email enumeration (ne révèle pas si l'email existe)
app.post('/api/forgot-password', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!email || !EMAIL_RE.test(email)) {
    return res.status(400).json({ error: 'Email invalide.' });
  }

  const users = loadUsers();
  const user  = users.find(u => u.email === email);

  if (user) {
    const token   = crypto.randomBytes(32).toString('hex');
    const expires = Date.now() + 60 * 60 * 1000; // 1 heure
    user.reset_token   = token;
    user.reset_expires = expires;
    saveUsers(users);

    sendResetPasswordEmail(email, token)
      .catch(err => console.warn('[Email] Reset failed:', err.message));
  } else {
    // On simule un délai léger pour homogénéiser le timing
    await new Promise(r => setTimeout(r, 200));
  }

  return res.json({
    success: true,
    message: 'Si un compte existe pour cet email, un lien de réinitialisation vient d\'être envoyé.',
  });
});

// POST /api/reset-password
app.post('/api/reset-password', async (req, res) => {
  const { token, password } = req.body;

  if (!token || typeof token !== 'string') {
    return res.status(400).json({ error: 'Token manquant.' });
  }
  if (!password || typeof password !== 'string') {
    return res.status(400).json({ error: 'Mot de passe requis.' });
  }
  if (password.length < 6)  return res.status(400).json({ error: 'Mot de passe trop court (6 caractères min).' });
  if (password.length > 72) return res.status(400).json({ error: 'Mot de passe trop long.' });

  const users = loadUsers();
  const user  = users.find(u => u.reset_token === token);
  if (!user) return res.status(400).json({ error: 'Lien invalide ou déjà utilisé.' });

  if (!user.reset_expires || Date.now() > user.reset_expires) {
    delete user.reset_token;
    delete user.reset_expires;
    saveUsers(users);
    return res.status(400).json({ error: 'Lien expiré — demande un nouveau lien.' });
  }

  user.password_hash = await bcrypt.hash(password, 10);
  delete user.reset_token;
  delete user.reset_expires;
  saveUsers(users);

  return res.json({ success: true, message: 'Mot de passe modifié avec succès.' });
});

// POST /api/login
app.post('/api/login', async (req, res) => {
  const error = validateCredentials(req.body.email, req.body.password);
  if (error) return res.status(400).json({ error });

  const email    = req.body.email.trim().toLowerCase();
  const password = req.body.password;

  const user = loadUsers().find(u => u.email === email);
  if (!user) return res.status(401).json({ error: 'Email ou mot de passe incorrect.' });

  const ok = await bcrypt.compare(password, user.password_hash);
  if (!ok)  return res.status(401).json({ error: 'Email ou mot de passe incorrect.' });

  const token = jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, { expiresIn: JWT_EXPIRY });
  return res.json({ token, user: { id: user.id, email: user.email } });
});

// GET /api/me — vérifier session active
app.get('/api/me', requireAuth, (req, res) => {
  return res.json({ user: { id: req.user.id, email: req.user.email } });
});

// POST /api/logout — purement client-side mais on offre l'endpoint
app.post('/api/logout', (_, res) => res.json({ success: true }));

// ─────────────────────────────────────────────────────────────────────────────
// AI GENERATION (auth required)
// ─────────────────────────────────────────────────────────────────────────────

const cache    = new Map();
const CACHE_TTL = 10 * 60 * 1000;
const CACHE_MAX = 100;
function cacheGet(k) {
  const h = cache.get(k);
  if (!h) return null;
  if (Date.now() - h.ts > CACHE_TTL) { cache.delete(k); return null; }
  return h.data;
}
function cacheSet(k, d) {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(k, { data: d, ts: Date.now() });
}

const OBJECTIVE = {
  refuser:  'refuser poliment mais fermement',
  negocier: 'négocier les termes en proposant une contre-offre',
  relancer: 'relancer sans paraître insistant',
  repondre: 'répondre de façon appropriée et constructive',
  client:   'répondre à un client avec professionnalisme et empathie',
  demande:  'gérer une demande avec clarté et efficacité',
};
const TONE = {
  professionnel: 'professionnel et formel',
  amical:        'amical, chaleureux et accessible',
  direct:        'direct, concis et assertif',
};

// Étiquettes humaines pour les clés de contexte structuré envoyées par le frontend
const CONTEXT_LABELS = {
  date:            'Date',
  time:            'Heure',
  place:           'Lieu / plateforme',
  details:         'Détails du projet',
  objective_extra: 'Objectif visé',
  amount:          'Montant',
  conditions:      'Conditions',
  issue:           'Cause identifiée',
  resolution:      'Solution envisagée',
};

function buildContextBlock(context) {
  if (!context || typeof context !== 'object') return '';
  const lines = [];
  for (const [key, label] of Object.entries(CONTEXT_LABELS)) {
    const v = typeof context[key] === 'string' ? context[key].trim() : '';
    if (v) lines.push(`- ${label} : ${v}`);
  }
  if (!lines.length) return '';
  return `

📌 PRÉCISIONS FOURNIES PAR L'UTILISATEUR (à utiliser fidèlement, telles quelles) :
${lines.join('\n')}
`;
}

const ANTI_HALLUCINATION_RULES = `🔒 RÈGLES STRICTES — À RESPECTER ABSOLUMENT :
1. NE JAMAIS inventer d'informations qui ne sont PAS présentes dans :
   (a) le message original reçu, OU
   (b) les précisions fournies par l'utilisateur (intention + champs structurés).
2. Pour toute info manquante (date, heure, lieu, montant, nom, échéance, etc.) :
   → ne la devine JAMAIS, ne la crée JAMAIS
   → utilise une formulation neutre, OU invite l'utilisateur à préciser.
   Exemples acceptables :
     • "Merci de me confirmer vos disponibilités."
     • "Nous pouvons organiser cela selon vos préférences."
     • "N'hésitez pas à me préciser le créneau qui vous arrange."
     • "Je reste à votre disposition pour convenir des modalités."
3. STRICTEMENT INTERDIT : ajouter des détails spécifiques non fournis
   (ex : "lundi", "14h", "demain matin", "150€", "à mon bureau", etc.)
   si ces détails n'apparaissent ni dans le message reçu ni dans les précisions.
4. Reste fidèle au contenu et à l'esprit du message initial.
5. Priorité absolue : FIABILITÉ > créativité. En cas de doute, reste neutre.`;

function buildGeneratePrompt(message, objective, tone, intent, context) {
  const intentBlock = intent && intent.trim() ? `

⚡ INTENTION SPÉCIFIQUE DE L'UTILISATEUR (PRIORITÉ ABSOLUE) :
"""
${intent.trim()}
"""

⚠️  CETTE INTENTION PRIME SUR TOUT LE RESTE. Ta réponse DOIT explicitement refléter cette intention concrète (chiffres, conditions, demandes spécifiques) tout en respectant l'objectif et le ton demandés. Ne contourne pas, ne minimise pas, ne reformule pas vaguement — intègre l'intention de manière claire et naturelle dans le corps de l'email.
` : '';

  const contextBlock = buildContextBlock(context);

  return `Tu es un assistant de rédaction d'emails professionnel, spécialisé dans des réponses fiables et adaptées.

${ANTI_HALLUCINATION_RULES}

MESSAGE REÇU PAR L'UTILISATEUR :
"""
${message}
"""

PARAMÈTRES :
- Objectif : ${OBJECTIVE[objective] || objective}
- Ton : ${TONE[tone] || tone}
- Langue : Français uniquement
${contextBlock}${intentBlock}
MISSION :
Génère un email structuré complet en réponse à ce message, en respectant strictement les RÈGLES STRICTES ci-dessus. Toutes les précisions fournies par l'utilisateur DOIVENT être intégrées telles quelles dans la réponse — ne les ignore jamais, ne les reformule pas vaguement.

Réponds UNIQUEMENT avec un objet JSON valide (aucun markdown, aucune balise code, aucun texte avant ou après) :
{
  "subject": "Objet de l'email — concis, descriptif, 5 à 10 mots",
  "body": "Corps complet de l'email avec salutation initiale, contenu structuré en paragraphes, et formule de politesse finale. Utilise \\n\\n entre les paragraphes pour la lisibilité.",
  "tone_explanation": "Une seule phrase qui explique la stratégie/angle adopté dans cette réponse",
  "alternative_versions": [
    "<body complet de la variante COURTE — 2 à 3 phrases max, salutation + essentiel + formule de politesse>",
    "<body complet de la variante FORMELLE — registre soutenu, formules de politesse appuyées>",
    "<body complet de la variante DIRECTE — concise et assertive, sans fioritures>"
  ]
}

RÈGLES IMPÉRATIVES :
- Les éléments entre <...> sont des descriptions à remplacer par le contenu réel
- N'inclus JAMAIS les mots "Version COURTE", "Version FORMELLE" ou "Version DIRECTE" dans les valeurs JSON
- Chaque variante = directement le corps de l'email (salutation + corps + formule de politesse)
- Aucun placeholder entre crochets dans la sortie — texte 100% prêt à envoyer
- Les 3 variantes doivent être réellement distinctes du body principal
- AUCUNE info inventée : utilise le réel, ou propose à l'interlocuteur de préciser
- JSON strict valide uniquement, rien d'autre`;
}

function buildImprovePrompt(currentBody, objective, tone, intent, context) {
  const intentBlock = intent && intent.trim() ? `
- Intention spécifique à préserver et renforcer : "${intent.trim()}"` : '';
  const contextBlock = buildContextBlock(context);

  return `Tu es un assistant de rédaction d'emails professionnel. Améliore le brouillon ci-dessous pour le rendre plus efficace, plus clair, mieux structuré et plus impactant — tout en conservant fidèlement le sens et l'intention.

${ANTI_HALLUCINATION_RULES}

BROUILLON ACTUEL :
"""
${currentBody}
"""

PARAMÈTRES :
- Objectif : ${OBJECTIVE[objective] || objective}
- Ton : ${TONE[tone] || tone}${intentBlock}
${contextBlock}
Réponds UNIQUEMENT avec un objet JSON valide :
{
  "subject": "Objet de l'email — concis et descriptif",
  "body": "Version améliorée du brouillon, avec sauts de ligne \\n\\n entre paragraphes",
  "tone_explanation": "Une phrase qui explique en quoi cette version est meilleure",
  "alternative_versions": [
    "<body complet de la variante COURTE — 2 à 3 phrases max>",
    "<body complet de la variante FORMELLE — registre très soutenu>",
    "<body complet de la variante DIRECTE — concise et assertive>"
  ]
}

N'inclus JAMAIS les mots "Version COURTE", "FORMELLE", "DIRECTE" dans les valeurs JSON. AUCUNE info inventée — si une donnée manque, reste neutre. JSON strict uniquement, rien d'autre.`;
}

function extractJSON(text) {
  if (!text) return null;
  try { return JSON.parse(text.trim()); } catch {}
  const md = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  if (md) { try { return JSON.parse(md[1]); } catch {} }
  const obj = text.match(/\{[\s\S]*\}/);
  if (obj) { try { return JSON.parse(obj[0]); } catch {} }
  return null;
}

function validateAIResponse(parsed) {
  if (!parsed || typeof parsed !== 'object')                   return false;
  if (!parsed.subject || typeof parsed.subject !== 'string')   return false;
  if (!parsed.body    || typeof parsed.body !== 'string')      return false;
  if (!parsed.tone_explanation) parsed.tone_explanation = '';
  if (!Array.isArray(parsed.alternative_versions) || parsed.alternative_versions.length < 3) return false;
  parsed.alternative_versions = parsed.alternative_versions.slice(0, 3).map(v => {
    let s = String(v).trim();
    s = s.replace(/^(?:Version|Variante)\s*(?:COURTE|FORMELLE|DIRECTE|\d+)\s*[—:\-–]\s*/i, '');
    s = s.replace(/^(?:COURTE|FORMELLE|DIRECTE)\s*[—:\-–]\s*/i, '');
    return s.trim();
  });
  return true;
}

// Sanitise les champs structurés envoyés par l'UI dynamique.
// Filtre les clés inconnues, force string + trim + limite longueur.
function sanitizeContext(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const key of Object.keys(CONTEXT_LABELS)) {
    const v = raw[key];
    if (typeof v === 'string') {
      const t = v.trim().slice(0, 200);
      if (t) out[key] = t;
    }
  }
  return out;
}

// POST /api/generate (auth optionnelle — quota géré côté client en mode freemium)
app.post('/api/generate', optionalAuth, async (req, res) => {
  const {
    message,
    objective    = 'repondre',
    tone         = 'professionnel',
    intent       = '',
    context      = {},
    mode         = 'generate',
    bypassCache  = false,
  } = req.body;

  if (!message || typeof message !== 'string') return res.status(400).json({ error: 'Champ "message" requis.' });
  const trimmed = message.trim();
  if (trimmed.length < 5)    return res.status(400).json({ error: 'Message trop court (5 caractères min).' });
  if (trimmed.length > 5000) return res.status(400).json({ error: 'Message trop long (5000 caractères max).' });

  const cleanIntent  = typeof intent === 'string' ? intent.trim().slice(0, 500) : '';
  const cleanContext = sanitizeContext(context);
  const ctxKey       = JSON.stringify(cleanContext);

  const cacheKey = `${req.user?.id || 'anon'}:${mode}:${objective}:${tone}:${cleanIntent.slice(0, 80)}:${ctxKey.slice(0, 120)}:${trimmed.slice(0, 120)}`;
  if (!bypassCache && mode !== 'improve') {
    const cached = cacheGet(cacheKey);
    if (cached) return res.json({ ...cached, _cached: true });
  }

  const prompt = mode === 'improve'
    ? buildImprovePrompt(trimmed, objective, tone, cleanIntent, cleanContext)
    : buildGeneratePrompt(trimmed, objective, tone, cleanIntent, cleanContext);

  try {
    const { data } = await axios.post(
      'https://api.x.ai/v1/chat/completions',
      {
        model:    'grok-3-mini',
        messages: [{ role: 'user', content: prompt }],
        temperature: bypassCache ? 0.9 : 0.7,
      },
      {
        headers: {
          'Content-Type':  'application/json',
          'Authorization': `Bearer ${process.env.XAI_API_KEY}`,
        },
        timeout: 35000,
      }
    );

    let rawText = data.choices?.[0]?.message?.content || '';
    if (!rawText && data.output) {
      const msgOut = Array.isArray(data.output) ? data.output.find(o => o.type === 'message') : null;
      rawText = msgOut?.content?.find(c => c.type === 'output_text')?.text || '';
    }
    if (!rawText) throw new Error('Réponse vide reçue de l\'API.');

    const parsed = extractJSON(rawText);
    if (!validateAIResponse(parsed)) {
      console.error('[ReplyAI] Réponse IA invalide :', rawText.slice(0, 400));
      throw new Error('Format de réponse inattendu — réessaie.');
    }

    if (mode !== 'improve') cacheSet(cacheKey, parsed);
    return res.json(parsed);

  } catch (err) {
    if (err.response) {
      const s   = err.response.status;
      const msg = err.response.data?.error?.message || err.response.data?.message || 'Erreur API inconnue';
      if (s === 401) return res.status(502).json({ error: 'Clé API invalide ou expirée.' });
      if (s === 429) return res.status(429).json({ error: 'Limite de requêtes atteinte — réessaie dans un moment.' });
      if (s === 404) return res.status(502).json({ error: `Modèle introuvable : ${msg}` });
      return res.status(502).json({ error: `Erreur API (${s}) : ${msg}` });
    }
    if (err.code === 'ECONNABORTED') return res.status(504).json({ error: 'Délai dépassé — réessaie.' });
    console.error('[ReplyAI]', err.message);
    return res.status(500).json({ error: err.message || 'Erreur serveur interne.' });
  }
});

// Health
app.get('/api/health', (_, res) => res.json({ status: 'ok', users: loadUsers().length, ts: new Date().toISOString() }));

app.listen(PORT, '127.0.0.1', () => {
  console.log(`[ReplyAI] Backend en écoute sur http://127.0.0.1:${PORT}`);
  console.log(`[ReplyAI] Utilisateurs enregistrés : ${loadUsers().length}`);
});

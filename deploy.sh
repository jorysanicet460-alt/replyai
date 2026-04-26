#!/usr/bin/env bash
# deploy.sh — Déploiement Nginx pour ReplyAI MVP
# Usage : sudo bash deploy.sh
set -euo pipefail

# ── Couleurs ──────────────────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BLUE='\033[0;34m'; NC='\033[0m'
ok()   { echo -e "${GREEN}  ✓${NC}  $*"; }
info() { echo -e "${BLUE}  →${NC}  $*"; }
warn() { echo -e "${YELLOW}  ⚠${NC}  $*"; }
fail() { echo -e "${RED}  ✗${NC}  $*"; exit 1; }
section() { echo -e "\n${BLUE}━━━  $*${NC}"; }

# ── Vérification root ─────────────────────────────────────────────────────────
[[ $EUID -eq 0 ]] || fail "Lance ce script avec : sudo bash deploy.sh"

# ── Variables configurables ───────────────────────────────────────────────────
SITE_DIR="/var/www/mon-saas"
NGINX_CONF="/etc/nginx/sites-available/mon-saas"
SOURCE_HTML="/home/claudeuser/index.html"

# ── 1. Mise à jour système ────────────────────────────────────────────────────
section "1/7 · Mise à jour système"
info "apt-get update…"
apt-get update -y -qq
ok "Index des paquets mis à jour"

# ── 2. Installation Nginx ─────────────────────────────────────────────────────
section "2/7 · Installation Nginx"
if command -v nginx &>/dev/null; then
  ok "Nginx déjà installé ($(nginx -v 2>&1))"
else
  info "Installation de nginx…"
  apt-get install -y -qq nginx
  ok "Nginx installé ($(nginx -v 2>&1))"
fi

# ── 3. Création du dossier site ───────────────────────────────────────────────
section "3/7 · Dossier du site"
mkdir -p "$SITE_DIR"
ok "Dossier créé : $SITE_DIR"

# ── 4. Copie des fichiers ─────────────────────────────────────────────────────
section "4/7 · Copie des fichiers"
[[ -f "$SOURCE_HTML" ]] || fail "Fichier source introuvable : $SOURCE_HTML"
cp "$SOURCE_HTML" "$SITE_DIR/index.html"

# Permissions correctes
chown -R www-data:www-data "$SITE_DIR"
chmod -R 755 "$SITE_DIR"
ok "index.html copié → $SITE_DIR/index.html"
ok "Permissions : www-data:www-data / 755"

# ── 5. Configuration Nginx ────────────────────────────────────────────────────
section "5/7 · Server block Nginx"

cat > "$NGINX_CONF" << 'NGINX_EOF'
server {
    listen 80 default_server;
    listen [::]:80 default_server;

    root /var/www/mon-saas;
    index index.html;

    server_name _;

    # Compression gzip pour assets statiques
    gzip on;
    gzip_types text/html text/css application/javascript application/json image/svg+xml;
    gzip_min_length 256;

    # Cache navigateur — assets statiques
    location ~* \.(css|js|png|jpg|jpeg|gif|svg|ico|woff2?)$ {
        expires 30d;
        add_header Cache-Control "public, immutable";
        access_log off;
    }

    # Sécurité — headers HTTP basiques
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "no-referrer-when-downgrade" always;

    # Servir index.html par défaut + SPA fallback
    location / {
        try_files $uri $uri/ /index.html;
    }

    # Bloquer accès aux fichiers cachés (.htaccess, .git, etc.)
    location ~ /\. {
        deny all;
        return 404;
    }
}
NGINX_EOF

ok "Server block créé : $NGINX_CONF"

# ── 6. Activation de la config ────────────────────────────────────────────────
section "6/7 · Activation"

# Symlink dans sites-enabled
if [[ -L /etc/nginx/sites-enabled/mon-saas ]]; then
  warn "Symlink déjà présent, on skip"
else
  ln -s "$NGINX_CONF" /etc/nginx/sites-enabled/mon-saas
  ok "Symlink créé → sites-enabled/mon-saas"
fi

# Désactiver le site par défaut
if [[ -L /etc/nginx/sites-enabled/default ]]; then
  rm /etc/nginx/sites-enabled/default
  ok "Site par défaut nginx désactivé"
fi

# Test de la config
info "Test de la configuration nginx…"
nginx -t 2>&1 | sed 's/^/     /'
ok "Configuration valide"

# ── 7. Redémarrage Nginx ──────────────────────────────────────────────────────
section "7/7 · Redémarrage du service"
systemctl enable nginx -q
systemctl restart nginx
sleep 1

STATUS=$(systemctl is-active nginx)
if [[ "$STATUS" == "active" ]]; then
  ok "Nginx actif et opérationnel"
else
  fail "Nginx n'a pas démarré (status: $STATUS). Lance : journalctl -u nginx -n 30"
fi

# ── Firewall UFW ──────────────────────────────────────────────────────────────
section "Firewall (UFW)"
if command -v ufw &>/dev/null; then
  UFW_STATUS=$(ufw status | head -1)
  if echo "$UFW_STATUS" | grep -q "active"; then
    ufw allow 'Nginx HTTP'  -q && ok "Port 80 (HTTP) ouvert"
    ufw allow 'Nginx HTTPS' -q && ok "Port 443 (HTTPS) ouvert"
    ufw allow OpenSSH       -q && ok "Port 22 (SSH) maintenu"
    ufw --force reload -q
    ok "UFW rechargé"
  else
    warn "UFW présent mais inactif — ports non modifiés"
    info "Pour activer : ufw allow 'Nginx HTTP' && ufw enable"
  fi
else
  warn "UFW non installé — vérifie ton pare-feu hébergeur (panel de contrôle VPS)"
fi

# ── Récap final ───────────────────────────────────────────────────────────────
echo ""
echo -e "${GREEN}╔══════════════════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║       ✅  Déploiement terminé avec succès             ║${NC}"
echo -e "${GREEN}╚══════════════════════════════════════════════════════╝${NC}"
echo ""

# Détection IP publique
PUBLIC_IP=$(curl -s --max-time 5 ifconfig.me 2>/dev/null || \
            curl -s --max-time 5 icanhazip.com 2>/dev/null || \
            hostname -I | awk '{print $1}')

echo -e "  ${BLUE}Site accessible via :${NC}"
echo -e "  ${GREEN}→ http://${PUBLIC_IP}${NC}"
echo ""
echo -e "  ${BLUE}Fichiers servis depuis :${NC}  $SITE_DIR"
echo -e "  ${BLUE}Config Nginx :${NC}            $NGINX_CONF"
echo ""
echo -e "  ${YELLOW}Prochaines étapes optionnelles :${NC}"
echo -e "  1. Domaine  → Ajouter un A record DNS pointant vers ${PUBLIC_IP}"
echo -e "  2. SSL      → sudo certbot --nginx -d ton-domaine.com"
echo -e "  3. HTTPS    → automatique après certbot"
echo ""
echo -e "  ${BLUE}Commandes utiles :${NC}"
echo -e "  • Voir les logs       : sudo journalctl -u nginx -f"
echo -e "  • Recharger la config : sudo nginx -s reload"
echo -e "  • Statut              : sudo systemctl status nginx"
echo ""

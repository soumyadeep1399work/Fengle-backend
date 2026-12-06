#!/usr/bin/env bash
# ======================================  STAGING ONLY  ======================================
# Sets up and deploys the backend on the separate STAGING server (Oracle Cloud). It is built so it cannot be mistaken for the live deploy:
#   - it needs STAGING_HOST and STAGING_KEY, and refuses the live server's address, any live *.fengle.in host and the live SSH key
#   - it uses its own folder (~/fengle-backend-staging) and pm2 name (fengle-staging)
#   - deploy / seed / reset first check that the server's .env says APP_ENV=staging, and the app itself refuses to start as staging with
#     any live setting (src/utils/appEnv.js)
# The live server is deployed by hand (a different recipe) and is never touched from here.
#
#   export STAGING_HOST=<the VM's public IP>
#   export STAGING_KEY=<path to the VM's SSH private key>
#   ./deploy/staging/deploy-staging.sh setup          one time: packages, firewall, MySQL, nginx, pm2, secrets in .env
#   ./deploy/staging/deploy-staging.sh https          after the DNS record exists: Let's Encrypt certificate
#   ./deploy/staging/deploy-staging.sh deploy [ref]   uploads the committed code of a git ref (default HEAD), installs, migrates, restarts
#   ./deploy/staging/deploy-staging.sh seed           test kitchens, riders, customers and admin logins (SEED_CENTER_LAT / _LNG optional)
#   ./deploy/staging/deploy-staging.sh reset          WIPES the staging database and seeds it again
#   ./deploy/staging/deploy-staging.sh status | logs
# Optional: STAGING_USER (default ubuntu), STAGING_DOMAIN (default staging-api.fengle.in), STAGING_CERT_EMAIL (Let's Encrypt notices).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
APP=fengle-backend-staging
PM2_NAME=fengle-staging
DOMAIN="${STAGING_DOMAIN:-staging-api.fengle.in}"

: "${STAGING_HOST:?Set STAGING_HOST to the staging VM's public IP}"
: "${STAGING_KEY:?Set STAGING_KEY to the path of the staging VM's SSH private key}"
USER_NAME="${STAGING_USER:-ubuntu}"

case "$STAGING_HOST" in
  3.7.32.167|api.fengle.in|fengle.in|www.fengle.in|admin.fengle.in|partner.fengle.in|*.amazonaws.com)
    echo "REFUSING: $STAGING_HOST is the LIVE server. This script is for staging only." >&2; exit 2 ;;
esac
if [ "$(basename "$STAGING_KEY")" = "fengle-backend-key.pem" ]; then
  echo "REFUSING: that is the live server's key. Use the staging VM's key." >&2; exit 2
fi
[ -f "$STAGING_KEY" ] || { echo "SSH key not found: $STAGING_KEY" >&2; exit 2; }

SSH_OPTS=(-i "$STAGING_KEY" -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30)
remote() { ssh "${SSH_OPTS[@]}" "$USER_NAME@$STAGING_HOST" "$@"; }

echo "=== STAGING: $USER_NAME@$STAGING_HOST ($DOMAIN) ==="

must_be_staging() {
  remote "grep -qx 'APP_ENV=staging' ~/$APP/.env" 2>/dev/null \
    || { echo "STOP: ~/$APP/.env on that machine is missing or does not say APP_ENV=staging. Run 'setup' first, and check STAGING_HOST." >&2; exit 3; }
}

cmd="${1:-deploy}"; shift || true
case "$cmd" in
  setup)
    remote 'mkdir -p ~/staging-setup'
    scp "${SSH_OPTS[@]}" "$HERE/setup-vm.sh" "$HERE/env.staging.example" "$HERE/nginx-staging-api.conf" "$USER_NAME@$STAGING_HOST:staging-setup/"
    remote "tr -d '\r' < ~/staging-setup/setup-vm.sh > ~/staging-setup/setup-vm.run.sh && STAGING_DOMAIN='$DOMAIN' STAGING_CERT_EMAIL='${STAGING_CERT_EMAIL:-}' bash ~/staging-setup/setup-vm.run.sh"
    ;;

  https)
    remote "STAGING_DOMAIN='$DOMAIN' STAGING_CERT_EMAIL='${STAGING_CERT_EMAIL:-}' bash -s" <<'EOF'
set -euo pipefail
ip=$(curl -fsS https://api.ipify.org)
dns=$(getent hosts "$STAGING_DOMAIN" | awk '{print $1; exit}' || true)
if [ "$dns" != "$ip" ]; then echo "DNS: $STAGING_DOMAIN resolves to '${dns:-nothing}' but this VM is $ip. Add the A record and wait a few minutes." >&2; exit 4; fi
mail=(--register-unsafely-without-email); [ -n "$STAGING_CERT_EMAIL" ] && mail=(-m "$STAGING_CERT_EMAIL")
sudo certbot --nginx -d "$STAGING_DOMAIN" --redirect --non-interactive --agree-tos "${mail[@]}"
curl -fsS "https://$STAGING_DOMAIN/health"; echo
EOF
    ;;

  deploy)
    must_be_staging
    ref="${1:-HEAD}"
    [ -z "$(git -C "$REPO" status --porcelain)" ] || echo "Note: uncommitted changes are NOT deployed (only the committed '$ref')." >&2
    echo "Uploading $(git -C "$REPO" rev-parse --short "$ref") ..."
    git -C "$REPO" archive --format=tar "$ref" | remote "cd ~/$APP && rm -rf src scripts assets docs && tar -x"
    remote "APP='$APP' PM2_NAME='$PM2_NAME' bash -s" <<'EOF'
set -euo pipefail
cd ~/"$APP"
grep -qx 'APP_ENV=staging' .env || { echo "STOP: not a staging .env" >&2; exit 3; }
# `npm install` like the live recipe: the lockfile is not strictly in sync with package.json, so `npm ci` refuses it on npm 10.8
NODE_OPTIONS=--max-old-space-size=384 nice -n 10 npm install --omit=dev --no-audit --no-fund 2>&1 | tail -2
# a new VAPID pair (staging is its own web origin); the private key is written to .env and never printed
if ! grep -q '^WEB_PUSH_PUBLIC_KEY=.' .env; then
  node -e '
    const fs = require("fs"); const k = require("web-push").generateVAPIDKeys();
    let env = fs.readFileSync(".env", "utf8");
    env = env.replace(/^WEB_PUSH_PUBLIC_KEY=.*$/m, "WEB_PUSH_PUBLIC_KEY=" + k.publicKey).replace(/^WEB_PUSH_PRIVATE_KEY=.*$/m, "WEB_PUSH_PRIVATE_KEY=" + k.privateKey);
    fs.writeFileSync(".env", env);
  '
  echo "Generated the staging web-push keys."
fi
set -a; . ./.env; set +a
npx knex migrate:latest 2>&1 | tail -2
if pm2 describe "$PM2_NAME" >/dev/null 2>&1; then pm2 restart "$PM2_NAME" --update-env >/dev/null; else pm2 start src/server.js --name "$PM2_NAME" --max-memory-restart 300M --node-args="--max-old-space-size=220" >/dev/null; fi
pm2 save >/dev/null
sleep 5
health=$(curl -fsS http://127.0.0.1:4000/health)
echo "$health"
echo "$health" | grep -q '"environment":"staging"' || { echo "WARNING: /health does not say environment=staging. Check 'logs'." >&2; exit 5; }
EOF
    echo "Deployed. Public check: curl https://$DOMAIN/health"
    ;;

  seed)
    must_be_staging
    remote "cd ~/$APP && set -a && . ./.env && set +a && SEED_CENTER_LAT='${SEED_CENTER_LAT:-}' SEED_CENTER_LNG='${SEED_CENTER_LNG:-}' STAGING_FRESH_PARTNERS='${STAGING_FRESH_PARTNERS:-}' node scripts/seed-staging.js"
    ;;

  reset)
    must_be_staging
    read -r -p "This WIPES the staging database ($DOMAIN) and reseeds it. Type RESET to continue: " answer
    [ "$answer" = "RESET" ] || { echo "Cancelled."; exit 1; }
    remote "cd ~/$APP && set -a && . ./.env && set +a && pm2 stop $PM2_NAME >/dev/null && npx knex migrate:rollback --all 2>&1 | tail -1 && npx knex migrate:latest 2>&1 | tail -1 && SEED_CENTER_LAT='${SEED_CENTER_LAT:-}' SEED_CENTER_LNG='${SEED_CENTER_LNG:-}' node scripts/seed-staging.js; pm2 start $PM2_NAME >/dev/null"
    ;;

  status)
    remote "free -m | head -2; echo; pm2 list; echo; systemctl is-active mysql nginx; echo; curl -fsS http://127.0.0.1:4000/health; echo; sudo certbot certificates 2>/dev/null | grep -E 'Domains|Expiry' || true"
    ;;

  logs)
    remote "pm2 logs $PM2_NAME --lines 100 --nostream"
    ;;

  *)
    echo "Unknown command '$cmd'. Use: setup | https | deploy [ref] | seed | reset | status | logs" >&2; exit 1 ;;
esac

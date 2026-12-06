#!/usr/bin/env bash
# STAGING ONLY. One-time setup of the staging VM (Ubuntu on Oracle Cloud Always Free, ARM or x86). Run it through
# `deploy-staging.sh setup`, which uploads this file next to env.staging.example and nginx-staging-api.conf. Safe to re-run.
set -euo pipefail

APP_DIR="$HOME/fengle-backend-staging"
SETUP_DIR="$HOME/staging-setup"
DOMAIN="${STAGING_DOMAIN:-staging-api.fengle.in}"
export DEBIAN_FRONTEND=noninteractive

echo "== packages"
sudo apt-get update -y
sudo apt-get install -y curl git nginx certbot python3-certbot-nginx mysql-server build-essential python3 openssl iptables-persistent dnsutils

echo "== Node 20 (the same major as the live server) and pm2"
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" != "20" ]; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
command -v pm2 >/dev/null || sudo npm install -g pm2@7.0.4

echo "== memory check"; free -m | head -2; swapon --show || echo "WARNING: no swap. Create a 2 GB swapfile first, npm ci and MySQL need it on 1 GB"

echo "== firewall: Oracle's Ubuntu images end the INPUT chain with a REJECT rule, so 80 and 443 are opened ahead of it"
for port in 80 443; do
  rule=(-p tcp --dport "$port" -m conntrack --ctstate NEW -j ACCEPT)
  if ! sudo iptables -C INPUT "${rule[@]}" 2>/dev/null; then
    pos=$(sudo iptables -L INPUT --line-numbers -n | awk '/REJECT/ {print $1; exit}')
    if [ -n "$pos" ]; then sudo iptables -I INPUT "$pos" "${rule[@]}"; else sudo iptables -A INPUT "${rule[@]}"; fi
  fi
done
sudo netfilter-persistent save >/dev/null
echo "   (the VCN security list in the Oracle console needs ingress rules for TCP 80 and 443 too: see RUNBOOK.md)"

echo "== low-memory MySQL settings (this VM has about 1 GB of RAM and also runs Node and nginx)"
sudo tee /etc/mysql/mysql.conf.d/zz-staging-lowmem.cnf >/dev/null <<'CNF'
[mysqld]
performance_schema = OFF
innodb_buffer_pool_size = 96M
innodb_log_buffer_size = 8M
innodb_redo_log_capacity = 50331648
max_connections = 40
table_open_cache = 256
tmp_table_size = 16M
max_heap_table_size = 16M
thread_cache_size = 4
skip_name_resolve = ON
skip_log_bin
CNF
sudo systemctl restart mysql

echo "== MySQL: database fengle_staging, its own user, a random password kept in ~/.staging-db-password"
if [ ! -f "$HOME/.staging-db-password" ]; then (umask 077; openssl rand -hex 16 > "$HOME/.staging-db-password"); fi
DB_PASS=$(cat "$HOME/.staging-db-password")
sudo systemctl enable --now mysql
sudo mysql <<SQL
CREATE DATABASE IF NOT EXISTS fengle_staging CHARACTER SET utf8mb4;
-- skip_name_resolve is on, so a TCP connection to 127.0.0.1 is matched as '127.0.0.1', not 'localhost': grant both
CREATE USER IF NOT EXISTS 'fengle_staging'@'localhost' IDENTIFIED BY '${DB_PASS}';
ALTER USER 'fengle_staging'@'localhost' IDENTIFIED BY '${DB_PASS}';
CREATE USER IF NOT EXISTS 'fengle_staging'@'127.0.0.1' IDENTIFIED BY '${DB_PASS}';
ALTER USER 'fengle_staging'@'127.0.0.1' IDENTIFIED BY '${DB_PASS}';
GRANT ALL PRIVILEGES ON fengle_staging.* TO 'fengle_staging'@'localhost';
GRANT ALL PRIVILEGES ON fengle_staging.* TO 'fengle_staging'@'127.0.0.1';
FLUSH PRIVILEGES;
SQL

echo "== app folder and .env (secrets are generated here; nothing is copied from the live server)"
mkdir -p "$APP_DIR"
if [ ! -f "$APP_DIR/.env" ]; then
  sed -e "s|__DB_PASSWORD__|$DB_PASS|" \
      -e "s|__JWT_SECRET__|$(openssl rand -hex 32)|" \
      -e "s|__BANK_DATA_KEY__|$(openssl rand -hex 32)|" \
      -e "s|__DEV_TOOLS_KEY__|$(openssl rand -hex 16)|" \
      -e "s|staging-api.fengle.in|$DOMAIN|g" \
      "$SETUP_DIR/env.staging.example" > "$APP_DIR/.env"
  chmod 600 "$APP_DIR/.env"
  echo "   created $APP_DIR/.env (Razorpay test keys still to be filled in)"
else
  echo "   $APP_DIR/.env already exists, left alone"
fi

echo "== nginx"
sudo cp "$SETUP_DIR/nginx-staging-api.conf" /etc/nginx/sites-available/staging-api
sudo sed -i "s|staging-api.fengle.in|$DOMAIN|g" /etc/nginx/sites-available/staging-api
sudo ln -sf /etc/nginx/sites-available/staging-api /etc/nginx/sites-enabled/staging-api
sudo rm -f /etc/nginx/sites-enabled/default
sudo sed -i 's/^worker_processes .*/worker_processes 1;/' /etc/nginx/nginx.conf   # one worker is plenty here and saves RAM
sudo nginx -t
sudo systemctl enable --now nginx
sudo systemctl reload nginx

echo "== pm2 starts the API at boot, after MySQL (the unit is named like the live server's; this is a different machine)"
sudo env PATH="$PATH:/usr/bin:/usr/local/bin" pm2 startup systemd -u "$USER" --hp "$HOME" >/dev/null
sudo mkdir -p "/etc/systemd/system/pm2-$USER.service.d"
printf '[Unit]\nAfter=mysql.service\nWants=mysql.service\n' | sudo tee "/etc/systemd/system/pm2-$USER.service.d/10-after-mysql.conf" >/dev/null
sudo systemctl daemon-reload

echo
echo "Setup finished. Next: make sure the DNS record points at this VM, then 'deploy', 'https' and 'seed' (cash on delivery only: no payment keys needed)."

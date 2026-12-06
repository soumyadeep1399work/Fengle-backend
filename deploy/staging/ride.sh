#!/usr/bin/env bash
# ======================================  STAGING ONLY  ======================================
# Starts / stops the SIMULATED RIDE on the staging server: the order's rider is moved along the road with a position ping every ~3 seconds, so
# live tracking can be tested from one chair (no bike, no distance). The server refuses it unless it is the staging server.
#
#   export STAGING_HOST=129.225.99.165  STAGING_KEY=<repo>/secrets/oracle-staging/fengle-staging
#   bash deploy/staging/ride.sh start  <order_id> [speed_kmh] [last_km]
#   bash deploy/staging/ride.sh stop   <order_id>
#   bash deploy/staging/ride.sh status <order_id>
#
# The order must have a rider and be in one of two states:
#   accepted                 the rider rides from where they are to the KITCHEN (to test "at pickup"; the customer sees no position yet)
#   picked_up / on_the_way   the rider rides from the kitchen to the CUSTOMER's address (the customer sees the moving dot and the route)
# speed_kmh defaults to 25 (try 5 to test the "slight delay" message, 100+ to be quick). last_km starts the ride that many km before the end,
# the fast way to test "arrived" (for example: start 123 40 0.3). It ends by itself at the destination or when the order is delivered/cancelled,
# and calling start twice is harmless (use `restart` instead of `start` to begin again with new settings). Real pings from the rider's phone are
# ignored while it runs. The X-Dev-Key is read on the server and never shown here.
set -euo pipefail

: "${STAGING_HOST:?Set STAGING_HOST to the staging VM's public IP}"
: "${STAGING_KEY:?Set STAGING_KEY to the path of the staging VM's SSH private key}"
case "$STAGING_HOST" in
  3.7.32.167|api.fengle.in|fengle.in|www.fengle.in|admin.fengle.in|partner.fengle.in|*.amazonaws.com)
    echo "REFUSING: $STAGING_HOST is the LIVE server. This script is for staging only." >&2; exit 2 ;;
esac
[ "$(basename "$STAGING_KEY")" = "fengle-backend-key.pem" ] && { echo "REFUSING: that is the live server's key." >&2; exit 2; }
[ -f "$STAGING_KEY" ] || { echo "SSH key not found: $STAGING_KEY" >&2; exit 2; }

action="${1:-}"; order="${2:-}"
case "$action" in start|restart|stop|status) ;; *) echo "Usage: ride.sh start|restart|stop|status <order_id> [speed_kmh] [last_km]" >&2; exit 1 ;; esac
[[ "$order" =~ ^[0-9]+$ ]] || { echo "Give the order id (a number)." >&2; exit 1; }
speed="${3:-25}"; last="${4:-}"
[[ "$speed" =~ ^[0-9.]+$ ]] || { echo "speed_kmh must be a number." >&2; exit 1; }
[ -z "$last" ] || [[ "$last" =~ ^[0-9.]+$ ]] || { echo "last_km must be a number." >&2; exit 1; }

extra=""; if [ "$action" = restart ]; then extra="&restart=true"; fi
case "$action" in
  start|restart) method=POST; path="orders/$order/ride?speed_kmh=$speed${last:+&last_km=$last}$extra" ;;
  stop)          method=POST; path="orders/$order/ride/stop" ;;
  status)        method=GET;  path="orders/$order/ride" ;;
esac

ssh -i "$STAGING_KEY" -o StrictHostKeyChecking=accept-new "ubuntu@$STAGING_HOST" \
  "cd ~/fengle-backend-staging && grep -qx 'APP_ENV=staging' .env && KEY=\$(grep '^DEV_TOOLS_KEY=' .env | cut -d= -f2-) && curl -sS -X $method -H \"X-Dev-Key: \$KEY\" 'http://127.0.0.1:4000/api/v1/dev/$path'; echo"

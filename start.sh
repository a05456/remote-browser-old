#!/usr/bin/env bash
# Installs everything under $HOME (no sudo / apt / docker) and starts the server.
set -e
cd "$(dirname "$0")"

[ -d node_modules ] || npm install --no-audit --no-fund

if ! ls "$HOME"/browser/chrome/*/chrome-linux64/chrome >/dev/null 2>&1; then
  npx --yes @puppeteer/browsers install chrome@stable --path "$HOME/browser"
fi
CHROME_PATH=$(ls "$HOME"/browser/chrome/*/chrome-linux64/chrome | head -n1)
export CHROME_PATH

missing=$(ldd "$CHROME_PATH" 2>/dev/null | grep "not found" || true)
if [ -n "$missing" ]; then
  echo "Missing shared libraries for Chrome:"
  echo "$missing"
  exit 1
fi

# Optional: route traffic through a proxy, e.g.  PROXY=socks5://127.0.0.1:1055 ./start.sh
# Optional: fixed token, e.g.                    TOKEN=mysecret ./start.sh
exec node server.js

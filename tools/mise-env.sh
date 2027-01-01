# Sourced by mise (mise.toml).

# The Chrome that this project's Playwright pins; a value set by the user wins.
if [ -z "${CHROME_BIN:-}" ]; then
  _chrome="$(cd "${MISE_PROJECT_ROOT:-$PWD}" && node -p "require('playwright-core').chromium.executablePath()" 2>/dev/null || true)"
  if [ -x "$_chrome" ]; then
    export CHROME_BIN="$_chrome"
  fi
  unset _chrome
fi

# A full Angular test build runs out of memory at Node's default heap limit.
export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=6144}"

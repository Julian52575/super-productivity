# Sourced by mise (mise.toml).

# The Chrome that mise.toml pins; a value set by the user wins.
if [ -z "${CHROME_BIN:-}" ]; then
  _chrome="$(find "$(mise where http:chrome 2>/dev/null || echo /nonexistent)" -maxdepth 2 -name chrome -type f 2>/dev/null || true)"
  if [ -x "$_chrome" ]; then
    export CHROME_BIN="$_chrome"
  fi
  unset _chrome
fi

# A full Angular test build runs out of memory at Node's default heap limit.
export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=6144}"

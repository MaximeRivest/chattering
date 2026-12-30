#!/bin/sh
# Install Chattering Companion on Linux for the current user (design/135).
# Zero root/sudo required; zero system Node.js prerequisite.
#
# Installs into ${XDG_DATA_HOME:-$HOME/.local/share}/chattering-companion,
# links ~/.local/bin/chattering-companion, registers the .desktop app entry
# and `chattering-companion://` custom URL scheme handler, and opens the
# local Connect Laptop UI (set CHATTERING_NO_START=1 to skip auto-launch).
set -eu

SRC_DIR="$(cd "$(dirname "$0")" && pwd -P)"
INSTALL_DIR="${CHATTERING_COMPANION_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/chattering-companion}"
BIN_DIR="${HOME}/.local/bin"
APPS_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"

say() { printf '%s\n' "$*"; }
die() { printf 'chattering-companion install: %s\n' "$*" >&2; exit 1; }

[ -f "$SRC_DIR/companion/desktop-companion.js" ] || die "Run install-companion.sh from the unpacked Chattering Companion folder."
[ -x "$SRC_DIR/runtime/node/bin/node" ] || die "Bundled Node.js runtime missing in $SRC_DIR/runtime/node/bin/node."

mkdir -p "$(dirname "$INSTALL_DIR")"
if [ "$SRC_DIR" != "$INSTALL_DIR" ]; then
  TMP_DIR="${INSTALL_DIR}.tmp.$$"
  rm -rf "$TMP_DIR"
  mkdir -p "$TMP_DIR"
  cp -a "$SRC_DIR"/. "$TMP_DIR"/
  rm -rf "$INSTALL_DIR"
  mv "$TMP_DIR" "$INSTALL_DIR"
fi

chmod +x "$INSTALL_DIR/chattering-companion" "$INSTALL_DIR/install-companion.sh" "$INSTALL_DIR/runtime/node/bin/node"

mkdir -p "$BIN_DIR"
if [ ! -e "$BIN_DIR/chattering-companion" ] || [ -L "$BIN_DIR/chattering-companion" ]; then
  ln -sfn "$INSTALL_DIR/chattering-companion" "$BIN_DIR/chattering-companion"
else
  say "Left existing $BIN_DIR/chattering-companion untouched; launch $INSTALL_DIR/chattering-companion directly."
fi

install_desktop() {
  mkdir -p "$APPS_DIR"
  cat > "$APPS_DIR/chattering-companion.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Chattering Companion
Comment=Connect this computer to Chattering (local folders & meeting capture)
Exec="$INSTALL_DIR/chattering-companion" %u
Icon=$INSTALL_DIR/icons/icon-512.png
Terminal=false
Categories=Development;Utility;Network;
MimeType=x-scheme-handler/chattering-companion;
StartupNotify=true
EOF
  if command -v xdg-mime >/dev/null 2>&1; then
    xdg-mime default chattering-companion.desktop x-scheme-handler/chattering-companion 2>/dev/null || true
  fi
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$APPS_DIR" 2>/dev/null || true
  fi
}

( set -e; install_desktop ) 2>/dev/null || say "Desktop entry skipped (read-only applications folder); $INSTALL_DIR/chattering-companion is ready."

say "Chattering Companion installed in $INSTALL_DIR."
if [ "${CHATTERING_NO_START:-}" != "1" ]; then
  exec "$INSTALL_DIR/chattering-companion" --open
fi

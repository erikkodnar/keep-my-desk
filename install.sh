#!/usr/bin/env bash
# Keep My Desk installer: ./install.sh to install, ./install.sh --uninstall to remove.
set -euo pipefail

UUID=keep-my-desk@erikkodnar.github.io
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
EXT_DIR="$HOME/.local/share/gnome-shell/extensions/$UUID"
SHARE_DIR="$HOME/.local/share/keep-my-desk"
BASHRC="$HOME/.bashrc"
MARK='# keep-my-desk: keep terminal tab titles after a restart'
LINE='[ -f ~/.local/share/keep-my-desk/keep-title.bash ] && . ~/.local/share/keep-my-desk/keep-title.bash'

enabled_list() { gsettings get org.gnome.shell enabled-extensions; }

uninstall() {
    gnome-extensions disable "$UUID" 2>/dev/null || true
    python3 - "$UUID" <<'PY'
import ast, subprocess, sys
uuid = sys.argv[1]
cur = ast.literal_eval(subprocess.check_output(
    ["gsettings", "get", "org.gnome.shell", "enabled-extensions"], text=True).replace("@as ", ""))
if uuid in cur:
    cur.remove(uuid)
    subprocess.check_call(["gsettings", "set", "org.gnome.shell", "enabled-extensions", str(cur)])
PY
    rm -rf "$EXT_DIR" "$SHARE_DIR"
    if grep -qF "$MARK" "$BASHRC" 2>/dev/null; then
        cp "$BASHRC" "$BASHRC.keep-my-desk-backup-$(date +%Y%m%d-%H%M%S)"
        grep -vF -e "$MARK" -e "$LINE" "$BASHRC" > "$BASHRC.tmp" && mv "$BASHRC.tmp" "$BASHRC"
    fi
    echo "Removed. Saved window lists stay in ~/.local/state/keep-my-desk (delete it if you like)."
    echo "Log out and back in to finish."
}

install() {
    # 1. The GNOME Shell extension
    rm -rf "$EXT_DIR"
    mkdir -p "$EXT_DIR"
    cp -r "$HERE/extension/." "$EXT_DIR/"
    glib-compile-schemas "$EXT_DIR/schemas"

    # A running Wayland session only loads new extensions at the next login,
    # so add it to the enabled list directly.
    python3 - "$UUID" <<'PY'
import ast, subprocess, sys
uuid = sys.argv[1]
cur = ast.literal_eval(subprocess.check_output(
    ["gsettings", "get", "org.gnome.shell", "enabled-extensions"], text=True).replace("@as ", ""))
if uuid not in cur:
    cur.append(uuid)
    subprocess.check_call(["gsettings", "set", "org.gnome.shell", "enabled-extensions", str(cur)])
PY

    # 2. Terminal tab titles
    mkdir -p "$SHARE_DIR"
    cp "$HERE/shell/keep-title.bash" "$SHARE_DIR/"
    if ! grep -qF "$MARK" "$BASHRC" 2>/dev/null; then
        cp "$BASHRC" "$BASHRC.keep-my-desk-backup-$(date +%Y%m%d-%H%M%S)" 2>/dev/null || true
        printf '\n%s\n%s\n' "$MARK" "$LINE" >> "$BASHRC"
    fi

    # 3. Ptyxis must reopen its own tabs
    if gsettings list-schemas | grep -qx org.gnome.Ptyxis; then
        gsettings set org.gnome.Ptyxis restore-session true
    fi

    echo "Installed. Log out and back in once to start it."
}

case "${1-}" in
--uninstall) uninstall ;;
"") install ;;
*) echo "usage: $0 [--uninstall]" >&2; exit 2 ;;
esac

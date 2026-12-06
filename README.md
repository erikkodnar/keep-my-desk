# Keep My Desk

Restart or shut down Ubuntu without losing your desk. After you log back in, your apps reopen on the same workspaces, in the same places, and your terminal tabs keep their titles, so you can tell what each one was doing.

Built for GNOME 50 on Wayland (Ubuntu 26.04).

## What it does

- **Windows come back:** every 30 seconds, and again when you log out, restart or shut down, it saves which apps are open and where each window sits: its workspace, position, size, and whether it's maximized, minimized or fullscreen. At the next login it opens those apps and puts their windows back.
- **No duplicate windows:** each app is opened once. Apps that restore their own windows (Ptyxis, Chrome, VS Code) bring all of them back, and they're moved into place. Other apps open one window.
- **An on/off switch:** **Restore windows** in Quick Settings (the top-right menu) decides whether the next login restores. Saving carries on either way.
- **Terminal tabs keep their titles:** Ptyxis reopens your tabs in their folders with their old titles. A small `~/.bashrc` addition stops the prompt from replacing a title with `user@host: folder` until you run a command in that tab.
- **Honest report:** after a restore, a notification says how many windows came back (for example "Brought back 11 of 12 windows") and names any app it couldn't find.

## What it doesn't do

- **Running programs don't come back:** dev servers, builds and Claude Code sessions in a terminal need restarting. The tab title tells you which.
- **Inside each app is up to the app:** browser tabs and editor files return only if the app restores them itself (Chrome: Settings > On startup > *Continue where you left off*).
- **Monitors changed:** if you restart with a different set of monitors (docked or undocked), windows go back to the right workspaces but keep the position the app picks.
- **Windows with no app entry** (some scripts and AppImages) are skipped.

## Install

```bash
git clone https://github.com/erikkodnar/keep-my-desk.git
cd keep-my-desk
./install.sh
```

Then log out and back in once (GNOME on Wayland only loads new extensions at login).

The installer:

- **Copies the extension** to `~/.local/share/gnome-shell/extensions/keep-my-desk@erikkodnar.github.io` and enables it.
- **Adds two lines to `~/.bashrc`** that load `~/.local/share/keep-my-desk/keep-title.bash`. Your old `~/.bashrc` is backed up next to it first.
- **Turns on Ptyxis's "restore session"** so it reopens its tabs.

Nothing else runs in the background, and nothing is sent anywhere. The saved window list is `~/.local/state/keep-my-desk/windows.json`.

## Uninstall

```bash
./install.sh --uninstall
```

## Troubleshooting

- **See what it's doing:** `journalctl -b -o cat /usr/bin/gnome-shell | grep keep-my-desk`
- **Turn it off right away:** `gnome-extensions disable keep-my-desk@erikkodnar.github.io`
- **A title updates one command late:** if the first command in a tab starts with a space, the title switches back on the next command.

## License

MIT

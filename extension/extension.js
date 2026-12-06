// Keep My Desk: brings your windows back after a restart or shutdown.
//
// While you work it saves the list of open windows (app, workspace, position,
// size, maximized) every 30 seconds and when the session ends. At the next
// login it opens each app once and puts the windows it shows back in place.
// Apps that restore their own windows (Ptyxis tabs, Chrome, VS Code) bring
// them all back; others open one window.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {QuickToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const STATE_DIR = GLib.build_filenamev([GLib.get_user_state_dir(), 'keep-my-desk']);
const STATE_FILE = GLib.build_filenamev([STATE_DIR, 'windows.json']);

const SAVE_EVERY_S = 30;
// How long to wait for relaunched apps to show their windows.
const RESTORE_WAIT_S = 120;
// Let a new window finish its own setup before moving it.
const SETTLE_MS = 800;
const SETTLE_RETRIES = 5;

const LOG = '[keep-my-desk]';

const RestoreToggle = GObject.registerClass(
class RestoreToggle extends QuickToggle {
    constructor(settings) {
        super({
            title: 'Restore windows',
            subtitle: 'At next login',
            iconName: 'view-restore-symbolic',
            toggleMode: true,
        });
        settings.bind('restore-on-login', this, 'checked', Gio.SettingsBindFlags.DEFAULT);
    }
});

const Indicator = GObject.registerClass(
class Indicator extends SystemIndicator {
    constructor(settings) {
        super();
        this.quickSettingsItems.push(new RestoreToggle(settings));
    }
});

function maximizeFlags(win) {
    if (typeof win.get_maximize_flags === 'function')
        return win.get_maximize_flags();
    return (win.maximized_horizontally ? Meta.MaximizeFlags.HORIZONTAL : 0) |
        (win.maximized_vertically ? Meta.MaximizeFlags.VERTICAL : 0);
}

function setMaximized(win, flags) {
    if (typeof win.set_maximize_flags === 'function')
        win.set_maximize_flags(flags);
    else
        win.maximize(flags);
}

function clearMaximized(win) {
    if (!maximizeFlags(win))
        return;
    if (typeof win.set_unmaximize_flags === 'function')
        win.set_unmaximize_flags(Meta.MaximizeFlags.BOTH);
    else
        win.unmaximize(Meta.MaximizeFlags.BOTH);
}

export default class KeepMyDesk extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._tracker = Shell.WindowTracker.get_default();
        this._sources = new Set();
        this._ending = false;
        this._restoring = false;
        this._pending = [];
        this._seen = new WeakSet();
        this._lastSaved = null;

        this._indicator = new Indicator(this._settings);
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);

        this._registerSessionClient();
        this._shutdownSub = Gio.DBus.system.signal_subscribe(
            'org.freedesktop.login1', 'org.freedesktop.login1.Manager',
            'PrepareForShutdown', '/org/freedesktop/login1', null,
            Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _n, params) => {
                const [going] = params.deepUnpack();
                if (going)
                    this._saveForExit();
            });

        if (Main.layoutManager._startingUp) {
            // A fresh login: restore once the desktop is up.
            this._startupId = Main.layoutManager.connect('startup-complete', () => {
                Main.layoutManager.disconnect(this._startupId);
                this._startupId = 0;
                if (this._settings.get_boolean('restore-on-login'))
                    this._restore();
                else
                    this._startSaving();
            });
        } else {
            // Enabled mid-session (after unlock, or turned on by hand).
            this._startSaving();
        }
    }

    disable() {
        // Never save here: the shell disables extensions while windows close
        // at logout and at the lock screen.
        for (const id of this._sources)
            GLib.source_remove(id);
        this._sources.clear();
        if (this._saveTimer) {
            GLib.source_remove(this._saveTimer);
            this._saveTimer = 0;
        }
        if (this._startupId) {
            Main.layoutManager.disconnect(this._startupId);
            this._startupId = 0;
        }
        if (this._windowCreatedId) {
            global.display.disconnect(this._windowCreatedId);
            this._windowCreatedId = 0;
        }
        if (this._shutdownSub) {
            Gio.DBus.system.signal_unsubscribe(this._shutdownSub);
            this._shutdownSub = 0;
        }
        this._unregisterSessionClient();

        this._indicator.quickSettingsItems.forEach(item => item.destroy());
        this._indicator.destroy();
        this._indicator = null;

        this._pending = [];
        this._restoring = false;
        this._settings = null;
        this._tracker = null;
    }

    // ---------------------------------------------------------------------
    // Saving
    // ---------------------------------------------------------------------

    _startSaving() {
        this._save();
        this._saveTimer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, SAVE_EVERY_S, () => {
            this._save();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _saveForExit() {
        if (this._ending)
            return;
        this._save();
        this._ending = true;
    }

    _isTracked(win) {
        return win.get_window_type() === Meta.WindowType.NORMAL &&
            !win.is_skip_taskbar() &&
            !win.get_transient_for();
    }

    _appId(win) {
        const id = this._tracker.get_window_app(win)?.get_id() ?? null;
        // Windows with no desktop entry get ids like "window:12".
        return id && !id.startsWith('window:') ? id : null;
    }

    _snapshot() {
        const primary = global.display.get_primary_monitor();
        const onlyPrimary = Meta.prefs_get_workspaces_only_on_primary();
        const windows = [];
        for (const actor of global.get_window_actors()) {
            const win = actor.get_meta_window();
            if (!this._isTracked(win))
                continue;
            const monitor = win.get_monitor();
            // With "workspaces on primary only", windows on other monitors
            // are on every workspace without being pinned.
            const followsWorkspaces = !onlyPrimary || monitor === primary;
            const r = win.get_frame_rect();
            windows.push({
                appId: this._appId(win),
                wmClass: win.get_wm_class() ?? '',
                title: win.get_title() ?? '',
                workspace: win.get_workspace()?.index() ?? 0,
                sticky: followsWorkspaces && win.is_on_all_workspaces(),
                monitor,
                x: r.x,
                y: r.y,
                width: r.width,
                height: r.height,
                maximized: maximizeFlags(win),
                minimized: win.minimized,
                fullscreen: win.is_fullscreen(),
            });
        }
        windows.sort((a, b) => a.workspace - b.workspace);
        return windows;
    }

    _save() {
        if (this._ending || this._restoring)
            return;
        const windows = JSON.stringify(this._snapshot());
        if (windows === this._lastSaved)
            return;
        const doc = {
            version: 1,
            savedAt: new Date().toISOString(),
            monitors: global.display.get_n_monitors(),
            windows: JSON.parse(windows),
        };
        try {
            GLib.mkdir_with_parents(STATE_DIR, 0o700);
            GLib.file_set_contents(STATE_FILE, JSON.stringify(doc, null, 2));
            this._lastSaved = windows;
        } catch (e) {
            console.error(`${LOG} save failed: ${e.message}`);
        }
    }

    // ---------------------------------------------------------------------
    // gnome-session: save before apps are asked to close
    // ---------------------------------------------------------------------

    _registerSessionClient() {
        Gio.DBus.session.call(
            'org.gnome.SessionManager', '/org/gnome/SessionManager',
            'org.gnome.SessionManager', 'RegisterClient',
            new GLib.Variant('(ss)', ['keep-my-desk', '']),
            new GLib.VariantType('(o)'),
            Gio.DBusCallFlags.NONE, -1, null,
            (conn, res) => {
                let path;
                try {
                    [path] = conn.call_finish(res).deepUnpack();
                } catch (e) {
                    console.error(`${LOG} could not register with gnome-session: ${e.message}`);
                    return;
                }
                this._clientPath = path;
                if (!this._settings) {
                    // Disabled while the call was in flight.
                    this._unregisterSessionClient();
                    return;
                }
                this._clientSub = Gio.DBus.session.signal_subscribe(
                    'org.gnome.SessionManager',
                    'org.gnome.SessionManager.ClientPrivate',
                    null, path, null, Gio.DBusSignalFlags.NONE,
                    (_c, _s, _p, _i, signal) => this._onSessionSignal(signal));
            });
    }

    _onSessionSignal(signal) {
        switch (signal) {
        case 'QueryEndSession':
        case 'EndSession':
            this._saveForExit();
            this._sessionCall('EndSessionResponse', new GLib.Variant('(bs)', [true, '']));
            break;
        case 'CancelEndSession':
            this._ending = false;
            break;
        }
    }

    _sessionCall(method, params) {
        if (!this._clientPath)
            return;
        Gio.DBus.session.call(
            'org.gnome.SessionManager', this._clientPath,
            'org.gnome.SessionManager.ClientPrivate', method, params,
            null, Gio.DBusCallFlags.NONE, -1, null, null);
    }

    _unregisterSessionClient() {
        if (this._clientSub) {
            Gio.DBus.session.signal_unsubscribe(this._clientSub);
            this._clientSub = 0;
        }
        if (this._clientPath) {
            Gio.DBus.session.call(
                'org.gnome.SessionManager', '/org/gnome/SessionManager',
                'org.gnome.SessionManager', 'UnregisterClient',
                new GLib.Variant('(o)', [this._clientPath]),
                null, Gio.DBusCallFlags.NONE, -1, null, null);
            this._clientPath = null;
        }
    }

    // ---------------------------------------------------------------------
    // Restoring
    // ---------------------------------------------------------------------

    _restore() {
        let doc;
        try {
            const [, bytes] = GLib.file_get_contents(STATE_FILE);
            doc = JSON.parse(new TextDecoder().decode(bytes));
        } catch {
            this._startSaving(); // nothing saved yet
            return;
        }

        const saved = (doc.windows ?? []).filter(w => w.appId);
        const skipped = (doc.windows ?? []).length - saved.length;
        if (!saved.length) {
            this._startSaving();
            return;
        }

        this._restoring = true;
        this._pending = saved;
        this._total = saved.length + skipped;
        this._placed = 0;
        this._missing = [];
        this._sameMonitors = doc.monitors === global.display.get_n_monitors();

        this._prepareWorkspaces(saved);

        this._windowCreatedId = global.display.connect('window-created',
            (_d, win) => this._onWindow(win));
        // Apps that started on their own (autostart) already have windows.
        for (const actor of global.get_window_actors())
            this._onWindow(actor.get_meta_window());

        const appSystem = Shell.AppSystem.get_default();
        for (const id of new Set(saved.map(w => w.appId))) {
            const app = appSystem.lookup_app(id);
            if (!app) {
                this._missing.push(id.replace(/\.desktop$/, ''));
                this._pending = this._pending.filter(w => w.appId !== id);
                continue;
            }
            if (app.get_state() === Shell.AppState.STOPPED) {
                try {
                    app.activate();
                } catch (e) {
                    console.error(`${LOG} could not open ${id}: ${e.message}`);
                }
            }
        }

        this._schedule(RESTORE_WAIT_S * 1000, () => this._finishRestore());
        if (!this._pending.length)
            this._finishRestore();
    }

    _prepareWorkspaces(saved) {
        if (!Meta.prefs_get_dynamic_workspaces())
            return; // fixed workspaces: windows go to the nearest one that exists
        const manager = global.workspace_manager;
        const needed = Math.max(...saved.map(w => w.workspace)) + 1;
        while (manager.n_workspaces < needed)
            manager.append_new_workspace(false, global.get_current_time());
        // Keep them while windows arrive, or GNOME removes the empty ones.
        for (let i = 0; i < needed; i++)
            Main.wm.keepWorkspaceAlive(manager.get_workspace_by_index(i), RESTORE_WAIT_S * 1000);
    }

    _onWindow(win) {
        if (!this._restoring || this._seen.has(win) || !this._isTracked(win))
            return;
        this._seen.add(win);
        this._schedule(SETTLE_MS, () => this._place(win, 0));
    }

    _place(win, attempt) {
        if (!this._restoring || !win.get_compositor_private())
            return;
        const appId = this._appId(win);
        if (!appId) {
            // The app may not be matched to its window yet.
            if (attempt < SETTLE_RETRIES)
                this._schedule(SETTLE_MS, () => this._place(win, attempt + 1));
            return;
        }
        const candidates = this._pending.filter(w => w.appId === appId);
        if (!candidates.length)
            return;
        const title = win.get_title() ?? '';
        const state = candidates.find(w => w.title === title) ?? candidates[0];
        this._pending.splice(this._pending.indexOf(state), 1);
        try {
            this._apply(win, state);
            this._placed++;
        } catch (e) {
            console.error(`${LOG} could not place ${appId}: ${e.message}`);
        }
        if (!this._pending.length)
            this._finishRestore();
    }

    _apply(win, state) {
        const manager = global.workspace_manager;
        clearMaximized(win);

        // Positions are desktop-wide, so moving the frame also picks the
        // monitor. Skip it if the monitors changed (docked, undocked).
        if (this._sameMonitors && !state.fullscreen)
            win.move_resize_frame(true, state.x, state.y, state.width, state.height);

        if (state.sticky) {
            win.stick();
        } else if (!win.is_on_all_workspaces()) {
            const index = Math.min(state.workspace, manager.n_workspaces - 1);
            win.change_workspace_by_index(index, false);
        }

        if (state.maximized)
            setMaximized(win, state.maximized);
        if (state.fullscreen)
            win.make_fullscreen();
        if (state.minimized)
            win.minimize();
    }

    _finishRestore() {
        if (!this._restoring)
            return;
        this._restoring = false;
        if (this._windowCreatedId) {
            global.display.disconnect(this._windowCreatedId);
            this._windowCreatedId = 0;
        }
        let message = `Brought back ${this._placed} of ${this._total} windows.`;
        if (this._missing.length)
            message += ` Couldn't find: ${this._missing.join(', ')}.`;
        Main.notify('Keep My Desk', message);
        this._pending = [];
        this._startSaving();
    }

    _schedule(ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._sources.delete(id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        this._sources.add(id);
    }
}

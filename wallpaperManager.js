import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const BLACK_COLOR = new Cogl.Color({red: 0, green: 0, blue: 0, alpha: 255});
const SESSION_MANAGER_INHIBIT_IDLE = 8;

export class WallpaperManager {
    constructor(settings, player) {
        this._settings = settings;
        this._player = player;

        this._desktopGroup = null;
        this._lockGroup = null;
        this._screensaverGroup = null;
        this._screensaverGrab = null;
        this._screensaverArmed = false;
        this._screensaverArmId = 0;

        this._manualPaused = false;
        this._lockRetryId = 0;
        this._idleWatchId = 0;
        this._inhibitCookie = 0;
        this._idleMonitor = global.backend.get_core_idle_monitor();

        this._signals = [];
        this._connectSignals();
    }

    _connectSignals() {
        this._signals.push([
            Main.layoutManager,
            Main.layoutManager.connect('monitors-changed', () => this._rebuildAll()),
        ]);

        if (Main.screenShield) {
            this._signals.push([
                Main.screenShield,
                Main.screenShield.connect('active-changed', () => this._onScreenShieldChanged()),
            ]);
            this._signals.push([
                Main.screenShield,
                Main.screenShield.connect('locked-changed', () => this._onScreenShieldChanged()),
            ]);
            this._signals.push([
                Main.screenShield,
                Main.screenShield.connect('wake-up-screen', () => this._onScreenShieldChanged()),
            ]);
        }

        this._signals.push([
            global.display,
            global.display.connect('in-fullscreen-changed', () => this._syncPlayback()),
        ]);
    }

    init() {
        this._rebuildDesktop();
        this._onScreenShieldChanged();
        this._setupIdleWatch();
        this._syncPlayback();
    }

    setManualPaused(paused) {
        this._manualPaused = paused;
        this._syncPlayback();
    }

    get manualPaused() {
        return this._manualPaused;
    }

    get isScreensaverActive() {
        return this._screensaverGroup !== null;
    }

    onVideoDimensionsChanged() {
        this._relayoutGroup(this._desktopGroup);
        this._relayoutGroup(this._lockGroup);
        this._relayoutGroup(this._screensaverGroup);
    }

    onSettingsChanged(key) {
        switch (key) {
        case 'video-path':
            this._player.setVideoPath(this._settings.get_string('video-path'));
            this._syncPlayback();
            break;
        case 'mute-audio':
            this._player.setMute(this._settings.get_boolean('mute-audio'));
            break;
        case 'volume':
            this._player.setVolume(this._settings.get_double('volume'));
            break;
        case 'fps-limit':
            this._player.setFpsLimit(this._settings.get_int('fps-limit'));
            break;
        case 'scaling-mode':
            this.onVideoDimensionsChanged();
            break;
        case 'enable-desktop':
            this._rebuildDesktop();
            this._syncPlayback();
            break;
        case 'enable-lockscreen':
        case 'lockscreen-blur':
            this._onScreenShieldChanged();
            break;
        case 'enable-screensaver':
        case 'screensaver-timeout':
            this._setupIdleWatch();
            break;
        case 'pause-on-fullscreen':
            this._syncPlayback();
            break;
        }
    }

    _createMonitorActors(parentGroup) {
        const monitors = Main.layoutManager.monitors;
        for (let i = 0; i < monitors.length; i++) {
            const monitor = monitors[i];
            const container = new Clutter.Actor({
                x: monitor.x,
                y: monitor.y,
                width: monitor.width,
                height: monitor.height,
                clip_to_allocation: true,
                background_color: BLACK_COLOR,
            });
            container._monitorIndex = i;

            const videoActor = new Clutter.Actor({
                content: this._player.content,
            });
            container.add_child(videoActor);
            parentGroup.add_child(container);
        }
        this._relayoutGroup(parentGroup);
    }

    _relayoutGroup(group) {
        if (!group)
            return;

        const scalingMode = this._settings.get_string('scaling-mode');
        const videoW = this._player.videoWidth;
        const videoH = this._player.videoHeight;
        const monitors = Main.layoutManager.monitors;

        for (const container of group.get_children()) {
            const monitor = monitors[container._monitorIndex];
            if (!monitor)
                continue;

            container.set_position(monitor.x, monitor.y);
            container.set_size(monitor.width, monitor.height);

            const videoActor = container.get_first_child();
            if (!videoActor)
                continue;

            if (scalingMode === 'stretch') {
                videoActor.set_position(0, 0);
                videoActor.set_size(monitor.width, monitor.height);
                videoActor.content_gravity = Clutter.ContentGravity.RESIZE_FILL;
            } else if (scalingMode === 'contain') {
                videoActor.set_position(0, 0);
                videoActor.set_size(monitor.width, monitor.height);
                videoActor.content_gravity = Clutter.ContentGravity.RESIZE_ASPECT;
            } else {
                // 'cover' - fill monitor while preserving aspect ratio
                if (videoW > 0 && videoH > 0) {
                    const scale = Math.max(monitor.width / videoW, monitor.height / videoH);
                    const w = Math.ceil(videoW * scale);
                    const h = Math.ceil(videoH * scale);
                    videoActor.set_size(w, h);
                    videoActor.set_position(
                        Math.round((monitor.width - w) / 2),
                        Math.round((monitor.height - h) / 2)
                    );
                    videoActor.content_gravity = Clutter.ContentGravity.RESIZE_FILL;
                } else {
                    videoActor.set_position(0, 0);
                    videoActor.set_size(monitor.width, monitor.height);
                    videoActor.content_gravity = Clutter.ContentGravity.RESIZE_FILL;
                }
            }
        }
    }

    _rebuildAll() {
        this._rebuildDesktop();
        this._onScreenShieldChanged();
        if (this._screensaverGroup) {
            this._screensaverGroup.destroy_all_children();
            this._createMonitorActors(this._screensaverGroup);
        }
    }

    _rebuildDesktop() {
        if (this._desktopGroup) {
            this._desktopGroup.destroy();
            this._desktopGroup = null;
        }

        if (!this._settings.get_boolean('enable-desktop'))
            return;

        if (!Main.layoutManager._backgroundGroup)
            return;

        this._desktopGroup = new Clutter.Actor();
        this._desktopGroup.connect('destroy', () => {
            this._desktopGroup = null;
        });
        Main.layoutManager._backgroundGroup.add_child(this._desktopGroup);
        this._createMonitorActors(this._desktopGroup);
    }

    _onScreenShieldChanged() {
        this._clearLockRetry();

        const isShieldActive = Boolean(
            Main.screenShield?.active ||
            Main.screenShield?.locked ||
            Main.sessionMode.currentMode === 'unlock-dialog'
        );

        if (!isShieldActive || !this._settings.get_boolean('enable-lockscreen')) {
            if (this._lockGroup) {
                this._lockGroup.destroy();
                this._lockGroup = null;
            }
            this._syncPlayback();
            return;
        }

        // Stop screensaver if lock screen took over
        if (this._screensaverGroup)
            this.stopScreensaver(false);

        this._attachToUnlockDialog(0);
        this._syncPlayback();
    }

    _attachToUnlockDialog(attempt) {
        const dialog = Main.screenShield?._dialog;
        if (!dialog || !dialog._backgroundGroup) {
            if (attempt < 15) {
                this._lockRetryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
                    this._lockRetryId = 0;
                    this._attachToUnlockDialog(attempt + 1);
                    return GLib.SOURCE_REMOVE;
                });
            }
            return;
        }

        if (this._lockGroup) {
            this._lockGroup.destroy();
            this._lockGroup = null;
        }

        const lockGroup = new Clutter.Actor();
        lockGroup.connect('destroy', () => {
            if (this._lockGroup === lockGroup)
                this._lockGroup = null;
        });

        if (this._settings.get_boolean('lockscreen-blur')) {
            const blur = new Shell.BlurEffect({
                name: 'live-wallpaper-blur',
                radius: 28,
                brightness: 0.75,
            });
            lockGroup.add_effect(blur);
        }

        this._lockGroup = lockGroup;
        dialog.insert_child_above(lockGroup, dialog._backgroundGroup);
        this._createMonitorActors(lockGroup);
    }

    _clearLockRetry() {
        if (this._lockRetryId !== 0) {
            GLib.source_remove(this._lockRetryId);
            this._lockRetryId = 0;
        }
    }

    _setupIdleWatch() {
        if (this._idleWatchId !== 0) {
            this._idleMonitor.remove_watch(this._idleWatchId);
            this._idleWatchId = 0;
        }

        if (!this._settings.get_boolean('enable-screensaver'))
            return;

        const timeoutSec = this._settings.get_int('screensaver-timeout');
        if (timeoutSec <= 0)
            return;

        this._idleWatchId = this._idleMonitor.add_idle_watch(timeoutSec * 1000, () => {
            if (this._settings.get_boolean('enable-screensaver') && !Main.screenShield?.active)
                this.startScreensaver();
        });
    }

    startScreensaver() {
        if (this._screensaverGroup)
            return;

        if (Main.screenShield?.active)
            return;

        const overlay = new St.Widget({
            reactive: true,
            can_focus: true,
            x: 0,
            y: 0,
            width: global.stage.width,
            height: global.stage.height,
        });

        this._screensaverGroup = overlay;
        this._screensaverArmed = false;

        overlay.connect('destroy', () => {
            this._screensaverGroup = null;
            this._screensaverGrab = null;
        });

        overlay.connect('key-press-event', () => {
            this.stopScreensaver(true);
            return Clutter.EVENT_STOP;
        });

        overlay.connect('button-press-event', () => {
            this.stopScreensaver(true);
            return Clutter.EVENT_STOP;
        });

        overlay.connect('motion-event', () => {
            if (this._screensaverArmed)
                this.stopScreensaver(true);
            return Clutter.EVENT_STOP;
        });

        Main.layoutManager.uiGroup.add_child(overlay);
        this._createMonitorActors(overlay);

        try {
            this._screensaverGrab = Main.pushModal(overlay);
        } catch (e) {
            console.warn(`[LiveVideoWallpaper] pushModal failed for screensaver: ${e.message}`);
        }

        overlay.grab_key_focus();

        // Arm motion-to-dismiss after 500ms so accidental mouse jitter on launch doesn't immediately close it
        this._screensaverArmId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            this._screensaverArmId = 0;
            this._screensaverArmed = true;
            return GLib.SOURCE_REMOVE;
        });

        this._inhibitIdle();
        this._syncPlayback();
    }

    stopScreensaver(allowLock = false) {
        this._uninhibitIdle();

        if (this._screensaverArmId !== 0) {
            GLib.source_remove(this._screensaverArmId);
            this._screensaverArmId = 0;
        }
        this._screensaverArmed = false;

        if (this._screensaverGrab) {
            Main.popModal(this._screensaverGrab);
            this._screensaverGrab = null;
        }

        if (this._screensaverGroup) {
            this._screensaverGroup.destroy();
            this._screensaverGroup = null;
        }

        // Re-arm idle watch for the next idle period
        this._setupIdleWatch();

        if (allowLock && this._settings.get_boolean('screensaver-lock-on-exit'))
            Main.screenShield?.lock(true);

        this._syncPlayback();
    }

    _inhibitIdle() {
        if (this._inhibitCookie !== 0)
            return;

        Gio.DBus.session.call(
            'org.gnome.SessionManager',
            '/org/gnome/SessionManager',
            'org.gnome.SessionManager',
            'Inhibit',
            new GLib.Variant('(susu)', [
                'Live Video Wallpaper',
                0,
                'Screensaver video is playing',
                SESSION_MANAGER_INHIBIT_IDLE,
            ]),
            new GLib.VariantType('(u)'),
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (conn, res) => {
                try {
                    const reply = conn.call_finish(res);
                    const [cookie] = reply.deep_unpack();
                    if (this._screensaverGroup) {
                        this._inhibitCookie = cookie;
                    } else {
                        // Screensaver was already stopped before DBus reply arrived
                        conn.call(
                            'org.gnome.SessionManager',
                            '/org/gnome/SessionManager',
                            'org.gnome.SessionManager',
                            'Uninhibit',
                            new GLib.Variant('(u)', [cookie]),
                            null,
                            Gio.DBusCallFlags.NONE,
                            -1,
                            null,
                            null
                        );
                    }
                } catch (e) {
                    console.warn(`[LiveVideoWallpaper] Idle inhibit failed: ${e.message}`);
                }
            }
        );
    }

    _uninhibitIdle() {
        if (this._inhibitCookie === 0)
            return;

        const cookie = this._inhibitCookie;
        this._inhibitCookie = 0;
        Gio.DBus.session.call(
            'org.gnome.SessionManager',
            '/org/gnome/SessionManager',
            'org.gnome.SessionManager',
            'Uninhibit',
            new GLib.Variant('(u)', [cookie]),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            null
        );
    }

    _isAnyMonitorFullscreen() {
        const monitors = Main.layoutManager.monitors;
        for (let i = 0; i < monitors.length; i++) {
            if (global.display.get_monitor_in_fullscreen(i))
                return true;
        }
        return false;
    }

    _syncPlayback() {
        if (this._manualPaused) {
            this._player.pause();
            return;
        }

        const isShieldActive = Boolean(
            Main.screenShield?.active ||
            Main.screenShield?.locked ||
            Main.sessionMode.currentMode === 'unlock-dialog'
        );

        let shouldPlay = false;

        if (this._screensaverGroup) {
            shouldPlay = true;
        } else if (isShieldActive) {
            shouldPlay = this._settings.get_boolean('enable-lockscreen');
        } else if (this._settings.get_boolean('enable-desktop')) {
            const pauseFullscreen = this._settings.get_boolean('pause-on-fullscreen');
            shouldPlay = !(pauseFullscreen && this._isAnyMonitorFullscreen());
        }

        if (shouldPlay)
            this._player.play();
        else
            this._player.pause();
    }

    destroy() {
        this._clearLockRetry();

        if (this._idleWatchId !== 0) {
            this._idleMonitor.remove_watch(this._idleWatchId);
            this._idleWatchId = 0;
        }

        this.stopScreensaver(false);

        for (const [obj, id] of this._signals)
            obj.disconnect(id);
        this._signals = [];

        if (this._desktopGroup) {
            this._desktopGroup.destroy();
            this._desktopGroup = null;
        }

        if (this._lockGroup) {
            this._lockGroup.destroy();
            this._lockGroup = null;
        }
    }
}

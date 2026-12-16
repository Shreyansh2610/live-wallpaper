import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const SESSION_MANAGER_INHIBIT_IDLE = 8;

function createLockBlurEffect() {
    const props = {
        name: 'live-wallpaper-blur',
        brightness: 0.75,
    };
    if (GObject.Object.find_property.call(Shell.BlurEffect, 'radius'))
        props.radius = 28;
    else if (GObject.Object.find_property.call(Shell.BlurEffect, 'sigma'))
        props.sigma = 28;
    return new Shell.BlurEffect(props);
}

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
        this._pendingScreensaver = false;

        this._manualPaused = false;
        this._hasPlaybackError = false;
        this._lockRetryId = 0;
        this._raiseIdleId = 0;
        this._idleWatchId = 0;
        this._inhibitCookie = 0;
        this._lastErrorNotified = '';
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

    onFrameStateChanged(hasFrame) {
        if (this._desktopGroup) {
            this._desktopGroup.visible = hasFrame && this._settings.get_boolean('enable-desktop');
            if (this._desktopGroup.visible)
                this._raiseDesktopGroup();
        }
        if (this._lockGroup)
            this._lockGroup.visible = hasFrame && this._settings.get_boolean('enable-lockscreen');

        if (hasFrame) {
            this._hasPlaybackError = false;
            if (this._pendingScreensaver) {
                this._pendingScreensaver = false;
                this._showScreensaverOverlay();
            }
        }
    }

    onPlaybackError(message) {
        this._hasPlaybackError = true;
        this._pendingScreensaver = false;
        if (this._screensaverGroup && !this._player.hasFrame)
            this.stopScreensaver(false);

        const isMissingPlugin = /missing a plug-in|missing decoder/i.test(message);
        const userMessage = isMissingPlugin
            ? 'Missing GStreamer video codec (install gstreamer1.0-libav and gstreamer1.0-plugins-bad, or use a WebM/VP8/VP9 video).'
            : message;

        if (this._lastErrorNotified !== userMessage) {
            this._lastErrorNotified = userMessage;
            Main.notify('Live Video Wallpaper', userMessage);
        }
    }

    onSettingsChanged(key) {
        switch (key) {
        case 'video-path':
            this._hasPlaybackError = false;
            this._lastErrorNotified = '';
            this._pendingScreensaver = false;
            this._player.setVideoPath(this._settings.get_string('video-path'));
            this._setupIdleWatch();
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

    _createMonitorActors(parentGroup, {blurEffect = false} = {}) {
        const monitors = Main.layoutManager.monitors;
        for (let i = 0; i < monitors.length; i++) {
            const monitor = monitors[i];
            let container;
            if (blurEffect) {
                container = new St.Widget({
                    x: monitor.x,
                    y: monitor.y,
                    width: monitor.width,
                    height: monitor.height,
                    clip_to_allocation: true,
                });
                container.add_effect(createLockBlurEffect());
            } else {
                container = new Clutter.Actor({
                    x: monitor.x,
                    y: monitor.y,
                    width: monitor.width,
                    height: monitor.height,
                    clip_to_allocation: true,
                });
            }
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
            this._screensaverGroup.set_size(global.stage.width, global.stage.height);
            this._screensaverGroup.destroy_all_children();
            this._createMonitorActors(this._screensaverGroup);
        }
    }

    _raiseDesktopGroup() {
        const bgGroup = Main.layoutManager._backgroundGroup;
        if (!bgGroup || !this._desktopGroup || this._desktopGroup.get_parent() !== bgGroup)
            return;
        try {
            bgGroup.set_child_above_sibling(this._desktopGroup, null);
        } catch (_e) {
            // Ignore if background group is mid-update
        }
    }

    _rebuildDesktop() {
        if (this._raiseIdleId !== 0) {
            GLib.source_remove(this._raiseIdleId);
            this._raiseIdleId = 0;
        }

        if (this._desktopGroup) {
            this._desktopGroup.destroy();
            this._desktopGroup = null;
        }

        if (!this._settings.get_boolean('enable-desktop'))
            return;

        if (!Main.layoutManager._backgroundGroup)
            return;

        this._desktopGroup = new Clutter.Actor({
            visible: this._player.hasFrame,
        });
        this._desktopGroup.connect('destroy', () => {
            this._desktopGroup = null;
        });
        Main.layoutManager._backgroundGroup.add_child(this._desktopGroup);
        this._createMonitorActors(this._desktopGroup);

        // Re-raise after LayoutManager finishes async background creation on monitor changes
        this._raiseIdleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            this._raiseIdleId = 0;
            this._raiseDesktopGroup();
            return GLib.SOURCE_REMOVE;
        });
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
        this._pendingScreensaver = false;
        if (this._screensaverGroup)
            this.stopScreensaver(false);

        this._attachToUnlockDialog(0);
        this._syncPlayback();
    }

    _attachToUnlockDialog(attempt) {
        const dialog = Main.screenShield?._dialog;
        if (!dialog || !dialog._backgroundGroup || dialog._backgroundGroup.get_parent() !== dialog) {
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

        const lockGroup = new Clutter.Actor({
            visible: this._player.hasFrame,
        });
        lockGroup.connect('destroy', () => {
            if (this._lockGroup === lockGroup)
                this._lockGroup = null;
        });

        try {
            this._lockGroup = lockGroup;
            dialog.insert_child_above(lockGroup, dialog._backgroundGroup);
            this._createMonitorActors(lockGroup, {
                blurEffect: this._settings.get_boolean('lockscreen-blur'),
            });
        } catch (e) {
            console.warn(`[LiveVideoWallpaper] Failed to attach lock screen wallpaper: ${e.message}`);
            lockGroup.destroy();
        }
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

        if (!this._settings.get_boolean('enable-screensaver') || this._hasPlaybackError)
            return;

        const timeoutSec = this._settings.get_int('screensaver-timeout');
        if (timeoutSec <= 0)
            return;

        this._idleWatchId = this._idleMonitor.add_idle_watch(timeoutSec * 1000, () => {
            if (this._settings.get_boolean('enable-screensaver') && !Main.screenShield?.active)
                this.startScreensaver({manual: false});
        });
    }

    startScreensaver({manual = false} = {}) {
        if (this._screensaverGroup)
            return;

        if (Main.layoutManager._startingUp || Main.sessionMode.isGreeter)
            return;

        if (Main.screenShield?.active || Main.screenShield?.locked ||
            Main.sessionMode.currentMode === 'unlock-dialog')
            return;

        if (manual) {
            this._hasPlaybackError = false;
            this._lastErrorNotified = '';
        } else if (this._hasPlaybackError) {
            return;
        }

        // Never trap the user in a black modal overlay if no video file is configured
        if (!this._player.hasValidVideoFile()) {
            if (manual)
                Main.notify('Live Video Wallpaper', 'No valid video file selected.');
            return;
        }

        // Wait for at least one decoded frame before displaying the modal overlay
        // so codec/playback errors never flash a black screen.
        if (!this._player.hasFrame) {
            this._pendingScreensaver = true;
            this._player.play();
            return;
        }

        this._showScreensaverOverlay();
    }

    _showScreensaverOverlay() {
        if (this._screensaverGroup)
            return;

        if (Main.layoutManager._startingUp || Main.sessionMode.isGreeter ||
            Main.screenShield?.active || Main.screenShield?.locked ||
            Main.sessionMode.currentMode === 'unlock-dialog')
            return;

        const overlay = new St.Widget({
            reactive: true,
            can_focus: true,
            x: 0,
            y: 0,
            width: global.stage.width,
            height: global.stage.height,
            style: 'background-color: #000000;',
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

        overlay.connect('touch-event', () => {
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
            this._screensaverGrab = null;
        }

        if (!this._screensaverGrab) {
            this.stopScreensaver(false);
            return;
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
        this._pendingScreensaver = false;
        this._uninhibitIdle();

        if (this._screensaverArmId !== 0) {
            GLib.source_remove(this._screensaverArmId);
            this._screensaverArmId = 0;
        }
        this._screensaverArmed = false;

        if (this._screensaverGrab) {
            try {
                Main.popModal(this._screensaverGrab);
            } catch (e) {
                console.warn(`[LiveVideoWallpaper] popModal warning: ${e.message}`);
            }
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

        if (this._raiseIdleId !== 0) {
            GLib.source_remove(this._raiseIdleId);
            this._raiseIdleId = 0;
        }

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

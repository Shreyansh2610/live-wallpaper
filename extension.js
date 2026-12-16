import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {VideoPlayer} from './videoPlayer.js';
import {WallpaperManager} from './wallpaperManager.js';

const LiveWallpaperIndicator = GObject.registerClass(
class LiveWallpaperIndicator extends PanelMenu.Button {
    _init(extension, settings, manager) {
        super._init(0.0, 'Live Video Wallpaper');
        this._extension = extension;
        this._settings = settings;
        this._manager = manager;

        const icon = new St.Icon({
            icon_name: 'video-x-generic-symbolic',
            style_class: 'system-status-icon',
        });
        this.add_child(icon);

        this._playPauseItem = new PopupMenu.PopupMenuItem('Pause Video');
        this._playPauseItem.connect('activate', () => {
            const nextPaused = !this._manager.manualPaused;
            this._manager.setManualPaused(nextPaused);
            this._playPauseItem.label.text = nextPaused ? 'Resume Video' : 'Pause Video';
        });
        this.menu.addMenuItem(this._playPauseItem);

        const screensaverItem = new PopupMenu.PopupMenuItem('Start Screensaver Now');
        screensaverItem.connect('activate', () => {
            this.menu.close();
            this._manager.startScreensaver({manual: true});
        });
        this.menu.addMenuItem(screensaverItem);

        const lockItem = new PopupMenu.PopupMenuItem('Lock Screen (Test Lock Wallpaper)');
        lockItem.connect('activate', () => {
            this.menu.close();
            Main.screenShield?.lock(true);
        });
        this.menu.addMenuItem(lockItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._desktopSwitch = new PopupMenu.PopupSwitchMenuItem(
            'Desktop Wallpaper',
            this._settings.get_boolean('enable-desktop')
        );
        this._desktopSwitch.connect('toggled', (_item, state) => {
            this._settings.set_boolean('enable-desktop', state);
        });
        this.menu.addMenuItem(this._desktopSwitch);

        this._lockSwitch = new PopupMenu.PopupSwitchMenuItem(
            'Lock Screen Wallpaper',
            this._settings.get_boolean('enable-lockscreen')
        );
        this._lockSwitch.connect('toggled', (_item, state) => {
            this._settings.set_boolean('enable-lockscreen', state);
        });
        this.menu.addMenuItem(this._lockSwitch);

        this._screensaverSwitch = new PopupMenu.PopupSwitchMenuItem(
            'Screensaver Mode',
            this._settings.get_boolean('enable-screensaver')
        );
        this._screensaverSwitch.connect('toggled', (_item, state) => {
            this._settings.set_boolean('enable-screensaver', state);
        });
        this.menu.addMenuItem(this._screensaverSwitch);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const prefsItem = new PopupMenu.PopupMenuItem('Settings…');
        prefsItem.connect('activate', () => {
            this.menu.close();
            try {
                const res = this._extension.openPreferences();
                if (res && typeof res.catch === 'function')
                    res.catch(e => console.error(`[LiveVideoWallpaper] openPreferences failed: ${e.message}`));
            } catch (e) {
                console.error(`[LiveVideoWallpaper] openPreferences error: ${e.message}`);
            }
        });
        this.menu.addMenuItem(prefsItem);
    }

    syncFromSettings() {
        this._desktopSwitch.setToggleState(this._settings.get_boolean('enable-desktop'));
        this._lockSwitch.setToggleState(this._settings.get_boolean('enable-lockscreen'));
        this._screensaverSwitch.setToggleState(this._settings.get_boolean('enable-screensaver'));
    }
});

export default class LiveVideoWallpaperExtension extends Extension {
    enable() {
        if (Main.sessionMode.isGreeter)
            return;

        this._isEnabled = true;
        this._startupCompleteId = 0;
        this._deferredInitId = 0;

        this._settings = this.getSettings();

        this._player = new VideoPlayer({
            extensionPath: this.path,
            videoPath: this._settings.get_string('video-path'),
            muteAudio: this._settings.get_boolean('mute-audio'),
            volume: this._settings.get_double('volume'),
            fpsLimit: this._settings.get_int('fps-limit'),
            onDimensionsChanged: () => this._manager?.onVideoDimensionsChanged(),
            onFrameStateChanged: hasFrame => this._manager?.onFrameStateChanged(hasFrame),
            onError: message => this._manager?.onPlaybackError(message),
        });

        this._manager = new WallpaperManager(this._settings, this._player);

        this._settingsSignalId = this._settings.connect('changed', (_settings, key) => {
            this._manager?.onSettingsChanged(key);
            this._indicator?.syncFromSettings();
        });

        this._sessionModeSignalId = Main.sessionMode.connect('updated', () => {
            this._updateIndicatorVisibility();
            this._manager?._onScreenShieldChanged();
        });

        this._updateIndicatorVisibility();

        // Defer attaching background/lockscreen actors and spawning video playback
        // until GNOME Shell finishes its login startup animation (_coverPane / uiGroup fade-in).
        if (Main.layoutManager._startingUp) {
            this._startupCompleteId = Main.layoutManager.connect('startup-complete', () => {
                if (this._startupCompleteId) {
                    Main.layoutManager.disconnect(this._startupCompleteId);
                    this._startupCompleteId = 0;
                }
                this._scheduleManagerInit(150);
            });
        } else {
            this._scheduleManagerInit(50);
        }
    }

    _scheduleManagerInit(delayMs) {
        if (!this._isEnabled || this._deferredInitId !== 0)
            return;

        this._deferredInitId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._deferredInitId = 0;
            if (this._isEnabled && this._manager) {
                try {
                    this._manager.init();
                } catch (e) {
                    console.error(`[LiveVideoWallpaper] Manager init failed: ${e.message}`);
                }
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _updateIndicatorVisibility() {
        const isUnlockDialog = Main.sessionMode.currentMode === 'unlock-dialog';
        if (isUnlockDialog) {
            if (this._indicator) {
                this._indicator.destroy();
                this._indicator = null;
            }
        } else if (!this._indicator && this._manager) {
            this._indicator = new LiveWallpaperIndicator(this, this._settings, this._manager);
            Main.panel.addToStatusArea(this.uuid, this._indicator);
        }
    }

    disable() {
        this._isEnabled = false;

        if (this._startupCompleteId) {
            Main.layoutManager.disconnect(this._startupCompleteId);
            this._startupCompleteId = 0;
        }

        if (this._deferredInitId !== 0) {
            GLib.source_remove(this._deferredInitId);
            this._deferredInitId = 0;
        }

        if (this._sessionModeSignalId) {
            Main.sessionMode.disconnect(this._sessionModeSignalId);
            this._sessionModeSignalId = 0;
        }

        if (this._settingsSignalId && this._settings) {
            this._settings.disconnect(this._settingsSignalId);
            this._settingsSignalId = 0;
        }

        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }

        if (this._manager) {
            this._manager.destroy();
            this._manager = null;
        }

        if (this._player) {
            this._player.destroy();
            this._player = null;
        }

        this._settings = null;
    }
}

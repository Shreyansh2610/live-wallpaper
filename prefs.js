import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class LiveVideoWallpaperPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage({
            title: 'Live Video Wallpaper',
            icon_name: 'video-x-generic-symbolic',
        });
        window.add(page);

        // Video Source Group
        const sourceGroup = new Adw.PreferencesGroup({
            title: 'Video Source',
            description: 'Select the video or animated GIF file to play on your desktop, lock screen, and screensaver.',
        });
        page.add(sourceGroup);

        const videoRow = new Adw.ActionRow({
            title: 'Video / GIF File',
            subtitle: settings.get_string('video-path') || 'No file selected',
        });
        const chooseBtn = new Gtk.Button({
            label: 'Choose…',
            valign: Gtk.Align.CENTER,
        });
        chooseBtn.connect('clicked', () => {
            const dialog = new Gtk.FileDialog({
                title: 'Select Wallpaper Video or GIF',
                modal: true,
            });
            const filter = new Gtk.FileFilter();
            filter.set_name('Video & GIF Files');
            filter.add_mime_type('video/*');
            filter.add_mime_type('image/gif');
            const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
            filters.append(filter);
            dialog.set_filters(filters);

            const currentPath = settings.get_string('video-path');
            if (currentPath) {
                const file = Gio.File.new_for_path(currentPath);
                if (file.get_parent())
                    dialog.set_initial_folder(file.get_parent());
            }

            dialog.open(window, null, (_dlg, result) => {
                try {
                    const selected = dialog.open_finish(result);
                    const path = selected?.get_path();
                    if (path) {
                        settings.set_string('video-path', path);
                        videoRow.subtitle = path;
                    }
                } catch (_e) {
                    // User cancelled
                }
            });
        });
        videoRow.add_suffix(chooseBtn);
        videoRow.activatable_widget = chooseBtn;
        sourceGroup.add(videoRow);

        // Modes Group
        const modesGroup = new Adw.PreferencesGroup({
            title: 'Where to Play',
        });
        page.add(modesGroup);

        const desktopSwitch = new Adw.SwitchRow({
            title: 'Desktop Live Wallpaper',
            subtitle: 'Play video behind desktop windows',
        });
        settings.bind('enable-desktop', desktopSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        modesGroup.add(desktopSwitch);

        const lockSwitch = new Adw.SwitchRow({
            title: 'Lock Screen Wallpaper',
            subtitle: 'Play video behind the clock and unlock prompt',
        });
        settings.bind('enable-lockscreen', lockSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        modesGroup.add(lockSwitch);

        const lockBlurSwitch = new Adw.SwitchRow({
            title: 'Blur Lock Screen Video',
            subtitle: 'Apply a subtle blur effect on the lock screen',
        });
        settings.bind('lockscreen-blur', lockBlurSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        modesGroup.add(lockBlurSwitch);

        // Screensaver Group
        const ssGroup = new Adw.PreferencesGroup({
            title: 'Screensaver Mode',
        });
        page.add(ssGroup);

        const ssSwitch = new Adw.SwitchRow({
            title: 'Enable Screensaver Mode',
            subtitle: 'Show fullscreen video after idle timeout or from the top bar menu',
        });
        settings.bind('enable-screensaver', ssSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        ssGroup.add(ssSwitch);

        const timeoutRow = new Adw.SpinRow({
            title: 'Idle Timeout (seconds)',
            subtitle: 'Set to 0 for manual trigger only',
            adjustment: new Gtk.Adjustment({
                lower: 0,
                upper: 3600,
                step_increment: 10,
                page_increment: 60,
                value: settings.get_int('screensaver-timeout'),
            }),
        });
        settings.bind('screensaver-timeout', timeoutRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        ssGroup.add(timeoutRow);

        const ssLockSwitch = new Adw.SwitchRow({
            title: 'Lock Screen on Dismiss',
            subtitle: 'Require password unlock when exiting the screensaver',
        });
        settings.bind('screensaver-lock-on-exit', ssLockSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        ssGroup.add(ssLockSwitch);

        // Playback & Performance Group
        const perfGroup = new Adw.PreferencesGroup({
            title: 'Playback & Performance',
        });
        page.add(perfGroup);

        const scalingOptions = ['cover', 'contain', 'stretch'];
        const scalingLabels = new Gtk.StringList({
            strings: ['Cover (Fill & Crop)', 'Contain (Fit with Bars)', 'Stretch'],
        });
        const scalingRow = new Adw.ComboRow({
            title: 'Scaling Mode',
            model: scalingLabels,
            selected: Math.max(0, scalingOptions.indexOf(settings.get_string('scaling-mode'))),
        });
        scalingRow.connect('notify::selected', () => {
            const idx = scalingRow.selected;
            if (idx >= 0 && idx < scalingOptions.length)
                settings.set_string('scaling-mode', scalingOptions[idx]);
        });
        perfGroup.add(scalingRow);

        const muteSwitch = new Adw.SwitchRow({
            title: 'Mute Audio',
            subtitle: 'Silence video audio track',
        });
        settings.bind('mute-audio', muteSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        perfGroup.add(muteSwitch);

        const fullscreenPauseSwitch = new Adw.SwitchRow({
            title: 'Pause Desktop Video on Fullscreen',
            subtitle: 'Save CPU/GPU when a fullscreen app or game is open',
        });
        settings.bind('pause-on-fullscreen', fullscreenPauseSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        perfGroup.add(fullscreenPauseSwitch);

        const fpsRow = new Adw.SpinRow({
            title: 'Target Frame Rate (FPS)',
            subtitle: 'Lower values reduce CPU usage',
            adjustment: new Gtk.Adjustment({
                lower: 10,
                upper: 60,
                step_increment: 5,
                page_increment: 10,
                value: settings.get_int('fps-limit'),
            }),
        });
        settings.bind('fps-limit', fpsRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        perfGroup.add(fpsRow);
    }
}

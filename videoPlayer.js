import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gst from 'gi://Gst';
import GstApp from 'gi://GstApp';
import St from 'gi://St';

let gstInitialized = false;

function ensureGstInitialized() {
    if (!gstInitialized) {
        Gst.init(null);
        gstInitialized = true;
    }
}

/**
 * Shared GStreamer playbin + AppSink video decoder that renders frames
 * into a single St.ImageContent usable by multiple Clutter.Actors.
 */
export class VideoPlayer {
    constructor({videoPath, muteAudio = true, volume = 0.0, fpsLimit = 30, onDimensionsChanged = null}) {
        ensureGstInitialized();

        this._videoPath = videoPath;
        this._muteAudio = muteAudio;
        this._volume = volume;
        this._fpsLimit = fpsLimit;
        this._onDimensionsChanged = onDimensionsChanged;

        this._coglContext = global.stage.context.get_backend().get_cogl_context();
        this._content = St.ImageContent.new_with_preferred_size(1920, 1080);

        this._videoWidth = 0;
        this._videoHeight = 0;
        this._pipeline = null;
        this._appsink = null;
        this._bus = null;
        this._tickId = 0;
        this._isPlaying = false;
        this._isDestroyed = false;

        this._buildPipeline();
    }

    get content() {
        return this._content;
    }

    get videoWidth() {
        return this._videoWidth;
    }

    get videoHeight() {
        return this._videoHeight;
    }

    get isPlaying() {
        return this._isPlaying;
    }

    _buildPipeline() {
        if (this._pipeline) {
            this._pipeline.set_state(Gst.State.NULL);
            this._pipeline = null;
            this._appsink = null;
            this._bus = null;
        }

        const pipeline = Gst.ElementFactory.make('playbin', 'live-wallpaper-playbin');
        if (!pipeline) {
            console.error('[LiveVideoWallpaper] Failed to create GStreamer playbin element');
            return;
        }

        const videoBin = Gst.parse_bin_from_description(
            'videoconvert ! video/x-raw,format=RGBA ! appsink name=appsink max-buffers=1 drop=true sync=true emit-signals=false',
            true
        );
        const appsink = videoBin.get_by_name('appsink');
        if (!appsink) {
            console.error('[LiveVideoWallpaper] Failed to create appsink');
            return;
        }

        pipeline.set_property('video-sink', videoBin);
        pipeline.set_property('mute', this._muteAudio);
        pipeline.set_property('volume', this._volume);

        if (this._videoPath) {
            const file = Gio.File.new_for_path(this._videoPath);
            pipeline.set_property('uri', file.get_uri());
        }

        this._pipeline = pipeline;
        this._appsink = appsink;
        this._bus = pipeline.get_bus();
    }

    setVideoPath(videoPath) {
        if (this._videoPath === videoPath)
            return;

        this._videoPath = videoPath;
        const wasPlaying = this._isPlaying;
        this.stop();
        this._videoWidth = 0;
        this._videoHeight = 0;
        this._buildPipeline();
        if (wasPlaying)
            this.play();
    }

    setMute(mute) {
        this._muteAudio = mute;
        if (this._pipeline)
            this._pipeline.set_property('mute', mute);
    }

    setVolume(volume) {
        this._volume = volume;
        if (this._pipeline)
            this._pipeline.set_property('volume', volume);
    }

    setFpsLimit(fpsLimit) {
        const clamped = Math.max(10, Math.min(60, fpsLimit));
        if (this._fpsLimit === clamped)
            return;

        this._fpsLimit = clamped;
        if (this._isPlaying) {
            this._stopTick();
            this._startTick();
        }
    }

    play() {
        if (this._isDestroyed || !this._pipeline || !this._videoPath)
            return;

        const file = Gio.File.new_for_path(this._videoPath);
        if (!file.query_exists(null)) {
            console.warn(`[LiveVideoWallpaper] Video file not found: ${this._videoPath}`);
            return;
        }

        this._isPlaying = true;
        this._pipeline.set_state(Gst.State.PLAYING);
        this._startTick();
    }

    pause() {
        if (this._isDestroyed || !this._pipeline)
            return;

        this._isPlaying = false;
        this._stopTick();
        this._pipeline.set_state(Gst.State.PAUSED);
    }

    stop() {
        if (this._isDestroyed || !this._pipeline)
            return;

        this._isPlaying = false;
        this._stopTick();
        this._pipeline.set_state(Gst.State.NULL);
    }

    _startTick() {
        if (this._tickId !== 0)
            return;

        const intervalMs = Math.max(16, Math.round(1000 / this._fpsLimit));
        this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, intervalMs, () => {
            if (this._isDestroyed || !this._isPlaying) {
                this._tickId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._pollFrame();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopTick() {
        if (this._tickId !== 0) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
    }

    _pollFrame() {
        if (!this._pipeline || !this._appsink || !this._bus)
            return;

        // Handle EOS (seamless loop) and errors on the main thread
        let msg = this._bus.pop_filtered(Gst.MessageType.EOS | Gst.MessageType.ERROR);
        while (msg !== null) {
            if (msg.type === Gst.MessageType.EOS) {
                this._pipeline.seek_simple(
                    Gst.Format.TIME,
                    Gst.SeekFlags.FLUSH | Gst.SeekFlags.KEY_UNIT,
                    0
                );
            } else if (msg.type === Gst.MessageType.ERROR) {
                const [err, debug] = msg.parse_error();
                console.error(`[LiveVideoWallpaper] GStreamer error: ${err?.message} (${debug})`);
            }
            msg = this._bus.pop_filtered(Gst.MessageType.EOS | Gst.MessageType.ERROR);
        }

        // Pull latest decoded RGBA frame without blocking
        const sample = this._appsink.try_pull_sample(0);
        if (!sample)
            return;

        const caps = sample.get_caps();
        if (!caps)
            return;

        const structure = caps.get_structure(0);
        if (!structure)
            return;

        const [okW, width] = structure.get_int('width');
        const [okH, height] = structure.get_int('height');
        if (!okW || !okH || width <= 0 || height <= 0)
            return;

        if (width !== this._videoWidth || height !== this._videoHeight) {
            this._videoWidth = width;
            this._videoHeight = height;
            this._content.set_preferred_width(width);
            this._content.set_preferred_height(height);
            this._onDimensionsChanged?.(width, height);
        }

        const buffer = sample.get_buffer();
        if (!buffer)
            return;

        const [okMap, mapInfo] = buffer.map(Gst.MapFlags.READ);
        if (!okMap)
            return;

        try {
            const rowStride = Math.floor(mapInfo.size / height);
            const bytes = GLib.Bytes.new(mapInfo.data);
            this._content.set_bytes(
                this._coglContext,
                bytes,
                Cogl.PixelFormat.RGBA_8888,
                width,
                height,
                rowStride
            );
        } finally {
            buffer.unmap(mapInfo);
        }
    }

    destroy() {
        this._isDestroyed = true;
        this._isPlaying = false;
        this._stopTick();
        if (this._pipeline) {
            this._pipeline.set_state(Gst.State.NULL);
            this._pipeline = null;
        }
        this._appsink = null;
        this._bus = null;
        this._content = null;
    }
}

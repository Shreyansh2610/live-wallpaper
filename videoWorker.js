import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gst from 'gi://Gst';

const FRAME_MAGIC = 0x4C565746; // 'LVWF'
const ERROR_MAGIC = 0x4C565745; // 'LVWE'
const GST_PLAY_FLAG_VIDEO = 1 << 0;
const GST_PLAY_FLAG_AUDIO = 1 << 1;
const GST_PLAY_FLAG_TEXT = 1 << 2;

let UnixInputStream;
let UnixOutputStream;
try {
    const GioUnix = (await import('gi://GioUnix')).default;
    UnixInputStream = GioUnix.InputStream;
    UnixOutputStream = GioUnix.OutputStream;
} catch (_e) {
    UnixInputStream = Gio.UnixInputStream;
    UnixOutputStream = Gio.UnixOutputStream;
}

Gst.init(null);

class VideoWorker {
    constructor(shmPath) {
        this._shmPath = shmPath;
        this._shmIo = null;
        this._shmOut = null;
        this._lastShmSize = 0;
        this._packedBuffer = null;

        this._loop = GLib.MainLoop.new(null, false);
        this._cancellable = new Gio.Cancellable();

        this._stdin = new Gio.DataInputStream({
            base_stream: new UnixInputStream({fd: 0, close_fd: false}),
        });
        this._stdout = new UnixOutputStream({fd: 1, close_fd: false});

        this._pipeline = null;
        this._appsink = null;
        this._bus = null;
        this._tickId = 0;

        this._videoPath = '';
        this._muteAudio = true;
        this._volume = 0.0;
        this._fpsLimit = 30;
        this._isPlaying = false;
        this._awaitingAck = false;
        this._isQuitting = false;
    }

    run() {
        this._readNextCommand();
        this._loop.run();
    }

    _readNextCommand() {
        if (this._isQuitting)
            return;

        this._stdin.read_line_async(GLib.PRIORITY_DEFAULT, this._cancellable, (stream, res) => {
            if (this._isQuitting)
                return;

            try {
                const [lineBytes] = stream.read_line_finish(res);
                if (lineBytes === null) {
                    this._quit();
                    return;
                }

                const line = new TextDecoder().decode(lineBytes).trim();
                if (line.length > 0)
                    this._handleCommand(line);
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    console.error(`[LiveVideoWallpaper Worker] stdin read error: ${e.message}`);
                this._quit();
                return;
            }

            this._readNextCommand();
        });
    }

    _handleCommand(line) {
        let msg;
        try {
            msg = JSON.parse(line);
        } catch (_e) {
            return;
        }

        switch (msg.cmd) {
        case 'ack':
            this._awaitingAck = false;
            break;
        case 'play':
            if (typeof msg.mute === 'boolean')
                this._muteAudio = msg.mute;
            if (typeof msg.volume === 'number')
                this._volume = msg.volume;
            if (typeof msg.fps === 'number')
                this._fpsLimit = Math.max(10, Math.min(60, msg.fps));
            if (typeof msg.path === 'string')
                this._setVideoPath(msg.path);
            this._play();
            break;
        case 'pause':
            this._pause();
            break;
        case 'stop':
            this._stop();
            break;
        case 'config':
            if (typeof msg.mute === 'boolean')
                this._setMute(msg.mute);
            if (typeof msg.volume === 'number')
                this._setVolume(msg.volume);
            if (typeof msg.fps === 'number')
                this._setFpsLimit(msg.fps);
            break;
        case 'quit':
            this._quit();
            break;
        }
    }

    _destroyPipeline() {
        this._stopTick();
        if (this._pipeline) {
            this._pipeline.set_state(Gst.State.NULL);
            this._pipeline = null;
        }
        this._appsink = null;
        this._bus = null;
    }

    _buildPipeline() {
        this._destroyPipeline();

        const pipeline = Gst.ElementFactory.make('playbin', 'live-wallpaper-playbin');
        if (!pipeline) {
            console.error('[LiveVideoWallpaper Worker] Failed to create GStreamer playbin');
            return false;
        }

        const videoBin = Gst.parse_bin_from_description(
            'videoconvert ! videoscale ! video/x-raw,format=RGBA,width=[1,1920],height=[1,1080] ! appsink name=appsink max-buffers=1 drop=true sync=true emit-signals=false',
            true
        );
        const appsink = videoBin?.get_by_name('appsink');
        if (!appsink) {
            console.error('[LiveVideoWallpaper Worker] Failed to create appsink');
            return false;
        }

        pipeline.set_property('video-sink', videoBin);
        pipeline.set_property('buffer-size', 2 * 1024 * 1024);
        this._applyAudioConfig(pipeline);

        if (this._videoPath) {
            const file = Gio.File.new_for_path(this._videoPath);
            pipeline.set_property('uri', file.get_uri());
        }

        this._pipeline = pipeline;
        this._appsink = appsink;
        this._bus = pipeline.get_bus();
        return true;
    }

    _applyAudioConfig(pipeline) {
        if (!pipeline)
            return;

        if (this._muteAudio) {
            // Avoid connecting to PulseAudio/PipeWire when muted
            const fakesink = Gst.ElementFactory.make('fakesink', 'audio-fakesink');
            if (fakesink)
                pipeline.set_property('audio-sink', fakesink);
            const flags = pipeline.get_property('flags');
            pipeline.set_property('flags', (flags | GST_PLAY_FLAG_VIDEO) & ~(GST_PLAY_FLAG_AUDIO | GST_PLAY_FLAG_TEXT));
        } else {
            const flags = pipeline.get_property('flags');
            pipeline.set_property('flags', (flags | GST_PLAY_FLAG_VIDEO | GST_PLAY_FLAG_AUDIO) & ~GST_PLAY_FLAG_TEXT);
        }
        pipeline.set_property('mute', this._muteAudio);
        pipeline.set_property('volume', this._volume);
    }

    _setVideoPath(videoPath) {
        if (this._videoPath === videoPath && this._pipeline)
            return;

        this._videoPath = videoPath;
        this._awaitingAck = false;
        this._buildPipeline();
    }

    _setMute(mute) {
        if (this._muteAudio === mute)
            return;
        this._muteAudio = mute;
        if (this._pipeline) {
            const wasPlaying = this._isPlaying;
            if (wasPlaying)
                this._stop();
            this._buildPipeline();
            if (wasPlaying)
                this._play();
        }
    }

    _setVolume(volume) {
        this._volume = volume;
        if (this._pipeline)
            this._pipeline.set_property('volume', volume);
    }

    _setFpsLimit(fpsLimit) {
        const clamped = Math.max(10, Math.min(60, fpsLimit));
        if (this._fpsLimit === clamped)
            return;
        this._fpsLimit = clamped;
        if (this._isPlaying) {
            this._stopTick();
            this._startTick();
        }
    }

    _play() {
        if (!this._videoPath)
            return;

        const file = Gio.File.new_for_path(this._videoPath);
        if (!file.query_exists(null)) {
            const msg = `Video file not found: ${this._videoPath}`;
            console.warn(`[LiveVideoWallpaper Worker] ${msg}`);
            this._sendError(msg);
            return;
        }

        if (!this._pipeline && !this._buildPipeline()) {
            this._sendError('Failed to initialize GStreamer pipeline');
            return;
        }

        this._isPlaying = true;
        this._pipeline.set_state(Gst.State.PLAYING);
        this._startTick();
    }

    _pause() {
        this._isPlaying = false;
        this._stopTick();
        if (this._pipeline)
            this._pipeline.set_state(Gst.State.PAUSED);
    }

    _stop() {
        this._isPlaying = false;
        this._awaitingAck = false;
        this._stopTick();
        if (this._pipeline)
            this._pipeline.set_state(Gst.State.NULL);
    }

    _startTick() {
        if (this._tickId !== 0)
            return;

        const intervalMs = Math.max(16, Math.round(1000 / this._fpsLimit));
        this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, intervalMs, () => {
            if (this._isQuitting || !this._isPlaying) {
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
                const errText = err?.message || 'Unknown GStreamer error';
                console.error(`[LiveVideoWallpaper Worker] GStreamer error: ${errText} (${debug})`);
                this._sendError(errText);
                // Exit so the next play() picks up newly installed GStreamer plugins
                this._quit();
                return;
            }
            msg = this._bus.pop_filtered(Gst.MessageType.EOS | Gst.MessageType.ERROR);
        }

        if (this._awaitingAck)
            return;

        const sample = this._appsink.emit('try-pull-sample', 0);
        if (!sample)
            return;

        const caps = sample.get_caps();
        const structure = caps?.get_structure(0);
        if (!structure)
            return;

        const [okW, width] = structure.get_int('width');
        const [okH, height] = structure.get_int('height');
        if (!okW || !okH || width <= 0 || height <= 0)
            return;

        const buffer = sample.get_buffer();
        if (!buffer)
            return;

        const [okMap, mapInfo] = buffer.map(Gst.MapFlags.READ);
        if (!okMap)
            return;

        try {
            const expectedRowBytes = width * 4;
            const expectedSize = expectedRowBytes * height;
            if (mapInfo.size < expectedSize)
                return;

            if (!this._shmIo) {
                const shmFile = Gio.File.new_for_path(this._shmPath);
                this._shmIo = shmFile.replace_readwrite(
                    null,
                    false,
                    Gio.FileCreateFlags.PRIVATE,
                    this._cancellable
                );
                this._shmOut = this._shmIo.get_output_stream();
            }

            this._shmIo.seek(0, GLib.SeekType.SET, this._cancellable);

            if (mapInfo.size === expectedSize) {
                this._shmOut.write_all(mapInfo.data, this._cancellable);
            } else {
                // Strip any row stride padding, reusing a single buffer
                if (!this._packedBuffer || this._packedBuffer.length !== expectedSize)
                    this._packedBuffer = new Uint8Array(expectedSize);
                const srcStride = Math.floor(mapInfo.size / height);
                const src = mapInfo.data;
                for (let row = 0; row < height; row++) {
                    const srcOff = row * srcStride;
                    this._packedBuffer.set(src.subarray(srcOff, srcOff + expectedRowBytes), row * expectedRowBytes);
                }
                this._shmOut.write_all(this._packedBuffer, this._cancellable);
            }

            if (expectedSize < this._lastShmSize)
                this._shmIo.truncate(expectedSize, this._cancellable);
            this._lastShmSize = expectedSize;

            const header = new Uint8Array(16);
            const dv = new DataView(header.buffer);
            dv.setUint32(0, FRAME_MAGIC, true);
            dv.setUint32(4, width, true);
            dv.setUint32(8, height, true);
            dv.setUint32(12, expectedSize, true);

            this._stdout.write_bytes(GLib.Bytes.new(header), this._cancellable);
            this._awaitingAck = true;
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                console.error(`[LiveVideoWallpaper Worker] Frame write error: ${e.message}`);
            this._quit();
        } finally {
            buffer.unmap(mapInfo);
        }
    }

    _sendError(message) {
        if (this._isQuitting)
            return;
        try {
            const textBytes = new TextEncoder().encode(String(message || 'Playback error'));
            const header = new Uint8Array(16);
            const dv = new DataView(header.buffer);
            dv.setUint32(0, ERROR_MAGIC, true);
            dv.setUint32(4, 0, true);
            dv.setUint32(8, 0, true);
            dv.setUint32(12, textBytes.length, true);
            this._stdout.write_bytes(GLib.Bytes.new(header), this._cancellable);
            this._stdout.write_bytes(GLib.Bytes.new(textBytes), this._cancellable);
        } catch (_e) {
            // Ignore write errors while shutting down
        }
    }

    _quit() {
        if (this._isQuitting)
            return;
        this._isQuitting = true;
        this._cancellable.cancel();
        this._destroyPipeline();
        this._packedBuffer = null;
        try {
            this._shmIo?.close(null);
        } catch (_e) { /* ignore */ }
        this._shmIo = null;
        this._shmOut = null;
        this._loop.quit();
    }
}

const shmPath = ARGV[0];
if (!shmPath) {
    console.error('[LiveVideoWallpaper Worker] Missing shared memory path argument');
} else {
    const worker = new VideoWorker(shmPath);
    worker.run();
}

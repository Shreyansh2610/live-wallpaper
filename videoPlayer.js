import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import System from 'system';

const FRAME_MAGIC = 0x4C565746; // 'LVWF'
const ERROR_MAGIC = 0x4C565745; // 'LVWE'
const MAX_FRAME_BYTES = 64 * 1024 * 1024; // 64 MiB safety cap
const GC_INTERVAL_FRAMES = 30;

function getCoglContext() {
    try {
        const backend = global.stage?.context?.get_backend?.() ?? Clutter.get_default_backend?.();
        return backend?.get_cogl_context?.() ?? null;
    } catch (_e) {
        return null;
    }
}

/**
 * Out-of-process GStreamer video decoder controller that receives decoded RGBA
 * frames over a pipe from videoWorker.js and uploads them to St.ImageContent.
 * Keeping GStreamer out of the GNOME Shell compositor process prevents
 * plugin/codec/audio/EGL deadlocks from freezing the desktop on login.
 */
export class VideoPlayer {
    constructor({
        extensionPath,
        videoPath,
        muteAudio = true,
        volume = 0.0,
        fpsLimit = 30,
        onDimensionsChanged = null,
        onFrameStateChanged = null,
        onError = null,
    }) {
        this._workerPath = GLib.build_filenamev([extensionPath, 'videoWorker.py']);
        this._videoPath = videoPath;
        this._muteAudio = muteAudio;
        this._volume = volume;
        this._fpsLimit = Math.max(10, Math.min(60, fpsLimit));
        this._onDimensionsChanged = onDimensionsChanged;
        this._onFrameStateChanged = onFrameStateChanged;
        this._onError = onError;

        this._coglContext = getCoglContext();
        this._content = St.ImageContent.new_with_preferred_size(1280, 720);

        this._videoWidth = 0;
        this._videoHeight = 0;
        this._frameCount = 0;
        this._hasFrame = false;
        this._isPlaying = false;
        this._isDestroyed = false;

        this._proc = null;
        this._stdin = null;
        this._stdout = null;
        this._cancellable = null;
        this._shmPath = null;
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

    get hasFrame() {
        return this._hasFrame;
    }

    hasValidVideoFile() {
        if (!this._videoPath)
            return false;
        try {
            return Gio.File.new_for_path(this._videoPath).query_exists(null);
        } catch (_e) {
            return false;
        }
    }

    _ensureWorker() {
        if (this._isDestroyed || this._proc)
            return Boolean(this._proc);

        if (!this._coglContext) {
            console.error('[LiveVideoWallpaper] Failed to acquire CoglContext');
            return false;
        }

        try {
            const cancellable = new Gio.Cancellable();
            const shmPath = GLib.build_filenamev([
                GLib.get_user_runtime_dir(),
                `live-video-wallpaper-${Date.now()}-${Math.floor(Math.random() * 1e6)}.raw`,
            ]);
            const proc = Gio.Subprocess.new(
                ['python3', this._workerPath, shmPath],
                Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE
            );
            this._proc = proc;
            this._stdin = proc.get_stdin_pipe();
            this._stdout = proc.get_stdout_pipe();
            this._cancellable = cancellable;
            this._shmPath = shmPath;

            proc.wait_check_async(cancellable, (_p, res) => {
                try {
                    _p.wait_check_finish(res);
                } catch (e) {
                    if (!this._isDestroyed && !e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.warn(`[LiveVideoWallpaper] Video worker exited unexpectedly: ${e.message}`);
                }
                if (this._proc === proc)
                    this._cleanupWorker(false);
            });

            this._readNextFrame(proc, this._stdout, cancellable);
            return true;
        } catch (e) {
            console.error(`[LiveVideoWallpaper] Failed to spawn video worker: ${e.message}`);
            this._cleanupWorker(false);
            return false;
        }
    }

    _cleanupWorker(terminateProcess) {
        const proc = this._proc;
        const stdin = this._stdin;
        const stdout = this._stdout;
        const cancellable = this._cancellable;
        const shmPath = this._shmPath;

        this._proc = null;
        this._stdin = null;
        this._stdout = null;
        this._cancellable = null;
        this._shmPath = null;

        if (cancellable)
            cancellable.cancel();

        if (terminateProcess && proc) {
            try {
                if (stdin)
                    stdin.write_all(new TextEncoder().encode('{"cmd":"quit"}\n'), null);
            } catch (_e) {
                // Ignore broken pipe
            }
            try {
                proc.force_exit();
            } catch (_e) {
                // Ignore if already exited
            }
        }

        try {
            stdin?.close(null);
        } catch (_e) { /* ignore */ }
        try {
            stdout?.close(null);
        } catch (_e) { /* ignore */ }

        if (shmPath) {
            try {
                Gio.File.new_for_path(shmPath).delete(null);
            } catch (_e) { /* ignore */ }
        }

        if (!terminateProcess) {
            this._isPlaying = false;
            if (this._hasFrame) {
                this._hasFrame = false;
                this._onFrameStateChanged?.(false);
            }
        }
    }

    _sendCommand(obj) {
        if (this._isDestroyed || !this._stdin)
            return false;

        try {
            const payload = new TextEncoder().encode(`${JSON.stringify(obj)}\n`);
            this._stdin.write_all(payload, null);
            return true;
        } catch (e) {
            console.warn(`[LiveVideoWallpaper] Failed to write command to worker: ${e.message}`);
            this._cleanupWorker(true);
            return false;
        }
    }

    _readExactAsync(stream, length, cancellable, callback) {
        const chunks = [];
        let remaining = length;

        const step = () => {
            stream.read_bytes_async(remaining, GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
                let chunk;
                try {
                    chunk = s.read_bytes_finish(res);
                } catch (e) {
                    callback(e, null);
                    return;
                }

                if (!chunk || chunk.get_size() === 0) {
                    callback(new Error('EOF'), null);
                    return;
                }

                chunks.push(chunk);
                remaining -= chunk.get_size();
                if (remaining > 0) {
                    step();
                    return;
                }

                if (chunks.length === 1) {
                    callback(null, chunks[0]);
                } else {
                    const combined = new Uint8Array(length);
                    let offset = 0;
                    for (const c of chunks) {
                        const arr = c.toArray();
                        combined.set(arr, offset);
                        offset += arr.length;
                    }
                    callback(null, GLib.Bytes.new(combined));
                }
            });
        };

        step();
    }

    _readNextFrame(proc, stdout, cancellable) {
        if (this._isDestroyed || this._proc !== proc)
            return;

        this._readExactAsync(stdout, 16, cancellable, (err, headerBytes) => {
            if (err || this._isDestroyed || this._proc !== proc)
                return;

            const hArr = headerBytes.toArray();
            const dv = new DataView(hArr.buffer, hArr.byteOffset, 16);
            const magic = dv.getUint32(0, true);
            const width = dv.getUint32(4, true);
            const height = dv.getUint32(8, true);
            const byteLen = dv.getUint32(12, true);

            if (magic === ERROR_MAGIC && byteLen > 0 && byteLen <= 65536) {
                this._readExactAsync(stdout, byteLen, cancellable, (errPayloadErr, errBytes) => {
                    if (errPayloadErr || this._isDestroyed || this._proc !== proc)
                        return;
                    const errMsg = new TextDecoder().decode(errBytes.toArray());
                    this._isPlaying = false;
                    if (this._hasFrame) {
                        this._hasFrame = false;
                        this._onFrameStateChanged?.(false);
                    }
                    this._onError?.(errMsg);
                    this._readNextFrame(proc, stdout, cancellable);
                });
                return;
            }

            if (magic !== FRAME_MAGIC || width <= 0 || height <= 0 ||
                byteLen !== width * height * 4 || byteLen > MAX_FRAME_BYTES) {
                console.error(`[LiveVideoWallpaper] Invalid frame header from worker (${width}x${height}, ${byteLen} bytes)`);
                this._cleanupWorker(true);
                return;
            }

            try {
                const mapped = GLib.MappedFile.new(this._shmPath, false);
                const frameBytes = mapped.get_bytes();
                if (frameBytes.get_size() >= byteLen)
                    this._handleFrame(width, height, frameBytes);
            } catch (mapErr) {
                console.warn(`[LiveVideoWallpaper] Failed to map frame: ${mapErr.message}`);
            }

            this._frameCount++;
            if (this._frameCount >= GC_INTERVAL_FRAMES) {
                this._frameCount = 0;
                System.gc();
            }

            this._sendCommand({cmd: 'ack'});
            this._readNextFrame(proc, stdout, cancellable);
        });
    }

    _handleFrame(width, height, frameBytes) {
        if (this._isDestroyed || !this._content || !this._coglContext)
            return;

        if (width !== this._videoWidth || height !== this._videoHeight) {
            this._videoWidth = width;
            this._videoHeight = height;
            this._content.set_preferred_width(width);
            this._content.set_preferred_height(height);
            this._onDimensionsChanged?.(width, height);
        }

        try {
            this._content.set_bytes(
                this._coglContext,
                frameBytes,
                Cogl.PixelFormat.RGBA_8888,
                width,
                height,
                width * 4
            );
            if (!this._hasFrame) {
                this._hasFrame = true;
                this._onFrameStateChanged?.(true);
            }
        } catch (e) {
            console.error(`[LiveVideoWallpaper] Failed to upload frame bytes: ${e.message}`);
        }
    }

    setVideoPath(videoPath) {
        if (this._videoPath === videoPath)
            return;

        this._videoPath = videoPath;
        const wasPlaying = this._isPlaying;
        this.stop();
        this._videoWidth = 0;
        this._videoHeight = 0;
        if (this._hasFrame) {
            this._hasFrame = false;
            this._onFrameStateChanged?.(false);
        }
        if (wasPlaying)
            this.play();
    }

    setMute(mute) {
        this._muteAudio = mute;
        if (this._proc)
            this._sendCommand({cmd: 'config', mute});
    }

    setVolume(volume) {
        this._volume = volume;
        if (this._proc)
            this._sendCommand({cmd: 'config', volume});
    }

    setFpsLimit(fpsLimit) {
        const clamped = Math.max(10, Math.min(60, fpsLimit));
        if (this._fpsLimit === clamped)
            return;

        this._fpsLimit = clamped;
        if (this._proc)
            this._sendCommand({cmd: 'config', fps: clamped});
    }

    play() {
        if (this._isDestroyed || !this.hasValidVideoFile())
            return;

        if (this._isPlaying && this._proc)
            return;

        if (!this._ensureWorker())
            return;

        this._isPlaying = true;
        this._sendCommand({
            cmd: 'play',
            path: this._videoPath,
            mute: this._muteAudio,
            volume: this._volume,
            fps: this._fpsLimit,
        });
    }

    pause() {
        if (this._isDestroyed)
            return;

        this._isPlaying = false;
        if (this._proc)
            this._sendCommand({cmd: 'pause'});
    }

    stop() {
        if (this._isDestroyed)
            return;

        this._isPlaying = false;
        if (this._proc)
            this._sendCommand({cmd: 'stop'});
    }

    destroy() {
        this._isDestroyed = true;
        this._isPlaying = false;
        this._hasFrame = false;
        this._cleanupWorker(true);
        this._content = null;
        this._onDimensionsChanged = null;
        this._onFrameStateChanged = null;
        this._onError = null;
    }
}

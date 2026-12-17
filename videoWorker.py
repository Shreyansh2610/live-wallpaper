#!/usr/bin/env python3
"""Out-of-process FFmpeg video decoder writing RGBA frames to shared memory."""

import json
import mmap
import os
import struct
import subprocess
import sys
import threading

FRAME_MAGIC = 0x4C565746  # 'LVWF'
ERROR_MAGIC = 0x4C565745  # 'LVWE'

MAX_WIDTH = 1280
MAX_HEIGHT = 720


def probe_dimensions(path: str) -> tuple[int, int]:
    """Return scaled (width, height) capped at MAX_WIDTH x MAX_HEIGHT."""
    cmd = [
        'ffprobe', '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height',
        '-of', 'csv=s=x:p=0',
        path,
    ]
    out = subprocess.check_output(cmd, stderr=subprocess.PIPE, timeout=10).decode().strip()
    if 'x' not in out:
        raise ValueError(f'Could not probe video dimensions: {out}')
    w_str, h_str = out.splitlines()[0].split('x', 1)
    w, h = int(w_str), int(h_str)
    if w <= 0 or h <= 0:
        raise ValueError(f'Invalid video dimensions: {w}x{h}')

    if w > MAX_WIDTH or h > MAX_HEIGHT:
        scale = min(MAX_WIDTH / w, MAX_HEIGHT / h)
        w = max(2, int(w * scale) & ~1)
        h = max(2, int(h * scale) & ~1)
    return w, h


class VideoWorker:
    def __init__(self, shm_path: str):
        self.shm_path = shm_path
        self.lock = threading.Lock()
        self.ack_event = threading.Event()
        self.ack_event.set()

        self.proc: subprocess.Popen | None = None
        self.reader_thread: threading.Thread | None = None
        self.generation = 0

        self.video_path = ''
        self.fps_limit = 30
        self.is_playing = False
        self.quitting = False

    def send_error(self, message: str) -> None:
        if self.quitting:
            return
        try:
            data = str(message or 'Playback error').encode('utf-8', errors='replace')
            header = struct.pack('<IIII', ERROR_MAGIC, 0, 0, len(data))
            with self.lock:
                sys.stdout.buffer.write(header)
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()
        except OSError:
            pass

    def stop_ffmpeg(self) -> None:
        self.generation += 1
        proc = self.proc
        self.proc = None
        if proc is not None:
            try:
                if proc.stdout:
                    proc.stdout.close()
            except OSError:
                pass
            try:
                proc.kill()
                proc.wait(timeout=2)
            except Exception:
                pass

    def start_ffmpeg(self) -> None:
        self.stop_ffmpeg()
        if not self.video_path or not os.path.exists(self.video_path):
            self.send_error(f'Video file not found: {self.video_path}')
            return

        try:
            width, height = probe_dimensions(self.video_path)
        except Exception as exc:
            self.send_error(f'Failed to probe video: {exc}')
            return

        frame_bytes = width * height * 4
        try:
            fd = os.open(self.shm_path, os.O_CREAT | os.O_RDWR, 0o600)
            os.ftruncate(fd, frame_bytes)
            shm_mmap = mmap.mmap(fd, frame_bytes)
            os.close(fd)
        except Exception as exc:
            self.send_error(f'Failed to allocate shared memory: {exc}')
            return

        vf = f'scale={width}:{height}:flags=fast_bilinear,fps={self.fps_limit}'
        cmd = [
            'ffmpeg', '-v', 'error', '-nostdin',
            '-threads', '2',
            '-stream_loop', '-1', '-re',
            '-i', self.video_path,
            '-an', '-sn', '-dn',
            '-vf', vf,
            '-pix_fmt', 'rgba',
            '-f', 'rawvideo',
            'pipe:1',
        ]

        try:
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                bufsize=frame_bytes,
            )
        except Exception as exc:
            shm_mmap.close()
            self.send_error(f'Failed to start ffmpeg: {exc}')
            return

        self.proc = proc
        self.ack_event.set()
        gen = self.generation

        self.reader_thread = threading.Thread(
            target=self._read_frames,
            args=(proc, shm_mmap, width, height, frame_bytes, gen),
            daemon=True,
        )
        self.reader_thread.start()

    def _read_frames(
        self,
        proc: subprocess.Popen,
        shm_mmap: mmap.mmap,
        width: int,
        height: int,
        frame_bytes: int,
        gen: int,
    ) -> None:
        buf = bytearray(frame_bytes)
        mv = memoryview(buf)
        stdout_pipe = proc.stdout

        try:
            while not self.quitting and self.generation == gen and stdout_pipe is not None:
                read_so_far = 0
                while read_so_far < frame_bytes:
                    n = stdout_pipe.readinto(mv[read_so_far:])
                    if not n:
                        return
                    read_so_far += n

                # If parent is still uploading the previous frame, drop this frame
                # rather than blocking ffmpeg or queuing memory.
                if not self.ack_event.is_set():
                    continue

                self.ack_event.clear()
                shm_mmap.seek(0)
                shm_mmap.write(mv)

                header = struct.pack('<IIII', FRAME_MAGIC, width, height, frame_bytes)
                with self.lock:
                    if self.quitting or self.generation != gen:
                        return
                    sys.stdout.buffer.write(header)
                    sys.stdout.buffer.flush()
        except Exception:
            pass
        finally:
            try:
                shm_mmap.close()
            except Exception:
                pass
            if not self.quitting and self.generation == gen:
                rc = proc.poll()
                if rc is not None and rc != 0:
                    err_text = ''
                    try:
                        err_text = proc.stderr.read().decode('utf-8', errors='replace').strip()
                    except Exception:
                        pass
                    self.send_error(err_text or f'ffmpeg exited with code {rc}')

    def handle_command(self, line: str) -> None:
        try:
            msg = json.loads(line)
        except Exception:
            return

        cmd = msg.get('cmd')
        if cmd == 'ack':
            self.ack_event.set()
        elif cmd == 'play':
            path = msg.get('path', self.video_path)
            fps = msg.get('fps', self.fps_limit)
            fps_clamped = max(10, min(60, int(fps)))
            need_restart = (
                not self.is_playing
                or self.proc is None
                or path != self.video_path
                or fps_clamped != self.fps_limit
            )
            self.video_path = path
            self.fps_limit = fps_clamped
            self.is_playing = True
            if need_restart:
                self.start_ffmpeg()
        elif cmd in ('pause', 'stop'):
            self.is_playing = False
            self.stop_ffmpeg()
        elif cmd == 'config':
            if 'fps' in msg:
                fps_clamped = max(10, min(60, int(msg['fps'])))
                if fps_clamped != self.fps_limit:
                    self.fps_limit = fps_clamped
                    if self.is_playing:
                        self.start_ffmpeg()
        elif cmd == 'quit':
            self.quitting = True
            self.stop_ffmpeg()

    def run(self) -> None:
        try:
            for line in sys.stdin:
                line = line.strip()
                if line:
                    self.handle_command(line)
                if self.quitting:
                    break
        finally:
            self.quitting = True
            self.stop_ffmpeg()


if __name__ == '__main__':
    if len(sys.argv) < 2:
        sys.stderr.write('Missing shared memory path argument\n')
        sys.exit(1)
    VideoWorker(sys.argv[1]).run()

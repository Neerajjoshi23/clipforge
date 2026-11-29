import json
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from clipforge.services import media
from clipforge.core.errors import AppError


def test_subprocess_environment_does_not_inherit_credentials_or_loader_proxy_settings(monkeypatch):
    for name in ("SUPABASE_SECRET_KEY", "GROQ_KEY", "GEMINI_API_KEY", "HTTP_PROXY", "LD_PRELOAD", "PYTHONPATH"):
        monkeypatch.setenv(name, "synthetic-sensitive-value")
    calls = []

    def run(args, **kwargs):
        calls.append(kwargs)
        return subprocess.CompletedProcess(args, 0, stdout=b"", stderr=b"")

    monkeypatch.setattr(subprocess, "run", run)
    media.run_media(["ffmpeg", "-version"])
    environment = calls[0]["env"]
    assert set(environment) <= {"LANG", "LC_ALL", "TZ", "PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"}
    assert "synthetic-sensitive-value" not in environment.values()
    assert calls[0]["stdin"] == subprocess.DEVNULL


def test_every_application_video_input_forces_mov_and_disables_external_references(tmp_path, monkeypatch):
    source = tmp_path / "source.mp4"
    target = tmp_path / "output.mp4"
    wav = tmp_path / "output.wav"
    source.write_bytes(b"synthetic")
    wav.write_bytes(b"x" * 100)
    calls = []
    metadata = media.Metadata(3000, 320, 180, 30, "h264", "aac")
    probe = {
        "format": {"format_name": "mov,mp4,m4a", "duration": "3"},
        "streams": [
            {"codec_type": "video", "codec_name": "h264", "width": 320, "height": 180,
             "avg_frame_rate": "30/1", "r_frame_rate": "30/1"},
            {"codec_type": "audio", "codec_name": "aac"},
        ],
    }
    fallback = (
        "Input #0, mov,mp4,m4a, from 'synthetic':\n"
        "Duration: 00:00:03.00\n"
        "Stream #0:0: Video: h264, yuv420p, 320x180, 30 fps, 30 tbr\n"
        "Stream #0:1: Audio: aac, 48000 Hz\n"
    ).encode()

    def run(args, **kwargs):
        calls.append(args)
        return subprocess.CompletedProcess(args, 0, stdout=json.dumps(probe).encode(), stderr=fallback)

    monkeypatch.setattr(media, "run_media", run)
    media._probe(source, "ffprobe")
    media._fallback_probe(source)
    media.extract_audio(source, wav)
    monkeypatch.setattr(media, "inspect", lambda *_args, **_kwargs: metadata)
    monkeypatch.setattr(media, "filter_file_option", lambda _: "-filter_complex_script")
    media.export_video(source, target, [], 3000)
    inputs = [args for args in calls if "-i" in args]
    assert len(inputs) == 4
    for args in inputs:
        index = args.index("-i")
        before = args[:index]
        assert before[before.index("-f") + 1] == "mov"
        assert before[before.index("-protocol_whitelist") + 1] == "file,pipe"
        assert before[before.index("-enable_drefs") + 1] == "0"
        assert before[before.index("-use_absolute_path") + 1] == "0"
        assert args[index + 1] == str(source.resolve())


@pytest.mark.parametrize("operation", ["probe", "fallback", "extract", "export"])
def test_playlist_disguised_as_mp4_cannot_fetch_external_url(tmp_path, operation):
    hits = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            hits.append(self.path)
            self.send_response(404)
            self.end_headers()

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        source = tmp_path / "playlist.mp4"
        source.write_text(
            "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n"
            f"http://127.0.0.1:{server.server_port}/canary.ts\n#EXT-X-ENDLIST\n",
            encoding="ascii",
        )
        with pytest.raises(AppError):
            if operation == "extract":
                media.extract_audio(source, tmp_path / "audio.wav")
            elif operation == "export":
                media.export_video(source, tmp_path / "output.mp4", [], 1000)
            else:
                media.inspect(source, force_fallback=operation == "fallback")
        assert hits == []
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)

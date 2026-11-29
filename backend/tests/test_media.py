import hashlib
import subprocess
import wave
from pathlib import Path

import pytest

from clipforge.core.errors import AppError
from clipforge.services.media import Metadata, decoded_duration, export_video, extract_audio, ffmpeg, filter_file_option, inspect, run_media
from clipforge.domain.models import Range


@pytest.fixture
def synthetic(tmp_path):
    source = tmp_path / "source.mp4"
    run_media([
        ffmpeg(), "-v", "error", "-y",
        "-f", "lavfi", "-i", "color=c=red:s=320x180:r=30:d=1",
        "-f", "lavfi", "-i", "color=c=green:s=320x180:r=30:d=1",
        "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=30:d=1",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3",
        "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
        "-map", "[v]", "-map", "3:a", "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-threads", "2", "-movflags", "+faststart", str(source),
    ])
    return source


def pixel(path, time):
    output = run_media([
        ffmpeg(), "-v", "error", "-ss", str(time), "-i", str(path),
        "-frames:v", "1", "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
    ])
    return tuple(output.stdout[:3])


def test_real_fallback_inspection_audio_and_saved_cut_export(synthetic, tmp_path):
    before = hashlib.sha256(synthetic.read_bytes()).hexdigest()
    metadata = inspect(synthetic, force_fallback=True)
    assert metadata.duration_ms == 3000
    assert (metadata.width, metadata.height, metadata.fps) == (320, 180, 30)
    audio = tmp_path / "audio.wav"
    extract_audio(synthetic, audio)
    with wave.open(str(audio)) as wav:
        assert (wav.getnchannels(), wav.getframerate(), wav.getsampwidth()) == (1, 16000, 2)
        assert wav.getnframes() <= 3 * 16000 + 1024
    output = tmp_path / "output.mp4"
    rendered = export_video(
        synthetic, output, [Range(start_ms=1000, end_ms=2000)], 3000
    )
    assert abs(rendered.duration_ms - 2000) <= 80
    assert output.stat().st_size < 40 * 1024 * 1024
    red, blue = pixel(output, 0.25), pixel(output, 1.25)
    assert red[0] > 200 and red[2] < 30
    assert blue[2] > 200 and blue[0] < 30
    assert hashlib.sha256(synthetic.read_bytes()).hexdigest() == before


def test_no_cuts_export_and_source_overwrite_protection(synthetic, tmp_path):
    output = tmp_path / "all.mp4"
    assert abs(export_video(synthetic, output, [], 3000).duration_ms - 3000) < 80
    with pytest.raises(AppError) as error:
        export_video(synthetic, synthetic, [], 3000)
    assert error.value.code == "source_immutable"


def test_corrupt_media_and_timeout_have_explicit_errors(tmp_path, monkeypatch):
    source = tmp_path / "broken.mp4"
    source.write_bytes(b"not an mp4")
    with pytest.raises(AppError):
        inspect(source)

    def timeout(*args, **kwargs):
        raise subprocess.TimeoutExpired(args[0], 1)

    monkeypatch.setattr(subprocess, "run", timeout)
    with pytest.raises(AppError) as error:
        run_media(["ffmpeg"])
    assert error.value.code == "media_timeout"


@pytest.mark.parametrize("metadata", [
    Metadata(300001, 320, 180, 30, "h264", "aac"),
    Metadata(300000, 1920, 1080, 60, "h264", "aac"),
    Metadata(3000, 3840, 2160, 30, "h264", "aac"),
    Metadata(3000, 320, 180, 30, "h264", "aac", rotation=45),
    Metadata(3000, 320, 180, 30, "hevc", "aac"),
])
def test_metadata_limits_reject_before_full_decode(tmp_path, monkeypatch, metadata):
    source = tmp_path / "test.mp4"
    source.write_bytes(b"mock metadata only")
    monkeypatch.setattr("clipforge.services.media._fallback_probe", lambda _: metadata)
    with pytest.raises(AppError):
        inspect(source, force_fallback=True, decode=False)


def test_actual_decoded_frame_workload_not_just_claimed_fps(tmp_path, monkeypatch):
    source = tmp_path / "test.mp4"
    source.write_bytes(b"mock metadata only")
    monkeypatch.setattr("clipforge.services.media._fallback_probe", lambda _: Metadata(3000, 320, 180, 30, "h264", "aac"))
    monkeypatch.setattr("clipforge.services.media.run_media", lambda *_: subprocess.CompletedProcess(
        [], 0, stdout=b"frame=1000000\r\nout_time_us=3000000\r\n", stderr=b"",
    ))
    with pytest.raises(AppError) as error:
        inspect(source, force_fallback=True)
    assert error.value.code == "unsupported_media"


def test_rotated_source_preserves_display_aspect(synthetic, tmp_path):
    rotated = tmp_path / "rotated.mp4"
    modern = filter_file_option(ffmpeg()) == "-/filter_complex"
    run_media([
        ffmpeg(), "-v", "error", "-y",
        *(["-display_rotation:v:0", "90"] if modern else []), "-i", str(synthetic),
        "-map", "0", "-c", "copy",
        *([] if modern else ["-metadata:s:v:0", "rotate=90"]), str(rotated),
    ])
    metadata = inspect(rotated, force_fallback=True)
    assert abs(metadata.rotation) == 90
    output = export_video(rotated, tmp_path / "portrait.mp4", [], metadata.duration_ms)
    assert (output.width, output.height) == (180, 320)


def test_non_square_pixels_preserve_display_aspect(synthetic, tmp_path):
    anamorphic = tmp_path / "anamorphic.mp4"
    run_media([
        ffmpeg(), "-v", "error", "-y", "-i", str(synthetic), "-vf", "setsar=2/1",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "copy", "-threads", "2", str(anamorphic),
    ])
    metadata = inspect(anamorphic, force_fallback=True)
    assert metadata.sample_aspect_ratio == 2
    output = export_video(anamorphic, tmp_path / "display.mp4", [], metadata.duration_ms)
    assert output.sample_aspect_ratio == 2


def decoded_timestamps(video_end: float, audio_end: float) -> bytes:
    return (
        f"[Parsed_showinfo_0 @ abc] n: 89 pts: 1234 pts_time:{video_end - 1 / 30:.8f}\n"
        f"[Parsed_ashowinfo_0 @ def] n: 99 pts: 1234 pts_time:{audio_end - 1024 / 48000:.8f} "
        "pos: 1 fmt:fltp channels:1 chlayout:mono rate:48000 nb_samples:1024\n"
    ).encode()


def test_decode_duration_uses_last_presentation_frame_not_shorter_audio_mux_progress(tmp_path, monkeypatch):
    source = tmp_path / "test.mp4"
    source.write_bytes(b"mock metadata only")
    monkeypatch.setattr("clipforge.services.media._fallback_probe", lambda _: Metadata(3000, 320, 180, 30, "h264", "aac"))
    monkeypatch.setattr("clipforge.services.media.run_media", lambda *_: subprocess.CompletedProcess(
        [], 0, stdout=b"frame=90\nout_time_us=2500000\n",
        stderr=decoded_timestamps(3, 2.5),
    ))
    assert abs(decoded_duration(decoded_timestamps(3, 2.5), 30) - 3000) < 1
    assert inspect(source, force_fallback=True).duration_ms == 3000


def test_spoofed_container_duration_still_rejected_after_full_decode(tmp_path, monkeypatch):
    source = tmp_path / "test.mp4"
    source.write_bytes(b"mock metadata only")
    monkeypatch.setattr("clipforge.services.media._fallback_probe", lambda _: Metadata(5000, 320, 180, 30, "h264", "aac"))
    monkeypatch.setattr("clipforge.services.media.run_media", lambda *_: subprocess.CompletedProcess(
        [], 0, stdout=b"frame=90\nout_time_us=5000000\n",
        stderr=decoded_timestamps(3, 2.5),
    ))
    with pytest.raises(AppError) as error:
        inspect(source, force_fallback=True)
    assert error.value.code == "unsupported_media"
    assert "declared duration" in error.value.message


def test_approved_integration_sample_full_decode_accepts_shorter_audio():
    source = Path(__file__).resolve().parents[2] / "samples" / "clipforge-example.mp4"
    before = hashlib.sha256(source.read_bytes()).hexdigest()
    metadata = inspect(source)
    assert 11000 < metadata.duration_ms < 12000
    assert hashlib.sha256(source.read_bytes()).hexdigest() == before

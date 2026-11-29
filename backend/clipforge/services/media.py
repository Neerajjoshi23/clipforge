import json
import math
import os
import re
import shutil
import subprocess
from dataclasses import dataclass
from fractions import Fraction
from functools import lru_cache
from pathlib import Path

import imageio_ffmpeg

from ..core.errors import AppError
from ..domain.models import Range
from ..domain.timeline import retained


MAX_BYTES = 40 * 1024 * 1024
MAX_DURATION_MS = 300_000
MAX_PIXEL_FRAMES = 1920 * 1080 * 30 * 300


def ffmpeg() -> str:
    return shutil.which("ffmpeg") or imageio_ffmpeg.get_ffmpeg_exe()


@lru_cache(maxsize=2)
def filter_file_option(executable: str) -> str:
    version = run_media([executable, "-version"], timeout=30).stdout.decode("ascii", errors="replace")
    match = re.search(r"ffmpeg version (\d+)", version)
    # FFmpeg 9 removed the legacy option; 7+ supports the file-valued option syntax.
    return "-/filter_complex" if match and int(match[1]) >= 7 else "-filter_complex_script"


def run_media(args: list[str], timeout: int = 180) -> subprocess.CompletedProcess:
    try:
        result = subprocess.run(
            args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, timeout=timeout, check=False, env=media_environment(),
        )
    except subprocess.TimeoutExpired:
        raise AppError("media_timeout", "Media processing exceeded its time limit.") from None
    except OSError:
        raise AppError("media_setup_required", "FFmpeg could not be started.", 503) from None
    if result.returncode != 0:
        raise AppError("invalid_media", "Media could not be processed or fully decoded.")
    return result


def media_environment() -> dict[str, str]:
    environment = {"LANG": "C", "LC_ALL": "C", "TZ": "UTC"}
    if os.name == "nt":
        root = os.environ.get("SystemRoot") or os.environ.get("WINDIR")
        if not root:
            raise AppError("media_setup_required", "Windows system directory is not configured.", 503)
        environment.update({"SystemRoot": root, "WINDIR": root, "PATH": str(Path(root) / "System32")})
    else:
        environment["PATH"] = "/usr/bin:/bin"
    for name in ("TEMP", "TMP", "TMPDIR"):
        if name in os.environ:
            environment[name] = os.environ[name]
    return environment


def video_input(path: Path) -> list[str]:
    return [
        "-f", "mov", "-protocol_whitelist", "file,pipe",
        "-enable_drefs", "0", "-use_absolute_path", "0", "-i", str(path.resolve()),
    ]


@dataclass(frozen=True)
class Metadata:
    duration_ms: int
    width: int
    height: int
    fps: float
    video_codec: str
    audio_codec: str
    rotation: float = 0
    video_streams: int = 1
    audio_streams: int = 1
    sample_aspect_ratio: float = 1


def _duration(value) -> int:
    seconds = float(value)
    if not math.isfinite(seconds) or seconds <= 0:
        raise ValueError("Invalid duration")
    return round(seconds * 1000)


def _probe(path: Path, executable: str) -> Metadata:
    data = json.loads(run_media([
        executable, "-v", "error", "-show_format", "-show_streams",
        "-of", "json", *video_input(path),
    ], timeout=30).stdout)
    if "mp4" not in data["format"]["format_name"].split(","):
        raise AppError("invalid_media", "The source must be an MP4 container.")
    videos = [s for s in data["streams"] if s["codec_type"] == "video"]
    audios = [s for s in data["streams"] if s["codec_type"] == "audio"]
    if len(data["streams"]) != 2 or len(videos) != 1 or len(audios) != 1:
        raise AppError("unsupported_media", "Use one H.264 video stream and one AAC audio stream.")
    video = videos[0]
    rates = [float(Fraction(video[k])) for k in ("avg_frame_rate", "r_frame_rate")]
    rotation = float(video.get("tags", {}).get("rotate", 0))
    for side_data in video.get("side_data_list", []):
        if "rotation" in side_data:
            rotation = float(side_data["rotation"])
    sar = video.get("sample_aspect_ratio") or "1:1"
    if sar in {"N/A", "0:1"}:
        sar = "1:1"
    return Metadata(
        _duration(data["format"]["duration"]), int(video["width"]), int(video["height"]),
        max(rates), video["codec_name"], audios[0]["codec_name"], rotation,
        len(videos), len(audios),
        float(Fraction(sar.replace(":", "/"))),
    )


def _fallback_probe(path: Path) -> Metadata:
    result = run_media([
        ffmpeg(), "-hide_banner", "-nostdin", *video_input(path),
        "-map", "0", "-c", "copy", "-t", "0", "-f", "null", "-",
    ], timeout=30)
    text = result.stderr.decode("utf-8", errors="replace").split("Stream mapping:", 1)[0]
    if not re.search(r"Input #0, [^\n]*\bmp4\b", text):
        raise AppError("invalid_media", "The source must be an MP4 container.")
    duration = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", text)
    streams = re.findall(r"^\s*Stream #0:\d+[^\n]*", text, flags=re.MULTILINE)
    videos = [s for s in streams if "Video:" in s]
    audios = [s for s in streams if "Audio:" in s]
    if len(streams) != 2 or len(videos) != 1 or len(audios) != 1 or not duration:
        raise AppError("unsupported_media", "Use one H.264 video stream and one AAC audio stream.")
    video = videos[0]
    dimensions = re.search(r"(?:,\s*)(\d{2,5})x(\d{2,5})(?:[\s,])", video)
    rates = re.findall(r"(\d+(?:\.\d+)?)\s+(?:fps|tbr)\b", video)
    if not dimensions or not rates:
        raise AppError("invalid_media", "Video dimensions or frame rate could not be inspected.")
    rotations = re.findall(r"(?:rotation of|rotate\s*:)\s*(-?\d+(?:\.\d+)?)", text)
    sar = re.search(r"SAR (\d+):(\d+)", video)
    h, m, s = duration.groups()
    return Metadata(
        _duration(int(h) * 3600 + int(m) * 60 + float(s)),
        int(dimensions[1]), int(dimensions[2]), max(map(float, rates)),
        re.search(r"Video:\s*(\w+)", video)[1],
        re.search(r"Audio:\s*(\w+)", audios[0])[1],
        float(rotations[-1]) if rotations else 0,
        sample_aspect_ratio=int(sar[1]) / int(sar[2]) if sar else 1,
    )


def decoded_duration(stderr: bytes, fps: float) -> float:
    text = stderr.decode("utf-8", errors="replace")
    video_ends = []
    audio_ends = []
    for line in text.splitlines():
        video = re.search(
            r"\[Parsed_showinfo_\d+ @ [^\]]+\]\s+n:\s*\d+\s+pts:\s*-?\d+\s+pts_time:([-\d.eE+]+)",
            line,
        )
        if video:
            duration = re.search(r"\bduration_time:([-\d.eE+]+)", line)
            frame_seconds = float(duration[1]) if duration else 1 / fps
            if frame_seconds <= 0:
                frame_seconds = 1 / fps
            video_ends.append(float(video[1]) + frame_seconds)
        audio = re.search(
            r"\[Parsed_ashowinfo_\d+ @ [^\]]+\]\s+n:\s*\d+\s+pts:\s*-?\d+\s+pts_time:([-\d.eE+]+)"
            r".*?\brate:(\d+)\s+nb_samples:(\d+)",
            line,
        )
        if audio:
            audio_ends.append(float(audio[1]) + int(audio[3]) / int(audio[2]))
    if (
        not video_ends or not audio_ends
        or any(not math.isfinite(end) for end in video_ends + audio_ends)
    ):
        raise AppError("invalid_media", "Full decode did not produce valid presentation timestamps.")
    return max(max(video_ends), max(audio_ends)) * 1000


def inspect(path: Path, *, decode: bool = True, force_fallback: bool = False) -> Metadata:
    if not path.is_file() or not 0 < path.stat().st_size <= MAX_BYTES:
        raise AppError("media_too_large", "Media must be nonempty and at most 40 MB.")
    try:
        executable = None if force_fallback else shutil.which("ffprobe")
        metadata = _probe(path, executable) if executable else _fallback_probe(path)
    except (ValueError, KeyError, TypeError, ZeroDivisionError, IndexError):
        raise AppError("invalid_media", "Media metadata was malformed.") from None
    if metadata.video_codec != "h264" or metadata.audio_codec != "aac":
        raise AppError("unsupported_media", "Only H.264 video with AAC audio is supported.")
    if not 0 < metadata.duration_ms <= MAX_DURATION_MS:
        raise AppError("media_too_long", "Media duration must be at most five minutes.")
    if (
        min(metadata.width, metadata.height) <= 0
        or min(metadata.width, metadata.height) > 1080
        or max(metadata.width, metadata.height) > 1920
        or metadata.width * metadata.height > 1920 * 1080
        or not math.isfinite(metadata.fps)
        or not 1 <= metadata.fps <= 60
        or not math.isfinite(metadata.rotation)
        or metadata.rotation % 90 != 0
        or not math.isfinite(metadata.sample_aspect_ratio)
        or metadata.sample_aspect_ratio <= 0
        or metadata.width * metadata.height * metadata.fps * metadata.duration_ms / 1000 > MAX_PIXEL_FRAMES
    ):
        raise AppError(
            "unsupported_media",
            "Media exceeds the 1080p, 60 fps, right-angle rotation, or decoded-workload limits.",
        )
    if decode:
        decoded = run_media([
            ffmpeg(), "-v", "info", "-nostdin", "-xerror", "-err_detect", "explode",
            "-threads", "2", *video_input(path), "-map", "0:v:0", "-map", "0:a:0",
            "-vf", "showinfo", "-af", "ashowinfo", "-fps_mode", "passthrough",
            "-threads", "2", "-progress", "pipe:1", "-nostats", "-f", "null", "-",
        ])
        progress = decoded.stdout.decode("ascii", errors="replace").replace("\r\n", "\n")
        frames = re.findall(r"^frame=(\d+)$", progress, flags=re.MULTILINE)
        if not frames:
            raise AppError("invalid_media", "Full decode did not produce video progress.")
        frame_count = int(frames[-1])
        if (
            frame_count * metadata.width * metadata.height > MAX_PIXEL_FRAMES
            or frame_count > math.ceil(metadata.duration_ms * 60 / 1000) + 2
        ):
            raise AppError("unsupported_media", "Decoded media exceeds its workload.")
        # Null-muxer out_time_us can track audio/DTS before the final decoded video PTS.
        # Validate the actual presentation end of both streams instead.
        try:
            decoded_ms = decoded_duration(decoded.stderr, metadata.fps)
        except (ValueError, ZeroDivisionError, OverflowError):
            raise AppError("invalid_media", "Decoded presentation timestamps were malformed.") from None
        if abs(decoded_ms - metadata.duration_ms) > 200:
            raise AppError("unsupported_media", "Decoded media differs from its declared duration.")
    return metadata


def extract_audio(source: Path, target: Path) -> None:
    run_media([
        ffmpeg(), "-v", "error", "-nostdin", "-y", "-threads", "2", *video_input(source),
        "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000",
        "-c:a", "pcm_s16le", "-f", "wav", str(target),
    ])
    if not 44 < target.stat().st_size < 25 * 1024 * 1024:
        raise AppError("audio_too_large", "Extracted audio must be smaller than 25 MB.")


def export_video(source: Path, target: Path, removals: list[Range], duration_ms: int) -> Metadata:
    if source.resolve() == target.resolve():
        raise AppError("source_immutable", "An export cannot overwrite its source.", 409)
    metadata = inspect(source)
    if abs(metadata.duration_ms - duration_ms) > 30:
        raise AppError("source_changed", "Source metadata differs from the saved snapshot.", 409)
    intervals = retained(removals, duration_ms)
    expected_ms = sum(r.end_ms - r.start_ms for r in intervals)
    graph = []
    for index, item in enumerate(intervals):
        start, end = item.start_ms / 1000, item.end_ms / 1000
        graph.extend([
            f"[0:v:0]trim=start={start:.3f}:end={end:.3f},setpts=PTS-STARTPTS[v{index}]",
            f"[0:a:0]atrim=start={start:.3f}:end={end:.3f},asetpts=PTS-STARTPTS[a{index}]",
        ])
    inputs = "".join(f"[v{i}][a{i}]" for i in range(len(intervals)))
    graph.append(inputs + f"concat=n={len(intervals)}:v=1:a=1[v][a]")
    # Leave mux/audio overhead headroom; -fs plus verification forbids partial successes.
    total_bitrate = int((MAX_BYTES * 0.90 * 8) / (expected_ms / 1000))
    video_bitrate = min(3_000_000, max(128_000, total_bitrate - 128_000))
    graph_path = target.with_suffix(".filters.txt")
    graph_path.write_text(";".join(graph), encoding="ascii")
    try:
        run_media([
            ffmpeg(), "-v", "error", "-nostdin", "-y", "-threads", "2",
            *video_input(source), "-filter_complex_threads", "1",
            filter_file_option(ffmpeg()), str(graph_path),
            "-map", "[v]", "-map", "[a]", "-map_metadata", "-1",
            "-c:v", "libx264", "-threads", "2", "-preset", "veryfast",
            "-pix_fmt", "yuv420p", "-b:v", str(video_bitrate),
            "-maxrate", str(video_bitrate), "-bufsize", str(video_bitrate * 2),
            "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart",
            "-fs", str(MAX_BYTES + 1), str(target),
        ], timeout=600)
    finally:
        graph_path.unlink(missing_ok=True)
    output = inspect(target)
    tolerance_ms = max(80, math.ceil(1000 / metadata.fps) * len(intervals) + 25)
    if abs(output.duration_ms - expected_ms) > tolerance_ms:
        raise AppError("invalid_export", "Export duration does not match the saved cut list.")
    rotated = metadata.rotation % 180 != 0
    expected_width = metadata.height if rotated else metadata.width
    expected_height = metadata.width if rotated else metadata.height
    if (output.width, output.height) != (expected_width, expected_height):
        raise AppError("invalid_export", "Export aspect ratio differs from the source.")
    source_aspect = metadata.width * metadata.sample_aspect_ratio / metadata.height
    expected_aspect = 1 / source_aspect if rotated else source_aspect
    output_aspect = output.width * output.sample_aspect_ratio / output.height
    if not math.isclose(expected_aspect, output_aspect, rel_tol=0.001):
        raise AppError("invalid_export", "Export display aspect ratio differs from the source.")
    return output

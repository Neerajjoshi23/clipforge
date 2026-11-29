from ..core.errors import AppError
from .models import Range


def normalize(removals: list[Range], duration_ms: int) -> list[Range]:
    if duration_ms <= 0:
        raise AppError("invalid_duration", "Source duration is not available.")
    merged: list[Range] = []
    for item in sorted(removals, key=lambda r: (r.start_ms, r.end_ms)):
        if item.start_ms >= item.end_ms or item.end_ms > duration_ms:
            raise AppError("invalid_range", "Removal ranges must be inside the source.")
        if merged and item.start_ms <= merged[-1].end_ms:
            merged[-1] = Range(
                start_ms=merged[-1].start_ms,
                end_ms=max(merged[-1].end_ms, item.end_ms),
            )
        else:
            merged.append(item.model_copy())
    if sum(r.end_ms - r.start_ms for r in merged) >= duration_ms:
        raise AppError("empty_output", "At least some source content must be retained.")
    return merged


def retained(removals: list[Range], duration_ms: int) -> list[Range]:
    result: list[Range] = []
    cursor = 0
    for item in normalize(removals, duration_ms):
        if cursor < item.start_ms:
            result.append(Range(start_ms=cursor, end_ms=item.start_ms))
        cursor = item.end_ms
    if cursor < duration_ms:
        result.append(Range(start_ms=cursor, end_ms=duration_ms))
    return result


def source_to_output(source_ms: int, removals: list[Range], duration_ms: int) -> int | None:
    if not 0 <= source_ms <= duration_ms:
        raise AppError("invalid_range", "Timestamp must be inside the source.")
    elapsed = 0
    for item in retained(removals, duration_ms):
        if item.start_ms <= source_ms < item.end_ms:
            return elapsed + source_ms - item.start_ms
        elapsed += item.end_ms - item.start_ms
    return elapsed if source_ms == duration_ms else None

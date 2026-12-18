"""Modular staff-line removal using column-by-column vertical run-length encoding (V-RLE).

Inspired by the vertical RLE staff-removal approach in aashrafh/Mozart, refined for
orchestral score strips:
1. Measures `line_thickness` (most frequent black vertical run height) and
   `line_spacing` (most frequent white vertical run height sandwiched between
   staff-thickness black runs) via vectorized column-by-column V-RLE.
2. Detects horizontal staff-line rows (with tolerance for slight page skew).
3. Erases ONLY vertical black runs matching the detected staff-line thickness along
   staff bands while keeping taller intersecting noteheads, stems, beams, flags,
   dots, barlines, and rests intact—with intersection continuity repair so hollow
   noteheads and angled strokes are never severed.

Convention:
- Input: 2D binary/grayscale or 3-channel BGR NumPy array.
- Output: 2D uint8 binary NumPy array where 0 = foreground ink (black) and
  255 = background paper (white), along with (line_thickness, line_spacing).
"""

from __future__ import annotations

import json
import sys
from typing import Optional

import cv2
import numpy as np


def ensure_binary_sheet(image: np.ndarray) -> np.ndarray:
    """Normalize an input sheet-music image to uint8 binary (0 = black ink, 255 = white paper)."""
    if image is None or image.size == 0:
        raise ValueError("Input image is empty.")

    if image.ndim == 3:
        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    elif image.ndim == 2:
        gray = image.copy()
    else:
        raise ValueError(f"Unsupported image shape: {image.shape}")

    unique_vals = np.unique(gray)
    if unique_vals.size <= 2:
        # Handle {0, 1} or {0, 255} binary arrays
        if unique_vals.max() <= 1:
            binary = (gray.astype(np.uint8) * 255)
        else:
            binary = np.where(gray > 127, 255, 0).astype(np.uint8)
        # Sheet music is predominantly white background; invert if caller passed white-on-black
        if np.mean(binary == 0) > 0.65:
            binary = 255 - binary
        return binary

    # Use Otsu binarization for clean engraved/scanned scores
    _, binary = cv2.threshold(gray.astype(np.uint8), 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    return binary


def _column_runs(col_is_ink: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Compute vertical run-length encoding for a single boolean column (True = black ink).

    Returns:
        starts: 1D int array of run start row indices
        lengths: 1D int array of run lengths in pixels
        is_ink: 1D bool array indicating whether each run is black ink (True) or white space (False)
    """
    n = col_is_ink.shape[0]
    if n == 0:
        empty_i = np.empty(0, dtype=np.int32)
        return empty_i, empty_i, np.empty(0, dtype=bool)

    changes = np.flatnonzero(col_is_ink[1:] != col_is_ink[:-1]) + 1
    starts = np.concatenate(([0], changes))
    ends = np.concatenate((changes, [n]))
    lengths = ends - starts
    values = col_is_ink[starts]
    return starts, lengths, values


def measure_staff_metrics(binary_image: np.ndarray) -> tuple[int, int]:
    """Estimate (line_thickness, line_spacing) using column-by-column vertical RLE.

    - `line_thickness`: modal height of vertical black runs in [1, 15] px.
    - `line_spacing`: modal height of vertical white runs strictly sandwiched between
      two black runs whose heights match `line_thickness` (falls back to interior
      white-run mode if no staff pairs exist).
    """
    binary = ensure_binary_sheet(binary_image)
    ink = binary == 0
    h, w = ink.shape

    max_thickness = max(4, min(16, h // 12))
    black_hist = np.zeros(max_thickness + 1, dtype=np.int64)

    # First pass: collect black vertical run lengths across all columns
    col_rle_cache: list[tuple[np.ndarray, np.ndarray, np.ndarray]] = []
    for x in range(w):
        starts, lengths, values = _column_runs(ink[:, x])
        col_rle_cache.append((starts, lengths, values))

        black_lens = lengths[values]
        valid = black_lens[(black_lens >= 1) & (black_lens <= max_thickness)]
        if valid.size > 0:
            counts = np.bincount(valid, minlength=max_thickness + 1)
            black_hist += counts[: max_thickness + 1]

    if int(black_hist.sum()) == 0:
        return 0, 0

    line_thickness = int(np.argmax(black_hist[1:]) + 1)

    # Second pass: measure white runs sandwiched between two staff-line-thickness black runs
    min_space = max(3, line_thickness * 2)
    max_space = max(min_space + 10, min(h // 2, line_thickness * 20))
    sandwiched_white_hist = np.zeros(max_space + 1, dtype=np.int64)
    interior_white_hist = np.zeros(max_space + 1, dtype=np.int64)
    thick_tol = max(1, int(round(line_thickness * 0.5)))

    for starts, lengths, values in col_rle_cache:
        n_runs = lengths.shape[0]
        if n_runs < 3:
            continue

        # Interior runs exclude index 0 and index n_runs - 1 (top/bottom margins)
        mid_indices = np.arange(1, n_runs - 1)
        white_mid = mid_indices[~values[mid_indices]]
        if white_mid.size == 0:
            continue

        w_lens = lengths[white_mid]
        in_range = (w_lens >= min_space) & (w_lens <= max_space)
        if not np.any(in_range):
            continue

        white_mid = white_mid[in_range]
        w_lens = w_lens[in_range]

        counts_all = np.bincount(w_lens, minlength=max_space + 1)
        interior_white_hist += counts_all[: max_space + 1]

        prev_lens = lengths[white_mid - 1]
        next_lens = lengths[white_mid + 1]
        is_staff_pair = (
            (prev_lens <= line_thickness + thick_tol)
            & (next_lens <= line_thickness + thick_tol)
        )
        if np.any(is_staff_pair):
            pair_lens = w_lens[is_staff_pair]
            counts_pair = np.bincount(pair_lens, minlength=max_space + 1)
            sandwiched_white_hist += counts_pair[: max_space + 1]

    if int(sandwiched_white_hist.sum()) > 0:
        line_spacing = int(np.argmax(sandwiched_white_hist[min_space:]) + min_space)
    elif int(interior_white_hist.sum()) > 0:
        line_spacing = int(np.argmax(interior_white_hist[min_space:]) + min_space)
    else:
        line_spacing = max(6, line_thickness * 4)

    return line_thickness, line_spacing


def detect_staff_line_rows(
    binary_image: np.ndarray,
    line_thickness: int,
    line_spacing: int,
    min_horizontal_ratio: float = 0.25,
) -> list[int]:
    """Locate approximate vertical row centers of horizontal staff lines via horizontal projection."""
    if line_thickness <= 0 or line_spacing <= 0:
        return []

    binary = ensure_binary_sheet(binary_image)
    ink = binary == 0
    h, w = ink.shape

    # Determine active musical width (ignoring pure white left/right margins)
    col_has_ink = np.any(ink, axis=0)
    if not np.any(col_has_ink):
        return []
    xs = np.flatnonzero(col_has_ink)
    active_w = max(1, int(xs[-1] - xs[0] + 1))

    # Build a mask of only short vertical black runs so tall beams/barlines don't create false peaks
    max_run = line_thickness + max(1, int(round(line_thickness * 0.6)))
    short_ink = np.zeros_like(ink)
    for x in range(int(xs[0]), int(xs[-1]) + 1):
        starts, lengths, values = _column_runs(ink[:, x])
        for st, ln, val in zip(starts, lengths, values):
            if val and ln <= max_run:
                short_ink[st : st + ln, x] = True

    row_counts = short_ink.sum(axis=1).astype(np.float32)
    threshold = active_w * min_horizontal_ratio

    # Group contiguous rows above threshold into candidate staff-line centers
    candidates: list[int] = []
    in_band = False
    band_start = 0
    for y in range(h):
        if row_counts[y] >= threshold:
            if not in_band:
                in_band = True
                band_start = y
        elif in_band:
            in_band = False
            band_end = y
            # Peak row inside the band
            peak_y = band_start + int(np.argmax(row_counts[band_start:band_end]))
            candidates.append(peak_y)
    if in_band:
        peak_y = band_start + int(np.argmax(row_counts[band_start:h]))
        candidates.append(peak_y)

    # Merge peaks that are closer than half a staff space (handles double-peaked thick/tilted lines)
    min_sep = max(3, int(round((line_thickness + line_spacing) * 0.55)))
    merged: list[int] = []
    for cy in candidates:
        if not merged or (cy - merged[-1]) >= min_sep:
            merged.append(cy)
        else:
            if row_counts[cy] > row_counts[merged[-1]]:
                merged[-1] = cy

    return merged


def remove_staff_lines(
    binary_image: np.ndarray,
    *,
    thickness_tolerance: Optional[int] = None,
    restrict_to_staff_bands: bool = True,
    repair_intersections: bool = True,
) -> tuple[np.ndarray, int, int]:
    """Remove horizontal staff lines while keeping notes, stems, beams, and rests intact.

    Args:
        binary_image: 2D binary/grayscale or 3-channel BGR sheet music image.
        thickness_tolerance: Optional extra pixel allowance above `line_thickness` for
            erasing vertical black runs. Defaults to `max(1, round(line_thickness * 0.5))`.
        restrict_to_staff_bands: When True (recommended), only erases thin vertical runs
            that lie near detected horizontal staff-line bands (with generous tilt margin),
            protecting horizontal beams, ledger lines, and flat rest bars elsewhere.
        repair_intersections: When True, restores 1-2px micro-gaps where a hollow
            notehead or diagonal stroke intersects a staff line at a shallow angle.

    Returns:
        Tuple of `(no_staff_image, line_thickness, line_spacing)`:
        - `no_staff_image`: uint8 binary NumPy array (0 = black symbols, 255 = white background).
        - `line_thickness`: Detected staff-line thickness in pixels.
        - `line_spacing`: Detected inter-line spacing in pixels.
    """
    binary = ensure_binary_sheet(binary_image)
    line_thickness, line_spacing = measure_staff_metrics(binary)
    if line_thickness <= 0:
        return binary.copy(), 0, 0

    tol = (
        max(0, int(thickness_tolerance))
        if thickness_tolerance is not None
        else max(1, int(round(line_thickness * 0.5)))
    )
    max_erase_height = line_thickness + tol

    ink = binary == 0
    h, w = ink.shape
    cleaned = binary.copy()

    # Optional vertical band mask around detected staff lines (allows slight page tilt/curvature)
    allowed_rows: Optional[np.ndarray] = None
    if restrict_to_staff_bands:
        staff_rows = detect_staff_line_rows(binary, line_thickness, line_spacing)
        if staff_rows:
            allowed_rows = np.zeros(h, dtype=bool)
            # Allow +/- ~40% of staff space around each detected row so slightly skewed scans still erase cleanly
            band_half = max(line_thickness + 2, int(round(line_spacing * 0.35)))
            for sy in staff_rows:
                y0 = max(0, sy - band_half)
                y1 = min(h, sy + band_half + 1)
                allowed_rows[y0:y1] = True

    # Track erased pixels so intersection repair only touches actual staff-removal sites
    erased_mask = np.zeros((h, w), dtype=bool)

    for x in range(w):
        starts, lengths, values = _column_runs(ink[:, x])
        for st, ln, val in zip(starts, lengths, values):
            if not val:
                continue
            if ln > max_erase_height:
                # Taller vertical run -> notehead, stem, rest, clef, accidental, barline: KEEP INTACT
                continue

            if allowed_rows is not None:
                center_y = st + (ln // 2)
                if not allowed_rows[center_y]:
                    continue

            cleaned[st : st + ln, x] = 255
            erased_mask[st : st + ln, x] = True

    if repair_intersections and np.any(erased_mask):
        # If an erased staff-line segment has surviving symbol ink immediately on BOTH
        # left and right sides (within 1-2px horizontally) spanning above or below the line,
        # restore it so hollow noteheads, sharp/flat diagonals, and stems aren't nicked.
        surviving_ink = cleaned == 0
        # Dilate surviving ink slightly vertically (1px) to detect strokes meeting the erased run
        v_kernel = np.ones((3, 1), dtype=np.uint8)
        near_vertical_symbol = cv2.dilate(surviving_ink.astype(np.uint8), v_kernel, iterations=1) > 0

        # A pixel inside an erased run is an intersection bridge if surviving symbol ink
        # flanks it on both left and right (within 2 columns)
        left_support = np.zeros((h, w), dtype=bool)
        right_support = np.zeros((h, w), dtype=bool)
        if w > 2:
            left_support[:, 1:] |= near_vertical_symbol[:, :-1]
            left_support[:, 2:] |= near_vertical_symbol[:, :-2]
            right_support[:, :-1] |= near_vertical_symbol[:, 1:]
            right_support[:, :-2] |= near_vertical_symbol[:, 2:]

        bridge_pixels = erased_mask & left_support & right_support
        cleaned[bridge_pixels] = 0

    return cleaned, line_thickness, line_spacing


def _cli() -> None:
    """CLI entrypoint: python staff_removal.py <input_image> <output_png>."""
    if len(sys.argv) < 3:
        print("Usage: python staff_removal.py <input_image> <output_png>", file=sys.stderr)
        sys.exit(2)

    src_path = sys.argv[1]
    dst_path = sys.argv[2]
    img = cv2.imread(src_path, cv2.IMREAD_UNCHANGED)
    if img is None:
        print(f"Failed to read image: {src_path}", file=sys.stderr)
        sys.exit(1)

    binary = ensure_binary_sheet(img)
    no_staff, thickness, spacing = remove_staff_lines(binary)
    staff_rows = detect_staff_line_rows(binary, thickness, spacing)
    cv2.imwrite(dst_path, no_staff)

    print(
        json.dumps(
            {
                "lineThickness": thickness,
                "lineSpacing": spacing,
                "staffLineCount": len(staff_rows),
                "staffLineRows": staff_rows,
                "width": int(no_staff.shape[1]),
                "height": int(no_staff.shape[0]),
            }
        )
    )


if __name__ == "__main__":
    _cli()

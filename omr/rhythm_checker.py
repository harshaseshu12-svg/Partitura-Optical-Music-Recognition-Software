"""Automatic V-RLE beam-count and measure beat-sum duration checker for homr MusicXML.

Runs silently alongside homr on each system strip:
1. Uses `omr.staff_removal.remove_staff_lines` to strip horizontal staff lines from a copy
   of the strip image, eliminating false extra beams caused by parallel staff lines.
2. Measures visual beam stack counts (1=eighth, 2=16th, 3=32nd, 4=64th) across each
   measure region of the no-staff binary image.
3. Checks every MusicXML measure's beat total against its active time signature.
4. Automatically corrects unambiguous beam-subdivision errors (e.g., 16ths misread as
   32nds or 8ths misread as 16ths) when visual beam evidence and measure beat math agree,
   preserving homr's exact pitches.
5. Returns a concise report of final edits applied and any remaining unbalanced measures.
"""

from __future__ import annotations

import math
import xml.etree.ElementTree as ET
from typing import Any

import cv2
import numpy as np

from omr.staff_removal import _column_runs, ensure_binary_sheet, remove_staff_lines

# Ordered rhythmic subdivisions from fastest to slowest (type_name, beam_count, quarter_length)
SUBDIVISIONS: list[tuple[str, int, float]] = [
    ("64th", 4, 0.0625),
    ("32nd", 3, 0.125),
    ("16th", 2, 0.25),
    ("eighth", 1, 0.5),
    ("quarter", 0, 1.0),
    ("half", 0, 2.0),
    ("whole", 0, 4.0),
]

TYPE_TO_INDEX: dict[str, int] = {t: i for i, (t, _, _) in enumerate(SUBDIVISIONS)}
TYPE_TO_BEAMS: dict[str, int] = {t: b for t, b, _ in SUBDIVISIONS}
BEAMS_TO_TYPE: dict[int, str] = {1: "eighth", 2: "16th", 3: "32nd", 4: "64th"}


def _detect_measure_x_bounds(
    no_staff: np.ndarray,
    line_thickness: int,
    line_spacing: int,
    measure_count: int,
) -> list[tuple[int, int]]:
    """Estimate [x0, x1] pixel bounds for each measure in a single system strip."""
    ink = no_staff == 0
    h, w = ink.shape
    col_has_ink = np.any(ink, axis=0)
    if not np.any(col_has_ink) or measure_count <= 0:
        return [(0, w)] * max(1, measure_count)

    xs = np.flatnonzero(col_has_ink)
    x_start = int(xs[0])
    x_end = int(xs[-1]) + 1
    active_w = max(1, x_end - x_start)

    # Detect vertical barlines: columns with a single tall continuous vertical black run
    # spanning at least ~3.4 staff spaces (full 5-line staff height is ~4 * spacing)
    min_bar_h = max(18, int(round(line_spacing * 3.4)))
    bar_cols: list[int] = []
    for x in range(x_start, x_end):
        starts, lengths, values = _column_runs(ink[:, x])
        black_lens = lengths[values]
        if black_lens.size > 0 and int(black_lens.max()) >= min_bar_h:
            bar_cols.append(x)

    # Cluster adjacent barline columns (barlines can be 2-5px wide, or double barlines)
    bar_centers: list[int] = []
    min_bar_sep = max(24, int(round(active_w / max(2, measure_count * 2.8))))
    if bar_cols:
        cluster = [bar_cols[0]]
        for cx in bar_cols[1:]:
            if cx - cluster[-1] <= max(6, line_thickness * 4):
                cluster.append(cx)
            else:
                center = int(round(sum(cluster) / len(cluster)))
                if not bar_centers or center - bar_centers[-1] >= min_bar_sep:
                    bar_centers.append(center)
                cluster = [cx]
        center = int(round(sum(cluster) / len(cluster)))
        if not bar_centers or center - bar_centers[-1] >= min_bar_sep:
            bar_centers.append(center)

    # Filter out left clef/key region if we have exact M+1 interior+boundary barlines
    if len(bar_centers) == measure_count + 1:
        return [(bar_centers[i], bar_centers[i + 1]) for i in range(measure_count)]

    # If we found M interior/right barlines (missing the left edge barline), prepend x_start
    if len(bar_centers) == measure_count and bar_centers[0] - x_start >= min_bar_sep:
        pts = [x_start] + bar_centers
        return [(pts[i], pts[i + 1]) for i in range(measure_count)]

    # Fallback: proportional split across active width (skipping ~6% left margin for clef/key)
    music_x0 = x_start + int(round(active_w * 0.06)) if measure_count > 1 else x_start
    music_w = max(1, x_end - music_x0)
    bounds: list[tuple[int, int]] = []
    for i in range(measure_count):
        bx0 = music_x0 + int(round((i * music_w) / measure_count))
        bx1 = music_x0 + int(round(((i + 1) * music_w) / measure_count))
        bounds.append((bx0, max(bx0 + 1, bx1)))
    return bounds


def _estimate_measure_visual_beams(
    no_staff: np.ndarray,
    x0: int,
    x1: int,
    line_thickness: int,
    line_spacing: int,
) -> dict[str, Any]:
    """Count stacked horizontal beam bars inside [x0, x1] on a staff-removed binary image.

    Beams are horizontal strokes thicker than staff lines (`>= max(2, line_thickness + 1)`)
    that span cleanly across multiple columns between stems. Sampling vertical slices inside
    horizontally connected beam regions yields the exact beam count (1=8th, 2=16th, 3=32nd)
    without staff lines pretending to be extra beams.
    """
    h, w = no_staff.shape
    x0 = max(0, min(w - 1, x0))
    x1 = max(x0 + 1, min(w, x1))
    roi = (no_staff[:, x0:x1] == 0).astype(np.uint8)
    rw = roi.shape[1]
    if rw < 8 or int(roi.sum()) == 0:
        return {"maxBeams": 0, "groupBeamCounts": []}

    # Extract horizontally sustained strokes (beams span across >= ~1.1 * line_spacing horizontally,
    # whereas isolated stems/noteheads are narrower). Use morphological opening with a horizontal kernel
    # + slight vertical tolerance to handle gently slanted beams!
    horiz_len = max(8, int(round(line_spacing * 1.15)))
    # Slanted beams shift ~1-2px vertically across horiz_len; a slight vertical dilation (3px)
    # before horizontal opening catches slanted beams cleanly, then intersect back with `roi`.
    dil_v = cv2.dilate(roi, np.ones((3, 1), dtype=np.uint8), iterations=1)
    h_kernel = np.ones((1, horiz_len), dtype=np.uint8)
    beam_support = cv2.morphologyEx(dil_v, cv2.MORPH_OPEN, h_kernel)
    beam_mask = (beam_support > 0) & (roi > 0)

    if not np.any(beam_mask):
        return {"maxBeams": 0, "groupBeamCounts": []}

    # Also identify stem columns (tall vertical runs in `roi`) so we exclude stem intersections
    # when counting stacked beams in each column.
    stem_min_h = max(14, int(round(line_spacing * 2.1)))
    is_stem_col = np.zeros(rw, dtype=bool)
    for cx in range(rw):
        _, lengths, values = _column_runs(roi[:, cx] > 0)
        b_lens = lengths[values]
        if b_lens.size > 0 and int(b_lens.max()) >= stem_min_h:
            is_stem_col[cx] = True

    # Find contiguous horizontal beamed groups
    col_has_beam = np.any(beam_mask, axis=0)
    min_beam_thick = max(2, line_thickness + 1)
    max_beam_thick = max(min_beam_thick + 4, int(round(line_spacing * 0.95)))
    max_beam_gap = max(12, int(round(line_spacing * 1.6)))

    group_counts: list[int] = []
    in_grp = False
    g_start = 0

    def _finish_group(gs: int, ge: int) -> None:
        if ge - gs < max(6, horiz_len // 2):
            return
        col_stack_counts: list[int] = []
        for cx in range(gs, ge):
            if is_stem_col[cx]:
                continue
            starts, lengths, values = _column_runs(beam_mask[:, cx])
            # Filter runs belonging to actual beams (thick enough, not giant merged blobs)
            beam_runs = [
                (int(st), int(ln))
                for st, ln, val in zip(starts, lengths, values)
                if val and min_beam_thick <= int(ln) <= max_beam_thick
            ]
            if not beam_runs:
                continue
            # Group runs that are vertically close to each other (stacked beams sit within ~1.5*spacing)
            best_cluster = 1
            curr_cluster = 1
            for k in range(1, len(beam_runs)):
                prev_end = beam_runs[k - 1][0] + beam_runs[k - 1][1]
                gap = beam_runs[k][0] - prev_end
                if gap <= max_beam_gap:
                    curr_cluster += 1
                    best_cluster = max(best_cluster, curr_cluster)
                else:
                    curr_cluster = 1
            col_stack_counts.append(min(4, best_cluster))

        if col_stack_counts:
            # Use 75th percentile (rounded) so partial secondary beams (e.g., 8th + two 16ths)
            # accurately report the highest true beam stack in the group without single-pixel noise.
            arr = np.array(col_stack_counts, dtype=np.float32)
            # Only trust stacks observed in at least 3 columns
            unique_vals, counts = np.unique(arr.astype(np.int32), return_counts=True)
            reliable = [int(v) for v, c in zip(unique_vals, counts) if int(c) >= 3]
            if reliable:
                group_counts.append(max(reliable))
            else:
                group_counts.append(int(np.median(arr)))

    for cx in range(rw):
        if col_has_beam[cx]:
            if not in_grp:
                in_grp = True
                g_start = cx
        elif in_grp:
            in_grp = False
            _finish_group(g_start, cx)
    if in_grp:
        _finish_group(g_start, rw)

    return {
        "maxBeams": max(group_counts) if group_counts else 0,
        "groupBeamCounts": group_counts,
    }


def _get_voice1_events(measure_el: ET.Element) -> list[dict[str, Any]]:
    """Extract primary-voice rhythmic events (grouping chords with their anchor note)."""
    events: list[dict[str, Any]] = []
    for note_el in measure_el.findall("note"):
        if note_el.find("grace") is not None:
            continue
        voice_el = note_el.find("voice")
        voice = voice_el.text.strip() if (voice_el is not None and voice_el.text) else "1"
        if voice != "1":
            continue
        is_chord = note_el.find("chord") is not None
        if is_chord and events:
            events[-1]["notes"].append(note_el)
            continue

        dur_el = note_el.find("duration")
        dur = 0
        if dur_el is not None and dur_el.text:
            try:
                dur = int(dur_el.text.strip())
            except Exception:
                dur = 0

        type_el = note_el.find("type")
        type_str = type_el.text.strip() if (type_el is not None and type_el.text) else ""
        is_rest = note_el.find("rest") is not None
        has_time_mod = note_el.find("time-modification") is not None
        beam_els = note_el.findall("beam")

        events.append(
            {
                "notes": [note_el],
                "duration": dur,
                "type": type_str,
                "isRest": is_rest,
                "hasTimeMod": has_time_mod,
                "beamCount": len(beam_els),
            }
        )
    return events


def _double_part_divisions(part_el: ET.Element) -> None:
    """Double <divisions> and every <duration> in a part so halving any odd duration stays exact."""
    for div_el in part_el.findall(".//attributes/divisions"):
        if div_el.text:
            try:
                div_el.text = str(int(div_el.text.strip()) * 2)
            except Exception:
                pass
    for dur_el in part_el.findall(".//duration"):
        if dur_el.text:
            try:
                dur_el.text = str(int(dur_el.text.strip()) * 2)
            except Exception:
                pass


def _update_event_subdivision(event: dict[str, Any], new_type: str, new_dur: int) -> None:
    """Update duration, <type>, and <beam> elements on a note (and any attached chord notes)."""
    target_beams = TYPE_TO_BEAMS.get(new_type, 0)
    for note_el in event["notes"]:
        dur_el = note_el.find("duration")
        if dur_el is None:
            dur_el = ET.SubElement(note_el, "duration")
        dur_el.text = str(max(1, int(new_dur)))

        type_el = note_el.find("type")
        if type_el is None:
            type_el = ET.SubElement(note_el, "type")
        type_el.text = new_type

        # Trim any <beam number="k"> where k > target_beams
        for b_el in list(note_el.findall("beam")):
            num_raw = b_el.get("number", "1")
            try:
                b_num = int(num_raw)
            except Exception:
                b_num = 1
            if b_num > target_beams:
                note_el.remove(b_el)

    event["duration"] = max(1, int(new_dur))
    event["type"] = new_type
    event["beamCount"] = min(event["beamCount"], target_beams)


def _format_beats(dur: int, divisions: int, beat_type: int) -> str:
    if divisions <= 0 or beat_type <= 0:
        return "0"
    beats_val = (dur / float(divisions)) * (beat_type / 4.0)
    if abs(beats_val - round(beats_val)) < 0.01:
        return str(int(round(beats_val)))
    return f"{beats_val:.2f}".rstrip("0").rstrip(".")


def verify_and_fix_strip_rhythm(
    image_path: str,
    xml_path: str,
    default_time_signature: str = "4/4",
) -> dict[str, Any]:
    """Run V-RLE beam-count + measure beat-sum verification on a single strip's MusicXML.

    Modifies `xml_path` in-place when safe, unambiguous duration fixes are found.
    Returns a summary dictionary with `edits`, `warnings`, `checkedMeasures`, `balancedMeasures`.
    """
    tree = ET.parse(xml_path)
    root = tree.getroot()
    part_el = root.find("part")
    if part_el is None:
        return {"edits": [], "warnings": [], "checkedMeasures": 0, "balancedMeasures": 0}

    measures = list(part_el.findall("measure"))
    if not measures:
        return {"edits": [], "warnings": [], "checkedMeasures": 0, "balancedMeasures": 0}

    # Parse default time signature
    def_beats, def_beat_type = 4, 4
    if "/" in str(default_time_signature):
        p = str(default_time_signature).split("/", 1)
        try:
            def_beats = max(1, min(16, int(p[0].strip())))
            def_beat_type = max(1, min(16, int(p[1].strip())))
        except Exception:
            pass

    # Run V-RLE staff-line removal on a copy of the strip image
    visual_by_measure: list[dict[str, Any]] = [{"maxBeams": 0, "groupBeamCounts": []} for _ in measures]
    img = cv2.imread(image_path, cv2.IMREAD_UNCHANGED)
    if img is not None:
        try:
            binary = ensure_binary_sheet(img)
            no_staff, line_t, line_s = remove_staff_lines(binary)
            if line_t > 0 and line_s > 0:
                bounds = _detect_measure_x_bounds(no_staff, line_t, line_s, len(measures))
                for i, (bx0, bx1) in enumerate(bounds[: len(measures)]):
                    visual_by_measure[i] = _estimate_measure_visual_beams(
                        no_staff, bx0, bx1, line_t, line_s
                    )
        except Exception:
            pass

    edits: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []
    balanced_count = 0
    modified_any = False

    active_divisions = 4
    active_beats = def_beats
    active_beat_type = def_beat_type

    for m_idx, m_el in enumerate(measures):
        attr = m_el.find("attributes")
        if attr is not None:
            div_el = attr.find("divisions")
            if div_el is not None and div_el.text:
                try:
                    v = int(div_el.text.strip())
                    if v > 0:
                        active_divisions = v
                except Exception:
                    pass
            time_el = attr.find("time")
            if time_el is not None:
                b_el = time_el.find("beats")
                bt_el = time_el.find("beat-type")
                if b_el is not None and b_el.text and bt_el is not None and bt_el.text:
                    try:
                        active_beats = max(1, int(b_el.text.strip()))
                        active_beat_type = max(1, int(bt_el.text.strip()))
                    except Exception:
                        pass

        # Re-read active_divisions in case a prior measure doubled part divisions
        first_div_el = part_el.find(".//attributes/divisions")
        if first_div_el is not None and first_div_el.text:
            try:
                v = int(first_div_el.text.strip())
                if v > 0:
                    active_divisions = v
            except Exception:
                pass

        expected_dur = int(round((active_divisions * 4.0 * active_beats) / max(1, active_beat_type)))
        events = _get_voice1_events(m_el)
        if not events:
            balanced_count += 1
            continue

        # Skip pickup measure check on measure 1 if cleanly shorter than full bar and no 32nd/64th anomalies
        actual_dur = sum(ev["duration"] for ev in events)
        visual_info = visual_by_measure[m_idx]
        max_visual_beams = int(visual_info.get("maxBeams", 0))
        ts_label = f"{active_beats}/{active_beat_type}"

        # Skip measures with explicit tuplets (time-modification) to avoid overriding complex tuplets
        has_tuplets = any(ev["hasTimeMod"] for ev in events)

        if actual_dur != expected_dur and not has_tuplets:
            # --- CASE A: Under-filled measure (e.g. 16ths misread as 32nds, or 8ths as 16ths) ---
            if actual_dur < expected_dur:
                deficit = expected_dur - actual_dur
                # Try upgrading short note types (fastest first: 64th -> 32nd -> 16th -> eighth)
                # Strategy 1: Exact beat-sum match by stepping all notes of one fast type up by 1 level
                fixed_this_measure = False
                for fast_type, slower_type in [
                    ("64th", "32nd"),
                    ("32nd", "16th"),
                    ("16th", "eighth"),
                    ("eighth", "quarter"),
                ]:
                    cands = [ev for ev in events if not ev["isRest"] and ev["type"] == fast_type]
                    if not cands:
                        continue
                    gain = sum(ev["duration"] for ev in cands)  # doubling each adds its own duration
                    fast_beams = TYPE_TO_BEAMS.get(fast_type, 0)
                    slower_beams = TYPE_TO_BEAMS.get(slower_type, 0)

                    # Visual guard: if V-RLE saw beams in this measure, require it NOT to contradict
                    # the upgrade (i.e. max_visual_beams <= slower_beams, or fast_type is 32nd/64th
                    # and visual beams < fast_beams).
                    visual_agrees = (
                        max_visual_beams == 0
                        or max_visual_beams <= slower_beams
                        or (fast_beams > max_visual_beams)
                    )

                    if gain == deficit and visual_agrees:
                        for ev in cands:
                            _update_event_subdivision(ev, slower_type, ev["duration"] * 2)
                        actual_dur += gain
                        modified_any = True
                        fixed_this_measure = True
                        reason = (
                            f"V-RLE confirmed {max_visual_beams} beam(s), balanced {ts_label}"
                            if max_visual_beams > 0
                            else f"balanced {ts_label}"
                        )
                        edits.append(
                            {
                                "localMeasureIndex": m_idx,
                                "summary": f"{len(cands)}× {fast_type} → {slower_type} ({reason})",
                            }
                        )
                        break

                # Strategy 2: Try stepping a single contiguous beamed/short group up by 1 level
                if not fixed_this_measure:
                    groups: list[list[dict[str, Any]]] = []
                    curr_g: list[dict[str, Any]] = []
                    for ev in events:
                        if not ev["isRest"] and ev["type"] in ("64th", "32nd", "16th", "eighth"):
                            if curr_g and curr_g[-1]["type"] == ev["type"]:
                                curr_g.append(ev)
                            else:
                                if curr_g:
                                    groups.append(curr_g)
                                curr_g = [ev]
                        else:
                            if curr_g:
                                groups.append(curr_g)
                                curr_g = []
                    if curr_g:
                        groups.append(curr_g)

                    for grp in groups:
                        fast_type = grp[0]["type"]
                        idx = TYPE_TO_INDEX.get(fast_type, -1)
                        if idx < 0 or idx + 1 >= len(SUBDIVISIONS):
                            continue
                        slower_type = SUBDIVISIONS[idx + 1][0]
                        gain = sum(ev["duration"] for ev in grp)
                        fast_beams = TYPE_TO_BEAMS.get(fast_type, 0)
                        slower_beams = TYPE_TO_BEAMS.get(slower_type, 0)
                        visual_agrees = (
                            max_visual_beams == 0
                            or max_visual_beams <= slower_beams
                            or fast_beams > max_visual_beams
                        )
                        if gain == deficit and visual_agrees:
                            for ev in grp:
                                _update_event_subdivision(ev, slower_type, ev["duration"] * 2)
                            actual_dur += gain
                            modified_any = True
                            fixed_this_measure = True
                            reason = (
                                f"V-RLE confirmed {max_visual_beams} beam(s), balanced {ts_label}"
                                if max_visual_beams > 0
                                else f"balanced {ts_label}"
                            )
                            edits.append(
                                {
                                    "localMeasureIndex": m_idx,
                                    "summary": f"{len(grp)}× {fast_type} → {slower_type} ({reason})",
                                }
                            )
                            break

                # Strategy 3: Partial visual beam-count rescue when V-RLE clearly proves fewer beams
                # (e.g. homr wrote 32nds (3 beams) while V-RLE proves max 2 beams, and upgrading fits <= expected)
                if not fixed_this_measure and max_visual_beams in (1, 2):
                    target_type = BEAMS_TO_TYPE[max_visual_beams]
                    over_beamed = [
                        ev
                        for ev in events
                        if not ev["isRest"] and TYPE_TO_BEAMS.get(ev["type"], 0) > max_visual_beams
                    ]
                    if over_beamed:
                        total_gain = 0
                        planned: list[tuple[dict[str, Any], int]] = []
                        for ev in over_beamed:
                            diff_steps = TYPE_TO_BEAMS[ev["type"]] - max_visual_beams
                            new_d = ev["duration"] * (2**diff_steps)
                            total_gain += new_d - ev["duration"]
                            planned.append((ev, new_d))
                        if actual_dur + total_gain <= expected_dur:
                            orig_types = sorted({ev["type"] for ev, _ in planned})
                            for ev, new_d in planned:
                                _update_event_subdivision(ev, target_type, new_d)
                            actual_dur += total_gain
                            modified_any = True
                            edits.append(
                                {
                                    "localMeasureIndex": m_idx,
                                    "summary": (
                                        f"{len(planned)}× {'/'.join(orig_types)} → {target_type} "
                                        f"(V-RLE measured {max_visual_beams} beam(s))"
                                    ),
                                }
                            )

            # --- CASE B: Over-filled measure (e.g. 16ths misread as 8ths, or 8ths as quarters) ---
            elif actual_dur > expected_dur:
                excess = actual_dur - expected_dur
                for slow_type, faster_type in [
                    ("eighth", "16th"),
                    ("16th", "32nd"),
                    ("quarter", "eighth"),
                ]:
                    cands = [ev for ev in events if not ev["isRest"] and ev["type"] == slow_type]
                    if not cands:
                        continue
                    # Halving each candidate reduces duration by sum(d) / 2
                    total_cands_dur = sum(ev["duration"] for ev in cands)
                    if total_cands_dur == excess * 2:
                        faster_beams = TYPE_TO_BEAMS.get(faster_type, 0)
                        # Require visual beam support when halving into beamed notes
                        visual_supports = (
                            max_visual_beams >= faster_beams
                            or (max_visual_beams == 0 and slow_type in ("eighth", "16th"))
                        )
                        if visual_supports:
                            # If any candidate duration is odd, double part divisions first for exact integer math
                            if any(ev["duration"] % 2 != 0 for ev in cands):
                                _double_part_divisions(part_el)
                                active_divisions *= 2
                                expected_dur *= 2
                                actual_dur *= 2
                                for ev in events:
                                    ev["duration"] *= 2
                            for ev in cands:
                                _update_event_subdivision(ev, faster_type, ev["duration"] // 2)
                            actual_dur = sum(ev["duration"] for ev in events)
                            modified_any = True
                            reason = (
                                f"V-RLE detected {max_visual_beams} beam(s), balanced {ts_label}"
                                if max_visual_beams > 0
                                else f"balanced {ts_label}"
                            )
                            edits.append(
                                {
                                    "localMeasureIndex": m_idx,
                                    "summary": f"{len(cands)}× {slow_type} → {faster_type} ({reason})",
                                }
                            )
                            break

        if actual_dur == expected_dur:
            balanced_count += 1
        else:
            actual_b = _format_beats(actual_dur, active_divisions, active_beat_type)
            warnings.append(
                {
                    "localMeasureIndex": m_idx,
                    "actualBeats": actual_b,
                    "expectedBeats": str(active_beats),
                    "timeSignature": ts_label,
                    "summary": f"{actual_b}/{active_beats} beats ({ts_label}) — review durations",
                }
            )

    if modified_any:
        tree.write(xml_path, encoding="UTF-8", xml_declaration=True)

    return {
        "edits": edits,
        "warnings": warnings,
        "checkedMeasures": len(measures),
        "balancedMeasures": balanced_count,
    }

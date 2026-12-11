"""
Phase 3 & Part B：離軸投影動態假窗資產前處理、FFmpeg 打包與自動化 QA 驗收管線。

支援從真實底圖（Nano Banana 3 / Gemini 產出之分層素材）自動產出標準 scene_package/：
  1. 去背與溢色消除（支援原生 RGBA PNG 或 #FF00FF Chroma Key 去背，並從原始底圖回取純淨 RGB）
  2. Edge Padding（4~8 px 透明邊緣色彩外擴，防止 YUV420p 壓縮黑邊）
  3. Depth Dilation（Alpha > 0.5 裁切 -> 8~16 px 膨脹外擴 -> 輕微高斯模糊 -> 中位數對齊 128）
  4. Tangent-space Normal Map（若未提供則自深度圖推導 OpenGL 法線，透明區填 128,128,255）
  5. FFmpeg 編碼打包（強制 -an 無音軌、-g 15 短 GOP、H.264 High Profile YUV420p）：
     - L1_sky.mp4（遠景雲海無縫循環）
     - L3_near_packed.mp4（3合1：上半 RGB + 左下 Alpha + 右下時間一致性 Depth）
     - L3_near_2in1.mp4 + L3_depth.png（2合1：上半 RGB + 下半 Alpha）
  6. 自動化 QA 驗收（輸出 qa/qa_layers_composite.png 與 qa/qa_report.json）：
     - 回疊校驗（L1..L3 疊合與 01_overscan 比對 MAE / 邊緣檢查）
     - 深度邊緣 8 px 斷崖檢核（確認 Alpha 外擴 8 px 內無驟降為 0）
     - MP4 無音軌檢查 + 首尾幀 SSIM 相似度檢核（門檻 >= 0.96）
"""

from __future__ import annotations

import argparse
import json
import math
import subprocess
from pathlib import Path
from typing import Any

import cv2
import numpy as np


def load_rgb(path: Path, size: tuple[int, int]) -> np.ndarray:
    img = cv2.imread(str(path), cv2.IMREAD_COLOR)
    if img is None:
        raise FileNotFoundError(f"無法讀取圖片：{path}")
    rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
    if (rgb.shape[1], rgb.shape[0]) != size:
        rgb = cv2.resize(rgb, size, interpolation=cv2.INTER_AREA)
    return rgb


def load_rgba_or_chroma(
    path: Path, size: tuple[int, int], source_rgb: np.ndarray | None = None
) -> tuple[np.ndarray, np.ndarray]:
    """讀取 32-bit RGBA PNG，或從 #FF00FF 洋紅背景精準抽取 Alpha 並做溢色消除。"""
    img = cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
    if img is None:
        raise FileNotFoundError(f"無法讀取圖片：{path}")

    if img.ndim == 3 and img.shape[2] == 4:
        if (img.shape[1], img.shape[0]) != size:
            img = cv2.resize(img, size, interpolation=cv2.INTER_AREA)
        rgb = cv2.cvtColor(img[:, :, :3], cv2.COLOR_BGR2RGB)
        alpha = img[:, :, 3]
        return (source_rgb.copy() if source_rgb is not None else rgb), alpha

    rgb = cv2.cvtColor(img[:, :, :3], cv2.COLOR_BGR2RGB)
    if (rgb.shape[1], rgb.shape[0]) != size:
        rgb = cv2.resize(rgb, size, interpolation=cv2.INTER_AREA)

    # 洋紅 Chroma Key 距離計算：洋紅特徵為 R 高、B 高、G 極低
    r = rgb[:, :, 0].astype(np.float32)
    g = rgb[:, :, 1].astype(np.float32)
    b = rgb[:, :, 2].astype(np.float32)
    magenta_score = np.minimum(r, b) - g  # 純洋紅 = 255，自然景物通常 <= 35
    alpha_f = 1.0 - np.clip((magenta_score - 38.0) / 115.0, 0.0, 1.0)
    alpha = np.clip(alpha_f * 255.0, 0, 255).astype(np.uint8)
    # 輕微去除 1px 鋸齒雜點
    alpha = cv2.medianBlur(alpha, 3)

    if source_rgb is not None:
        clean_rgb = source_rgb.copy()
    else:
        # 針對洋紅去背前景（如 L3 綠葉）：執行強效 Magenta Despill，徹底壓制紅/紫邊溢色
        clean_rgb = rgb.copy().astype(np.float32)
        g_ch = clean_rgb[:, :, 1]
        # 壓抑超出綠通道的洋紅溢出（R、B 同時高於 G 的部分）
        rb_min = np.minimum(clean_rgb[:, :, 0], clean_rgb[:, :, 2])
        magenta_excess = np.maximum(0.0, rb_min - g_ch * 0.92)
        clean_rgb[:, :, 0] = np.clip(clean_rgb[:, :, 0] - magenta_excess * 1.15, 0, 255)
        clean_rgb[:, :, 2] = np.clip(clean_rgb[:, :, 2] - magenta_excess * 1.15, 0, 255)
        # 對半透明葉緣再做一次紅/藍上限鉗制，確保零紅紫光暈
        semi = (alpha < 235).astype(np.float32)
        clean_rgb[:, :, 0] = clean_rgb[:, :, 0] * (1.0 - semi) + np.minimum(clean_rgb[:, :, 0], g_ch * 1.04) * semi
        clean_rgb[:, :, 2] = clean_rgb[:, :, 2] * (1.0 - semi) + np.minimum(clean_rgb[:, :, 2], g_ch * 0.98) * semi
        clean_rgb = clean_rgb.astype(np.uint8)
        # 輕微收緊 Alpha 邊緣 1px，避免殘留 JPG 壓縮洋紅外環
        alpha = cv2.erode(alpha, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)), iterations=1)
        alpha = cv2.GaussianBlur(alpha, (3, 3), 0.6)

    return clean_rgb, alpha


def edge_pad_rgb(rgb: np.ndarray, alpha: np.ndarray, radius: int = 8) -> np.ndarray:
    """透明邊緣色彩外擴（Edge Padding）：僅由完全不透明內部核心 (alpha > 200) 向外擴展純淨色。"""
    mask = (alpha > 200).astype(np.uint8)
    if not np.any(mask):
        mask = (alpha > 20).astype(np.uint8)
    padded = rgb.copy()
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    cur_mask = mask.copy()

    for _ in range(radius + 2):
        dilated = cv2.dilate(cur_mask, kernel)
        ring = (dilated > 0) & (cur_mask == 0)
        if not np.any(ring):
            break
        sum_rgb = cv2.boxFilter(
            padded.astype(np.float32) * cur_mask[..., None], -1, (3, 3), normalize=False
        )
        sum_w = cv2.boxFilter(cur_mask.astype(np.float32), -1, (3, 3), normalize=False)
        valid = ring & (sum_w > 1e-4)
        padded[valid] = np.clip(sum_rgb[valid] / sum_w[valid, None], 0, 255).astype(np.uint8)
        cur_mask = dilated

    return padded


def dilate_and_normalize_depth(
    raw_depth: np.ndarray, alpha: np.ndarray, dilate_px: int = 12
) -> np.ndarray:
    """Part B 深度後處理：Alpha > 0.5 裁切 -> Depth Dilation 外擴 -> 輕微高斯模糊 -> 中位數對齊 128。"""
    fg = alpha > 127
    depth = np.zeros_like(raw_depth, dtype=np.float32)
    depth[fg] = raw_depth[fg].astype(np.float32)

    if np.any(fg):
        fg_vals = depth[fg]
        med = float(np.median(fg_vals))
        lo, hi = float(np.percentile(fg_vals, 2)), float(np.percentile(fg_vals, 98))
        span = max(hi - lo, 24.0)
        norm = 128.0 + (depth - med) * (185.0 / span)
        depth[fg] = np.clip(norm[fg], 24.0, 245.0)

    # 先對前景遮罩內縮 2px，剃除深度模型在物體輪廓最外緣混入的背景深灰污染，再向外膨脹外擴
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    eroded_fg = cv2.erode(fg.astype(np.uint8), kernel, iterations=2) > 0
    # 避免極細枝條被內縮吃光：若某處內縮後消失則保留原 fg
    seed_mask = eroded_fg if np.any(eroded_fg) else fg

    filled = np.zeros_like(depth, dtype=np.float32)
    filled[seed_mask] = depth[seed_mask]
    known = seed_mask.astype(np.uint8)

    for _ in range(dilate_px + 2):
        dilated_d = cv2.dilate(filled, kernel)
        next_known = cv2.dilate(known, kernel)
        ring = (next_known > 0) & (known == 0)
        filled[ring] = dilated_d[ring]
        known = next_known

    filled[known == 0] = 128.0
    blurred = cv2.GaussianBlur(filled, (9, 9), 2.0)
    return np.clip(blurred, 0, 255).astype(np.uint8)


def depth_to_normal_map(depth: np.ndarray, alpha: np.ndarray, strength: float = 2.8) -> np.ndarray:
    """從深度圖推導 OpenGL 切線空間法線（正面 128,128,255；透明區填 128,128,255）。"""
    d = depth.astype(np.float32) / 255.0
    dx = cv2.Sobel(d, cv2.CV_32F, 1, 0, ksize=3) * strength
    dy = cv2.Sobel(d, cv2.CV_32F, 0, 1, ksize=3) * strength

    nx, ny, nz = -dx, dy, np.ones_like(d)
    norm = np.sqrt(nx * nx + ny * ny + nz * nz) + 1e-6
    normal_rgb = np.stack(
        [
            np.clip((nx / norm * 0.5 + 0.5) * 255.0, 0, 255),
            np.clip((ny / norm * 0.5 + 0.5) * 255.0, 0, 255),
            np.clip((nz / norm * 0.5 + 0.5) * 255.0, 0, 255),
        ],
        axis=-1,
    ).astype(np.uint8)
    normal_rgb[alpha < 16] = np.array([128, 128, 255], dtype=np.uint8)
    return normal_rgb


def extract_seamless_sky_canvas(overscan_rgb: np.ndarray, l2_alpha: np.ndarray) -> np.ndarray:
    """
    從 01_overscan 上半部真實雲海擷取並水平無縫化（mirrored seamless tile），
    下方過渡至柔和地平線薄霧，供 L1_sky.mp4 平滑飄移使用。
    """
    h, w, _ = overscan_rgb.shape
    # 找出天空最底端（建築物頂部以上安全線）
    sky_rows = np.where(np.mean(l2_alpha > 127, axis=1) < 0.08)[0]
    sky_bottom = int(sky_rows[-1]) if len(sky_rows) > 0 else int(h * 0.38)
    sky_bottom = max(int(h * 0.25), min(sky_bottom, int(h * 0.48)))

    sky_strip = overscan_rgb[:sky_bottom, :, :]
    # 垂直延伸覆蓋至地平線下方，確保大角度離軸不露底
    sky_full = cv2.resize(sky_strip, (w, h), interpolation=cv2.INTER_CUBIC)
    # 水平左右交叉融合使捲動完全無接縫
    blend_w = max(32, w // 8)
    ramp = np.linspace(0.0, 1.0, blend_w, dtype=np.float32)[None, :, None]
    left_edge = sky_full[:, :blend_w, :].astype(np.float32)
    right_edge = sky_full[:, w - blend_w :, :].astype(np.float32)
    seam_blend = left_edge * (1.0 - ramp) + right_edge * ramp
    sky_seamless = sky_full.copy()
    sky_seamless[:, w - blend_w :, :] = np.clip(seam_blend, 0, 255).astype(np.uint8)
    return sky_seamless


def open_ffmpeg_writer(out_path: Path, width: int, height: int, fps: int) -> subprocess.Popen:
    cmd = [
        "ffmpeg",
        "-y",
        "-f",
        "rawvideo",
        "-vcodec",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        f"{width}x{height}",
        "-r",
        str(fps),
        "-i",
        "-",
        "-an",
        "-c:v",
        "libx264",
        "-profile:v",
        "high",
        "-pix_fmt",
        "yuv420p",
        "-g",
        "15",
        "-keyint_min",
        "15",
        "-crf",
        "19",
        "-preset",
        "medium",
        "-movflags",
        "+faststart",
        str(out_path),
    ]
    return subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.DEVNULL)


def encode_l1_sky_loop(
    sky_base: np.ndarray, out_path: Path, fps: int, duration_sec: int
) -> np.ndarray:
    """將真實雲海靜態底圖透過雙層慢速平移融合成無縫循環 MP4。"""
    h, w, _ = sky_base.shape
    total_frames = fps * duration_sec
    proc = open_ffmpeg_writer(out_path, w, h, fps)
    assert proc.stdin is not None

    # 製作低頻雲層細節差值，做柔和慢速飄動（同時維持首尾完全重合）
    smooth = cv2.GaussianBlur(sky_base, (51, 51), 16.0).astype(np.float32)
    detail = sky_base.astype(np.float32) - smooth
    first_frame = None

    for f in range(total_frames):
        phase = f / total_frames
        # 雙相位交叉淡入淡出平移，確保零接縫且雲朵緩慢移動
        shift_a = int(round(phase * w * 0.25))
        shift_b = int(round(((phase + 0.5) % 1.0) * w * 0.25))
        w_a = 0.5 - 0.5 * math.cos(phase * 2.0 * math.pi)
        w_b = 1.0 - w_a

        det_a = np.roll(detail, shift_a, axis=1)
        det_b = np.roll(detail, shift_b, axis=1)
        frame = np.clip(smooth + det_a * w_a + det_b * w_b, 0, 255).astype(np.uint8)
        if first_frame is None:
            first_frame = frame.copy()
        proc.stdin.write(frame.tobytes())

    proc.stdin.close()
    proc.wait()
    assert first_frame is not None
    return first_frame


def encode_l3_foliage_packed(
    l3_rgb: np.ndarray,
    l3_alpha: np.ndarray,
    l3_depth: np.ndarray,
    layers_dir: Path,
    fps: int,
    duration_sec: int,
) -> tuple[np.ndarray, np.ndarray]:
    """
    對真實 L3 枝葉層施加週期性微風位移場（首尾幀完全一致），
    並同步輸出 3合1 Packed MP4、2合1 Packed MP4 與靜態 L3_depth.png。
    """
    h, w, _ = l3_rgb.shape
    total_frames = fps * duration_sec
    half_w = w // 2

    cv2.imwrite(str(layers_dir / "L3_depth.png"), l3_depth)
    proc_3 = open_ffmpeg_writer(layers_dir / "L3_near_packed.mp4", w, h * 2, fps)
    proc_2 = open_ffmpeg_writer(layers_dir / "L3_near_2in1.mp4", w, h * 2, fps)
    assert proc_3.stdin is not None and proc_2.stdin is not None

    grid_x, grid_y = np.meshgrid(np.arange(w, dtype=np.float32), np.arange(h, dtype=np.float32))
    # 枝葉固定在頂部與左右外框，越往中心延伸微風擺動幅度越大
    edge_dist_x = np.minimum(grid_x, (w - 1) - grid_x) / (w * 0.5)
    edge_dist_y = grid_y / float(h)
    sway_weight = np.clip((edge_dist_x * 0.8 + edge_dist_y * 0.65) ** 1.25, 0.0, 1.0)

    first_rgb = None
    first_alpha = None

    for f in range(total_frames):
        phase = f / total_frames
        angle = phase * 2.0 * math.pi
        dx = (
            math.sin(angle) * 11.0
            + np.sin(angle * 2.0 + grid_y * 0.012) * 3.5
        ) * sway_weight
        dy = (
            math.cos(angle) * 5.0
            + np.cos(angle * 2.0 + grid_x * 0.008) * 2.0
        ) * sway_weight

        map_x = (grid_x - dx).astype(np.float32)
        map_y = (grid_y - dy).astype(np.float32)

        warped_rgb = cv2.remap(l3_rgb, map_x, map_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        warped_alpha = cv2.remap(
            l3_alpha, map_x, map_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0
        )
        warped_depth = cv2.remap(
            l3_depth, map_x, map_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE
        )
        # 確保形變後透明邊緣維持色彩外擴
        warped_rgb = edge_pad_rgb(warped_rgb, warped_alpha, radius=6)

        if first_rgb is None:
            first_rgb = warped_rgb.copy()
            first_alpha = warped_alpha.copy()

        # 2合1：上半 RGB + 下半 Alpha
        a3 = np.dstack([warped_alpha, warped_alpha, warped_alpha])
        proc_2.stdin.write(np.vstack([warped_rgb, a3]).tobytes())

        # 3合1：上半 RGB + 左下 Alpha + 右下 Depth
        a_half = cv2.resize(warped_alpha, (half_w, h), interpolation=cv2.INTER_AREA)
        d_half = cv2.resize(warped_depth, (half_w, h), interpolation=cv2.INTER_AREA)
        bottom = np.hstack([np.dstack([a_half, a_half, a_half]), np.dstack([d_half, d_half, d_half])])
        proc_3.stdin.write(np.vstack([warped_rgb, bottom]).tobytes())

    proc_3.stdin.close()
    proc_2.stdin.close()
    proc_3.wait()
    proc_2.wait()
    assert first_rgb is not None and first_alpha is not None
    return first_rgb, first_alpha


def compute_ssim_gray(a: np.ndarray, b: np.ndarray) -> float:
    """計算兩張灰階圖的結構相似度 SSIM（純 NumPy/OpenCV，無需額外依賴）。"""
    a_f = a.astype(np.float64)
    b_f = b.astype(np.float64)
    c1 = (0.01 * 255) ** 2
    c2 = (0.03 * 255) ** 2

    mu1 = cv2.GaussianBlur(a_f, (11, 11), 1.5)
    mu2 = cv2.GaussianBlur(b_f, (11, 11), 1.5)
    sigma1_sq = cv2.GaussianBlur(a_f * a_f, (11, 11), 1.5) - mu1 * mu1
    sigma2_sq = cv2.GaussianBlur(b_f * b_f, (11, 11), 1.5) - mu2 * mu2
    sigma12 = cv2.GaussianBlur(a_f * b_f, (11, 11), 1.5) - mu1 * mu2

    num = (2 * mu1 * mu2 + c1) * (2 * sigma12 + c2)
    den = (mu1 * mu1 + mu2 * mu2 + c1) * (sigma1_sq + sigma2_sq + c2)
    return float(np.mean(num / (den + 1e-12)))


def check_depth_edge_cliff(depth: np.ndarray, alpha: np.ndarray, margin_px: int = 8) -> dict[str, Any]:
    """Part B §5 深度邊緣檢核：確認 Alpha 邊緣向外延伸 8px 內無數值驟降為 0 的斷崖。"""
    fg = (alpha > 127).astype(np.uint8)
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (margin_px * 2 + 1, margin_px * 2 + 1))
    outer_ring = (cv2.dilate(fg, kernel) > 0) & (fg == 0)
    if not np.any(outer_ring):
        return {"passed": True, "min_ring_depth": 128, "cliff_ratio": 0.0}

    ring_vals = depth[outer_ring]
    min_val = int(np.min(ring_vals))
    cliff_ratio = float(np.mean(ring_vals < 10))
    return {
        "passed": cliff_ratio < 0.005 and min_val >= 10,
        "min_ring_depth": min_val,
        "cliff_ratio": round(cliff_ratio, 6),
    }


def check_video_qa(mp4_path: Path, min_ssim: float = 0.96) -> dict[str, Any]:
    """Part B §5 影片循環檢核：驗證無音軌、H.264 YUV420p 及首尾幀 SSIM 相似度。"""
    probe = subprocess.check_output(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "stream=codec_type,codec_name,pix_fmt,width,height",
            "-of",
            "json",
            str(mp4_path),
        ],
        text=True,
    )
    streams = json.loads(probe).get("streams", [])
    has_audio = any(s.get("codec_type") == "audio" for s in streams)
    v_stream = next((s for s in streams if s.get("codec_type") == "video"), {})

    cap = cv2.VideoCapture(str(mp4_path))
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    ok0, f0 = cap.read()
    cap.set(cv2.CAP_PROP_POS_FRAMES, max(0, total - 1))
    ok_last, f_last = cap.read()
    cap.release()

    ssim = 0.0
    if ok0 and ok_last:
        g0 = cv2.cvtColor(f0, cv2.COLOR_BGR2GRAY)
        g_last = cv2.cvtColor(f_last, cv2.COLOR_BGR2GRAY)
        ssim = compute_ssim_gray(g0, g_last)

    passed = (not has_audio) and (ssim >= min_ssim) and (v_stream.get("pix_fmt") == "yuv420p")
    return {
        "file": mp4_path.name,
        "passed": passed,
        "has_audio": has_audio,
        "codec": v_stream.get("codec_name"),
        "pix_fmt": v_stream.get("pix_fmt"),
        "resolution": f"{v_stream.get('width')}x{v_stream.get('height')}",
        "frame_count": total,
        "loop_ssim": round(ssim, 4),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Part B 真實資產前處理、打包與 QA 驗收腳本")
    parser.add_argument("--overscan", type=Path, required=True, help="01_overscan 主景底圖")
    parser.add_argument("--l2-chroma", type=Path, required=True, help="L2 天空洋紅分離圖或 RGBA PNG")
    parser.add_argument("--l2-depth", type=Path, required=True, help="L2 原始深度圖")
    parser.add_argument("--l2-emissive", type=Path, required=True, help="L2 夜間自發光遮罩")
    parser.add_argument("--l2-normal", type=Path, default=None, help="選配：L2 法線圖（未提供則自動推導）")
    parser.add_argument("--l3-chroma", type=Path, required=True, help="L3 近景枝葉洋紅去背圖或 RGBA PNG")
    parser.add_argument("--out-dir", type=Path, required=True, help="輸出 scene_package 目錄")
    parser.add_argument("--width", type=int, default=1920)
    parser.add_argument("--height", type=int, default=1080)
    parser.add_argument("--fps", type=int, default=30)
    parser.add_argument("--duration", type=int, default=5)
    args = parser.parse_args()

    size = (args.width, args.height)
    layers_dir = args.out_dir / "layers"
    qa_dir = args.out_dir / "qa"
    layers_dir.mkdir(parents=True, exist_ok=True)
    qa_dir.mkdir(parents=True, exist_ok=True)

    print("[1/5] 處理 L2 中景 RGBA（原圖取色 + Edge Padding）、Depth Dilation 與 Normal/Emissive...")
    overscan_rgb = load_rgb(args.overscan, size)
    l2_rgb, l2_alpha = load_rgba_or_chroma(args.l2_chroma, size, source_rgb=overscan_rgb)
    l2_rgb_padded = edge_pad_rgb(l2_rgb, l2_alpha, radius=8)

    raw_d2 = cv2.cvtColor(load_rgb(args.l2_depth, size), cv2.COLOR_RGB2GRAY)
    l2_depth = dilate_and_normalize_depth(raw_d2, l2_alpha, dilate_px=12)

    if args.l2_normal is not None and args.l2_normal.exists():
        l2_normal = load_rgb(args.l2_normal, size)
        l2_normal[l2_alpha < 16] = np.array([128, 128, 255], dtype=np.uint8)
    else:
        l2_normal = depth_to_normal_map(l2_depth, l2_alpha, strength=3.0)

    l2_emissive = load_rgb(args.l2_emissive, size)
    # 暗部黑點裁切：消除 AI 生成時未發光牆面的微弱殘留亮度，確保非發光區嚴格純黑 RGB(0,0,0)
    em_f = l2_emissive.astype(np.float32)
    em_max = np.max(em_f, axis=2, keepdims=True)
    em_gate = np.clip((em_max - 58.0) / 52.0, 0.0, 1.0)
    l2_emissive = np.clip(em_f * em_gate, 0, 255).astype(np.uint8)
    # 強制透明天空區域發光遮罩為純黑 (0,0,0)
    l2_emissive[l2_alpha < 32] = 0

    cv2.imwrite(str(layers_dir / "L2_mid.png"), np.dstack([l2_rgb_padded[:, :, ::-1], l2_alpha]))
    cv2.imwrite(str(layers_dir / "L2_depth.png"), l2_depth)
    cv2.imwrite(str(layers_dir / "L2_normal.png"), l2_normal[:, :, ::-1])
    cv2.imwrite(str(layers_dir / "L2_emissive.png"), l2_emissive[:, :, ::-1])

    print("[2/5] 抽取並編碼 L1 真實雲海無縫循環 MP4...")
    sky_canvas = extract_seamless_sky_canvas(overscan_rgb, l2_alpha)
    l1_frame0 = encode_l1_sky_loop(sky_canvas, layers_dir / "L1_sky.mp4", args.fps, args.duration)

    print("[3/5] 處理 L3 近景枝葉並編碼 3合1 / 2合1 Packed MP4...")
    l3_rgb, l3_alpha = load_rgba_or_chroma(args.l3_chroma, size, source_rgb=None)
    l3_rgb_padded = edge_pad_rgb(l3_rgb, l3_alpha, radius=8)
    # 依葉片亮度與向下延伸位置建立自然曲面深度（越往中心垂下越近）
    yy = np.linspace(140.0, 225.0, args.height, dtype=np.float32)[:, None]
    luma_l3 = cv2.cvtColor(l3_rgb_padded, cv2.COLOR_RGB2GRAY).astype(np.float32) * 0.25
    l3_raw_depth = np.clip(yy + luma_l3 - 25.0, 40, 245).astype(np.uint8)
    l3_depth = dilate_and_normalize_depth(l3_raw_depth, l3_alpha, dilate_px=12)

    l3_frame0, l3_alpha0 = encode_l3_foliage_packed(
        l3_rgb_padded, l3_alpha, l3_depth, layers_dir, args.fps, args.duration
    )

    print("[4/5] 產出中心視角回疊驗收圖 qa_layers_composite.png...")
    comp_l1_l2 = l1_frame0.astype(np.float32)
    a2 = (l2_alpha.astype(np.float32) / 255.0)[..., None]
    comp_l1_l2 = comp_l1_l2 * (1.0 - a2) + l2_rgb_padded.astype(np.float32) * a2

    # 計算 L1+L2 回疊相對於原圖前景區域的像素誤差 MAE
    fg_mask = l2_alpha > 200
    composite_mae = float(np.mean(np.abs(comp_l1_l2[fg_mask] - overscan_rgb.astype(np.float32)[fg_mask])))

    a3 = (l3_alpha0.astype(np.float32) / 255.0)[..., None]
    comp_all = comp_l1_l2 * (1.0 - a3) + l3_frame0.astype(np.float32) * a3
    cv2.imwrite(
        str(qa_dir / "qa_layers_composite.png"),
        np.clip(comp_all, 0, 255).astype(np.uint8)[:, :, ::-1],
    )

    print("[5/5] 執行自動化 QA 檢核（斷崖 / 無音軌 / 首尾幀 SSIM）...")
    qa_report = {
        "composite_fg_mae": round(composite_mae, 3),
        "composite_passed": composite_mae < 3.0,
        "depth_edge_l2": check_depth_edge_cliff(l2_depth, l2_alpha, margin_px=8),
        "depth_edge_l3": check_depth_edge_cliff(l3_depth, l3_alpha, margin_px=8),
        "videos": [
            check_video_qa(layers_dir / "L1_sky.mp4"),
            check_video_qa(layers_dir / "L3_near_packed.mp4"),
            check_video_qa(layers_dir / "L3_near_2in1.mp4"),
        ],
    }
    qa_report["all_passed"] = (
        qa_report["composite_passed"]
        and qa_report["depth_edge_l2"]["passed"]
        and qa_report["depth_edge_l3"]["passed"]
        and all(v["passed"] for v in qa_report["videos"])
    )

    (qa_dir / "qa_report.json").write_text(
        json.dumps(qa_report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    print(json.dumps(qa_report, indent=2, ensure_ascii=False))
    if not qa_report["all_passed"]:
        raise SystemExit("QA 檢核未全數通過，請檢查 qa_report.json！")
    print(f"QA 全部通過！資產包已更新：{args.out_dir}")


if __name__ == "__main__":
    main()

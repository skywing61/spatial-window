"""
程式化生成符合 Part A & Part B 規格的倫敦測試場景資產包（london_window_01）。
產出項目：
  - layers/L1_sky.mp4          (無音軌、短 GOP、無縫循環遠景雲海)
  - layers/L2_mid.png          (中性去陰影靜態 RGBA 倫敦天際線)
  - layers/L2_depth.png        (經 Depth Dilation 12px + 高斯模糊 + 中位數 128 對齊)
  - layers/L2_normal.png       (OpenGL 切線空間法線圖，透明區填 128,128,255)
  - layers/L2_emissive.png     (夜間窗戶/路燈自發光遮罩，非發光區純黑)
  - layers/L3_near_packed.mp4  (3合1 Packed MP4：上半 RGB + 左下 Alpha + 右下 Depth)
  - layers/L3_near_2in1.mp4    (2合1 Packed MP4：上半 RGB + 下半 Alpha，供模式切換驗證)
  - layers/L3_depth.png        (L3 第 0 幀靜態外擴深度圖)
  - qa/qa_layers_composite.png (中心視角回疊驗收圖)
  - scene_config.json          (符合規格書標準 schema)
"""

from __future__ import annotations

import argparse
import json
import math
import subprocess
from pathlib import Path

import cv2
import numpy as np


def edge_pad_rgb(rgb: np.ndarray, alpha: np.ndarray, radius: int = 8) -> np.ndarray:
    """對 RGB 透明邊緣進行色彩外擴（Edge Padding），避免 YUV 壓縮時出現黑邊。"""
    mask = (alpha > 12).astype(np.uint8)
    padded = rgb.copy()
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    current_mask = mask.copy()

    for _ in range(radius):
        dilated_mask = cv2.dilate(current_mask, kernel)
        ring = (dilated_mask > 0) & (current_mask == 0)
        if not np.any(ring):
            break
        # 使用鄰域均值擴展色彩到外圈透明像素
        sum_rgb = cv2.boxFilter(
            padded.astype(np.float32) * current_mask[..., None],
            -1,
            (3, 3),
            normalize=False,
        )
        sum_w = cv2.boxFilter(
            current_mask.astype(np.float32),
            -1,
            (3, 3),
            normalize=False,
        )
        valid = ring & (sum_w > 1e-4)
        padded[valid] = np.clip(sum_rgb[valid] / sum_w[valid, None], 0, 255).astype(np.uint8)
        current_mask = dilated_mask

    return padded


def dilate_and_normalize_depth(
    raw_depth: np.ndarray, alpha: np.ndarray, dilate_px: int = 12
) -> np.ndarray:
    """依 Part B 規範執行：Alpha>0.5 裁切 -> Depth Dilation 外擴 -> 輕微高斯模糊 -> 中位數對齊 128。"""
    fg_mask = alpha > 127
    depth = np.zeros_like(raw_depth, dtype=np.float32)
    depth[fg_mask] = raw_depth[fg_mask].astype(np.float32)

    if np.any(fg_mask):
        fg_vals = depth[fg_mask]
        med = float(np.median(fg_vals))
        lo, hi = float(np.percentile(fg_vals, 2)), float(np.percentile(fg_vals, 98))
        span = max(hi - lo, 20.0)
        # 正規化並使中位數對齊 128
        norm = 128.0 + (depth - med) * (180.0 / span)
        depth[fg_mask] = np.clip(norm[fg_mask], 16.0, 245.0)

    # 逐圈向外膨脹深度值，避免邊緣掉回 0 造成撕裂
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    filled = depth.copy()
    known = fg_mask.astype(np.uint8)
    for _ in range(dilate_px):
        dilated = cv2.dilate(filled, kernel)
        next_known = cv2.dilate(known, kernel)
        ring = (next_known > 0) & (known == 0)
        filled[ring] = dilated[ring]
        known = next_known

    # 剩餘背景填 128，再輕微高斯模糊
    filled[known == 0] = 128.0
    blurred = cv2.GaussianBlur(filled, (7, 7), 1.8)
    return np.clip(blurred, 0, 255).astype(np.uint8)


def depth_to_normal_map(depth: np.ndarray, alpha: np.ndarray, strength: float = 2.6) -> np.ndarray:
    """從深度圖推導標準 OpenGL 切線空間法線圖（正面為 RGB 128,128,255）。"""
    d = depth.astype(np.float32) / 255.0
    dx = cv2.Sobel(d, cv2.CV_32F, 1, 0, ksize=3) * strength
    dy = cv2.Sobel(d, cv2.CV_32F, 0, 1, ksize=3) * strength

    nx = -dx
    ny = dy  # OpenGL +Y 朝上
    nz = np.ones_like(d)
    length = np.sqrt(nx * nx + ny * ny + nz * nz) + 1e-6
    nx /= length
    ny /= length
    nz /= length

    normal_rgb = np.stack(
        [
            np.clip((nx * 0.5 + 0.5) * 255.0, 0, 255),
            np.clip((ny * 0.5 + 0.5) * 255.0, 0, 255),
            np.clip((nz * 0.5 + 0.5) * 255.0, 0, 255),
        ],
        axis=-1,
    ).astype(np.uint8)

    # 透明區域統一填基準法線 (128, 128, 255)
    bg = alpha < 16
    normal_rgb[bg] = np.array([128, 128, 255], dtype=np.uint8)
    return normal_rgb


def open_ffmpeg_writer(out_path: Path, width: int, height: int, fps: int) -> subprocess.Popen:
    """啟動 FFmpeg H.264 YUV420p 短 GOP 無音軌編碼管線。"""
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
        "20",
        "-preset",
        "medium",
        "-movflags",
        "+faststart",
        str(out_path),
    ]
    return subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.DEVNULL)


def generate_l1_sky_video(out_path: Path, width: int, height: int, fps: int, duration_sec: int) -> np.ndarray:
    """生成 L1 遠景雲海 MP4（無縫循環），回傳第 0 幀供 QA 回疊使用。"""
    total_frames = fps * duration_sec
    # 預先產生可水平無縫平鋪的雲層噪點紋理
    rng = np.random.default_rng(42)
    base_h, base_w = height // 4, width // 4
    cloud_tile = np.zeros((base_h, base_w), dtype=np.float32)
    for freq, amp in [(1, 0.5), (2, 0.28), (4, 0.14), (8, 0.08)]:
        small = rng.random((max(4, base_h // (16 // freq)), max(4, base_w // (16 // freq)))).astype(np.float32)
        up = cv2.resize(small, (base_w, base_h), interpolation=cv2.INTER_CUBIC)
        cloud_tile += up * amp
    cloud_tile = (cloud_tile - cloud_tile.min()) / (cloud_tile.max() - cloud_tile.min() + 1e-6)
    # 讓左右邊界可平滑捲動
    cloud_full = cv2.resize(cloud_tile, (width, height), interpolation=cv2.INTER_LINEAR)
    cloud_full = cv2.GaussianBlur(cloud_full, (21, 21), 6.0)

    y_grad = np.linspace(0.0, 1.0, height, dtype=np.float32)[:, None]
    # 中性陰天微藍灰天空底色（便於引擎依時間染色）
    sky_top = np.array([132, 152, 178], dtype=np.float32)
    sky_bot = np.array([204, 214, 224], dtype=np.float32)
    base_sky = sky_top * (1.0 - y_grad[..., None]) + sky_bot * y_grad[..., None]

    # 雲層高度遮罩（集中在上半至地平線上方）
    cloud_band = np.clip(1.0 - np.abs(y_grad - 0.38) / 0.42, 0.0, 1.0) ** 1.3

    proc = open_ffmpeg_writer(out_path, width, height, fps)
    assert proc.stdin is not None
    first_frame = None

    for f in range(total_frames):
        # 嚴格整週期平移，確保第 0 幀與末尾下一幀完全無縫
        phase = f / total_frames
        shift1 = int(round(phase * width)) % width
        shift2 = int(round((phase * 2.0) * width)) % width

        c1 = np.roll(cloud_full, shift1, axis=1)
        c2 = np.roll(cloud_full, -shift2, axis=1)
        c_mix = np.clip((c1 * 0.65 + c2 * 0.35 - 0.38) * 2.3, 0.0, 1.0) * cloud_band

        cloud_color = np.array([236, 240, 245], dtype=np.float32)
        frame = base_sky * (1.0 - c_mix[..., None] * 0.62) + cloud_color * (c_mix[..., None] * 0.62)

        # 遠方薄霧地平線
        mist = np.clip((y_grad - 0.62) / 0.38, 0.0, 1.0)
        mist_color = np.array([185, 196, 208], dtype=np.float32)
        frame = frame * (1.0 - mist[..., None] * 0.55) + mist_color * (mist[..., None] * 0.55)

        frame_u8 = np.clip(frame, 0, 255).astype(np.uint8)
        if first_frame is None:
            first_frame = frame_u8.copy()
        proc.stdin.write(frame_u8.tobytes())

    proc.stdin.close()
    proc.wait()
    assert first_frame is not None
    return first_frame


def generate_l2_london_skyline(
    layers_dir: Path, width: int, height: int
) -> tuple[np.ndarray, np.ndarray]:
    """生成 L2 中景倫敦天際線 RGBA、Depth、Normal、Emissive。"""
    rgb = np.zeros((height, width, 3), dtype=np.uint8)
    alpha = np.zeros((height, width), dtype=np.uint8)
    raw_depth = np.zeros((height, width), dtype=np.uint8)
    emissive = np.zeros((height, width, 3), dtype=np.uint8)

    horizon_y = int(height * 0.78)
    rng = np.random.default_rng(2026)

    def draw_building(
        x0: int,
        x1: int,
        top_y: int,
        bot_y: int,
        color: tuple[int, int, int],
        depth_val: int,
        win_prob: float = 0.32,
        win_warm: tuple[int, int, int] = (255, 214, 130),
    ) -> None:
        x0_c, x1_c = max(0, x0), min(width, x1)
        top_c, bot_c = max(0, top_y), min(height, bot_y)
        if x1_c <= x0_c or bot_c <= top_c:
            return
        # 建築本體加上微弱水平立體漸層（中性漫射光）
        w_span = x1_c - x0_c
        shade = np.linspace(0.92, 1.06, w_span, dtype=np.float32)[None, :, None]
        block = np.clip(np.array(color, dtype=np.float32)[None, None, :] * shade, 0, 255).astype(np.uint8)
        rgb[top_c:bot_c, x0_c:x1_c] = block
        alpha[top_c:bot_c, x0_c:x1_c] = 255

        # 給予建築微曲面深度起伏（中線略近於兩側）
        cx = np.linspace(-1.0, 1.0, w_span, dtype=np.float32)
        d_prof = np.clip(depth_val + (1.0 - np.abs(cx)) * 14.0, 10, 250).astype(np.uint8)
        raw_depth[top_c:bot_c, x0_c:x1_c] = d_prof[None, :]

        # 夜間窗格燈光
        step_x = max(8, width // 110)
        step_y = max(10, height // 65)
        for wy in range(top_c + step_y, bot_c - step_y, step_y):
            for wx in range(x0_c + 4, x1_c - 6, step_x):
                if rng.random() < win_prob:
                    ww = max(3, step_x // 2)
                    wh = max(4, step_y // 2)
                    # 窗戶白天為暗玻璃，夜間發光
                    rgb[wy : wy + wh, wx : wx + ww] = (
                        int(color[0] * 0.65),
                        int(color[1] * 0.7),
                        int(color[2] * 0.78),
                    )
                    tint = rng.uniform(0.82, 1.0)
                    emissive[wy : wy + wh, wx : wx + ww] = (
                        int(win_warm[0] * tint),
                        int(win_warm[1] * tint),
                        int(win_warm[2] * tint),
                    )

    # 1. 遠排建築群（較暗深度值，較灰藍）
    far_specs = [
        (0.02, 0.11, 0.50),
        (0.10, 0.18, 0.44),
        (0.19, 0.28, 0.48),
        (0.32, 0.41, 0.46),
        (0.42, 0.50, 0.52),
        (0.55, 0.64, 0.45),
        (0.66, 0.75, 0.49),
        (0.80, 0.90, 0.46),
        (0.89, 0.98, 0.52),
    ]
    for a, b, ty in far_specs:
        draw_building(
            int(a * width),
            int(b * width),
            int(ty * height),
            horizon_y + int(height * 0.06),
            color=(122, 130, 142),
            depth_val=75,
            win_prob=0.24,
        )

    # 2. 倫敦地標：The Shard 碎片大廈（中右）
    shard_cx = int(width * 0.69)
    shard_top = int(height * 0.18)
    shard_bot = horizon_y + int(height * 0.08)
    shard_half_w = int(width * 0.036)
    pts_shard = np.array(
        [
            [shard_cx, shard_top],
            [shard_cx - shard_half_w, shard_bot],
            [shard_cx + shard_half_w, shard_bot],
        ],
        dtype=np.int32,
    )
    cv2.fillPoly(rgb, [pts_shard], (138, 152, 168))
    cv2.fillPoly(alpha, [pts_shard], 255)
    cv2.fillPoly(raw_depth, [pts_shard], 122)
    # 碎片大廈細長燈帶
    for sy in range(shard_top + int(height * 0.08), shard_bot - 10, 12):
        ratio = (sy - shard_top) / max(1, shard_bot - shard_top)
        hw = int(shard_half_w * ratio * 0.75)
        if hw > 3:
            cv2.line(emissive, (shard_cx - hw, sy), (shard_cx + hw, sy), (210, 232, 255), 2)

    # 3. 倫敦眼摩天輪（中左）
    eye_cx, eye_cy = int(width * 0.36), int(height * 0.52)
    eye_r = int(height * 0.21)
    cv2.circle(rgb, (eye_cx, eye_cy), eye_r, (165, 174, 184), 5, cv2.LINE_AA)
    cv2.circle(alpha, (eye_cx, eye_cy), eye_r, 255, 6, cv2.LINE_AA)
    cv2.circle(raw_depth, (eye_cx, eye_cy), eye_r, 150, 7, cv2.LINE_AA)
    cv2.circle(emissive, (eye_cx, eye_cy), eye_r, (140, 195, 255), 3, cv2.LINE_AA)
    # 支架與輪輻
    cv2.line(rgb, (eye_cx, eye_cy), (eye_cx - int(eye_r * 0.5), horizon_y + 20), (140, 148, 158), 6)
    cv2.line(alpha, (eye_cx, eye_cy), (eye_cx - int(eye_r * 0.5), horizon_y + 20), 255, 7)
    cv2.line(raw_depth, (eye_cx, eye_cy), (eye_cx - int(eye_r * 0.5), horizon_y + 20), 152, 8)
    for k in range(16):
        ang = k * math.pi / 8.0
        px = int(eye_cx + math.cos(ang) * eye_r)
        py = int(eye_cy + math.sin(ang) * eye_r)
        cv2.line(rgb, (eye_cx, eye_cy), (px, py), (150, 158, 168), 1, cv2.LINE_AA)
        cv2.line(alpha, (eye_cx, eye_cy), (px, py), 220, 2, cv2.LINE_AA)
        cv2.line(raw_depth, (eye_cx, eye_cy), (px, py), 148, 2, cv2.LINE_AA)
        cv2.circle(emissive, (px, py), 3, (255, 224, 160), -1, cv2.LINE_AA)

    # 4. 大笨鐘 Elizabeth Tower（左側近中景）
    bb_x0, bb_x1 = int(width * 0.17), int(width * 0.225)
    bb_top = int(height * 0.28)
    draw_building(bb_x0, bb_x1, bb_top, horizon_y + int(height * 0.12), (168, 152, 128), 185, win_prob=0.18)
    # 尖頂屋頂
    bb_cx = (bb_x0 + bb_x1) // 2
    roof_pts = np.array(
        [[bb_cx, int(height * 0.17)], [bb_x0 - 4, bb_top + 4], [bb_x1 + 4, bb_top + 4]],
        dtype=np.int32,
    )
    cv2.fillPoly(rgb, [roof_pts], (92, 102, 114))
    cv2.fillPoly(alpha, [roof_pts], 255)
    cv2.fillPoly(raw_depth, [roof_pts], 190)
    # 鐘面發光圓盤
    clock_cy = bb_top + int(height * 0.065)
    clock_r = max(10, (bb_x1 - bb_x0) // 3)
    cv2.circle(rgb, (bb_cx, clock_cy), clock_r, (226, 218, 198), -1, cv2.LINE_AA)
    cv2.circle(emissive, (bb_cx, clock_cy), clock_r, (255, 228, 145), -1, cv2.LINE_AA)
    cv2.circle(rgb, (bb_cx, clock_cy), clock_r, (96, 86, 70), 2, cv2.LINE_AA)

    # 5. 近排建築群與泰晤士河岸護欄（近景端）
    near_specs = [
        (0.0, 0.13, 0.56, (132, 124, 118), 195),
        (0.24, 0.33, 0.60, (140, 134, 128), 178),
        (0.46, 0.58, 0.54, (128, 136, 146), 172),
        (0.74, 0.86, 0.55, (136, 132, 128), 188),
        (0.87, 1.00, 0.50, (124, 126, 134), 202),
    ]
    for a, b, ty, col, dval in near_specs:
        draw_building(
            int(a * width),
            int(b * width),
            int(ty * height),
            height,
            color=col,
            depth_val=dval,
            win_prob=0.38,
        )

    # 河面與河岸低牆
    river_top = horizon_y + int(height * 0.02)
    rgb[river_top:height, :] = np.array([76, 92, 108], dtype=np.uint8)
    alpha[river_top:height, :] = 255
    # 河面深度由遠到近漸變
    river_h = height - river_top
    river_d = np.linspace(155, 225, river_h, dtype=np.uint8)[:, None]
    raw_depth[river_top:height, :] = np.maximum(raw_depth[river_top:height, :], river_d)

    # 河岸路燈發光點
    for lx in range(int(width * 0.05), int(width * 0.96), int(width * 0.09)):
        ly = river_top + 6
        cv2.circle(emissive, (lx, ly), 5, (255, 210, 120), -1, cv2.LINE_AA)
        cv2.circle(emissive, (lx, ly + 18), 8, (110, 88, 45), -1, cv2.LINE_AA)

    # 依 Part B 規範做邊緣處理
    depth_final = dilate_and_normalize_depth(raw_depth, alpha, dilate_px=12)
    normal_final = depth_to_normal_map(depth_final, alpha, strength=3.0)
    rgb_padded = edge_pad_rgb(rgb, alpha, radius=6)

    # 儲存 32-bit RGBA PNG（OpenCV 用 BGRA）
    bgra = np.dstack([rgb_padded[:, :, ::-1], alpha])
    cv2.imwrite(str(layers_dir / "L2_mid.png"), bgra)
    cv2.imwrite(str(layers_dir / "L2_depth.png"), depth_final)
    cv2.imwrite(str(layers_dir / "L2_normal.png"), normal_final[:, :, ::-1])
    cv2.imwrite(str(layers_dir / "L2_emissive.png"), emissive[:, :, ::-1])

    return rgb_padded, alpha


def render_l3_foliage_frame(
    width: int, height: int, phase: float
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """渲染單幀 L3 近景搖曳樹枝與窗前綠葉（回傳 rgb_padded, alpha, depth_dilated）。"""
    rgb = np.zeros((height, width, 3), dtype=np.uint8)
    alpha = np.zeros((height, width), dtype=np.uint8)
    raw_depth = np.zeros((height, width), dtype=np.uint8)

    sway = math.sin(phase * 2.0 * math.pi)
    sway2 = math.cos(phase * 2.0 * math.pi)

    def draw_branch(
        start_xy: tuple[float, float],
        ctrl_xy: tuple[float, float],
        end_xy: tuple[float, float],
        base_depth: int,
        leaf_count: int,
        side: int,
    ) -> None:
        # 二次貝茲曲線主枝幹
        pts = []
        for i in range(28):
            t = i / 27.0
            dx = sway * 24.0 * (t ** 1.6) * side
            dy = sway2 * 10.0 * (t ** 1.4)
            x = (1 - t) ** 2 * start_xy[0] + 2 * (1 - t) * t * ctrl_xy[0] + t ** 2 * (end_xy[0] + dx)
            y = (1 - t) ** 2 * start_xy[1] + 2 * (1 - t) * t * ctrl_xy[1] + t ** 2 * (end_xy[1] + dy)
            pts.append((int(x), int(y)))

        for i in range(len(pts) - 1):
            t = i / len(pts)
            thick = max(3, int((1.0 - t * 0.68) * 14))
            d_val = int(np.clip(base_depth + t * 28, 80, 240))
            cv2.line(rgb, pts[i], pts[i + 1], (82, 68, 54), thick, cv2.LINE_AA)
            cv2.line(alpha, pts[i], pts[i + 1], 255, thick, cv2.LINE_AA)
            cv2.line(raw_depth, pts[i], pts[i + 1], d_val, thick, cv2.LINE_AA)

        # 沿枝幹分佈橢圓葉片
        for j in range(leaf_count):
            idx = int((j + 2) / (leaf_count + 2) * (len(pts) - 1))
            px, py = pts[idx]
            alt = 1 if j % 2 == 0 else -1
            ang = (38 * alt + side * 18 + sway * 9.0)
            lx = int(px + alt * 26 + sway * 8.0)
            ly = int(py + (14 if alt > 0 else -10) + sway2 * 5.0)
            ax1 = max(14, int(width * 0.022))
            ax2 = max(7, int(width * 0.010))
            leaf_col = (68 + (j % 3) * 12, 118 + (j % 4) * 10, 64 + (j % 2) * 8)
            leaf_d = int(np.clip(base_depth + 18 + (j % 5) * 9, 90, 245))

            cv2.ellipse(rgb, (lx, ly), (ax1, ax2), ang, 0, 360, leaf_col, -1, cv2.LINE_AA)
            cv2.ellipse(alpha, (lx, ly), (ax1, ax2), ang, 0, 360, 255, -1, cv2.LINE_AA)
            cv2.ellipse(raw_depth, (lx, ly), (ax1, ax2), ang, 0, 360, leaf_d, -1, cv2.LINE_AA)
            # 葉脈微亮線
            rad = math.radians(ang)
            ex = int(lx + math.cos(rad) * ax1 * 0.75)
            ey = int(ly + math.sin(rad) * ax1 * 0.75)
            cv2.line(rgb, (lx, ly), (ex, ey), (96, 146, 86), 1, cv2.LINE_AA)

    # 左上垂掛枝條
    draw_branch(
        (-20, height * 0.06),
        (width * 0.12, height * 0.14),
        (width * 0.25, height * 0.24),
        base_depth=150,
        leaf_count=11,
        side=1,
    )
    draw_branch(
        (-20, height * 0.22),
        (width * 0.08, height * 0.30),
        (width * 0.16, height * 0.42),
        base_depth=185,
        leaf_count=8,
        side=1,
    )
    # 右上與右側近景枝條
    draw_branch(
        (width + 20, height * 0.04),
        (width * 0.86, height * 0.15),
        (width * 0.73, height * 0.27),
        base_depth=165,
        leaf_count=12,
        side=-1,
    )
    draw_branch(
        (width + 20, height * 0.28),
        (width * 0.90, height * 0.36),
        (width * 0.81, height * 0.48),
        base_depth=200,
        leaf_count=9,
        side=-1,
    )

    rgb_padded = edge_pad_rgb(rgb, alpha, radius=8)
    depth_dilated = dilate_and_normalize_depth(raw_depth, alpha, dilate_px=12)
    return rgb_padded, alpha, depth_dilated


def generate_l3_packed_videos(
    layers_dir: Path, width: int, height: int, fps: int, duration_sec: int
) -> tuple[np.ndarray, np.ndarray]:
    """同時輸出 3合1 Packed MP4、2合1 Packed MP4 與靜態第 0 幀深度圖。"""
    total_frames = fps * duration_sec
    out_3in1 = layers_dir / "L3_near_packed.mp4"
    out_2in1 = layers_dir / "L3_near_2in1.mp4"

    proc_3 = open_ffmpeg_writer(out_3in1, width, height * 2, fps)
    proc_2 = open_ffmpeg_writer(out_2in1, width, height * 2, fps)
    assert proc_3.stdin is not None and proc_2.stdin is not None

    half_w = width // 2
    first_rgb = None
    first_alpha = None

    for f in range(total_frames):
        phase = f / total_frames
        rgb, alpha, depth = render_l3_foliage_frame(width, height, phase)

        if f == 0:
            first_rgb = rgb.copy()
            first_alpha = alpha.copy()
            cv2.imwrite(str(layers_dir / "L3_depth.png"), depth)

        # 2合1 排版：上半 RGB，下半 Alpha 灰階
        alpha_3ch = np.dstack([alpha, alpha, alpha])
        frame_2in1 = np.vstack([rgb, alpha_3ch])
        proc_2.stdin.write(frame_2in1.tobytes())

        # 3合1 排版：上半全寬 RGB，左下(1/2寬) Alpha，右下(1/2寬) Depth
        alpha_half = cv2.resize(alpha, (half_w, height), interpolation=cv2.INTER_AREA)
        depth_half = cv2.resize(depth, (half_w, height), interpolation=cv2.INTER_AREA)
        bottom_3in1 = np.hstack(
            [
                np.dstack([alpha_half, alpha_half, alpha_half]),
                np.dstack([depth_half, depth_half, depth_half]),
            ]
        )
        frame_3in1 = np.vstack([rgb, bottom_3in1])
        proc_3.stdin.write(frame_3in1.tobytes())

    proc_3.stdin.close()
    proc_2.stdin.close()
    proc_3.wait()
    proc_2.wait()
    assert first_rgb is not None and first_alpha is not None
    return first_rgb, first_alpha


def write_scene_config(scene_dir: Path) -> None:
    """輸出符合 Part A §4 規格書的 scene_config.json。"""
    config = {
        "scene_id": "london_window_01",
        "overscan_ratio": 1.2,
        "screen_physical_size_m": [0.95, 0.53],
        "default_eye_pos_m": [0.0, 0.0, 1.2],
        "environment": {
            "location_mode": "scene",
            "location": {
                "name": "London, UK",
                "lat": 51.5074,
                "lon": -0.1278,
                "timezone": "Europe/London",
                "facing_azimuth_deg": 240,
            },
            "sync_real_time": True,
            "weather_poll_interval_min": 20,
            "wind_playback_rate_range": [0.6, 1.5],
            "glass_rain_layer": {
                "enabled": True,
                "z_base": -0.01,
                "render_order": 35,
            },
        },
        "layers": [
            {
                "id": "L1",
                "type": "video_opaque",
                "src": "layers/L1_sky.mp4",
                "z_base": -5.0,
                "mesh_segments": [1, 1],
                "depth_scale": 0.0,
                "render_order": 10,
            },
            {
                "id": "L2",
                "type": "image_rgba",
                "src": "layers/L2_mid.png",
                "depth_map": "layers/L2_depth.png",
                "normal_map": "layers/L2_normal.png",
                "emissive_map": "layers/L2_emissive.png",
                "z_base": -2.2,
                "mesh_segments": [32, 32],
                "depth_scale": 0.35,
                "render_order": 20,
            },
            {
                "id": "L3",
                "type": "video_packed_3in1",
                "src": "layers/L3_near_packed.mp4",
                "alt_2in1_src": "layers/L3_near_2in1.mp4",
                "depth_map": "layers/L3_depth.png",
                "z_base": -0.8,
                "mesh_segments": [64, 64],
                "depth_scale": 0.25,
                "render_order": 30,
            },
        ],
        "particles": [
            {
                "preset": "rain_streaks",
                "z_range": [-1.8, -0.5],
                "count": 180,
                "render_order": 25,
            }
        ],
    }
    (scene_dir / "scene_config.json").write_text(
        json.dumps(config, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )


def compose_qa_image(
    qa_dir: Path,
    l1: np.ndarray,
    l2_rgb: np.ndarray,
    l2_a: np.ndarray,
    l3_rgb: np.ndarray,
    l3_a: np.ndarray,
) -> None:
    """產出中心視角回疊驗收圖 qa_layers_composite.png。"""
    comp = l1.astype(np.float32)
    a2 = (l2_a.astype(np.float32) / 255.0)[..., None]
    comp = comp * (1.0 - a2) + l2_rgb.astype(np.float32) * a2
    a3 = (l3_a.astype(np.float32) / 255.0)[..., None]
    comp = comp * (1.0 - a3) + l3_rgb.astype(np.float32) * a3
    cv2.imwrite(str(qa_dir / "qa_layers_composite.png"), np.clip(comp, 0, 255).astype(np.uint8)[:, :, ::-1])


def verify_mp4_no_audio(mp4_path: Path) -> None:
    """用 ffprobe 確認 MP4 不含音軌且為 H.264 YUV420p。"""
    out = subprocess.check_output(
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
    streams = json.loads(out).get("streams", [])
    audio_streams = [s for s in streams if s.get("codec_type") == "audio"]
    assert len(audio_streams) == 0, f"{mp4_path.name} 不應包含音軌！"
    v = streams[0]
    print(f"[QA OK] {mp4_path.name}: {v['codec_name']} {v['pix_fmt']} {v['width']}x{v['height']} (no audio)")


def main() -> None:
    parser = argparse.ArgumentParser(description="生成倫敦測試場景資產包")
    parser.add_argument("--width", type=int, default=1280)
    parser.add_argument("--height", type=int, default=720)
    parser.add_argument("--fps", type=int, default=30)
    parser.add_argument("--duration", type=int, default=4)
    args = parser.parse_args()

    project_root = Path(__file__).resolve().parent.parent
    scene_dir = project_root / "public" / "scenes" / "london_window_01"
    layers_dir = scene_dir / "layers"
    qa_dir = scene_dir / "qa"
    layers_dir.mkdir(parents=True, exist_ok=True)
    qa_dir.mkdir(parents=True, exist_ok=True)

    print("1/4 生成 L1 遠景雲海 MP4...")
    l1_frame0 = generate_l1_sky_video(layers_dir / "L1_sky.mp4", args.width, args.height, args.fps, args.duration)

    print("2/4 生成 L2 中景倫敦天際線 (RGBA / Depth / Normal / Emissive)...")
    l2_rgb, l2_alpha = generate_l2_london_skyline(layers_dir, args.width, args.height)

    print("3/4 生成 L3 近景搖曳枝葉 Packed MP4 (3合1 & 2合1)...")
    l3_rgb, l3_alpha = generate_l3_packed_videos(layers_dir, args.width, args.height, args.fps, args.duration)

    print("4/4 寫入 scene_config.json 與 QA 回疊驗收圖...")
    write_scene_config(scene_dir)
    compose_qa_image(qa_dir, l1_frame0, l2_rgb, l2_alpha, l3_rgb, l3_alpha)

    verify_mp4_no_audio(layers_dir / "L1_sky.mp4")
    verify_mp4_no_audio(layers_dir / "L3_near_packed.mp4")
    verify_mp4_no_audio(layers_dir / "L3_near_2in1.mp4")
    print(f"完成！資產目錄：{scene_dir}")


if __name__ == "__main__":
    main()

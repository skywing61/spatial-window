"""
將單層 L2 倫敦城市依真實深度拆分為兩層獨立 RGBA 圖層：
  - L2_far（z = -3.4, depth_scale = 0.25）：中遠景天際線、大笨鐘、碎片大廈（前景移除處已 Auto-Inpaint 補全）
  - L2_near（z = -1.35, depth_scale = 0.28）：近景倫敦眼、近岸建築群（真透明 RGBA）

徹底消除單層大 depth_scale 的橡皮布拉伸變形，並以多層大 Z 軸間距拉出強烈的真實遮擋視差。
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import cv2
import numpy as np

from build_scene_package import (
    depth_to_normal_map,
    dilate_and_normalize_depth,
    edge_pad_rgb,
    load_rgb,
    load_rgba_or_chroma,
)


def crush_emissive(em_rgb: np.ndarray, alpha: np.ndarray) -> np.ndarray:
    em_f = em_rgb.astype(np.float32)
    em_max = np.max(em_f, axis=2, keepdims=True)
    em_gate = np.clip((em_max - 58.0) / 52.0, 0.0, 1.0)
    out = np.clip(em_f * em_gate, 0, 255).astype(np.uint8)
    out[alpha < 32] = 0
    return out


def main() -> None:
    parser = argparse.ArgumentParser(description="拆分 L2 為 L2_far (補全背景) 與 L2_near (前景地標 RGBA)")
    parser.add_argument("--overscan", type=Path, required=True)
    parser.add_argument("--far-inpainted", type=Path, required=True)
    parser.add_argument("--l2-chroma", type=Path, required=True)
    parser.add_argument("--l2-depth", type=Path, required=True)
    parser.add_argument("--l2-emissive", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--split-threshold", type=int, default=112, help="前/遠景深度切分閾值 (0..255)")
    parser.add_argument("--width", type=int, default=1920)
    parser.add_argument("--height", type=int, default=1080)
    args = parser.parse_args()

    size = (args.width, args.height)
    layers_dir = args.out_dir / "layers"
    layers_dir.mkdir(parents=True, exist_ok=True)

    overscan_rgb = load_rgb(args.overscan, size)
    far_rgb_raw = load_rgb(args.far_inpainted, size)
    _, sky_fg_alpha = load_rgba_or_chroma(args.l2_chroma, size, source_rgb=overscan_rgb)
    raw_depth = cv2.cvtColor(load_rgb(args.l2_depth, size), cv2.COLOR_RGB2GRAY)
    emissive_raw = load_rgb(args.l2_emissive, size)

    # 1. 依深度閾值建立 L2_near 前景遮罩（倫敦眼 + 近岸建築），並排除天空
    near_bin = ((raw_depth >= args.split_threshold) & (sky_fg_alpha > 127)).astype(np.uint8) * 255
    # 清除細小孤立噪點並平滑輪廓，保留倫敦眼細長輪輻
    kernel_open = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    near_clean = cv2.morphologyEx(near_bin, cv2.MORPH_OPEN, kernel_open)
    near_alpha = cv2.GaussianBlur(near_clean, (5, 5), 1.1)
    near_alpha = np.minimum(near_alpha, sky_fg_alpha)

    # 2. 產出 L2_near 資產（RGBA + 局部正規化 Depth + Normal + Emissive）
    near_rgb_pad = edge_pad_rgb(overscan_rgb, near_alpha, radius=8)
    near_depth = dilate_and_normalize_depth(raw_depth, near_alpha, dilate_px=12)
    near_normal = depth_to_normal_map(near_depth, near_alpha, strength=2.6)
    near_emissive = crush_emissive(emissive_raw, near_alpha)

    cv2.imwrite(str(layers_dir / "L2_near.png"), np.dstack([near_rgb_pad[:, :, ::-1], near_alpha]))
    cv2.imwrite(str(layers_dir / "L2_near_depth.png"), near_depth)
    cv2.imwrite(str(layers_dir / "L2_near_normal.png"), near_normal[:, :, ::-1])
    cv2.imwrite(str(layers_dir / "L2_near_emissive.png"), near_emissive[:, :, ::-1])

    # 3. 產出 L2_far 資產（背景補全區域使用 far_inpainted，其餘未遮擋區域保留 100% 原圖像素以零位移對齊）
    inpaint_blend = cv2.dilate((near_alpha > 20).astype(np.uint8) * 255, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (17, 17)))
    inpaint_blend_f = (cv2.GaussianBlur(inpaint_blend, (21, 21), 6.0).astype(np.float32) / 255.0)[..., None]
    far_composite_rgb = np.clip(
        overscan_rgb.astype(np.float32) * (1.0 - inpaint_blend_f)
        + far_rgb_raw.astype(np.float32) * inpaint_blend_f,
        0,
        255,
    ).astype(np.uint8)
    far_rgb_pad = edge_pad_rgb(far_composite_rgb, sky_fg_alpha, radius=8)

    # L2_far 深度圖：被前景遮住的區域用中遠景平緩深度取代，避免殘留前景凸起
    far_raw_depth = np.minimum(raw_depth, args.split_threshold - 10)
    far_depth = dilate_and_normalize_depth(far_raw_depth, sky_fg_alpha, dilate_px=12)
    far_normal = depth_to_normal_map(far_depth, sky_fg_alpha, strength=2.4)
    # 遠景自發光扣除前景獨有發光（倫敦眼等），避免雙重疊影
    far_em_mask = (near_alpha < 64).astype(np.uint8) * 255
    far_em_alpha = np.minimum(sky_fg_alpha, far_em_mask)
    far_emissive = crush_emissive(emissive_raw, far_em_alpha)

    cv2.imwrite(str(layers_dir / "L2_far.png"), np.dstack([far_rgb_pad[:, :, ::-1], sky_fg_alpha]))
    cv2.imwrite(str(layers_dir / "L2_far_depth.png"), far_depth)
    cv2.imwrite(str(layers_dir / "L2_far_normal.png"), far_normal[:, :, ::-1])
    cv2.imwrite(str(layers_dir / "L2_far_emissive.png"), far_emissive[:, :, ::-1])

    # 4. 更新 scene_config.json 為 4 層獨立低拉伸＋高分層視差配置
    cfg_path = args.out_dir / "scene_config.json"
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    cfg["overscan_ratio"] = 1.25
    cfg["default_eye_pos_m"] = [0.0, 0.0, 0.95]
    cfg["layers"] = [
        {
            "id": "L1",
            "type": "video_opaque",
            "src": "layers/L1_sky.mp4",
            "z_base": -6.5,
            "mesh_segments": [1, 1],
            "depth_scale": 0.0,
            "render_order": 10,
        },
        {
            "id": "L2_far",
            "type": "image_rgba",
            "src": "layers/L2_far.png",
            "depth_map": "layers/L2_far_depth.png",
            "normal_map": "layers/L2_far_normal.png",
            "emissive_map": "layers/L2_far_emissive.png",
            "z_base": -3.4,
            "mesh_segments": [48, 32],
            "depth_scale": 0.25,
            "render_order": 18,
        },
        {
            "id": "L2_near",
            "type": "image_rgba",
            "src": "layers/L2_near.png",
            "depth_map": "layers/L2_near_depth.png",
            "normal_map": "layers/L2_near_normal.png",
            "emissive_map": "layers/L2_near_emissive.png",
            "z_base": -1.35,
            "mesh_segments": [64, 48],
            "depth_scale": 0.28,
            "render_order": 22,
        },
        {
            "id": "L3",
            "type": "video_packed_3in1",
            "src": "layers/L3_near_packed.mp4",
            "alt_2in1_src": "layers/L3_near_2in1.mp4",
            "depth_map": "layers/L3_depth.png",
            "z_base": -0.38,
            "mesh_segments": [64, 64],
            "depth_scale": 0.12,
            "render_order": 30,
        },
    ]
    cfg_path.write_text(json.dumps(cfg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"完成 4 層拆分！L2_near 前景像素比例：{np.mean(near_alpha > 127) * 100:.1f}%")


if __name__ == "__main__":
    main()

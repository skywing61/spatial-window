"""
為原生 RGBA 透明近景圖層（如 L3.png、L4.png）使用本機 CUDA Depth-Anything-V2
產生無邊緣斷崖、2px 淨化外擴之 8-bit 灰階深度圖，供 image_plane 射線對齊細分 Mesh 使用。
"""

from __future__ import annotations

import argparse
from pathlib import Path

import cv2
import numpy as np

from build_scene_package import check_depth_edge_cliff, dilate_and_normalize_depth
from estimate_depth_v2 import estimate_foreground_depth_u8


def generate_depth_for_rgba(rgba_path: Path, out_path: Path, dilate_px: int = 14) -> None:
    img = cv2.imread(str(rgba_path), cv2.IMREAD_UNCHANGED)
    if img is None or img.ndim != 3 or img.shape[2] != 4:
        raise ValueError(f"輸入必須為 4 通道 RGBA PNG：{rgba_path}")

    rgb = cv2.cvtColor(img[:, :, :3], cv2.COLOR_BGR2RGB)
    alpha = img[:, :, 3]

    raw_depth = estimate_foreground_depth_u8(rgb, alpha)
    clean_depth = dilate_and_normalize_depth(raw_depth, alpha, dilate_px=dilate_px)
    # 額外做一次溫和雙邊濾波，讓曲面更圓潤不鋸齒、同時保留葉片前後落差
    smooth_depth = cv2.bilateralFilter(clean_depth, d=9, sigmaColor=24, sigmaSpace=12)

    cv2.imwrite(str(out_path), smooth_depth)
    qa = check_depth_edge_cliff(smooth_depth, alpha, margin_px=8)
    print(f"[Depth OK] {rgba_path.name} -> {out_path.name} | QA: {qa}")


def main() -> None:
    parser = argparse.ArgumentParser(description="為 RGBA 近景圖層產出深度圖")
    parser.add_argument("inputs", nargs="+", type=Path, help="RGBA PNG 路徑清單（例如 L3.png L4.png）")
    parser.add_argument("--dilate", type=int, default=14)
    args = parser.parse_args()

    for p in args.inputs:
        out = p.with_name(f"{p.stem}_depth.png")
        generate_depth_for_rgba(p, out, dilate_px=args.dilate)


if __name__ == "__main__":
    main()

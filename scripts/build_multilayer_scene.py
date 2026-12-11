"""
將符合 Master Prompt 規範的 4 圖素材（01_overscan + L2_far_inpainted + L2_near_chroma + 可選 L2_emissive_raw）
打包為零拉伸、高分層遮擋視差的標準 4 層 scene_package。
"""

from __future__ import annotations

import argparse
import json
import shutil
from pathlib import Path

import cv2
import numpy as np

from build_scene_package import (
    check_depth_edge_cliff,
    check_video_qa,
    depth_to_normal_map,
    dilate_and_normalize_depth,
    edge_pad_rgb,
    encode_l1_sky_loop,
    encode_l3_foliage_packed,
    load_rgb,
    load_rgba_or_chroma,
)
from estimate_depth_v2 import estimate_depth_u8, estimate_foreground_depth_u8


def extract_horizon_sky_mask(far_rgb: np.ndarray) -> tuple[np.ndarray, int]:
    """
    對平視角遠山海灣圖（L2_far_inpainted）精準定位山脊/海平線：
    利用天空與遠山/海平線交界處的最大垂直負梯度（由亮天空驟降為暗山脈/海面）
    並搭配飽和度差，徹底免疫上方平緩雲層的色溫變化。
    """
    h, w, _ = far_rgb.shape
    blur = cv2.GaussianBlur(far_rgb, (9, 9), 2.0).astype(np.float32)
    luma = 0.299 * blur[:, :, 0] + 0.587 * blur[:, :, 1] + 0.114 * blur[:, :, 2]
    # 垂直負梯度（正值代表「上方亮、下方暗」，正是山脊與海平線的明確邊緣）
    neg_grad_y = -cv2.Sobel(luma, cv2.CV_32F, 0, 1, ksize=5)

    search_top = int(h * 0.47)
    search_bot = int(h * 0.59)
    horizon_y = np.full(w, int(h * 0.578), dtype=np.float32)

    for x in range(w):
        col_g = neg_grad_y[search_top:search_bot, x]
        peak_idx = int(np.argmax(col_g))
        cand_y = search_top + peak_idx
        # 需同時滿足：強邊緣梯度，且邊緣下方確實進入較暗的山脈/海面（排除淡亮雲帶）
        if col_g[peak_idx] > 28.0 and luma[min(h - 1, cand_y + 10), x] < 182.0:
            horizon_y[x] = cand_y

    # 中值濾波消除零星建築高塔或海浪雜點，再柔和 Gaussian 平滑
    hy_rel = np.clip(horizon_y - search_top, 0, 255).astype(np.uint8)
    hy_med = cv2.medianBlur(hy_rel.reshape(1, -1), 71).astype(np.float32)[0] + search_top
    horizon_y = cv2.GaussianBlur(hy_med[None, :], (61, 1), 14.0)[0]
    median_hy = int(np.median(horizon_y))

    yy = np.arange(h, dtype=np.float32)[:, None]
    alpha_f = np.clip((yy - (horizon_y[None, :] - 6.0)) / 14.0, 0.0, 1.0)
    alpha_f[int(h * 0.595) :, :] = 1.0
    return np.clip(alpha_f * 255.0, 0, 255).astype(np.uint8), median_hy


def build_smooth_far_depth(h: int, w: int, horizon_y: int) -> np.ndarray:
    """為 L2_far（遠山＋開闊海面）產生極平滑的溫和縱深梯度（遠山暗、近海略亮），零拉伸。"""
    yy = np.arange(h, dtype=np.float32)
    t = np.clip((yy - horizon_y) / max(1.0, (h - horizon_y)), 0.0, 1.0)
    # 遠山區約 95，愈往畫面底端海面漸增至 165
    d_col = 95.0 + (t ** 1.15) * 70.0
    return np.repeat(d_col[:, None], w, axis=1).astype(np.uint8)


def build_smooth_near_depth(alpha: np.ndarray) -> np.ndarray:
    """依 L2_near 前景物體距離變換（Distance Transform）產出溫和自然的立體曲面深度。"""
    fg = (alpha > 127).astype(np.uint8)
    dist = cv2.distanceTransform(fg, cv2.DIST_L2, 5)
    max_d = float(np.max(dist)) + 1e-6
    # 物體中心略凸、邊緣平緩過渡，並略帶由上到下的微近傾
    h, w = alpha.shape
    yy = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None]
    raw = np.clip(110.0 + (dist / max_d) * 55.0 + yy * 30.0, 40, 235).astype(np.uint8)
    return dilate_and_normalize_depth(raw, alpha, dilate_px=12)


def main() -> None:
    parser = argparse.ArgumentParser(description="打包 4 層平視角高視差場景包")
    parser.add_argument("--raw-dir", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--scene-id", default="coastal_castle_01")
    parser.add_argument("--location-name", default="Nice, France")
    parser.add_argument("--lat", type=float, default=43.6961)
    parser.add_argument("--lon", type=float, default=7.2718)
    parser.add_argument("--timezone", default="Europe/Paris")
    parser.add_argument("--facing-azimuth", type=float, default=215.0)
    parser.add_argument("--reuse-l3-from", type=Path, default=None, help="沿用既有驗證通過的 L3 枝葉資產目錄")
    parser.add_argument("--l3-chroma", type=Path, default=None, help="從 L3 洋紅去背圖以 Depth-Anything-V2 重建真實深度並打包 L3")
    parser.add_argument("--width", type=int, default=1920)
    parser.add_argument("--height", type=int, default=1080)
    parser.add_argument("--fps", type=int, default=30)
    parser.add_argument("--duration", type=int, default=4)
    parser.add_argument("--skip-video", action="store_true", help="跳過重複編碼 L1_sky.mp4（加速靜態層微調）")
    parser.add_argument("--use-external-depth", action="store_true", help="改用資料夾內的 L2_depth_raw.*（預設使用本機 Depth-Anything-V2 對各層獨立計算）")
    args = parser.parse_args()

    size = (args.width, args.height)
    layers_dir = args.out_dir / "layers"
    qa_dir = args.out_dir / "qa"
    layers_dir.mkdir(parents=True, exist_ok=True)
    qa_dir.mkdir(parents=True, exist_ok=True)

    def find_img(stem: str) -> Path:
        for ext in (".png", ".jpeg", ".jpg", ".webp"):
            p = args.raw_dir / f"{stem}{ext}"
            if p.exists():
                return p
        raise FileNotFoundError(f"在 {args.raw_dir} 找不到 {stem}.*")

    def find_optional_img(stem: str) -> Path | None:
        for ext in (".png", ".jpeg", ".jpg", ".webp"):
            p = args.raw_dir / f"{stem}{ext}"
            if p.exists():
                return p
        return None

    overscan_rgb = load_rgb(find_img("01_overscan"), size)
    far_inpainted_path = find_optional_img("L2_far_inpainted")
    l2_far_chroma_path = find_optional_img("L2_far_sky_chroma")
    if far_inpainted_path is None and l2_far_chroma_path is None:
        raise FileNotFoundError(f"在 {args.raw_dir} 找不到 L2_far_inpainted.* 或 L2_far_sky_chroma.*")
    far_rgb = load_rgb(far_inpainted_path, size) if far_inpainted_path is not None else None
    near_chroma_path = find_img("L2_near_chroma")
    emissive_path = find_optional_img("L2_emissive_raw")
    l1_sky_path = find_optional_img("L1_sky")
    l2_depth_raw_path = find_optional_img("L2_depth_raw")

    print("[1/5] 處理 L2_near（古堡＋鐘樓＋樹冠 RGBA + 獨立深度）...")
    near_rgb, near_alpha = load_rgba_or_chroma(near_chroma_path, size, source_rgb=overscan_rgb)
    near_rgb_pad = edge_pad_rgb(near_rgb, near_alpha, radius=8)
    if args.use_external_depth and l2_depth_raw_path is not None:
        print(f"  -> 使用外部深度圖：{l2_depth_raw_path.name}")
        near_raw_depth = cv2.cvtColor(load_rgb(l2_depth_raw_path, size), cv2.COLOR_RGB2GRAY)
    else:
        print("  -> 使用本機 CUDA Depth-Anything-V2 計算 L2_near 獨立深度")
        near_raw_depth = estimate_foreground_depth_u8(near_rgb_pad, near_alpha)

    near_depth = dilate_and_normalize_depth(near_raw_depth, near_alpha, dilate_px=12)
    near_normal = depth_to_normal_map(near_depth, near_alpha, strength=2.4)

    print("[2/5] 處理 L2_far（無前景干擾之遠山海灣 + 獨立 Depth-Anything-V2 深度）...")
    if l2_far_chroma_path is not None:
        print(f"  -> 使用天空洋紅去背圖：{l2_far_chroma_path.name}")
        far_rgb_clean, far_alpha = load_rgba_or_chroma(l2_far_chroma_path, size, source_rgb=far_rgb)
        far_rgb = far_rgb_clean
        sky_rows = np.where(np.mean(far_alpha > 127, axis=1) < 0.08)[0]
        horizon_y = int(sky_rows[-1]) if len(sky_rows) > 0 else int(args.height * 0.52)
    elif l2_depth_raw_path is not None:
        master_depth = cv2.cvtColor(load_rgb(l2_depth_raw_path, size), cv2.COLOR_RGB2GRAY)
        raw_land_sea = (master_depth > 4) & (near_alpha < 32)
        h_img, w_img = master_depth.shape
        hy_arr = np.full(w_img, -1, dtype=np.float32)
        for x in range(w_img):
            ys = np.where(raw_land_sea[:, x])[0]
            if len(ys) > 0:
                hy_arr[x] = float(ys[0])
        valid_x = np.where(hy_arr >= 0)[0]
        invalid_x = np.where(hy_arr < 0)[0]
        if len(valid_x) > 0 and len(invalid_x) > 0:
            hy_arr[invalid_x] = np.interp(invalid_x, valid_x, hy_arr[valid_x])
        hy_u8 = np.clip(hy_arr - 350, 0, 255).astype(np.uint8)
        hy_med = cv2.medianBlur(hy_u8.reshape(1, -1), 15).astype(np.float32)[0] + 350
        hy_smooth = cv2.GaussianBlur(hy_med[None, :], (9, 1), 2.0)[0]
        horizon_y = int(np.median(hy_smooth))
        yy = np.arange(h_img, dtype=np.float32)[:, None]
        far_alpha = np.clip((yy - (hy_smooth[None, :] - 4.0)) / 8.0, 0.0, 1.0)
        far_alpha = np.clip(far_alpha * 255.0, 0, 255).astype(np.uint8)
    else:
        assert far_rgb is not None
        far_alpha, horizon_y = extract_horizon_sky_mask(far_rgb)

    assert far_rgb is not None
    far_rgb_pad = edge_pad_rgb(far_rgb, far_alpha, radius=8)
    # 永遠對「已去除前景與洋紅天空」的純淨 L2_far 單獨推論深度（把天空區先填柔和亮灰，避免洋紅干擾模型）
    a_far_f = (far_alpha.astype(np.float32) / 255.0)[..., None]
    far_for_depth = np.clip(
        far_rgb_pad.astype(np.float32) * a_far_f + 220.0 * (1.0 - a_far_f), 0, 255
    ).astype(np.uint8)
    print("  -> 使用本機 CUDA Depth-Anything-V2 計算 L2_far 獨立深度（零前景污染）")
    far_depth_raw = estimate_depth_u8(far_for_depth)

    far_depth = dilate_and_normalize_depth(far_depth_raw, far_alpha, dilate_px=12)
    far_normal = depth_to_normal_map(far_depth, far_alpha, strength=2.0)

    # 拆分夜間自發光到 L2_near（鐘樓）與 L2_far（遠岸城市燈火）
    if emissive_path is not None:
        em_raw = load_rgb(emissive_path, size)
        em_f = em_raw.astype(np.float32)
        em_gate = np.clip((np.max(em_f, axis=2, keepdims=True) - 24.0) / 36.0, 0.0, 1.0)
        em_clean = np.clip(em_f * em_gate, 0, 255).astype(np.uint8)

        near_em = em_clean.copy()
        near_em[near_alpha < 32] = 0
        far_em = em_clean.copy()
        far_em[(far_alpha < 32) | (near_alpha > 96)] = 0
    else:
        near_em = np.zeros_like(overscan_rgb)
        far_em = np.zeros_like(overscan_rgb)

    cv2.imwrite(str(layers_dir / "L2_near.png"), np.dstack([near_rgb_pad[:, :, ::-1], near_alpha]))
    cv2.imwrite(str(layers_dir / "L2_near_depth.png"), near_depth)
    cv2.imwrite(str(layers_dir / "L2_near_normal.png"), near_normal[:, :, ::-1])
    cv2.imwrite(str(layers_dir / "L2_near_emissive.png"), near_em[:, :, ::-1])

    cv2.imwrite(str(layers_dir / "L2_far.png"), np.dstack([far_rgb_pad[:, :, ::-1], far_alpha]))
    cv2.imwrite(str(layers_dir / "L2_far_depth.png"), far_depth)
    cv2.imwrite(str(layers_dir / "L2_far_normal.png"), far_normal[:, :, ::-1])
    cv2.imwrite(str(layers_dir / "L2_far_emissive.png"), far_em[:, :, ::-1])

    print("[3/5] 抽取並編碼 L1 真實流動雲海 MP4...")
    if args.skip_video and (layers_dir / "L1_sky.mp4").exists():
        cap = cv2.VideoCapture(str(layers_dir / "L1_sky.mp4"))
        _, f0 = cap.read()
        cap.release()
        l1_frame0 = cv2.cvtColor(f0, cv2.COLOR_BGR2RGB)
    else:
        if l1_sky_path is not None:
            print(f"  -> 使用專屬天空雲海圖：{l1_sky_path.name}")
            sky_full = load_rgb(l1_sky_path, size)
        else:
            sky_strip = far_rgb[: max(int(args.height * 0.36), horizon_y - 20), :, :]
            sky_full = cv2.resize(sky_strip, size, interpolation=cv2.INTER_CUBIC)
        # 正確的水平無縫融合：在右端 blend_w 內由原右端平滑過渡到左端，使捲動零接縫
        blend_w = args.width // 6
        ramp = np.linspace(0.0, 1.0, blend_w, dtype=np.float32)[None, :, None]
        sky_full[:, args.width - blend_w :, :] = np.clip(
            sky_full[:, args.width - blend_w :, :].astype(np.float32) * (1.0 - ramp)
            + sky_full[:, :blend_w, :].astype(np.float32) * ramp,
            0,
            255,
        ).astype(np.uint8)
        l1_frame0 = encode_l1_sky_loop(sky_full, layers_dir / "L1_sky.mp4", args.fps, args.duration)

    print("[4/5] 準備 L3 近景搖曳枝葉 Packed MP4...")
    if args.l3_chroma is not None and args.l3_chroma.exists():
        l3_rgb, l3_alpha = load_rgba_or_chroma(args.l3_chroma, size, source_rgb=None)
        l3_rgb_pad = edge_pad_rgb(l3_rgb, l3_alpha, radius=8)
        l3_raw_depth = estimate_foreground_depth_u8(l3_rgb_pad, l3_alpha)
        l3_depth = dilate_and_normalize_depth(l3_raw_depth, l3_alpha, dilate_px=12)
        encode_l3_foliage_packed(l3_rgb_pad, l3_alpha, l3_depth, layers_dir, args.fps, args.duration)
    elif args.reuse_l3_from is not None and (args.reuse_l3_from / "L3_near_packed.mp4").exists():
        for fname in ("L3_near_packed.mp4", "L3_near_2in1.mp4", "L3_depth.png"):
            src = args.reuse_l3_from / fname
            dst = layers_dir / fname
            if src.resolve() != dst.resolve():
                shutil.copy2(src, dst)
    else:
        raise FileNotFoundError("請指定 --l3-chroma 或 --reuse-l3-from")

    # 寫入 4 層高分層視差 scene_config.json
    config = {
        "scene_id": args.scene_id,
        "overscan_ratio": 1.25,
        "screen_physical_size_m": [0.95, 0.53],
        "default_eye_pos_m": [0.0, 0.0, 0.95],
        "environment": {
            "location_mode": "scene",
            "location": {
                "name": args.location_name,
                "lat": args.lat,
                "lon": args.lon,
                "timezone": args.timezone,
                "facing_azimuth_deg": args.facing_azimuth,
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
                "z_base": -7.5,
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
                "z_base": -3.8,
                "mesh_segments": [32, 24],
                "depth_scale": 0.22,
                "render_order": 18,
            },
            {
                "id": "L2_near",
                "type": "image_rgba",
                "src": "layers/L2_near.png",
                "depth_map": "layers/L2_near_depth.png",
                "normal_map": "layers/L2_near_normal.png",
                "emissive_map": "layers/L2_near_emissive.png",
                "z_base": -1.15,
                "mesh_segments": [48, 32],
                "depth_scale": 0.18,
                "render_order": 22,
            },
            {
                "id": "L3",
                "type": "video_packed_3in1",
                "src": "layers/L3_near_packed.mp4",
                "alt_2in1_src": "layers/L3_near_2in1.mp4",
                "depth_map": "layers/L3_depth.png",
                "z_base": -0.35,
                "mesh_segments": [64, 64],
                "depth_scale": 0.10,
                "render_order": 30,
            },
        ],
        "particles": [
            {
                "preset": "rain_streaks",
                "z_range": [-1.8, -0.22],
                "count": 200,
                "render_order": 25,
            }
        ],
    }
    (args.out_dir / "scene_config.json").write_text(
        json.dumps(config, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )

    print("[5/5] 產出 QA 回疊圖並執行自動檢核...")
    comp = l1_frame0.astype(np.float32)
    af = (far_alpha.astype(np.float32) / 255.0)[..., None]
    comp = comp * (1.0 - af) + far_rgb_pad.astype(np.float32) * af
    an = (near_alpha.astype(np.float32) / 255.0)[..., None]
    comp = comp * (1.0 - an) + near_rgb_pad.astype(np.float32) * an
    cv2.imwrite(
        str(qa_dir / "qa_layers_composite.png"),
        np.clip(comp, 0, 255).astype(np.uint8)[:, :, ::-1],
    )

    fg_near = near_alpha > 200
    near_mae = float(np.mean(np.abs(comp[fg_near] - overscan_rgb.astype(np.float32)[fg_near])))

    qa_report = {
        "scene_id": args.scene_id,
        "horizon_y_px": horizon_y,
        "near_fg_coverage_pct": round(float(np.mean(near_alpha > 127) * 100.0), 2),
        "composite_near_mae": round(near_mae, 3),
        "depth_edge_l2_far": check_depth_edge_cliff(far_depth, far_alpha, margin_px=8),
        "depth_edge_l2_near": check_depth_edge_cliff(near_depth, near_alpha, margin_px=8),
        "videos": [
            check_video_qa(layers_dir / "L1_sky.mp4"),
            check_video_qa(layers_dir / "L3_near_packed.mp4"),
        ],
    }
    qa_report["all_passed"] = (
        near_mae < 3.0
        and qa_report["depth_edge_l2_far"]["passed"]
        and qa_report["depth_edge_l2_near"]["passed"]
        and all(v["passed"] for v in qa_report["videos"])
    )
    (qa_dir / "qa_report.json").write_text(
        json.dumps(qa_report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    print(json.dumps(qa_report, indent=2, ensure_ascii=False))
    if not qa_report["all_passed"]:
        raise SystemExit("QA 檢核未全數通過！")


if __name__ == "__main__":
    main()

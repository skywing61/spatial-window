"""
依 .agents/rules/spatial-scene-pipeline.md 標準，從 22% 外擴母圖 Ali_overscan_22.png
重新產出完整 5 層 4K WebP + 法線圖 + 無炫光黃昏/月夜重打光貼圖。
"""

from __future__ import annotations

import argparse
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from generate_time_variants import (
    call_banana3,
    edge_pad_rgb_by_alpha,
    load_api_key,
    make_clean_opaque_input,
    postprocess_variant,
)

PROJECT_ROOT = Path(__file__).resolve().parent.parent
MASTER_IMG = PROJECT_ROOT / "raw_assets" / "Ali_overscan_22.png"
WORK_DIR = PROJECT_ROOT / "raw_assets" / "alishan_overscan_work"
OUT_DIR = PROJECT_ROOT / "public" / "scenes" / "alishan_cypress_01" / "layers"


def resize_and_edge_pad_rgba(
    raw_png: Path,
    target_size: tuple[int, int],
    out_webp: Path,
    *,
    protect_bottom_ratio: float | None = None,
    feather_upper_sigma: float = 0.0,
) -> None:
    bgra = cv2.imread(str(raw_png), cv2.IMREAD_UNCHANGED)
    if bgra is None or bgra.ndim != 3 or bgra.shape[2] != 4:
        raise RuntimeError(f"{raw_png.name} 不是有效的 4 通道 RGBA")
    if (bgra.shape[1], bgra.shape[0]) != target_size:
        bgra = cv2.resize(bgra, target_size, interpolation=cv2.INTER_LANCZOS4)

    bgr = bgra[:, :, :3]
    alpha = bgra[:, :, 3]

    if protect_bottom_ratio is not None:
        h = alpha.shape[0]
        alpha[int(h * protect_bottom_ratio) :, :] = 255

    # Edge Padding 消除暗邊/白邊滲色
    padded_bgr = edge_pad_rgb_by_alpha(bgr, alpha, radius=16)

    if feather_upper_sigma > 0.0:
        a_f = alpha.astype(np.float32) / 255.0
        eroded = cv2.erode(a_f, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)), iterations=1)
        soft = cv2.GaussianBlur(eroded, (0, 0), sigmaX=feather_upper_sigma, sigmaY=feather_upper_sigma)
        edge_band = cv2.dilate((a_f < 0.98).astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15))) > 0
        a_f = np.where(edge_band, np.minimum(a_f, soft), a_f)
        alpha = np.clip(a_f * 255.0, 0, 255).astype(np.uint8)

    rgba = cv2.cvtColor(padded_bgr, cv2.COLOR_BGR2RGB)
    final_rgba = np.dstack([rgba, alpha])
    out_webp.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(final_rgba, "RGBA").save(out_webp, "WEBP", quality=92, method=4)
    kb = out_webp.stat().st_size // 1024
    trans_pct = float(np.mean(alpha < 10) * 100)
    print(f"[Saved RGBA WebP] {out_webp.name}: {target_size[0]}x{target_size[1]}, {kb} KB, transparent={trans_pct:.1f}%")


def save_normal_webp(raw_png: Path, target_size: tuple[int, int], out_webp: Path) -> None:
    im = Image.open(raw_png).convert("RGB")
    if im.size != target_size:
        im = im.resize(target_size, Image.Resampling.LANCZOS)
    im.save(out_webp, "WEBP", quality=92, method=4)
    print(f"[Saved Normal WebP] {out_webp.name}: {target_size[0]}x{target_size[1]}, {out_webp.stat().st_size // 1024} KB")


def stage_split_and_normals(api_key: str) -> None:
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    # 準備一張 2560x1440 的高品質輸入母圖給 API，傳輸快且細節極銳利
    master_2k = WORK_DIR / "master_2k.jpg"
    im_m = Image.open(MASTER_IMG).convert("RGB")
    if im_m.width > 2560:
        im_m = im_m.resize((2560, 1440), Image.Resampling.LANCZOS)
    im_m.save(master_2k, quality=96)

    split_specs = [
        (
            "L1",
            "2K",
            (2720, 1530),
            0.66,
            1.2,
            "Extract ONLY the far distant misty Alishan mountain ranges and the white sea of clouds filling the lower valley. "
            "COMPLETELY REMOVE the sky above the distant mountain ridges and make the sky area 100% true transparent RGBA (alpha = 0) with clean soft mountain silhouettes and zero white fringe. "
            "COMPLETELY REMOVE all three foreground cypress trunks, all midground green forest trees, all tree ferns, and the foreground mossy ground; cleanly inpaint the valley sea of clouds seamlessly across the lower 60% of the frame. "
            "Keep 100% pixel-perfect alignment with the input photograph.",
        ),
        (
            "L2",
            "2K",
            (2720, 1530),
            None,
            2.6,
            "Extract ONLY the midground lush green mountain forest canopy, hillside trees, and continuous green forest/mossy slopes extending ALL THE WAY down to the bottom edge of the frame onto a true transparent RGBA background. "
            "COMPLETELY REMOVE the sky, the far distant blue-gray mountain ridges, the white valley clouds behind the midground canopy, ALL three large vertical foreground cypress tree trunks, and the bottom-left and top-right foreground tree ferns. "
            "Cleanly inpaint the green forest foliage behind where the three cypress trunks and ferns were removed so there are NO gaps or holes. "
            "Keep 100% pixel-perfect alignment with the input photograph.",
        ),
        (
            "L3",
            "4K",
            (3840, 2160),
            None,
            0.0,
            "Extract ONLY the LEFT-MOST vertical cypress tree trunk (around x=28%) AND the RIGHT-MOST vertical cypress tree trunk (around x=73%), including their mossy bark, attached small epiphytes, and flared roots grounded continuously down to the bottom edge, onto a 100% true transparent RGBA background. "
            "COMPLETELY REMOVE the center-right hero cypress trunk (around x=58%), all bottom-left and top-right tree ferns, all midground forest, distant mountains, clouds, and sky. "
            "Keep 100% pixel-perfect alignment with the input photograph.",
        ),
        (
            "L4",
            "4K",
            (3840, 2160),
            None,
            0.0,
            "Extract ONLY the single large CENTER-RIGHT hero cypress tree trunk (around x=58%), including its upper branches/foliage, mossy bark, tiny ferns growing directly on the trunk, and its flared base roots grounded down to the bottom edge, onto a 100% true transparent RGBA background. "
            "COMPLETELY REMOVE the left cypress trunk, the right cypress trunk, the bottom-left and top-right giant tree ferns, all midground forest, distant mountains, clouds, and sky. "
            "Keep 100% pixel-perfect alignment with the input photograph.",
        ),
        (
            "L5",
            "4K",
            (3840, 2160),
            None,
            0.0,
            "Extract ONLY the extreme foreground giant tree fern fronds in the bottom-left corner, the large hanging tree fern crown & fronds in the top-right corner, and the immediate foreground mossy grass/ferns along the very bottom edge, onto a 100% true transparent RGBA background. "
            "COMPLETELY REMOVE all three vertical cypress tree trunks, all midground forest trees, distant mountains, clouds, and sky. "
            "Keep 100% pixel-perfect alignment with the input photograph.",
        ),
    ]

    with ThreadPoolExecutor(max_workers=3) as pool:
        futs = {}
        for lid, img_sz, tgt_sz, prot_bot, feather, prompt in split_specs:
            raw_out = WORK_DIR / f"{lid}_raw.png"
            fut = pool.submit(
                call_banana3,
                api_key,
                master_2k,
                prompt,
                raw_out,
                transparent=True,
                image_size=img_sz,
            )
            futs[fut] = (lid, raw_out, tgt_sz, prot_bot, feather)

        for fut in as_completed(futs):
            lid, raw_out, tgt_sz, prot_bot, feather = futs[fut]
            fut.result()
            resize_and_edge_pad_rgba(
                raw_out,
                tgt_sz,
                OUT_DIR / f"{lid}.webp",
                protect_bottom_ratio=prot_bot,
                feather_upper_sigma=feather,
            )

    # 同步生成 L3, L4, L5 法線圖（3 併發一次完成）
    normal_specs = [
        ("L3", "the two side cypress tree trunks"),
        ("L4", "the single foreground hero cypress tree trunk"),
        ("L5", "the foreground tree fern fronds"),
    ]
    with ThreadPoolExecutor(max_workers=3) as pool:
        nfuts = {}
        for lid, desc in normal_specs:
            inp_jpg = WORK_DIR / f"{lid}_normal_in.jpg"
            make_clean_opaque_input(OUT_DIR / f"{lid}.webp", inp_jpg)
            raw_n = WORK_DIR / f"{lid}_normal_raw.png"
            nprompt = (
                f"Generate a pixel-aligned OpenGL tangent-space normal map matching the exact 3D cylindrical bark and leaf surface geometry of {desc}. "
                "Flat surfaces facing the camera and ALL background areas must be exact neutral violet-blue RGB(128,128,255). "
                "Left-facing bark surfaces slightly cyan-purple, right-facing surfaces slightly pink-red, upward surfaces slightly green. "
                "Zero lighting, zero shadows, zero albedo texture bleeding. 100% pixel-aligned with input."
            )
            fut = pool.submit(
                call_banana3,
                api_key,
                inp_jpg,
                nprompt,
                raw_n,
                transparent=False,
                image_size="2K",
            )
            nfuts[fut] = (lid, raw_n)

        for fut in as_completed(nfuts):
            lid, raw_n = nfuts[fut]
            fut.result()
            save_normal_webp(raw_n, (1920, 1080), OUT_DIR / f"{lid}_normal.webp")


def stage_time_variants(api_key: str) -> None:
    layers = [
        ("L1", "distant Alishan mountain ranges and valley sea of clouds"),
        ("L2", "midground mountain forest canopy and lush trees"),
        ("L3", "tall ancient cypress tree trunks on the left and right sides"),
        ("L4", "massive mossy hero cypress tree trunk in the foreground"),
        ("L5", "foreground tree fern fronds at bottom-left and top-right"),
    ]
    jobs = []
    for lid, desc in layers:
        orig_layer = OUT_DIR / f"{lid}.webp"
        inp_jpg = WORK_DIR / f"{lid}_relight_in.jpg"
        make_clean_opaque_input(orig_layer, inp_jpg)

        golden_prompt = (
            f"Relight this exact image of {desc} evenly to cohesive Alishan golden-hour sunset color grading. "
            "Bathe ALL sunlit surfaces, foliage, bark, and clouds in rich warm amber-gold sunset light with warm shadows, eliminating cool midday green. "
            "STRICT NEGATIVE CONSTRAINTS: ZERO sun disc, ZERO lens flare, ZERO bright hazy glare, ZERO light bloom, ZERO mist glow, ZERO god rays, NO localized bright overexposed patch. "
            "CRITICAL: Keep 100% pixel-perfect identical geometry, silhouette, object positions, camera framing, and textures."
        )
        night_prompt = (
            f"Relight this exact image of {desc} evenly to serene high-mountain clear moonlit night lighting. "
            "Use deep cool indigo-blue moonlight illumination with subtle silver-blue highlights, preserving clean forest detail without crushing into solid black. "
            "STRICT NEGATIVE CONSTRAINTS: ZERO moon disc, ZERO glare, ZERO lens flare, ZERO glowing haze. "
            "CRITICAL: Keep 100% pixel-perfect identical geometry, silhouette, object positions, camera framing, and textures."
        )
        jobs.append((lid, "golden", inp_jpg, golden_prompt, WORK_DIR / f"{lid}_golden_raw.png", OUT_DIR / f"{lid}_golden.jpg"))
        jobs.append((lid, "night", inp_jpg, night_prompt, WORK_DIR / f"{lid}_night_raw.png", OUT_DIR / f"{lid}_night.jpg"))

    with ThreadPoolExecutor(max_workers=3) as pool:
        futs = {}
        for lid, mode, inp_jpg, prompt, raw_out, final_jpg in jobs:
            fut = pool.submit(
                call_banana3,
                api_key,
                inp_jpg,
                prompt,
                raw_out,
                transparent=False,
                image_size="2K",
            )
            futs[fut] = (lid, raw_out, final_jpg)
        for fut in as_completed(futs):
            lid, raw_out, final_jpg = futs[fut]
            fut.result()
            postprocess_variant(raw_out, OUT_DIR / f"{lid}.webp", final_jpg)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--stage", choices=["split", "relight", "all"], default="all")
    args = parser.parse_args()
    api_key = load_api_key()
    if args.stage in ("split", "all"):
        print("=== Stage 1: 5 層原生 RGBA 拆層 + L3..L5 法線圖 ===")
        stage_split_and_normals(api_key)
    if args.stage in ("relight", "all"):
        print("\n=== Stage 2: 5 層無炫光黃昏 (Golden) 與月夜 (Night) 重打光 ===")
        stage_time_variants(api_key)
    print("\nDONE!")


if __name__ == "__main__":
    main()

"""
為現有 5 層阿里山場景產出：
1. L1.png 山脊線以上真透明 RGBA（露出底層 24h 物理天空 / 藍天 / 晚霞 / 星空）
2. L1..L5 的 Golden（黃昏夕陽）與 Night（銀藍月夜）像素對齊重打光 RGB JPEG（經原層 Alpha Edge-Padding）
"""

from __future__ import annotations

import base64
import json
import os
import sys
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import cv2
import numpy as np
from PIL import Image


PROJECT_ROOT = Path(__file__).resolve().parent.parent
SCENE_DIR = PROJECT_ROOT / "public" / "scenes" / "alishan_cypress_01" / "layers"
WORK_DIR = PROJECT_ROOT / "raw_assets" / "time_variants_work"


def load_api_key() -> str:
    env_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if env_key:
        return env_key
    env_file = PROJECT_ROOT / ".env"
    if env_file.exists():
        for line in env_file.read_text(encoding="utf-8").splitlines():
            s = line.strip()
            if s.startswith("GEMINI_API_KEY="):
                val = s.split("=", 1)[1].strip().strip('"').strip("'")
                if val:
                    return val
    raise SystemExit("找不到 GEMINI_API_KEY")


def call_banana3(
    api_key: str,
    input_image: Path,
    prompt: str,
    out_path: Path,
    *,
    transparent: bool,
    image_size: str = "2K",
    model: str = "gemini-nano-banana-3",
) -> Path:
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={api_key}"
    raw_bytes = input_image.read_bytes()
    mime = "image/png" if input_image.suffix.lower() == ".png" else "image/jpeg"

    payload = {
        "contents": [
            {
                "parts": [
                    {"text": prompt},
                    {
                        "inline_data": {
                            "mime_type": mime,
                            "data": base64.b64encode(raw_bytes).decode("ascii"),
                        }
                    },
                ]
            }
        ],
        "generationConfig": {
            "responseModalities": ["IMAGE"],
            "imageConfig": {
                "background": "transparent" if transparent else "opaque",
                "aspectRatio": "16:9",
                "imageSize": image_size,
            },
        },
    }

    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=300) as resp:
            body = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="ignore")[:500]
        raise RuntimeError(f"HTTP {e.code} on {out_path.name}: {detail}") from e

    for cand in body.get("candidates", []):
        for part in cand.get("content", {}).get("parts", []):
            inline = part.get("inlineData") or part.get("inline_data")
            if inline and inline.get("data"):
                out_path.parent.mkdir(parents=True, exist_ok=True)
                out_path.write_bytes(base64.b64decode(inline["data"]))
                im = Image.open(out_path)
                print(f"[OK] {out_path.name}: {im.mode} {im.size[0]}x{im.size[1]}")
                return out_path
    raise RuntimeError(f"{out_path.name} 未回傳圖片：{json.dumps(body)[:400]}")


def edge_pad_rgb_by_alpha(rgb_bgr: np.ndarray, alpha_u8: np.ndarray, radius: int = 16) -> np.ndarray:
    """以原層 Alpha 為遮罩，將透明區域用前景邊緣顏色向外填滿，消除縮放/MIP 邊緣滲色。"""
    mask_empty = (alpha_u8 < 24).astype(np.uint8) * 255
    if int(np.count_nonzero(mask_empty)) == 0:
        return rgb_bgr
    # 先縮放一次加速 inpaint，再回填透明區（對 1920x1080 速度極快且邊緣平滑）
    h, w = rgb_bgr.shape[:2]
    small_rgb = cv2.resize(rgb_bgr, (w // 2, h // 2), interpolation=cv2.INTER_AREA)
    small_mask = cv2.resize(mask_empty, (w // 2, h // 2), interpolation=cv2.INTER_NEAREST)
    inpainted_small = cv2.inpaint(small_rgb, small_mask, max(radius // 2, 4), cv2.INPAINT_TELEA)
    inpainted = cv2.resize(inpainted_small, (w, h), interpolation=cv2.INTER_LINEAR)
    out = rgb_bgr.copy()
    out[mask_empty > 0] = inpainted[mask_empty > 0]
    return out


def make_clean_opaque_input(rgba_path: Path, out_jpg: Path) -> Path:
    """將 RGBA 圖層墊上柔和中性灰底轉成 1920x1080 JPG 給 AI 做純重打光（避免黑底或棋盤干擾光照）。"""
    im = Image.open(rgba_path).convert("RGBA")
    if im.width > 1920:
        im = im.resize((1920, 1080), Image.Resampling.LANCZOS)
    bg = Image.new("RGBA", im.size, (135, 145, 150, 255))
    comp = Image.alpha_composite(bg, im).convert("RGB")
    out_jpg.parent.mkdir(parents=True, exist_ok=True)
    comp.save(out_jpg, quality=95)
    return out_jpg


def postprocess_variant(raw_variant: Path, orig_layer_path: Path, out_jpg: Path) -> None:
    """將 AI 產出的重打光圖對齊 1920x1080，套用原層 Alpha 邊緣外擴，存成輕量高畫質 RGB JPEG。"""
    target_w, target_h = 1920, 1080
    var_bgr = cv2.imread(str(raw_variant), cv2.IMREAD_COLOR)
    if var_bgr is None:
        raise RuntimeError(f"無法讀取 {raw_variant}")
    if (var_bgr.shape[1], var_bgr.shape[0]) != (target_w, target_h):
        var_bgr = cv2.resize(var_bgr, (target_w, target_h), interpolation=cv2.INTER_LANCZOS4)

    orig_bgra = cv2.imread(str(orig_layer_path), cv2.IMREAD_UNCHANGED)
    if orig_bgra is not None and orig_bgra.ndim == 3 and orig_bgra.shape[2] == 4:
        alpha = cv2.resize(orig_bgra[:, :, 3], (target_w, target_h), interpolation=cv2.INTER_LINEAR)
        var_bgr = edge_pad_rgb_by_alpha(var_bgr, alpha, radius=16)

    cv2.imwrite(str(out_jpg), var_bgr, [int(cv2.IMWRITE_JPEG_QUALITY), 90])
    kb = out_jpg.stat().st_size // 1024
    print(f"[Saved] {out_jpg.name} ({target_w}x{target_h}, {kb} KB)")


def step1_cut_l1_sky(api_key: str) -> None:
    l1_path = SCENE_DIR / "L1.png"
    l1_bak = WORK_DIR / "L1_orig_opaque.png"
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    if not l1_bak.exists():
        l1_bak.write_bytes(l1_path.read_bytes())

    raw_cut = WORK_DIR / "L1_sky_cut_raw.png"
    prompt = (
        "Remove ONLY the bright overcast sky above the distant mountain ridges and make the sky area "
        "100% true transparent RGBA (alpha = 0). Keep ALL distant mountain ranges, forested ridges, "
        "and valley sea-of-clouds 100% identical in pixel position, shape, color, and atmospheric perspective. "
        "Ensure clean, soft anti-aliased mountain ridge silhouettes with zero white halo or fringe."
    )
    call_banana3(api_key, l1_bak, prompt, raw_cut, transparent=True, image_size="2K")

    # 讀取結果並執行 Edge Padding 與尺寸對齊原 L1（2720x1530）
    orig = Image.open(l1_bak)
    cut_bgra = cv2.imread(str(raw_cut), cv2.IMREAD_UNCHANGED)
    if cut_bgra is None or cut_bgra.ndim != 3 or cut_bgra.shape[2] != 4:
        raise RuntimeError("L1 挖天空未回傳 4 通道 RGBA")
    if (cut_bgra.shape[1], cut_bgra.shape[0]) != orig.size:
        cut_bgra = cv2.resize(cut_bgra, orig.size, interpolation=cv2.INTER_LANCZOS4)

    alpha = cut_bgra[:, :, 3]
    # 保護下半部山谷雲海不被誤挖透明（只允許畫面 y < 65% 的天空區透明）
    h, w = alpha.shape
    alpha[int(h * 0.65) :, :] = 255
    padded_bgr = edge_pad_rgb_by_alpha(cut_bgra[:, :, :3], alpha, radius=18)
    final_bgra = np.dstack([padded_bgr, alpha])
    cv2.imwrite(str(l1_path), final_bgra)
    transparent_pct = float(np.mean(alpha < 10) * 100)
    print(f"[L1 Sky Cut Done] {l1_path.name}: {orig.size[0]}x{orig.size[1]}, sky_transparent={transparent_pct:.1f}%")


def step2_generate_variants(api_key: str) -> None:
    layers = [
        ("L1", "distant Alishan mountain ranges and valley sea of clouds"),
        ("L2", "midground mountain forest canopy and lush trees"),
        ("L3", "tall ancient cypress tree trunks on the left and right sides"),
        ("L4", "massive mossy hero cypress tree trunk in the foreground"),
        ("L5", "foreground tree fern fronds at bottom-left and top-right"),
    ]

    jobs: list[tuple[str, str, Path, str, Path, Path]] = []
    for lid, desc in layers:
        orig_layer = SCENE_DIR / f"{lid}.png"
        inp_jpg = WORK_DIR / f"{lid}_input.jpg"
        make_clean_opaque_input(orig_layer, inp_jpg)

        golden_prompt = (
            f"Relight this exact image of {desc} to dramatic Alishan golden hour sunset lighting. "
            "Bathe the sunlit surfaces and edges in rich warm amber-orange and golden sunlight coming from a low side angle, "
            "with warm violet-amber atmospheric haze in the shadows. "
            "CRITICAL: Keep 100% pixel-perfect identical geometry, silhouette, object positions, camera framing, and textures. "
            "Do NOT move, resize, add, or remove any trees, branches, leaves, or mountains."
        )
        night_prompt = (
            f"Relight this exact image of {desc} to serene high-mountain clear moonlit night lighting. "
            "Use deep cool indigo-blue moonlight illumination with subtle silver-blue rim highlights on bark, ferns, and misty clouds, "
            "preserving rich dark-forest detail and depth without crushing everything into flat solid black. "
            "CRITICAL: Keep 100% pixel-perfect identical geometry, silhouette, object positions, camera framing, and textures. "
            "Do NOT move, resize, add, or remove any trees, branches, leaves, or mountains."
        )

        jobs.append((lid, "golden", inp_jpg, golden_prompt, WORK_DIR / f"{lid}_golden_raw.png", SCENE_DIR / f"{lid}_golden.jpg"))
        jobs.append((lid, "night", inp_jpg, night_prompt, WORK_DIR / f"{lid}_night_raw.png", SCENE_DIR / f"{lid}_night.jpg"))

    # 嚴格遵守每批最多 3 併發（rate-limit safe）
    with ThreadPoolExecutor(max_workers=3) as pool:
        future_map = {}
        for lid, mode, inp_jpg, prompt, raw_out, final_jpg in jobs:
            if final_jpg.exists() and final_jpg.stat().st_size > 20_000:
                print(f"[Skip] {final_jpg.name} 已存在")
                continue
            fut = pool.submit(
                call_banana3,
                api_key,
                inp_jpg,
                prompt,
                raw_out,
                transparent=False,
                image_size="2K",
            )
            future_map[fut] = (lid, mode, raw_out, final_jpg)

        for fut in as_completed(future_map):
            lid, mode, raw_out, final_jpg = future_map[fut]
            fut.result()
            postprocess_variant(raw_out, SCENE_DIR / f"{lid}.png", final_jpg)


def main() -> None:
    api_key = load_api_key()
    print("=== Step 1: 摳空 L1 山脊線以上天空 ===")
    step1_cut_l1_sky(api_key)
    print("\n=== Step 2: 產出 L1..L5 Golden (黃昏) 與 Night (月夜) 重打光圖層 ===")
    step2_generate_variants(api_key)
    print("\n全部資產產出完成！")


if __name__ == "__main__":
    main()

"""
山梨新倉山淺間公園（富士山＋忠靈塔五重塔＋櫻花）場景建置管線。
嚴格遵循 .agents/rules/spatial-scene-pipeline.md（跨題材通用版）：
  1. base     : 生成 16:9 2K 中性光原始構圖
  2. outpaint : 洋紅邊框導引 22% 四周無縫外擴（4K）
  3. split    : 5 層原生透明 RGBA 拆層 + 核心遮罩歸零 + 去碎點 + Edge Padding + 視差 QA 合成圖
  4. relight  : 5 層 Golden / Night 像素對齊無炫光重打光 + L2 富士吉田城鎮夜景自發光遮罩
  5. normals  : L2..L5 OpenGL 切線空間法線圖 + 自動 +X 極性校正 + L2 低頻去偏
  6. package  : 封裝 WebP / JPG、產出 scene_config.json 並註冊至 manifest.json

全程記錄每次 API 呼叫（model / imageSize / stage）供精準估算費用。
"""

from __future__ import annotations

import argparse
import base64
import json
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from generate_time_variants import (
    edge_pad_rgb_by_alpha,
    load_api_key,
    make_clean_opaque_input,
    postprocess_variant,
)

PROJECT_ROOT = Path(__file__).resolve().parent.parent
SCENE_ID = "fuji_chureito_01"
WORK_DIR = PROJECT_ROOT / "raw_assets" / "fuji_chureito_work"
SCENE_DIR = PROJECT_ROOT / "public" / "scenes" / SCENE_ID
OUT_DIR = SCENE_DIR / "layers"
USAGE_LOG = WORK_DIR / "api_usage_log.json"

NO_GLARE = (
    "CRITICAL NEGATIVE CONSTRAINTS: ZERO sun disc, ZERO lens flare, ZERO bright hazy glare, "
    "ZERO light bloom, ZERO god rays, ZERO artificial spotlight glow."
)


def log_api_call(stage: str, name: str, image_size: str, transparent: bool, elapsed_s: float) -> None:
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    records = []
    if USAGE_LOG.exists():
        records = json.loads(USAGE_LOG.read_text(encoding="utf-8"))
    records.append(
        {
            "stage": stage,
            "name": name,
            "model": "gemini-nano-banana-3",
            "image_size": image_size,
            "transparent": transparent,
            "elapsed_s": round(elapsed_s, 2),
        }
    )
    USAGE_LOG.write_text(json.dumps(records, indent=2, ensure_ascii=False), encoding="utf-8")


def call_banana3_logged(
    api_key: str,
    prompt: str,
    out_path: Path,
    *,
    stage: str,
    name: str,
    input_image: Path | None = None,
    transparent: bool = False,
    image_size: str = "2K",
    model: str = "gemini-nano-banana-3",
) -> Path:
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={api_key}"
    parts: list[dict] = [{"text": prompt}]
    if input_image is not None:
        raw_bytes = input_image.read_bytes()
        mime = "image/png" if input_image.suffix.lower() == ".png" else "image/jpeg"
        parts.append(
            {
                "inline_data": {
                    "mime_type": mime,
                    "data": base64.b64encode(raw_bytes).decode("ascii"),
                }
            }
        )

    payload = {
        "contents": [{"parts": parts}],
        "generationConfig": {
            "responseModalities": ["IMAGE"],
            "imageConfig": {
                "background": "transparent" if transparent else "opaque",
                "aspectRatio": "16:9",
                "imageSize": image_size,
            },
        },
    }

    t0 = time.time()
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=240) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        body = err.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"API HTTP {err.code} ({name}): {body[:400]}") from err

    for cand in data.get("candidates", []):
        for part in cand.get("content", {}).get("parts", []):
            inline = part.get("inlineData") or part.get("inline_data")
            if inline and inline.get("data"):
                out_path.parent.mkdir(parents=True, exist_ok=True)
                out_path.write_bytes(base64.b64decode(inline["data"]))
                elapsed = time.time() - t0
                log_api_call(stage, name, image_size, transparent, elapsed)
                print(f"[API OK] {stage}/{name} ({image_size}, trans={transparent}) -> {out_path.name} ({elapsed:.1f}s)")
                return out_path
    raise RuntimeError(f"API 回傳未含影像 ({name}): {json.dumps(data)[:300]}")


def clean_rgba_and_save_webp(
    raw_png: Path,
    target_size: tuple[int, int],
    out_webp: Path,
    *,
    protect_bottom_ratio: float | None = None,
    min_component_area: int = 120,
    unsharp_sigma: float = 0.0,
) -> None:
    """核心遮罩外擴 18px 歸零 + 去除孤立碎點 + 保留原生抗鋸齒 + 16px Edge Padding。"""
    bgra = cv2.imread(str(raw_png), cv2.IMREAD_UNCHANGED)
    if bgra is None or bgra.ndim != 3 or bgra.shape[2] != 4:
        raise RuntimeError(f"{raw_png.name} 不是有效的 4 通道 RGBA")
    if (bgra.shape[1], bgra.shape[0]) != target_size:
        bgra = cv2.resize(bgra, target_size, interpolation=cv2.INTER_LANCZOS4)

    bgr = bgra[:, :, :3]
    alpha = bgra[:, :, 3].copy()

    if protect_bottom_ratio is not None:
        h = alpha.shape[0]
        alpha[int(h * protect_bottom_ratio) :, :] = 255

    # 1. 核心遮罩（alpha >= 120）移除孤立碎點後向外膨脹 18px，區外強制歸零（防暗夜矩形殘影）
    core = (alpha >= 120).astype(np.uint8)
    num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(core, connectivity=8)
    clean_core = np.zeros_like(core)
    for lbl in range(1, num_labels):
        if stats[lbl, cv2.CC_STAT_AREA] >= min_component_area:
            clean_core[labels == lbl] = 1
    dilate_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (37, 37))  # 18px radius
    valid_zone = cv2.dilate(clean_core, dilate_kernel, iterations=1) > 0
    alpha[~valid_zone] = 0

    # 2. Edge Padding 消除暗邊／白邊滲色
    padded_bgr = edge_pad_rgb_by_alpha(bgr, alpha, radius=16)

    if unsharp_sigma > 0.0:
        blur = cv2.GaussianBlur(padded_bgr, (0, 0), sigmaX=unsharp_sigma, sigmaY=unsharp_sigma)
        padded_bgr = cv2.addWeighted(padded_bgr, 1.28, blur, -0.28, 0)

    rgba = cv2.cvtColor(padded_bgr, cv2.COLOR_BGR2RGB)
    final_rgba = np.dstack([rgba, alpha])
    out_webp.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(final_rgba, "RGBA").save(out_webp, "WEBP", quality=92, method=4)
    kb = out_webp.stat().st_size // 1024
    trans_pct = float(np.mean(alpha < 10) * 100)
    print(f"[Saved RGBA WebP] {out_webp.name}: {target_size[0]}x{target_size[1]}, {kb} KB, transparent={trans_pct:.1f}%")


def fix_normal_and_save_webp(
    raw_png: Path,
    layer_webp: Path,
    target_size: tuple[int, int],
    out_webp: Path,
    *,
    debias_sigma: float = 0.0,
) -> None:
    """驗證 OpenGL +X 朝右極性（反相自動翻正）＋可選 L2 低頻去偏，轉存 WebP。"""
    n_img = np.array(Image.open(raw_png).convert("RGB"))
    if (n_img.shape[1], n_img.shape[0]) != target_size:
        n_img = cv2.resize(n_img, target_size, interpolation=cv2.INTER_LANCZOS4)

    # 讀取對應圖層 Alpha 做物體左右兩側極性抽樣檢查
    a_img = np.array(Image.open(layer_webp).convert("RGBA"))[:, :, 3]
    if (a_img.shape[1], a_img.shape[0]) != target_size:
        a_img = cv2.resize(a_img, target_size, interpolation=cv2.INTER_AREA)

    # 用水平輪廓梯度找物體左緣（grad > 0）與右緣（grad < 0）
    mask_f = (a_img >= 120).astype(np.float32)
    gx = cv2.Sobel(mask_f, cv2.CV_32F, 1, 0, ksize=5)
    left_edge = (gx > 0.5) & (a_img >= 120)
    right_edge = (gx < -0.5) & (a_img >= 120)
    if np.sum(left_edge) > 100 and np.sum(right_edge) > 100:
        left_r = float(np.mean(n_img[:, :, 0][left_edge]))
        right_r = float(np.mean(n_img[:, :, 0][right_edge]))
        print(f"[Normal Polarity] {out_webp.name}: left_R={left_r:.1f}, right_R={right_r:.1f}")
        if left_r > right_r + 3.0:
            print(f"  -> 偵測到 X 軸反相！自動翻正 R = 255 - R")
            n_img[:, :, 0] = 255 - n_img[:, :, 0]

    if debias_sigma > 0.0:
        nf = n_img.astype(np.float32)
        for ch in (0, 1):
            low = cv2.GaussianBlur(nf[:, :, ch], (0, 0), sigmaX=debias_sigma, sigmaY=debias_sigma)
            nf[:, :, ch] = np.clip(nf[:, :, ch] - 0.5 * (low - 128.0), 0, 255)
        nf[:, :, 2] = np.clip(nf[:, :, 2], 190, 255)
        n_img = nf.astype(np.uint8)

    out_webp.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(n_img, "RGB").save(out_webp, "WEBP", quality=92, method=4)
    print(f"[Saved Normal WebP] {out_webp.name}: {target_size[0]}x{target_size[1]}, {out_webp.stat().st_size // 1024} KB")


def stage_base(api_key: str) -> None:
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    prompt = (
        "Ultra-realistic 16:9 architectural and landscape photograph from an elevated viewing balcony at "
        "Arakurayama Sengen Park in Fujiyoshida, Japan, in spring. "
        "CRITICAL 1:1 CENTER-SAFE COMPOSITION RULE (all main hero layers MUST sit inside the central x=24%..76% square so a 1:1 square window displays all 5 depth layers cleanly): "
        "1) FAR BACKGROUND (center x=38%..58%): Majestic snow-capped Mount Fuji framed cleanly in the open gap between the left cherry trunk and the right pagoda, under a soft overcast light-blue spring sky. "
        "2) MIDGROUND VALLEY (spanning full width x=0%..100% across lower-middle to bottom edge): The Fujiyoshida valley town with dense traditional Japanese tiled roofs, small houses, and wooded foothills extending cleanly down to the bottom edge. "
        "3) MID-NEAR HERO (inside right-center x=56%..72%): The iconic five-story vermilion-red Chureito Pagoda positioned firmly inside the central-right area (NOT pushed to the far right edge), rising proudly above dense pink cherry blossom and dark cedar canopy that hides its base down to the bottom edge (NO exposed dirt/concrete walkway). "
        "4) NEAR LEFT-CENTER ANCHOR (inside left-center x=27%..35%): One sturdy dark-barked old Japanese cherry tree trunk positioned firmly inside the central-left area (NOT pushed to the far left edge), rising vertically straight from the very bottom edge (y=100%) all the way to the top edge, with gnarled branches extending outward. "
        "5) EXTREME FOREGROUND CENTER-SAFE ANCHORS: One independent delicate pale-pink weeping sakura blossom branch sweeping gracefully down from the top-right into the upper-center-right (x=45%..80%, y=0%..28%) WITHOUT blocking Mount Fuji's snow peak or the pagoda spire, plus a soft cluster of foreground pink cherry blossoms peeking into the lower-left-center (x=22%..44%, y=76%..100%). Keep the bottom-center-right free of any horizontal grass/ground strip. "
        "LIGHTING & CAMERA: Soft overcast neutral daylight (even diffuse illumination, ZERO harsh sun shadows, ZERO lens flare, ZERO bokeh blur — tack-sharp focus from foreground sakura blossoms to Mount Fuji). "
        "Pure outdoor view: NO window frames, NO railings, NO tourists, NO power lines."
    )
    call_banana3_logged(
        api_key,
        prompt,
        WORK_DIR / "base_2k.png",
        stage="base",
        name="base_2k_center_safe",
        transparent=False,
        image_size="2K",
    )


def stage_outpaint(api_key: str) -> None:
    base_path = WORK_DIR / "base_2k.png"
    if not base_path.exists():
        raise SystemExit("請先執行 --stage base")

    im = Image.open(base_path).convert("RGB")
    bw, bh = im.size
    cw, ch = int(round(bw * 1.22)), int(round(bh * 1.22))
    # 洋紅邊框導引畫布
    canvas = Image.new("RGB", (cw, ch), (255, 0, 255))
    ox, oy = (cw - bw) // 2, (ch - bh) // 2
    canvas.paste(im, (ox, oy))
    guide_path = WORK_DIR / "outpaint_guide.png"
    canvas.save(guide_path)

    prompt = (
        "Seamlessly outpaint ONLY the solid bright magenta border regions around all four edges of this photograph, "
        "extending the exact same Arakurayama Sengen Park Mount Fuji, Fujiyoshida valley town, Chureito Pagoda foliage, "
        "left vertical cherry tree trunk, and top-corner sakura branches naturally outward by 22%. "
        "STRICT RULES: "
        "- Keep the central photograph 100% pixel-identical in position, scale, colors, and sharpness. "
        "- Extend the left cherry tree trunk straight down to the new bottom edge (y=100%) with NO exposed dirt floor or footpath. "
        "- Extend the Fujiyoshida valley town and pine/sakura canopy seamlessly to the new bottom edge. "
        "- Extend the pale spring sky smoothly upward with NO seam line and NO remaining magenta pixels anywhere. "
        "- Keep soft overcast neutral diffuse daylight and tack-sharp focus throughout."
    )
    call_banana3_logged(
        api_key,
        prompt,
        WORK_DIR / "master_overscan_4k.png",
        stage="outpaint",
        name="outpaint_4k",
        input_image=guide_path,
        transparent=False,
        image_size="4K",
    )


def stage_split(api_key: str) -> None:
    master_4k = WORK_DIR / "master_overscan_4k.png"
    if not master_4k.exists():
        raise SystemExit("請先執行 --stage outpaint")

    master_2k = WORK_DIR / "master_2k.jpg"
    im_m = Image.open(master_4k).convert("RGB")
    if im_m.width > 2560:
        im_m = im_m.resize((2560, 1440), Image.Resampling.LANCZOS)
    im_m.save(master_2k, quality=96)

    split_specs = [
        (
            "L1",
            "2K",
            (2720, 1530),
            0.70,
            "Extract ONLY the far distant snow-capped Mount Fuji and the distant hazy mountain foothills directly beneath its base. "
            "COMPLETELY REMOVE the sky above Mount Fuji and the distant ridge line, making the sky 100% true transparent RGBA (alpha = 0) with clean crisp snow-ridge silhouettes and zero white fringe. "
            "COMPLETELY REMOVE the vermilion Chureito Pagoda, the Fujiyoshida valley town buildings, the large left-center cherry tree trunk and its arching upper cherry blossom canopy, all midground pink/green trees, and the bottom-left-center foreground cherry blossom cluster; seamlessly inpaint soft misty distant valley foothills across the lower 45% behind them. "
            "Keep 100% pixel-perfect alignment with the input photograph.",
        ),
        (
            "L2",
            "2K",
            (2720, 1530),
            None,
            "Extract ONLY the midground Fujiyoshida valley town (tiled roofs, houses, wooded foothills) extending continuously all the way down to the bottom edge of the frame onto a 100% true transparent RGBA background. "
            "COMPLETELY REMOVE the sky, the distant snow-capped Mount Fuji and far mountain ridges, the vermilion five-story Chureito Pagoda and its immediate right-side tree cluster, the large left-center vertical cherry tree trunk and its arching upper blossom canopy, the bottom-left-center foreground cherry blossom cluster, and any narrow paved footpath at the bottom-center. "
            "Cleanly inpaint continuous valley town buildings and lush cherry/green hillside foliage behind everything removed and across the bottom edge so there are NO gaps, NO holes, and NO exposed footpath. "
            "Keep 100% pixel-perfect alignment with the input photograph.",
        ),
        (
            "L3",
            "4K",
            (3840, 2160),
            None,
            "Extract ONLY the five-story vermilion-red Chureito Pagoda on the right-center together with the immediate dense pink cherry blossom and dark cedar canopy directly surrounding and hiding its base down to the bottom-right edge, onto a 100% true transparent RGBA background. "
            "COMPLETELY REMOVE the sky, Mount Fuji, the distant Fujiyoshida valley town, any exposed paved footpath at the bottom-center (cover/blend cleanly with cherry blossoms and foliage), the large left-center cherry tree trunk and its arching upper canopy, and the bottom-left-center foreground cherry blossom cluster. "
            "Keep crisp pagoda eaves and 100% pixel-perfect alignment with the input photograph.",
        ),
        (
            "L4",
            "4K",
            (3840, 2160),
            None,
            "Extract ONLY the large vertical dark-barked Japanese cherry tree trunk on the left-center (running straight down to the bottom edge y=100%) TOGETHER WITH its entire attached upper arching branches and upper pink cherry blossom canopy sweeping across the top-left and top-center, onto a 100% true transparent RGBA background. "
            "COMPLETELY REMOVE the separate close-up bright pink cherry blossom cluster in the bottom-left-center foreground in front of the lower trunk (inpaint the dark bark cleanly behind it), the Chureito Pagoda, the Fujiyoshida valley town, Mount Fuji, and the sky. "
            "Keep tack-sharp bark and blossom detail with 100% pixel-perfect alignment with the input photograph.",
        ),
        (
            "L5",
            "4K",
            (3840, 2160),
            None,
            "Extract ONLY the extreme foreground close-up bright pink cherry blossom branch and flower cluster in the bottom-left-center foreground (in front of the lower cherry tree trunk) onto a 100% true transparent RGBA background. "
            "COMPLETELY REMOVE the main vertical cherry tree trunk behind it, the upper arching tree canopy, the Chureito Pagoda, the valley town, Mount Fuji, and the sky, keeping the entire rest of the frame 100% transparent (alpha = 0). "
            "Keep crisp petal silhouettes and 100% pixel-perfect alignment with the input photograph.",
        ),
    ]

    # 併發上限 3
    with ThreadPoolExecutor(max_workers=3) as pool:
        futs = {}
        for lid, api_sz, target_sz, prot, prompt in split_specs:
            raw_png = WORK_DIR / f"{lid}_raw.png"
            fut = pool.submit(
                call_banana3_logged,
                api_key,
                prompt,
                raw_png,
                stage="split",
                name=lid,
                input_image=master_2k,
                transparent=True,
                image_size=api_sz,
            )
            futs[fut] = (lid, raw_png, target_sz, prot)
        for fut in as_completed(futs):
            lid, raw_png, target_sz, prot = futs[fut]
            fut.result()
            clean_rgba_and_save_webp(
                raw_png,
                target_sz,
                OUT_DIR / f"{lid}.webp",
                protect_bottom_ratio=prot,
            )

    # 產出模擬左右視差錯位 QA 合成圖（左移/右移模擬頭動 ±10cm）
    render_parallax_qa()


def render_parallax_qa() -> None:
    """合成模擬左右擺頭視差錯位 QA 圖，供肉眼檢查疊影、切縫與底部樹根滑動。"""
    w, h = 1920, 1080
    shifts = {"L1": 0, "L2": 22, "L3": 46, "L4": 70, "L5": 100}
    canvas = np.full((h, w, 3), (170, 200, 228), dtype=np.float32)  # 模擬藍天底
    for lid in ("L1", "L2", "L3", "L4", "L5"):
        im = Image.open(OUT_DIR / f"{lid}.webp").convert("RGBA").resize((w, h), Image.Resampling.LANCZOS)
        arr = np.array(im, dtype=np.float32)
        dx = shifts[lid]
        shifted = np.roll(arr, dx, axis=1)
        if dx > 0:
            shifted[:, :dx, :] = 0
        a = shifted[:, :, 3:4] / 255.0
        canvas = canvas * (1.0 - a) + shifted[:, :, :3] * a
    qa_path = WORK_DIR / "qa_parallax_shift.jpg"
    Image.fromarray(np.clip(canvas, 0, 255).astype(np.uint8), "RGB").save(qa_path, quality=92)
    print(f"[QA] 已產出模擬視差錯位檢核圖: {qa_path}")


def compute_local_normal_map(
    layer_webp: Path,
    target_size: tuple[int, int],
    *,
    macro_weight: float,
    micro_weight: float,
    debias_sigma: float = 0.0,
) -> np.ndarray:
    """純本地 OpenCV 演算法產出 100% 像素對齊、保證 OpenGL +X 朝右極性的切線空間法線圖（零 API 費用）。"""
    rgba = np.array(Image.open(layer_webp).convert("RGBA"))
    if (rgba.shape[1], rgba.shape[0]) != target_size:
        rgba = cv2.resize(rgba, target_size, interpolation=cv2.INTER_AREA)

    rgb = rgba[:, :, :3].astype(np.float32) / 255.0
    alpha = rgba[:, :, 3]
    luma = 0.2126 * rgb[:, :, 0] + 0.7152 * rgb[:, :, 1] + 0.0722 * rgb[:, :, 2]

    # 1. 多尺度亮度微浮雕梯度（樹皮裂紋、屋瓦、花瓣立體細節）
    gx_micro = np.zeros_like(luma)
    gy_micro = np.zeros_like(luma)
    for sig, w in ((1.0, 0.45), (3.0, 0.35), (8.0, 0.20)):
        blur = cv2.GaussianBlur(luma, (0, 0), sigmaX=sig, sigmaY=sig)
        # 亮度越高視為越凸起 -> dH/dx 往右增則法線偏左(-x)，因此取負梯度讓左側凸面指向 -X、右側凸面指向 +X
        gx_micro += -cv2.Scharr(blur, cv2.CV_32F, 1, 0) * (w / 16.0)
        gy_micro += cv2.Scharr(blur, cv2.CV_32F, 0, 1) * (w / 16.0)

    # 2. 距離場巨觀圓柱／球面曲率（讓樹幹、塔身、花叢左右兩側有明確法線朝向）
    gx_macro = np.zeros_like(luma)
    gy_macro = np.zeros_like(luma)
    if macro_weight > 0.0:
        mask = (alpha >= 120).astype(np.uint8)
        dist = cv2.distanceTransform(mask, cv2.DIST_L2, 5)
        dist_cap = np.minimum(dist, 90.0) / 90.0
        dome = np.sqrt(np.clip(2.0 * dist_cap - dist_cap * dist_cap, 0.0, 1.0))
        dome = cv2.GaussianBlur(dome, (0, 0), sigmaX=10.0, sigmaY=10.0)
        # 圓柱中心最高、左緣斜向左(-X)、右緣斜向右(+X) -> nx = -d(dome)/dx
        gx_macro = -cv2.Scharr(dome, cv2.CV_32F, 1, 0) / 16.0
        gy_macro = cv2.Scharr(dome, cv2.CV_32F, 0, 1) / 16.0

    nx = gx_macro * macro_weight + gx_micro * micro_weight
    ny = gy_macro * macro_weight + gy_micro * micro_weight

    if debias_sigma > 0.0:
        nx = nx - 0.5 * cv2.GaussianBlur(nx, (0, 0), sigmaX=debias_sigma, sigmaY=debias_sigma)
        ny = ny - 0.5 * cv2.GaussianBlur(ny, (0, 0), sigmaX=debias_sigma, sigmaY=debias_sigma)

    # 僅在有效物體區保留起伏，透明背景固定純平面 (0, 0, 1)
    valid = (alpha >= 20).astype(np.float32)
    nx *= valid
    ny *= valid
    nz = np.ones_like(nx)
    if debias_sigma > 0.0:
        nz = np.full_like(nx, 1.25)

    norm = np.sqrt(nx * nx + ny * ny + nz * nz + 1e-8)
    nx /= norm
    ny /= norm
    nz /= norm

    r = np.clip((nx * 0.5 + 0.5) * 255.0, 0, 255).astype(np.uint8)
    g = np.clip((ny * 0.5 + 0.5) * 255.0, 0, 255).astype(np.uint8)
    b = np.clip((nz * 0.5 + 0.5) * 255.0, 190 if debias_sigma > 0 else 128, 255).astype(np.uint8)
    return np.dstack([r, g, b])


def stage_normals(_api_key: str | None = None) -> None:
    """100% 本地演算法產出 L2..L5 法線圖（0 次 API 呼叫）。"""
    specs = [
        ("L2", (2048, 1152), 0.0, 2.2, 140.0),
        ("L3", (2048, 1152), 2.0, 2.6, 0.0),
        ("L4", (2048, 1152), 3.6, 3.2, 0.0),
        ("L5", (2048, 1152), 2.4, 2.6, 0.0),
    ]
    for lid, target_sz, macro_w, micro_w, debias in specs:
        n_img = compute_local_normal_map(
            OUT_DIR / f"{lid}.webp",
            target_sz,
            macro_weight=macro_w,
            micro_weight=micro_w,
            debias_sigma=debias,
        )
        out_webp = OUT_DIR / f"{lid}_normal.webp"
        Image.fromarray(n_img, "RGB").save(out_webp, "WEBP", quality=92, method=4)
        print(f"[Local Normal WebP] {out_webp.name}: {target_sz[0]}x{target_sz[1]}, {out_webp.stat().st_size // 1024} KB (0 API calls)")


def srgb_to_linear(x: np.ndarray) -> np.ndarray:
    return np.power(np.clip(x, 0.0, 1.0), 2.2)


def linear_to_srgb(x: np.ndarray) -> np.ndarray:
    return np.power(np.clip(x, 0.0, 1.0), 1.0 / 2.2)


def stage_relight(_api_key: str | None = None) -> None:
    """100% 本地物理光色運算產出 L1..L5 Golden/Night 重打光 + L2 城鎮夜景自發光遮罩（0 次 API 呼叫）。"""
    target_size = (1920, 1080)
    for lid in ("L1", "L2", "L3", "L4", "L5"):
        rgba = np.array(Image.open(OUT_DIR / f"{lid}.webp").convert("RGBA").resize(target_size, Image.Resampling.LANCZOS))
        rgb = rgba[:, :, :3].astype(np.float32) / 255.0
        alpha = rgba[:, :, 3]
        lin = srgb_to_linear(rgb)
        luma = 0.2126 * lin[:, :, 0] + 0.7152 * lin[:, :, 1] + 0.0722 * lin[:, :, 2]

        # 若有法線圖則取出右側受光因子，營造自然黃昏斜射立體感
        n_path = OUT_DIR / f"{lid}_normal.webp"
        if n_path.exists():
            n_rgb = np.array(Image.open(n_path).convert("RGB").resize(target_size, Image.Resampling.LANCZOS), dtype=np.float32) / 255.0
            nx = n_rgb[:, :, 0] * 2.0 - 1.0
            side_lit = np.clip(nx * 0.5 + 0.5, 0.0, 1.0)
        else:
            # L1 富士山用水平亮度梯度近似雪坡斜射受光
            gx = cv2.Scharr(luma, cv2.CV_32F, 1, 0) / 16.0
            side_lit = np.clip(0.5 - gx * 1.4, 0.0, 1.0)

        # 1. Golden 夕陽重打光（亮部暖金橘、暗部紫藍暮色、L1 雪頂微赤富士）
        hi_mask = np.clip(luma * 1.35 + side_lit * 0.28, 0.0, 1.0)[:, :, None]
        if lid == "L1":
            warm_tint = np.array([1.42, 0.88, 0.56], dtype=np.float32)
            shadow_tint = np.array([0.66, 0.56, 0.82], dtype=np.float32)
        else:
            warm_tint = np.array([1.36, 0.86, 0.50], dtype=np.float32)
            shadow_tint = np.array([0.62, 0.55, 0.78], dtype=np.float32)
        golden_lin = lin * (shadow_tint * (1.0 - hi_mask) + warm_tint * hi_mask)
        # 適度提亮暖色對比
        golden_srgb = np.clip(linear_to_srgb(golden_lin) * 255.0, 0, 255).astype(np.uint8)
        golden_bgr = edge_pad_rgb_by_alpha(cv2.cvtColor(golden_srgb, cv2.COLOR_RGB2BGR), alpha, radius=16)
        Image.fromarray(cv2.cvtColor(golden_bgr, cv2.COLOR_BGR2RGB), "RGB").save(OUT_DIR / f"{lid}_golden.jpg", "JPEG", quality=90)

        # 2. Night 清冷銀藍月夜重打光
        night_tint = np.array([0.64, 0.82, 1.24], dtype=np.float32)
        night_lin = lin * night_tint * (0.82 + 0.30 * side_lit[:, :, None])
        night_srgb = np.clip(linear_to_srgb(night_lin) * 255.0, 0, 255).astype(np.uint8)
        night_bgr = edge_pad_rgb_by_alpha(cv2.cvtColor(night_srgb, cv2.COLOR_RGB2BGR), alpha, radius=16)
        Image.fromarray(cv2.cvtColor(night_bgr, cv2.COLOR_BGR2RGB), "RGB").save(OUT_DIR / f"{lid}_night.jpg", "JPEG", quality=90)
        print(f"[Local Relight JPG] {lid}_golden.jpg & {lid}_night.jpg (0 API calls)")

    # 3. 純本地合成 L2_emissive.jpg（富士吉田谷地城鎮夜間點點燈火）
    l2_rgba = np.array(Image.open(OUT_DIR / "L2.webp").convert("RGBA").resize(target_size, Image.Resampling.LANCZOS))
    l2_rgb = l2_rgba[:, :, :3].astype(np.float32) / 255.0
    l2_a = l2_rgba[:, :, 3]
    h, w = target_size[1], target_size[0]

    # 偵測城鎮建築區：位於中下谷地（y=48%..88%）、非綠色樹林（G 不明顯高於 R/B）、高紋理邊緣密度
    r, g, b = l2_rgb[:, :, 0], l2_rgb[:, :, 1], l2_rgb[:, :, 2]
    gray = 0.299 * r + 0.587 * g + 0.114 * b
    not_green = (g - np.maximum(r, b)) < 0.03
    not_pink = (r - g) < 0.10
    edges = np.abs(cv2.Laplacian(gray, cv2.CV_32F, ksize=3))
    edge_density = cv2.GaussianBlur(edges, (0, 0), sigmaX=8.0)
    y_grid = np.linspace(0.0, 1.0, h)[:, None]
    town_mask = (
        (l2_a >= 180)
        & (y_grid >= 0.50)
        & (y_grid <= 0.88)
        & not_green
        & not_pink
        & (edge_density > 0.035)
    )

    # 在城鎮建築邊緣亮點上點綴細膩暖黃窗戶與街燈微光（固定隨機種子確保可重現）
    rng = np.random.default_rng(42)
    em = np.zeros((h, w, 3), dtype=np.float32)
    ys, xs = np.where(town_mask & (edges > 0.09))
    if len(xs) > 0:
        n_lights = min(650, len(xs))
        idx = rng.choice(len(xs), size=n_lights, replace=False)
        for i in idx:
            x, y = int(xs[i]), int(ys[i])
            # 依遠近調整燈點大小（越往上方谷底越小）
            rad = 1 if y < int(h * 0.68) else 2
            warmth = rng.uniform(0.0, 1.0)
            col = (
                np.array([1.0, 0.78, 0.42], dtype=np.float32)
                if warmth > 0.35
                else np.array([1.0, 0.92, 0.76], dtype=np.float32)
            )
            brightness = rng.uniform(0.55, 1.0)
            cv2.circle(em, (x, y), rad, tuple((col * brightness).tolist()), -1, lineType=cv2.LINE_AA)

    # 加一層極細微柔和暈光
    glow = cv2.GaussianBlur(em, (0, 0), sigmaX=2.2, sigmaY=2.2)
    em_final = np.clip((em * 0.95 + glow * 0.65) * 255.0, 0, 255).astype(np.uint8)
    em_final[l2_a < 120] = 0
    Image.fromarray(em_final, "RGB").save(OUT_DIR / "L2_emissive.jpg", "JPEG", quality=90)
    print(f"[Local Emissive JPG] L2_emissive.jpg ({(OUT_DIR / 'L2_emissive.jpg').stat().st_size // 1024} KB, 0 API calls)")


def stage_package() -> None:
    cfg = {
        "scene_id": SCENE_ID,
        "asset_version": 1,
        "overscan_ratio": 1.22,
        "content_zoom": 1.0,
        "screen_physical_size_m": [0.95, 0.53],
        "default_eye_pos_m": [0.0, 0.0, 0.68],
        "viewing_zone": {
            "x_m": 0.35,
            "y_m": 0.2,
            "z_min_m": 0.55,
            "z_max_m": 1.5,
        },
        "environment": {
            "location_mode": "scene",
            "location": {
                "name": "Arakurayama Sengen Park, Fujiyoshida",
                "lat": 35.5012,
                "lon": 138.8014,
                "timezone": "Asia/Tokyo",
                "facing_azimuth_deg": 218,
            },
            "sync_real_time": False,
            "time_source": "viewer_clock",
            "weather_poll_interval_min": 15,
            "wind_playback_rate_range": [0.6, 1.5],
        },
        "layers": [
            {
                "id": "L1",
                "type": "image_plane",
                "src": "layers/L1.webp",
                "src_golden": "layers/L1_golden.jpg",
                "src_night": "layers/L1_night.jpg",
                "z_base": -40.0,
                "render_order": 10,
                "fog": 0.18,
                "night_exposure": 0.24,
                "visible": True,
            },
            {
                "id": "L2",
                "type": "image_plane",
                "src": "layers/L2.webp",
                "src_golden": "layers/L2_golden.jpg",
                "src_night": "layers/L2_night.jpg",
                "normal_map": "layers/L2_normal.webp",
                "emissive_map": "layers/L2_emissive.jpg",
                "z_base": -2.5,
                "render_order": 16,
                "fog": 0.05,
                "night_exposure": 0.15,
                "visible": True,
            },
            {
                "id": "L3",
                "type": "image_plane",
                "src": "layers/L3.webp",
                "src_golden": "layers/L3_golden.jpg",
                "src_night": "layers/L3_night.jpg",
                "normal_map": "layers/L3_normal.webp",
                "z_base": -1.1,
                "render_order": 22,
                "fog": 0.0,
                "night_exposure": 0.21,
                "visible": True,
            },
            {
                "id": "L4",
                "type": "image_plane",
                "src": "layers/L4.webp",
                "src_golden": "layers/L4_golden.jpg",
                "src_night": "layers/L4_night.jpg",
                "normal_map": "layers/L4_normal.webp",
                "z_base": -0.55,
                "render_order": 26,
                "fog": 0.0,
                "night_exposure": 0.21,
                "visible": True,
            },
            {
                "id": "L5",
                "type": "image_plane",
                "src": "layers/L5.webp",
                "src_golden": "layers/L5_golden.jpg",
                "src_night": "layers/L5_night.jpg",
                "normal_map": "layers/L5_normal.webp",
                "z_base": -0.18,
                "render_order": 30,
                "fog": 0.0,
                "night_exposure": 0.28,
                "motion": {"sway": 0.0035, "pivot": [0.2, 0.0], "period_s": 9.0},
                "visible": True,
            },
        ],
    }
    SCENE_DIR.mkdir(parents=True, exist_ok=True)
    (SCENE_DIR / "scene_config.json").write_text(json.dumps(cfg, indent=2, ensure_ascii=False), encoding="utf-8")

    # 註冊至 public/scenes/manifest.json（陣列格式）
    manifest_path = PROJECT_ROOT / "public" / "scenes" / "manifest.json"
    scenes = json.loads(manifest_path.read_text(encoding="utf-8"))
    entry = {"id": SCENE_ID, "name": "富士山・忠靈塔", "location": "Fujiyoshida, Japan"}
    if not any(s.get("id") == SCENE_ID for s in scenes):
        scenes.append(entry)
    manifest_path.write_text(json.dumps(scenes, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    total_kb = sum(p.stat().st_size for p in OUT_DIR.glob("*") if p.is_file()) // 1024
    print(f"[Packaged] {SCENE_DIR} | layers 總體積: {total_kb / 1024:.2f} MB")
    if USAGE_LOG.exists():
        records = json.loads(USAGE_LOG.read_text(encoding="utf-8"))
        c2k = sum(1 for r in records if r["image_size"] == "2K")
        c4k = sum(1 for r in records if r["image_size"] == "4K")
        print(f"[API Usage Summary] 總呼叫 {len(records)} 次 (2K: {c2k} 次, 4K: {c4k} 次)")


def stage_fix_night(api_key: str) -> None:
    """
    針對實機夜景 QA 的精準修復（僅花 1 次 2K API 呼叫）：
    1. 用 Nano Banana 3 產出語意精準的富士吉田城鎮夜景窗光／路燈遮罩（取代隨機圓點假燈）
    2. 純本地重算 L1_night.jpg：壓深火山岩坡與遠山暗部進深邃午夜藍，僅讓山頂積雪泛出清冷月光，消除灰白剪貼感
    3. 調整 scene_config.json（L1 fog: 0.10, night_exposure: 0.145, asset_version: 2）
    """
    target_size = (1920, 1080)

    # 1. 僅花 1 次 2K API：語意精準的 L2_emissive.jpg
    l2_opaque = WORK_DIR / "L2_opaque_in.jpg"
    make_clean_opaque_input(OUT_DIR / "L2.webp", l2_opaque)
    em_raw = WORK_DIR / "L2_emissive_ai_raw.png"
    p_emissive = (
        "Generate a photorealistic nighttime city-lights emissive light map strictly 100% pixel-aligned with this Fujiyoshida valley town photograph. "
        "CRITICAL RULES: "
        "- Make the ENTIRE sky, mountains, tree canopies, unlit roofs, and background 100% PURE SOLID BLACK RGB(0,0,0). "
        "- Illuminate ONLY real architectural house windows, cozy warm-amber streetlights tracing the actual winding town roads, "
        "and subtle warm light pools bouncing softly off nearby walls and streets — strictly following the real buildings and road layout in the valley town. "
        "- Lights in the far valley must be tiny, dense, soft clusters along streets; nearer houses show realistic small rectangular lit windows (NOT random floating round dots, NOT cyberpunk neon). "
        "- Keep all cherry blossom trees and forest areas 100% dark black. "
        f"100% pixel-perfect alignment. {NO_GLARE}"
    )
    call_banana3_logged(
        api_key,
        p_emissive,
        em_raw,
        stage="fix_night",
        name="L2_emissive_ai",
        input_image=l2_opaque,
        transparent=False,
        image_size="2K",
    )

    em_im = np.array(Image.open(em_raw).convert("RGB").resize(target_size, Image.Resampling.LANCZOS), dtype=np.float32)
    l2_a = np.array(Image.open(OUT_DIR / "L2.webp").convert("RGBA").resize(target_size, Image.Resampling.LANCZOS))[:, :, 3:4] / 255.0
    # 抑制 AI 在純黑處可能留下的微弱底噪（<16 歸零），保留真實窗光與街道暖暈
    luma_em = 0.299 * em_im[:, :, 0] + 0.587 * em_im[:, :, 1] + 0.114 * em_im[:, :, 2]
    clean_mask = np.clip((luma_em - 16.0) / 18.0, 0.0, 1.0)[:, :, None]
    em_clean = em_im * clean_mask * l2_a
    Image.fromarray(np.clip(em_clean, 0, 255).astype(np.uint8), "RGB").save(OUT_DIR / "L2_emissive.jpg", "JPEG", quality=90)
    print(f"[Fixed AI Emissive] L2_emissive.jpg ({(OUT_DIR / 'L2_emissive.jpg').stat().st_size // 1024} KB)")

    # 2. 純本地重算 L1_night.jpg：拉開富士山雪頂與深藍山體的真實月夜對比（0 API）
    rgba = np.array(Image.open(OUT_DIR / "L1.webp").convert("RGBA").resize(target_size, Image.Resampling.LANCZOS))
    rgb = rgba[:, :, :3].astype(np.float32) / 255.0
    alpha = rgba[:, :, 3]
    lin = srgb_to_linear(rgb)
    luma = 0.2126 * lin[:, :, 0] + 0.7152 * lin[:, :, 1] + 0.722 * 0.0 + 0.0722 * lin[:, :, 2]

    # 壓深中暗部火山岩坡與遠山，僅保留高反照率雪頂的清冷銀藍反光
    contrast = np.power(np.clip(luma, 1e-4, 1.0), 1.65) / np.maximum(luma, 1e-4)
    snow_mask = np.clip((luma - 0.36) / 0.35, 0.0, 1.0)[:, :, None]
    rock_tint = np.array([0.28, 0.42, 0.78], dtype=np.float32)
    snow_tint = np.array([0.72, 0.86, 1.18], dtype=np.float32)
    night_lin = lin * contrast[:, :, None] * (rock_tint * (1.0 - snow_mask) + snow_tint * snow_mask)
    night_srgb = np.clip(linear_to_srgb(night_lin) * 255.0, 0, 255).astype(np.uint8)
    night_bgr = edge_pad_rgb_by_alpha(cv2.cvtColor(night_srgb, cv2.COLOR_RGB2BGR), alpha, radius=16)
    Image.fromarray(cv2.cvtColor(night_bgr, cv2.COLOR_BGR2RGB), "RGB").save(OUT_DIR / "L1_night.jpg", "JPEG", quality=90)
    print("[Fixed Local L1 Night] L1_night.jpg (0 API calls)")

    # 3. 更新 scene_config.json：降低 L1 霧氣與夜間曝光避免發灰、遞增 asset_version
    cfg_path = SCENE_DIR / "scene_config.json"
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    cfg["asset_version"] = int(cfg.get("asset_version", 1)) + 1
    for layer in cfg.get("layers", []):
        if layer.get("id") == "L1":
            layer["fog"] = 0.10
            layer["night_exposure"] = 0.15
    cfg_path.write_text(json.dumps(cfg, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"[Updated Config] asset_version={cfg['asset_version']}, L1 fog=0.10, night_exposure=0.15")


def stage_polish_ai(api_key: str) -> None:
    """
    以 Gemini Nano Banana 3 乾淨重修品質（不用生硬直線淡出）：
    1. 乾淨重拆 L3（4K RGBA）：僅保留五重塔與緊鄰塔身的櫻花／杉木，徹底排除左下 L5 櫻枝與右上遠山斜坡
    2. 乾淨重拆 L2（2K RGBA）：還原銳利白樺樹與谷地城鎮，徹底排除左右兩側重複遠山斜坡
    3. 產出 L3 五重塔夜間古蹟打燈遮罩 L3_emissive.jpg（2K）
    4. 產出 L1..L5 真實黃昏夕陽重打光（5 張 2K，無炫光）
    """
    master_2k = WORK_DIR / "master_2k.jpg"

    # Step 1: 乾淨重拆 L2 (2K) 與 L3 (4K)
    p_l2 = (
        "Extract ONLY the midground Fujiyoshida valley town (tiled roofs, houses, winding streets) and the midground hillside cherry/pine/birch trees in the lower half, "
        "extending continuously down to the bottom edge onto a 100% true transparent RGBA background. "
        "COMPLETELY REMOVE the sky, Mount Fuji, AND ALL distant background mountain slopes/ridges on both the far left AND the far right (make everything above the valley town and midground tree crowns 100% transparent alpha = 0 so the distant mountain layer behind has ZERO duplicate ridges). "
        "COMPLETELY REMOVE the five-story Chureito Pagoda, the large left-center cherry tree trunk and its arching upper canopy, and the bottom-left-center foreground cherry blossom cluster; seamlessly inpaint the valley town and hillside trees behind them. "
        "Keep crisp natural tree edges (NO blurry smudging) and 100% pixel-perfect alignment with the input photograph."
    )
    p_l3 = (
        "Extract ONLY the five-story vermilion-red Chureito Pagoda on the right-center TOGETHER WITH ONLY the immediate cherry blossom trees and dark cedar foliage directly hugging and hiding the pagoda's base down to the bottom-right edge, "
        "onto a 100% true transparent RGBA background with crisp natural leaf/branch edges. "
        "COMPLETELY REMOVE: "
        "1) the entire foreground close-up pink cherry blossom branch/cluster on the bottom-left-center (x < 52%), "
        "2) the distant background mountain slope and white birch/pine ridge on the far upper-right, "
        "3) the Fujiyoshida valley town, Mount Fuji, the sky, and the left vertical cherry tree trunk. "
        "Keep razor-sharp pagoda eaves, natural organic cherry blossom borders (NO straight cut lines), and 100% pixel-perfect alignment with the input photograph."
    )

    with ThreadPoolExecutor(max_workers=2) as pool:
        f_l2 = pool.submit(
            call_banana3_logged,
            api_key,
            p_l2,
            WORK_DIR / "L2_clean_raw.png",
            stage="polish_ai",
            name="L2_clean",
            input_image=master_2k,
            transparent=True,
            image_size="2K",
        )
        f_l3 = pool.submit(
            call_banana3_logged,
            api_key,
            p_l3,
            WORK_DIR / "L3_clean_raw.png",
            stage="polish_ai",
            name="L3_clean",
            input_image=master_2k,
            transparent=True,
            image_size="4K",
        )
        f_l2.result()
        f_l3.result()

    clean_rgba_and_save_webp(WORK_DIR / "L2_clean_raw.png", (2720, 1530), OUT_DIR / "L2.webp")
    clean_rgba_and_save_webp(WORK_DIR / "L3_clean_raw.png", (3840, 2160), OUT_DIR / "L3.webp")

    # 同步更新本地法線與 L2_emissive Alpha 遮罩（0 API）
    stage_normals()
    em2_raw = WORK_DIR / "L2_emissive_ai_raw.png"
    if em2_raw.exists():
        em_im = np.array(Image.open(em2_raw).convert("RGB").resize((1920, 1080), Image.Resampling.LANCZOS), dtype=np.float32)
        l2_a = np.array(Image.open(OUT_DIR / "L2.webp").convert("RGBA").resize((1920, 1080), Image.Resampling.LANCZOS))[:, :, 3:4] / 255.0
        luma_em = 0.299 * em_im[:, :, 0] + 0.587 * em_im[:, :, 1] + 0.114 * em_im[:, :, 2]
        clean_mask = np.clip((luma_em - 16.0) / 18.0, 0.0, 1.0)[:, :, None]
        Image.fromarray(np.clip(em_im * clean_mask * l2_a, 0, 255).astype(np.uint8), "RGB").save(OUT_DIR / "L2_emissive.jpg", "JPEG", quality=90)

    # 重算 L2_night / L3_night（0 API）
    for lid in ("L2", "L3"):
        rgba = np.array(Image.open(OUT_DIR / f"{lid}.webp").convert("RGBA").resize((1920, 1080), Image.Resampling.LANCZOS))
        lin = srgb_to_linear(rgba[:, :, :3].astype(np.float32) / 255.0)
        alpha = rgba[:, :, 3]
        n_rgb = np.array(Image.open(OUT_DIR / f"{lid}_normal.webp").convert("RGB").resize((1920, 1080), Image.Resampling.LANCZOS), dtype=np.float32) / 255.0
        side_lit = np.clip((n_rgb[:, :, 0] * 2.0 - 1.0) * 0.5 + 0.5, 0.0, 1.0)
        night_lin = lin * np.array([0.64, 0.82, 1.24], dtype=np.float32) * (0.82 + 0.30 * side_lit[:, :, None])
        night_srgb = np.clip(linear_to_srgb(night_lin) * 255.0, 0, 255).astype(np.uint8)
        night_bgr = edge_pad_rgb_by_alpha(cv2.cvtColor(night_srgb, cv2.COLOR_RGB2BGR), alpha, radius=16)
        Image.fromarray(cv2.cvtColor(night_bgr, cv2.COLOR_BGR2RGB), "RGB").save(OUT_DIR / f"{lid}_night.jpg", "JPEG", quality=90)

    # Step 2: AI 真實黃昏重打光（5 張 2K）+ L3 五重塔夜間打燈遮罩（1 張 2K），併發 3
    layer_desc = {
        "L1": "distant snow-capped Mount Fuji and hazy mountain foothills (warm golden-pink alpenglow sunset on the snow ridges, deep violet-blue mountain shadows)",
        "L2": "Fujiyoshida valley town tiled roofs and hillside trees in warm late-afternoon golden-hour sunset light",
        "L3": "vermilion five-story Chureito Pagoda and surrounding pink cherry blossoms in warm golden-hour sunset light with glowing sunlit eaves and translucent warm-lit sakura petals",
        "L4": "foreground dark-barked Japanese cherry tree trunk and arching pink cherry blossom canopy in warm golden-hour sunset light with glowing backlit sakura petals",
        "L5": "extreme foreground close-up pink cherry blossom branch in warm golden-hour sunset light with delicate translucent sunlit petals",
    }

    with ThreadPoolExecutor(max_workers=3) as pool:
        futs = {}
        for lid, desc in layer_desc.items():
            opaque_in = WORK_DIR / f"{lid}_polish_opaque.jpg"
            make_clean_opaque_input(OUT_DIR / f"{lid}.webp", opaque_in)
            raw_g = WORK_DIR / f"{lid}_golden_ai_raw.png"
            p_g = (
                f"Relight this isolated layer ({desc}) into photorealistic warm golden-hour sunset lighting "
                f"(directional warm amber-gold sunlight from the side, natural warm highlights, soft cool-violet shadows). "
                f"Keep the flat neutral gray background completely plain and untouched. "
                f"Keep 100% pixel-perfect geometry and alignment with the input image. {NO_GLARE}"
            )
            fut = pool.submit(
                call_banana3_logged,
                api_key,
                p_g,
                raw_g,
                stage="polish_ai",
                name=f"{lid}_golden_ai",
                input_image=opaque_in,
                transparent=False,
                image_size="2K",
            )
            futs[fut] = (lid, raw_g)

        l3_opaque = WORK_DIR / "L3_polish_opaque.jpg"
        if not l3_opaque.exists():
            make_clean_opaque_input(OUT_DIR / "L3.webp", l3_opaque)
        em3_raw = WORK_DIR / "L3_emissive_ai_raw.png"
        p_em3 = (
            "Generate a photorealistic nighttime architectural uplighting emissive mask strictly 100% pixel-aligned with this Chureito Pagoda layer. "
            "Make the ENTIRE background, surrounding trees, and unlit areas 100% PURE SOLID BLACK RGB(0,0,0). "
            "Illuminate ONLY the five-story Chureito Pagoda itself with tasteful, realistic warm golden-amber Japanese heritage spotlight uplighting "
            "(soft warm light grazing the white plaster walls, vermilion pillars, and undersides of the tiered pagoda eaves, just like real Arakurayama Sengen Park night illumination). "
            f"Keep all cherry trees and foliage dark black except a tiny gentle warm bounce right next to the pagoda base. {NO_GLARE}"
        )
        fut_em3 = pool.submit(
            call_banana3_logged,
            api_key,
            p_em3,
            em3_raw,
            stage="polish_ai",
            name="L3_emissive_ai",
            input_image=l3_opaque,
            transparent=False,
            image_size="2K",
        )

        for fut in as_completed(futs):
            lid, raw_g = futs[fut]
            fut.result()
            postprocess_variant(raw_g, OUT_DIR / f"{lid}.webp", OUT_DIR / f"{lid}_golden.jpg", target_size=(1920, 1080))

        fut_em3.result()
        em3 = np.array(Image.open(em3_raw).convert("RGB").resize((1920, 1080), Image.Resampling.LANCZOS), dtype=np.float32)
        l3_a = np.array(Image.open(OUT_DIR / "L3.webp").convert("RGBA").resize((1920, 1080), Image.Resampling.LANCZOS))[:, :, 3:4] / 255.0
        luma3 = 0.299 * em3[:, :, 0] + 0.587 * em3[:, :, 1] + 0.114 * em3[:, :, 2]
        m3 = np.clip((luma3 - 18.0) / 20.0, 0.0, 1.0)[:, :, None]
        # 適度節制亮度避免在 Shader *1.2 後過曝
        Image.fromarray(np.clip(em3 * m3 * l3_a * 0.72, 0, 255).astype(np.uint8), "RGB").save(OUT_DIR / "L3_emissive.jpg", "JPEG", quality=90)
        print(f"[Saved AI Emissive] L3_emissive.jpg ({(OUT_DIR / 'L3_emissive.jpg').stat().st_size // 1024} KB)")

    # 更新 scene_config.json：加上 L3_emissive.jpg 並遞增 asset_version
    cfg_path = SCENE_DIR / "scene_config.json"
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    cfg["asset_version"] = int(cfg.get("asset_version", 5)) + 1
    for layer in cfg.get("layers", []):
        if layer.get("id") == "L3":
            layer["emissive_map"] = "layers/L3_emissive.jpg"
    cfg_path.write_text(json.dumps(cfg, indent=2, ensure_ascii=False), encoding="utf-8")
    render_parallax_qa()
    print(f"[Polish AI Done] asset_version={cfg['asset_version']}")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--stage",
        required=True,
        choices=["base", "outpaint", "split", "relight", "normals", "package", "qa", "fix_night", "polish_ai"],
    )
    args = parser.parse_args()

    if args.stage == "package":
        stage_package()
        return
    if args.stage == "qa":
        render_parallax_qa()
        return

    api_key = load_api_key()
    if args.stage == "base":
        stage_base(api_key)
    elif args.stage == "outpaint":
        stage_outpaint(api_key)
    elif args.stage == "split":
        stage_split(api_key)
    elif args.stage == "relight":
        stage_relight(api_key)
    elif args.stage == "normals":
        stage_normals(api_key)
    elif args.stage == "fix_night":
        stage_fix_night(api_key)
    elif args.stage == "polish_ai":
        stage_polish_ai(api_key)


if __name__ == "__main__":
    main()

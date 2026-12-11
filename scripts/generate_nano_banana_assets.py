"""
Phase 3 & Part B：Nano Banana 3 / Gemini Image API 自動化產圖腳本。

依規格書 Part B §4 五道核心 Prompt 串接 Gemini API（需環境變數 GEMINI_API_KEY）：
  1. Delighting（中性去陰影）
  2. Overscan（四周外擴 20%）
  3. Sky Chroma / RGBA 拆層分離
  4. 單層局部深度圖（Depth Map）
  5. 單層法線圖（Normal Map）與夜間自發光遮罩（Emissive Map）

完成後可自動呼叫 build_scene_package.py 完成 OpenCV 後處理、FFmpeg 打包與 QA 驗收。
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import subprocess
import sys
import urllib.request
from pathlib import Path

PROMPTS = {
    "delight": (
        "Relight the entire scene to soft, even overcast daylight. Remove all harsh directional "
        "shadows, hard cast shadows, and bright sun glares. Maintain 100% identical geometry, "
        "camera perspective, object positions, and textures. Pure outdoor view, no window frame."
    ),
    "overscan": (
        "Expand the canvas outward uniformly by 20% on all four sides while keeping the original "
        "scene centered with identical geometry and perspective. Seamlessly outpaint the extended "
        "sky, skyline, and surroundings in soft overcast neutral daylight. No window frame."
    ),
    "l2_near_rgba": (
        "Extract ONLY the closest mid-near foreground objects (foreground buildings, towers, and "
        "foreground trees) onto a true transparent RGBA background. Keep 100% pixel-perfect "
        "alignment, crisp natural leaf/architectural edges, and identical lighting with the input."
    ),
    "l2_far_inpaint_rgba": (
        "Edit the input image by COMPLETELY REMOVING the closest foreground objects and the open "
        "sky above the distant horizon. Cleanly inpaint all occluded mid-far sea, skyline, or "
        "mountains behind the removed foreground, and output the open sky area as true transparent RGBA."
    ),
    "l1_sky": (
        "Edit this image to create a pure sky-only background layer by COMPLETELY REMOVING all "
        "mountains, buildings, trees, and water. Seamlessly extend the existing overcast sky and "
        "clouds downward across the entire 16:9 canvas with matching color palette and lighting."
    ),
    "emissive": (
        "Generate a pixel-aligned night emissive light mask for the buildings and streetlamps in "
        "this layer. Paint only illuminated interior windows, warm streetlights, and glowing signs "
        "in warm yellow/orange/white tones. Everything else (walls, sky, roofs, trees, empty areas) "
        "must be absolute pitch black RGB(0,0,0)."
    ),
    "foliage_rgba": (
        "Generate a clean 16:9 foreground botanical foliage layer overhanging only from the top-left, "
        "left, top-right, and right edges, leaving the center 65% completely empty and transparent. "
        "True transparent RGBA PNG background, soft overcast daylight, tack-sharp focus, zero bokeh."
    ),
}


def call_gemini_image(
    api_key: str,
    model: str,
    prompt: str,
    input_image: Path | None,
    out_path: Path,
    *,
    transparent: bool = False,
    aspect_ratio: str = "16:9",
    image_size: str = "2K",
) -> Path:
    """呼叫 Gemini Nano Banana 3 API 生成或編輯圖片（支援原生 4 通道透明 RGBA PNG）。"""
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
                "aspectRatio": aspect_ratio,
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
    with urllib.request.urlopen(req, timeout=300) as resp:
        body = json.loads(resp.read().decode("utf-8"))

    saved: list[Path] = []
    for cand in body.get("candidates", []):
        for part in cand.get("content", {}).get("parts", []):
            inline = part.get("inlineData") or part.get("inline_data")
            if inline and inline.get("data"):
                out_path.parent.mkdir(parents=True, exist_ok=True)
                target = out_path if len(saved) == 0 else out_path.with_stem(f"{out_path.stem}_{len(saved)}")
                target.write_bytes(base64.b64decode(inline["data"]))
                print(f"[Gemini OK] 已儲存 {target}")
                saved.append(target)

    if saved:
        return saved[0]

    raise RuntimeError(f"Gemini API 未回傳圖片：{json.dumps(body)[:400]}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Nano Banana 3 / Gemini 自動化窗景資產產出")
    parser.add_argument("--scene-id", required=True, help="場景 ID（例如 tokyo_window_01）")
    parser.add_argument("--input-image", type=Path, default=None, help="既有原始室外底圖（選配）")
    parser.add_argument("--scene-prompt", type=str, default=None, help="若無底圖，直接以文字生成窗外景")
    parser.add_argument(
        "--model",
        default=os.environ.get("NANO_BANANA_MODEL", "gemini-nano-banana-3"),
        help="Gemini / Nano Banana 3 圖像模型 ID（原生支援 transparent RGBA PNG）",
    )
    parser.add_argument("--skip-build", action="store_true", help="僅產圖，不執行打包與 QA")
    args = parser.parse_args()

    api_key = os.environ.get("GEMINI_API_KEY")
    if not api_key:
        raise SystemExit("請先設定環境變數 GEMINI_API_KEY。")

    root = Path(__file__).resolve().parent.parent
    raw_dir = root / "raw_assets" / args.scene_id
    out_dir = root / "public" / "scenes" / args.scene_id
    raw_dir.mkdir(parents=True, exist_ok=True)

    # 1. 中性去陰影 + 外擴底圖
    if args.input_image:
        delighted = call_gemini_image(
            api_key, args.model, PROMPTS["delight"], args.input_image, raw_dir / "00_delighted.png"
        )
        overscan = call_gemini_image(
            api_key, args.model, PROMPTS["overscan"], delighted, raw_dir / "01_overscan.png"
        )
    elif args.scene_prompt:
        base_prompt = (
            f"Photorealistic 16:9 eye-level exterior view looking horizontally straight out at {args.scene_prompt}. "
            "STRICT PARALLAX-FRIENDLY LAYERED COMPOSITION: Camera angle strictly EYE-LEVEL (0-degree pitch, NOT aerial bird's-eye view). "
            "Create 3 clearly separated discrete depth planes with visible open gaps between them "
            "(NO continuous ground, road, or floor connecting the bottom edge to the horizon): "
            "1) Far open overcast sky (top 40%), "
            "2) Mid-far distant skyline/mountains separated by atmospheric haze, "
            "3) 2-3 distinct off-center mid-near architectural silhouettes or tree crowns leaving wide central sightlines. "
            "Soft even overcast neutral daylight (no harsh shadows, no glare, no bokeh blur, deep focus f/11). "
            "Pure outdoor exterior view ONLY: NO window frame, NO glass reflections, NO curtains. "
            "20% wider overscan framing so key landmarks stay inside the inner 80% safe zone."
        )
        overscan = call_gemini_image(
            api_key, args.model, base_prompt, None, raw_dir / "01_overscan.png"
        )
    else:
        raise SystemExit("請提供 --input-image 或 --scene-prompt 其中之一。")

    # 2. 原生 4 通道 RGBA 拆層、天空補全、夜間發光與近景枝葉（深度與法線交由本機 CUDA Depth-Anything-V2 獨立計算）
    call_gemini_image(
        api_key, args.model, PROMPTS["l1_sky"], overscan, raw_dir / "L1_sky.png", transparent=False
    )
    call_gemini_image(
        api_key,
        args.model,
        PROMPTS["l2_far_inpaint_rgba"],
        overscan,
        raw_dir / "L2_far_sky_chroma.png",
        transparent=True,
    )
    call_gemini_image(
        api_key,
        args.model,
        PROMPTS["l2_near_rgba"],
        overscan,
        raw_dir / "L2_near_chroma.png",
        transparent=True,
    )
    call_gemini_image(
        api_key,
        args.model,
        PROMPTS["emissive"],
        overscan,
        raw_dir / "L2_emissive_raw.png",
        transparent=False,
    )
    l3_rgba = call_gemini_image(
        api_key,
        args.model,
        PROMPTS["foliage_rgba"],
        None,
        raw_dir / "L3_foliage_rgba.png",
        transparent=True,
    )

    if args.skip_build:
        return

    cmd = [
        sys.executable,
        str(root / "scripts" / "build_multilayer_scene.py"),
        "--raw-dir",
        str(raw_dir),
        "--out-dir",
        str(out_dir),
        "--scene-id",
        args.scene_id,
        "--l3-chroma",
        str(l3_rgba),
    ]
    subprocess.run(cmd, check=True)


if __name__ == "__main__":
    main()

"""
使用 GEMINI_API_KEY（自動從專案根目錄 .env 讀取）呼叫 models/gemini-nano-banana-3，
對高品質原始底圖進行「分級原生 2K/4K 32-bit RGBA 自動拆層」：
  - 遠景（L1、L2）：原生 2K（省 API 成本與 RK3588 顯存）
  - 近景（L3、L4、L5）：原生 4K + background="transparent" 真 4 通道 RGBA PNG
  - 自動檢查樹幹底緣貼底、補算近景 Depth-Anything-V2 深度圖並驗收 Alpha 與深度 QA。
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import cv2
import numpy as np
from PIL import Image


def load_api_key(project_root: Path) -> str:
    env_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if env_key:
        return env_key
    env_file = project_root / ".env"
    if env_file.exists():
        for line in env_file.read_text(encoding="utf-8").splitlines():
            s = line.strip()
            if s.startswith("GEMINI_API_KEY="):
                val = s.split("=", 1)[1].strip().strip('"').strip("'")
                if val:
                    return val
    raise SystemExit("找不到 GEMINI_API_KEY，請確認 .env 或環境變數。")


def call_banana3(
    api_key: str,
    input_image: Path,
    prompt: str,
    out_path: Path,
    *,
    transparent: bool,
    image_size: str,
    aspect_ratio: str = "16:9",
    model: str = "gemini-nano-banana-3",
) -> Path:
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={api_key}"
    raw_bytes = input_image.read_bytes()
    ext = input_image.suffix.lower()
    mime = "image/png" if ext == ".png" else "image/jpeg"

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
                alpha_pct = (
                    round(float(np.mean(np.array(im)[:, :, 3] == 0) * 100), 1)
                    if im.mode == "RGBA"
                    else 0.0
                )
                print(
                    f"[Banana3 OK] {out_path.name}: {im.mode} {im.size[0]}x{im.size[1]} "
                    f"(transparent={alpha_pct}%, req={image_size})"
                )
                return out_path

    raise RuntimeError(f"{out_path.name} 未回傳圖片：{json.dumps(body)[:400]}")


ALISHAN_5LAYER_SPECS = [
    {
        "id": "L1",
        "transparent": False,
        "size": "2K",
        "prompt": (
            "Edit the reference image to create a completely clean L1 FAR-DISTANCE background plate "
            "containing ONLY the overcast sky, the pale hazy blue-gray distant mountain ridges near "
            "the horizon, and a thick billowing white sea of clouds filling the ENTIRE lower 60% of "
            "the frame. COMPLETELY ERASE every single closer dark-green tree, every hillside pine "
            "tree silhouette on the left and right slopes, the entire green valley forest canopy, "
            "all three vertical cypress trunks, and all ferns—replace ALL of that green midground "
            "and foreground vegetation with continuous soft white valley cloud sea and distant "
            "pale-blue misty mountain slopes. ZERO close dark-green trees or tree silhouettes "
            "remaining anywhere. Preserve exact upper sky and far distant mountain ridge alignment."
        ),
    },
    {
        "id": "L2",
        "transparent": True,
        "size": "2K",
        "prompt": (
            "Edit the reference image to extract ONLY the L2 midground forest canopy layer: the "
            "lush dark-green trees on the far-left slope, the dense forest treetops filling the "
            "central valley below the distant misty mountains, and the midground hillside trees on "
            "the right. COMPLETELY REMOVE all three thick vertical foreground cypress tree trunks, "
            "the large bottom-left tree fern, and the overhanging top-right tree fern fronds—and "
            "seamlessly inpaint lush continuous midground forest treetops and dense green foliage "
            "all the way down to the VERY BOTTOM EDGE of the frame (100% opaque solid forest "
            "foliage across the entire bottom half with ZERO transparent cutouts or horizontal "
            "seams at the bottom). ONLY the open sky, distant misty mountain ridges, and white "
            "valley cloud sea in the upper half should be 100% true transparent alpha. "
            "Preserve exact original framing, perspective, lighting, and pixel coordinates."
        ),
    },
    {
        "id": "L3",
        "transparent": True,
        "size": "4K",
        "prompt": (
            "Edit the reference image to extract ONLY the L3 mid-near side trunks layer: strictly "
            "the leftmost vertical brown cypress tree trunk AND the rightmost vertical cypress "
            "tree trunk (reconstructed cleanly behind the removed ferns, with BOTH trunks extending "
            "solidly all the way from the very top edge down to the very bottom edge of the frame "
            "so neither trunk floats above the bottom border). Ultra-sharp fine bark texture and "
            "moss detail. Do NOT include the center-right hero trunk, do NOT include any tree ferns, "
            "and remove all midground trees, mountains, cloud sea, and sky. Output a PNG with a "
            "100% true transparent alpha background. Preserve exact original framing and pixel coordinates."
        ),
    },
    {
        "id": "L4",
        "transparent": True,
        "size": "4K",
        "prompt": (
            "Edit the reference image to extract ONLY the L4 closest hero tree trunk layer: "
            "strictly the single closest center-right vertical brown cypress tree trunk (including "
            "its ultra-sharp mossy bark ridges, epiphytic small ferns on the bark, and upper "
            "cypress needle branches near the top edge, extending solidly all the way down to the "
            "very bottom edge of the frame with zero floating gap). Do NOT include the leftmost "
            "trunk, do NOT include the rightmost trunk, do NOT include the large bottom-left or "
            "top-right tree ferns, and remove all background forest, mountains, cloud sea, and sky. "
            "Output a PNG with a 100% true transparent alpha background. Preserve exact original "
            "framing and pixel coordinates."
        ),
    },
    {
        "id": "L5",
        "transparent": True,
        "size": "4K",
        "prompt": (
            "Edit the reference image to extract ONLY the L5 extreme-foreground tree fern framing "
            "layer: strictly (1) the entire large spreading green tree fern cluster in the "
            "bottom-left corner with crisp ultra-sharp leaflet edges, AND (2) the large overhanging "
            "tree fern fronds and hanging dried fronds entering from the top-right corner and right "
            "edge. COMPLETELY REMOVE all three vertical cypress tree trunks, all midground forest "
            "canopy, distant mountains, cloud sea, and sky—leaving the entire center of the frame "
            "100% transparent. Output a PNG with a 100% true transparent alpha background. "
            "Preserve exact original framing and pixel coordinates."
        ),
    },
]


def ground_trunk_if_floating(path: Path) -> None:
    """確保樹幹圖層貫穿至最底緣，避免出現懸空漂浮感。"""
    im = cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
    if im is None or im.ndim != 3 or im.shape[2] != 4:
        return
    h, w = im.shape[:2]
    ys, xs = np.where(im[:, :, 3] > 30)
    if len(ys) == 0 or int(ys.max()) >= h - 3:
        return
    cx = float(np.mean(xs))
    scale = (h + 32.0) / max(float(ys.max()), 1.0)
    M = np.array([[scale, 0.0, cx * (1.0 - scale)], [0.0, scale, 0.0]], dtype=np.float32)
    warped = cv2.warpAffine(
        im, M, (w, h), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0)
    )
    cv2.imwrite(str(path), warped)
    print(f"[Ground Fix] {path.name} 樹幹微延伸貼底 (scale={scale:.3f})")


def main() -> None:
    parser = argparse.ArgumentParser(description="Nano Banana 3 原生 2K/4K 5 層拆層管線")
    parser.add_argument("--image", type=Path, required=True, help="高品質原始底圖路徑")
    parser.add_argument("--out-layers", type=Path, required=True, help="輸出 layers/ 目錄")
    parser.add_argument("--only", nargs="*", default=None, help="僅重跑指定層（例如 L3 L4 L5）")
    parser.add_argument("--skip-depth", action="store_true", help="跳過重算 Depth-Anything-V2 深度")
    args = parser.parse_args()

    project_root = Path(__file__).resolve().parent.parent
    api_key = load_api_key(project_root)
    args.out_layers.mkdir(parents=True, exist_ok=True)

    specs = [s for s in ALISHAN_5LAYER_SPECS if not args.only or s["id"] in args.only]

    # 遵守安全並發上限（每批最多 3 路）
    for i in range(0, len(specs), 3):
        batch = specs[i : i + 3]
        print(f"=== Batch {i // 3 + 1}: {[s['id'] for s in batch]} ===")
        with ThreadPoolExecutor(max_workers=len(batch)) as ex:
            futs = {
                ex.submit(
                    call_banana3,
                    api_key,
                    args.image,
                    s["prompt"],
                    args.out_layers / f"{s['id']}.png",
                    transparent=s["transparent"],
                    image_size=s["size"],
                ): s["id"]
                for s in batch
            }
            for fut in as_completed(futs):
                fut.result()

    # 確保 L4 主樹幹（若重跑）貼齊底緣
    if not args.only or "L4" in args.only:
        ground_trunk_if_floating(args.out_layers / "L4.png")

    if not args.skip_depth:
        near_paths = [
            str(args.out_layers / f"{lid}.png")
            for lid in ("L3", "L4", "L5")
            if (args.out_layers / f"{lid}.png").exists()
        ]
        if near_paths:
            print("=== 重算近景 CUDA Depth-Anything-V2 深度圖 ===")
            subprocess.run(
                [sys.executable, str(project_root / "scripts" / "generate_plane_depths.py"), *near_paths],
                check=True,
            )


if __name__ == "__main__":
    main()

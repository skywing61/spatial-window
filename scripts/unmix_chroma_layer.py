"""
把洋紅底（#FF00FF）的前景圖，轉成乾淨的 RGBA 透明 PNG（過渡用工具）。

舊流程是「洋紅距離 → alpha」再壓紅藍通道，半透明葉緣會留下紫邊。
這支改用合成方程式反解前景色：
    C = a·F + (1 − a)·M   →   F = (C − (1 − a)·M) / a
其中 M 是實際量到的背景洋紅色，所以葉緣的洋紅成分會被扣掉，而不是只壓暗。

有 Nano Banana 3 直接輸出的透明 PNG 時就不需要這支，直接把 PNG 放進場景資料夾即可。

只用 Python 標準函式庫與系統的 ffmpeg（讀 JPG、寫 PNG），不需要額外安裝套件。

用法：
    python scripts/unmix_chroma_layer.py raw_assets/london_window_01/L3_foliage_chroma.jpg \
        public/scenes/london_window_01/layers/L3_ivy.png --size 1920x1080
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from array import array
from pathlib import Path


def probe_size(path: Path) -> tuple[int, int]:
    out = subprocess.run(
        [
            "ffprobe", "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=width,height", "-of", "json", str(path),
        ],
        check=True, capture_output=True, text=True,
    ).stdout
    s = json.loads(out)["streams"][0]
    return int(s["width"]), int(s["height"])


def read_rgb(path: Path, size: tuple[int, int] | None = None) -> tuple[int, int, bytes]:
    w, h = probe_size(path)
    vf: list[str] = []
    if size:
        w, h = size
        vf = ["-vf", f"scale={w}:{h}:flags=lanczos"]
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(path), *vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        check=True, capture_output=True,
    ).stdout
    if len(raw) != w * h * 3:
        raise RuntimeError(f"讀取 {path} 失敗：大小不符")
    return w, h, raw


def write_rgba(path: Path, w: int, h: int, data: bytearray) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [
            "ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgba",
            "-s", f"{w}x{h}", "-i", "-", "-frames:v", "1", "-pix_fmt", "rgba", str(path),
        ],
        input=bytes(data), check=True,
    )


def measure_background(raw: bytes, n: int) -> tuple[float, float, float]:
    """取「明顯是洋紅」的像素平均，當作背景色 M（JPG 的洋紅常不是純 255,0,255）。"""
    sr = sg = sb = 0.0
    cnt = 0
    for i in range(0, n * 3, 3 * 7):
        r, g, b = raw[i], raw[i + 1], raw[i + 2]
        if min(r, b) - g > 170:
            sr += r
            sg += g
            sb += b
            cnt += 1
    if cnt == 0:
        return 255.0, 0.0, 255.0
    return sr / cnt, sg / cnt, sb / cnt


def box_blur_3x3(src: array, w: int, h: int) -> array:
    out = array("f", src)
    for y in range(1, h - 1):
        row = y * w
        for x in range(1, w - 1):
            i = row + x
            out[i] = (
                src[i - w - 1] + src[i - w] + src[i - w + 1]
                + src[i - 1] + src[i] + src[i + 1]
                + src[i + w - 1] + src[i + w] + src[i + w + 1]
            ) / 9.0
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("src", type=Path, help="洋紅底的前景圖（JPG / PNG）")
    ap.add_argument("dst", type=Path, help="輸出的 RGBA PNG")
    ap.add_argument("--lo", type=float, default=0.12, help="洋紅比例低於此值視為完全不透明（0..1）")
    ap.add_argument("--hi", type=float, default=0.82, help="洋紅比例高於此值視為完全透明（0..1）")
    ap.add_argument("--size", default="", help="先縮放到指定大小，例如 1920x1080")
    args = ap.parse_args()

    size = tuple(int(v) for v in args.size.lower().split("x")) if args.size else None
    w, h, raw = read_rgb(args.src, size)  # type: ignore[arg-type]
    n = w * h
    mr, mg, mb = measure_background(raw, n)
    bg_score = max(min(mr, mb) - mg, 1.0)
    print(f"背景洋紅 M ≈ ({mr:.0f}, {mg:.0f}, {mb:.0f})，影像 {w}x{h}", file=sys.stderr)

    # 1. 洋紅比例 → alpha（以實際背景色正規化）
    alpha = array("f", bytes(4 * n))
    span = max(args.hi - args.lo, 1e-3)
    for p in range(n):
        i = p * 3
        r, g, b = raw[i], raw[i + 1], raw[i + 2]
        k = (min(r, b) - g) / bg_score  # 背景 ≈ 1，綠葉 ≤ 0
        t = (k - args.lo) / span
        alpha[p] = 1.0 - (0.0 if t < 0.0 else 1.0 if t > 1.0 else t)

    # 2. 輕微平滑 alpha，壓掉 JPG 方塊雜訊（只影響邊緣過渡）
    alpha = box_blur_3x3(alpha, w, h)

    # 3. 依合成方程式反解前景色，並對殘餘洋紅做上限鉗制
    out = bytearray(4 * n)
    for p in range(n):
        a = alpha[p]
        o = p * 4
        if a < 0.02:
            continue  # 完全透明：RGB 留 0，播放器會預乘 Alpha，不影響內插
        i = p * 3
        inv = 1.0 - a
        r = (raw[i] - inv * mr) / a
        g = (raw[i + 1] - inv * mg) / a
        b = (raw[i + 2] - inv * mb) / a
        if a < 0.98:
            # 葉緣：紅、藍不得同時高過綠（洋紅特徵）
            cap = max(g, 0.0) * 1.02
            if r > cap and b > cap:
                r = min(r, cap)
                b = min(b, cap)
        out[o] = 0 if r < 0 else 255 if r > 255 else int(r + 0.5)
        out[o + 1] = 0 if g < 0 else 255 if g > 255 else int(g + 0.5)
        out[o + 2] = 0 if b < 0 else 255 if b > 255 else int(b + 0.5)
        out[o + 3] = int(min(a, 1.0) * 255 + 0.5)

    write_rgba(args.dst, w, h, out)
    print(f"已輸出 {args.dst}", file=sys.stderr)


if __name__ == "__main__":
    main()

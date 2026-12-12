"""
純 PyTorch CUDA 4K AI 超解析度升頻工具（使用官方 Real-ESRGAN SRVGGNetCompact / realesr-general-x4v3）。
無需 basicsr（避免 Python 3.11 / 新版 torchvision 相容性問題），支援：
  - 32-bit RGBA PNG：RGB 走 AI 4x 超分（先做 Edge Padding 防透明邊緣溢色）+ Alpha 獨立銳利化升頻，縮放至目標 4K (3840x2160)
  - 24-bit RGB PNG（如 Normal Map）：AI 4x 超分後正規化法線向量，透明區鎖回 (128,128,255)
"""

from __future__ import annotations

import argparse
import urllib.request
from pathlib import Path

import cv2
import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

from build_scene_package import edge_pad_rgb

MODEL_URL = (
    "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-general-x4v3.pth"
)
CACHE_PATH = Path.home() / ".cache" / "realesrgan" / "realesr-general-x4v3.pth"


class SRVGGNetCompact(nn.Module):
    """官方 Real-ESRGAN v0.2.5.0 realesr-general-x4v3 輕量高速 4x 超分網路。"""

    def __init__(self, num_in_ch=3, num_out_ch=3, num_feat=64, num_conv=32, upscale=4):
        super().__init__()
        self.upscale = upscale
        self.body = nn.ModuleList()
        self.body.append(nn.Conv2d(num_in_ch, num_feat, 3, 1, 1))
        self.body.append(nn.PReLU(num_parameters=num_feat))
        for _ in range(num_conv):
            self.body.append(nn.Conv2d(num_feat, num_feat, 3, 1, 1))
            self.body.append(nn.PReLU(num_parameters=num_feat))
        self.body.append(nn.Conv2d(num_feat, num_out_ch * upscale * upscale, 3, 1, 1))
        self.upsampler = nn.PixelShuffle(upscale)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        out = x
        for layer in self.body:
            out = layer(out)
        out = self.upsampler(out)
        base = F.interpolate(x, scale_factor=self.upscale, mode="nearest")
        return out + base


def load_upscaler(device: torch.device) -> SRVGGNetCompact:
    CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
    if not CACHE_PATH.exists():
        print(f"[Real-ESRGAN] 下載官方 4x 模型權重至 {CACHE_PATH} ...")
        urllib.request.urlretrieve(MODEL_URL, str(CACHE_PATH))

    model = SRVGGNetCompact(num_in_ch=3, num_out_ch=3, num_feat=64, num_conv=32, upscale=4)
    state = torch.load(str(CACHE_PATH), map_location="cpu", weights_only=True)
    params = state.get("params") or state.get("params_ema") or state
    model.load_state_dict(params, strict=True)
    model.eval().to(device)
    if device.type == "cuda":
        model.half()
    return model


@torch.no_grad()
def run_tiled_sr(
    model: SRVGGNetCompact, rgb: np.ndarray, device: torch.device, tile: int = 512, pad: int = 24
) -> np.ndarray:
    """分塊推論避免爆顯存，支援任意解析度輸入。"""
    h, w, _ = rgb.shape
    scale = model.upscale
    out = np.zeros((h * scale, w * scale, 3), dtype=np.uint8)
    use_half = device.type == "cuda"

    for y0 in range(0, h, tile):
        for x0 in range(0, w, tile):
            y1 = min(y0 + tile, h)
            x1 = min(x0 + tile, w)
            yp0, yp1 = max(0, y0 - pad), min(h, y1 + pad)
            xp0, xp1 = max(0, x0 - pad), min(w, x1 + pad)

            patch = rgb[yp0:yp1, xp0:xp1].astype(np.float32) / 255.0
            t = torch.from_numpy(patch).permute(2, 0, 1).unsqueeze(0).to(device)
            if use_half:
                t = t.half()
            sr = model(t).float().clamp(0.0, 1.0)[0].permute(1, 2, 0).cpu().numpy()
            sr_u8 = (sr * 255.0 + 0.5).astype(np.uint8)

            cy0 = (y0 - yp0) * scale
            cy1 = cy0 + (y1 - y0) * scale
            cx0 = (x0 - xp0) * scale
            cx1 = cx0 + (x1 - x0) * scale
            out[y0 * scale : y1 * scale, x0 * scale : x1 * scale] = sr_u8[cy0:cy1, cx0:cx1]

    return out


def upscale_rgba_4k(
    model: SRVGGNetCompact, device: torch.device, path: Path, target_size: tuple[int, int]
) -> None:
    img = cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
    if img is None or img.ndim != 3 or img.shape[2] != 4:
        raise ValueError(f"必須是 4 通道 RGBA PNG：{path}")

    rgb = cv2.cvtColor(img[:, :, :3], cv2.COLOR_BGR2RGB)
    alpha = img[:, :, 3]

    # 先對透明邊緣做 Edge Padding，避免 4x 超分捲入黑色背景邊
    rgb_padded = edge_pad_rgb(rgb, alpha, radius=6)
    sr_rgb_4x = run_tiled_sr(model, rgb_padded, device)

    # Alpha 也用 3 通道灰階走一次 AI 超分，讓蕨類細葉與樹皮輪廓同步變銳利！
    alpha_3ch = np.dstack([alpha, alpha, alpha])
    sr_alpha_4x = run_tiled_sr(model, alpha_3ch, device)[:, :, 0]

    tw, th = target_size
    final_rgb = cv2.resize(sr_rgb_4x, (tw, th), interpolation=cv2.INTER_AREA)
    final_alpha = cv2.resize(sr_alpha_4x, (tw, th), interpolation=cv2.INTER_AREA)
    # 清除微弱殘留雜點
    final_alpha[final_alpha < 4] = 0

    out_bgra = np.dstack([final_rgb[:, :, ::-1], final_alpha])
    cv2.imwrite(str(path), out_bgra)
    print(f"[4K RGBA OK] {path.name}: {img.shape[1]}x{img.shape[0]} -> {tw}x{th}")


def upscale_normal_4k(
    model: SRVGGNetCompact,
    device: torch.device,
    normal_path: Path,
    ref_rgba_path: Path,
    target_size: tuple[int, int],
) -> None:
    n_bgr = cv2.imread(str(normal_path), cv2.IMREAD_COLOR)
    if n_bgr is None:
        return
    n_rgb = cv2.cvtColor(n_bgr, cv2.COLOR_BGR2RGB)
    sr_4x = run_tiled_sr(model, n_rgb, device)
    tw, th = target_size
    final_n = cv2.resize(sr_4x, (tw, th), interpolation=cv2.INTER_AREA)

    # 依 4K 參考 RGBA 的透明遮罩將背景鎖回 (128, 128, 255)
    ref = cv2.imread(str(ref_rgba_path), cv2.IMREAD_UNCHANGED)
    if ref is not None and ref.shape[2] == 4:
        final_n[ref[:, :, 3] < 8] = np.array([128, 128, 255], dtype=np.uint8)

    cv2.imwrite(str(normal_path), cv2.cvtColor(final_n, cv2.COLOR_RGB2BGR))
    print(f"[4K Normal OK] {normal_path.name} -> {tw}x{th}")


def main() -> None:
    parser = argparse.ArgumentParser(description="CUDA 4K Real-ESRGAN RGB+Alpha 超解析度升頻")
    parser.add_argument("inputs", nargs="+", type=Path, help="RGBA PNG 路徑（自動一併升頻同名 _normal.png）")
    parser.add_argument("--width", type=int, default=3840)
    parser.add_argument("--height", type=int, default=2160)
    args = parser.parse_args()

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(f"[Real-ESRGAN] 執行裝置：{device}")
    model = load_upscaler(device)

    for p in args.inputs:
        upscale_rgba_4k(model, device, p, (args.width, args.height))
        normal_p = p.with_name(f"{p.stem}_normal.png")
        if normal_p.exists():
            upscale_normal_4k(model, device, normal_p, p, (args.width, args.height))


if __name__ == "__main__":
    main()

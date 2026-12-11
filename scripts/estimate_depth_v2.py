"""
使用本機 PyTorch CUDA + HuggingFace Transformers 執行 Depth-Anything-V2 真實單目深度估計。
回傳近白 (255) 遠黑 (0) 之 8-bit 灰階深度圖，供 Part B 管線進行 Alpha 裁切與 Depth Dilation。
"""

from __future__ import annotations

from functools import lru_cache

import cv2
import numpy as np
import torch
from PIL import Image
from transformers import AutoImageProcessor, AutoModelForDepthEstimation

DEFAULT_MODEL_ID = "depth-anything/Depth-Anything-V2-Small-hf"


@lru_cache(maxsize=1)
def _load_model(model_id: str = DEFAULT_MODEL_ID):
    device = "cuda" if torch.cuda.is_available() else "cpu"
    processor = AutoImageProcessor.from_pretrained(model_id)
    model = AutoModelForDepthEstimation.from_pretrained(model_id).to(device)
    model.eval()
    print(f"[DepthAnythingV2] 已載入 {model_id} 於 {device}")
    return processor, model, device


def estimate_depth_u8(rgb: np.ndarray, model_id: str = DEFAULT_MODEL_ID) -> np.ndarray:
    """輸入 RGB uint8 ndarray (H, W, 3)，回傳同解析度 8-bit 灰階深度圖（近白遠黑）。"""
    h, w, _ = rgb.shape
    processor, model, device = _load_model(model_id)
    pil_img = Image.fromarray(rgb)
    inputs = processor(images=pil_img, return_tensors="pt").to(device)

    with torch.no_grad():
        outputs = model(**inputs)
        pred = outputs.predicted_depth

    pred_resized = torch.nn.functional.interpolate(
        pred.unsqueeze(1),
        size=(h, w),
        mode="bicubic",
        align_corners=False,
    ).squeeze()

    depth = pred_resized.float().cpu().numpy()
    # 使用 1%~99% 分位數正規化，避免極端離群值壓縮動態範圍
    lo, hi = float(np.percentile(depth, 1)), float(np.percentile(depth, 99))
    norm = np.clip((depth - lo) / max(hi - lo, 1e-5), 0.0, 1.0)
    return (norm * 255.0).astype(np.uint8)


def estimate_foreground_depth_u8(
    rgb: np.ndarray, alpha: np.ndarray, model_id: str = DEFAULT_MODEL_ID
) -> np.ndarray:
    """
    對去背後的前景圖（如 L3 枝葉）執行深度估計：
    先將背景填為柔和淺灰（而非洋紅或純黑），避免深度模型被色塊干擾，再對前景回傳真實深度。
    """
    a_f = (alpha.astype(np.float32) / 255.0)[..., None]
    neutral_bg = np.full_like(rgb, 210, dtype=np.float32)
    comp = np.clip(rgb.astype(np.float32) * a_f + neutral_bg * (1.0 - a_f), 0, 255).astype(np.uint8)
    raw_d = estimate_depth_u8(comp, model_id=model_id)
    # 僅保留前景相對深度，避免背景亮灰誤判為近景
    fg = alpha > 127
    if np.any(fg):
        fg_vals = raw_d[fg].astype(np.float32)
        lo, hi = float(np.percentile(fg_vals, 2)), float(np.percentile(fg_vals, 98))
        out = np.zeros_like(raw_d, dtype=np.uint8)
        out[fg] = np.clip((fg_vals - lo) / max(hi - lo, 10.0) * 235.0 + 15.0, 0, 255).astype(np.uint8)
        return out
    return raw_d


if __name__ == "__main__":
    import sys
    from pathlib import Path

    img_path = Path(sys.argv[1])
    out_path = Path(sys.argv[2])
    bgr = cv2.imread(str(img_path))
    rgb_in = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    d = estimate_depth_u8(rgb_in)
    cv2.imwrite(str(out_path), d)
    print(f"已輸出深度圖：{out_path}")

---
name: spatial-window-assets
description: 依 RK3588 離軸投影動態假窗 Part B 規格，遵循「多層視差友好構圖法則」使用 Nano Banana 3 / Gemini 產圖，並執行 OpenCV 前處理、FFmpeg 打包與自動化 QA 驗收。
---

# Spatial Window Assets（Nano Banana 3 產圖規範與 Prompt 總表）

## 1. 為什麼一般風景照做不出好視差？（三大避坑鐵律）
1. **嚴禁高空俯視「連續地毯」**：避免從畫面底部筆直延伸至遠方的馬路、河面、草坪或密密麻麻連成一片的屋頂（拆層必現階梯斷層，不拆層拉 `depth_scale` 必現橡皮布拉伸）。
2. **必須使用「平視角（Eye-Level Horizon）」＋「離散式階梯景深（Discrete Depth Planes）」**：
   - **遠景（L1）**：乾淨開闊的天空＋雲海（佔畫面上方 35%～45%）。
   - **中遠景（L2_far）**：遠方山脈或城市主天際線（與近景之間有明顯大氣霧氣或開闊水面／山谷隔開）。
   - **中近景（L2_near）**：1～3 個輪廓乾淨的獨立主體（例如一棟側邊建築、一座高塔、幾棵近處樹冠、屋簷或遠處陽台欄杆），**不要填滿整個寬度**，讓觀眾能透過空隙看到背後的 `L2_far`！
   - **極近景（L3）**：緊貼窗外邊緣的薄型有機物（垂掛枝葉、花叢、樹梢），佔畫面 15%～25%，中間 65% 留空。
3. **純室外、中性去陰影（Delighted）、全焦清晰**：
   - 嚴禁自帶舊窗框、窗簾、玻璃反光、散景虛化（Bokeh）、鏡頭光暈（Lens Flare）與靜態雨絲。

---

## 2. Master Prompt 模板（可直接貼給 Nano Banana 3 / Gemini）

### Step 0：生成主景底圖（`01_overscan.png`）
> 將 `[SCENE_DESCRIPTION]` 替換為目標場景（例如 `London Thames skyline with Big Ben and The Shard` 或 `Kyoto traditional wooden rooftops and distant Arashiyama mountains`）。

```text
Photorealistic 16:9 eye-level exterior view looking horizontally straight out at [SCENE_DESCRIPTION].

STRICT PARALLAX-FRIENDLY LAYERED COMPOSITION (CRITICAL):
- Camera angle: strictly EYE-LEVEL horizontal perspective (0-degree pitch, NOT high-angle aerial bird's-eye view).
- Create 3 clearly separated, discrete depth planes with visible empty gaps between them (NO continuous ground, road, or floor connecting the bottom edge to the horizon):
  1. FAR BACKGROUND (top 40%): open sky with soft layered overcast clouds and distant misty horizon.
  2. MID-FAR LAYER: distant city skyline / mountain range separated by atmospheric haze.
  3. MID-NEAR LAYER: 2 to 3 distinct, well-separated architectural silhouettes or tree crowns positioned off-center (left/right thirds) with clean crisp outlines, leaving wide open sightlines in the center to see the mid-far layer behind them.

LIGHTING & CAMERA RULES:
- Soft, even overcast neutral daylight (delighted albedo: NO harsh sun shadows, NO strong cast shadows, NO bright sun glare or lens flare).
- Deep focus (f/11), tack-sharp from foreground to far horizon (ZERO bokeh, ZERO depth-of-field blur).
- Pure outdoor exterior view ONLY: ABSOLUTELY NO window frame, NO window sill, NO glass reflections, NO curtains, NO static rain streaks, NO people, NO watermark.
- 20% wider framing (overscan composition) so key landmarks stay comfortably inside the inner 80% safe zone.
```

### Step 1：既有照片去陰影（Delighting）與外擴（Overscan）
- **Delighting (`00_delighted.png`)**：
  ```text
  Relight the entire scene to soft, even overcast daylight. Remove all harsh directional shadows, hard cast shadows, and bright sun glares. Maintain 100% identical geometry, camera perspective, object positions, and textures. Pure outdoor view, no window frame.
  ```
- **Overscan (`01_overscan.png`)**：
  ```text
  Expand the canvas outward uniformly by 20% on all four sides while keeping the original scene centered with identical geometry and perspective. Seamlessly outpaint the extended sky, skyline, and surroundings in soft overcast neutral daylight. No window frame.
  ```

### Step 2：多層獨立拆層 ＋ 背景自動補全（Auto-Inpainting）
- **抽離 `L2_near`（獨立近中景主體）**：
  ```text
  Extract ONLY the closest mid-near foreground objects ([LIST_NEAR_OBJECTS]) onto a completely flat, solid uniform #FF00FF magenta background (or true transparent RGBA). Keep 100% pixel-perfect alignment and identical lighting/textures with the input image. Crisp clean edges, zero background gradient.
  ```
- **產出 `L2_far`（移除前景並自動補全被遮擋背景）**：
  ```text
  Edit the input image by COMPLETELY REMOVING [LIST_NEAR_OBJECTS]. Cleanly inpaint and reconstruct all occluded buildings, horizon, water, or mountains behind the removed foreground objects with seamless texture, perspective, and overcast lighting continuity. Keep all remaining mid-far skyline and sky pixels 100% IDENTICAL in position.
  ```
- **分離天空（產出 `L2_far` 天空透明遮罩）**：
  ```text
  Edit the input image ONLY by replacing the entire open sky and clouds above the horizon and skyline with a completely flat, solid uniform #FF00FF magenta (RGB 255, 0, 255). Keep every building, mountain, tree, and skyline pixel 100% identical in position.
  ```

### Step 3：單層局部深度圖（Depth Map）
```text
Generate a pixel-aligned 8-bit grayscale depth map strictly for the visible objects in this layer. Brighter white (255) represents surfaces closer to the camera, darker gray represents surfaces farther away within this layer. Pure black RGB(0,0,0) for empty sky/transparent areas. Smooth continuous shading with NO surface texture details, NO windows, NO clouds.
```

### Step 4：單層切線空間法線圖（Normal Map）
```text
Generate a pixel-aligned OpenGL tangent-space normal map matching the exact 3D surface geometry of the objects in this layer. Flat surfaces facing the camera must be neutral violet-blue RGB(128,128,255). No lighting or albedo texture bleeding.
```

### Step 5：夜間自發光遮罩（Emissive Map）
```text
Generate a pixel-aligned night emissive light mask strictly matching the buildings and streetlamps in this layer. Paint ONLY illuminated interior windows, glowing clock faces, warm streetlights, and illuminated landmark accents in warm yellow/amber/white tones. Everything else (walls, roofs, trees, river, sky, empty areas) MUST be absolute pitch black RGB(0,0,0).
```

### Step 6：極近景薄型動態前景（`L3_foliage`）
```text
Generate a clean 16:9 foreground botanical foliage layer overhanging ONLY from the top-left, left, top-right, and right edges, leaving the center 65% completely empty and open. Background MUST be solid uniform #FF00FF magenta with zero gradients and zero shadows. Soft even overcast daylight, tack-sharp focus, no bokeh.
```

---

## 3. 自動化執行與 QA 驗收
- **一鍵 API 產圖＋打包**：`python scripts/generate_nano_banana_assets.py --scene-id <id> --scene-prompt "<場景描述>"`
- **既有分層圖打包＋QA**：`python scripts/build_scene_package.py --overscan ... --l2-chroma ... --l2-depth ... --l2-emissive ... --l3-chroma ... --out-dir public/scenes/<id>`
- **多層 `L2_far` + `L2_near` 拆分**：`python scripts/split_l2_multilayer.py ...`
- **強制 QA 標準**：回疊 `composite_fg_mae < 3.0`、深度外擴 8 px 零斷崖、所有 MP4 無音軌 `-an`、`-g 15`、`yuv420p` 且首尾幀 `SSIM >= 0.96`。

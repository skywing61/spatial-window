# Off-Axis Spatial Window — RK3588 Player & Asset Pipeline

一套針對 **RK3588（ARM Mali-G610 MC4 + 硬體 VPU）** 打造的「離線多層資產產出 ＋ 60 fps WebGL2 離軸投影即時渲染」動態假窗系統。

## 核心架構

- **離軸非對稱視錐體（Off-Axis Asymmetric Frustum）**：將實體螢幕物理寬高 `(W, H)` 映射至虛擬世界 `Z = 0` 平面，依人眼座標 `(ex, ey, ez)` 每幀動態重算非對稱投影矩陣，並依 `z_base` 與 `overscan_ratio` 反算各層尺寸確保中心視角 100% 像素重合。
- **強制渲染排序與混合圖層管線**：
  - `renderOrder: 5` — 24 小時程序化漸層天空底層（日出／正午／黃昏／星空）
  - `renderOrder: 10` — `L1` 遠景無縫循環雲海（`-an -g 15` 短 GOP H.264 MP4）
  - `renderOrder: 18 / 22` — `L2_far` / `L2_near` 多層獨立 RGBA 平面（`image_plane`：每層一張透明 PNG 放在自己的深度，不做執行期深度網格；可選夜間 Emissive 自發光）
  - `renderOrder: 25` — 夾層 3D 雨絲粒子系統
  - `renderOrder: 30` — `L3` 近景透明 PNG 平面，只做以掛點為軸的細微擺動（舊版 3 合 1 / 2 合 1 Packed MP4 仍可用）
  - `renderOrder: 35` — `Z = -0.01` 零視差玻璃雨滴折射與滑落 Shader
  - `renderOrder: 40` — 選配 PC 測試用 `Z = 0` 3D 假窗框（實體機構產品預設關閉）
- **邊緣不穿幫**：每幀檢查人眼位置，任何一層快要露出邊緣時，把視角停在邊界（HUD 顯示「已到邊界」與可移動範圍）。
- **色彩**：貼圖以 sRGB 解碼、線性空間調色、再輸出 sRGB，預乘 Alpha；照片不再重新打光、不加霧。
- **真實時間、地點與天氣連動（`EnvironmentController`）**：
  - 透過 `suncalc` + `facing_azimuth_deg` 精準計算目標時區太陽仰角與 3D 光源方向。
  - `environment.time_source`：`viewer_clock`（預設，跟觀看者自己的時鐘，台灣晚上 9 點就是窗外晚上 9 點）、`scene_clock`（場景當地時間）、`fixed`（搭配 `fixed_hour`）。
  - 串接 Open-Meteo 免 Key 即時天氣 API，風速自動驅動 `video.playbackRate (0.6~1.5)` 與夾層雨絲橫向飄移，支援離線快取容錯與 0～24h Debug Override。
- **自動化資產前處理與 QA 管線**：
  - 支援 `gemini-nano-banana-3` 原生 4 通道透明 RGBA PNG（`background: "transparent"`）或洋紅 Chroma Key 去背＋Despill。
  - 整合本機 PyTorch CUDA `Depth-Anything-V2` 對各獨立圖層計算無前景污染深度、2 px 邊緣淨化 Depth Dilation、Edge Padding、FFmpeg 打包與全自動 QA 檢核（回疊 MAE、8 px 深度斷崖、無音軌與首尾幀 SSIM）。

## 快速啟動

```powershell
npm install
npm run dev
```

開啟 `http://localhost:5173`，內建兩組 1080p 實景資產包：
- `coastal_castle_01`（預設 4 層海灣古堡）
- `london_window_01`（倫敦泰晤士河天際線，可於 HUD 頂部切換，或帶 `?scene=london_window_01` / `#london`）

操作：電腦上移動滑鼠模擬人眼左右上下、滾輪前後；手機上單指拖曳移動視角、兩指捏合前後移動。HUD 的「自動擺頭」會自己慢慢擺動，手指或滑鼠一拖就會接手。手機直拿時整個窗戶會等比縮進畫面、上下留黑邊，在黑邊上拖也可以。

### 外部人眼追蹤注入 API（供 RK3588 Android WebView 呼叫）

```js
window.SpatialWindow.setEyePosition(ex, ey, ez); // 單位：公尺
window.SpatialWindow.resetEye();
window.SpatialWindow.setTimeOverrideHour(21.5);  // null 恢復即時同步
window.SpatialWindow.setWeatherOverride('storm'); // 'live' | 'clear' | 'cloudy' | 'rain' | 'storm'
```

## 資產產出與 QA 腳本

- `scripts/generate_nano_banana_assets.py`：設定 `GEMINI_API_KEY` 後呼叫 `gemini-nano-banana-3` 原生透明 RGBA 自動產圖並接續打包。
- `scripts/build_multilayer_scene.py`：處理既有分層圖、`Depth-Anything-V2` 獨立深度推論、FFmpeg 編碼打包與自動產出 `qa/qa_report.json`。
- `.agents/skills/spatial-window-assets/SKILL.md`：封裝好的 Antigravity 產圖規範與 Master Prompt Skill。

## 放入 Nano Banana 3 透明圖層

播放器可以直接讀 Nano Banana 3 產生的透明 PNG 分層，不需要再跑深度推論或打包影片。在 `public/scenes/` 下開一個新資料夾，選以下任一種放法，然後開 `?scene=<資料夾名>`。

### A. banana3-25d-parallax 輸出（`scene_config.json` + `layers/L1.png…`）

把 skill 產出的整個資料夾原樣放進來即可：

```
public/scenes/my_scene/
  scene_config.json   ← banana3 產生的（含 layers[].file、z、motion）
  layers/L1.png       ← 最遠、不透明的底圖
  layers/L2.png …     ← 由遠到近的透明圖層
```

產圖時請選 **16:9**（跟螢幕同比例）；比例不同的圖會置中裁切。播放器會自動辨識：`z`（像素距離，越大越遠）換算成公尺深度，`motion` 的 bob / rot / pivot / phase 換算成該層的細微動態，`blur_sigma` 不使用（模糊請直接烘在圖上）。

### B. nano-banana-3-layer-explode 輸出（`layers.json`）

```
public/scenes/my_scene/
  layers.json         ← { "layers": [{ "file": "...png", "depth": 0..1 }] }，0 = 最遠
  *.png
```

### C. 自訂深度（建議正式場景用這種）

自己寫 `scene_config.json`，用 `image_plane` 一層一層指定公尺深度，或用 `layer_source` 匯入 A / B 的圖層再加上自己的天空影片與雨：

```json
{
  "scene_id": "my_scene",
  "overscan_ratio": 1.25,
  "content_zoom": 1.2,
  "screen_physical_size_m": [0.95, 0.53],
  "default_eye_pos_m": [0, 0, 0.95],
  "viewing_zone": { "x_m": 0.35, "y_m": 0.2, "z_min_m": 0.6, "z_max_m": 1.8 },
  "layer_source": { "format": "banana3", "path": "banana3/scene_config.json", "near_depth_m": 0.35, "far_depth_m": 30 },
  "environment": { "...": "同現有場景", "time_source": "viewer_clock" },
  "layers": [
    { "id": "L2", "type": "image_plane", "src": "layers/city.png", "z_base": -4, "render_order": 20 },
    { "id": "L3", "type": "image_plane", "src": "layers/ivy.png", "z_base": -0.3, "render_order": 30,
      "overlay": true, "motion": { "sway": 0.006, "pivot": [0.5, 1.0], "period_s": 7 } }
  ]
}
```

### 深度與邊緣怎麼抓

- **深度怎麼抓**：天空 40 m 以上；主要景物放 3–5 m（倫敦城市 4 m、海灣古堡 3 m、海岸 12 m）；窗外近景植物 0.2–0.5 m。真實距離（城市 10–30 m）在頭只移動 20–30 cm 時幾乎沒有層間位移，看起來會像整張圖在滑；舊版把整個城市壓在 1.3–2.9 m 又用深度網格拉扯，則是太誇張。分層越多（例如 Nano Banana 3 把前景建築、河、遠方天際線拆開），層間視差越明顯。
- **窗邊裝飾層**：貼著窗框的前景（例如垂掛的常春藤）加 `"overlay": true`，它不會跟著 `content_zoom` 放大，也不參與露邊檢查，角落的植物在中心視角就看得到，是最明顯的視差來源。
- **手機直式**：整個窗戶等比縮進畫面、上下留黑邊（不裁切），角落的前景一樣看得到。
- **邊緣**：遠層需要比畫面更寬的圖。`overscan_ratio`（每層，或 `layers[].overscan`）× `content_zoom` 決定能左右移動多少；以 0.95 m 寬螢幕、眼睛距離 95 cm 為例，1.25 × 1.2 約可左右移動 ±25 cm，1.25 × 1.0 約 ±13 cm。最好的做法是產圖時就把遠景往外擴（outpaint）到比 16:9 更寬，再把 `content_zoom` 調回 1.0。
- **透明邊**：直接用 Nano Banana 3 的原生透明 PNG，不要用洋紅底去背。若手上只有洋紅底的圖，可先用 `scripts/unmix_chroma_layer.py` 轉成透明 PNG（過渡用，JPG 本身的紫邊無法完全去掉）。
- **動態**：每層只動自己（`motion.bob_x / bob_y / rot_deg / sway / pivot / period_s`），不再對整張圖做波浪扭曲。垂掛植物用 `sway` 加 `pivot: [0.5, 1.0]`（上緣不動、越往下擺越多）。

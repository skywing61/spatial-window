# Off-Axis Spatial Window — RK3588 Player & Asset Pipeline

一套針對 **RK3588（ARM Mali-G610 MC4 + 硬體 VPU）** 打造的「離線多層資產產出 ＋ 60 fps WebGL2 離軸投影即時渲染」動態假窗系統。

## 核心架構

- **離軸非對稱視錐體（Off-Axis Asymmetric Frustum）**：將實體螢幕物理寬高 `(W, H)` 映射至虛擬世界 `Z = 0` 平面，依人眼座標 `(ex, ey, ez)` 每幀動態重算非對稱投影矩陣，並依 `z_base` 與 `overscan_ratio` 反算各層尺寸確保中心視角 100% 像素重合。
- **強制渲染排序與混合圖層管線**：
  - `renderOrder: 5` — 24 小時程序化漸層天空底層（日出／正午／黃昏／星空）
  - `renderOrder: 10` — `L1` 遠景無縫循環雲海（`-an -g 15` 短 GOP H.264 MP4）
  - `renderOrder: 18 / 22` — `L2_far` / `L2_near` 多層獨立 RGBA 景深平面（含 Depth、OpenGL Normal、夜間 Emissive 自發光）
  - `renderOrder: 25` — 夾層 3D 雨絲粒子系統
  - `renderOrder: 30` — `L3` 近景 3 合 1（RGB + Alpha + Depth）或 2 合 1（RGB + Alpha）Packed MP4，支援 4 點 Sobel 即時法線與 `smoothstep(0.08, 0.92, a)` YUV420p 收邊
  - `renderOrder: 35` — `Z = -0.01` 零視差玻璃雨滴折射與滑落 Shader
  - `renderOrder: 40` — 選配 PC 測試用 `Z = 0` 3D 假窗框（實體機構產品預設關閉）
- **真實時間、地點與天氣連動（`EnvironmentController`）**：
  - 透過 `suncalc` + `facing_azimuth_deg` 精準計算目標時區太陽仰角與 3D 光源方向。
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
- `london_window_01`（倫敦泰晤士河天際線，可於 HUD 頂部切換或帶 `?scene=london_window_01`）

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

# Spatial Window 新場景生成與標準化佈景規則

當使用者要求「新增一個窗景場景」時，必須嚴格遵守本規則，實現**零手動調參、全自動產圖、一致視差手感與 60fps 輕量化資產**。

---

## 1. 使用者只需提供的最少資訊（Scene Brief）

使用者新增場景時，只需提供以下 **2 項必填**（其餘由 Agent 自動推導補齊）：
1. **地點（Location）**：例如「京都嵐山」、「瑞士少女峰」、「東京澀谷高樓」、「義大利阿瑪菲海岸」。
   - Agent 自動查出精準 `lat`、`lon`、`timezone` 與最佳觀景朝向 `facing_azimuth_deg`（優先取能看到日出或日落斜射光的角度，如 `240°~270°` 或 `80°~110°`）。
2. **場景內容（Scene Content）**：一句話描述窗外想看什麼，例如「窗外有櫻花枝葉、遠方是五重塔與連綿山嵐」或「高樓俯瞰港灣大橋與城市天際線」。
3. **選填項目**（未指定則採預設）：
   - 是否提供現成原始母圖（未提供則由 `gemini-nano-banana-3` 生成 16:9 4K 中性光底圖）
   - 風格或特殊需求（例如：是否需要夜間建築窗戶自發光 `emissive_map`、是否需要 25% 四周外擴）

---

## 2. 零手動調參：全域統一物理與 5 層深度標準

所有新場景**禁止隨意亂填 `z_base`、`overscan_ratio` 或修改追蹤靈敏度**。統一採用經實機驗證之 42 吋實體窗框基準，使任意場景的移動範圍、視差比例與體感完全一致：

### 2.1 視窗與攝影機基準（寫死於 `scene_config.json`）
```json
{
  "overscan_ratio": 1.22,
  "content_zoom": 1.0,
  "screen_physical_size_m": [0.95, 0.53],
  "default_eye_pos_m": [0.0, 0.0, 0.68],
  "viewing_zone": {
    "x_m": 0.35,
    "y_m": 0.2,
    "z_min_m": 0.55,
    "z_max_m": 1.5
  }
}
```
- **22% 真實外擴（Outpainting）為強制標準**：所有新場景必須先將原始構圖四周向外擴繪 **22%**（`overscan_ratio = 1.22`）再拆層。中心視角看到的是 **100% 完整原始構圖（不放大、不裁切左右邊界）**，左右擺頭或大角度走動時，窗框外隱藏的 22% 延伸風景會自然滑入，提供約 **±11 cm**（42 吋大窗上極為寬裕）的零露邊視差行程。
- **自動 1:1 行程對齊**：播放器 `SpatialWindowPlayer.rebuildCoverage()` 會依 `overscan_ratio` 自動算出安全邊界並同步至 `EyeTrackerInput.setSafeBounds()`，**換任何場景都不需要手動調整移動量或靈敏度**。

### 2.2 標準 5 層構圖與固定 `z_base` 視差預算（在 `e_z = 0.68 m`）

所有場景一律規劃為 **5 層**（從遠到近），視差比例 `P = d / (0.68 + d)` 均勻鋪滿 `0.07 ~ 0.98`：

| 圖層 | 空間角色與構圖規範 | `z_base` | 視差 `P` | `render_order` | `fog` | 必備貼圖與動態 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| **Sky** | 24h 物理天空（自動建立於 `L1 - 0.05m`） | `-40.05 m` | `0.98` | `5` | — | 引擎自動管理，與 `L1` 100% 鎖死同步 |
| **`L1`** | 極遠景（遠山、純白雲海、海平線）；**天空必須摳成真透明 RGBA，且嚴禁殘留任何中景深綠樹冠（防與 L2 疊影）** | **`-40.0 m`** | `0.98` | `10` | **`0.18`** | `L1.webp` + `L1_golden.jpg` + `L1_night.jpg` |
| **`L2`** | 中景主體（山谷森林、城市天際線、對岸建築群）；**底部須延伸至畫面底緣防斷層** | **`-2.50 m`** | `0.79` | `16` | **`0.05`** | `L2.webp` + `L2_golden.jpg` + `L2_night.jpg`（城市加 `L2_emissive.jpg`） |
| **`L3`** | 次近景主體（兩側樹幹、次近建築、中近山坡）；**垂直柱體須貼底至 `y=max` 防漂浮** | **`-1.10 m`** | `0.62` | `22` | `0` | `L3.webp` + `L3_golden.jpg` + `L3_night.jpg` + `L3_normal.webp` |
| **`L4`** | 主近景視覺焦點（近處主樹幹、屋簷、涼亭柱）；**貼底防漂浮** | **`-0.55 m`** | `0.45` | `26` | `0` | `L4.webp` + `L4_golden.jpg` + `L4_night.jpg` + `L4_normal.webp` |
| **`L5`** | 極近景窗邊錨點（僅限角落樹蕨、垂掛枝葉、櫻花枝；**嚴禁把底部橫條地面放進 L5，避免橫切 L3/L4 樹根斷層**） | **`-0.18 m`** | `0.21` | `30` | `0` | `L5.webp` + `L5_golden.jpg` + `L5_night.jpg` + `L5_normal.webp` + 輕微 `sway: 0.0035` |

### 2.3 構圖避坑鐵律（生圖 Prompt 必帶）
- **純室外窗外視角**：嚴禁畫面內自帶窗框、窗簾、玻璃反光、靜態雨絲、散景虛化（Bokeh）或鏡頭光暈。
- **禁止連續近到遠的筆直馬路／地板，且嚴禁底部出現「前景樹幹或柱體踩在上面」的近景泥土地面**（不同 Z 層的樹根與地面在移動時會產生明顯的「溜冰滑動 Foot Sliding」破功；所有前景垂直樹幹應筆直貫穿畫面最底緣，讓接地點落在窗框下方視野外）。
- **中性均勻漫射光（Soft Overcast Neutral Daylight）**：母圖不可有強烈太陽硬陰影，方便後續 3 時段重打光與法線即時打光。
- **不啟用 Mesh 深度浮雕**：純 5 層 4K 平面 + 法線重打光已足夠立體且 RK3588 僅需 ~6 draw calls 穩跑 60+ fps。

---

## 3. 獨立場景資料夾標準結構（Self-Contained Scene Package）

每個場景**必須是一個完全獨立、自包含的資料夾**，所有貼圖、各層間距（`z_base`）、地點經緯度與動態參數都打包在 `public/scenes/<scene_id>/` 內，複製或移除場景只需操作單一資料夾，彼此零耦合：

```text
public/scenes/
├── manifest.json                      # 場景總清單（HUD 自動讀取產生切換鈕）
└── <scene_id>/                        # 獨立場景包（總體積約 5~8 MB）
    ├── scene_config.json              # 該場景專屬：地點/時區/朝向、5 層 z_base 間距、fog、motion
    └── layers/
        ├── L1.webp .. L5.webp         # 5 層 4K/2K 去背 RGBA 主圖（L1 天空真透明）
        ├── L1_golden.jpg .. L5_golden.jpg   # 5 層黃昏重打光 RGB（共用主圖 Alpha）
        ├── L1_night.jpg .. L5_night.jpg     # 5 層月夜重打光 RGB（共用主圖 Alpha）
        ├── L3_normal.webp .. L5_normal.webp # 3 層近景切線空間法線圖
        └── L2_emissive.jpg            # （選配）城市建築夜間窗戶自發光遮罩
```

---

## 4. 標準化產圖與資產封裝管線（端到端流程）

每個新場景存放於 `public/scenes/<scene_id>/`，產出流程嚴格照以下 5 步執行（使用 `models/gemini-nano-banana-3`，API 併發上限 **3**）：

1. **準備母圖並執行 22% 四周外擴（Outpainting）**
   - 先產出（或讀取使用者提供的）16:9 均勻自然光原始構圖，確保符合 2.3 構圖鐵律（5 個清楚景深層次、無窗框、無連貫馬路）。
   - **22% 外擴步驟**：用 Python 將原圖等比置中貼入擴大 `1.22×` 的 16:9 畫布（四周外圍留明確純色／棋盤擴繪邊框），呼叫 `gemini-nano-banana-3`（`4K`）執行無縫四周擴繪（Outpainting），**嚴格保留中央 100% 原始構圖與比例不變**，並肉眼驗收四周延伸自然無接縫線，存為 `raw_assets/<scene_id>_overscan.png` 作為後續所有拆層的唯一母圖。
2. **原生 5 層 RGBA 拆層 + 背景自動補全（Inpainting）**
   - 參考 `scripts/decompose_4k_banana3.py`：
     - `L1` / `L2` 生成 2K，`L3` / `L4` / `L5` 生成原生 4K `background="transparent"` 真 4 通道 RGBA。
     - `L1` 必須將山脊／天際線以上的天空摳成真透明 RGBA（零白邊），下方遠景雲海／海面維持不透明。
     - **純透明區強制歸零（防暗夜矩形殘影）**：以實心核心遮罩（`alpha >= 120`）向外膨脹 `18px` 作為有效物體區，區外所有背景像素 Alpha 強制設為 `0`，徹底清除 AI 去背在天空留下的 `alpha = 10~25` 微弱矩形塊。
    - 所有透明層執行 Alpha Edge Padding（邊緣色彩外擴 16px）消除深色毛邊。
    - **保持原生抗鋸齒銳度**：直接保留 Nano Banana 3 原生 RGBA 抗鋸齒邊緣（不做額外高斯羽化，避免樹冠交界偏軟糊邊），只做核心遮罩外擴歸零與 Edge Padding。
3. **Alpha 鎖定 3 時段重打光（共 10 張輕量純 RGB JPEG）**
   - 參考 `scripts/generate_time_variants.py`：
     - 將 `L1..L5` 各自墊上中性灰底（`RGB(135,145,150)`）餵給 Nano Banana 3，產出像素 100% 對齊的 **`Golden`（全層均勻暖橘夕陽）** 與 **`Night`（清冷銀藍月夜）**。
    - **重打光嚴禁局域炫光**：Prompt 必須明確禁止 `sun disc / lens flare / bright hazy glare / light bloom / god rays`，防止單層貼圖內出現不隨天空同步的假發光霧斑。
     - **嚴禁讓 AI 重算透明通道**：Python 以原層 Alpha 做 Edge Padding 後，縮放存成 `1920×1080` 純 RGB JPEG（`quality=90`）：`L1..L5_golden.jpg` 與 `L1..L5_night.jpg`。
     - 若為城市／建築夜景，額外對含建築的層（通常是 `L2` / `L3`）產出純黑底暖光窗戶遮罩 `L2_emissive.jpg`。
4. **產出近景法線圖與 4K WebP 封裝**
   - 為 `L3`、`L4`、`L5` 產出像素對齊的 OpenGL 切線空間法線圖（正面朝向相機為 `RGB(128,128,255)`）。
   - 將 `L1..L5` 主圖與 `L3..L5_normal` 全數轉存為高品質 WebP（`quality=92, method=4`），刪除中間暫存與未壓縮 PNG，使單一場景總體積控制在 **5～8 MB**。
5. **自動註冊與部署**
   - 產出 `public/scenes/<scene_id>/scene_config.json`（套用第 2 節標準參數）。
   - 將新場景 `{ "id": "<scene_id>", "name": "<中文名>", "location": "<英文地點>" }` 加入 `public/scenes/manifest.json`（HUD 會自動出現場景切換鈕，無需改前端程式）。
   - 若要設為預設首頁場景，更新 `src/main.ts` 的預設值或直接透過網址 `?scene=<scene_id>` 切換。

---

## 5. 交付前強制 QA 驗收（絕不盲推）

每次產出新場景或修改 Shader 後，**推送前必須完成**：
1. **肉眼檢視關鍵資產與視差錯位 QA 圖**：用 `read_file` 實看 `L1.webp`（確認天空乾淨透明、無白邊且無殘留中景樹）、各層 `*_golden.jpg`（確認中景與前後景夕陽濃度一致且無炫光），並**必須合成一張「模擬左右視差錯位合成 QA 圖」放大檢視山坡交界（確認零疊影）與底部樹根（確認零漂浮／零草坡橫切縫）**。
2. **檔案精簡檢核**：確認 `public/scenes/<scene_id>/layers/` 僅含運行所需 `.webp` / `.jpg`（無殘留數十 MB 的 `.png` 或中間暫存檔）。
3. **編譯驗證**：執行 `npm run build`（`tsc --noEmit && vite build`）確保零錯誤，再推送至 `origin/main` 觸發 GitHub Pages 自動部署。

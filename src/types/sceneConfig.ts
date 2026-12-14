export type LayerType =
  | 'video_opaque'
  | 'image_rgba'
  | 'image_plane'
  | 'video_packed_2in1'
  | 'video_packed_3in1';

export interface SceneLocationConfig {
  name: string;
  lat: number;
  lon: number;
  timezone: string;
  facing_azimuth_deg: number;
}

export interface GlassRainLayerConfig {
  enabled: boolean;
  z_base: number;
  render_order: number;
}

/**
 * 時間來源：
 * - `viewer_clock`（預設）：用觀看者裝置的本地時鐘時刻，套到場景地點算太陽。
 *   台灣下午 3 點打開，窗外就是倫敦下午 3 點的光線，晝夜跟房間一致。
 * - `scene_clock`：跟場景所在地的真實時間（舊行為，台灣晚上看倫敦可能是清晨或深夜）。
 * - `fixed`：固定在 `fixed_hour`。
 */
export type SceneTimeSource = 'viewer_clock' | 'scene_clock' | 'fixed';

export interface SceneEnvironmentConfig {
  location_mode: 'scene' | 'local';
  location: SceneLocationConfig;
  sync_real_time: boolean;
  time_source?: SceneTimeSource;
  fixed_hour?: number;
  weather_poll_interval_min: number;
  wind_playback_rate_range: [number, number];
  glass_rain_layer?: GlassRainLayerConfig;
}

/**
 * 每層獨立的細微動態（取代舊版整張圖波浪扭曲）。
 * 長度單位為「該層畫面寬度的比例」，與圖層深度無關，方便直接沿用 banana3 的像素參數。
 */
export interface LayerMotionConfig {
  /** 水平漂移振幅（佔畫面寬比例，例：0.004） */
  bob_x?: number;
  /** 垂直漂移振幅（佔畫面寬比例） */
  bob_y?: number;
  /** 以 pivot 為軸的擺動角度（度） */
  rot_deg?: number;
  /** 彎曲擺動：離 pivot 那條水平線越遠（越往下垂）位移越大（佔畫面寬比例），適合垂掛的枝葉 */
  sway?: number;
  /** 擺動軸心，UV 座標（0,0 左下；0.5,1 上緣中央） */
  pivot?: [number, number];
  /** 週期（秒），預設 8 */
  period_s?: number;
  /** 相位（弧度） */
  phase?: number;
  /** 透明度呼吸（0..1） */
  alpha_pulse?: number;
  /** 非週期陣風隨機擺動振幅（佔畫面寬比例，例：0.0095），取代機械單頻正弦波 */
  wind_gust?: number;
  /** 風動時前後傾斜比例（Z 位移 = 上下位移 × 此值），產生輕微透視形變；預設 1.5，0 = 純上下（僅 wind_map 模式；wind_branches 改用各枝 tilt_deg） */
  wind_tilt?: number;
  /**
   * 枝條鉸接風動（最多 4 根）：每根枝條繞其接在樹幹上的點剛體擺動，根部不動、越往外動越多。
   * 設定後取代 wind_map 柔軟度模式。
   */
  wind_branches?: WindBranchConfig[];
}

export interface WindBranchConfig {
  /** 枝條接在樹幹上的點，原圖 UV（0,0 左下；可超出 0..1 表示接點在圖外） */
  pivot: [number, number];
  /** 枝條自接點伸出的方向（度，0 = 向右，90 = 向上） */
  dir_deg: number;
  /** 以 dir_deg 為中心、會被帶動的扇形半角（度），預設 90；接點後方（樹幹）不動 */
  spread_deg?: number;
  /** 影響半徑（佔原圖寬比例），預設 1.0 */
  radius?: number;
  /** 擺角振幅（度），例：0.8 */
  amp_deg: number;
  /**
   * 前後傾斜擺角振幅（度）：枝條繞接點轉出畫面，末端前後移動並依 cos 壓縮投影長度（透視壓縮）。
   * 預設 amp_deg × 2。
   */
  tilt_deg?: number;
  /** 0 = 繞接點轉動（橫伸枝條點頭），1 = 整叢上揚／下垂（樹冠、蕨葉），預設 0 */
  droop?: number;
  /** 擺動頻率倍率（例 0.8 = 較慢較沉的長枝），未指定時依枝條順序自動錯開 */
  freq?: number;
  /** 相位偏移（弧度），讓不同枝條不同步；也會延遲該枝的陣風抵達時間 */
  phase?: number;
}

export interface SceneLayerConfig {
  id: string;
  type: LayerType;
  src: string;
  /** 選配：AI 像素對齊之黃昏重打光 RGB 貼圖（共用主圖 Alpha） */
  src_golden?: string;
  /** 選配：AI 像素對齊之月夜重打光 RGB 貼圖（共用主圖 Alpha） */
  src_night?: string;
  /** 選配：供 Debug 面板即時切換 2合1 / 3合1 驗證 */
  alt_2in1_src?: string;
  depth_map?: string;
  normal_map?: string;
  emissive_map?: string;
  /** 選配：極輕量風動剛度與相位遮罩圖（256x144，R=彎折柔軟度 0..1，G=相位偏移 0..1） */
  wind_map?: string;
  /** 圖層所在深度（公尺，玻璃後為負值） */
  z_base: number;
  mesh_segments?: [number, number];
  depth_scale?: number;
  render_order: number;
  /**
   * 窗邊裝飾層（例如貼著窗框垂掛的植物）：大小不乘 content_zoom，也不參與露邊檢查，
   * 這樣放在畫面角落的內容在中心視角就看得到。預設 overscan 1.15。
   */
  overlay?: boolean;
  /** 這張圖相對於「中心視角看到的窗戶畫面」多畫了多少（1.0 = 剛好等於窗戶）。未填則用場景的 overscan_ratio */
  overscan?: number;
  /** 圖層不透明度，預設 1 */
  opacity?: number;
  /** 舊版重新打光強度（0 = 照片原色，1 = 舊版完整 N·L 打光）。預設 0，照片本身已有光影 */
  relight?: number;
  /** 層級霧氣（0..0.85），預設 0；照片本身已有空氣透視 */
  fog?: number;
  /** 選配：夜間基準曝光覆寫（未填則依層級深度套用預設值，城市／雪景可依材質反照率自訂） */
  night_exposure?: number;
  /** 選配：夜間月光側緣高光倍率覆寫（未填則依層級套用預設值） */
  night_rim_scale?: number;
  /**
   * 選配：射線等比透視傾斜面（Ray-Locked Perspective Z-Ramp）。
   * 將該層上方遠緣（由 perspective_y_range 指定 UV.y 範圍）沿預設人眼射線連續推遠至此 Z 值（例如 -39.5），
   * 讓連續谷地／城鎮／海面隨擺頭自然透視拉伸並與 L1 遠景無縫鎖死，中心視角 100% 不變形。
   */
  perspective_far_z?: number;
  /** 選配：透視深度過渡的 UV.y 起迄範圍（0=底緣, 1=頂緣），預設 [0.12, 0.50] */
  perspective_y_range?: [number, number];
  motion?: LayerMotionConfig;
  /** 隱藏此層 */
  visible?: boolean;
}

export interface SceneParticleConfig {
  preset: 'rain_streaks' | 'petals' | 'snow' | 'birds' | 'mist';
  z_range: [number, number];
  count: number;
  render_order: number;
}

/** 觀看區域：人眼可移動的範圍（公尺，相對螢幕中心）。實際範圍還會被「圖層邊緣不能露出」再縮限。 */
export interface ViewingZoneConfig {
  x_m: number;
  y_m: number;
  z_min_m: number;
  z_max_m: number;
}

/**
 * 從別的工具輸出的圖層資料夾匯入圖層（相對於本 scene_config.json）。
 * - `banana3`：maobao-ai/banana3-25d-parallax 的任務資料夾（scene_config.json + layers/L1..LN.png）
 * - `layers_json`：nano-banana-3-layer-explode 匯出 ZIP 解開後的資料夾（layers.json + PNG）
 */
export interface LayerSourceConfig {
  format: 'banana3' | 'layers_json';
  /** 該工具的設定檔路徑，例：`banana3/scene_config.json` 或 `explode/layers.json` */
  path: string;
  /** 最近一層放在玻璃後幾公尺，預設 0.35 */
  near_depth_m?: number;
  /** 最遠一層（背景底圖）放在玻璃後幾公尺，預設 30 */
  far_depth_m?: number;
  /** 圖層 PNG 相對窗戶畫面的範圍，預設 1.0（生圖時有往外多畫的話填大一點） */
  overscan?: number;
  /** 套用 banana3 的 motion 參數，預設 true */
  use_motion?: boolean;
}

export interface SceneConfig {
  scene_id: string;
  /** 選配：資產版本號，更新貼圖時遞增以強制瀏覽器／手機穿透快取 */
  asset_version?: number;
  overscan_ratio: number;
  /**
   * 整體放大倍率（≥1）。把所有圖層一起放大，換取更大的頭部移動範圍；
   * 中心視角會等比例裁掉一圈，各層仍然完全對齊。
   */
  content_zoom?: number;
  screen_physical_size_m: [number, number];
  default_eye_pos_m: [number, number, number];
  viewing_zone?: ViewingZoneConfig;
  environment?: SceneEnvironmentConfig;
  layer_source?: LayerSourceConfig;
  layers: SceneLayerConfig[];
  particles?: SceneParticleConfig[];
}

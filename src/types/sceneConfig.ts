export type LayerType =
  | 'video_opaque'
  | 'image_rgba'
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

export interface SceneEnvironmentConfig {
  location_mode: 'scene' | 'local';
  location: SceneLocationConfig;
  sync_real_time: boolean;
  weather_poll_interval_min: number;
  wind_playback_rate_range: [number, number];
  glass_rain_layer?: GlassRainLayerConfig;
}

export interface SceneLayerConfig {
  id: string;
  type: LayerType;
  src: string;
  /** 選配：供 Debug 面板即時切換 2合1 / 3合1 驗證 */
  alt_2in1_src?: string;
  depth_map?: string;
  normal_map?: string;
  emissive_map?: string;
  z_base: number;
  mesh_segments: [number, number];
  depth_scale: number;
  render_order: number;
}

export interface SceneParticleConfig {
  preset: 'rain_streaks' | 'petals' | 'snow' | 'birds' | 'mist';
  z_range: [number, number];
  count: number;
  render_order: number;
}

export interface SceneConfig {
  scene_id: string;
  overscan_ratio: number;
  screen_physical_size_m: [number, number];
  default_eye_pos_m: [number, number, number];
  environment?: SceneEnvironmentConfig;
  layers: SceneLayerConfig[];
  particles?: SceneParticleConfig[];
}

import type {
  LayerMotionConfig,
  LayerSourceConfig,
  SceneConfig,
  SceneLayerConfig,
  ViewingZoneConfig,
} from '../types/sceneConfig';

/**
 * 場景清單載入器。
 *
 * 支援三種來源，全部轉成同一份 SceneConfig：
 * 1. 本專案自己的 scene_config.json（有 `scene_id` / `screen_physical_size_m`）。
 * 2. banana3-25d-parallax 任務資料夾的 scene_config.json（layers 裡是 `file` + `z`）。
 * 3. nano-banana-3-layer-explode 匯出的 layers.json（layers 裡是 `file` + `depth` 0..1）。
 *
 * 本專案格式也可以用 `layer_source` 指向 2 或 3 的資料夾，沿用本專案的地點、天氣與觀看區域設定。
 */

export const DEFAULT_SCREEN_SIZE_M: [number, number] = [0.95, 0.53];
export const DEFAULT_EYE_POS_M: [number, number, number] = [0, 0, 0.95];
export const DEFAULT_VIEWING_ZONE: ViewingZoneConfig = {
  x_m: 0.35,
  y_m: 0.2,
  z_min_m: 0.6,
  z_max_m: 1.8,
};
/** 匯入的生成圖層通常剛好是窗戶畫面大小，預設整體放大 1.2 倍換取頭部移動空間 */
const DEFAULT_IMPORT_ZOOM = 1.2;
const DEFAULT_NEAR_DEPTH_M = 0.35;
const DEFAULT_FAR_DEPTH_M = 30;

interface Banana3Layer {
  file: string;
  z: number;
  visible?: boolean;
  motion?: {
    bob_x?: number;
    bob_y?: number;
    rot_deg?: number;
    rot_pivot?: [number, number];
    phase?: number;
    alpha_pulse?: number;
  };
}

interface Banana3Config {
  width?: number;
  height?: number;
  duration?: number;
  layers: Banana3Layer[];
}

interface LayersJsonLayer {
  file: string;
  name?: string;
  depth: number;
  visible?: boolean;
}

interface LayersJsonConfig {
  layers: LayersJsonLayer[];
}

export interface LoadedScene {
  config: SceneConfig;
  /** 以 / 結尾的場景資料夾網址，圖層 src 都相對於此 */
  baseUrl: string;
}

function dirOf(url: string): string {
  return url.slice(0, url.lastIndexOf('/') + 1);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function firstLayer(json: unknown): Record<string, unknown> | undefined {
  if (!isRecord(json) || !Array.isArray(json.layers) || json.layers.length === 0) return undefined;
  const l = json.layers[0];
  return isRecord(l) ? l : undefined;
}

function isNative(json: unknown): json is SceneConfig {
  return (
    isRecord(json) &&
    ('scene_id' in json || 'screen_physical_size_m' in json || 'layer_source' in json)
  );
}

function isBanana3(json: unknown): json is Banana3Config {
  const l = firstLayer(json);
  return Boolean(l && typeof l.file === 'string' && typeof l.z === 'number');
}

function isLayersJson(json: unknown): json is LayersJsonConfig {
  const l = firstLayer(json);
  return Boolean(l && typeof l.file === 'string' && typeof l.depth === 'number');
}

/**
 * 把 0（最遠）..1（最近）的相對位置換成玻璃後的公尺深度。
 * 在「1 / 與眼睛距離」上做線性內插，相對視差順序跟原工具一致，
 * 但整體尺度由 near / far 決定，遠景可以真的放遠，不會再像縮小模型。
 */
export function mapRelativeDepth(t: number, nearM: number, farM: number, eyeZ: number): number {
  const invNear = 1 / (eyeZ + nearM);
  const invFar = 1 / (eyeZ + farM);
  const inv = invFar + (invNear - invFar) * Math.min(Math.max(t, 0), 1);
  return 1 / inv - eyeZ;
}

function layersFromBanana3(
  json: Banana3Config,
  prefix: string,
  src: Partial<LayerSourceConfig>,
  eyeZ: number,
): SceneLayerConfig[] {
  const nearM = src.near_depth_m ?? DEFAULT_NEAR_DEPTH_M;
  const farM = src.far_depth_m ?? DEFAULT_FAR_DEPTH_M;
  const useMotion = src.use_motion ?? true;
  const width = json.width ?? 1080;
  const duration = json.duration ?? 8;

  const layers = json.layers.filter((l) => l.visible !== false);
  const zs = layers.map((l) => Math.max(l.z, 1e-3));
  const zNear = Math.min(...zs);
  const zFar = Math.max(...zs);
  const invSpan = 1 / zNear - 1 / zFar;

  return layers.map((l, i) => {
    const z = Math.max(l.z, 1e-3);
    const t = invSpan > 1e-9 ? (1 / z - 1 / zFar) / invSpan : layers.length > 1 ? i / (layers.length - 1) : 1;
    const depth = mapRelativeDepth(t, nearM, farM, eyeZ);
    let motion: LayerMotionConfig | undefined;
    if (useMotion && l.motion) {
      const m = l.motion;
      motion = {
        bob_x: (m.bob_x ?? 0) / width,
        bob_y: (m.bob_y ?? 0) / width,
        rot_deg: m.rot_deg ?? 0,
        // banana3 的 rot_pivot 以影像左上為原點，這裡改成 UV（左下為原點）
        pivot: m.rot_pivot ? [m.rot_pivot[0], 1 - m.rot_pivot[1]] : [0.5, 0.5],
        period_s: duration,
        phase: m.phase ?? 0,
        alpha_pulse: m.alpha_pulse ?? 0,
      };
    }
    const fileName = l.file.includes('/') ? l.file : `layers/${l.file}`;
    return {
      id: l.file.replace(/\.[a-z0-9]+$/i, ''),
      type: 'image_plane',
      src: `${prefix}${fileName}`,
      z_base: -depth,
      render_order: 10 + i * 2,
      overscan: src.overscan ?? 1.0,
      motion,
    } satisfies SceneLayerConfig;
  });
}

function layersFromLayersJson(
  json: LayersJsonConfig,
  prefix: string,
  src: Partial<LayerSourceConfig>,
  eyeZ: number,
): SceneLayerConfig[] {
  const nearM = src.near_depth_m ?? DEFAULT_NEAR_DEPTH_M;
  const farM = src.far_depth_m ?? DEFAULT_FAR_DEPTH_M;
  // layers.json 是由遠到近排列；depth 0 = 最後面，1 = 最前面
  const layers = json.layers
    .filter((l) => l.visible !== false)
    .slice()
    .sort((a, b) => a.depth - b.depth);
  return layers.map((l, i) => ({
    id: l.name ?? l.file.replace(/\.[a-z0-9]+$/i, ''),
    type: 'image_plane',
    src: `${prefix}${l.file}`,
    z_base: -mapRelativeDepth(l.depth, nearM, farM, eyeZ),
    render_order: 10 + i * 2,
    overscan: src.overscan ?? 1.0,
  }));
}

function withDefaults(cfg: Partial<SceneConfig>, imported: boolean): SceneConfig {
  return {
    scene_id: cfg.scene_id ?? 'imported_scene',
    asset_version: cfg.asset_version,
    overscan_ratio: cfg.overscan_ratio ?? 1.0,
    content_zoom: cfg.content_zoom ?? (imported ? DEFAULT_IMPORT_ZOOM : 1.0),
    screen_physical_size_m: cfg.screen_physical_size_m ?? DEFAULT_SCREEN_SIZE_M,
    default_eye_pos_m: cfg.default_eye_pos_m ?? DEFAULT_EYE_POS_M,
    viewing_zone: cfg.viewing_zone ?? DEFAULT_VIEWING_ZONE,
    environment: cfg.environment,
    layer_source: cfg.layer_source,
    layers: (cfg.layers ?? []).map((l) => ({
      ...l,
      mesh_segments: l.mesh_segments ?? [1, 1],
      depth_scale: l.depth_scale ?? 0,
    })),
    particles: cfg.particles,
  };
}

async function fetchJson(url: string): Promise<unknown> {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) {
    throw new Error(`無法載入 ${url}：${res.status} ${res.statusText}`);
  }
  return res.json();
}

async function importLayerSource(
  src: LayerSourceConfig,
  baseUrl: string,
  eyeZ: number,
): Promise<SceneLayerConfig[]> {
  const json = await fetchJson(`${baseUrl}${src.path}`);
  const prefix = dirOf(src.path);
  if (src.format === 'banana3') {
    if (!isBanana3(json)) throw new Error(`${src.path} 不是 banana3 的 scene_config.json 格式`);
    return layersFromBanana3(json, prefix, src, eyeZ);
  }
  if (!isLayersJson(json)) throw new Error(`${src.path} 不是 layers.json 格式`);
  return layersFromLayersJson(json, prefix, src, eyeZ);
}

/**
 * 載入場景。`url` 指向 scene_config.json（或 layers.json）。
 * 若 scene_config.json 不存在，會自動改找同資料夾的 layers.json。
 */
export async function loadSceneManifest(url: string): Promise<LoadedScene> {
  let json: unknown;
  let manifestUrl = url;
  try {
    json = await fetchJson(url);
  } catch (err) {
    if (!url.endsWith('scene_config.json')) throw err;
    manifestUrl = `${dirOf(url)}layers.json`;
    json = await fetchJson(manifestUrl);
  }
  const baseUrl = dirOf(manifestUrl);
  const sceneId = baseUrl.split('/').filter(Boolean).pop() ?? 'scene';

  if (isNative(json)) {
    const eyeZ = (json.default_eye_pos_m ?? DEFAULT_EYE_POS_M)[2];
    let layers = json.layers ?? [];
    if (json.layer_source) {
      const imported = await importLayerSource(json.layer_source, baseUrl, eyeZ);
      // 本專案設定裡另外寫的圖層（例如額外的天空影片）接在匯入圖層之後
      layers = [...imported, ...layers];
    }
    return { config: withDefaults({ ...json, layers }, Boolean(json.layer_source)), baseUrl };
  }

  if (isBanana3(json)) {
    const layers = layersFromBanana3(json, '', {}, DEFAULT_EYE_POS_M[2]);
    return { config: withDefaults({ scene_id: sceneId, layers }, true), baseUrl };
  }

  if (isLayersJson(json)) {
    const layers = layersFromLayersJson(json, '', {}, DEFAULT_EYE_POS_M[2]);
    return { config: withDefaults({ scene_id: sceneId, layers }, true), baseUrl };
  }

  throw new Error(`${manifestUrl} 的格式無法辨識`);
}

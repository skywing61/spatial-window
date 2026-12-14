import * as THREE from 'three';
import type { SceneConfig, SceneLayerConfig, WindBranchConfig } from '../types/sceneConfig';
import { OffAxisCamera } from './OffAxisCamera';
import { EyeTrackerInput } from './EyeTrackerInput';
import { WebcamFaceTracker, type FaceTrackState } from './WebcamFaceTracker';
import { createSkyBackdropMesh } from '../shaders/skyShader';
import {
  EnvironmentController,
  type EnvironmentFrameState,
  type WeatherOverridePreset,
} from './EnvironmentController';
import { layerVertexShader } from '../shaders/layerVertex.glsl';
import { layerFragmentShader } from '../shaders/layerFragment.glsl';
import { planeLayerFragmentShader, planeLayerVertexShader } from '../shaders/planeLayer.glsl';
import { loadSceneManifest } from './SceneManifest';
import { constrainEye, measureSafeZone, type LayerCoverage } from './ViewingZone';

export interface LayerRuntime {
  config: SceneLayerConfig;
  mesh: THREE.Mesh;
  material: THREE.ShaderMaterial;
  video?: HTMLVideoElement;
  videoTexture?: THREE.VideoTexture;
  baseDepthScale: number;
  lastAppliedRate: number;
  /** 平面圖層（image_plane）或舊版圖層 */
  isPlane: boolean;
  baseZ: number;
  /** 實際用來算平面大小的覆蓋倍率（含 content_zoom） */
  effectiveOverscan: number;
  baseWidth: number;
  baseHeight: number;
  /** 細微動態的最大位移（以 baseWidth 為 1 的比例） */
  motionMarginRatio: number;
  /** 這層是否要算進「邊緣不能露出」的檢查 */
  coversWindow: boolean;
}

export type DebugViewMode = 0 | 1 | 2 | 3;

export type SceneLoadProgressCallback = (percent: number, detail: string) => void;

export interface PlayerStats {
  fps: number;
  eye: { x: number; y: number; z: number };
  eyeSource: string;
  sceneId: string;
  depthMultiplier: number;
  debugView: DebugViewMode;
  drawCalls: number;
  triangles: number;
  env: EnvironmentFrameState;
  /** 人眼被拉回安全範圍時為 true（代表再移就會看到圖層邊緣） */
  eyeClamped: boolean;
  /** 在預設距離下左右 / 上下最多可移動多少、最近可靠多近（公尺） */
  safeZone: { maxX: number; maxY: number; minZ: number };
  layerCount: number;
  faceTrack: { state: FaceTrackState; detail: string; fps: number };
}

/**
 * RK3588 / Three.js WebGL2 離軸投影動態假窗核心播放器（Phase 1 + Phase 2 + Phase 4）。
 */
export class SpatialWindowPlayer {
  private readonly canvas: HTMLCanvasElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly textureLoader = new THREE.TextureLoader();

  private offAxisCamera!: OffAxisCamera;
  private eyeInput!: EyeTrackerInput;
  private readonly faceTracker: WebcamFaceTracker;
  private envController!: EnvironmentController;
  private config!: SceneConfig;
  private sceneBaseUrl = '';

  private skyMesh!: THREE.Mesh;
  private skyBaseZ = -40.05;
  private skyBaseWidth = 1;
  private skyOverscan = 1.35;
  private layers: LayerRuntime[] = [];
  private fallbackTexture: THREE.DataTexture;

  private rafId = 0;
  private lastTimeMs = 0;
  private elapsedSec = 0;
  private envUpdateAccum = 0;
  private fpsAccum = 0;
  private fpsFrames = 0;
  private currentFps = 60;

  // 即時調校狀態
  private depthMultiplier = 1.0;
  private lightStrength = 1.15;
  private debugView: DebugViewMode = 0;
  private coverage: LayerCoverage[] = [];
  private safeZone = { maxX: 0, maxY: 0, minZ: 0 };
  private readonly constrainedEye = new THREE.Vector3();
  private eyeClamped = false;

  // 時間播放與鍵盤快速控制（A 鍵自動跑時間、左右鍵同速推進／倒轉）
  private readonly timePlayRateHrPerSec = 0.85;
  private autoTimeEnabled = false;
  private heldArrowLeft = false;
  private heldArrowRight = false;
  private simulatedHour = 12;

  private readonly onResizeBound: () => void;
  private readonly onKeyDownBound: (e: KeyboardEvent) => void;
  private readonly onKeyUpBound: (e: KeyboardEvent) => void;
  private readonly onWindowBlurBound: () => void;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;

    // 強制建立 WebGL2 並鎖定 pixelRatio = 1（RK3588 60fps 基準）
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    });
    if (!gl) {
      throw new Error('瀏覽器不支援 WebGL2，無法啟動離軸動態假窗播放器。');
    }

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      context: gl,
      antialias: false,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(1);
    this.layoutCanvas();
    this.renderer.sortObjects = true;
    this.renderer.autoClear = true;
    // 畫面輸出為 sRGB；自訂 shader 內部已手動做 sRGB ⇄ 線性轉換
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    this.scene = new THREE.Scene();

    this.fallbackTexture = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
    this.fallbackTexture.needsUpdate = true;

    this.faceTracker = new WebcamFaceTracker({
      onEyeNormalized: (nx, ny, estZ) => this.eyeInput?.setNormalizedEye(nx, ny, estZ),
      onFaceLost: () => this.eyeInput?.resetToCenter(false),
    });

    this.onResizeBound = this.handleResize.bind(this);
    this.onKeyDownBound = this.handleKeyDown.bind(this);
    this.onKeyUpBound = this.handleKeyUp.bind(this);
    this.onWindowBlurBound = () => {
      this.heldArrowLeft = false;
      this.heldArrowRight = false;
    };
    window.addEventListener('resize', this.onResizeBound);
    window.addEventListener('keydown', this.onKeyDownBound, true);
    window.addEventListener('keyup', this.onKeyUpBound, true);
    window.addEventListener('blur', this.onWindowBlurBound);
  }

  public async loadScene(
    sceneConfigUrl: string,
    onProgress?: SceneLoadProgressCallback,
  ): Promise<void> {
    // 支援本專案 scene_config.json、banana3 的 scene_config.json，以及 layers.json
    const loaded = await loadSceneManifest(sceneConfigUrl);
    this.config = loaded.config;
    this.sceneBaseUrl = loaded.baseUrl;
    onProgress?.(6, '解析場景配置');

    this.clearSceneObjects();

    // 1. 建立離軸相機、人眼輸入與環境控制器
    this.offAxisCamera = new OffAxisCamera(
      this.config.screen_physical_size_m,
      this.config.default_eye_pos_m,
    );
    this.layoutCanvas();
    this.eyeInput = new EyeTrackerInput(
      this.config.default_eye_pos_m,
      this.config.screen_physical_size_m,
      this.config.viewing_zone,
      this.canvas,
    );
    this.envController = new EnvironmentController(this.config.environment);

    // 統計全部將載入之貼圖數量，即時回報真實百分比
    const countLayerAssets = (l: SceneLayerConfig): number => {
      let n = 1; // src
      if (l.src_golden) n += 1;
      if (l.src_night) n += 1;
      if (l.normal_map) n += 1;
      if (l.emissive_map) n += 1;
      if (l.wind_map) n += 1;
      if (l.depth_map) n += 1;
      return n;
    };
    const totalAssets = Math.max(
      this.config.layers.reduce((sum, l) => sum + countLayerAssets(l), 0),
      1,
    );
    let loadedAssets = 0;
    const onAssetDone = () => {
      loadedAssets += 1;
      const pct = Math.min(96, Math.round(6 + (loadedAssets / totalAssets) * 90));
      onProgress?.(pct, `載入景深圖層 (${loadedAssets}/${totalAssets})`);
    };

    // 2. 混合圖層（L1 / L2 / L3...）
    for (const layerCfg of this.config.layers) {
      const runtime = await this.createLayer(layerCfg, onAssetDone);
      this.layers.push(runtime);
      this.scene.add(runtime.mesh);
    }

    // 3. 天空底層（3D 平面緊貼 L1 後方 0.05m，與 L1 遠山 100% 鎖死同步移動、零相對滑移）
    const farthestLayer = this.layers.reduce<LayerRuntime | null>(
      (acc, cur) => (!acc || cur.baseZ < acc.baseZ ? cur : acc),
      null,
    );
    this.skyBaseZ = (farthestLayer?.baseZ ?? -40.0) - 0.05;
    this.skyOverscan = (farthestLayer?.effectiveOverscan ?? this.config.overscan_ratio) * 1.12;
    const skySize = this.offAxisCamera.computeLayerWorldSize(this.skyBaseZ, this.skyOverscan);
    this.skyBaseWidth = skySize.width;
    this.skyMesh = createSkyBackdropMesh(skySize.width, skySize.height, this.skyBaseZ);
    this.scene.add(this.skyMesh);

    this.rebuildCoverage();
    this.syncEnvironmentToScene(this.envController.update());
    onProgress?.(100, '場景就緒');
    void this.faceTracker.start();
  }

  /** 依目前各層深度與大小，重算「人眼移到哪裡會看到邊緣」的檢查資料 */
  private rebuildCoverage(): void {
    this.coverage = this.layers
      .filter((l) => l.coversWindow && l.mesh.visible)
      .map((l) => {
        const scale = l.mesh.scale.x;
        const width = l.baseWidth * scale;
        return {
          depth: Math.max(-l.mesh.position.z, 0.001),
          halfWidth: width * 0.5,
          halfHeight: l.baseHeight * scale * 0.5,
          margin: width * l.motionMarginRatio,
        };
      });
    if (this.offAxisCamera) {
      this.safeZone = measureSafeZone(
        this.offAxisCamera.defaultEyePos,
        this.offAxisCamera.screenWidth * 0.5,
        this.offAxisCamera.screenHeight * 0.5,
        this.coverage,
      );
      this.eyeInput?.setSafeBounds(this.safeZone.maxX, this.safeZone.maxY, this.safeZone.minZ);
    }
  }

  private computeEffectiveOverscan(cfg: SceneLayerConfig): number {
    // 窗邊裝飾層：不跟著 content_zoom 放大，否則角落的植物會被推到畫面外
    if (cfg.overlay) return cfg.overscan ?? 1.15;
    const zoom = Math.max(this.config.content_zoom ?? 1, 1);
    const base =
      cfg.overscan ??
      (cfg.type === 'video_opaque' ? Math.max(this.config.overscan_ratio, 1.6) : this.config.overscan_ratio);
    return base * zoom;
  }

  /**
   * 平面透明圖層：一張 RGBA PNG 放在自己的深度上，沒有深度網格。
   * 平面大小依深度反算，中心視角下各層與原圖完全對齊。
   */
  private async createPlaneLayer(
    cfg: SceneLayerConfig,
    onAssetDone?: () => void,
  ): Promise<LayerRuntime> {
    const overscan = this.computeEffectiveOverscan(cfg);
    const size = this.offAxisCamera.computeLayerWorldSize(cfg.z_base, overscan);
    const m = cfg.motion ?? {};
    const sway = m.sway ?? 0;
    const windGust = m.wind_gust ?? 0;
    const hasDepth = Boolean(cfg.depth_map);
    const depthScale = cfg.depth_scale ?? 0;
    const hasPerspRamp = cfg.perspective_far_z !== undefined && cfg.perspective_far_z < cfg.z_base - 0.01;
    const [segX, segY] = cfg.mesh_segments && (cfg.mesh_segments[0] > 1 || cfg.mesh_segments[1] > 1)
      ? cfg.mesh_segments
      : hasDepth
        ? [96, 54]
        : windGust > 0 || cfg.wind_map || (m.wind_branches?.length ?? 0) > 0
          ? [36, 24]
          : hasPerspRamp
            ? [16, 28]
            : sway !== 0
              ? [24, 24]
              : [1, 1];
    const geom = new THREE.PlaneGeometry(size.width, size.height, segX, segY);

    const loadOptional = async (rel?: string) => {
      if (!rel) return this.fallbackTexture;
      try {
        return await this.loadImageTexture(this.resolveAsset(rel), false);
      } catch {
        return this.fallbackTexture;
      } finally {
        onAssetDone?.();
      }
    };

    const mainTex = await this.loadImageTexture(this.resolveAsset(cfg.src), true).finally(() =>
      onAssetDone?.(),
    );
    const [goldenTex, nightTex, normalTex, emissiveTex, windTex] = await Promise.all([
      loadOptional(cfg.src_golden),
      loadOptional(cfg.src_night),
      loadOptional(cfg.normal_map),
      loadOptional(cfg.emissive_map),
      loadOptional(cfg.wind_map),
    ]);
    if (windTex !== this.fallbackTexture) {
      windTex.generateMipmaps = false;
      windTex.minFilter = THREE.LinearFilter;
      windTex.magFilter = THREE.LinearFilter;
      windTex.needsUpdate = true;
    }

    // 圖片比例跟螢幕不同（例如 banana3 的直式 9:16）時置中裁切，不拉伸
    const img = mainTex.image as { width?: number; height?: number } | undefined;
    const uvRect = new THREE.Vector4(1, 1, 0, 0);
    if (img?.width && img?.height) {
      const texAspect = img.width / img.height;
      const planeAspect = size.width / size.height;
      if (texAspect > planeAspect * 1.001) {
        uvRect.x = planeAspect / texAspect;
        uvRect.z = (1 - uvRect.x) * 0.5;
      } else if (texAspect < planeAspect * 0.999) {
        uvRect.y = texAspect / planeAspect;
        uvRect.w = (1 - uvRect.y) * 0.5;
      }
    }

    const pivot = m.pivot ?? [0.5, 0.5];
    const rotRad = THREE.MathUtils.degToRad(m.rot_deg ?? 0);
    const period = Math.max(m.period_s ?? 8, 0.5);
    const diag = Math.hypot(size.width, size.height);
    // 動態與深度位移造成的最大邊緣餘裕（佔寬度比例），從可移動範圍扣掉，避免露邊
    const depthMarginRatio = hasDepth && depthScale > 0 ? 0.025 : 0;
    const motionMarginRatio =
      Math.abs(m.bob_x ?? 0) + Math.abs(m.bob_y ?? 0) + Math.abs(sway) + Math.abs(Math.sin(rotRad)) * (diag / size.width) + depthMarginRatio;

    const material = new THREE.ShaderMaterial({
      vertexShader: planeLayerVertexShader,
      fragmentShader: planeLayerFragmentShader,
      transparent: true,
      premultipliedAlpha: true,
      depthWrite: false,
      depthTest: true,
      uniforms: {
        uMap: { value: mainTex },
        uGoldenMap: { value: goldenTex },
        uHasGoldenMap: { value: goldenTex !== this.fallbackTexture },
        uNightMap: { value: nightTex },
        uHasNightMap: { value: nightTex !== this.fallbackTexture },
        uNormalMap: { value: normalTex },
        uHasNormalMap: { value: normalTex !== this.fallbackTexture },
        uEmissiveMap: { value: emissiveTex },
        uHasEmissiveMap: { value: emissiveTex !== this.fallbackTexture },
        uOpacity: { value: cfg.opacity ?? 1.0 },
        uAlphaPulse: { value: THREE.MathUtils.clamp(m.alpha_pulse ?? 0, 0, 1) },
        uTime: { value: 0 },
        uOmega: { value: (Math.PI * 2) / period },
        uPhase: { value: m.phase ?? 0 },
        uBob: { value: new THREE.Vector2((m.bob_x ?? 0) * size.width, (m.bob_y ?? 0) * size.width) },
        uRot: { value: rotRad },
        uSway: { value: sway * size.width },
        uPivot: { value: new THREE.Vector2((pivot[0] - 0.5) * size.width, (pivot[1] - 0.5) * size.height) },
        uPlaneDiag: { value: diag },
        uPlaneHeight: { value: size.height },
        uUvRect: { value: uvRect },
        uBaseZ: { value: cfg.z_base },
        uPerspFarZ: { value: cfg.perspective_far_z ?? cfg.z_base },
        uPerspYRange: {
          value: new THREE.Vector2(
            cfg.perspective_y_range?.[0] ?? 0.12,
            cfg.perspective_y_range?.[1] ?? 0.50,
          ),
        },
        uDefaultEyeZ: { value: this.config.default_eye_pos_m[2] },
        uWindGust: { value: windGust * size.width },
        uWindSpeed: { value: 1.0 },
        uWindTilt: { value: m.wind_tilt ?? 1.5 },
        ...this.buildBranchUniforms(m.wind_branches, size, uvRect),
        uWindMap: { value: windTex },
        uHasWindMap: { value: windTex !== this.fallbackTexture },
        uDayTint: { value: new THREE.Color(1, 1, 1) },
        uNightTint: { value: new THREE.Color(0.08, 0.11, 0.19) },
        uGoldenFactor: { value: 0 },
        uMorningFactor: { value: 0 },
        uNightFactor: { value: 0 },
        uNightExposure: {
          value:
            cfg.night_exposure ??
            (cfg.id === 'L5'
              ? 0.20
              : cfg.id === 'L4'
                ? 0.155
                : cfg.id === 'L3'
                  ? 0.14
                  : cfg.id === 'L2'
                    ? 0.095
                    : 0.115),
        },
        uNightRimScale: {
          value:
            cfg.night_rim_scale ??
            (cfg.id === 'L5' ? 1.35 : cfg.id === 'L4' ? 1.15 : cfg.id === 'L3' ? 1.05 : 0.22),
        },
        uSunDir: { value: new THREE.Vector3(0.3, 0.7, 0.6).normalize() },
        uSunColor: { value: new THREE.Color('#fff5e0') },
        uSunStrength: { value: this.lightStrength },
        uFogColor: { value: new THREE.Color('#b8cbe0') },
        uFogAmount: { value: THREE.MathUtils.clamp(cfg.fog ?? 0, 0, 0.35) },
        uDebugView: { value: this.debugView },
      },
    });

    const mesh = new THREE.Mesh(geom, material);
    mesh.name = `Layer_${cfg.id}`;
    mesh.position.set(0, 0, cfg.z_base);
    mesh.renderOrder = cfg.render_order;
    mesh.frustumCulled = false;
    mesh.visible = cfg.visible !== false;

    return {
      config: cfg,
      mesh,
      material,
      baseDepthScale: depthScale,
      lastAppliedRate: 1.0,
      isPlane: true,
      baseZ: cfg.z_base,
      effectiveOverscan: overscan,
      baseWidth: size.width,
      baseHeight: size.height,
      motionMarginRatio,
      coversWindow: !cfg.overlay,
    };
  }

  private async createLayer(
    cfg: SceneLayerConfig,
    onAssetDone?: () => void,
  ): Promise<LayerRuntime> {
    if (cfg.type === 'image_plane') {
      return this.createPlaneLayer(cfg, onAssetDone);
    }
    // L1 純天空雲海加大安全邊界（至少 1.6x），防止大角度抬頭或非 16:9 視窗露出頂部藍底
    const effectiveOverscan = this.computeEffectiveOverscan(cfg);
    const size = this.offAxisCamera.computeLayerWorldSize(cfg.z_base, effectiveOverscan);
    const [segX, segY] = cfg.mesh_segments ?? [1, 1];
    const depthScale = cfg.depth_scale ?? 0;
    const geom = new THREE.PlaneGeometry(size.width, size.height, segX, segY);

    let mainTex: THREE.Texture = this.fallbackTexture;
    let video: HTMLVideoElement | undefined;
    let videoTexture: THREE.VideoTexture | undefined;
    const texelSize = new THREE.Vector2(1 / 1280, 1 / 720);

    if (
      cfg.type === 'video_opaque' ||
      cfg.type === 'video_packed_2in1' ||
      cfg.type === 'video_packed_3in1'
    ) {
      const loaded = await this.loadVideoTexture(this.resolveAsset(cfg.src)).finally(() =>
        onAssetDone?.(),
      );
      video = loaded.video;
      videoTexture = loaded.texture;
      mainTex = videoTexture;
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        texelSize.set(1 / video.videoWidth, 1 / video.videoHeight);
      }
    } else {
      mainTex = await this.loadImageTexture(this.resolveAsset(cfg.src), true).finally(() =>
        onAssetDone?.(),
      );
      const img = mainTex.image as HTMLImageElement | undefined;
      if (img && img.width > 0 && img.height > 0) {
        texelSize.set(1 / img.width, 1 / img.height);
      }
    }

    const depthTex = cfg.depth_map
      ? await this.loadImageTexture(this.resolveAsset(cfg.depth_map)).finally(() => onAssetDone?.())
      : this.fallbackTexture;
    const normalTex = cfg.normal_map
      ? await this.loadImageTexture(this.resolveAsset(cfg.normal_map)).finally(() => onAssetDone?.())
      : this.fallbackTexture;
    const emissiveTex = cfg.emissive_map
      ? await this.loadImageTexture(this.resolveAsset(cfg.emissive_map)).finally(() => onAssetDone?.())
      : this.fallbackTexture;

    const packMode = this.getPackModeInt(cfg.type);
    const depthMode = this.getDepthModeInt(cfg.type, Boolean(cfg.depth_map));

    // 照片本身已有空氣透視，預設不再加霧
    const fogAmount = THREE.MathUtils.clamp(cfg.fog ?? 0, 0, 0.85);

    const material = new THREE.ShaderMaterial({
      vertexShader: layerVertexShader,
      fragmentShader: layerFragmentShader,
      transparent: true,
      premultipliedAlpha: true,
      depthWrite: false,
      depthTest: true,
      uniforms: {
        uMainMap: { value: mainTex },
        uDepthMap: { value: depthTex },
        uNormalMap: { value: normalTex },
        uEmissiveMap: { value: emissiveTex },
        uPackMode: { value: packMode },
        uDepthMode: { value: depthMode },
        uDepthScale: { value: depthScale * this.depthMultiplier },
        uDefaultEyePos: { value: this.offAxisCamera.defaultEyePos.clone() },
        uHasNormalMap: { value: Boolean(cfg.normal_map) },
        uHasEmissiveMap: { value: Boolean(cfg.emissive_map) },
        uMainTexelSize: { value: texelSize },
        uSobelStrength: { value: 3.2 },
        uSunDir: { value: new THREE.Vector3(0.4, 0.7, 0.6).normalize() },
        uSunColor: { value: new THREE.Color('#fff1d6') },
        uAmbientColor: { value: new THREE.Color('#8ea5bf') },
        uNightFactor: { value: 0.0 },
        uRelight: { value: THREE.MathUtils.clamp(cfg.relight ?? 0, 0, 1) },
        uDayTint: { value: new THREE.Color(1, 1, 1) },
        uNightTint: { value: new THREE.Color(1, 1, 1) },
        uFogColor: { value: new THREE.Color('#b8cbe0') },
        uFogAmount: { value: fogAmount },
        uLayerOpacity: { value: cfg.opacity ?? 1.0 },
        uDebugView: { value: this.debugView },
      },
    });

    const mesh = new THREE.Mesh(geom, material);
    mesh.name = `Layer_${cfg.id}`;
    mesh.position.set(0, 0, cfg.z_base);
    mesh.renderOrder = cfg.render_order;
    mesh.frustumCulled = false;
    mesh.visible = cfg.visible !== false;

    return {
      config: cfg,
      mesh,
      material,
      video,
      videoTexture,
      baseDepthScale: depthScale,
      lastAppliedRate: 1.0,
      isPlane: false,
      baseZ: cfg.z_base,
      effectiveOverscan,
      baseWidth: size.width,
      baseHeight: size.height,
      // 有深度位移的舊版網格，邊緣會被推拉，多留一點餘裕
      motionMarginRatio: depthScale > 0 ? 0.02 : 0,
      coversWindow: true,
    };
  }

  /**
   * @param colorWithAlpha 主要彩色貼圖：上傳時預乘 Alpha（透明邊緣內插不會出現黑邊或殘色），並產生 mipmap 避免縮小時閃爍
   */
  private loadImageTexture(url: string, colorWithAlpha = false, retries = 2): Promise<THREE.Texture> {
    return new Promise((resolve, reject) => {
      this.textureLoader.load(
        url,
        (tex) => {
          tex.colorSpace = THREE.NoColorSpace; // shader 內手動解 sRGB
          tex.premultiplyAlpha = colorWithAlpha;
          tex.magFilter = THREE.LinearFilter;
          // 保留 Mipmap 與各向異性濾波，避免 4K 樹皮與細葉在小螢幕移動時產生閃爍摩爾紋
          tex.generateMipmaps = colorWithAlpha;
          tex.minFilter = colorWithAlpha ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
          tex.anisotropy = colorWithAlpha ? Math.min(4, this.renderer.capabilities.getMaxAnisotropy()) : 1;
          tex.wrapS = THREE.ClampToEdgeWrapping;
          tex.wrapT = THREE.ClampToEdgeWrapping;
          resolve(tex);
        },
        undefined,
        () => {
          if (retries > 0) {
            window.setTimeout(() => {
              this.loadImageTexture(url, colorWithAlpha, retries - 1).then(resolve, reject);
            }, 600);
          } else {
            reject(new Error(`貼圖載入失敗：${url}`));
          }
        },
      );
    });
  }

  private loadVideoTexture(
    url: string,
  ): Promise<{ video: HTMLVideoElement; texture: THREE.VideoTexture }> {
    return new Promise((resolve, reject) => {
      const video = document.createElement('video');
      video.src = url;
      video.muted = true;
      video.loop = true;
      video.playsInline = true;
      video.crossOrigin = 'anonymous';
      video.preload = 'auto';

      const onReady = () => {
        video.removeEventListener('loadeddata', onReady);
        video.removeEventListener('error', onError);
        const texture = new THREE.VideoTexture(video);
        texture.minFilter = THREE.LinearFilter;
        texture.magFilter = THREE.LinearFilter;
        texture.generateMipmaps = false;
        texture.wrapS = THREE.ClampToEdgeWrapping;
        texture.wrapT = THREE.ClampToEdgeWrapping;
        void video.play().catch(() => {
          const resume = () => {
            void video.play();
            window.removeEventListener('pointerdown', resume);
          };
          window.addEventListener('pointerdown', resume, { once: true });
        });
        resolve({ video, texture });
      };

      const onError = () => {
        video.removeEventListener('loadeddata', onReady);
        video.removeEventListener('error', onError);
        reject(new Error(`影片載入失敗：${url}`));
      };

      video.addEventListener('loadeddata', onReady);
      video.addEventListener('error', onError);
      video.load();
    });
  }

  private getPackModeInt(type: SceneLayerConfig['type']): number {
    switch (type) {
      case 'video_opaque':
        return 0;
      case 'image_rgba':
      case 'image_plane':
        return 1;
      case 'video_packed_2in1':
        return 2;
      case 'video_packed_3in1':
        return 3;
    }
  }

  private getDepthModeInt(type: SceneLayerConfig['type'], hasDepthMap: boolean): number {
    if (type === 'video_packed_3in1') return 2;
    if (hasDepthMap && (type === 'image_rgba' || type === 'video_packed_2in1')) return 1;
    return 0;
  }

  private resolveAsset(relPath: string): string {
    const ver = this.config?.asset_version;
    return ver ? `${this.sceneBaseUrl}${relPath}?v=${ver}` : `${this.sceneBaseUrl}${relPath}`;
  }

  /** 將 EnvironmentController 計算結果同步到所有 Shader（24h 物理天空、多時段重打光、法線太陽方向） */
  private syncEnvironmentToScene(env: EnvironmentFrameState): void {
    // 1. 24 小時物理天空
    if (this.skyMesh) {
      const skyU = (this.skyMesh.material as THREE.ShaderMaterial).uniforms;
      skyU.uZenithColor.value.copy(env.zenithColor);
      skyU.uHorizonColor.value.copy(env.horizonColor);
      skyU.uGlowColor.value.copy(env.glowColor);
      skyU.uSunScreenPos.value.copy(env.sunScreenPos);
      if (skyU.uMoonScreenPos) skyU.uMoonScreenPos.value.copy(env.moonScreenPos);
      skyU.uSunGlowStrength.value = env.sunGlowStrength;
      skyU.uNightFactor.value = env.nightFactor;
      if (skyU.uGoldenFactor) skyU.uGoldenFactor.value = env.goldenFactor;
      skyU.uCloudCover.value = env.cloudCoverNorm;
    }

    // 2. 各層多時段 AI 重打光混色、法線方向受光與遠景空氣透視
    for (const layer of this.layers) {
      const u = layer.material.uniforms;
      if (u.uGoldenFactor) u.uGoldenFactor.value = env.goldenFactor;
      if (u.uMorningFactor) u.uMorningFactor.value = env.morningFactor;
      if (u.uNightFactor) u.uNightFactor.value = env.nightFactor;
      if (u.uDayTint) u.uDayTint.value.copy(env.dayTint);
      if (u.uNightTint) u.uNightTint.value.copy(env.nightTint);
      if (u.uSunDir) {
        u.uSunDir.value.copy(env.sunDir);
      }
      if (u.uSunColor) {
        u.uSunColor.value.copy(env.sunColor);
      }
      if (u.uSunStrength) {
        u.uSunStrength.value = this.lightStrength;
      }
      if (u.uFogColor) {
        u.uFogColor.value.copy(env.fogColor);
      }
      if (u.uWindSpeed) {
        u.uWindSpeed.value = env.windPlaybackRate;
      }
    }
  }

  private buildBranchUniforms(
    branches: WindBranchConfig[] | undefined,
    size: { width: number; height: number },
    uvRect: THREE.Vector4,
  ): Record<string, THREE.IUniform> {
    // 設定值為「原圖」UV；平面與原圖比例不同時原圖被置中裁切（uvRect），需換算回平面本地座標
    const imgW = size.width / uvRect.x;
    const imgH = size.height / uvRect.y;
    const list = (branches ?? []).slice(0, 4);
    const geo = Array.from({ length: 4 }, () => new THREE.Vector4());
    const prm = Array.from({ length: 4 }, () => new THREE.Vector4());
    const radius = [0, 0, 0, 0];
    const tilt = [0, 0, 0, 0];
    // 未指定 freq 時給每根枝條不同的固有頻率倍率，避免整片同步
    const autoFreq = [1.0, 0.81, 1.19, 0.9];
    const freq = [1, 1, 1, 1];
    list.forEach((b, i) => {
      const dir = THREE.MathUtils.degToRad(b.dir_deg);
      geo[i].set((b.pivot[0] - 0.5) * imgW, (b.pivot[1] - 0.5) * imgH, Math.cos(dir), Math.sin(dir));
      prm[i].set(
        THREE.MathUtils.degToRad(b.amp_deg),
        Math.cos(THREE.MathUtils.degToRad(b.spread_deg ?? 90)),
        THREE.MathUtils.clamp(b.droop ?? 0, 0, 1),
        b.phase ?? 0,
      );
      radius[i] = (b.radius ?? 1.0) * imgW;
      tilt[i] = THREE.MathUtils.degToRad(b.tilt_deg ?? b.amp_deg * 2);
      freq[i] = b.freq ?? autoFreq[i];
    });
    return {
      uBranchCount: { value: list.length },
      uBranchGeo: { value: geo },
      uBranchParam: { value: prm },
      uBranchRadius: { value: radius },
      uBranchTilt: { value: tilt },
      uBranchFreq: { value: freq },
    };
  }

  public setLightStrength(strength: number): void {
    this.lightStrength = THREE.MathUtils.clamp(strength, 0, 1.5);
    this.syncEnvironmentToScene(this.envController.getState());
  }

  public setTimeOverrideHour(hour: number | null): void {
    if (hour === null) {
      this.autoTimeEnabled = false;
    } else {
      this.simulatedHour = ((hour % 24) + 24) % 24;
    }
    this.envController.setTimeOverrideHour(hour);
    this.syncEnvironmentToScene(this.envController.getState());
  }

  public setAutoTimeEnabled(enabled: boolean): void {
    this.autoTimeEnabled = enabled;
    if (enabled && this.envController) {
      const st = this.envController.getState();
      this.simulatedHour = st.timeOverrideHour ?? st.localHour;
      this.envController.setTimeOverrideHour(this.simulatedHour);
      this.syncEnvironmentToScene(this.envController.getState());
    }
  }

  public isAutoTimeEnabled(): boolean {
    return this.autoTimeEnabled;
  }

  private advanceSimulatedTime(deltaHours: number): void {
    if (!this.envController) return;
    const st = this.envController.getState();
    const base = st.timeOverrideHour ?? st.localHour;
    this.simulatedHour = ((base + deltaHours) % 24 + 24) % 24;
    this.envController.setTimeOverrideHour(this.simulatedHour);
    this.syncEnvironmentToScene(this.envController.getState());
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'TEXTAREA' ||
        (target.tagName === 'INPUT' && (target as HTMLInputElement).type === 'text'))
    ) {
      return;
    }

    if (e.key === 'a' || e.key === 'A') {
      if (e.repeat) return;
      e.preventDefault();
      this.setAutoTimeEnabled(!this.autoTimeEnabled);
      return;
    }

    if (e.key === 'ArrowRight') {
      e.preventDefault();
      this.autoTimeEnabled = false;
      this.heldArrowRight = true;
      if (!e.repeat) {
        // 單下微調約 4 分鐘，長按則交由 tick(dt) 以與 A 鍵完全一致的速度滑順推進
        this.advanceSimulatedTime(0.06);
      }
      return;
    }

    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      this.autoTimeEnabled = false;
      this.heldArrowLeft = true;
      if (!e.repeat) {
        this.advanceSimulatedTime(-0.06);
      }
    }
  }

  private handleKeyUp(e: KeyboardEvent): void {
    if (e.key === 'ArrowRight') this.heldArrowRight = false;
    if (e.key === 'ArrowLeft') this.heldArrowLeft = false;
  }

  public setWeatherOverride(preset: WeatherOverridePreset): void {
    this.envController.setWeatherOverride(preset);
    this.syncEnvironmentToScene(this.envController.getState());
  }

  /**
   * 深度倍率：舊版網格調整深度位移量；平面圖層則把每層到玻璃的距離一起縮放
   * （平面大小會跟著重算，中心視角仍完全對齊）。
   */
  public setDepthMultiplier(value: number): void {
    this.depthMultiplier = THREE.MathUtils.clamp(value, 0, 2.5);
    for (const layer of this.layers) {
      if (layer.isPlane) {
        const z = layer.baseZ * Math.max(this.depthMultiplier, 0.1);
        const size = this.offAxisCamera.computeLayerWorldSize(z, layer.effectiveOverscan);
        layer.mesh.position.z = z;
        layer.mesh.scale.setScalar(size.width / layer.baseWidth);
      } else {
        layer.material.uniforms.uDepthScale.value = layer.baseDepthScale * this.depthMultiplier;
      }
    }
    if (this.skyMesh) {
      const z = this.skyBaseZ * Math.max(this.depthMultiplier, 0.1);
      const size = this.offAxisCamera.computeLayerWorldSize(z, this.skyOverscan);
      this.skyMesh.position.z = z;
      this.skyMesh.scale.setScalar(size.width / this.skyBaseWidth);
    }
    this.rebuildCoverage();
  }

  public getOverscanRatio(): number {
    return this.config?.overscan_ratio ?? 1.09;
  }

  /** 即時調整畫面外擴倍率（同步重算各層與天空尺寸及不露邊安全範圍） */
  public setOverscanRatio(ratio: number): void {
    if (!this.config || !this.offAxisCamera) return;
    this.config.overscan_ratio = THREE.MathUtils.clamp(ratio, 1.02, 1.4);
    for (const layer of this.layers) {
      layer.effectiveOverscan = this.computeEffectiveOverscan(layer.config);
      const z = layer.isPlane ? layer.baseZ * Math.max(this.depthMultiplier, 0.1) : layer.baseZ;
      const size = this.offAxisCamera.computeLayerWorldSize(z, layer.effectiveOverscan);
      layer.mesh.scale.setScalar(size.width / layer.baseWidth);
    }
    if (this.skyMesh) {
      const farthestLayer = this.layers.reduce<LayerRuntime | null>(
        (acc, cur) => (!acc || cur.baseZ < acc.baseZ ? cur : acc),
        null,
      );
      this.skyOverscan = (farthestLayer?.effectiveOverscan ?? this.config.overscan_ratio) * 1.12;
      const z = this.skyBaseZ * Math.max(this.depthMultiplier, 0.1);
      const size = this.offAxisCamera.computeLayerWorldSize(z, this.skyOverscan);
      this.skyMesh.scale.setScalar(size.width / this.skyBaseWidth);
    }
    this.rebuildCoverage();
  }

  public setDebugView(mode: DebugViewMode): void {
    this.debugView = mode;
    for (const layer of this.layers) {
      layer.material.uniforms.uDebugView.value = mode;
    }
  }

  public getFaceTracker(): WebcamFaceTracker {
    return this.faceTracker;
  }

  public setDynamicZEnabled(enabled: boolean): void {
    this.eyeInput?.setDynamicZ(enabled);
  }

  public isDynamicZEnabled(): boolean {
    return this.eyeInput?.dynamicZEnabled ?? true;
  }

  public resetEye(): void {
    this.eyeInput?.resetToCenter(false);
  }

  public setEyePosition(x: number, y: number, z: number): void {
    this.eyeInput?.setExternalEyePosition(x, y, z);
  }

  public start(): void {
    if (this.rafId) return;
    this.lastTimeMs = performance.now();
    const tick = (nowMs: number) => {
      this.rafId = requestAnimationFrame(tick);
      const dt = Math.min((nowMs - this.lastTimeMs) / 1000, 0.1);
      this.lastTimeMs = nowMs;
      this.elapsedSec += dt;

      this.fpsAccum += dt;
      this.fpsFrames += 1;
      if (this.fpsAccum >= 0.4) {
        this.currentFps = Math.round(this.fpsFrames / this.fpsAccum);
        this.fpsAccum = 0;
        this.fpsFrames = 0;
      }

      // 時間推進：左右鍵長按優先（與 A 鍵自動跑時間完全一致的速度）
      const keyDir = (this.heldArrowRight ? 1 : 0) - (this.heldArrowLeft ? 1 : 0);
      if (keyDir !== 0) {
        this.advanceSimulatedTime(keyDir * this.timePlayRateHrPerSec * dt);
      } else if (this.autoTimeEnabled) {
        this.advanceSimulatedTime(this.timePlayRateHrPerSec * dt);
      } else {
        // 每 0.25s 更新一次環境時間與太陽軌跡
        this.envUpdateAccum += dt;
        if (this.envController && this.envUpdateAccum >= 0.25) {
          this.envUpdateAccum = 0;
          this.syncEnvironmentToScene(this.envController.update());
        }
      }

      if (this.skyMesh) {
        (this.skyMesh.material as THREE.ShaderMaterial).uniforms.uTime.value = this.elapsedSec;
      }

      for (const layer of this.layers) {
        if (layer.isPlane) layer.material.uniforms.uTime.value = this.elapsedSec;
      }

      if (this.eyeInput && this.offAxisCamera) {
        const eye = this.eyeInput.update(dt);
        // 人眼超出圖層能蓋住的範圍時，拉回到邊緣不露出的最遠處
        constrainEye(
          eye,
          this.offAxisCamera.defaultEyePos,
          this.offAxisCamera.screenWidth * 0.5,
          this.offAxisCamera.screenHeight * 0.5,
          this.coverage,
          this.constrainedEye,
        );
        this.eyeClamped = this.constrainedEye.distanceToSquared(eye) > 1e-8;
        this.offAxisCamera.updateFromEyePosition(this.constrainedEye);
      }

      if (this.offAxisCamera) {
        this.renderer.render(this.scene, this.offAxisCamera.camera);
      }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  public getStats(): PlayerStats {
    const eye = this.eyeInput ? this.constrainedEye : new THREE.Vector3();
    return {
      fps: this.currentFps,
      eye: { x: eye.x, y: eye.y, z: eye.z },
      eyeSource: this.eyeInput?.source ?? 'camera',
      sceneId: this.config?.scene_id ?? '-',
      depthMultiplier: this.depthMultiplier,
      debugView: this.debugView,
      drawCalls: this.renderer.info.render.calls,
      triangles: this.renderer.info.render.triangles,
      env: this.envController.getState(),
      eyeClamped: this.eyeClamped,
      safeZone: this.safeZone,
      layerCount: this.layers.length,
      faceTrack: {
        state: this.faceTracker.state,
        detail: this.faceTracker.stateDetail,
        fps: this.faceTracker.trackFps,
      },
    };
  }

  private handleResize(): void {
    this.renderer.setPixelRatio(1);
    this.layoutCanvas();
    this.rebuildCoverage();
  }

  /**
   * 決定畫布大小。橫式畫面填滿（比例不同時裁切窗景中央）；
   * 直式畫面（例如手機直拿）改成把整個窗戶等比縮進來、上下留黑邊，
   * 這樣窗角的近景常春藤也看得到，遠近層的視差才看得出來。
   */
  private layoutCanvas(): void {
    const vw = window.innerWidth;
    const vh = Math.max(window.innerHeight, 1);
    const [sw, sh] = this.config?.screen_physical_size_m ?? [16, 9];
    const windowAspect = sw / sh;
    const viewAspect = vw / vh;
    let w = vw;
    let h = vh;
    if (viewAspect < 1) {
      // 手機直拿：等比縮進寬度、上下留黑邊
      h = Math.min(vh, Math.round(vw / windowAspect));
    } else if (viewAspect > windowAspect * 1.05) {
      // 超寬手機橫拿（如 iPhone 2.16:1）：鎖定 16:9 實體窗比例置中，避免上下被額外裁切放大
      w = Math.min(vw, Math.round(vh * windowAspect));
    }
    const style = this.canvas.style;
    style.width = `${w}px`;
    style.height = `${h}px`;
    style.marginTop = h < vh ? `${Math.round((vh - h) / 2)}px` : '0px';
    style.marginLeft = w < vw ? `${Math.round((vw - w) / 2)}px` : '0px';
    this.renderer.setSize(w, h, false);
    this.offAxisCamera?.setViewportAspect(w / h);
  }

  private clearSceneObjects(): void {
    for (const l of this.layers) {
      l.video?.pause();
      l.videoTexture?.dispose();
      for (const key of ['uMap', 'uMainMap', 'uGoldenMap', 'uNightMap', 'uDepthMap', 'uNormalMap', 'uEmissiveMap']) {
        const tex = l.material.uniforms[key]?.value as THREE.Texture | undefined;
        if (tex && tex !== this.fallbackTexture && tex !== l.videoTexture) tex.dispose();
      }
      l.mesh.geometry.dispose();
      l.material.dispose();
      this.scene.remove(l.mesh);
    }
    this.layers = [];

    if (this.skyMesh) {
      this.skyMesh.geometry.dispose();
      (this.skyMesh.material as THREE.Material).dispose();
      this.scene.remove(this.skyMesh);
    }
    this.eyeInput?.dispose();
    this.envController?.dispose();
  }

  public dispose(): void {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    window.removeEventListener('resize', this.onResizeBound);
    window.removeEventListener('keydown', this.onKeyDownBound, true);
    window.removeEventListener('keyup', this.onKeyUpBound, true);
    window.removeEventListener('blur', this.onWindowBlurBound);
    this.faceTracker.dispose();
    this.clearSceneObjects();
    this.fallbackTexture.dispose();
    this.renderer.dispose();
  }
}

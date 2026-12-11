import * as THREE from 'three';
import type { SceneConfig, SceneLayerConfig, SceneParticleConfig } from '../types/sceneConfig';
import { OffAxisCamera } from './OffAxisCamera';
import { EyeTrackerInput } from './EyeTrackerInput';
import { createWindowFrameMesh } from './WindowFrameMesh';
import { createSkyBackdropMesh } from '../shaders/skyShader';
import { createGlassRainMesh } from '../shaders/glassRainShader';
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

interface ParticleRuntime {
  config: SceneParticleConfig;
  points: THREE.Points;
  velocities: Float32Array;
  boundsX: number;
  boundsY: number;
}

export type DebugViewMode = 0 | 1 | 2 | 3;

export interface PlayerStats {
  fps: number;
  eye: { x: number; y: number; z: number };
  eyeSource: string;
  sceneId: string;
  l3Mode: '3in1' | '2in1';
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
  private envController!: EnvironmentController;
  private config!: SceneConfig;
  private sceneBaseUrl = '';

  private skyMesh!: THREE.Mesh;
  private glassRainMesh?: THREE.Mesh;
  private windowFrameGroup?: THREE.Group;
  private layers: LayerRuntime[] = [];
  private particles: ParticleRuntime[] = [];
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
  private debugView: DebugViewMode = 0;
  private l3Mode: '3in1' | '2in1' = '3in1';
  private coverage: LayerCoverage[] = [];
  private safeZone = { maxX: 0, maxY: 0, minZ: 0 };
  private readonly constrainedEye = new THREE.Vector3();
  private eyeClamped = false;
  private particlesEnabled = true;
  private glassRainEnabled = true;
  private frameVisible = false;

  private readonly onResizeBound: () => void;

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

    // 基礎燈光（供 Z=0 3D 實心窗框 MeshStandardMaterial 使用）
    const ambient = new THREE.AmbientLight(0xdbe8f8, 0.9);
    const keyLight = new THREE.DirectionalLight(0xfff3dc, 1.1);
    keyLight.position.set(0.6, 0.8, 1.5);
    this.scene.add(ambient, keyLight);

    this.onResizeBound = this.handleResize.bind(this);
    window.addEventListener('resize', this.onResizeBound);
  }

  public async loadScene(sceneConfigUrl: string): Promise<void> {
    // 支援本專案 scene_config.json、banana3 的 scene_config.json，以及 layers.json
    const loaded = await loadSceneManifest(sceneConfigUrl);
    this.config = loaded.config;
    this.sceneBaseUrl = loaded.baseUrl;

    this.clearSceneObjects();

    // 1. 建立離軸相機、人眼輸入與環境控制器
    this.offAxisCamera = new OffAxisCamera(
      this.config.screen_physical_size_m,
      this.config.default_eye_pos_m,
    );
    this.layoutCanvas();
    this.eyeInput = new EyeTrackerInput(
      this.canvas,
      this.config.default_eye_pos_m,
      this.config.screen_physical_size_m,
      this.config.viewing_zone,
    );
    this.envController = new EnvironmentController(this.config.environment);

    // 2. 天空底層（renderOrder: 5, depthWrite: false）
    this.skyMesh = createSkyBackdropMesh();
    this.scene.add(this.skyMesh);

    // 3. 混合圖層（L1 / L2 / L3...）
    for (const layerCfg of this.config.layers) {
      const runtime = await this.createLayer(layerCfg);
      this.layers.push(runtime);
      this.scene.add(runtime.mesh);
    }

    // 4. 夾層 3D 粒子系統（depthWrite: false）
    if (this.config.particles) {
      for (const pCfg of this.config.particles) {
        const pRuntime = this.createParticles(pCfg);
        this.particles.push(pRuntime);
        this.scene.add(pRuntime.points);
      }
    }

    // 5. Z = -0.01 玻璃雨滴層（renderOrder: 35, depthWrite: false）
    const rainCfg = this.config.environment?.glass_rain_layer;
    if (!rainCfg || rainCfg.enabled) {
      this.glassRainMesh = createGlassRainMesh(
        this.config.screen_physical_size_m[0],
        this.config.screen_physical_size_m[1],
        rainCfg?.z_base ?? -0.01,
        rainCfg?.render_order ?? 35,
      );
      this.scene.add(this.glassRainMesh);
    }

    // 6. Z = 0 實心 3D 窗框內壁（實體產品已有真窗框，預設隱藏，僅供 PC 開發測試開關）
    this.windowFrameGroup = createWindowFrameMesh(
      this.config.screen_physical_size_m[0],
      this.config.screen_physical_size_m[1],
    );
    this.windowFrameGroup.visible = this.frameVisible;
    this.scene.add(this.windowFrameGroup);

    this.rebuildCoverage();
    this.syncEnvironmentToScene(this.envController.update());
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
  private async createPlaneLayer(cfg: SceneLayerConfig): Promise<LayerRuntime> {
    const overscan = this.computeEffectiveOverscan(cfg);
    const size = this.offAxisCamera.computeLayerWorldSize(cfg.z_base, overscan);
    const m = cfg.motion ?? {};
    const sway = m.sway ?? 0;
    const [segX, segY] = cfg.mesh_segments && (cfg.mesh_segments[0] > 1 || cfg.mesh_segments[1] > 1)
      ? cfg.mesh_segments
      : sway !== 0
        ? [24, 24]
        : [1, 1];
    const geom = new THREE.PlaneGeometry(size.width, size.height, segX, segY);

    const mainTex = await this.loadImageTexture(this.resolveAsset(cfg.src), true);
    const emissiveTex = cfg.emissive_map
      ? await this.loadImageTexture(this.resolveAsset(cfg.emissive_map))
      : this.fallbackTexture;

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
    // 動態造成的最大位移（佔寬度比例），從可移動範圍扣掉，避免擺動時露邊
    const motionMarginRatio =
      Math.abs(m.bob_x ?? 0) + Math.abs(m.bob_y ?? 0) + Math.abs(sway) + Math.abs(Math.sin(rotRad)) * (diag / size.width);

    const material = new THREE.ShaderMaterial({
      vertexShader: planeLayerVertexShader,
      fragmentShader: planeLayerFragmentShader,
      transparent: true,
      premultipliedAlpha: true,
      depthWrite: false,
      depthTest: true,
      uniforms: {
        uMap: { value: mainTex },
        uEmissiveMap: { value: emissiveTex },
        uHasEmissiveMap: { value: Boolean(cfg.emissive_map) },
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
        uDayTint: { value: new THREE.Color(1, 1, 1) },
        uNightTint: { value: new THREE.Color(1, 1, 1) },
        uNightFactor: { value: 0 },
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
      baseDepthScale: 0,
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

  private async createLayer(cfg: SceneLayerConfig): Promise<LayerRuntime> {
    if (cfg.type === 'image_plane') {
      return this.createPlaneLayer(cfg);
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
      const loaded = await this.loadVideoTexture(this.resolveAsset(cfg.src));
      video = loaded.video;
      videoTexture = loaded.texture;
      mainTex = videoTexture;
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        texelSize.set(1 / video.videoWidth, 1 / video.videoHeight);
      }
    } else {
      mainTex = await this.loadImageTexture(this.resolveAsset(cfg.src), true);
      const img = mainTex.image as HTMLImageElement | undefined;
      if (img && img.width > 0 && img.height > 0) {
        texelSize.set(1 / img.width, 1 / img.height);
      }
    }

    const depthTex = cfg.depth_map
      ? await this.loadImageTexture(this.resolveAsset(cfg.depth_map))
      : this.fallbackTexture;
    const normalTex = cfg.normal_map
      ? await this.loadImageTexture(this.resolveAsset(cfg.normal_map))
      : this.fallbackTexture;
    const emissiveTex = cfg.emissive_map
      ? await this.loadImageTexture(this.resolveAsset(cfg.emissive_map))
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

  private createParticles(cfg: SceneParticleConfig): ParticleRuntime {
    const [zMin, zMax] = cfg.z_range;
    const midZ = (zMin + zMax) * 0.5;
    const spanSize = this.offAxisCamera.computeLayerWorldSize(midZ, this.config.overscan_ratio * 1.15);
    const boundsX = spanSize.width * 0.5;
    const boundsY = spanSize.height * 0.5;

    const positions = new Float32Array(cfg.count * 3);
    const velocities = new Float32Array(cfg.count * 3);

    for (let i = 0; i < cfg.count; i++) {
      positions[i * 3] = (Math.random() * 2 - 1) * boundsX;
      positions[i * 3 + 1] = (Math.random() * 2 - 1) * boundsY;
      positions[i * 3 + 2] = zMin + Math.random() * (zMax - zMin);

      if (cfg.preset === 'rain_streaks') {
        velocities[i * 3] = -0.18 - Math.random() * 0.14;
        velocities[i * 3 + 1] = -1.7 - Math.random() * 1.0;
        velocities[i * 3 + 2] = 0;
      } else {
        velocities[i * 3] = -0.08 + Math.random() * 0.16;
        velocities[i * 3 + 1] = -0.25 - Math.random() * 0.2;
        velocities[i * 3 + 2] = 0;
      }
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));

    const spriteTex = this.createParticleSpriteTexture(cfg.preset);
    const mat = new THREE.PointsMaterial({
      map: spriteTex,
      size: cfg.preset === 'rain_streaks' ? 0.044 : 0.032,
      sizeAttenuation: true,
      transparent: true,
      opacity: 0.58,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
      color: cfg.preset === 'rain_streaks' ? 0xd2e6ff : 0xffffff,
    });

    const points = new THREE.Points(geom, mat);
    points.name = `Particles_${cfg.preset}`;
    points.renderOrder = cfg.render_order;
    points.frustumCulled = false;

    return { config: cfg, points, velocities, boundsX, boundsY };
  }

  private createParticleSpriteTexture(preset: SceneParticleConfig['preset']): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 32;
    c.height = 64;
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, c.width, c.height);

    if (preset === 'rain_streaks') {
      const grad = ctx.createLinearGradient(16, 0, 16, 64);
      grad.addColorStop(0.0, 'rgba(220,238,255,0)');
      grad.addColorStop(0.4, 'rgba(220,238,255,0.65)');
      grad.addColorStop(0.85, 'rgba(245,250,255,0.95)');
      grad.addColorStop(1.0, 'rgba(255,255,255,0)');
      ctx.fillStyle = grad;
      ctx.fillRect(14, 4, 4, 56);
    } else {
      const grad = ctx.createRadialGradient(16, 32, 1, 16, 32, 14);
      grad.addColorStop(0, 'rgba(255,255,255,0.95)');
      grad.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(16, 32, 14, 0, Math.PI * 2);
      ctx.fill();
    }

    const tex = new THREE.CanvasTexture(c);
    tex.generateMipmaps = false;
    tex.minFilter = THREE.LinearFilter;
    return tex;
  }

  /**
   * @param colorWithAlpha 主要彩色貼圖：上傳時預乘 Alpha（透明邊緣內插不會出現黑邊或殘色），並產生 mipmap 避免縮小時閃爍
   */
  private loadImageTexture(url: string, colorWithAlpha = false): Promise<THREE.Texture> {
    return new Promise((resolve, reject) => {
      this.textureLoader.load(
        url,
        (tex) => {
          tex.colorSpace = THREE.NoColorSpace; // shader 內手動解 sRGB
          tex.premultiplyAlpha = colorWithAlpha;
          tex.magFilter = THREE.LinearFilter;
          tex.generateMipmaps = colorWithAlpha;
          tex.minFilter = colorWithAlpha ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
          tex.anisotropy = colorWithAlpha ? Math.min(4, this.renderer.capabilities.getMaxAnisotropy()) : 1;
          tex.wrapS = THREE.ClampToEdgeWrapping;
          tex.wrapT = THREE.ClampToEdgeWrapping;
          resolve(tex);
        },
        undefined,
        (err) => reject(err),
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
    return `${this.sceneBaseUrl}${relPath}`;
  }

  /** 將 EnvironmentController 計算結果同步到所有 Shader、影片 playbackRate 與雨滴層 */
  private syncEnvironmentToScene(env: EnvironmentFrameState): void {
    // 1. 24 小時漸層天空
    if (this.skyMesh) {
      const skyU = (this.skyMesh.material as THREE.ShaderMaterial).uniforms;
      skyU.uZenithColor.value.copy(env.zenithColor);
      skyU.uHorizonColor.value.copy(env.horizonColor);
      skyU.uGlowColor.value.copy(env.glowColor);
      skyU.uSunScreenPos.value.copy(env.sunScreenPos);
      skyU.uSunGlowStrength.value = env.sunGlowStrength;
      skyU.uNightFactor.value = env.nightFactor;
      skyU.uCloudCover.value = env.cloudCoverNorm;
    }

    // 2. 各層晝夜調色、（選配）打光與霧氣、風速 playbackRate
    for (const layer of this.layers) {
      const u = layer.material.uniforms;
      u.uNightFactor.value = env.nightFactor;
      u.uDayTint.value.copy(env.dayTint);
      u.uNightTint.value.copy(env.nightTint);
      if (!layer.isPlane) {
        u.uSunDir.value.copy(env.sunDir);
        u.uSunColor.value.copy(env.sunColor);
        u.uAmbientColor.value.copy(env.ambientColor);
        u.uFogColor.value.copy(env.fogColor);
      }

      // 風速連動 video.playbackRate（[0.6, 1.5]，加遲滯避免頻繁重設干擾 VPU）
      if (layer.video && Math.abs(layer.lastAppliedRate - env.windPlaybackRate) > 0.03) {
        layer.video.playbackRate = env.windPlaybackRate;
        layer.lastAppliedRate = env.windPlaybackRate;
      }
    }

    // 3. 夾層雨絲粒子：依 precipitation 啟閉與調濃淡
    for (const p of this.particles) {
      if (p.config.preset === 'rain_streaks') {
        const active = this.particlesEnabled && env.rainIntensity > 0.04;
        p.points.visible = active;
        const mat = p.points.material as THREE.PointsMaterial;
        mat.opacity = THREE.MathUtils.lerp(0.25, 0.78, env.rainIntensity);
      } else {
        p.points.visible = this.particlesEnabled;
      }
    }

    // 4. Z = -0.01 玻璃雨滴層
    if (this.glassRainMesh) {
      const rainActive = this.glassRainEnabled && env.rainIntensity > 0.04;
      this.glassRainMesh.visible = rainActive;
      const rainU = (this.glassRainMesh.material as THREE.ShaderMaterial).uniforms;
      rainU.uRainIntensity.value = env.rainIntensity;
      rainU.uWindX.value = (env.windLateralFactor - 0.8) * 0.5;
      rainU.uTintColor.value.copy(env.horizonColor);
      rainU.uNightFactor.value = env.nightFactor;
    }
  }

  public async setL3PackedMode(mode: '3in1' | '2in1'): Promise<void> {
    const l3 = this.layers.find((l) => l.config.id === 'L3' && !l.isPlane);
    if (!l3 || this.l3Mode === mode) return;

    const targetSrc = mode === '3in1' ? l3.config.src : l3.config.alt_2in1_src;
    if (!targetSrc) return;

    const loaded = await this.loadVideoTexture(this.resolveAsset(targetSrc));
    if (l3.video) {
      l3.video.pause();
      l3.video.src = '';
    }
    l3.videoTexture?.dispose();

    l3.video = loaded.video;
    l3.videoTexture = loaded.texture;
    l3.lastAppliedRate = 1.0;
    l3.material.uniforms.uMainMap.value = loaded.texture;
    l3.material.uniforms.uPackMode.value = mode === '3in1' ? 3 : 2;
    l3.material.uniforms.uDepthMode.value = mode === '3in1' ? 2 : 1;
    if (loaded.video.videoWidth > 0 && loaded.video.videoHeight > 0) {
      l3.material.uniforms.uMainTexelSize.value.set(
        1 / loaded.video.videoWidth,
        1 / loaded.video.videoHeight,
      );
    }
    this.l3Mode = mode;
    this.syncEnvironmentToScene(this.envController.getState());
  }

  public setTimeOverrideHour(hour: number | null): void {
    this.envController.setTimeOverrideHour(hour);
    this.syncEnvironmentToScene(this.envController.getState());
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
    this.rebuildCoverage();
  }

  public setDebugView(mode: DebugViewMode): void {
    this.debugView = mode;
    for (const layer of this.layers) {
      layer.material.uniforms.uDebugView.value = mode;
    }
  }

  public setCenterLock(locked: boolean): void {
    this.eyeInput?.setCenterLock(locked);
  }

  public setAutoDemo(enabled: boolean): void {
    this.eyeInput?.setAutoDemo(enabled);
  }

  public setMullionsVisible(visible: boolean): void {
    const mullions = this.windowFrameGroup?.getObjectByName('WindowMullions');
    if (mullions) mullions.visible = visible;
  }

  public isMullionsVisible(): boolean {
    const mullions = this.windowFrameGroup?.getObjectByName('WindowMullions');
    return mullions ? mullions.visible : false;
  }

  public resetEye(): void {
    this.eyeInput?.resetToCenter(false);
  }

  public setEyePosition(x: number, y: number, z: number): void {
    this.eyeInput?.setExternalEyePosition(x, y, z);
  }

  public setParticlesVisible(visible: boolean): void {
    this.particlesEnabled = visible;
    this.syncEnvironmentToScene(this.envController.getState());
  }

  public setGlassRainVisible(visible: boolean): void {
    this.glassRainEnabled = visible;
    this.syncEnvironmentToScene(this.envController.getState());
  }

  public setWindowFrameVisible(visible: boolean): void {
    this.frameVisible = visible;
    if (this.windowFrameGroup) {
      this.windowFrameGroup.visible = visible;
    }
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

      // 每 0.25s 更新一次環境時間與太陽軌跡
      this.envUpdateAccum += dt;
      if (this.envController && this.envUpdateAccum >= 0.25) {
        this.envUpdateAccum = 0;
        this.syncEnvironmentToScene(this.envController.update());
      }

      if (this.skyMesh) {
        (this.skyMesh.material as THREE.ShaderMaterial).uniforms.uTime.value = this.elapsedSec;
      }
      if (this.glassRainMesh && this.glassRainMesh.visible) {
        (this.glassRainMesh.material as THREE.ShaderMaterial).uniforms.uTime.value = this.elapsedSec;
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

      if (this.particlesEnabled && this.envController) {
        this.updateParticles(dt, this.envController.getState().windLateralFactor);
      }

      if (this.offAxisCamera) {
        this.renderer.render(this.scene, this.offAxisCamera.camera);
      }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private updateParticles(dt: number, windFactor: number): void {
    for (const p of this.particles) {
      if (!p.points.visible) continue;
      const attr = p.points.geometry.getAttribute('position') as THREE.BufferAttribute;
      const arr = attr.array as Float32Array;
      const vel = p.velocities;
      const count = p.config.count;

      for (let i = 0; i < count; i++) {
        const ix = i * 3;
        arr[ix] += vel[ix] * windFactor * dt;
        arr[ix + 1] += vel[ix + 1] * dt;

        if (arr[ix + 1] < -p.boundsY) {
          arr[ix + 1] = p.boundsY;
          arr[ix] = (Math.random() * 2 - 1) * p.boundsX;
        }
        if (arr[ix] < -p.boundsX) arr[ix] = p.boundsX;
        if (arr[ix] > p.boundsX) arr[ix] = -p.boundsX;
      }
      attr.needsUpdate = true;
    }
  }

  public getStats(): PlayerStats {
    const eye = this.eyeInput ? this.constrainedEye : new THREE.Vector3();
    return {
      fps: this.currentFps,
      eye: { x: eye.x, y: eye.y, z: eye.z },
      eyeSource: this.eyeInput?.source ?? 'pointer',
      sceneId: this.config?.scene_id ?? '-',
      l3Mode: this.l3Mode,
      depthMultiplier: this.depthMultiplier,
      debugView: this.debugView,
      drawCalls: this.renderer.info.render.calls,
      triangles: this.renderer.info.render.triangles,
      env: this.envController.getState(),
      eyeClamped: this.eyeClamped,
      safeZone: this.safeZone,
      layerCount: this.layers.length,
    };
  }

  public isParticlesVisible(): boolean {
    return this.particlesEnabled;
  }

  public isGlassRainVisible(): boolean {
    return this.glassRainEnabled;
  }

  public isWindowFrameVisible(): boolean {
    return this.frameVisible;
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
    let w = vw;
    let h = vh;
    if (vw / vh < 1) {
      h = Math.min(vh, Math.round(vw / windowAspect));
    }
    const style = this.canvas.style;
    style.width = `${w}px`;
    style.height = `${h}px`;
    style.marginTop = h < vh ? `${Math.round((vh - h) / 2)}px` : '0px';
    this.renderer.setSize(w, h, false);
    this.offAxisCamera?.setViewportAspect(w / h);
  }

  private clearSceneObjects(): void {
    for (const l of this.layers) {
      l.video?.pause();
      l.videoTexture?.dispose();
      for (const key of ['uMap', 'uMainMap', 'uDepthMap', 'uNormalMap', 'uEmissiveMap']) {
        const tex = l.material.uniforms[key]?.value as THREE.Texture | undefined;
        if (tex && tex !== this.fallbackTexture && tex !== l.videoTexture) tex.dispose();
      }
      l.mesh.geometry.dispose();
      l.material.dispose();
      this.scene.remove(l.mesh);
    }
    this.layers = [];

    for (const p of this.particles) {
      p.points.geometry.dispose();
      (p.points.material as THREE.Material).dispose();
      this.scene.remove(p.points);
    }
    this.particles = [];

    if (this.skyMesh) {
      this.skyMesh.geometry.dispose();
      (this.skyMesh.material as THREE.Material).dispose();
      this.scene.remove(this.skyMesh);
    }
    if (this.glassRainMesh) {
      this.glassRainMesh.geometry.dispose();
      (this.glassRainMesh.material as THREE.Material).dispose();
      this.scene.remove(this.glassRainMesh);
      this.glassRainMesh = undefined;
    }
    if (this.windowFrameGroup) {
      this.scene.remove(this.windowFrameGroup);
      this.windowFrameGroup = undefined;
    }
    this.eyeInput?.dispose();
    this.envController?.dispose();
  }

  public dispose(): void {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    window.removeEventListener('resize', this.onResizeBound);
    this.clearSceneObjects();
    this.fallbackTexture.dispose();
    this.renderer.dispose();
  }
}

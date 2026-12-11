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

export interface LayerRuntime {
  config: SceneLayerConfig;
  mesh: THREE.Mesh;
  material: THREE.ShaderMaterial;
  video?: HTMLVideoElement;
  videoTexture?: THREE.VideoTexture;
  baseDepthScale: number;
  lastAppliedRate: number;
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
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    this.renderer.sortObjects = true;
    this.renderer.autoClear = true;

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
    const res = await fetch(sceneConfigUrl);
    if (!res.ok) {
      throw new Error(`無法載入 scene_config.json：${res.status} ${res.statusText}`);
    }
    this.config = (await res.json()) as SceneConfig;
    this.sceneBaseUrl = sceneConfigUrl.slice(0, sceneConfigUrl.lastIndexOf('/') + 1);

    this.clearSceneObjects();

    // 1. 建立離軸相機、人眼輸入與環境控制器
    this.offAxisCamera = new OffAxisCamera(
      this.config.screen_physical_size_m,
      this.config.default_eye_pos_m,
    );
    this.eyeInput = new EyeTrackerInput(
      this.canvas,
      this.config.default_eye_pos_m,
      this.config.screen_physical_size_m,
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

    this.syncEnvironmentToScene(this.envController.update());
  }

  private async createLayer(cfg: SceneLayerConfig): Promise<LayerRuntime> {
    // L1 純天空雲海加大安全邊界（1.6x），防止大角度抬頭或非 16:9 視窗露出頂部藍底
    const effectiveOverscan =
      cfg.type === 'video_opaque' ? Math.max(this.config.overscan_ratio, 1.6) : this.config.overscan_ratio;
    const size = this.offAxisCamera.computeLayerWorldSize(cfg.z_base, effectiveOverscan);
    const [segX, segY] = cfg.mesh_segments;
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
      mainTex = await this.loadImageTexture(this.resolveAsset(cfg.src));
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

    const distFromWindow = Math.abs(cfg.z_base);
    const fogAmount =
      cfg.type === 'video_opaque' ? 0.14 : THREE.MathUtils.clamp(distFromWindow * 0.08, 0.02, 0.34);

    const material = new THREE.ShaderMaterial({
      vertexShader: layerVertexShader,
      fragmentShader: layerFragmentShader,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      uniforms: {
        uMainMap: { value: mainTex },
        uDepthMap: { value: depthTex },
        uNormalMap: { value: normalTex },
        uEmissiveMap: { value: emissiveTex },
        uPackMode: { value: packMode },
        uDepthMode: { value: depthMode },
        uDepthScale: { value: cfg.depth_scale * this.depthMultiplier },
        uDefaultEyePos: { value: this.offAxisCamera.defaultEyePos.clone() },
        uHasNormalMap: { value: Boolean(cfg.normal_map) },
        uHasEmissiveMap: { value: Boolean(cfg.emissive_map) },
        uMainTexelSize: { value: texelSize },
        uSobelStrength: { value: 3.2 },
        uSunDir: { value: new THREE.Vector3(0.4, 0.7, 0.6).normalize() },
        uSunColor: { value: new THREE.Color('#fff1d6') },
        uAmbientColor: { value: new THREE.Color('#8ea5bf') },
        uNightFactor: { value: 0.0 },
        uFogColor: { value: new THREE.Color('#b8cbe0') },
        uFogAmount: { value: fogAmount },
        uLayerOpacity: { value: cfg.type === 'video_opaque' ? 0.72 : 1.0 },
        uDebugView: { value: this.debugView },
      },
    });

    const mesh = new THREE.Mesh(geom, material);
    mesh.name = `Layer_${cfg.id}`;
    mesh.position.set(0, 0, cfg.z_base);
    mesh.renderOrder = cfg.render_order;
    mesh.frustumCulled = false;

    return {
      config: cfg,
      mesh,
      material,
      video,
      videoTexture,
      baseDepthScale: cfg.depth_scale,
      lastAppliedRate: 1.0,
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

  private loadImageTexture(url: string): Promise<THREE.Texture> {
    return new Promise((resolve, reject) => {
      this.textureLoader.load(
        url,
        (tex) => {
          tex.minFilter = THREE.LinearFilter;
          tex.magFilter = THREE.LinearFilter;
          tex.generateMipmaps = false;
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

    // 2. 各層光照、霧氣、雲量濃淡與風速 playbackRate
    for (const layer of this.layers) {
      const u = layer.material.uniforms;
      u.uSunDir.value.copy(env.sunDir);
      u.uSunColor.value.copy(env.sunColor);
      u.uAmbientColor.value.copy(env.ambientColor);
      u.uNightFactor.value = env.nightFactor;
      u.uFogColor.value.copy(env.fogColor);

      // L1 遠景真實雲海依 cloud_cover 微調透明度，晴天仍保留自然真實雲海質感
      if (layer.config.type === 'video_opaque') {
        u.uLayerOpacity.value = THREE.MathUtils.lerp(0.68, 0.96, env.cloudCoverNorm);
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
    const l3 = this.layers.find((l) => l.config.id === 'L3');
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

  public setDepthMultiplier(value: number): void {
    this.depthMultiplier = THREE.MathUtils.clamp(value, 0, 2.5);
    for (const layer of this.layers) {
      layer.material.uniforms.uDepthScale.value = layer.baseDepthScale * this.depthMultiplier;
    }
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

      if (this.eyeInput && this.offAxisCamera) {
        const eye = this.eyeInput.update(dt);
        this.offAxisCamera.updateFromEyePosition(eye);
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
    const eye = this.eyeInput?.currentEye ?? new THREE.Vector3();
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
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    this.offAxisCamera?.setViewportAspect(window.innerWidth / Math.max(window.innerHeight, 1));
  }

  private clearSceneObjects(): void {
    for (const l of this.layers) {
      l.video?.pause();
      l.videoTexture?.dispose();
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

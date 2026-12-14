import './style.css';
import { SpatialWindowPlayer } from './core/SpatialWindowPlayer';
import { DebugOverlay } from './ui/DebugOverlay';
import type { WeatherOverridePreset } from './core/EnvironmentController';
import { SettingsStore } from './core/SettingsStore';
import { SceneLoaderOverlay } from './ui/SceneLoaderOverlay';

declare global {
  interface Window {
    SpatialWindow?: {
      setEyePosition: (x: number, y: number, z: number) => void;
      resetEye: () => void;
      setTimeOverrideHour: (hour: number | null) => void;
      setWeatherOverride: (preset: WeatherOverridePreset) => void;
      setDepthMultiplier: (v: number) => void;
      getStats: () => ReturnType<SpatialWindowPlayer['getStats']>;
    };
  }
}

async function bootstrap(): Promise<void> {
  const appEl = document.getElementById('app');
  const loaderEl = document.getElementById('scene-loader');
  const canvas = document.getElementById('spatial-canvas') as HTMLCanvasElement | null;
  const hudEl = document.getElementById('debug-hud');
  if (!appEl || !loaderEl || !canvas || !hudEl) {
    throw new Error('找不到畫布、預載層或 HUD 容器節點。');
  }

  const loader = new SceneLoaderOverlay(appEl, loaderEl);
  const player = new SpatialWindowPlayer(canvas);
  const saved = SettingsStore.load();
  const params = new URLSearchParams(window.location.search);
  // ?scene=<資料夾名稱> 或 #<資料夾名稱>；未指定時優先恢復上次停留的場景
  const SCENE_ALIASES: Record<string, string> = { alishan: 'alishan_cypress_01' };
  const sceneFromUrl = (): string => {
    const raw =
      params.get('scene') ??
      (window.location.hash.slice(1) || saved.lastSceneId || 'alishan_cypress_01');
    return SCENE_ALIASES[raw] ?? raw;
  };

  const initialSceneId = sceneFromUrl();
  loader.show(initialSceneId);
  try {
    await player.loadScene(`./scenes/${initialSceneId}/scene_config.json`, (pct, detail) => {
      loader.setProgress(pct, detail);
    });
  } finally {
    // 若發生錯誤仍於下方 catch 顯示，順利則等調參與首次渲染後淡出
  }

  // 套用跨場景全域記憶偏好（靈敏度、動態測距、對時模式、畫面外擴）
  if (typeof saved.sensitivity === 'number') {
    player.getFaceTracker().setSensitivity(saved.sensitivity);
  }
  if (typeof saved.dynamicZEnabled === 'boolean') {
    player.setDynamicZEnabled(saved.dynamicZEnabled);
  }
  if (saved.timeOverrideHour !== undefined) {
    player.setTimeOverrideHour(saved.timeOverrideHour);
  }
  if (typeof saved.overscanRatio === 'number') {
    player.setOverscanRatio(saved.overscanRatio);
  }

  new DebugOverlay(hudEl, player, loader);
  window.addEventListener('hashchange', () => {
    if (!params.get('scene')) window.location.reload();
  });

  // 暴露全域控制介面，供 RK3588 Android WebView / 外部人眼追蹤與測試腳本呼叫
  window.SpatialWindow = {
    setEyePosition: (x, y, z) => player.setEyePosition(x, y, z),
    resetEye: () => player.resetEye(),
    setTimeOverrideHour: (h) => player.setTimeOverrideHour(h),
    setWeatherOverride: (preset) => player.setWeatherOverride(preset),
    setDepthMultiplier: (v) => player.setDepthMultiplier(v),
    getStats: () => player.getStats(),
  };

  player.start();
  loader.hide();
}

bootstrap().catch((err) => {
  console.error('[SpatialWindow] 啟動失敗：', err);
  document.getElementById('app')?.classList.remove('is-loading');
  document.getElementById('scene-loader')?.classList.remove('active');
  const hud = document.getElementById('debug-hud');
  if (hud) {
    hud.innerHTML = `<div style="color:#ff8a8a;">啟動失敗：${String(err)}</div>`;
  }
});


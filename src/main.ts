import './style.css';
import { SpatialWindowPlayer } from './core/SpatialWindowPlayer';
import { DebugOverlay } from './ui/DebugOverlay';
import type { WeatherOverridePreset } from './core/EnvironmentController';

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
  const canvas = document.getElementById('spatial-canvas') as HTMLCanvasElement | null;
  const hudEl = document.getElementById('debug-hud');
  if (!canvas || !hudEl) {
    throw new Error('找不到畫布或 HUD 容器節點。');
  }

  const player = new SpatialWindowPlayer(canvas);
  const params = new URLSearchParams(window.location.search);
  // ?scene=<資料夾名稱> 或 #<資料夾名稱>；資料夾放在 public/scenes/ 底下。#london、#coastal 是內建場景的簡稱
  const SCENE_ALIASES: Record<string, string> = { london: 'london_window_01', coastal: 'coastal_castle_01' };
  const sceneFromUrl = (): string => {
    const raw = params.get('scene') ?? (window.location.hash.slice(1) || 'coastal_castle_01');
    return SCENE_ALIASES[raw] ?? raw;
  };

  await player.loadScene(`./scenes/${sceneFromUrl()}/scene_config.json`);
  new DebugOverlay(hudEl, player);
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
}

bootstrap().catch((err) => {
  console.error('[SpatialWindow] 啟動失敗：', err);
  const hud = document.getElementById('debug-hud');
  if (hud) {
    hud.innerHTML = `<div style="color:#ff8a8a;">啟動失敗：${String(err)}</div>`;
  }
});


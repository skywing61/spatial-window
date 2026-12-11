import type { WeatherOverridePreset } from '../core/EnvironmentController';
import type { DebugViewMode, SpatialWindowPlayer } from '../core/SpatialWindowPlayer';

/**
 * Phase 1 + 2 + 4 完整 Debug Override 面板：
 * - FPS、人眼座標、Draw Calls
 * - 目標時區 0~24h 時間軸拖曳 + 即時同步切換
 * - 天氣覆寫（即時 / 晴 / 雲 / 雨 / 暴雨）與風速 playbackRate 讀數
 * - L3 3合1 / 2合1 切換、深度倍率、RGB/Depth/Normal/Alpha 通道檢視
 */
export class DebugOverlay {
  private readonly container: HTMLElement;
  private readonly player: SpatialWindowPlayer;
  private timerId = 0;

  private fpsBadge!: HTMLElement;
  private eyeReadout!: HTMLElement;
  private gpuReadout!: HTMLElement;
  private envLocReadout!: HTMLElement;
  private envSunReadout!: HTMLElement;
  private envWeatherReadout!: HTMLElement;
  private timeSlider!: HTMLInputElement;
  private timeVal!: HTMLElement;
  private liveTimeBtn!: HTMLButtonElement;

  constructor(container: HTMLElement, player: SpatialWindowPlayer) {
    this.container = container;
    this.player = player;
    this.renderMarkup();
    this.bindEvents();
    this.refreshStats();
    this.timerId = window.setInterval(() => this.refreshStats(), 180);
  }

  private renderMarkup(): void {
    this.container.innerHTML = `
      <div class="hud-header">
        <span class="hud-title">Spatial Window · RK3588</span>
        <div style="display:flex;gap:6px;align-items:center;">
          <span class="hud-badge" data-role="fps">60 FPS</span>
          <button class="hud-btn" data-action="toggle-hud">收合</button>
        </div>
      </div>
      <div class="hud-body">
        <div class="hud-row">
          <span>場景切換</span>
          <div class="hud-btn-group">
            <button class="hud-btn" data-scene="coastal_castle_01">海灣古堡 (4層)</button>
            <button class="hud-btn" data-scene="london_window_01">倫敦</button>
          </div>
        </div>
        <div class="hud-row">
          <span>地點 / 時區</span>
          <span class="hud-mono" data-role="env-loc">London, UK</span>
        </div>
        <div class="hud-row">
          <span>太陽 / 日夜</span>
          <span class="hud-mono" data-role="env-sun">--</span>
        </div>
        <div class="hud-row">
          <span>天氣 / 風速</span>
          <span class="hud-mono" data-role="env-weather">--</span>
        </div>
        <div class="hud-row">
          <span>人眼座標 (m)</span>
          <span class="hud-mono" data-role="eye">0.00, 0.00, 1.20</span>
        </div>
        <div class="hud-row">
          <span>渲染開銷</span>
          <span class="hud-mono" data-role="gpu">0 calls · 0 tris</span>
        </div>

        <div class="hud-divider"></div>

        <div class="hud-row">
          <span>時間軸 (目標時區)</span>
          <button class="hud-btn active" data-action="live-time">即時</button>
        </div>
        <div class="hud-row">
          <input class="hud-slider" type="range" min="0" max="24" step="0.25" value="12" data-input="time" />
          <span class="hud-mono" data-role="time-val">12:00</span>
        </div>

        <div class="hud-row">
          <span>天氣覆寫</span>
          <div class="hud-btn-group">
            <button class="hud-btn active" data-weather="live">即時</button>
            <button class="hud-btn" data-weather="clear">晴</button>
            <button class="hud-btn" data-weather="cloudy">雲</button>
            <button class="hud-btn" data-weather="rain">雨</button>
            <button class="hud-btn" data-weather="storm">暴雨</button>
          </div>
        </div>

        <div class="hud-divider"></div>

        <div class="hud-row">
          <span>視角控制</span>
          <div class="hud-btn-group">
            <button class="hud-btn" data-action="auto-demo">自動擺頭</button>
            <button class="hud-btn" data-action="reset-eye">歸零 (R)</button>
            <button class="hud-btn" data-action="center-lock">鎖定中心</button>
          </div>
        </div>

        <div class="hud-row">
          <span>L3 Packed</span>
          <div class="hud-btn-group">
            <button class="hud-btn active" data-l3="3in1">3合1 (Sobel)</button>
            <button class="hud-btn" data-l3="2in1">2合1 (靜態)</button>
          </div>
        </div>

        <div class="hud-row">
          <span>深度倍率</span>
          <input class="hud-slider" type="range" min="0" max="2" step="0.05" value="1" data-input="depth" />
          <span class="hud-mono" data-role="depth-val">1.00×</span>
        </div>

        <div class="hud-row">
          <span>通道檢視</span>
          <div class="hud-btn-group">
            <button class="hud-btn active" data-view="0">RGB</button>
            <button class="hud-btn" data-view="1">Depth</button>
            <button class="hud-btn" data-view="2">Normal</button>
            <button class="hud-btn" data-view="3">Alpha</button>
          </div>
        </div>

        <div class="hud-row">
          <span>圖層開關</span>
          <div class="hud-btn-group">
            <button class="hud-btn active" data-toggle="particles">夾層粒子</button>
            <button class="hud-btn active" data-toggle="rain">玻璃雨滴</button>
            <button class="hud-btn" data-toggle="frame">假窗框(PC)</button>
            <button class="hud-btn active" data-toggle="mullions">窗欞</button>
          </div>
        </div>

        <div class="hud-hint">
          移動滑鼠模擬人眼視差 · 滾輪調距離 · 按 R 回中心對齊
        </div>
      </div>
    `;

    this.fpsBadge = this.container.querySelector('[data-role="fps"]')!;
    this.eyeReadout = this.container.querySelector('[data-role="eye"]')!;
    this.gpuReadout = this.container.querySelector('[data-role="gpu"]')!;
    this.envLocReadout = this.container.querySelector('[data-role="env-loc"]')!;
    this.envSunReadout = this.container.querySelector('[data-role="env-sun"]')!;
    this.envWeatherReadout = this.container.querySelector('[data-role="env-weather"]')!;
    this.timeSlider = this.container.querySelector('[data-input="time"]') as HTMLInputElement;
    this.timeVal = this.container.querySelector('[data-role="time-val"]')!;
    this.liveTimeBtn = this.container.querySelector('[data-action="live-time"]') as HTMLButtonElement;
  }

  private bindEvents(): void {
    const toggleBtn = this.container.querySelector('[data-action="toggle-hud"]') as HTMLButtonElement;
    toggleBtn.addEventListener('click', () => {
      const collapsed = this.container.classList.toggle('collapsed');
      toggleBtn.textContent = collapsed ? '展開' : '收合';
    });
    // 手機等窄螢幕預設收合，面板才不會蓋住大半個窗景、擋住手指拖曳
    if (window.innerWidth < 700) {
      this.container.classList.add('collapsed');
      toggleBtn.textContent = '展開';
    }

    // 場景切換
    const currentScene = this.player.getStats().sceneId;
    const sceneBtns = Array.from(this.container.querySelectorAll<HTMLButtonElement>('[data-scene]'));
    for (const btn of sceneBtns) {
      btn.classList.toggle('active', btn.dataset.scene === currentScene);
      btn.addEventListener('click', async () => {
        const id = btn.dataset.scene!;
        await this.player.loadScene(`./scenes/${id}/scene_config.json`);
        for (const b of sceneBtns) b.classList.toggle('active', b === btn);
        this.refreshStats();
      });
    }

    // 目標時區 0..24h 時間軸拖曳
    this.timeSlider.addEventListener('input', () => {
      const h = Number(this.timeSlider.value);
      this.player.setTimeOverrideHour(h);
      this.liveTimeBtn.classList.remove('active');
      this.refreshStats();
    });

    this.liveTimeBtn.addEventListener('click', () => {
      this.player.setTimeOverrideHour(null);
      this.liveTimeBtn.classList.add('active');
      this.refreshStats();
    });

    // 天氣強制覆寫
    const weatherBtns = Array.from(
      this.container.querySelectorAll<HTMLButtonElement>('[data-weather]'),
    );
    for (const btn of weatherBtns) {
      btn.addEventListener('click', () => {
        const preset = btn.dataset.weather as WeatherOverridePreset;
        this.player.setWeatherOverride(preset);
        for (const b of weatherBtns) b.classList.toggle('active', b === btn);
        this.refreshStats();
      });
    }

    const resetBtn = this.container.querySelector('[data-action="reset-eye"]') as HTMLButtonElement;
    resetBtn.addEventListener('click', () => this.player.resetEye());

    const demoBtn = this.container.querySelector('[data-action="auto-demo"]') as HTMLButtonElement;
    demoBtn.addEventListener('click', () => {
      // 以實際狀態為準：手指或滑鼠拖曳會接手並停掉自動擺頭
      const demoOn = this.player.getStats().eyeSource !== 'auto_demo';
      this.player.setAutoDemo(demoOn);
      demoBtn.classList.toggle('active', demoOn);
      demoBtn.textContent = demoOn ? '停止擺頭' : '自動擺頭';
    });

    const lockBtn = this.container.querySelector('[data-action="center-lock"]') as HTMLButtonElement;
    let locked = false;
    lockBtn.addEventListener('click', () => {
      locked = !locked;
      this.player.setCenterLock(locked);
      lockBtn.classList.toggle('active', locked);
      lockBtn.textContent = locked ? '中心鎖定中' : '鎖定中心';
    });

    const l3Btns = Array.from(this.container.querySelectorAll<HTMLButtonElement>('[data-l3]'));
    for (const btn of l3Btns) {
      btn.addEventListener('click', async () => {
        const mode = btn.dataset.l3 as '3in1' | '2in1';
        await this.player.setL3PackedMode(mode);
        for (const b of l3Btns) b.classList.toggle('active', b === btn);
      });
    }

    const depthSlider = this.container.querySelector('[data-input="depth"]') as HTMLInputElement;
    const depthVal = this.container.querySelector('[data-role="depth-val"]')!;
    depthSlider.addEventListener('input', () => {
      const v = Number(depthSlider.value);
      this.player.setDepthMultiplier(v);
      depthVal.textContent = `${v.toFixed(2)}×`;
    });

    const viewBtns = Array.from(this.container.querySelectorAll<HTMLButtonElement>('[data-view]'));
    for (const btn of viewBtns) {
      btn.addEventListener('click', () => {
        const mode = Number(btn.dataset.view) as DebugViewMode;
        this.player.setDebugView(mode);
        for (const b of viewBtns) b.classList.toggle('active', b === btn);
      });
    }

    const partBtn = this.container.querySelector('[data-toggle="particles"]') as HTMLButtonElement;
    partBtn.addEventListener('click', () => {
      const next = !this.player.isParticlesVisible();
      this.player.setParticlesVisible(next);
      partBtn.classList.toggle('active', next);
    });

    const rainBtn = this.container.querySelector('[data-toggle="rain"]') as HTMLButtonElement;
    rainBtn.addEventListener('click', () => {
      const next = !this.player.isGlassRainVisible();
      this.player.setGlassRainVisible(next);
      rainBtn.classList.toggle('active', next);
    });

    const frameBtn = this.container.querySelector('[data-toggle="frame"]') as HTMLButtonElement;
    frameBtn.addEventListener('click', () => {
      const next = !this.player.isWindowFrameVisible();
      this.player.setWindowFrameVisible(next);
      frameBtn.classList.toggle('active', next);
    });

    const mullionsBtn = this.container.querySelector('[data-toggle="mullions"]') as HTMLButtonElement;
    mullionsBtn.addEventListener('click', () => {
      const next = !this.player.isMullionsVisible();
      this.player.setMullionsVisible(next);
      mullionsBtn.classList.toggle('active', next);
    });
  }

  private refreshStats(): void {
    const s = this.player.getStats();
    const env = s.env;
    this.fpsBadge.textContent = `${s.fps} FPS`;
    const demoBtn = this.container.querySelector<HTMLButtonElement>('[data-action="auto-demo"]');
    if (demoBtn) {
      const on = s.eyeSource === 'auto_demo';
      demoBtn.classList.toggle('active', on);
      demoBtn.textContent = on ? '停止擺頭' : '自動擺頭';
    }
    this.eyeReadout.textContent =
      `${s.eye.x.toFixed(2)}, ${s.eye.y.toFixed(2)}, ${s.eye.z.toFixed(2)}` +
      (s.eyeClamped ? ' · 已到邊界' : '') +
      ` · 安全 ±${Math.round(s.safeZone.maxX * 100)}/±${Math.round(s.safeZone.maxY * 100)} cm，最近 ${Math.round(s.safeZone.minZ * 100)} cm`;
    this.gpuReadout.textContent = `${s.drawCalls} calls · ${s.triangles} tris`;
    const clockLabel: Record<string, string> = {
      viewer_clock: '跟你的時鐘',
      scene_clock: '當地時間',
      fixed: '固定',
      override: '手動',
    };
    this.envLocReadout.textContent = `${env.locationName} · ${env.localTimeLabel}（${clockLabel[env.timeSourceLabel] ?? env.timeSourceLabel}）`;
    this.envSunReadout.textContent = `仰角 ${env.sunAltitudeDeg.toFixed(1)}° · 夜 ${Math.round(env.nightFactor * 100)}%`;
    this.envWeatherReadout.textContent = `雲 ${Math.round(env.weather.cloudCover)}% · 雨 ${env.weather.precipitation.toFixed(1)} · ${env.windPlaybackRate.toFixed(2)}×`;

    if (env.timeOverrideHour === null) {
      this.timeSlider.value = env.localHour.toFixed(2);
    }
    this.timeVal.textContent = env.localTimeLabel;
  }

  public dispose(): void {
    window.clearInterval(this.timerId);
  }
}

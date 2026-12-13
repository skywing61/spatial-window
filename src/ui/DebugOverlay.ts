import type { DebugViewMode, SpatialWindowPlayer } from '../core/SpatialWindowPlayer';

/**
 * 精簡 Debug 面板：
 * - FPS、全螢幕與收合切換
 * - 24 小時阿里山對時時間軸 + 4 時段快捷鍵（清晨 / 正午 / 黃昏 / 月夜）
 * - 人臉追蹤狀態、鏡頭預覽、動態測距 Z、追蹤靈敏度
 * - 法線光強、層間深度、RGB / Normal / Alpha 通道檢視
 */
export class DebugOverlay {
  private readonly container: HTMLElement;
  private readonly player: SpatialWindowPlayer;
  private timerId = 0;

  private fpsBadge!: HTMLElement;
  private faceStatusEl!: HTMLElement;
  private previewCanvas!: HTMLCanvasElement;
  private eyeReadout!: HTMLElement;
  private fixedZReadout!: HTMLElement;
  private safeZoneReadout!: HTMLElement;
  private gpuReadout!: HTMLElement;
  private timeReadout!: HTMLElement;
  private timeSlider!: HTMLInputElement;
  private liveTimeBtn!: HTMLButtonElement;
  private isDraggingTime = false;
  private previewVisible = false;
  private readonly onFullscreenSyncBound: () => void;

  constructor(container: HTMLElement, player: SpatialWindowPlayer) {
    this.container = container;
    this.player = player;
    this.onFullscreenSyncBound = this.syncFullscreenVisibility.bind(this);
    this.renderMarkup();
    this.bindEvents();
    this.syncFullscreenVisibility();
    this.refreshStats();
    this.timerId = window.setInterval(() => this.refreshStats(), 180);
  }

  private renderMarkup(): void {
    this.container.innerHTML = `
      <div class="hud-header">
        <span class="hud-title">Spatial Window · RK3588</span>
        <div style="display:flex;gap:6px;align-items:center;">
          <span class="hud-badge" data-role="fps">60 FPS</span>
          <button class="hud-btn" data-action="fullscreen">全螢幕</button>
          <button class="hud-btn" data-action="toggle-hud">收合</button>
        </div>
      </div>
      <div class="hud-body">
        <div class="hud-row" data-role="scene-row" style="display:none;">
          <span>場景切換</span>
          <div class="hud-btn-group" data-role="scene-list"></div>
        </div>

        <div class="hud-row">
          <span>對時光照</span>
          <div class="hud-btn-group" style="align-items:center;">
            <span class="hud-mono" style="color:#ffd479;font-weight:600;" data-role="time-label">12:00</span>
            <button class="hud-btn active" data-action="time-live">即時對時</button>
          </div>
        </div>
        <div class="hud-row">
          <input class="hud-slider" type="range" min="0" max="24" step="0.1" value="12" data-input="time-hour" />
        </div>
        <div class="hud-row">
          <div class="hud-btn-group" style="width:100%;justify-content:space-between;">
            <button class="hud-btn" data-preset-hour="6.6">清晨</button>
            <button class="hud-btn" data-preset-hour="12.0">正午</button>
            <button class="hud-btn" data-preset-hour="16.75">黃昏</button>
            <button class="hud-btn" data-preset-hour="22.0">月夜</button>
          </div>
        </div>

        <div class="hud-divider"></div>

        <div class="hud-row">
          <span>人臉追蹤</span>
          <div class="hud-btn-group" style="align-items:center;">
            <span class="hud-mono" data-role="face-status">啟動中...</span>
            <button class="hud-btn" data-action="toggle-cam">鏡頭預覽</button>
          </div>
        </div>
        <canvas class="hud-cam-preview" width="160" height="120" data-role="cam-preview" style="display:none;"></canvas>

        <div class="hud-row">
          <span>人眼 X / Y</span>
          <span class="hud-mono" data-role="eye">0.00 / 0.00 m</span>
        </div>
        <div class="hud-row">
          <span>追蹤距離 Z</span>
          <div class="hud-btn-group" style="align-items:center;">
            <span class="hud-mono" style="color:#8fd3ff;font-weight:600;" data-role="fixed-z">0.68 m</span>
            <button class="hud-btn active" data-action="toggle-dyn-z">動態測距</button>
          </div>
        </div>
        <div class="hud-row">
          <span>追蹤靈敏度</span>
          <input class="hud-slider" type="range" min="0.3" max="2.0" step="0.05" value="1.0" data-input="sensitivity" />
          <span class="hud-mono" data-role="sensitivity-val">1.00×</span>
        </div>
        <div class="hud-row">
          <span>安全範圍</span>
          <span class="hud-mono" data-role="safe-zone">--</span>
        </div>
        <div class="hud-row">
          <span>渲染開銷</span>
          <span class="hud-mono" data-role="gpu">0 calls · 0 tris</span>
        </div>

        <div class="hud-divider"></div>

        <div class="hud-row">
          <span>法線光強</span>
          <input class="hud-slider" type="range" min="0" max="1.4" step="0.05" value="0.45" data-input="light-strength" />
          <span class="hud-mono" data-role="light-strength-val">45%</span>
        </div>

        <div class="hud-row">
          <span>層間深度</span>
          <input class="hud-slider" type="range" min="0" max="2" step="0.05" value="1" data-input="depth" />
          <span class="hud-mono" data-role="depth-val">1.00×</span>
        </div>

        <div class="hud-row">
          <span>通道檢視</span>
          <div class="hud-btn-group">
            <button class="hud-btn active" data-view="0">RGB</button>
            <button class="hud-btn" data-view="2">Normal</button>
            <button class="hud-btn" data-view="3">Alpha</button>
          </div>
        </div>
      </div>
    `;

    this.fpsBadge = this.container.querySelector('[data-role="fps"]')!;
    this.timeReadout = this.container.querySelector('[data-role="time-label"]')!;
    this.timeSlider = this.container.querySelector('[data-input="time-hour"]')!;
    this.liveTimeBtn = this.container.querySelector('[data-action="time-live"]')!;
    this.faceStatusEl = this.container.querySelector('[data-role="face-status"]')!;
    this.previewCanvas = this.container.querySelector('[data-role="cam-preview"]')!;
    this.eyeReadout = this.container.querySelector('[data-role="eye"]')!;
    this.fixedZReadout = this.container.querySelector('[data-role="fixed-z"]')!;
    this.safeZoneReadout = this.container.querySelector('[data-role="safe-zone"]')!;
    this.gpuReadout = this.container.querySelector('[data-role="gpu"]')!;
  }

  private bindEvents(): void {
    const fsBtn = this.container.querySelector('[data-action="fullscreen"]') as HTMLButtonElement;
    fsBtn.addEventListener('click', () => {
      if (!document.fullscreenElement) {
        void document.documentElement.requestFullscreen?.();
      } else {
        void document.exitFullscreen?.();
      }
    });

    document.addEventListener('fullscreenchange', this.onFullscreenSyncBound);
    window.addEventListener('resize', this.onFullscreenSyncBound);

    const toggleBtn = this.container.querySelector('[data-action="toggle-hud"]') as HTMLButtonElement;
    toggleBtn.addEventListener('click', () => {
      const collapsed = this.container.classList.toggle('collapsed');
      toggleBtn.textContent = collapsed ? '展開' : '收合';
    });

    // 動態讀取 public/scenes/manifest.json 產生場景切換按鈕（新增場景免改前端碼）
    void this.loadSceneButtons();

    // 24 小時時間軸拖曳與快捷時段
    const presetBtns = Array.from(this.container.querySelectorAll<HTMLButtonElement>('[data-preset-hour]'));
    const applyOverrideHour = (hour: number) => {
      this.player.setTimeOverrideHour(hour);
      this.liveTimeBtn.classList.remove('active');
      this.timeSlider.value = String(hour);
      for (const b of presetBtns) {
        b.classList.toggle('active', Math.abs(Number(b.dataset.presetHour) - hour) < 0.05);
      }
      this.refreshStats();
    };

    this.timeSlider.addEventListener('pointerdown', () => {
      this.isDraggingTime = true;
    });
    window.addEventListener('pointerup', () => {
      this.isDraggingTime = false;
    });
    this.timeSlider.addEventListener('input', () => {
      applyOverrideHour(Number(this.timeSlider.value));
    });

    this.liveTimeBtn.addEventListener('click', () => {
      this.player.setTimeOverrideHour(null);
      this.liveTimeBtn.classList.add('active');
      for (const b of presetBtns) b.classList.remove('active');
      this.refreshStats();
    });

    for (const btn of presetBtns) {
      btn.addEventListener('click', () => applyOverrideHour(Number(btn.dataset.presetHour)));
    }

    // 鏡頭預覽切換
    const camBtn = this.container.querySelector('[data-action="toggle-cam"]') as HTMLButtonElement;
    camBtn.addEventListener('click', () => {
      this.previewVisible = !this.previewVisible;
      this.previewCanvas.style.display = this.previewVisible ? 'block' : 'none';
      camBtn.classList.toggle('active', this.previewVisible);
      this.player.getFaceTracker().setPreviewCanvas(this.previewVisible ? this.previewCanvas : null);
    });

    // 法線方向光強度
    const lightStrSlider = this.container.querySelector('[data-input="light-strength"]') as HTMLInputElement;
    const lightStrVal = this.container.querySelector('[data-role="light-strength-val"]')!;
    lightStrSlider.addEventListener('input', () => {
      const v = Number(lightStrSlider.value);
      this.player.setLightStrength(v);
      lightStrVal.textContent = `${Math.round(v * 100)}%`;
    });

    // 動態距離 Z 開關
    const dynZBtn = this.container.querySelector('[data-action="toggle-dyn-z"]') as HTMLButtonElement;
    dynZBtn.addEventListener('click', () => {
      const next = !this.player.isDynamicZEnabled();
      this.player.setDynamicZEnabled(next);
      dynZBtn.classList.toggle('active', next);
      dynZBtn.textContent = next ? '動態測距' : '固定 0.68m';
    });

    // 追蹤靈敏度
    const sensSlider = this.container.querySelector('[data-input="sensitivity"]') as HTMLInputElement;
    const sensVal = this.container.querySelector('[data-role="sensitivity-val"]')!;
    sensSlider.addEventListener('input', () => {
      const v = Number(sensSlider.value);
      this.player.getFaceTracker().setSensitivity(v);
      sensVal.textContent = `${v.toFixed(2)}×`;
    });

    // 層間深度
    const depthSlider = this.container.querySelector('[data-input="depth"]') as HTMLInputElement;
    const depthVal = this.container.querySelector('[data-role="depth-val"]')!;
    depthSlider.addEventListener('input', () => {
      const v = Number(depthSlider.value);
      this.player.setDepthMultiplier(v);
      depthVal.textContent = `${v.toFixed(2)}×`;
    });

    // 通道檢視
    const viewBtns = Array.from(this.container.querySelectorAll<HTMLButtonElement>('[data-view]'));
    for (const btn of viewBtns) {
      btn.addEventListener('click', () => {
        const mode = Number(btn.dataset.view) as DebugViewMode;
        this.player.setDebugView(mode);
        for (const b of viewBtns) b.classList.toggle('active', b === btn);
      });
    }
  }

  private refreshStats(): void {
    const s = this.player.getStats();
    this.fpsBadge.textContent = `${s.fps} FPS`;

    const env = s.env;
    const phaseTag =
      env.nightFactor > 0.7 ? '月夜' : env.goldenFactor > 0.45 ? '晨昏' : '日間';
    this.timeReadout.textContent = `${env.localTimeLabel} · ${phaseTag} (${Math.round(env.sunAltitudeDeg)}°)`;
    if (!this.isDraggingTime) {
      this.timeSlider.value = env.localHour.toFixed(1);
    }

    const ft = s.faceTrack;
    if (ft.state === 'LOCKED') {
      this.faceStatusEl.textContent = `已鎖定 · ${ft.fps} Hz`;
      this.faceStatusEl.style.color = '#6ef5a4';
    } else if (ft.state === 'ERROR') {
      this.faceStatusEl.textContent = ft.detail || '鏡頭錯誤';
      this.faceStatusEl.style.color = '#ff8a8a';
    } else {
      this.faceStatusEl.textContent = ft.detail || '搜尋人臉中';
      this.faceStatusEl.style.color = '#ffd479';
    }

    const fmt = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}`;
    this.eyeReadout.textContent =
      `${fmt(s.eye.x)} / ${fmt(s.eye.y)} m${s.eyeClamped ? ' · 到邊界' : ''}`;
    this.fixedZReadout.textContent = this.player.isDynamicZEnabled()
      ? `${s.eye.z.toFixed(2)} m`
      : `${s.eye.z.toFixed(2)} m (固定)`;
    this.safeZoneReadout.textContent =
      `±${Math.round(s.safeZone.maxX * 100)} / ±${Math.round(s.safeZone.maxY * 100)} cm`;
    this.gpuReadout.textContent = `${s.drawCalls} calls · ${s.triangles} tris`;
  }

  private async loadSceneButtons(): Promise<void> {
    try {
      const res = await fetch('./scenes/manifest.json');
      if (!res.ok) return;
      const list = (await res.json()) as Array<{ id: string; name: string }>;
      if (!Array.isArray(list) || list.length <= 1) return;

      const row = this.container.querySelector<HTMLElement>('[data-role="scene-row"]');
      const group = this.container.querySelector<HTMLElement>('[data-role="scene-list"]');
      if (!row || !group) return;

      const currentId = this.player.getStats().sceneId;
      group.innerHTML = '';
      for (const item of list) {
        const btn = document.createElement('button');
        btn.className = `hud-btn${item.id === currentId ? ' active' : ''}`;
        btn.textContent = item.name;
        btn.dataset.scene = item.id;
        btn.addEventListener('click', async () => {
          await this.player.loadScene(`./scenes/${item.id}/scene_config.json`);
          for (const b of Array.from(group.querySelectorAll('button'))) {
            b.classList.toggle('active', b === btn);
          }
          this.refreshStats();
        });
        group.appendChild(btn);
      }
      row.style.display = '';
    } catch {
      // 忽略清單讀取失敗，維持單場景運作
    }
  }

  private syncFullscreenVisibility(): void {
    const isApiFullscreen = Boolean(document.fullscreenElement);
    // 支援瀏覽器 F11 全螢幕（不會觸發 document.fullscreenElement）
    const isF11Fullscreen =
      window.innerWidth >= window.screen.width - 2 &&
      window.innerHeight >= window.screen.height - 2;
    this.container.classList.toggle('fullscreen-hidden', isApiFullscreen || isF11Fullscreen);
  }

  public dispose(): void {
    document.removeEventListener('fullscreenchange', this.onFullscreenSyncBound);
    window.removeEventListener('resize', this.onFullscreenSyncBound);
    this.player.getFaceTracker().setPreviewCanvas(null);
    window.clearInterval(this.timerId);
  }
}

import type { DebugViewMode, SpatialWindowPlayer } from '../core/SpatialWindowPlayer';

/**
 * 精簡 Debug 面板：
 * - FPS、人臉追蹤狀態與鏡頭預覽開關
 * - 人眼 X / Y、固定距離 Z (0.68 m)、安全範圍與渲染開銷
 * - 法線光角 / 光強、層間深度、RGB / Normal / Alpha 通道檢視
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
        <div class="hud-row">
          <span>場景切換</span>
          <div class="hud-btn-group">
            <button class="hud-btn" data-scene="alishan_cypress_01">阿里山檜木雲海 (5層)</button>
          </div>
        </div>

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
          <span>法線光角</span>
          <input class="hud-slider" type="range" min="-90" max="90" step="2" value="-35" data-input="light-angle" />
          <span class="hud-mono" data-role="light-angle-val">-35°</span>
        </div>
        <div class="hud-row">
          <span>法線光強</span>
          <input class="hud-slider" type="range" min="0" max="1.4" step="0.05" value="0.45" data-input="light-strength" />
          <span class="hud-mono" data-role="light-strength-val">45%</span>
        </div>

        <div class="hud-divider"></div>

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
    if (window.innerWidth < 700) {
      this.container.classList.add('collapsed');
      toggleBtn.textContent = '展開';
    }

    // 鏡頭預覽切換
    const camBtn = this.container.querySelector('[data-action="toggle-cam"]') as HTMLButtonElement;
    camBtn.addEventListener('click', () => {
      this.previewVisible = !this.previewVisible;
      this.previewCanvas.style.display = this.previewVisible ? 'block' : 'none';
      camBtn.classList.toggle('active', this.previewVisible);
      this.player.getFaceTracker().setPreviewCanvas(this.previewVisible ? this.previewCanvas : null);
    });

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

    // 法線方向光角度與強度
    const lightAngleSlider = this.container.querySelector('[data-input="light-angle"]') as HTMLInputElement;
    const lightAngleVal = this.container.querySelector('[data-role="light-angle-val"]')!;
    lightAngleSlider.addEventListener('input', () => {
      const deg = Number(lightAngleSlider.value);
      this.player.setLightAngleDeg(deg);
      lightAngleVal.textContent = `${deg}°`;
    });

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

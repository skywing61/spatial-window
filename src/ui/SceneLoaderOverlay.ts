const SCENE_FALLBACK_TITLES: Record<string, string> = {
  alishan_cypress_01: '阿里山檜木雲海',
  fuji_chureito_01: '富士山・忠靈塔',
};

const SCENE_FALLBACK_GRADIENTS: Record<string, string> = {
  alishan_cypress_01: 'linear-gradient(160deg, #16302b 0%, #244a3f 55%, #0c1714 100%)',
  fuji_chureito_01: 'linear-gradient(160deg, #1b2840 0%, #3a4664 52%, #131824 100%)',
};

/**
 * 全螢幕場景預載覆蓋層：
 * - 場景加載期間完全隱藏 3D 畫布與 UI 面板，僅顯示對應場景（山林／富士山）的模糊呼吸動效與中央 Loading 進度
 * - 載入達 100% 且完成首幀繪製後平滑淡出
 */
export class SceneLoaderOverlay {
  private readonly appEl: HTMLElement;
  private readonly rootEl: HTMLElement;
  private readonly bgEl: HTMLElement;
  private readonly titleEl: HTMLElement;
  private readonly barEl: HTMLElement;
  private readonly statusEl: HTMLElement;
  private currentPct = 0;

  constructor(appEl: HTMLElement, rootEl: HTMLElement) {
    this.appEl = appEl;
    this.rootEl = rootEl;
    this.bgEl = rootEl.querySelector('[data-role="loader-bg"]')!;
    this.titleEl = rootEl.querySelector('[data-role="loader-title"]')!;
    this.barEl = rootEl.querySelector('[data-role="loader-bar"]')!;
    this.statusEl = rootEl.querySelector('[data-role="loader-status"]')!;
  }

  public show(sceneId: string, sceneTitle?: string): void {
    this.currentPct = 0;
    const fallbackGrad =
      SCENE_FALLBACK_GRADIENTS[sceneId] ?? 'linear-gradient(160deg, #0d1624 0%, #1a2a3f 100%)';
    this.bgEl.style.backgroundImage = `url('./scenes/${sceneId}/preview.jpg'), ${fallbackGrad}`;
    this.titleEl.textContent = sceneTitle ?? SCENE_FALLBACK_TITLES[sceneId] ?? sceneId;
    this.barEl.style.width = '0%';
    this.statusEl.textContent = '0%';
    this.appEl.classList.add('is-loading');
    this.rootEl.classList.add('active');
  }

  public setProgress(percent: number, detail?: string): void {
    const clamped = Math.max(this.currentPct, Math.min(100, Math.round(percent)));
    this.currentPct = clamped;
    this.barEl.style.width = `${clamped}%`;
    this.statusEl.textContent = detail ? `${detail} · ${clamped}%` : `${clamped}%`;
  }

  public hide(): void {
    this.setProgress(100, '場景就緒');
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        this.appEl.classList.remove('is-loading');
        this.rootEl.classList.remove('active');
      });
    });
  }
}

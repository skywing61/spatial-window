const STORAGE_KEY = 'spatial_window_settings_v1';

export interface SceneOverrideSettings {
  overscanRatio?: number;
}

export interface PersistedSettings {
  /** 全域：鏡頭追蹤靈敏度（與硬體攝影機 FOV 相關，全場景共用） */
  sensitivity?: number;
  /** 全域：動態測距 Z 開關（預設關閉） */
  dynamicZEnabled?: boolean;
  /** 全域：畫面外擴倍率（跨場景統一記憶） */
  overscanRatio?: number;
  /** 全域：手動覆寫時間（null 表示即時對時） */
  timeOverrideHour?: number | null;
  /** 全域：上次停留的場景 ID */
  lastSceneId?: string;
  /** 預留：單場景獨立擴充欄位 */
  scenes: Record<string, SceneOverrideSettings>;
}

const DEFAULT_SETTINGS: PersistedSettings = {
  scenes: {},
};

/**
 * 輕量設定持久化（localStorage，含無痕模式／配額例外容錯）。
 * 區分「全域硬體偏好」與「單場景構圖微調」兩層記憶。
 */
export class SettingsStore {
  private static cache: PersistedSettings | null = null;

  public static load(): PersistedSettings {
    if (this.cache) return this.cache;
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedSettings>;
        this.cache = {
          ...DEFAULT_SETTINGS,
          ...parsed,
          scenes: { ...(parsed.scenes ?? {}) },
        };
        return this.cache;
      }
    } catch {
      // 忽略瀏覽器隱私模式或解析異常
    }
    this.cache = { scenes: {} };
    return this.cache;
  }

  private static save(): void {
    if (!this.cache) return;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(this.cache));
    } catch {
      // 忽略寫入失敗
    }
  }

  public static setGlobal<K extends keyof Omit<PersistedSettings, 'scenes'>>(
    key: K,
    value: PersistedSettings[K],
  ): void {
    const s = this.load();
    s[key] = value;
    this.save();
  }

  public static getScene(sceneId: string): SceneOverrideSettings {
    return this.load().scenes[sceneId] ?? {};
  }

  public static setScene(sceneId: string, patch: Partial<SceneOverrideSettings>): void {
    const s = this.load();
    s.scenes[sceneId] = { ...(s.scenes[sceneId] ?? {}), ...patch };
    this.save();
  }
}

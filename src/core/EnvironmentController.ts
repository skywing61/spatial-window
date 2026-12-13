import * as THREE from 'three';
import * as SunCalc from 'suncalc';
import type { SceneEnvironmentConfig } from '../types/sceneConfig';

export type WeatherOverridePreset = 'live' | 'clear' | 'cloudy' | 'rain' | 'storm';

export interface WeatherState {
  weatherCode: number;
  cloudCover: number; // 0..100 (%)
  precipitation: number; // mm/h
  windSpeedKmh: number; // km/h
  source: 'open-meteo' | 'cache' | 'fallback' | 'override';
  updatedAtIso: string;
}

export interface EnvironmentFrameState {
  locationName: string;
  timezone: string;
  localTimeLabel: string;
  localHour: number; // 0..24
  sunAltitudeDeg: number;
  sunAzimuthDeg: number;
  sunDir: THREE.Vector3;
  sunScreenPos: THREE.Vector2;
  moonScreenPos: THREE.Vector2;
  sunGlowStrength: number;
  nightFactor: number; // 0..1
  goldenFactor: number; // 0..1 晨昏霞光權重
  morningFactor: number; // 0..1 清晨日出專用權重（區分清晨金黃 vs 黃昏暖橘）
  /** 白天調色（線性倍率）：正午為白色，晨昏略暖 */
  dayTint: THREE.Color;
  /** 夜間壓暗倍率（線性） */
  nightTint: THREE.Color;
  /** 目前用哪個時鐘：viewer_clock / scene_clock / fixed / override */
  timeSourceLabel: string;
  zenithColor: THREE.Color;
  horizonColor: THREE.Color;
  glowColor: THREE.Color;
  sunColor: THREE.Color;
  ambientColor: THREE.Color;
  fogColor: THREE.Color;
  cloudCoverNorm: number; // 0..1
  rainIntensity: number; // 0..1
  windPlaybackRate: number; // [0.6, 1.5]
  windLateralFactor: number; // 粒子橫向風速倍率
  weather: WeatherState;
  weatherOverride: WeatherOverridePreset;
  timeOverrideHour: number | null;
}

const DEFAULT_WEATHER: WeatherState = {
  weatherCode: 2,
  cloudCover: 38,
  precipitation: 0,
  windSpeedKmh: 11,
  source: 'fallback',
  updatedAtIso: '',
};

/**
 * 真實世界時間、地點與天氣連動控制器（Phase 4）。
 * - suncalc + facing_azimuth_deg 精準計算目標時區太陽軌跡
 * - Open-Meteo 免 Key 即時天氣輪詢 + 離線快取容錯
 * - 風速連動 video.playbackRate (0.6~1.5) 與粒子橫向速度
 * - Debug Override（目標時區 0~24h 時間軸拖曳 + 強制天氣切換）
 */
export class EnvironmentController {
  private readonly cfg: SceneEnvironmentConfig;
  private lat: number;
  private lon: number;
  private timezone: string;
  private locationName: string;

  private liveWeather: WeatherState = { ...DEFAULT_WEATHER };
  private weatherOverride: WeatherOverridePreset = 'live';
  private timeOverrideHour: number | null = null;
  private pollTimerId = 0;

  private readonly state: EnvironmentFrameState;

  constructor(cfg?: SceneEnvironmentConfig) {
    this.cfg = cfg ?? {
      location_mode: 'scene',
      location: {
        name: 'London, UK',
        lat: 51.5074,
        lon: -0.1278,
        timezone: 'Europe/London',
        facing_azimuth_deg: 240,
      },
      sync_real_time: true,
      weather_poll_interval_min: 20,
      wind_playback_rate_range: [0.6, 1.5],
    };

    this.lat = this.cfg.location.lat;
    this.lon = this.cfg.location.lon;
    this.timezone = this.cfg.location.timezone;
    this.locationName = this.cfg.location.name;

    this.state = {
      locationName: this.locationName,
      timezone: this.timezone,
      localTimeLabel: '12:00',
      localHour: 12,
      sunAltitudeDeg: 35,
      sunAzimuthDeg: 180,
      sunDir: new THREE.Vector3(0.3, 0.7, 0.6).normalize(),
      sunScreenPos: new THREE.Vector2(0.42, 0.76),
      moonScreenPos: new THREE.Vector2(0.42, 0.76),
      sunGlowStrength: 0.25,
      nightFactor: 0.0,
      goldenFactor: 0.0,
      morningFactor: 0.0,
      dayTint: new THREE.Color(1, 1, 1),
      nightTint: new THREE.Color().setRGB(0.07, 0.09, 0.15),
      timeSourceLabel: 'viewer_clock',
      zenithColor: new THREE.Color('#2c6bb8'),
      horizonColor: new THREE.Color('#bdd9f2'),
      glowColor: new THREE.Color('#ffaa64'),
      sunColor: new THREE.Color('#fff2d6'),
      ambientColor: new THREE.Color('#8ea7c4'),
      fogColor: new THREE.Color('#b8cbe0'),
      cloudCoverNorm: 0.38,
      rainIntensity: 0,
      windPlaybackRate: 1.0,
      windLateralFactor: 1.0,
      weather: { ...this.liveWeather },
      weatherOverride: 'live',
      timeOverrideHour: null,
    };

    this.loadCachedWeather();
    this.initLocationAndPolling();
    this.update();
  }

  private initLocationAndPolling(): void {
    const startPolling = () => {
      void this.fetchWeather();
      const intervalMs = Math.max(5, this.cfg.weather_poll_interval_min || 20) * 60 * 1000;
      this.pollTimerId = window.setInterval(() => void this.fetchWeather(), intervalMs);
    };

    if (this.cfg.location_mode === 'local' && 'geolocation' in navigator) {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          this.lat = pos.coords.latitude;
          this.lon = pos.coords.longitude;
          this.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || this.timezone;
          this.locationName = 'Local Device';
          startPolling();
        },
        () => {
          // 拒絕定位時 fallback 至場景預設地點
          startPolling();
        },
        { timeout: 5000 },
      );
    } else {
      startPolling();
    }
  }

  private getCacheKey(): string {
    return `spatial_window_weather_${this.lat.toFixed(2)}_${this.lon.toFixed(2)}`;
  }

  private loadCachedWeather(): void {
    try {
      const raw = localStorage.getItem(this.getCacheKey());
      if (!raw) return;
      const parsed = JSON.parse(raw) as WeatherState;
      if (typeof parsed.cloudCover === 'number') {
        this.liveWeather = { ...parsed, source: 'cache' };
      }
    } catch {
      // 忽略 localStorage 錯誤
    }
  }

  public async fetchWeather(): Promise<void> {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${this.lat}&longitude=${this.lon}` +
      `&current=weather_code,cloud_cover,precipitation,wind_speed_10m&timezone=auto`;
    try {
      const ctrl = new AbortController();
      const timeout = window.setTimeout(() => ctrl.abort(), 7000);
      const res = await fetch(url, { signal: ctrl.signal });
      window.clearTimeout(timeout);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as {
        current?: {
          weather_code?: number;
          cloud_cover?: number;
          precipitation?: number;
          wind_speed_10m?: number;
          time?: string;
        };
      };
      if (!data.current) return;

      this.liveWeather = {
        weatherCode: data.current.weather_code ?? 0,
        cloudCover: data.current.cloud_cover ?? 30,
        precipitation: data.current.precipitation ?? 0,
        windSpeedKmh: data.current.wind_speed_10m ?? 10,
        source: 'open-meteo',
        updatedAtIso: data.current.time ?? new Date().toISOString(),
      };
      try {
        localStorage.setItem(this.getCacheKey(), JSON.stringify(this.liveWeather));
      } catch {
        // 忽略快取寫入失敗
      }
    } catch {
      // 離線容錯：維持快取或預設天氣
    }
  }

  /** 設定時間覆寫（目標時區 0..24 小時）；傳入 null 恢復即時同步 */
  public setTimeOverrideHour(hour: number | null): void {
    this.timeOverrideHour = hour === null ? null : THREE.MathUtils.clamp(hour, 0, 24);
    this.update();
  }

  /** 設定強制天氣覆寫 */
  public setWeatherOverride(preset: WeatherOverridePreset): void {
    this.weatherOverride = preset;
    this.update();
  }

  private getEffectiveWeather(): WeatherState {
    switch (this.weatherOverride) {
      case 'clear':
        return {
          weatherCode: 0,
          cloudCover: 12,
          precipitation: 0,
          windSpeedKmh: 7,
          source: 'override',
          updatedAtIso: '',
        };
      case 'cloudy':
        return {
          weatherCode: 3,
          cloudCover: 84,
          precipitation: 0,
          windSpeedKmh: 15,
          source: 'override',
          updatedAtIso: '',
        };
      case 'rain':
        return {
          weatherCode: 61,
          cloudCover: 90,
          precipitation: 2.5,
          windSpeedKmh: 22,
          source: 'override',
          updatedAtIso: '',
        };
      case 'storm':
        return {
          weatherCode: 95,
          cloudCover: 98,
          precipitation: 9.5,
          windSpeedKmh: 40,
          source: 'override',
          updatedAtIso: '',
        };
      case 'live':
      default:
        return this.liveWeather;
    }
  }

  /** 計算指定 Date 在目標時區的小時數（0..24）與對應 UTC Date */
  private resolveEffectiveDate(): { utcDate: Date; localHour: number; label: string } {
    const now = new Date();
    // 取得目標時區當下年/月/日/時/分
    const fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: this.timezone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
    const curHour = Number(parts.hour) % 24;
    const curMin = Number(parts.minute);
    const currentLocalHour = curHour + curMin / 60;

    // 決定要顯示場景地點的「幾點鐘」
    const source = this.cfg.time_source ?? 'viewer_clock';
    let targetHour: number | null = null;
    if (this.timeOverrideHour !== null) {
      targetHour = this.timeOverrideHour;
      this.state.timeSourceLabel = 'override';
    } else if (source === 'fixed') {
      targetHour = THREE.MathUtils.clamp(this.cfg.fixed_hour ?? 12, 0, 24);
      this.state.timeSourceLabel = 'fixed';
    } else if (source === 'viewer_clock') {
      // 觀看者房間的時刻：台灣下午 3 點 → 窗外也是場景地點的下午 3 點
      targetHour = now.getHours() + now.getMinutes() / 60;
      this.state.timeSourceLabel = 'viewer_clock';
    } else {
      this.state.timeSourceLabel = 'scene_clock';
    }

    if (targetHour === null) {
      const hh = String(curHour).padStart(2, '0');
      const mm = String(curMin).padStart(2, '0');
      return { utcDate: now, localHour: currentLocalHour, label: `${hh}:${mm}` };
    }

    // 依目標時區時間差平移 UTC 時間戳，確保 suncalc 對應正確跨時區太陽位置
    const deltaHours = targetHour - currentLocalHour;
    const shifted = new Date(now.getTime() + deltaHours * 3600 * 1000);
    const h = Math.floor(targetHour) % 24;
    const m = Math.floor((targetHour - Math.floor(targetHour)) * 60);
    return {
      utcDate: shifted,
      localHour: targetHour,
      label: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`,
    };
  }

  /** 每幀（或低頻）重算太陽向量、天色與天氣驅動參數 */
  public update(): EnvironmentFrameState {
    const { utcDate, localHour, label } = this.resolveEffectiveDate();
    const sunPos = SunCalc.getPosition(utcDate, this.lat, this.lon);

    // 此版本 suncalc 回傳標準地理方位角（度，0°=北, 90°=東, 180°=南, 270°=西）與仰角（度）
    const compassAzimuthDeg = ((sunPos.azimuth % 360) + 360) % 360;
    const altDeg = sunPos.altitude;

    // 日夜權重：仰角 -10° 以下全夜 (1)，+4° 以上全日 (0)，讓日出與黃昏完整呈現暖橘金光而不被過早壓暗
    const nightFactor = 1.0 - THREE.MathUtils.smoothstep(altDeg, -10, 4);
    // 晨昏霞光權重：在 -6° ~ +18° 之間達到高峰
    const goldenFactor =
      THREE.MathUtils.smoothstep(altDeg, -8, 1) * (1.0 - THREE.MathUtils.smoothstep(altDeg, 7, 20));

    // 太陽平滑拋物弧線軌跡（正午 12:00 位於中央偏左 x=0.42 最高點；超過 06:00/18:00 自然沉入地平線下，絕不水平滑行）
    const dayPhase = THREE.MathUtils.clamp((localHour - 12.0) / 6.0, -1.35, 1.35);
    const sunArc = Math.cos(dayPhase * Math.PI * 0.5);
    const sunArcPos = Math.max(0, sunArc);
    this.state.sunScreenPos.set(
      0.42 + dayPhase * 0.22,
      0.50 + sunArc * 0.34,
    );

    // 月亮平滑拋物弧線軌跡（午夜 00:00 位於中央偏左 x=0.42 最高點；超過 18:00/06:00 自然沉入地平線下，絕不水平滑行）
    const nightHour = localHour >= 12 ? localHour - 24 : localHour; // -12..+12，午夜 00:00 = 0
    const nightPhase = THREE.MathUtils.clamp(nightHour / 6.0, -1.35, 1.35);
    const moonArc = Math.cos(nightPhase * Math.PI * 0.5);
    const moonArcPos = Math.max(0, moonArc);
    this.state.moonScreenPos.set(
      0.42 + nightPhase * 0.22,
      0.50 + moonArc * 0.32,
    );

    // 目前主光源追蹤（白天跟隨太陽、夜晚跟隨月亮），直接驅動螢幕法線側光與場景受光掃描
    const dayLx = Math.sin(THREE.MathUtils.clamp(dayPhase, -1, 1) * 1.25);
    const dayLy = 0.14 + sunArcPos * 0.54;
    const dayLz = 0.14 + sunArcPos * 0.16;

    const nightLx = Math.sin(THREE.MathUtils.clamp(nightPhase, -1, 1) * 1.25);
    const nightLy = 0.16 + moonArcPos * 0.52;
    const nightLz = 0.16 + moonArcPos * 0.18;

    this.state.sunDir
      .set(
        THREE.MathUtils.lerp(dayLx, nightLx, nightFactor),
        THREE.MathUtils.lerp(dayLy, nightLy, nightFactor),
        THREE.MathUtils.lerp(dayLz, nightLz, nightFactor),
      )
      .normalize();

    this.state.sunGlowStrength = THREE.MathUtils.clamp(
      0.18 * (1 - nightFactor) + goldenFactor * 0.72,
      0,
      0.95,
    );

    // 區分「清晨金黃日出 (上午)」與「黃昏暖橘夕陽 (下午)」，在正午 10~14 時平順切換
    const afternoonBlend = THREE.MathUtils.smoothstep(localHour, 10, 14);
    const morningFactor = goldenFactor * (1 - afternoonBlend);
    const eveningFactor = goldenFactor * afternoonBlend;

    // 分段大氣天色（正午高山天青 / 清晨金黃日出 / 黃昏晚霞 / 深夜墨藍）
    const dayZenith = new THREE.Color('#4b84c4');
    const dawnZenith = new THREE.Color('#4674ad');
    const duskZenith = new THREE.Color('#324878');
    const nightZenith = new THREE.Color('#050b18');

    const dayHorizon = new THREE.Color('#dfeaf2');
    const dawnHorizon = new THREE.Color('#ffe0a3');
    const duskHorizon = new THREE.Color('#f2a46f');
    const nightHorizon = new THREE.Color('#14233b');

    this.state.zenithColor.lerpColors(dayZenith, nightZenith, nightFactor);
    this.state.zenithColor.lerp(dawnZenith, morningFactor * 0.72);
    this.state.zenithColor.lerp(duskZenith, eveningFactor * 0.68);

    this.state.horizonColor.lerpColors(dayHorizon, nightHorizon, nightFactor);
    this.state.horizonColor.lerp(dawnHorizon, morningFactor * 0.88);
    this.state.horizonColor.lerp(duskHorizon, eveningFactor * 0.82);

    this.state.glowColor
      .set('#fff5dc')
      .lerp(new THREE.Color('#ffdc7d'), morningFactor)
      .lerp(new THREE.Color('#ff984f'), eveningFactor);

    // 保留充足 G 通道避免與 Golden 貼圖相乘後變紅：日出為清亮純金黃，夕陽為溫潤蜜橘金
    this.state.sunColor
      .set('#fff8ea')
      .lerp(new THREE.Color('#ffed9e'), morningFactor * 0.94)
      .lerp(new THREE.Color('#ffcb80'), eveningFactor * 0.88)
      .lerp(new THREE.Color('#4d6896'), nightFactor * 0.85);

    this.state.ambientColor
      .lerpColors(new THREE.Color('#95aec9'), new THREE.Color('#1f2c45'), nightFactor)
      .lerp(new THREE.Color('#a37b6c'), goldenFactor * 0.35);

    // 遠山空氣透視色直接對齊地平線天色，讓山脊與天空無縫銜接
    this.state.fogColor.copy(this.state.horizonColor).lerp(this.state.ambientColor, 0.14);

    // 照片調色：正午原色，晨昏略暖，夜間壓暗（線性倍率）
    this.state.dayTint.setRGB(1, 1, 1).lerp(new THREE.Color().setRGB(1.0, 0.8, 0.62), goldenFactor * 0.45);
    this.state.goldenFactor = goldenFactor;
    this.state.morningFactor = morningFactor;

    // 天氣連動
    const w = this.getEffectiveWeather();
    const cloudNorm = THREE.MathUtils.clamp(w.cloudCover / 100, 0, 1);

    // WMO weather_code >= 51 代表毛毛雨/降雨/雷雨
    const isRainCode = w.weatherCode >= 51 && w.weatherCode <= 99;
    let rainIntensity = THREE.MathUtils.clamp(w.precipitation / 6.0, 0, 1);
    if (isRainCode && rainIntensity < 0.25) {
      rainIntensity = 0.35;
    }

    // 風速映射至 video.playbackRate（嚴格限制於 [0.6, 1.5] 避免 RK3588 VPU 掉幀）
    const [minRate, maxRate] = this.cfg.wind_playback_rate_range;
    const windNorm = THREE.MathUtils.clamp(w.windSpeedKmh / 42.0, 0, 1);
    const playbackRate = THREE.MathUtils.lerp(minRate, maxRate, windNorm);

    this.state.locationName = this.locationName;
    this.state.timezone = this.timezone;
    this.state.localTimeLabel = label;
    this.state.localHour = localHour;
    this.state.sunAltitudeDeg = altDeg;
    this.state.sunAzimuthDeg = compassAzimuthDeg;
    this.state.nightFactor = nightFactor;
    this.state.cloudCoverNorm = cloudNorm;
    this.state.rainIntensity = rainIntensity;
    this.state.windPlaybackRate = playbackRate;
    this.state.windLateralFactor = 0.4 + windNorm * 2.4;
    this.state.weather = w;
    this.state.weatherOverride = this.weatherOverride;
    this.state.timeOverrideHour = this.timeOverrideHour;

    return this.state;
  }

  public getState(): EnvironmentFrameState {
    return this.state;
  }

  public dispose(): void {
    if (this.pollTimerId) {
      window.clearInterval(this.pollTimerId);
    }
  }
}

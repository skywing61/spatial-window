import * as THREE from 'three';
import type { ViewingZoneConfig } from '../types/sceneConfig';

export type EyeInputSource = 'camera' | 'external';

/**
 * 人眼座標輸入控制器（支援鏡頭人臉追蹤 X / Y 與雙眼跨距動態測距 Z，或鎖定基準距離 Z）。
 */
export class EyeTrackerInput {
  public readonly defaultEye: THREE.Vector3;
  public readonly targetEye: THREE.Vector3;
  public readonly currentEye: THREE.Vector3;
  public source: EyeInputSource = 'camera';
  public dynamicZEnabled = true;

  private maxOffsetX: number;
  private maxOffsetY: number;
  private minZ: number;
  private readonly maxZ: number;
  private readonly fixedZ: number;
  private readonly dampingXY = 12.0;
  private readonly dampingZ = 6.0;

  constructor(
    defaultEyePosM: [number, number, number],
    screenSizeM: [number, number],
    viewingZone?: ViewingZoneConfig,
  ) {
    this.fixedZ = defaultEyePosM[2];
    this.defaultEye = new THREE.Vector3(defaultEyePosM[0], defaultEyePosM[1], this.fixedZ);
    this.targetEye = this.defaultEye.clone();
    this.currentEye = this.defaultEye.clone();

    // 追蹤偏移範圍 = 場景設定的觀看區域；實際位置還會由 ViewingZone 防露邊同步縮限
    this.maxOffsetX = viewingZone?.x_m ?? screenSizeM[0] * 0.75;
    this.maxOffsetY = viewingZone?.y_m ?? screenSizeM[1] * 0.65;
    this.minZ = viewingZone?.z_min_m ?? 0.55;
    this.maxZ = viewingZone?.z_max_m ?? 1.5;
  }

  /** 同步實際不露邊安全邊界，讓鏡頭人臉 [-1, 1] 行程剛好 1:1 對映到畫面可移動極限 */
  public setSafeBounds(maxX: number, maxY: number, minZ?: number): void {
    if (maxX > 1e-4) this.maxOffsetX = maxX;
    if (maxY > 1e-4) this.maxOffsetY = maxY;
    if (minZ !== undefined && minZ > 0.2) this.minZ = Math.max(minZ, 0.45);
  }

  /** 切換動態距離 Z（關閉時平滑回歸基準距離 fixedZ） */
  public setDynamicZ(enabled: boolean): void {
    this.dynamicZEnabled = enabled;
    if (!enabled) {
      this.targetEye.z = this.fixedZ;
    }
  }

  /** 由鏡頭人臉追蹤注入正規化座標 nx, ny ∈ [-1, 1] 與估算距離 estZ（公尺） */
  public setNormalizedEye(nx: number, ny: number, estZ?: number): void {
    this.source = 'camera';
    const nextZ =
      this.dynamicZEnabled && estZ !== undefined
        ? THREE.MathUtils.clamp(estZ, this.minZ, this.maxZ)
        : this.fixedZ;
    this.targetEye.set(
      THREE.MathUtils.clamp(nx, -1, 1) * this.maxOffsetX,
      THREE.MathUtils.clamp(ny, -1, 1) * this.maxOffsetY,
      nextZ,
    );
  }

  /** 歸零回中心視角 (0, 0, fixedZ) */
  public resetToCenter(snap = false): void {
    this.targetEye.copy(this.defaultEye);
    if (snap) {
      this.currentEye.copy(this.defaultEye);
    }
  }

  /** 供 RK3588 WebView / WebSocket 外部人眼追蹤注入即時座標（公尺） */
  public setExternalEyePosition(x: number, y: number, z?: number): void {
    this.source = 'external';
    const nextZ =
      this.dynamicZEnabled && z !== undefined
        ? THREE.MathUtils.clamp(z, this.minZ, this.maxZ)
        : this.fixedZ;
    this.targetEye.set(x, y, nextZ);
  }

  /** 每幀以指數平滑更新當前人眼座標（XY 快速跟手、Z 柔順防呼吸抖動） */
  public update(deltaSec: number): THREE.Vector3 {
    const dt = Math.min(deltaSec, 0.1);
    const alphaXY = 1 - Math.exp(-this.dampingXY * dt);
    const alphaZ = 1 - Math.exp(-this.dampingZ * dt);
    this.currentEye.x = THREE.MathUtils.lerp(this.currentEye.x, this.targetEye.x, alphaXY);
    this.currentEye.y = THREE.MathUtils.lerp(this.currentEye.y, this.targetEye.y, alphaXY);
    this.currentEye.z = THREE.MathUtils.lerp(this.currentEye.z, this.targetEye.z, alphaZ);
    return this.currentEye;
  }

  public dispose(): void {
    // 無 DOM 事件需移除
  }
}

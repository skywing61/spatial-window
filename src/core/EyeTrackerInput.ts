import * as THREE from 'three';
import type { ViewingZoneConfig } from '../types/sceneConfig';

export type EyeInputSource = 'pointer' | 'external' | 'center_lock' | 'auto_demo';

/**
 * 人眼座標輸入控制器。
 * 開發期提供滑鼠／觸控與滾輪模擬：手機上單指拖曳移動視角，兩指捏合前後移動；並預留外部人眼追蹤座標注入接口。
 */
export class EyeTrackerInput {
  public readonly defaultEye: THREE.Vector3;
  public readonly targetEye: THREE.Vector3;
  public readonly currentEye: THREE.Vector3;
  public source: EyeInputSource = 'pointer';

  private readonly maxOffsetX: number;
  private readonly maxOffsetY: number;
  private readonly minZ: number;
  private readonly maxZ: number;
  private readonly damping = 10.0;
  private isDragging = false;
  /** 觸控：目前按著的手指，兩指時用捏合距離調整前後 */
  private readonly touches = new Map<number, { x: number; y: number }>();
  private pinchStartDist = 0;
  private pinchStartZ = 0;
  private demoPhase = 0;
  private domElement: HTMLElement;
  /** 接收觸控／滑鼠事件的元素：畫布的外層，直式上下黑邊也能拖 */
  private eventTarget: HTMLElement;

  private readonly onPointerMoveBound: (e: PointerEvent) => void;
  private readonly onPointerDownBound: (e: PointerEvent) => void;
  private readonly onPointerUpBound: (e?: PointerEvent) => void;
  private readonly onWheelBound: (e: WheelEvent) => void;
  private readonly onKeyDownBound: (e: KeyboardEvent) => void;

  constructor(
    domElement: HTMLElement,
    defaultEyePosM: [number, number, number],
    screenSizeM: [number, number],
    viewingZone?: ViewingZoneConfig,
  ) {
    this.domElement = domElement;
    this.eventTarget = domElement.parentElement ?? domElement;
    this.defaultEye = new THREE.Vector3(...defaultEyePosM);
    this.targetEye = this.defaultEye.clone();
    this.currentEye = this.defaultEye.clone();

    // 滑鼠模擬的移動範圍 = 場景設定的觀看區域；實際位置還會被「圖層邊緣不能露出」再縮限
    this.maxOffsetX = viewingZone?.x_m ?? screenSizeM[0] * 0.75;
    this.maxOffsetY = viewingZone?.y_m ?? screenSizeM[1] * 0.65;
    this.minZ = viewingZone?.z_min_m ?? 0.5;
    this.maxZ = viewingZone?.z_max_m ?? 2.4;

    this.onPointerMoveBound = this.handlePointerMove.bind(this);
    this.onPointerDownBound = this.handlePointerDown.bind(this);
    this.onPointerUpBound = this.handlePointerUp.bind(this);
    this.onWheelBound = this.handleWheel.bind(this);
    this.onKeyDownBound = this.handleKeyDown.bind(this);

    this.eventTarget.addEventListener('pointermove', this.onPointerMoveBound);
    this.eventTarget.addEventListener('pointerdown', this.onPointerDownBound);
    window.addEventListener('pointerup', this.onPointerUpBound);
    window.addEventListener('pointercancel', this.onPointerUpBound);
    this.eventTarget.addEventListener('wheel', this.onWheelBound, { passive: false });
    window.addEventListener('keydown', this.onKeyDownBound);
  }

  private handlePointerDown(e: PointerEvent): void {
    // 點在偵錯面板上的不算拖曳
    if (e.target instanceof Element && e.target.closest('.hud')) return;
    if (e.pointerType === 'touch') {
      e.preventDefault();
      this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.touches.size === 2) this.beginPinch();
    }
    if (e.button === 0) {
      this.isDragging = true;
      if (this.source !== 'center_lock') {
        this.source = 'pointer';
        this.updateFromClientCoords(e.clientX, e.clientY);
      }
    }
  }

  private handlePointerUp(e?: PointerEvent): void {
    if (e && e.pointerType === 'touch') {
      this.touches.delete(e.pointerId);
      if (this.touches.size >= 1) {
        // 放開一指後，剩下那指繼續拖曳，不要跳動
        if (this.touches.size === 2) this.beginPinch();
        return;
      }
    }
    this.isDragging = false;
  }

  private beginPinch(): void {
    const [a, b] = Array.from(this.touches.values());
    this.pinchStartDist = Math.max(Math.hypot(a.x - b.x, a.y - b.y), 1);
    this.pinchStartZ = this.targetEye.z;
  }

  private handlePointerMove(e: PointerEvent): void {
    if (e.pointerType === 'touch' && this.touches.has(e.pointerId)) {
      this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.touches.size >= 2) {
        // 兩指捏合：張開 = 靠近窗戶，捏合 = 退後
        if (this.source === 'center_lock') return;
        this.source = 'pointer';
        const [a, b] = Array.from(this.touches.values());
        const ratio = Math.max(Math.hypot(a.x - b.x, a.y - b.y), 1) / this.pinchStartDist;
        this.targetEye.z = THREE.MathUtils.clamp(this.pinchStartZ / ratio, this.minZ, this.maxZ);
        return;
      }
    }
    if (this.source === 'center_lock' || this.source === 'external' || this.source === 'auto_demo') {
      if (!this.isDragging) return;
      this.source = 'pointer';
    }
    this.updateFromClientCoords(e.clientX, e.clientY);
  }

  private updateFromClientCoords(clientX: number, clientY: number): void {
    const rect = this.domElement.getBoundingClientRect();
    const nx = ((clientX - rect.left) / Math.max(rect.width, 1)) * 2 - 1;
    const ny = -(((clientY - rect.top) / Math.max(rect.height, 1)) * 2 - 1);

    this.targetEye.x = THREE.MathUtils.clamp(nx, -1, 1) * this.maxOffsetX;
    this.targetEye.y = THREE.MathUtils.clamp(ny, -1, 1) * this.maxOffsetY;
  }

  private handleWheel(e: WheelEvent): void {
    e.preventDefault();
    if (this.source === 'center_lock') return;
    this.source = 'pointer';
    this.targetEye.z = THREE.MathUtils.clamp(
      this.targetEye.z + e.deltaY * 0.0008,
      this.minZ,
      this.maxZ,
    );
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (e.key === 'r' || e.key === 'R') {
      this.resetToCenter();
    }
  }

  /** 歸零回中心視角 (0, 0, ez_default) */
  public resetToCenter(snap = false): void {
    this.targetEye.copy(this.defaultEye);
    if (snap) {
      this.currentEye.copy(this.defaultEye);
    }
  }

  /** 切換中心鎖定模式（用於驗證 100% 像素重合） */
  public setCenterLock(locked: boolean): void {
    this.source = locked ? 'center_lock' : 'pointer';
    if (locked) {
      this.resetToCenter(true);
    }
  }

  /** 切換自動慢速擺頭 Demo（方便不移動滑鼠直接檢視 3D 視差） */
  public setAutoDemo(enabled: boolean): void {
    this.source = enabled ? 'auto_demo' : 'pointer';
    if (!enabled) {
      this.resetToCenter(false);
    }
  }

  /** 供 Phase 5 RK3588 WebView / WebSocket 人眼追蹤注入即時座標（公尺） */
  public setExternalEyePosition(x: number, y: number, z: number): void {
    this.source = 'external';
    this.targetEye.set(x, y, THREE.MathUtils.clamp(z, this.minZ, this.maxZ));
  }

  /** 每幀以指數平滑更新當前人眼座標 */
  public update(deltaSec: number): THREE.Vector3 {
    if (this.source === 'auto_demo') {
      this.demoPhase += deltaSec * 1.15;
      this.targetEye.set(
        Math.sin(this.demoPhase) * this.maxOffsetX * 0.65,
        Math.sin(this.demoPhase * 0.65) * this.maxOffsetY * 0.35,
        this.defaultEye.z + Math.cos(this.demoPhase * 0.5) * 0.14,
      );
    }
    const alpha = 1 - Math.exp(-this.damping * Math.min(deltaSec, 0.1));
    this.currentEye.lerp(this.targetEye, alpha);
    return this.currentEye;
  }

  public dispose(): void {
    this.eventTarget.removeEventListener('pointermove', this.onPointerMoveBound);
    this.eventTarget.removeEventListener('pointerdown', this.onPointerDownBound);
    window.removeEventListener('pointerup', this.onPointerUpBound);
    window.removeEventListener('pointercancel', this.onPointerUpBound);
    this.eventTarget.removeEventListener('wheel', this.onWheelBound);
    window.removeEventListener('keydown', this.onKeyDownBound);
  }
}

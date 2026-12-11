import * as THREE from 'three';

/**
 * 離軸非對稱視錐體相機控制器（Off-Axis Asymmetric Frustum）。
 * 將實體顯示器物理寬高 (W, H) 映射至虛擬世界 Z = 0 零視差平面，
 * 並依視窗實際長寬比動態保持等比不變形。
 */
export class OffAxisCamera {
  public readonly camera: THREE.PerspectiveCamera;
  public readonly baseScreenWidth: number;
  public readonly baseScreenHeight: number;
  public screenWidth: number;
  public screenHeight: number;
  public readonly defaultEyePos: THREE.Vector3;
  public readonly near: number;
  public readonly far: number;

  constructor(
    screenSizeM: [number, number],
    defaultEyePosM: [number, number, number],
    near = 0.05,
    far = 1000.0,
  ) {
    this.baseScreenWidth = screenSizeM[0];
    this.baseScreenHeight = screenSizeM[1];
    this.screenWidth = screenSizeM[0];
    this.screenHeight = screenSizeM[1];
    this.defaultEyePos = new THREE.Vector3(...defaultEyePosM);
    this.near = near;
    this.far = far;

    this.camera = new THREE.PerspectiveCamera(45, this.screenWidth / this.screenHeight, near, far);
    this.camera.matrixAutoUpdate = true;
    this.setViewportAspect(window.innerWidth / Math.max(window.innerHeight, 1));
    this.updateFromEyePosition(this.defaultEyePos);
  }

  /**
   * 視窗比例跟實體窗戶不同時（例如手機直式），只顯示實體窗戶中央的一塊（cover 裁切），
   * 不往外延伸。這樣中心視角一定蓋滿，各層邊緣也不會因為比例不同而露出。
   */
  public setViewportAspect(aspect: number): void {
    const baseAspect = this.baseScreenWidth / this.baseScreenHeight;
    const a = Math.max(aspect, 0.2);
    if (a >= baseAspect) {
      this.screenWidth = this.baseScreenWidth;
      this.screenHeight = this.baseScreenWidth / a;
    } else {
      this.screenHeight = this.baseScreenHeight;
      this.screenWidth = this.baseScreenHeight * a;
    }
  }

  /**
   * 依當前人眼座標 (ex, ey, ez) 重算非對稱投影矩陣。
   */
  public updateFromEyePosition(eye: THREE.Vector3): void {
    const ez = Math.max(eye.z, this.near + 0.05);
    const halfW = this.screenWidth * 0.5;
    const halfH = this.screenHeight * 0.5;

    const scale = this.near / ez;
    const left = (-halfW - eye.x) * scale;
    const right = (halfW - eye.x) * scale;
    const bottom = (-halfH - eye.y) * scale;
    const top = (halfH - eye.y) * scale;

    this.camera.position.set(eye.x, eye.y, ez);
    this.camera.quaternion.identity();
    this.camera.updateMatrixWorld();

    this.camera.projectionMatrix.makePerspective(left, right, top, bottom, this.near, this.far);
    this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert();
  }

  /**
   * 依 z_base 與 overscan_ratio 反算該圖層在世界空間的寬高。
   * 保證當人眼位於 defaultEyePos (0, 0, ez) 時，所有層級與原圖 100% 像素重合。
   */
  public computeLayerWorldSize(zBase: number, overscanRatio: number): { width: number; height: number } {
    const ez0 = this.defaultEyePos.z;
    const projectionScale = (ez0 - zBase) / ez0;
    return {
      width: this.baseScreenWidth * projectionScale * overscanRatio,
      height: this.baseScreenHeight * projectionScale * overscanRatio,
    };
  }
}

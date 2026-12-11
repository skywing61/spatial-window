import * as THREE from 'three';

/** 一個圖層在世界空間的覆蓋範圍（用來判斷人眼移到哪裡會看到圖層邊緣） */
export interface LayerCoverage {
  /** 玻璃後的距離（公尺，正值） */
  depth: number;
  halfWidth: number;
  halfHeight: number;
  /** 細微動態造成的最大位移（公尺），會從可用範圍裡扣掉 */
  margin: number;
}

/**
 * 判斷人眼在 eye 位置時，每一層是否都蓋滿整個窗戶。
 *
 * 窗戶邊緣 (±sw, ±sh) 從眼睛投影到深度 d 的平面上：
 *   x = ex + (±sw − ex)·(ez + d)/ez
 * 取絕對值最大者 = sw·(ez + d)/ez + |ex|·d/ez，必須小於圖層半寬。
 */
export function isEyeCovered(
  eye: THREE.Vector3,
  screenHalfW: number,
  screenHalfH: number,
  layers: readonly LayerCoverage[],
): boolean {
  const ez = Math.max(eye.z, 0.05);
  for (const l of layers) {
    const s = (ez + l.depth) / ez;
    const k = l.depth / ez;
    const needX = screenHalfW * s + Math.abs(eye.x) * k;
    const needY = screenHalfH * s + Math.abs(eye.y) * k;
    if (needX > l.halfWidth - l.margin || needY > l.halfHeight - l.margin) {
      return false;
    }
  }
  return true;
}

/**
 * 把目標人眼位置往中心拉回到「所有圖層都還蓋得住」的最遠處。
 * 在中心與目標的連線上二分搜尋，結果會停在邊緣不露出的位置。
 */
export function constrainEye(
  target: THREE.Vector3,
  center: THREE.Vector3,
  screenHalfW: number,
  screenHalfH: number,
  layers: readonly LayerCoverage[],
  out: THREE.Vector3,
): THREE.Vector3 {
  if (layers.length === 0 || isEyeCovered(target, screenHalfW, screenHalfH, layers)) {
    return out.copy(target);
  }
  if (!isEyeCovered(center, screenHalfW, screenHalfH, layers)) {
    // 連中心都蓋不住（例如視窗比例太寬），只能停在中心
    return out.copy(center);
  }
  const probe = new THREE.Vector3();
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 14; i++) {
    const mid = (lo + hi) * 0.5;
    probe.lerpVectors(center, target, mid);
    if (isEyeCovered(probe, screenHalfW, screenHalfH, layers)) lo = mid;
    else hi = mid;
  }
  return out.lerpVectors(center, target, lo);
}

/** HUD 用：在預設距離下左右可移動的最大距離，以及最近可以靠到多近 */
export function measureSafeZone(
  center: THREE.Vector3,
  screenHalfW: number,
  screenHalfH: number,
  layers: readonly LayerCoverage[],
): { maxX: number; maxY: number; minZ: number } {
  const out = new THREE.Vector3();
  const far = 2;
  constrainEye(new THREE.Vector3(far, center.y, center.z), center, screenHalfW, screenHalfH, layers, out);
  const maxX = out.x;
  constrainEye(new THREE.Vector3(center.x, far, center.z), center, screenHalfW, screenHalfH, layers, out);
  const maxY = out.y;
  constrainEye(new THREE.Vector3(center.x, center.y, 0.1), center, screenHalfW, screenHalfH, layers, out);
  return { maxX, maxY, minZ: out.z };
}

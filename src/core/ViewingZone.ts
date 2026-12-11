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

/** 計算正中心 (0, 0, z) 能被所有圖層蓋滿的最小安全眼距 minZ */
function computeMinSafeZ(
  screenHalfW: number,
  screenHalfH: number,
  layers: readonly LayerCoverage[],
): number {
  let minZ = 0.05;
  for (const l of layers) {
    const availW = l.halfWidth - l.margin;
    const availH = l.halfHeight - l.margin;
    // 需要 screenHalfW * (1 + d / ez) <= availW  =>  ez >= d * screenHalfW / (availW - screenHalfW)
    if (availW <= screenHalfW) return Infinity;
    if (availH <= screenHalfH) return Infinity;
    const zW = (l.depth * screenHalfW) / (availW - screenHalfW);
    const zH = (l.depth * screenHalfH) / (availH - screenHalfH);
    minZ = Math.max(minZ, zW, zH);
  }
  return minZ;
}

/** 在指定眼距 ez 下，計算 x 與 y 各自獨立的最大不露邊偏移量 */
function computeMaxXYAtZ(
  ez: number,
  screenHalfW: number,
  screenHalfH: number,
  layers: readonly LayerCoverage[],
): { maxX: number; maxY: number } {
  let maxX = Infinity;
  let maxY = Infinity;
  for (const l of layers) {
    const s = (ez + l.depth) / ez;
    const invK = ez / Math.max(l.depth, 1e-4);
    const lx = (l.halfWidth - l.margin - screenHalfW * s) * invK;
    const ly = (l.halfHeight - l.margin - screenHalfH * s) * invK;
    maxX = Math.min(maxX, lx);
    maxY = Math.min(maxY, ly);
  }
  return {
    maxX: Math.max(0, maxX),
    maxY: Math.max(0, maxY),
  };
}

/**
 * 三軸正交獨立約束（Exact Closed-Form）：
 * - z、x、y 各自獨立 clamp，互不牽連；
 * - 水平移到左右邊界時 y 與 z 嚴格不動，垂直移到上下邊界時 x 與 z 嚴格不動。
 */
export function constrainEye(
  target: THREE.Vector3,
  center: THREE.Vector3,
  screenHalfW: number,
  screenHalfH: number,
  layers: readonly LayerCoverage[],
  out: THREE.Vector3,
): THREE.Vector3 {
  if (layers.length === 0) {
    return out.copy(target);
  }
  const minZ = computeMinSafeZ(screenHalfW, screenHalfH, layers);
  if (!Number.isFinite(minZ)) {
    return out.copy(center);
  }

  const safeZ = Math.max(target.z, minZ);
  const { maxX, maxY } = computeMaxXYAtZ(safeZ, screenHalfW, screenHalfH, layers);

  const safeX = THREE.MathUtils.clamp(target.x, -maxX, maxX);
  const safeY = THREE.MathUtils.clamp(target.y, -maxY, maxY);
  return out.set(safeX, safeY, safeZ);
}

/** HUD 用：在預設距離下左右可移動的最大距離，以及最近可以靠到多近 */
export function measureSafeZone(
  center: THREE.Vector3,
  screenHalfW: number,
  screenHalfH: number,
  layers: readonly LayerCoverage[],
): { maxX: number; maxY: number; minZ: number } {
  if (layers.length === 0) {
    return { maxX: 2, maxY: 2, minZ: 0.1 };
  }
  const minZ = computeMinSafeZ(screenHalfW, screenHalfH, layers);
  if (!Number.isFinite(minZ)) {
    return { maxX: 0, maxY: 0, minZ: center.z };
  }
  const safeCenterZ = Math.max(center.z, minZ);
  const { maxX, maxY } = computeMaxXYAtZ(safeCenterZ, screenHalfW, screenHalfH, layers);
  return { maxX, maxY, minZ };
}

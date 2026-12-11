import * as THREE from 'three';

/**
 * Z = 0 實心 3D 窗框內壁與窗欞模型。
 * 內緣略微收進可視區域內，確保在正面與大角度離軸觀看時都提供清晰可見的
 * 零視差空間錨點與真實側面厚度（depthWrite: true, renderOrder: 40）。
 */
export function createWindowFrameMesh(
  screenWidth: number,
  screenHeight: number,
  frameDepth = 0.22,
  borderInset = 0.022,
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'WindowFrame3D';

  const halfW = screenWidth * 0.5;
  const halfH = screenHeight * 0.5;
  const innerW = screenWidth - borderInset * 2;
  const innerH = screenHeight - borderInset * 2;
  const innerHalfW = innerW * 0.5;
  const innerHalfH = innerH * 0.5;
  const zCenter = -frameDepth * 0.5;

  // 具質感深胡桃木/鐵灰窗框材質，帶微弱邊緣高光讓側面深度一眼可見
  const outerWoodMat = new THREE.MeshStandardMaterial({
    color: 0x353942,
    roughness: 0.62,
    metalness: 0.12,
    depthWrite: true,
    depthTest: true,
  });

  const innerRecessMat = new THREE.MeshStandardMaterial({
    color: 0x4b515e,
    roughness: 0.72,
    metalness: 0.08,
    depthWrite: true,
    depthTest: true,
  });

  const mullionMat = new THREE.MeshStandardMaterial({
    color: 0x262a31,
    roughness: 0.55,
    metalness: 0.18,
    depthWrite: true,
    depthTest: true,
  });

  const addBox = (
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number,
    mat: THREE.Material,
    parent: THREE.Object3D = group,
  ) => {
    const geom = new THREE.BoxGeometry(w, h, d);
    const mesh = new THREE.Mesh(geom, mat);
    mesh.position.set(x, y, z);
    mesh.renderOrder = 40;
    parent.add(mesh);
  };

  const outerPad = 0.18;
  // 四周厚實窗框內壁（從 Z = 0 向 -Z 延伸 frameDepth，內側貼齊 innerHalfW/innerHalfH）
  addBox(
    screenWidth + outerPad * 2,
    borderInset + outerPad,
    frameDepth,
    0,
    innerHalfH + (borderInset + outerPad) * 0.5,
    zCenter,
    innerRecessMat,
  );
  addBox(
    screenWidth + outerPad * 2,
    borderInset + outerPad,
    frameDepth,
    0,
    -(innerHalfH + (borderInset + outerPad) * 0.5),
    zCenter,
    innerRecessMat,
  );
  addBox(
    borderInset + outerPad,
    innerH,
    frameDepth,
    -(innerHalfW + (borderInset + outerPad) * 0.5),
    0,
    zCenter,
    innerRecessMat,
  );
  addBox(
    borderInset + outerPad,
    innerH,
    frameDepth,
    innerHalfW + (borderInset + outerPad) * 0.5,
    0,
    zCenter,
    innerRecessMat,
  );

  // Z = 0 正面細飾邊條 + 底部實心窗台（強化近景立體錨點）
  const trimD = 0.014;
  addBox(screenWidth, borderInset, trimD, 0, halfH - borderInset * 0.5, -trimD * 0.5, outerWoodMat);
  addBox(screenWidth, borderInset * 1.25, trimD * 1.5, 0, -(halfH - borderInset * 0.625), -trimD * 0.75, outerWoodMat);
  addBox(borderInset, innerH, trimD, -(halfW - borderInset * 0.5), 0, -trimD * 0.5, outerWoodMat);
  addBox(borderInset, innerH, trimD, halfW - borderInset * 0.5, 0, -trimD * 0.5, outerWoodMat);

  // 細緻英式十字窗欞（位於 Z = -0.025，強化零視差前景對比）
  const mullions = new THREE.Group();
  mullions.name = 'WindowMullions';
  const barThick = 0.011;
  const barDepth = 0.026;
  // 中央垂直細窗欞
  addBox(barThick, innerH, barDepth, 0, 0, -0.02, mullionMat, mullions);
  // 上方三分之一水平細窗欞（避開大笨鐘與倫敦眼主體）
  addBox(innerW, barThick, barDepth, 0, innerHalfH * 0.42, -0.02, mullionMat, mullions);
  group.add(mullions);

  return group;
}

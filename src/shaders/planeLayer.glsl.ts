import { colorGradeGlsl } from './colorGrade.glsl';

/**
 * 平面透明圖層（image_plane）：
 * - 主圖 uMap 提供原生 4K 銳利 Alpha 輪廓與日間色彩
 * - 選配 uGoldenMap / uNightMap（AI 像素對齊重打光 RGB）依太陽仰角於線性空間無縫混色
 * - 選配 uNormalMap 依真實太陽方位角 uSunDir 即時計算樹皮／葉脈方向受光
 * - 選配 uFogAmount 混入極細微天際空氣透視色，讓遠山與動態天空無縫融合
 */
export const planeLayerVertexShader = /* glsl */ `
  uniform float uTime;
  uniform float uOmega;       // 2π / period
  uniform float uPhase;
  uniform vec2 uBob;          // 公尺
  uniform float uRot;         // 弧度
  uniform float uSway;        // 公尺
  uniform vec2 uPivot;        // 平面本地座標（公尺）
  uniform float uPlaneDiag;   // 平面對角線長（公尺）
  uniform float uPlaneHeight; // 平面高（公尺）
  uniform vec4 uUvRect;       // 圖片比例與螢幕不同時，置中裁切（xy 縮放、zw 位移）

  varying vec2 vUv;

  void main() {
    vUv = uv * uUvRect.xy + uUvRect.zw;
    vec3 p = position;
    float ph = uTime * uOmega + uPhase;

    p.x += uBob.x * cos(ph);
    p.y += uBob.y * sin(2.0 * ph);

    vec2 d = position.xy - uPivot;
    float a = uRot * sin(ph);
    float ca = cos(a);
    float sa = sin(a);
    p.xy += vec2(ca * d.x - sa * d.y, sa * d.x + ca * d.y) - d;

    if (abs(uSway) > 0.0) {
      float w = clamp(abs(d.y) / max(uPlaneHeight, 1e-3), 0.0, 1.0);
      p.x += uSway * pow(w, 1.5) * sin(ph + w * 1.2);
    }

    vec4 worldPos = modelMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

export const planeLayerFragmentShader = /* glsl */ `
  uniform sampler2D uMap;          // 主圖（日間 4K RGBA，已在上傳時預乘 Alpha）
  uniform sampler2D uGoldenMap;    // 黃昏 AI 重打光 RGB（共用主圖 Alpha）
  uniform bool uHasGoldenMap;
  uniform sampler2D uNightMap;     // 月夜 AI 重打光 RGB（共用主圖 Alpha）
  uniform bool uHasNightMap;
  uniform sampler2D uNormalMap;
  uniform bool uHasNormalMap;
  uniform sampler2D uEmissiveMap;
  uniform bool uHasEmissiveMap;

  uniform float uOpacity;
  uniform float uAlphaPulse;
  uniform float uTime;
  uniform float uOmega;
  uniform float uPhase;

  uniform vec3 uDayTint;
  uniform vec3 uNightTint;
  uniform float uGoldenFactor;     // 0..1 晨昏權重
  uniform float uNightFactor;      // 0..1 深夜權重
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform float uSunStrength;
  uniform vec2 uCelestialPos;
  uniform vec3 uFogColor;
  uniform float uFogAmount;
  uniform int uDebugView;          // 0: RGB, 2: normal, 3: alpha

  varying vec2 vUv;

  ${colorGradeGlsl}

  void main() {
    vec4 tex = texture2D(uMap, vUv);
    float pulse = 1.0 - uAlphaPulse * (0.5 - 0.5 * sin(3.0 * (uTime * uOmega + uPhase)));
    float alpha = tex.a * uOpacity * pulse;
    if (alpha < 0.03) {
      discard;
    }

    if (uDebugView == 2) {
      vec3 nVis = uHasNormalMap ? texture2D(uNormalMap, vUv).rgb : vec3(0.5, 0.5, 1.0);
      gl_FragColor = vec4(nVis * alpha, alpha);
      return;
    }
    if (uDebugView == 3) {
      gl_FragColor = vec4(vec3(alpha), 1.0);
      return;
    }

    // 1. 解除預乘還原直色並轉線性空間
    vec3 dayLin = swSrgbToLinear(tex.rgb / max(tex.a, 1e-4));
    vec3 lin = dayLin;

    // 2. 多時段 AI 真實重打光無縫插值（Day ↔ Golden ↔ Night）
    if (uHasGoldenMap && uGoldenFactor > 0.001) {
      vec3 goldenLin = swSrgbToLinear(texture2D(uGoldenMap, vUv).rgb);
      lin = mix(lin, goldenLin, clamp(uGoldenFactor, 0.0, 1.0));
    } else if (uGoldenFactor > 0.001) {
      lin *= mix(vec3(1.0), uDayTint, uGoldenFactor);
    }

    if (uHasNightMap && uNightFactor > 0.001) {
      vec3 nightLin = swSrgbToLinear(texture2D(uNightMap, vUv).rgb);
      // Purkinje 月夜校準：壓低深夜曝光與草木飽和度，保留清冷銀藍月光與雲海微光
      float nluma = dot(nightLin, vec3(0.2126, 0.7152, 0.0722));
      nightLin = mix(vec3(nluma), nightLin, 0.52);
      // 遠山 (L1) 在深夜沉入更深邃的夜色輪廓（不泛白），前景保留微弱月光層次
      float nightExposure = mix(0.22, 0.16, smoothstep(0.05, 0.18, uFogAmount));
      nightLin *= vec3(0.76, 0.88, 1.15) * nightExposure;
      lin = mix(lin, nightLin, clamp(uNightFactor, 0.0, 1.0));
    } else if (uNightFactor > 0.001) {
      lin = swTimeGrade(lin, vec3(1.0), uNightTint, uNightFactor);
    }

    // 3. 切線空間法線即時方向受光 + 樹幹側緣輪廓高光（跟隨太陽／月亮移動明顯掃過樹皮與葉片）
    if (uHasNormalMap && uSunStrength > 0.01) {
      vec3 nTex = texture2D(uNormalMap, vUv).rgb * 2.0 - 1.0;
      vec3 normal = normalize(nTex);
      vec3 sunDir = normalize(uSunDir);
      float ndotl = clamp(dot(normal, sunDir), 0.0, 1.0);
      // 側緣輪廓光（斜側方向照在圓柱樹幹側面時產生清晰金／銀色亮邊）
      float sideAlign = clamp(dot(normal.xy, sunDir.xy), 0.0, 1.0);
      float curvature = clamp(1.0 - max(normal.z, 0.0), 0.0, 1.0);
      float rim = pow(sideAlign, 1.4) * smoothstep(0.06, 0.45, curvature);

      vec3 sunLin = swSrgbToLinear(uSunColor);
      float effectiveStrength = uSunStrength * mix(1.0, 0.92, uNightFactor);
      float relief = mix(0.56, 1.48, ndotl);
      vec3 shadowTint = mix(vec3(0.76, 0.84, 0.96), vec3(0.62, 0.72, 0.95), uNightFactor);
      vec3 litTint = mix(sunLin * 1.32, vec3(0.88, 1.04, 1.38), uNightFactor);
      vec3 shadeTint = mix(shadowTint, litTint, ndotl);
      lin *= mix(vec3(1.0), shadeTint * relief, effectiveStrength * 0.78);

      vec3 rimCol = mix(sunLin * 0.55, vec3(0.32, 0.46, 0.74), uNightFactor);
      lin += lin * rimCol * rim * effectiveStrength * 1.15;
    } else if (uSunStrength > 0.01) {
      // 遠中景（L1/L2）：依太陽／月亮在天空的水平位置做柔和方向散射與受光傾斜
      float distX = clamp((vUv.x - uCelestialPos.x) * 1.8, -1.0, 1.0);
      float radialGlow = exp(-abs(distX) * 1.65) * smoothstep(0.15, 0.85, vUv.y);
      float sideBias = mix(0.86, 1.18, radialGlow);
      vec3 scatterTint = mix(swSrgbToLinear(uSunColor) * 0.14, vec3(0.10, 0.16, 0.30), uNightFactor);
      lin = lin * mix(1.0, sideBias, uSunStrength * 0.65) + scatterTint * radialGlow * (0.28 + uGoldenFactor * 0.55 + uNightFactor * 0.35);
    }

    // 4. 遠景層垂直梯度空氣透視融合（雲海處輕微、越靠近遠山山脊頂部與邊緣越自然融入地平線天色）
    if (uFogAmount > 0.001) {
      float ridgeGrad = smoothstep(0.28, 0.72, vUv.y);
      float edgeSoft = (1.0 - smoothstep(0.65, 0.98, alpha)) * 0.35;
      float fogMix = clamp(uFogAmount * mix(0.45, 2.15, ridgeGrad) + edgeSoft * uFogAmount * 2.0, 0.0, 0.52);
      lin = mix(lin, uFogColor, fogMix);
    }

    // 5. 夜間自發光（城市窗景用）
    if (uHasEmissiveMap && uNightFactor > 0.01) {
      vec3 emissive = swSrgbToLinear(texture2D(uEmissiveMap, vUv).rgb);
      lin += emissive * smoothstep(0.15, 0.85, uNightFactor) * 1.2;
    }

    gl_FragColor = vec4(swLinearToSrgb(lin) * alpha, alpha);
  }
`;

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
  uniform float uBaseZ;       // 本層基準 Z（公尺，負值）
  uniform float uPerspFarZ;   // 透視推遠目標 Z（小於 uBaseZ 時啟用 Ray-Locked Z-Ramp）
  uniform vec2 uPerspYRange;  // 透視推遠的 UV.y 區間 [start, end]
  uniform float uDefaultEyeZ; // 預設人眼 Z（公尺，例 0.68）
  uniform float uWindGust;    // 非週期陣風振幅（公尺）
  uniform float uWindSpeed;   // 風速倍率（連動天氣或預設 1.0）
  uniform sampler2D uWindMap; // R=柔軟度(0剛體鎖死..1葉尖), G=相位偏移(0..1)
  uniform bool uHasWindMap;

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

    // 多頻非週期陣風包絡 + 空間行進波 + 高頻葉尖顫動（R 鎖死樹幹/窗緣根部，G 錯開不同枝叢相位）
    if (abs(uWindGust) > 0.0) {
      float flex = 1.0;
      float phaseOff = uPhase;
      if (uHasWindMap) {
        vec2 wm = texture2D(uWindMap, vUv).rg;
        flex = wm.r;
        phaseOff += wm.g * 6.2831853;
      } else {
        float wDist = clamp(length(d) / max(uPlaneDiag * 0.5, 1e-3), 0.0, 1.0);
        flex = pow(wDist, 1.5);
      }

      if (flex > 0.002) {
        float t = uTime * max(uWindSpeed, 0.35);
        // 互質無理數頻率疊加出不規則陣風強度（平靜 → 陣風起 → 漸弱回彈）
        float gustRaw = 0.5 + 0.5 * sin(t * 0.37 + phaseOff * 0.45) * cos(t * 0.23 - 0.85);
        float gustEnv = 0.26 + 0.96 * pow(clamp(gustRaw, 0.0, 1.0), 1.55);

        // 主枝低頻非週期擺動（由左向右掃過的空間風波）
        float travel = vUv.x * 3.1 - t * 0.62 + phaseOff;
        float primaryX = sin(t * 0.89 + travel) * 0.62 + sin(t * 1.43 - travel * 0.7 + 1.3) * 0.38;
        float primaryY = cos(t * 0.71 + travel * 0.85) * 0.42 + sin(t * 1.19 + phaseOff) * 0.22;

        // 葉尖高頻細顫（陣風強時才明顯）
        float flutter = sin(t * 4.7 + vUv.x * 19.0 + vUv.y * 13.0 + phaseOff * 2.0) * 0.16 * gustEnv;

        float amp = uWindGust * flex * gustEnv;
        p.x += (primaryX + flutter) * amp;
        p.y += (primaryY * 0.48 + flutter * 0.35) * amp;
      }
    }

    vec4 worldPos = modelMatrix * vec4(p, 1.0);

    // 射線等比透視傾斜面（1/Z 雙曲線推遠，中心視角 100% 像素零變形，擺頭時連續地景自然透視拉伸）
    if (uPerspFarZ < uBaseZ - 0.01) {
      float t = smoothstep(uPerspYRange.x, uPerspYRange.y, vUv.y);
      float invNear = 1.0 / max(uDefaultEyeZ - uBaseZ, 0.05);
      float invFar = 1.0 / max(uDefaultEyeZ - uPerspFarZ, 0.05);
      float invCur = mix(invNear, invFar, t);
      float zNew = uDefaultEyeZ - (1.0 / invCur);
      float rayScale = (uDefaultEyeZ - zNew) / max(uDefaultEyeZ - uBaseZ, 0.05);
      worldPos.xy *= rayScale;
      worldPos.z = zNew;
    }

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
  uniform float uMorningFactor;    // 0..1 清晨日出權重
  uniform float uNightFactor;      // 0..1 深夜權重
  uniform float uNightExposure;    // 各層夜間基準曝光（例如 L4=0.18, L5=0.32）
  uniform float uNightRimScale;    // 各層夜間月光側緣高光倍率
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform float uSunStrength;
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
    // 清晨日出混合 72% Golden，保有清新金黃而非過重晚霞橘紅
    float goldenWeight = clamp(uGoldenFactor * mix(1.0, 0.72, clamp(uMorningFactor, 0.0, 1.0)), 0.0, 1.0);
    if (uHasGoldenMap && goldenWeight > 0.001) {
      vec3 goldenLin = swSrgbToLinear(texture2D(uGoldenMap, vUv).rgb);
      lin = mix(lin, goldenLin, goldenWeight);
    } else if (goldenWeight > 0.001) {
      lin *= mix(vec3(1.0), uDayTint, goldenWeight);
    }

    if (uHasNightMap && uNightFactor > 0.001) {
      vec3 nightLin = swSrgbToLinear(texture2D(uNightMap, vUv).rgb);
      // Purkinje 月夜校準：壓低深夜曝光與草木飽和度，保留清冷銀藍月光層次
      float nluma = dot(nightLin, vec3(0.2126, 0.7152, 0.0722));
      nightLin = mix(vec3(nluma), nightLin, 0.52);
      float fallbackExp = mix(0.22, 0.16, smoothstep(0.05, 0.18, uFogAmount));
      float nightExposure = uNightExposure > 0.0 ? uNightExposure : fallbackExp;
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
      float effectiveStrength = uSunStrength * mix(1.0, 0.96, uNightFactor);
      float midSoft = smoothstep(0.01, 0.05, uFogAmount);
      // 前景（L3/L4/L5, midSoft=0）拉大受光面與背光面動態反差，讓太陽／月亮掃過時立體光影更鮮明
      float relief = mix(mix(0.32, 0.56, midSoft), mix(1.92, 1.48, midSoft), ndotl);
      vec3 shadowTint = mix(vec3(0.62, 0.74, 0.92), vec3(0.48, 0.60, 0.88), uNightFactor);
      // 保留適度白平衡避免跟 Golden 貼圖雙重相乘後色偏爆紅，呈現自然亮金色受光
      vec3 dayLit = mix(vec3(1.0), sunLin, 0.56) * mix(1.50, 1.36, midSoft);
      vec3 litTint = mix(dayLit, vec3(1.08, 1.26, 1.72), uNightFactor);
      vec3 shadeTint = mix(shadowTint, litTint, ndotl);
      lin *= mix(vec3(1.0), shadeTint * relief, clamp(effectiveStrength * mix(0.92, 0.68, midSoft), 0.0, 1.0));

      float rimScale = mix(1.0 - midSoft * 0.82, uNightRimScale, uNightFactor);
      vec3 rimCol = mix(mix(vec3(1.0), sunLin, 0.62) * 0.92, vec3(0.64, 0.82, 1.28), uNightFactor);
      vec3 rimBase = lin + vec3(0.012) * mix(1.6, 0.65, uNightFactor);
      lin += rimBase * rimCol * rim * effectiveStrength * rimScale;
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

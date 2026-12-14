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
  uniform int uBranchCount;          // 枝條鉸接數（0 = 使用 wind_map 舊模式）
  uniform vec4 uBranchGeo[4];
  uniform vec4 uBranchParam[4];
  uniform float uBranchRadius[4];    // 影響半徑（公尺）
  uniform float uBranchTilt[4];      // 前後傾斜擺角振幅（rad）
  uniform float uBranchFreq[4];      // 擺動頻率倍率（各枝不同 → 不同步）
  uniform float uWindTilt;    // 前後傾斜比例：Z 位移 = Y 位移 × 此值（透視形變）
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

    // 整層同步的大面積上下飄動 + 微量前後傾斜（透視形變）。
    // 刻意不做任何局部相位、顫動或波紋：全層共用同一條時間波形，只用「大幅模糊」後的柔軟度當權重，
    // 讓樹幹／根部保持不動、枝葉整片一起起伏。
    if (uBranchCount > 0) {
      // 枝條鉸接模式：每根枝條繞「接在樹幹上的點」剛體轉動 → 根部不動、越往外動越多，看得出是接在樹上的
      float t = uTime * max(uWindSpeed, 0.35);
      vec2 disp = vec2(0.0);
      float dz = 0.0;
      for (int i = 0; i < 4; i++) {
        if (i >= uBranchCount) break;
        vec4 prm = uBranchParam[i];   // x=擺角振幅(rad) y=扇形範圍 cos 門檻 z=下垂比例 w=相位
        vec4 geo = uBranchGeo[i];     // xy=接點（平面本地公尺） zw=枝條伸出方向（單位向量）
        vec2 r = position.xy - geo.xy;
        float len = length(r);
        float along = dot(r / max(len, 1e-4), geo.zw);
        // 只帶動接點「前方」扇形內的部分（樹幹在接點後方，保持不動）
        float w = smoothstep(prm.y - 0.22, prm.y + 0.22, along);
        w *= 1.0 - smoothstep(uBranchRadius[i] * 0.75, uBranchRadius[i], len);
        w *= smoothstep(0.0, uBranchRadius[i] * 0.08, len);
        if (w <= 0.0) continue;
        float ph = prm.w + uPhase;
        // 陣風依接點的世界 X 位置延遲抵達（由左往右掃過，跨圖層一致），再加上各枝自身的時間差
        float wx = (modelMatrix * vec4(geo.xy, 0.0, 1.0)).x;
        float gT = t - wx * 2.4 - prm.w * 1.7;
        float gustRaw = 0.5 + 0.5 * sin(gT * 0.33 + uPhase * 0.5) * cos(gT * 0.21 - 0.8);
        float gustEnv = 0.22 + 0.98 * pow(clamp(gustRaw, 0.0, 1.0), 1.65);
        // 各枝固有頻率不同（枝條長短粗細不同），同一根枝條內仍是單一剛體波形
        float tb = t * uBranchFreq[i];
        float nod = sin(tb * 0.9 + ph) * 0.7 + sin(tb * 1.43 + ph * 1.3 + 0.7) * 0.3;
        float theta = prm.x * gustEnv * nod;
        vec2 rotD = theta * vec2(-r.y, r.x);         // 繞接點轉（枝條點頭）
        vec2 droopD = theta * vec2(0.0, len);        // 整叢一起上揚／下垂（樹冠、蕨葉）
        // 前後傾斜：枝條繞接點轉出畫面平面 φ 角 → 末端前後移動 len·sinφ，
        // 投影長度縮為 cosφ（朝接點收縮，橫伸枝條即寬度被壓縮），加上真實 Z 位移的透視放大縮小
        float phi = uBranchTilt[i] * gustEnv * nod;
        vec2 shrink = -r * (1.0 - cos(phi));
        disp += w * (mix(rotD, droopD, prm.z) + shrink);
        dz -= w * len * sin(phi);
      }
      p.xy += disp;
      p.z += dz;
    } else if (abs(uWindGust) > 0.0) {
      float flex;
      if (uHasWindMap) {
        // 9 點寬核低通（半徑約 8% 畫面），柔軟度只剩大尺度漸層，不會分區各動各的
        vec2 r = vec2(0.08, 0.08 * 16.0 / 9.0);
        float s = texture2D(uWindMap, vUv).r * 4.0;
        s += texture2D(uWindMap, vUv + vec2( r.x, 0.0)).r * 2.0;
        s += texture2D(uWindMap, vUv + vec2(-r.x, 0.0)).r * 2.0;
        s += texture2D(uWindMap, vUv + vec2(0.0,  r.y)).r * 2.0;
        s += texture2D(uWindMap, vUv + vec2(0.0, -r.y)).r * 2.0;
        s += texture2D(uWindMap, vUv + r).r;
        s += texture2D(uWindMap, vUv - r).r;
        s += texture2D(uWindMap, vUv + vec2(r.x, -r.y)).r;
        s += texture2D(uWindMap, vUv + vec2(-r.x, r.y)).r;
        flex = smoothstep(0.0, 1.0, s / 16.0);
      } else {
        float wDist = clamp(length(d) / max(uPlaneDiag * 0.5, 1e-3), 0.0, 1.0);
        flex = pow(wDist, 1.5);
      }

      if (flex > 0.002) {
        float t = uTime * max(uWindSpeed, 0.35);
        // 互質頻率疊加出不規則陣風強度（平靜 → 陣風壓下 → 彈性回彈），全層共用
        float gustRaw = 0.5 + 0.5 * sin(t * 0.33 + uPhase * 0.5) * cos(t * 0.21 - 0.8);
        float gustEnv = 0.22 + 0.98 * pow(clamp(gustRaw, 0.0, 1.0), 1.65);
        float nod = sin(t * 0.9 + uPhase) * 0.7 + sin(t * 1.43 + uPhase * 1.3 + 0.7) * 0.3;
        float amp = uWindGust * flex * gustEnv * nod;
        // 上下飄動為主
        p.y += amp;
        // 枝葉上揚時略往後倒、下壓時略往前（繞橫軸傾斜）→ 隨距離自然產生透視縮放與視差
        p.z -= amp * uWindTilt;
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
      float midSoft = smoothstep(0.005, 0.025, uFogAmount);
      // 前景（L3/L4/L5, midSoft=0）拉大受光面與背光面動態反差；中景 L2 壓低過曝維持深翠綠層次
      float relief = mix(mix(0.32, 0.64, midSoft), mix(1.92, 1.30, midSoft), ndotl);
      vec3 shadowTint = mix(vec3(0.62, 0.74, 0.92), vec3(0.48, 0.60, 0.88), uNightFactor);
      // 保留適度白平衡避免跟 Golden 貼圖雙重相乘後色偏爆紅，呈現自然亮金色受光
      vec3 dayLit = mix(vec3(1.0), sunLin, 0.56) * mix(1.50, 1.16, midSoft);
      vec3 litTint = mix(dayLit, vec3(1.08, 1.26, 1.72), uNightFactor);
      vec3 shadeTint = mix(shadowTint, litTint, ndotl);
      lin *= mix(vec3(1.0), shadeTint * relief, clamp(effectiveStrength * mix(0.92, 0.68, midSoft), 0.0, 1.0));

      float rimScale = mix(1.0 - midSoft * 0.82, uNightRimScale, uNightFactor);
      vec3 rimCol = mix(mix(vec3(1.0), sunLin, 0.62) * 0.92, vec3(0.64, 0.82, 1.28), uNightFactor);
      vec3 rimBase = lin + vec3(0.012) * mix(1.6, 0.65, uNightFactor);
      lin += rimBase * rimCol * rim * effectiveStrength * rimScale;
    }

    // 4. 遠景層垂直梯度空氣透視融合（中景層收斂霧氣不洗白樹冠，遠山層才拉開至地平線天色）
    if (uFogAmount > 0.001) {
      float ridgeGrad = smoothstep(0.28, 0.72, vUv.y);
      float edgeSoft = (1.0 - smoothstep(0.65, 0.98, alpha)) * 0.35;
      float farWeight = smoothstep(0.04, 0.12, uFogAmount);
      float fogScale = mix(mix(0.35, 1.25, ridgeGrad), mix(0.45, 2.15, ridgeGrad), farWeight);
      float fogMix = clamp(uFogAmount * fogScale + edgeSoft * uFogAmount * mix(1.0, 2.0, farWeight), 0.0, 0.52);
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

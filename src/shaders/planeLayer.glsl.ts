import { colorGradeGlsl } from './colorGrade.glsl';

/**
 * 平面透明圖層（image_plane）：支援純平面、近景深度細分 Mesh（射線對齊位移）與法線動態太陽打光。
 * - 無 depth_map（遠景）：1x1 純平面，零拉伸、極低負載。
 * - 有 depth_map（近景）：沿中心相機射線方向推拉頂點，中心視角 100% 像素重合、側視浮現真實立體層次。
 * - 有 normal_map（近景）：依 uSunDir 與切線空間法線計算動態斜射陽光受光（樹皮裂紋、葉脈微凹凸）。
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

  uniform sampler2D uDepthMap;
  uniform bool uHasDepthMap;
  uniform float uDepthScale;
  uniform vec3 uDefaultEyePos;

  varying vec2 vUv;
  varying float vSampledDepth;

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
      // 垂掛型：離軸心那條水平線越遠（越往下垂）擺得越多，掛點附近不動
      float w = clamp(abs(d.y) / max(uPlaneHeight, 1e-3), 0.0, 1.0);
      p.x += uSway * pow(w, 1.5) * sin(ph + w * 1.2);
    }

    vec4 worldPos = modelMatrix * vec4(p, 1.0);

    float depthVal = 0.5;
    if (uHasDepthMap) {
      depthVal = texture2D(uDepthMap, vUv).r;
      if (abs(uDepthScale) > 0.0001) {
        // 沿中心相機射線推拉頂點，確保中心視角零變形、側視浮現真實 3D 厚度
        vec3 rayToCenterEye = normalize(uDefaultEyePos - worldPos.xyz);
        worldPos.xyz += rayToCenterEye * ((depthVal - 0.5) * uDepthScale);
      }
    }
    vSampledDepth = depthVal;

    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

export const planeLayerFragmentShader = /* glsl */ `
  uniform sampler2D uMap;          // 已在上傳時預乘 Alpha
  uniform sampler2D uDepthMap;
  uniform bool uHasDepthMap;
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
  uniform float uNightFactor;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform float uSunStrength;
  uniform int uDebugView;          // 0: RGB, 1: depth, 2: normal, 3: alpha

  varying vec2 vUv;
  varying float vSampledDepth;

  ${colorGradeGlsl}

  void main() {
    vec4 tex = texture2D(uMap, vUv);
    float pulse = 1.0 - uAlphaPulse * (0.5 - 0.5 * sin(3.0 * (uTime * uOmega + uPhase)));
    float alpha = tex.a * uOpacity * pulse;
    if (alpha < 0.002) {
      discard;
    }

    if (uDebugView == 1) {
      float d = uHasDepthMap ? texture2D(uDepthMap, vUv).r : 0.5;
      gl_FragColor = vec4(vec3(d) * alpha, alpha);
      return;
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

    vec3 straight = tex.rgb / max(tex.a, 1e-4);
    vec3 lin = swTimeGrade(swSrgbToLinear(straight), uDayTint, uNightTint, uNightFactor);

    // 切線空間法線動態太陽斜射受光（樹皮裂紋、葉脈微立體明暗）
    if (uHasNormalMap && uSunStrength > 0.01) {
      vec3 nTex = texture2D(uNormalMap, vUv).rgb * 2.0 - 1.0;
      vec3 normal = normalize(nTex);
      vec3 sunDir = normalize(uSunDir);
      float ndotl = clamp(dot(normal, sunDir), 0.0, 1.0);
      // 繞過死黑：以 0.72 基底保留環境漫射，向陽面加上溫暖方向性日光與微弱側緣亮邊
      float sunFactor = uSunStrength * (1.0 - uNightFactor * 0.88);
      vec3 sunLin = swSrgbToLinear(uSunColor);
      float relief = mix(0.76, 1.38, ndotl);
      lin *= mix(vec3(1.0), mix(vec3(0.84, 0.90, 0.98), sunLin * 1.25, ndotl) * relief, sunFactor * 0.62);
    }

    if (uHasEmissiveMap && uNightFactor > 0.01) {
      vec3 emissive = swSrgbToLinear(texture2D(uEmissiveMap, vUv).rgb);
      lin += emissive * smoothstep(0.15, 0.85, uNightFactor) * 1.2;
    }

    gl_FragColor = vec4(swLinearToSrgb(lin) * alpha, alpha);
  }
`;

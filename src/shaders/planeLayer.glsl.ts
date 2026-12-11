import { colorGradeGlsl } from './colorGrade.glsl';

/**
 * 平面透明圖層（image_plane）：Nano Banana 3 等工具直接輸出的 RGBA PNG，
 * 每層是一張放在自己深度的平面，沒有執行期深度位移，所以建築邊緣不會被拉扯。
 *
 * 細微動態只作用在這一層本身：漂移（bob）、以軸心擺動（rot）、離掛點越往下越明顯的彎曲（sway）。
 */
export const planeLayerVertexShader = /* glsl */ `
  uniform float uTime;
  uniform float uOmega;      // 2π / period
  uniform float uPhase;
  uniform vec2 uBob;         // 公尺
  uniform float uRot;        // 弧度
  uniform float uSway;       // 公尺
  uniform vec2 uPivot;       // 平面本地座標（公尺）
  uniform float uPlaneDiag;  // 平面對角線長（公尺）
  uniform float uPlaneHeight; // 平面高（公尺）
  uniform vec4 uUvRect;      // 圖片比例與螢幕不同時，置中裁切（xy 縮放、zw 位移）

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
      // 垂掛型：離軸心那條水平線越遠（越往下垂）擺得越多，掛點附近不動
      float w = clamp(abs(d.y) / max(uPlaneHeight, 1e-3), 0.0, 1.0);
      p.x += uSway * pow(w, 1.5) * sin(ph + w * 1.2);
    }

    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  }
`;

export const planeLayerFragmentShader = /* glsl */ `
  uniform sampler2D uMap;          // 已在上傳時預乘 Alpha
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
  uniform int uDebugView;          // 3: alpha

  varying vec2 vUv;

  ${colorGradeGlsl}

  void main() {
    vec4 tex = texture2D(uMap, vUv);
    float pulse = 1.0 - uAlphaPulse * (0.5 - 0.5 * sin(3.0 * (uTime * uOmega + uPhase)));
    float alpha = tex.a * uOpacity * pulse;
    if (alpha < 0.002) {
      discard;
    }

    if (uDebugView == 3) {
      gl_FragColor = vec4(vec3(alpha), 1.0);
      return;
    }

    vec3 straight = tex.rgb / max(tex.a, 1e-4);
    vec3 lin = swTimeGrade(swSrgbToLinear(straight), uDayTint, uNightTint, uNightFactor);

    if (uHasEmissiveMap && uNightFactor > 0.01) {
      vec3 emissive = swSrgbToLinear(texture2D(uEmissiveMap, vUv).rgb);
      lin += emissive * smoothstep(0.15, 0.85, uNightFactor) * 1.2;
    }

    gl_FragColor = vec4(swLinearToSrgb(lin) * alpha, alpha);
  }
`;

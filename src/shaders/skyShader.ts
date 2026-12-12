import * as THREE from 'three';
import { colorGradeGlsl } from './colorGrade.glsl';

/**
 * 24 小時物理大氣漸層天空底層 Shader（renderOrder: 5, depthWrite: false）。
 * 支援：
 * - 日出金橘 / 正午高空湛藍 / 黃昏晚霞 / 深夜墨藍三段大氣散射
 * - 太陽核心與 Mie 前向散射霞光暈
 * - 緩慢飄移的高空細絲捲雲（非塊狀雜訊）
 * - 深夜雙層閃爍星空與微弱銀河帶
 */
export function createSkyBackdropMesh(): THREE.Mesh {
  const geom = new THREE.PlaneGeometry(2, 2);
  const mat = new THREE.ShaderMaterial({
    depthWrite: false,
    depthTest: false,
    uniforms: {
      uZenithColor: { value: new THREE.Color('#1d5ab5') },
      uHorizonColor: { value: new THREE.Color('#c3dff7') },
      uGlowColor: { value: new THREE.Color('#ff9d52') },
      uSunScreenPos: { value: new THREE.Vector2(0.5, 0.72) },
      uSunGlowStrength: { value: 0.35 },
      uNightFactor: { value: 0.0 },
      uGoldenFactor: { value: 0.0 },
      uCloudCover: { value: 0.25 },
      uTime: { value: 0.0 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.9999, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uZenithColor;
      uniform vec3 uHorizonColor;
      uniform vec3 uGlowColor;
      uniform vec2 uSunScreenPos;
      uniform float uSunGlowStrength;
      uniform float uNightFactor;
      uniform float uGoldenFactor;
      uniform float uCloudCover;
      uniform float uTime;

      varying vec2 vUv;

      ${colorGradeGlsl}

      float hash21(vec2 p) {
        p = fract(p * vec2(123.34, 456.21));
        p += dot(p, p + 45.32);
        return fract(p.x * p.y);
      }

      float vnoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        float a = hash21(i);
        float b = hash21(i + vec2(1.0, 0.0));
        float c = hash21(i + vec2(0.0, 1.0));
        float d = hash21(i + vec2(1.0, 1.0));
        return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
      }

      // 輕量 4 層拉長 FBM，模擬真實高空絲狀卷雲（非均勻塊狀）
      float cirrusFbm(vec2 p) {
        float v = 0.0;
        float amp = 0.52;
        mat2 rot = mat2(0.84, 0.54, -0.54, 0.84);
        for (int i = 0; i < 4; i++) {
          v += amp * vnoise(p);
          p = rot * p * 2.08 + vec2(13.1, 7.7);
          amp *= 0.48;
        }
        return v;
      }

      void main() {
        float h = clamp(vUv.y, 0.0, 1.0);

        // 1. 三段大氣漸層（地平線暖／霧帶 → 中天過渡 → 深邃天頂）
        vec3 midSky = mix(uHorizonColor, uZenithColor, 0.46);
        vec3 col = mix(uHorizonColor, midSky, smoothstep(0.08, 0.52, h));
        col = mix(col, uZenithColor, smoothstep(0.45, 0.98, h));

        // 2. 太陽 Mie 散射寬霞光 + 柔和日輪
        vec2 aspectDelta = (vUv - uSunScreenPos) * vec2(1.777, 1.0);
        float sunDist = length(aspectDelta);
        float wideGlow = exp(-sunDist * 2.1) * uSunGlowStrength * 0.72;
        float tightGlow = exp(-sunDist * 7.5) * uSunGlowStrength * 0.65;
        float sunDisc = smoothstep(0.045, 0.012, sunDist) * (1.0 - uNightFactor * 0.95) * (1.0 - uCloudCover * 0.5);
        col += uGlowColor * (wideGlow + tightGlow) * (1.0 - uCloudCover * 0.35);
        col += mix(vec3(1.0, 0.97, 0.88), uGlowColor * 1.4, uGoldenFactor) * sunDisc * 0.85;

        // 晨昏地平線水平金霞帶
        float horizonBand = exp(-pow((h - 0.56) * 5.2, 2.0)) * uGoldenFactor;
        col += uGlowColor * horizonBand * 0.32;

        // 3. 高空細絲捲雲（僅出現在畫面中上部山脊以上，隨時間極慢飄移）
        float skyMask = smoothstep(0.36, 0.72, h);
        vec2 cloudUv = vec2(vUv.x * 2.4 + uTime * 0.0028, vUv.y * 5.8 - uTime * 0.0006);
        float c1 = cirrusFbm(cloudUv);
        float c2 = cirrusFbm(cloudUv * 1.9 + vec2(4.2, -2.1));
        float cloudDensity = smoothstep(0.48 - uCloudCover * 0.14, 0.86, c1 * 0.68 + c2 * 0.32) * skyMask;
        vec3 dayCloudCol = mix(vec3(0.92, 0.95, 0.99), vec3(1.0, 0.68, 0.44), uGoldenFactor * 0.88);
        vec3 nightCloudCol = vec3(0.08, 0.12, 0.21);
        vec3 cloudCol = mix(dayCloudCol, nightCloudCol, uNightFactor);
        // 靠太陽側的雲緣略帶金亮邊
        cloudCol += uGlowColor * exp(-sunDist * 3.0) * (0.28 + uGoldenFactor * 0.45) * (1.0 - uNightFactor);
        col = mix(col, cloudCol, cloudDensity * (0.42 + uCloudCover * 0.28));

        // 4. 深夜雙層星空 + 淡銀河光帶
        float starVis = smoothstep(0.38, 0.88, uNightFactor) * (1.0 - cloudDensity * 0.75);
        if (starVis > 0.01 && h > 0.38) {
          // 柔和銀河斜帶
          float mwDist = abs((vUv.y - 0.62) - (vUv.x - 0.5) * 0.45);
          float mw = exp(-mwDist * 7.5) * (0.4 + 0.6 * vnoise(vUv * 18.0)) * starVis * 0.07;
          col += vec3(0.35, 0.48, 0.72) * mw;

          // 密星層
          vec2 grid1 = floor(vUv * vec2(320.0, 180.0));
          float r1 = hash21(grid1);
          float tw1 = 0.68 + 0.32 * sin(uTime * (1.4 + r1 * 3.6) + r1 * 41.0);
          float star1 = smoothstep(0.9945, 0.9992, r1) * starVis * tw1 * 0.85;

          // 亮星層（略帶暖藍星色）
          vec2 grid2 = floor(vUv * vec2(150.0, 85.0) + 19.3);
          float r2 = hash21(grid2);
          float tw2 = 0.78 + 0.22 * sin(uTime * (0.9 + r2 * 2.5) + r2 * 17.0);
          float star2 = smoothstep(0.9968, 0.9996, r2) * starVis * tw2 * 1.15;
          vec3 starTint = mix(vec3(0.80, 0.90, 1.0), vec3(1.0, 0.94, 0.82), fract(r2 * 73.1));

          col += vec3(0.85, 0.92, 1.0) * star1 + starTint * star2;
        }

        // uniform 色碼是線性值，轉回 sRGB 再輸出
        gl_FragColor = vec4(swLinearToSrgb(col), 1.0);
      }
    `,
  });

  const mesh = new THREE.Mesh(geom, mat);
  mesh.name = 'SkyBackdrop';
  mesh.frustumCulled = false;
  mesh.renderOrder = 5;
  return mesh;
}

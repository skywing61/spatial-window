import * as THREE from 'three';
import { colorGradeGlsl } from './colorGrade.glsl';

/**
 * 24 小時物理大氣漸層天空 3D 平面（renderOrder: 5, depthWrite: false）。
 * 放置於與最遠層 L1 相同深度（緊貼 L1 後方 0.05m），確保太陽、雲層、星空
 * 與遠山山脊在任意視角下 100% 鎖死同步、絕不相對滑移。
 */
export function createSkyBackdropMesh(width: number, height: number, zPos: number): THREE.Mesh {
  const geom = new THREE.PlaneGeometry(width, height, 1, 1);
  const mat = new THREE.ShaderMaterial({
    depthWrite: false,
    depthTest: true,
    uniforms: {
      uZenithColor: { value: new THREE.Color('#3f7cc0') },
      uHorizonColor: { value: new THREE.Color('#d4e7f7') },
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
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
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

      // 輕量 4 層拉長 FBM，模擬真實高空絲狀卷雲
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

      // 單層真實圓形星野（每格隨機偏移＋徑向光暈衰減，絕無方塊像素感）
      vec3 starLayer(vec2 uv, vec2 scale, float threshold, float sizePow, float timeOffset) {
        vec2 st = uv * scale;
        vec2 id = floor(st);
        vec2 f = fract(st) - 0.5;
        float rnd = hash21(id + timeOffset);
        if (rnd < threshold) return vec3(0.0);
        // 隨機微偏移，避免星點排成規則網格
        vec2 jitter = (vec2(hash21(id + 17.1), hash21(id + 53.7)) - 0.5) * 0.62;
        vec2 d = f - jitter;
        float dist2 = dot(d, d);
        float core = exp(-dist2 * sizePow);
        float halo = exp(-dist2 * (sizePow * 0.14)) * 0.22;
        float twinkle = 0.72 + 0.28 * sin(uTime * (1.2 + fract(rnd * 19.3) * 3.2) + rnd * 62.8);
        float mag = smoothstep(threshold, 1.0, rnd);
        vec3 tint = mix(vec3(0.76, 0.88, 1.0), vec3(1.0, 0.93, 0.80), fract(rnd * 91.7));
        return tint * (core + halo) * mag * twinkle;
      }

      void main() {
        float h = clamp(vUv.y, 0.0, 1.0);

        // 1. 三段大氣漸層：山脊高度 (h <= 0.58) 保持柔和地平線霧氣色，往上再平順過渡至清澈天頂
        vec3 midSky = mix(uHorizonColor, uZenithColor, 0.36);
        vec3 col = mix(uHorizonColor, midSky, smoothstep(0.46, 0.74, h));
        col = mix(col, uZenithColor, smoothstep(0.68, 1.0, h));

        // 2. 太陽 Mie 散射柔和光暈（無硬邊白球）
        vec2 aspectDelta = (vUv - uSunScreenPos) * vec2(1.777, 1.0);
        float sunDist = length(aspectDelta);
        float wideGlow = exp(-sunDist * 2.1) * uSunGlowStrength * 0.65;
        float tightGlow = exp(-sunDist * 6.0) * uSunGlowStrength * 0.35;
        float softCore = exp(-sunDist * 16.0) * (1.0 - uNightFactor * 0.95) * (0.25 + uGoldenFactor * 0.45);
        col += uGlowColor * (wideGlow + tightGlow) * (1.0 - uCloudCover * 0.35);
        col += mix(vec3(1.0, 0.98, 0.92), uGlowColor * 1.2, uGoldenFactor) * softCore;

        // 晨昏地平線水平金霞帶
        float horizonBand = exp(-pow((h - 0.56) * 4.5, 2.0)) * uGoldenFactor;
        col += uGlowColor * horizonBand * 0.34;

        // 3. 輕薄高空細絲捲雲（僅在較高空出現，不干擾山脊線過渡）
        float skyMask = smoothstep(0.56, 0.82, h);
        vec2 cloudUv = vec2(vUv.x * 3.1 + uTime * 0.0022, vUv.y * 4.4 - uTime * 0.0004);
        float c1 = cirrusFbm(cloudUv);
        float c2 = cirrusFbm(cloudUv * 2.1 + vec2(4.2, -2.1));
        float cloudDensity = smoothstep(0.54 - uCloudCover * 0.12, 0.88, c1 * 0.65 + c2 * 0.35) * skyMask;
        vec3 dayCloudCol = mix(vec3(0.95, 0.97, 1.0), vec3(1.0, 0.72, 0.50), uGoldenFactor * 0.88);
        vec3 nightCloudCol = vec3(0.09, 0.14, 0.23);
        vec3 cloudCol = mix(dayCloudCol, nightCloudCol, uNightFactor);
        cloudCol += uGlowColor * exp(-sunDist * 3.0) * (0.22 + uGoldenFactor * 0.40) * (1.0 - uNightFactor);
        col = mix(col, cloudCol, cloudDensity * (0.28 + uCloudCover * 0.22));

        // 4. 深夜雙層真實圓形星空 + 淡銀河光帶
        float starVis = smoothstep(0.38, 0.88, uNightFactor) * (1.0 - cloudDensity * 0.75);
        if (starVis > 0.01 && h > 0.40) {
          float horizonFade = smoothstep(0.42, 0.62, h);
          // 柔和銀河斜帶
          float mwDist = abs((vUv.y - 0.68) - (vUv.x - 0.5) * 0.42);
          float mw = exp(-mwDist * 6.8) * (0.45 + 0.55 * vnoise(vUv * 16.0)) * starVis * horizonFade * 0.065;
          col += vec3(0.32, 0.46, 0.72) * mw;

          // 微星層（細密針尖星點）與亮星層（略帶柔和光暈）
          vec3 fineStars = starLayer(vUv, vec2(170.0, 96.0), 0.945, 95.0, 3.1) * 0.72;
          vec3 brightStars = starLayer(vUv, vec2(78.0, 44.0), 0.968, 115.0, 29.7) * 1.15;
          col += (fineStars + brightStars) * starVis * horizonFade;
        }

        gl_FragColor = vec4(swLinearToSrgb(col), 1.0);
      }
    `,
  });

  const mesh = new THREE.Mesh(geom, mat);
  mesh.name = 'SkyBackdrop';
  mesh.position.set(0, 0, zPos);
  mesh.frustumCulled = false;
  mesh.renderOrder = 5;
  return mesh;
}

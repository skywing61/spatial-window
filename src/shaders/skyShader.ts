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
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
      }

      vec2 hash22(vec2 p) {
        return fract(sin(vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)))) * 43758.5453123);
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

      // 單層真實針尖圓形星野（嚴格限制於格子安全半徑內平滑歸零，數學上 100% 零切邊）
      vec3 starLayer(vec2 uv, vec2 scale, float threshold, float sizePow, float timeOffset) {
        vec2 st = uv * scale;
        vec2 id = floor(st);
        vec2 f = fract(st) - 0.5;
        float rnd = hash21(id + timeOffset);
        if (rnd < threshold) return vec3(0.0);
        // 偏移限制於 ±0.20，確保距離格子邊緣 (±0.5) 至少留有 0.30 安全餘裕
        vec2 jitter = (hash22(id + timeOffset * 3.7) - 0.5) * 0.40;
        vec2 d = f - jitter;
        float dist = length(d);
        // 在 r = 0.27 處強制歸零（< 0.30 安全半徑），徹底杜絕任何格子切邊
        float cellMask = smoothstep(0.27, 0.04, dist);
        if (cellMask <= 0.0) return vec3(0.0);
        float dist2 = dist * dist;
        float core = exp(-dist2 * sizePow);
        float halo = exp(-dist2 * (sizePow * 0.24)) * 0.14;
        float twinkle = 0.75 + 0.25 * sin(uTime * (1.2 + fract(rnd * 19.3) * 3.0) + rnd * 62.8);
        float mag = pow(smoothstep(threshold, 1.0, rnd), 1.35);
        vec3 tint = mix(vec3(0.76, 0.88, 1.0), vec3(1.0, 0.93, 0.80), fract(rnd * 91.7));
        return tint * (core + halo) * cellMask * mag * twinkle;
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

        // 3. 輕薄高空細絲捲雲（深夜淡出，確保夜空純淨無暗部色塊）
        float skyMask = smoothstep(0.56, 0.82, h);
        vec2 cloudUv = vec2(vUv.x * 3.1 + uTime * 0.0022, vUv.y * 4.4 - uTime * 0.0004);
        float c1 = cirrusFbm(cloudUv);
        float c2 = cirrusFbm(cloudUv * 2.1 + vec2(4.2, -2.1));
        float cloudDensity = smoothstep(0.54 - uCloudCover * 0.12, 0.88, c1 * 0.65 + c2 * 0.35) * skyMask * (1.0 - uNightFactor * 0.92);
        vec3 dayCloudCol = mix(vec3(0.95, 0.97, 1.0), vec3(1.0, 0.72, 0.50), uGoldenFactor * 0.88);
        vec3 nightCloudCol = vec3(0.09, 0.14, 0.23);
        vec3 cloudCol = mix(dayCloudCol, nightCloudCol, uNightFactor);
        cloudCol += uGlowColor * exp(-sunDist * 3.0) * (0.22 + uGoldenFactor * 0.40) * (1.0 - uNightFactor);
        col = mix(col, cloudCol, cloudDensity * (0.28 + uCloudCover * 0.22));

        // 4. 深夜雙層真實圓形星空 + 中央偏左柔和明月與大氣月暈
        float starVis = smoothstep(0.38, 0.88, uNightFactor) * (1.0 - cloudDensity * 0.75);
        if (starVis > 0.01 && h > 0.40) {
          float horizonFade = smoothstep(0.42, 0.62, h);
          // 微星層（細密針尖星點）與亮星層（清透小亮星，零切邊）
          vec3 fineStars = starLayer(vUv, vec2(260.0, 146.0), 0.955, 360.0, 3.1) * 0.68;
          vec3 brightStars = starLayer(vUv, vec2(140.0, 79.0), 0.978, 420.0, 29.7) * 1.05;
          col += (fineStars + brightStars) * starVis * horizonFade;

          // 柔和明月固定於中央偏左山谷上空 (0.42, 0.74)，帶自然銀藍大氣月暈
          vec2 moonDelta = (vUv - vec2(0.42, 0.74)) * vec2(1.777, 1.0);
          float moonDist = length(moonDelta);
          float moonDisc = smoothstep(0.022, 0.017, moonDist);
          float moonHaloTight = exp(-moonDist * 16.0) * 0.22;
          float moonHaloWide = exp(-moonDist * 4.5) * 0.09;
          float moonVis = smoothstep(0.45, 0.90, uNightFactor);
          col += vec3(0.86, 0.92, 1.0) * moonDisc * 0.92 * moonVis;
          col += vec3(0.45, 0.60, 0.88) * (moonHaloTight + moonHaloWide) * moonVis;
        }

        // 極微弱 8-bit 抖動（Dithering），徹底消除深色夜空漸層色帶
        float dither = (hash21(gl_FragCoord.xy) - 0.5) / 255.0;
        gl_FragColor = vec4(clamp(swLinearToSrgb(col) + dither, 0.0, 1.0), 1.0);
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

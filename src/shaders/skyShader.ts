import * as THREE from 'three';
import { colorGradeGlsl } from './colorGrade.glsl';

/**
 * 24 小時物理大氣漸層天空 3D 平面（renderOrder: 5, depthWrite: false）。
 * - 與 L1 遠山鎖死同深度平面（零相對滑移）
 * - 純解析 C∞ 平滑高空薄雲（徹底無格線／無方形區塊）
 * - 太陽與月亮依時間自然東升西落平滑弧線（正午／午夜皆聚焦中央偏左山谷上空）
 * - 圓形針尖繁星 + 1/255 抖動零色帶
 */
export function createSkyBackdropMesh(width: number, height: number, zPos: number): THREE.Mesh {
  const geom = new THREE.PlaneGeometry(width, height, 1, 1);
  const mat = new THREE.ShaderMaterial({
    depthWrite: false,
    depthTest: true,
    uniforms: {
      uZenithColor: { value: new THREE.Color('#4b84c4') },
      uHorizonColor: { value: new THREE.Color('#dfeaf2') },
      uGlowColor: { value: new THREE.Color('#ff9d52') },
      uSunScreenPos: { value: new THREE.Vector2(0.42, 0.76) },
      uMoonScreenPos: { value: new THREE.Vector2(0.42, 0.76) },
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
      uniform vec2 uMoonScreenPos;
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

      // 純解析無網格平滑薄雲場（C∞ 連續三角波疊加，數學上絕無任何方形或旋轉區塊接縫）
      float smoothCirrus(vec2 uv, float t) {
        vec2 p = vec2(uv.x * 6.5 + t * 0.015, uv.y * 12.0 - t * 0.003);
        float w1 = sin(p.x * 1.1 + sin(p.y * 0.85) * 1.4) * cos(p.y * 0.75 + cos(p.x * 0.6) * 0.9);
        float w2 = sin(p.x * 2.3 - p.y * 0.9 + 1.7) * cos(p.y * 1.6 + p.x * 0.7);
        float w3 = sin(p.x * 4.1 + p.y * 1.8 - 0.8) * 0.5;
        return 0.5 + 0.28 * w1 + 0.14 * w2 + 0.08 * w3;
      }

      // 單層真實針尖圓形星野（嚴格限制於格子安全半徑內平滑歸零，100% 零切邊）
      vec3 starLayer(vec2 uv, vec2 scale, float threshold, float sizePow, float timeOffset) {
        vec2 st = uv * scale;
        vec2 id = floor(st);
        vec2 f = fract(st) - 0.5;
        float rnd = hash21(id + timeOffset);
        if (rnd < threshold) return vec3(0.0);
        vec2 jitter = (hash22(id + timeOffset * 3.7) - 0.5) * 0.40;
        vec2 d = f - jitter;
        float dist = length(d);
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

        // 1. 三段大氣漸層
        vec3 midSky = mix(uHorizonColor, uZenithColor, 0.36);
        vec3 col = mix(uHorizonColor, midSky, smoothstep(0.46, 0.74, h));
        col = mix(col, uZenithColor, smoothstep(0.68, 1.0, h));

        // 2. 太陽本體（真實 0.5° 視角小日輪 r≈0.0085）＋ 緊緻日冕 ＋ 柔和 Mie 霞光
        vec2 aspectDelta = (vUv - uSunScreenPos) * vec2(1.777, 1.0);
        float sunDist = length(aspectDelta);
        float sunVis = (1.0 - smoothstep(0.65, 0.96, uNightFactor)) * smoothstep(0.515, 0.585, uSunScreenPos.y);
        float wideGlow = exp(-sunDist * 2.6) * uSunGlowStrength * 0.56;
        float tightGlow = exp(-sunDist * 11.0) * uSunGlowStrength * 0.34;
        float corona = exp(-sunDist * 34.0) * (0.48 + uGoldenFactor * 0.42) * sunVis;
        float sunDisc = smoothstep(0.0105, 0.0068, sunDist) * (1.0 - uCloudCover * 0.45) * sunVis;
        col += uGlowColor * (wideGlow + tightGlow) * (1.0 - uCloudCover * 0.35);
        col += mix(vec3(1.0, 0.97, 0.88), uGlowColor * 1.28, uGoldenFactor) * (corona + sunDisc * 1.35);

        // 晨昏地平線水平金霞帶
        float horizonBand = exp(-pow((h - 0.56) * 4.5, 2.0)) * uGoldenFactor;
        col += uGlowColor * horizonBand * 0.34;

        // 3. 純解析平滑高空薄雲（零方塊網格，深夜淡出保持純淨夜空）
        float skyMask = smoothstep(0.58, 0.84, h);
        float cVal = smoothCirrus(vUv, uTime);
        float cloudDensity = smoothstep(0.56 - uCloudCover * 0.10, 0.88, cVal) * skyMask * (1.0 - uNightFactor * 0.92);
        vec3 dayCloudCol = mix(vec3(0.95, 0.97, 1.0), vec3(1.0, 0.72, 0.50), uGoldenFactor * 0.88);
        vec3 cloudCol = dayCloudCol + uGlowColor * exp(-sunDist * 3.0) * (0.22 + uGoldenFactor * 0.40) * (1.0 - uNightFactor);
        col = mix(col, cloudCol, cloudDensity * (0.24 + uCloudCover * 0.18));

        // 4. 深夜雙層真實圓形星空 + 隨時間移動的柔和明月與大氣月暈
        float starVis = smoothstep(0.38, 0.88, uNightFactor) * (1.0 - cloudDensity * 0.75);
        if (starVis > 0.01 && h > 0.40) {
          float horizonFade = smoothstep(0.42, 0.62, h);
          vec3 fineStars = starLayer(vUv, vec2(260.0, 146.0), 0.955, 360.0, 3.1) * 0.68;
          vec3 brightStars = starLayer(vUv, vec2(140.0, 79.0), 0.978, 420.0, 29.7) * 1.05;
          col += (fineStars + brightStars) * starVis * horizonFade;

          // 月亮隨 uMoonScreenPos 在中央偏左山谷上空自然東升西落（與太陽相同 0.5° 天體比例 r≈0.0092）
          vec2 moonDelta = (vUv - uMoonScreenPos) * vec2(1.777, 1.0);
          float moonDist = length(moonDelta);
          float moonDisc = smoothstep(0.0110, 0.0078, moonDist);
          float moonHaloTight = exp(-moonDist * 26.0) * 0.24;
          float moonHaloWide = exp(-moonDist * 6.0) * 0.075;
          float moonVis = smoothstep(0.45, 0.90, uNightFactor) * smoothstep(0.515, 0.585, uMoonScreenPos.y);
          col += vec3(0.90, 0.94, 1.0) * moonDisc * 1.02 * moonVis;
          col += vec3(0.48, 0.64, 0.92) * (moonHaloTight + moonHaloWide) * moonVis;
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

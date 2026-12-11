import * as THREE from 'three';
import { colorGradeGlsl } from './colorGrade.glsl';

/**
 * 24 小時程序化漸層天空底層 Shader（renderOrder: 5, depthWrite: false）。
 * 依太陽仰角與相對方位角在日出 / 正午 / 黃昏 / 星空之間無縫過渡。
 */
export function createSkyBackdropMesh(): THREE.Mesh {
  const geom = new THREE.PlaneGeometry(2, 2);
  const mat = new THREE.ShaderMaterial({
    depthWrite: false,
    depthTest: false,
    uniforms: {
      uZenithColor: { value: new THREE.Color('#2c6bb8') },
      uHorizonColor: { value: new THREE.Color('#bdd9f2') },
      uGlowColor: { value: new THREE.Color('#ffaa64') },
      uSunScreenPos: { value: new THREE.Vector2(0.5, 0.72) },
      uSunGlowStrength: { value: 0.25 },
      uNightFactor: { value: 0.0 },
      uCloudCover: { value: 0.35 },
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
      uniform float uCloudCover;
      uniform float uTime;

      varying vec2 vUv;

      ${colorGradeGlsl}

      float hash21(vec2 p) {
        p = fract(p * vec2(123.34, 456.21));
        p += dot(p, p + 45.32);
        return fract(p.x * p.y);
      }

      void main() {
        float h = clamp(vUv.y, 0.0, 1.0);
        vec3 col = mix(uHorizonColor, uZenithColor, pow(h, 0.68));

        // 日出 / 黃昏太陽霞光暈
        vec2 aspectDelta = (vUv - uSunScreenPos) * vec2(1.777, 1.0);
        float sunDist = length(aspectDelta);
        float glow = exp(-sunDist * 3.2) * uSunGlowStrength * (1.0 - uCloudCover * 0.55);
        col += uGlowColor * glow;

        // 陰雲覆蓋時柔化天空飽和度
        float luma = dot(col, vec3(0.299, 0.587, 0.114));
        col = mix(col, vec3(luma) * vec3(0.96, 0.98, 1.02), uCloudCover * 0.42);

        // 深夜星空（隨雲量遮蔽）
        float starVis = smoothstep(0.45, 0.92, uNightFactor) * (1.0 - uCloudCover * 0.85);
        if (starVis > 0.01 && h > 0.32) {
          vec2 grid = floor(vUv * vec2(260.0, 145.0));
          float rnd = hash21(grid);
          float twinkle = 0.7 + 0.3 * sin(uTime * (1.5 + rnd * 4.0) + rnd * 31.4);
          float star = smoothstep(0.996, 0.9994, rnd) * starVis * twinkle;
          col += vec3(0.86, 0.93, 1.0) * star * 0.85;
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

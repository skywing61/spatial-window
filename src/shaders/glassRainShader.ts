import * as THREE from 'three';

/**
 * 零視差平面（Z = -0.01）玻璃雨滴折射與滑落 Shader。
 * 依規格書設定 PlaneGeometry(1, 1)、depthWrite: false、renderOrder: 35。
 */
export function createGlassRainMesh(
  screenWidth: number,
  screenHeight: number,
  zBase = -0.01,
  renderOrder = 35,
): THREE.Mesh {
  const geom = new THREE.PlaneGeometry(1, 1);
  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    uniforms: {
      uTime: { value: 0.0 },
      uRainIntensity: { value: 0.0 },
      uWindX: { value: 0.0 },
      uAspect: { value: screenWidth / screenHeight },
      uTintColor: { value: new THREE.Color('#c8dff5') },
      uNightFactor: { value: 0.0 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uRainIntensity;
      uniform float uWindX;
      uniform float uAspect;
      uniform vec3 uTintColor;
      uniform float uNightFactor;

      varying vec2 vUv;

      float N21(vec2 p) {
        p = fract(p * vec2(123.34, 345.45));
        p += dot(p, p + 34.345);
        return fract(p.x * p.y);
      }

      // 單層滑落水珠與尾跡（回傳 vec3(normal.x, normal.y, mask)）
      vec3 rainLayer(vec2 uv, float t, float scale) {
        vec2 aspect = vec2(2.0, 1.0);
        vec2 st = uv * scale * aspect;
        st.y += t * 0.22;

        vec2 gv = fract(st) - 0.5;
        vec2 id = floor(st);
        float n = N21(id);
        t += n * 6.2831;

        float w = uv.y * 8.0;
        float x = (n - 0.5) * 0.72;
        x += (0.36 - abs(x)) * sin(3.0 * w) * pow(sin(w), 6.0) * 0.42;
        float y = -sin(t + sin(t + sin(t) * 0.5)) * 0.42;
        y -= (gv.x - x) * (gv.x - x);

        // 主水珠
        vec2 dropPos = (gv - vec2(x, y)) / aspect;
        float drop = smoothstep(0.055, 0.022, length(dropPos));

        // 滑落尾跡微水珠
        vec2 trailPos = (gv - vec2(x, t * 0.22)) / aspect;
        trailPos.y = (fract(trailPos.y * 8.0) - 0.5) / 8.0;
        float trail = smoothstep(0.028, 0.008, length(trailPos));
        float fogTrail = smoothstep(-0.05, 0.05, dropPos.y);
        fogTrail *= smoothstep(0.48, y, gv.y);
        trail *= fogTrail;

        float mask = clamp(drop + trail * 0.65, 0.0, 1.0);
        vec2 normal = dropPos * drop * 16.0 + trailPos * trail * 8.0;
        return vec3(normal, mask);
      }

      // 靜態附著微水珠
      float staticDrops(vec2 uv, float t) {
        vec2 st = uv * 34.0;
        vec2 id = floor(st);
        vec2 gv = fract(st) - 0.5;
        float n = N21(id);
        float fade = fract(t * 0.045 + n);
        fade = smoothstep(0.0, 0.15, fade) * smoothstep(1.0, 0.35, fade);
        vec2 offs = vec2(fract(n * 31.7) - 0.5, fract(n * 73.1) - 0.5) * 0.6;
        float d = length(gv - offs);
        return smoothstep(0.16, 0.06, d) * fade * step(0.45, n);
      }

      void main() {
        if (uRainIntensity <= 0.005) discard;

        vec2 uv = vUv;
        uv.x *= uAspect;
        // 受微風輕微斜向影響
        uv.x -= (1.0 - vUv.y) * uWindX * 0.08;

        float t = uTime * (0.85 + uRainIntensity * 0.55);
        vec3 l1 = rainLayer(uv, t, 4.5);
        vec3 l2 = rainLayer(uv * 1.35 + vec2(3.1, 1.7), t * 1.18, 6.2);
        float sd = staticDrops(uv, uTime) * 0.55;

        float mask = clamp((l1.z + l2.z * 0.75 + sd) * uRainIntensity, 0.0, 1.0);
        if (mask < 0.02) discard;

        vec2 nrm = l1.xy + l2.xy * 0.7;
        // 水珠底部亮邊高光 + 頂部微暗折射感
        float spec = clamp(dot(normalize(vec3(nrm, 0.35)), normalize(vec3(0.35, 0.65, 0.65))), 0.0, 1.0);
        float rim = smoothstep(0.25, 0.95, length(nrm)) * 0.55;

        vec3 highlight = mix(vec3(0.88, 0.94, 1.0), vec3(0.95, 0.85, 0.65), uNightFactor * 0.65);
        vec3 dropColor = mix(uTintColor * 0.55, highlight, pow(spec, 3.0) + rim);

        float alpha = mask * (0.28 + pow(spec, 2.0) * 0.42 + rim * 0.22);
        gl_FragColor = vec4(dropColor, clamp(alpha, 0.0, 0.78));
      }
    `,
  });

  const mesh = new THREE.Mesh(geom, mat);
  mesh.name = 'GlassRainLayer';
  mesh.scale.set(screenWidth, screenHeight, 1);
  mesh.position.set(0, 0, zBase);
  mesh.renderOrder = renderOrder;
  mesh.visible = false;
  return mesh;
}

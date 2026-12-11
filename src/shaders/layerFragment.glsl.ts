/**
 * 混合圖層 Fragment Shader：
 * - 支援 opaque / image_rgba / video_packed_2in1 / video_packed_3in1 解包
 * - YUV420p Alpha 收邊：smoothstep(0.08, 0.92, alpha)
 * - 靜態 normal_map 或 3合1 右下角 Depth 4點 Sobel 梯度即時法線
 * - 動態太陽打光 + 夜間自發光 emissive_map + 層級深度霧氣 Depth Fog
 */
export const layerFragmentShader = /* glsl */ `
  uniform sampler2D uMainMap;
  uniform sampler2D uDepthMap;
  uniform sampler2D uNormalMap;
  uniform sampler2D uEmissiveMap;

  uniform int uPackMode;       // 0: opaque, 1: rgba, 2: 2in1, 3: 3in1
  uniform bool uHasNormalMap;
  uniform bool uHasEmissiveMap;
  uniform vec2 uMainTexelSize; // 1.0 / vec2(texWidth, texHeight)
  uniform float uSobelStrength;

  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform vec3 uAmbientColor;
  uniform float uNightFactor;

  uniform vec3 uFogColor;
  uniform float uFogAmount;
  uniform float uLayerOpacity;

  uniform int uDebugView; // 0: normal, 1: depth, 2: normal map, 3: alpha

  varying vec2 vUv;
  varying float vSampledDepth;

  vec2 clampSubUv(vec2 uv) {
    return clamp(uv, 0.003, 0.997);
  }

  vec2 packedRgbUv(vec2 uv) {
    vec2 c = clampSubUv(uv);
    return vec2(c.x, c.y * 0.5 + 0.5);
  }

  vec2 packed2in1AlphaUv(vec2 uv) {
    vec2 c = clampSubUv(uv);
    return vec2(c.x, c.y * 0.5);
  }

  vec2 packed3in1AlphaUv(vec2 uv) {
    vec2 c = clampSubUv(uv);
    return vec2(c.x * 0.5, c.y * 0.5);
  }

  vec2 packed3in1DepthUv(vec2 uv) {
    vec2 c = clampSubUv(uv);
    return vec2(c.x * 0.5 + 0.5, c.y * 0.5);
  }

  float sample3in1DepthClamped(vec2 uv) {
    vec2 p = clamp(uv, vec2(0.502, 0.002), vec2(0.998, 0.498));
    return texture2D(uMainMap, p).r;
  }

  void main() {
    vec3 albedo = vec3(0.0);
    float alpha = 1.0;
    float depthVal = vSampledDepth;

    if (uPackMode == 0) {
      // L1 video_opaque
      albedo = texture2D(uMainMap, vUv).rgb;
      alpha = uLayerOpacity;
    } else if (uPackMode == 1) {
      // L2 image_rgba
      vec4 tex = texture2D(uMainMap, vUv);
      albedo = tex.rgb;
      alpha = tex.a * uLayerOpacity;
      depthVal = texture2D(uDepthMap, vUv).r;
    } else if (uPackMode == 2) {
      // 2合1 Packed MP4：上半 RGB、下半 Alpha
      albedo = texture2D(uMainMap, packedRgbUv(vUv)).rgb;
      float rawA = texture2D(uMainMap, packed2in1AlphaUv(vUv)).r;
      alpha = smoothstep(0.08, 0.92, rawA) * uLayerOpacity;
      depthVal = texture2D(uDepthMap, vUv).r;
    } else {
      // 3合1 Packed MP4：上半 RGB、左下 Alpha、右下 Depth
      albedo = texture2D(uMainMap, packedRgbUv(vUv)).rgb;
      float rawA = texture2D(uMainMap, packed3in1AlphaUv(vUv)).r;
      alpha = smoothstep(0.08, 0.92, rawA) * uLayerOpacity;
      depthVal = sample3in1DepthClamped(packed3in1DepthUv(vUv));
    }

    if (alpha < 0.01) {
      discard;
    }

    // 法線計算
    vec3 normal = vec3(0.0, 0.0, 1.0);
    if (uHasNormalMap) {
      vec3 nTex = texture2D(uNormalMap, vUv).rgb * 2.0 - 1.0;
      normal = normalize(nTex);
    } else if (uPackMode == 3) {
      // 4 點 Sobel 梯度即時推導法線
      vec2 dUv = packed3in1DepthUv(vUv);
      vec2 stepUv = uMainTexelSize * 2.0;
      float dL = sample3in1DepthClamped(dUv + vec2(-stepUv.x, 0.0));
      float dR = sample3in1DepthClamped(dUv + vec2( stepUv.x, 0.0));
      float dD = sample3in1DepthClamped(dUv + vec2(0.0, -stepUv.y));
      float dU = sample3in1DepthClamped(dUv + vec2(0.0,  stepUv.y));
      float dx = (dL - dR) * uSobelStrength;
      float dy = (dD - dU) * uSobelStrength;
      normal = normalize(vec3(dx, dy, 1.0));
    }

    // Debug 可視化檢驗模式
    if (uDebugView == 1) {
      gl_FragColor = vec4(vec3(depthVal), alpha);
      return;
    } else if (uDebugView == 2) {
      gl_FragColor = vec4(normal * 0.5 + 0.5, alpha);
      return;
    } else if (uDebugView == 3) {
      gl_FragColor = vec4(vec3(alpha), 1.0);
      return;
    }

    // 動態受光計算
    vec3 litColor = albedo;
    if (uPackMode != 0) {
      vec3 sunDir = normalize(uSunDir);
      float ndotl = clamp(dot(normal, sunDir), 0.0, 1.0);
      // 夜間平滑壓暗環境漫射，避免夜景過亮
      vec3 dayLight = uAmbientColor + uSunColor * (ndotl * 0.75);
      vec3 nightLight = vec3(0.16, 0.21, 0.30) + uSunColor * (ndotl * 0.12);
      vec3 lighting = mix(dayLight, nightLight, uNightFactor);
      litColor = albedo * lighting;
    } else {
      // L1 遠景雲海隨晝夜調色
      vec3 skyTint = mix(vec3(1.0, 0.99, 0.97), vec3(0.14, 0.19, 0.30), uNightFactor);
      litColor = albedo * skyTint;
    }

    // 夜間自發光（建築窗戶、路燈、地標燈帶）
    if (uHasEmissiveMap && uNightFactor > 0.01) {
      vec3 emissive = texture2D(uEmissiveMap, vUv).rgb;
      litColor += emissive * smoothstep(0.15, 0.85, uNightFactor) * 1.35;
    }

    // 層級深度霧氣（Depth Fog）
    litColor = mix(litColor, uFogColor, clamp(uFogAmount, 0.0, 0.85));

    gl_FragColor = vec4(litColor, alpha);
  }
`;

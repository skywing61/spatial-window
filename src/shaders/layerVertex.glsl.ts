/**
 * 射線對齊頂點位移 Vertex Shader（Ray-Aligned Vertex Displacement）。
 * 沿中心相機射線方向推拉頂點，確保中心視角零變形、側視浮現真實曲面厚度。
 */
export const layerVertexShader = /* glsl */ `
  uniform sampler2D uMainMap;
  uniform sampler2D uDepthMap;
  uniform int uDepthMode; // 0: none, 1: static uDepthMap, 2: 3-in-1 bottom-right depth
  uniform float uDepthScale;
  uniform vec3 uDefaultEyePos;

  varying vec2 vUv;
  varying float vSampledDepth;

  vec2 getPackedDepthUv(vec2 uv) {
    // 3合1 右下角區域：u in [0.5, 1.0], v in [0.0, 0.5]
    vec2 sub = clamp(uv, 0.002, 0.998);
    return vec2(sub.x * 0.5 + 0.5, sub.y * 0.5);
  }

  void main() {
    vUv = uv;

    float d = 0.5;
    if (uDepthMode == 1) {
      d = texture2D(uDepthMap, uv).r;
    } else if (uDepthMode == 2) {
      d = texture2D(uMainMap, getPackedDepthUv(uv)).r;
    }
    vSampledDepth = d;

    vec4 worldPos = modelMatrix * vec4(position, 1.0);

    // 必須沿中心相機射線方向推拉頂點，不可直接加減 position.z
    if (uDepthMode != 0 && abs(uDepthScale) > 0.0001) {
      vec3 rayToCenterEye = normalize(uDefaultEyePos - worldPos.xyz);
      float offset = (d - 0.5) * uDepthScale;
      worldPos.xyz += rayToCenterEye * offset;
    }

    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

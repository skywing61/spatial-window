/**
 * 共用的色彩空間與晝夜調色函式。
 *
 * 所有貼圖都以原始 sRGB 數值上傳（NoColorSpace），在 shader 裡手動解成線性光再運算，
 * 最後轉回 sRGB 並輸出預乘 Alpha（premultiplied）。這樣白天的照片會 1:1 原色輸出，
 * 不再被重新打光、加霧而變暗變灰。
 */
export const colorGradeGlsl = /* glsl */ `
  vec3 swSrgbToLinear(vec3 c) {
    c = clamp(c, 0.0, 1.0);
    return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c));
  }

  vec3 swLinearToSrgb(vec3 c) {
    c = max(c, vec3(0.0));
    return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
  }

  // uDayTint：白天的色偏（正午為白色、晨昏略暖），uNightTint：夜間壓暗倍率，皆為線性值
  vec3 swTimeGrade(vec3 linColor, vec3 dayTint, vec3 nightTint, float nightFactor) {
    return linColor * mix(dayTint, nightTint, clamp(nightFactor, 0.0, 1.0));
  }
`;

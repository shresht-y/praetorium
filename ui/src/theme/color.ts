// Color math for the themes (Task 3d): sRGB hex to and from OKLCH, WCAG contrast, and distance in OKLab. Pure and
// dependency-free. Themes are derived in OKLCH, where a step in lightness looks the same size at any hue, and written
// out as hex, since sigma (WebGL) and the overlay's `mixColors` only parse hex.

/** A color in OKLCH: lightness 0…1, chroma 0…about 0.37, hue in degrees (0…360; meaningless when chroma is 0). */
export interface Oklch {
  l: number;
  c: number;
  h: number;
}

type Rgb = readonly [number, number, number]; // sRGB channels, 0…1

const HEX = /^#([\da-f]{3}|[\da-f]{6})$/iu;

/** `#rgb` or `#rrggbb` as sRGB channels (0…1); throws on anything else, since a theme with a bad seed is a bug. */
export function parseHex(hex: string): Rgb {
  const digits = HEX.exec(hex.trim())?.[1];
  if (digits === undefined) throw new Error(`not a #rgb or #rrggbb color: ${JSON.stringify(hex)}`);
  const full = digits.length === 3 ? digits.replace(/./gu, "$&$&") : digits;
  const channel = (i: number) => parseInt(full.slice(i, i + 2), 16) / 255;
  return [channel(0), channel(2), channel(4)];
}

/** sRGB channels (clamped to 0…1) as `#rrggbb`, lower case. */
export function toHex(rgb: Rgb): string {
  const byte = (v: number) =>
    Math.round(Math.min(1, Math.max(0, v)) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${rgb.map(byte).join("")}`;
}

const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const toGamma = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);

/** OKLab (L, a, b) of sRGB channels (Björn Ottosson's matrices, https://bottosson.github.io/posts/oklab/). */
function oklab([r, g, b]: Rgb): Rgb {
  const [lr, lg, lb] = [toLinear(r), toLinear(g), toLinear(b)];
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** sRGB channels of an OKLab color, unclamped: a channel outside 0…1 means the color is out of gamut. */
function fromOklab([L, a, b]: Rgb): Rgb {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    toGamma(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    toGamma(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    toGamma(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

/** A hex color in OKLCH. */
export function toOklch(hex: string): Oklch {
  const [l, a, b] = oklab(parseHex(hex));
  const c = Math.hypot(a, b);
  const h = c < 1e-6 ? 0 : ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
  return { l, c, h };
}

function rgbOf({ l, c, h }: Oklch): Rgb {
  const rad = (h * Math.PI) / 180;
  return fromOklab([l, c * Math.cos(rad), c * Math.sin(rad)]);
}

const inGamut = (rgb: Rgb) => rgb.every((v) => v >= -1e-4 && v <= 1 + 1e-4);

/** An OKLCH color as hex. Out of the sRGB gamut, its chroma is lowered (lightness and hue kept) until it fits. */
export function fromOklch(color: Oklch): string {
  const l = Math.min(1, Math.max(0, color.l));
  const wanted = { l, c: Math.max(0, color.c), h: color.h };
  if (inGamut(rgbOf(wanted))) return toHex(rgbOf(wanted));
  let low = 0;
  let high = wanted.c;
  for (let i = 0; i < 24; i += 1) {
    const mid = (low + high) / 2;
    if (inGamut(rgbOf({ ...wanted, c: mid }))) low = mid;
    else high = mid;
  }
  return toHex(rgbOf({ ...wanted, c: low }));
}

/** WCAG 2 relative luminance of a hex color. */
export function luminance(hex: string): number {
  const [r, g, b] = parseHex(hex).map(toLinear) as unknown as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2 contrast ratio of two hex colors, 1…21, the same either way round. */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** `a` moved toward `b` by `t` (0…1) in OKLab, as hex: a straight line between them, so lightness steps evenly. */
export function mix(a: string, b: string, t: number): string {
  const [x, y] = [oklab(parseHex(a)), oklab(parseHex(b))];
  const at = (i: 0 | 1 | 2) => x[i] + (y[i] - x[i]) * t;
  return toHex(fromOklab([at(0), at(1), at(2)]));
}

/** A hex color in OKLab (L, a, b), for comparing many colors without converting each one again. */
export function oklabOf(hex: string): readonly [number, number, number] {
  return oklab(parseHex(hex));
}

/** `distance` for colors already in OKLab. */
export function labDistance(x: readonly number[], y: readonly number[]): number {
  return Math.hypot((x[0] ?? 0) - (y[0] ?? 0), (x[1] ?? 0) - (y[1] ?? 0), (x[2] ?? 0) - (y[2] ?? 0));
}

/** How different two hex colors look: Euclidean distance in OKLab (about 0.02 is just noticeable). */
export function distance(a: string, b: string): number {
  const [x, y] = [oklab(parseHex(a)), oklab(parseHex(b))];
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

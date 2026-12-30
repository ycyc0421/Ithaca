/**
 * A crisp monochrome tray glyph (a ring around a dot — the Study's "breath"
 * mark) rasterised in code, so no asset path can break inside asar or on a
 * read-only install. Returns BGRA pixels for nativeImage.createFromBitmap.
 */
export function trayBitmap(size: number, rgb: readonly [number, number, number]): Buffer {
  const pixels = Buffer.alloc(size * size * 4);
  const c = (size - 1) / 2;
  const outer = size * 0.44;
  const inner = outer - Math.max(1.5, size * 0.11);
  const dot = size * 0.14;
  const cover = (d: number, edge: number) => Math.min(1, Math.max(0, edge - d + 0.5));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c);
      const ring = Math.min(cover(d, outer), 1 - cover(d, inner));
      const alpha = Math.max(ring, cover(d, dot));
      const i = (y * size + x) * 4;
      pixels[i] = rgb[2];
      pixels[i + 1] = rgb[1];
      pixels[i + 2] = rgb[0];
      pixels[i + 3] = Math.round(alpha * 255);
    }
  }
  return pixels;
}

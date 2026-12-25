// Uploads and HTML previews share image headers and pixel limits. Only uploads require a whole file.

/** One image, as the design of #56 decided: at most 40 megapixels, and no side longer than 12000 pixels. */
export const imagePixelLimit = 40_000_000;
export const imageSideLimit = 12_000;
/** The formats this slice accepts, decided by the bytes alone. */
export const imageMimes = new Set(['image/png', 'image/jpeg', 'image/webp']);

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const pngEnd = Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

/** What the bytes say the image is, or null when they are none of the three accepted formats. */
export function detectedImageMime(data: Buffer): string | null {
  if (data.subarray(0, 8).equals(pngSignature)) return 'image/png';
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return 'image/jpeg';
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

/**
 * Whether an image of the detected type is whole: a header alone is not one. A PNG needs its IHDR (with a real size) and
 * its IEND, a JPEG its end marker, a WebP the length its RIFF header announces.
 */
export function imageIsWhole(data: Buffer, mime: string): boolean {
  if (mime === 'image/png') {
    if (data.length < 45 || data.subarray(12, 16).toString('latin1') !== 'IHDR' || data.readUInt32BE(8) !== 13) return false;
    if (data.readUInt32BE(16) === 0 || data.readUInt32BE(20) === 0) return false;
    return data.subarray(Math.max(0, data.length - 128)).includes(pngEnd);
  }
  if (mime === 'image/jpeg') return data.length >= 4 && data[data.length - 2] === 255 && data[data.length - 1] === 217;
  // WebP: the RIFF length covers everything after the first eight bytes, and a chunk type follows it.
  if (data.length < 16) return false;
  const announced = data.readUInt32LE(4) + 8;
  return announced <= data.length && announced >= 16 && /^(VP8 |VP8L|VP8X)$/.test(data.subarray(12, 16).toString('latin1'));
}

/**
 * The pixel size an image's header announces, or null when the header does not say. Nothing is decoded: the numbers a
 * decoder would trust are read from the same bytes the decoder would read them from.
 */
export function imageDimensions(data: Buffer, mime: string): { width: number; height: number } | null {
  if (mime === 'image/png') {
    if (data.length < 24) return null;
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  if (mime === 'image/webp') {
    const kind = data.subarray(12, 16).toString('latin1');
    // VP8X: four flag bytes, then the canvas size minus one, three little-endian bytes each.
    if (kind === 'VP8X' && data.length >= 30) return { width: 1 + data.readUIntLE(24, 3), height: 1 + data.readUIntLE(27, 3) };
    // VP8: three frame-tag bytes, the start code, then 14 bits of width and 14 bits of height.
    if (kind === 'VP8 ' && data.length >= 30 && data[23] === 0x9d && data[24] === 0x01 && data[25] === 0x2a) {
      return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff };
    }
    // VP8L: the signature byte, then 14 bits of width minus one and 14 bits of height minus one.
    if (kind === 'VP8L' && data.length >= 25 && data[20] === 0x2f) {
      const bits = data.readUInt32LE(21);
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
    }
    return null;
  }
  // JPEG: the size is in the first frame header (SOF0 to SOF15, without the tables and the arithmetic-coded variants),
  // behind whatever segments come before it.
  for (let offset = 2; offset + 4 <= data.length;) {
    if (data[offset] !== 0xff) return null;
    let marker = data[offset + 1]!;
    // Any number of fill bytes may precede a marker.
    while (marker === 0xff) {
      offset++;
      if (offset + 4 > data.length) return null;
      marker = data[offset + 1]!;
    }
    // Markers that stand alone carry no length; the end of the image and the start of a scan both mean that no frame
    // header came before them, and a stuffed byte is not a marker at all.
    if (marker === 0xd8 || marker === 0x01 || marker >= 0xd0 && marker <= 0xd7) { offset += 2; continue; }
    if (marker === 0xd9 || marker === 0xda || marker === 0x00) return null;
    const length = data.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > data.length) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 7) return null;
      return { height: data.readUInt16BE(offset + 5), width: data.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

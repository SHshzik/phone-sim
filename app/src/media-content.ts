export type MediaMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

function tag(bytes: Uint8Array, offset: number, name: string): boolean {
  return [...name].every((char, index) => bytes[offset + index] === char.charCodeAt(0));
}

function checkPng(bytes: Uint8Array, view: DataView): boolean {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 33 || !signature.every((byte, i) => byte === bytes[i]) ||
      view.getUint32(8) !== 13 || !tag(bytes, 12, "IHDR") ||
      view.getUint32(16) === 0 || view.getUint32(20) === 0 ||
      bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] > 1) return false;

  const depths: Readonly<Record<number, readonly number[]>> = {
    0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16],
  };
  if (!depths[bytes[25]]?.includes(bytes[24])) return false;

  let hasImageData = false;
  for (let offset = 33; offset + 12 <= bytes.length;) {
    const length = view.getUint32(offset);
    const type = offset + 4;
    const end = offset + 12 + length;
    if (end > bytes.length || tag(bytes, type, "IHDR") ||
        tag(bytes, type, "acTL") || tag(bytes, type, "fcTL") || tag(bytes, type, "fdAT")) return false;
    if (tag(bytes, type, "IDAT") && length > 0) hasImageData = true;
    if (tag(bytes, type, "IEND")) return length === 0 && end === bytes.length && hasImageData;
    offset = end;
  }
  return false;
}

function checkJpeg(bytes: Uint8Array, view: DataView): boolean {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;

  let hasFrame = false;
  for (let offset = 2; offset + 3 < bytes.length;) {
    if (bytes[offset++] !== 0xff) return false;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (offset + 2 > bytes.length || marker < 0xc0 || marker === 0xd8 || marker === 0xd9 ||
        (marker >= 0xd0 && marker <= 0xd7)) return false;

    const length = view.getUint16(offset);
    const end = offset + length;
    if (length < 2 || end > bytes.length) return false;
    const isFrame = marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      if (length < 11 || bytes[offset + 7] === 0 || length !== 8 + 3 * bytes[offset + 7] ||
          view.getUint16(offset + 3) === 0 || view.getUint16(offset + 5) === 0) return false;
      hasFrame = true;
    }
    if (marker === 0xda) {
      return hasFrame && length >= 8 && length === 6 + 2 * bytes[offset + 2] &&
        end + 2 < bytes.length &&
        hasJpegEnd(bytes, end + 1);
    }
    offset = end;
  }
  return false;
}

function hasJpegEnd(bytes: Uint8Array, start: number): boolean {
  for (let i = start; i + 1 < bytes.length; i++) {
    if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) return true;
  }
  return false;
}

function checkWebp(bytes: Uint8Array, view: DataView): boolean {
  if (bytes.length < 20 || !tag(bytes, 0, "RIFF") || !tag(bytes, 8, "WEBP")) return false;
  const end = 8 + view.getUint32(4, true);
  if (end !== bytes.length) return false;

  let hasImageData = false;
  let offset = 12;
  while (offset + 8 <= end) {
    const length = view.getUint32(offset + 4, true);
    const data = offset + 8;
    const next = data + length + (length % 2);
    if (next > end || tag(bytes, offset, "ANIM") || tag(bytes, offset, "ANMF")) return false;
    if (tag(bytes, offset, "VP8X") && (offset !== 12 || length !== 10 || (bytes[data] & 0x02) !== 0)) return false;
    if (tag(bytes, offset, "VP8 ")) {
      if (hasImageData || length <= 10 || (bytes[data] & 1) !== 0 ||
          bytes[data + 3] !== 0x9d || bytes[data + 4] !== 1 || bytes[data + 5] !== 0x2a ||
          (view.getUint16(data + 6, true) & 0x3fff) === 0 ||
          (view.getUint16(data + 8, true) & 0x3fff) === 0) return false;
      hasImageData = true;
    }
    if (tag(bytes, offset, "VP8L")) {
      if (hasImageData || length <= 5 || bytes[data] !== 0x2f || (bytes[data + 4] & 0xe0) !== 0) return false;
      hasImageData = true;
    }
    offset = next;
  }
  return offset === end && hasImageData;
}

function gifColorTableSize(flags: number): number {
  return flags & 0x80 ? 3 * (2 << (flags & 7)) : 0;
}

function checkGif(bytes: Uint8Array, view: DataView): boolean {
  if (bytes.length < 14 || (!tag(bytes, 0, "GIF87a") && !tag(bytes, 0, "GIF89a")) ||
      view.getUint16(6, true) === 0 || view.getUint16(8, true) === 0) return false;

  let offset = 13 + gifColorTableSize(bytes[10]);
  let hasFrame = false;
  while (offset < bytes.length) {
    const block = bytes[offset++];
    if (block === 0x3b) return hasFrame;
    if (block === 0x2c) {
      if (offset + 9 > bytes.length || view.getUint16(offset + 4, true) === 0 ||
          view.getUint16(offset + 6, true) === 0) return false;
      offset += 9 + gifColorTableSize(bytes[offset + 8]);
      const codeSize = bytes[offset++];
      if (codeSize < 2 || codeSize > 8 || !bytes[offset]) return false;
      hasFrame = true;
    } else if (block === 0x21) {
      offset++; // Extension label, followed by length-prefixed sub-blocks.
    } else {
      return false;
    }
    while (offset < bytes.length) {
      const length = bytes[offset++];
      if (length === 0) break;
      offset += length;
    }
  }
  return false;
}

/** Checks container structure and basic metadata without decoding compressed pixels. */
export function detectMediaMimeType(path: string, bytes: Uint8Array): MediaMimeType | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  switch (path.split(".").pop()?.toLowerCase()) {
    case "png": return checkPng(bytes, view) ? "image/png" : undefined;
    case "jpg":
    case "jpeg": return checkJpeg(bytes, view) ? "image/jpeg" : undefined;
    case "webp": return checkWebp(bytes, view) ? "image/webp" : undefined;
    case "gif": return checkGif(bytes, view) ? "image/gif" : undefined;
  }
}

export interface ZipFile {
  name: string;
  data: Uint8Array;
}

let crcTable: Uint32Array | null = null;

function getCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let value = n;
    for (let bit = 0; bit < 8; bit += 1) value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    table[n] = value >>> 0;
  }
  crcTable = table;
  return table;
}

export function crc32(data: Uint8Array): number {
  const table = getCrcTable();
  let value = 0xffffffff;
  for (const byte of data) value = table[(value ^ byte) & 0xff] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

export function createZip(files: ZipFile[]): Uint8Array {
  if (files.length > 0xffff) throw new Error("ZIP_ENTRY_LIMIT");
  const encoder = new TextEncoder();
  const stamp = dosDateTime(new Date());
  const parts: Uint8Array[] = [];
  const entries: Array<{ nameBytes: Uint8Array; crc: number; size: number; localOffset: number }> = [];
  let localOffset = 0;
  for (const file of files) {
    if (!/^[A-Za-z0-9._-]+$/.test(file.name)) throw new Error("ZIP_NAME_INVALID");
    const nameBytes = encoder.encode(file.name);
    if (nameBytes.byteLength > 0xffff) throw new Error("ZIP_NAME_LIMIT");
    if (file.data.byteLength > 0xffffffff || localOffset + 30 + nameBytes.byteLength + file.data.byteLength > 0xffffffff) throw new Error("ZIP_SIZE_LIMIT");
    const crc = crc32(file.data);
    const header = new Uint8Array(30 + nameBytes.byteLength);
    const view = new DataView(header.buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 0x0800, true);
    view.setUint16(8, 0, true);
    view.setUint16(10, stamp.time, true);
    view.setUint16(12, stamp.date, true);
    view.setUint32(14, crc, true);
    view.setUint32(18, file.data.byteLength, true);
    view.setUint32(22, file.data.byteLength, true);
    view.setUint16(26, nameBytes.byteLength, true);
    view.setUint16(28, 0, true);
    header.set(nameBytes, 30);
    parts.push(header, file.data);
    entries.push({ nameBytes, crc, size: file.data.byteLength, localOffset });
    localOffset += header.byteLength + file.data.byteLength;
  }
  const centralParts: Uint8Array[] = [];
  let centralSize = 0;
  for (const entry of entries) {
    const directory = new Uint8Array(46 + entry.nameBytes.byteLength);
    const view = new DataView(directory.buffer);
    view.setUint32(0, 0x02014b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 20, true);
    view.setUint16(8, 0x0800, true);
    view.setUint16(10, 0, true);
    view.setUint16(12, stamp.time, true);
    view.setUint16(14, stamp.date, true);
    view.setUint32(16, entry.crc, true);
    view.setUint32(20, entry.size, true);
    view.setUint32(24, entry.size, true);
    view.setUint16(28, entry.nameBytes.byteLength, true);
    view.setUint16(30, 0, true);
    view.setUint16(32, 0, true);
    view.setUint16(34, 0, true);
    view.setUint16(36, 0, true);
    view.setUint32(38, 0, true);
    view.setUint32(42, entry.localOffset, true);
    directory.set(entry.nameBytes, 46);
    centralParts.push(directory);
    centralSize += directory.byteLength;
  }
  if (localOffset > 0xffffffff || centralSize > 0xffffffff) throw new Error("ZIP_SIZE_LIMIT");
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(4, 0, true);
  endView.setUint16(6, 0, true);
  endView.setUint16(8, entries.length, true);
  endView.setUint16(10, entries.length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, localOffset, true);
  endView.setUint16(20, 0, true);
  const total = localOffset + centralSize + end.byteLength;
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of [...parts, ...centralParts, end]) { output.set(part, offset); offset += part.byteLength; }
  return output;
}

export function encodeJson(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value, null, 2));
}

export async function sha256HexBytes(data: Uint8Array): Promise<string> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

export async function sha256HexText(value: string): Promise<string> {
  return sha256HexBytes(new TextEncoder().encode(value));
}

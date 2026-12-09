import { deflateRawSync } from 'node:zlib';

/** One file of a static site, as a chat client can send it: text by default, base64 for small binaries. */
export type SiteFile = { path: string; content: string; encoding?: 'utf8' | 'base64' };

export class SiteArchiveError extends Error {}

export const SITE_MAX_FILES = 60;
export const SITE_MAX_TOTAL_BYTES = 1536 * 1024;

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function normalizedPath(path: string): string {
  const cleaned = path.replace(/^\.\//, '');
  const segments = cleaned.split('/');
  if (!cleaned || segments.length > 8 || segments.some(segment => !SEGMENT.test(segment) || segment === '..')) {
    throw new SiteArchiveError(`"${path.slice(0, 120)}" is not a valid file path. Use relative paths such as index.html or assets/app.js, with letters, digits, dots, dashes and underscores.`);
  }
  return cleaned;
}

function decoded(file: SiteFile): Buffer {
  if (file.encoding !== 'base64') return Buffer.from(file.content, 'utf8');
  const compact = file.content.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 !== 0) {
    throw new SiteArchiveError(`${file.path} is marked base64 but its content is not valid base64.`);
  }
  return Buffer.from(compact, 'base64');
}

/** Checks the files and returns them with normalized paths and decoded bytes. index.html must be at the root. */
export function readSiteFiles(files: SiteFile[]): Array<{ path: string; data: Buffer }> {
  if (files.length === 0) throw new SiteArchiveError('Send at least index.html.');
  if (files.length > SITE_MAX_FILES) throw new SiteArchiveError(`A site sent through this connector can have at most ${SITE_MAX_FILES} files.`);
  const seen = new Set<string>();
  let total = 0;
  const entries = files.map(file => {
    const path = normalizedPath(file.path);
    const key = path.toLowerCase();
    if (seen.has(key)) throw new SiteArchiveError(`${path} is listed twice.`);
    seen.add(key);
    const data = decoded(file);
    total += data.length;
    if (total > SITE_MAX_TOTAL_BYTES) throw new SiteArchiveError(`The site is larger than ${SITE_MAX_TOTAL_BYTES} bytes, the limit for sending files through this connector.`);
    return { path, data };
  });
  if (!seen.has('index.html')) throw new SiteArchiveError('The site needs an index.html file at its root.');
  return entries;
}

/** Builds a ZIP archive (deflate) from already checked entries. */
export function buildZip(entries: Array<{ path: string; data: Buffer }>): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8');
    const body = deflateRawSync(entry.data);
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(0, 30);
    central.writeUInt32LE(0, 34);
    central.writeUInt32LE(0o100644 * 0x10000, 38);
    central.writeUInt32LE(offset, 42);
    directory.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const directoryBytes = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directoryBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directoryBytes, end]);
}

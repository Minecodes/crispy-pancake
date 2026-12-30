import { fetchApi } from '@libs/fetch';
import { Filters, FilterTypes } from '@libs/filterInputs';
import { NovelStatus } from '@libs/novelStatus';
import {
  PluginError,
  checkResponse,
  createPluginError,
} from '@libs/pluginError';
import { storage } from '@libs/storage';
import { bytesToUtf8, utf8ToBytes } from '@libs/utils';
import { load as parseHTML } from 'cheerio';
import { Plugin } from '@/types/plugin';

type CheerioRoot = ReturnType<typeof parseHTML>;
type CheerioSelection = ReturnType<CheerioRoot>;

type XmlNodeLike = {
  type?: string;
  name?: string;
  attribs?: Record<string, string>;
  children?: XmlNodeLike[];
};

type OpdsSettings = {
  feedUrl: string;
  authType: 'auto' | 'none' | 'basic' | 'bearer' | 'apikey';
  username: string;
  password: string;
  popularFeedPath: string;
  latestFeedPath: string;
  embedEpubImages: boolean;
  splitEpubChapters: boolean;
};

type OpdsLink = {
  href: string;
  rel: string[];
  type: string;
  title: string;
  templated: boolean;
  count?: number;
};

type OpdsParsedFeed = {
  kind: 'opds1' | 'opds2' | 'webpub';
  url: string;
  novels: Plugin.NovelItem[];
  navigationLinks: OpdsLink[];
  nextUrl?: string;
  searchLinks: OpdsLink[];
  entriesByPath: Record<string, OpdsEntryDetail>;
};

type OpdsEntryDetail = {
  name: string;
  path: string;
  cover?: string;
  author?: string;
  summary?: string;
  genres?: string;
  status?: string;
  info?: { label: string; value: string }[];
  links: OpdsLink[];
};

type Opds2Object = Record<string, unknown>;

type ZipEntry = {
  name: string;
  normalizedName: string;
  compressionMethod: number;
  flags: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
};

type ZipArchive = {
  bytes: Uint8Array;
  entries: ZipEntry[];
  byName: Record<string, ZipEntry>;
  byDecodedName: Record<string, ZipEntry>;
  byLowerName: Record<string, ZipEntry>;
};

type EpubManifestItem = {
  id: string;
  href: string;
  mediaType: string;
  properties: string;
  resolvedPath: string;
};

type EpubSpineEntry = {
  title: string;
  path: string;
  mediaType: string;
};

type CachedEpub = {
  url: string;
  byteLength: number;
  archive: ZipArchive;
  opfDir: string;
  novelMeta: {
    name: string;
    author?: string;
    summary?: string;
    genres?: string;
    info?: { label: string; value: string }[];
  };
  spine: EpubSpineEntry[];
  coverPath?: string;
  lastUsed: number;
};

type HuffmanTable = {
  counts: number[];
  symbols: number[];
  maxLen: number;
};

type PaginationCacheEntry = {
  pages: Record<number, string | null>;
  lastPageLoaded: number;
};

const BASE64_CHARS =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const FONT_OBFUSCATION_ALGORITHMS: Record<string, boolean> = {
  'http://www.idpf.org/2008/embedding': true,
  'http://ns.adobe.com/pdf/enc#rc': true,
};

const VOID_HTML_TAGS: Record<string, boolean> = {
  area: true,
  base: true,
  br: true,
  col: true,
  embed: true,
  hr: true,
  img: true,
  input: true,
  link: true,
  meta: true,
  param: true,
  source: true,
  track: true,
  wbr: true,
};

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  avif: 'image/avif',
  xhtml: 'application/xhtml+xml',
  html: 'text/html',
  htm: 'text/html',
  txt: 'text/plain',
};

const CODE_LENGTH_ORDER = [
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];

const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
];

const LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5,
  5, 5, 0,
];

const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769,
  1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];

const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11,
  11, 12, 12, 13, 13,
];

const MAX_EPUB_CACHE_BOOKS = 2;
const MAX_EPUB_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_NAV_DEPTH = 4;

const NOVEL_PREFIXES = ['webpub|', 'epub|', 'entry|', 'html|', 'text|'];
const CHAPTER_PREFIXES = ['webpub-ch|', 'epub-all|', 'html-ch|', 'text-ch|'];

// ---------------------------------------------------------------------------
// Base64 & binary helpers (ES5 / Hermes safe, zero Buffer/btoa Latin1 limits)
// ---------------------------------------------------------------------------

function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.length;
  let out = '';
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const hasB1 = i + 1 < len;
    const hasB2 = i + 2 < len;
    const b1 = hasB1 ? bytes[i + 1] : 0;
    const b2 = hasB2 ? bytes[i + 2] : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_CHARS.charAt((triplet >>> 18) & 63);
    out += BASE64_CHARS.charAt((triplet >>> 12) & 63);
    out += hasB1 ? BASE64_CHARS.charAt((triplet >>> 6) & 63) : '=';
    out += hasB2 ? BASE64_CHARS.charAt(triplet & 63) : '=';
  }
  return out;
}

function base64ToBytes(input: string): Uint8Array {
  const cleaned = input.replace(/[\r\n\s]/g, '');
  const len = cleaned.length;
  if (len === 0) return new Uint8Array(0);
  let padding = 0;
  if (cleaned.charAt(len - 1) === '=') padding++;
  if (len > 1 && cleaned.charAt(len - 2) === '=') padding++;
  const outLen = Math.max(0, Math.floor((len * 3) / 4) - padding);
  const out = new Uint8Array(outLen);
  let outIdx = 0;
  for (let i = 0; i < len; i += 4) {
    const c0 = BASE64_CHARS.indexOf(cleaned.charAt(i));
    const c1 = BASE64_CHARS.indexOf(cleaned.charAt(i + 1));
    const c2Char = cleaned.charAt(i + 2);
    const c3Char = cleaned.charAt(i + 3);
    const c2 = c2Char === '=' ? 0 : BASE64_CHARS.indexOf(c2Char);
    const c3 = c3Char === '=' ? 0 : BASE64_CHARS.indexOf(c3Char);
    const triplet = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (outIdx < outLen) out[outIdx++] = (triplet >>> 16) & 0xff;
    if (outIdx < outLen) out[outIdx++] = (triplet >>> 8) & 0xff;
    if (outIdx < outLen) out[outIdx++] = triplet & 0xff;
  }
  return out;
}

function utf8ToBase64(text: string): string {
  return bytesToBase64(utf8ToBytes(text));
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] | (bytes[offset + 1] << 8)) >>> 0;
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

// ---------------------------------------------------------------------------
// Pure-JS RFC 1951 Inflate (Puff canonical Huffman decoder)
// ---------------------------------------------------------------------------

class BitReader {
  private bytes: Uint8Array;
  private end: number;
  private pos: number;
  private bitBuf = 0;
  private bitCnt = 0;

  constructor(bytes: Uint8Array, start: number, end: number) {
    this.bytes = bytes;
    this.pos = start;
    this.end = end;
  }

  readBits(need: number): number {
    let val = this.bitBuf;
    while (this.bitCnt < need) {
      if (this.pos >= this.end) {
        throw createPluginError(PluginError.InvalidResponse, {
          message: 'Truncated DEFLATE stream inside EPUB archive.',
        });
      }
      val |= this.bytes[this.pos++] << this.bitCnt;
      this.bitCnt += 8;
    }
    this.bitBuf = val >>> need;
    this.bitCnt -= need;
    return val & ((1 << need) - 1);
  }

  alignToByte(): void {
    this.bitBuf = 0;
    this.bitCnt = 0;
  }

  readByte(): number {
    if (this.pos >= this.end) {
      throw createPluginError(PluginError.InvalidResponse, {
        message: 'Unexpected end of stored DEFLATE block.',
      });
    }
    return this.bytes[this.pos++];
  }

  readUint16LE(): number {
    const lo = this.readByte();
    const hi = this.readByte();
    return (lo | (hi << 8)) >>> 0;
  }
}

function buildHuffmanTable(lengths: number[]): HuffmanTable {
  const counts: number[] = [];
  for (let i = 0; i <= 15; i++) counts.push(0);
  let maxLen = 0;
  for (const len of lengths) {
    if (len > 0) {
      counts[len]++;
      if (len > maxLen) maxLen = len;
    }
  }
  const offsets: number[] = [];
  for (let i = 0; i <= 15; i++) offsets.push(0);
  for (let len = 1; len < 15; len++) {
    offsets[len + 1] = offsets[len] + counts[len];
  }
  const symbols: number[] = [];
  for (let sym = 0; sym < lengths.length; sym++) {
    const len = lengths[sym];
    if (len > 0) {
      symbols[offsets[len]++] = sym;
    }
  }
  return { counts, symbols, maxLen };
}

function decodeSymbol(reader: BitReader, table: HuffmanTable): number {
  let code = 0;
  let first = 0;
  let index = 0;
  for (let len = 1; len <= table.maxLen; len++) {
    code |= reader.readBits(1);
    const count = table.counts[len];
    if (code - count < first) {
      return table.symbols[index + (code - first)];
    }
    index += count;
    first = (first + count) << 1;
    code <<= 1;
  }
  throw createPluginError(PluginError.InvalidResponse, {
    message: 'Invalid Huffman code in EPUB DEFLATE stream.',
  });
}

let cachedFixedLitTable: HuffmanTable | null = null;
let cachedFixedDistTable: HuffmanTable | null = null;

function getFixedLitTable(): HuffmanTable {
  if (cachedFixedLitTable) return cachedFixedLitTable;
  const lengths: number[] = [];
  for (let i = 0; i <= 143; i++) lengths.push(8);
  for (let i = 144; i <= 255; i++) lengths.push(9);
  for (let i = 256; i <= 279; i++) lengths.push(7);
  for (let i = 280; i <= 287; i++) lengths.push(8);
  cachedFixedLitTable = buildHuffmanTable(lengths);
  return cachedFixedLitTable;
}

function getFixedDistTable(): HuffmanTable {
  if (cachedFixedDistTable) return cachedFixedDistTable;
  const lengths: number[] = [];
  for (let i = 0; i < 32; i++) lengths.push(5);
  cachedFixedDistTable = buildHuffmanTable(lengths);
  return cachedFixedDistTable;
}

class GrowableBuffer {
  private buf: Uint8Array;
  private len = 0;

  constructor(initialSize: number) {
    this.buf = new Uint8Array(Math.max(256, initialSize));
  }

  private ensure(extra: number): void {
    const required = this.len + extra;
    if (required <= this.buf.length) return;
    let nextSize = this.buf.length;
    while (nextSize < required) {
      nextSize = nextSize * 2;
    }
    const next = new Uint8Array(nextSize);
    next.set(this.buf.subarray(0, this.len), 0);
    this.buf = next;
  }

  pushByte(b: number): void {
    if (this.len >= this.buf.length) this.ensure(1);
    this.buf[this.len++] = b & 0xff;
  }

  copyFromDistance(distance: number, length: number): void {
    if (distance <= 0 || distance > this.len) {
      throw createPluginError(PluginError.InvalidResponse, {
        message: 'Invalid back-reference distance in EPUB DEFLATE stream.',
      });
    }
    this.ensure(length);
    let src = this.len - distance;
    for (let i = 0; i < length; i++) {
      this.buf[this.len++] = this.buf[src++];
    }
  }

  toUint8Array(): Uint8Array {
    return this.buf.subarray(0, this.len);
  }
}

function inflateRaw(
  input: Uint8Array,
  start: number,
  end: number,
  sizeHint: number,
): Uint8Array {
  const reader = new BitReader(input, start, end);
  const out = new GrowableBuffer(sizeHint > 0 ? sizeHint : (end - start) * 2);

  let isLast: number;
  do {
    isLast = reader.readBits(1);
    const btype = reader.readBits(2);

    if (btype === 0) {
      reader.alignToByte();
      const blockLen = reader.readUint16LE();
      const blockNLen = reader.readUint16LE();
      if ((blockLen ^ 0xffff) !== blockNLen) {
        throw createPluginError(PluginError.InvalidResponse, {
          message: 'Corrupted stored block length in EPUB DEFLATE stream.',
        });
      }
      for (let i = 0; i < blockLen; i++) {
        out.pushByte(reader.readByte());
      }
    } else if (btype === 1 || btype === 2) {
      let litTable: HuffmanTable;
      let distTable: HuffmanTable;

      if (btype === 1) {
        litTable = getFixedLitTable();
        distTable = getFixedDistTable();
      } else {
        const hlit = reader.readBits(5) + 257;
        const hdist = reader.readBits(5) + 1;
        const hclen = reader.readBits(4) + 4;
        if (hlit > 286 || hdist > 30) {
          throw createPluginError(PluginError.InvalidResponse, {
            message: 'Invalid dynamic Huffman counts in EPUB DEFLATE stream.',
          });
        }
        const codeLengths: number[] = [];
        for (let i = 0; i < 19; i++) codeLengths.push(0);
        for (let i = 0; i < hclen; i++) {
          codeLengths[CODE_LENGTH_ORDER[i]] = reader.readBits(3);
        }
        const codeLenTable = buildHuffmanTable(codeLengths);

        const total = hlit + hdist;
        const allLengths: number[] = [];
        while (allLengths.length < total) {
          const sym = decodeSymbol(reader, codeLenTable);
          if (sym < 16) {
            allLengths.push(sym);
          } else if (sym === 16) {
            if (allLengths.length === 0) {
              throw createPluginError(PluginError.InvalidResponse, {
                message: 'Invalid repeat code in EPUB DEFLATE stream.',
              });
            }
            const repeat = 3 + reader.readBits(2);
            const prev = allLengths[allLengths.length - 1];
            for (let r = 0; r < repeat; r++) allLengths.push(prev);
          } else if (sym === 17) {
            const repeat = 3 + reader.readBits(3);
            for (let r = 0; r < repeat; r++) allLengths.push(0);
          } else if (sym === 18) {
            const repeat = 11 + reader.readBits(7);
            for (let r = 0; r < repeat; r++) allLengths.push(0);
          }
        }
        if (allLengths.length > total) {
          throw createPluginError(PluginError.InvalidResponse, {
            message: 'Overflowed Huffman length table in EPUB DEFLATE stream.',
          });
        }
        litTable = buildHuffmanTable(allLengths.slice(0, hlit));
        distTable = buildHuffmanTable(allLengths.slice(hlit, total));
      }

      let done = false;
      while (!done) {
        const sym = decodeSymbol(reader, litTable);
        if (sym < 256) {
          out.pushByte(sym);
        } else if (sym === 256) {
          done = true;
        } else if (sym <= 285) {
          const lenIdx = sym - 257;
          const length =
            LENGTH_BASE[lenIdx] +
            (LENGTH_EXTRA[lenIdx] > 0
              ? reader.readBits(LENGTH_EXTRA[lenIdx])
              : 0);
          const distSym = decodeSymbol(reader, distTable);
          if (distSym >= 30) {
            throw createPluginError(PluginError.InvalidResponse, {
              message: 'Invalid distance symbol in EPUB DEFLATE stream.',
            });
          }
          const distance =
            DIST_BASE[distSym] +
            (DIST_EXTRA[distSym] > 0
              ? reader.readBits(DIST_EXTRA[distSym])
              : 0);
          out.copyFromDistance(distance, length);
        } else {
          throw createPluginError(PluginError.InvalidResponse, {
            message: 'Invalid literal/length symbol in EPUB DEFLATE stream.',
          });
        }
      }
    } else {
      throw createPluginError(PluginError.InvalidResponse, {
        message: 'Invalid block type in EPUB DEFLATE stream.',
      });
    }
  } while (!isLast);

  return out.toUint8Array();
}

// ---------------------------------------------------------------------------
// Path & URL helpers
// ---------------------------------------------------------------------------

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeZipPath(rawPath: string): string {
  const withoutFragment = rawPath.split('#')[0].split('?')[0];
  const slashes = withoutFragment.replace(/\\/g, '/');
  const parts = slashes.split('/');
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (resolved.length > 0) resolved.pop();
      continue;
    }
    resolved.push(part);
  }
  return resolved.join('/');
}

function resolveZipRelativePath(baseDir: string, href: string): string {
  const trimmed = href.trim();
  const cleanHref = trimmed.split('#')[0].split('?')[0];
  if (!cleanHref) return '';
  if (cleanHref.charAt(0) === '/') {
    return normalizeZipPath(cleanHref);
  }
  const combined = baseDir ? `${baseDir}/${cleanHref}` : cleanHref;
  return normalizeZipPath(combined);
}

function getDirName(filePath: string): string {
  const norm = normalizeZipPath(filePath);
  const idx = norm.lastIndexOf('/');
  return idx === -1 ? '' : norm.slice(0, idx);
}

function getExtension(filePath: string): string {
  const clean = filePath.split('#')[0].split('?')[0];
  const dot = clean.lastIndexOf('.');
  const slash = clean.lastIndexOf('/');
  if (dot === -1 || dot < slash) return '';
  return clean.slice(dot + 1).toLowerCase();
}

function getMimeType(filePath: string, fallback = 'application/octet-stream') {
  const ext = getExtension(filePath);
  return MIME_BY_EXT[ext] || fallback;
}

function resolveAbsoluteUrl(href: string, baseUrl: string): string {
  const trimmed = href.trim();
  if (!trimmed) return baseUrl;
  if (/^data:/i.test(trimmed)) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    if (!baseUrl) return trimmed;
    if (trimmed.charAt(0) === '/') {
      const originMatch = baseUrl.match(/^(https?:\/\/[^/?#]+)/i);
      return originMatch ? originMatch[1] + trimmed : trimmed;
    }
    const baseNoFrag = baseUrl.split('#')[0].split('?')[0];
    const slashIdx = baseNoFrag.lastIndexOf('/');
    const baseDir =
      slashIdx > baseNoFrag.indexOf('://') + 2
        ? baseNoFrag.slice(0, slashIdx + 1)
        : baseNoFrag + '/';
    return baseDir + trimmed;
  }
}

function expandUrlTemplate(template: string, query: string): string {
  const encoded = encodeURIComponent(query);
  let url = template;

  // Handle RFC 6570 query expressions like {?query}, {?q,page}, {&query}
  url = url.replace(/\{([?&])([^}]+)\}/g, (_match, prefix: string, vars) => {
    const names = String(vars).split(',');
    const params: string[] = [];
    for (const name of names) {
      const rawName = name.trim().replace(/\*$/, '');
      const lower = rawName.toLowerCase();
      if (
        lower === 'query' ||
        lower === 'q' ||
        lower === 'search' ||
        lower === 'searchterms' ||
        lower === 'term' ||
        lower === 'terms' ||
        lower === 'keyword'
      ) {
        params.push(`${rawName}=${encoded}`);
      }
    }
    if (params.length === 0) return '';
    return prefix + params.join('&');
  });

  // Handle direct OpenSearch / simple placeholders
  url = url
    .replace(/\{searchTerms\??\}/gi, encoded)
    .replace(/\{query\??\}/gi, encoded)
    .replace(/\{q\??\}/gi, encoded)
    .replace(/\{search\??\}/gi, encoded)
    .replace(/\{term\??\}/gi, encoded)
    .replace(/\{startPage\??\}/gi, '1')
    .replace(/\{startIndex\??\}/gi, '1')
    .replace(/\{count\??\}/gi, '20')
    .replace(/\{[^}]+\}/g, '');

  // Clean up dangling ? or &
  url = url.replace(/\?&/, '?').replace(/&&+/g, '&').replace(/[?&]$/, '');
  return url;
}

function unwrapPath(path: string): string {
  if (path.indexOf('epub-ch|') === 0) {
    const body = path.slice('epub-ch|'.length);
    const sep = body.lastIndexOf('::');
    return sep === -1 ? body : body.slice(0, sep);
  }
  if (path.indexOf('pse-ch|') === 0) {
    return path.slice('pse-ch|'.length);
  }
  if (path.indexOf('pse|') === 0) {
    const secondPipe = path.indexOf('|', 4);
    return secondPipe === -1 ? path.slice(4) : path.slice(secondPipe + 1);
  }
  for (const prefix of NOVEL_PREFIXES) {
    if (path.indexOf(prefix) === 0) {
      return path.slice(prefix.length);
    }
  }
  for (const prefix of CHAPTER_PREFIXES) {
    if (path.indexOf(prefix) === 0) {
      return path.slice(prefix.length);
    }
  }
  return path;
}

function isRecord(value: unknown): value is Opds2Object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// ZIP reader (handles EOCD comments, Stored & Deflate, encryption flag check)
// ---------------------------------------------------------------------------

function parseZipArchive(bytes: Uint8Array): ZipArchive {
  if (bytes.length < 22) {
    throw createPluginError(PluginError.InvalidResponse, {
      message: 'Downloaded EPUB file is too small or invalid.',
    });
  }

  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (readUint32LE(bytes, i) === 0x06054b50) {
      const commentLen = readUint16LE(bytes, i + 20);
      if (i + 22 + commentLen === bytes.length) {
        eocdOffset = i;
        break;
      }
      if (eocdOffset === -1) eocdOffset = i;
    }
  }

  if (eocdOffset === -1) {
    throw createPluginError(PluginError.InvalidResponse, {
      message: 'Could not locate ZIP directory in EPUB file.',
    });
  }

  const totalEntries = readUint16LE(bytes, eocdOffset + 10);
  const cdOffset = readUint32LE(bytes, eocdOffset + 16);

  if (cdOffset >= bytes.length) {
    throw createPluginError(PluginError.InvalidResponse, {
      message: 'Corrupted ZIP central directory offset in EPUB file.',
    });
  }

  const entries: ZipEntry[] = [];
  const byName: Record<string, ZipEntry> = {};
  const byDecodedName: Record<string, ZipEntry> = {};
  const byLowerName: Record<string, ZipEntry> = {};

  let offset = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (offset + 46 > bytes.length) break;
    const sig = readUint32LE(bytes, offset);
    if (sig !== 0x02014b50) break;

    const flags = readUint16LE(bytes, offset + 8);
    const compressionMethod = readUint16LE(bytes, offset + 10);
    const compressedSize = readUint32LE(bytes, offset + 20);
    const uncompressedSize = readUint32LE(bytes, offset + 24);
    const nameLen = readUint16LE(bytes, offset + 28);
    const extraLen = readUint16LE(bytes, offset + 30);
    const commentLen = readUint16LE(bytes, offset + 32);
    const localHeaderOffset = readUint32LE(bytes, offset + 42);

    const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameLen);
    const name = bytesToUtf8(nameBytes);
    const normalizedName = normalizeZipPath(name);
    const decodedName = normalizeZipPath(safeDecodeURIComponent(name));

    const entry: ZipEntry = {
      name,
      normalizedName,
      compressionMethod,
      flags,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    };

    entries.push(entry);
    if (normalizedName) {
      byName[normalizedName] = entry;
      byLowerName[normalizedName.toLowerCase()] = entry;
    }
    if (decodedName) {
      byDecodedName[decodedName] = entry;
      byLowerName[decodedName.toLowerCase()] = entry;
    }

    offset += 46 + nameLen + extraLen + commentLen;
  }

  return { bytes, entries, byName, byDecodedName, byLowerName };
}

function findZipEntry(archive: ZipArchive, rawPath: string): ZipEntry | null {
  const norm = normalizeZipPath(rawPath);
  if (archive.byName[norm]) return archive.byName[norm];
  const decoded = normalizeZipPath(safeDecodeURIComponent(rawPath));
  if (archive.byDecodedName[decoded]) return archive.byDecodedName[decoded];
  if (archive.byName[decoded]) return archive.byName[decoded];
  const lower = decoded.toLowerCase();
  if (archive.byLowerName[lower]) return archive.byLowerName[lower];
  return null;
}

function extractZipEntry(archive: ZipArchive, entry: ZipEntry): Uint8Array {
  if ((entry.flags & 1) !== 0) {
    throw createPluginError(PluginError.InvalidResponse, {
      message: 'This EPUB is encrypted (DRM) and cannot be read.',
    });
  }

  const local = entry.localHeaderOffset;
  if (local + 30 > archive.bytes.length) {
    throw createPluginError(PluginError.InvalidResponse, {
      message: `Corrupted ZIP local header for ${entry.name}.`,
    });
  }
  if (readUint32LE(archive.bytes, local) !== 0x04034b50) {
    throw createPluginError(PluginError.InvalidResponse, {
      message: `Invalid ZIP local header signature for ${entry.name}.`,
    });
  }

  const localNameLen = readUint16LE(archive.bytes, local + 26);
  const localExtraLen = readUint16LE(archive.bytes, local + 28);
  const dataStart = local + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;

  if (dataEnd > archive.bytes.length) {
    throw createPluginError(PluginError.InvalidResponse, {
      message: `Truncated ZIP entry data for ${entry.name}.`,
    });
  }

  if (entry.compressionMethod === 0) {
    return archive.bytes.subarray(dataStart, dataEnd);
  }
  if (entry.compressionMethod === 8) {
    return inflateRaw(
      archive.bytes,
      dataStart,
      dataEnd,
      entry.uncompressedSize,
    );
  }
  throw createPluginError(PluginError.InvalidResponse, {
    message: `Unsupported ZIP compression method (${entry.compressionMethod}) in EPUB.`,
  });
}

function extractZipText(archive: ZipArchive, rawPath: string): string | null {
  const entry = findZipEntry(archive, rawPath);
  if (!entry) return null;
  const data = extractZipEntry(archive, entry);
  return bytesToUtf8(data);
}

// ---------------------------------------------------------------------------
// Namespace-agnostic XML helpers for cheerio xmlMode
// ---------------------------------------------------------------------------

function localNameOf(tagOrAttr: string): string {
  const idx = tagOrAttr.indexOf(':');
  return (idx === -1 ? tagOrAttr : tagOrAttr.slice(idx + 1)).toLowerCase();
}

function getAttrByLocal(
  el: CheerioSelection,
  targetLocal: string,
): string | undefined {
  const node = el.get(0) as XmlNodeLike | undefined;
  if (!node || !node.attribs) return undefined;
  const keys = Object.keys(node.attribs);
  const target = targetLocal.toLowerCase();
  for (const key of keys) {
    if (localNameOf(key) === target) {
      return node.attribs[key];
    }
  }
  return undefined;
}

function getChildElements(
  $: CheerioRoot,
  parent: CheerioSelection,
  targetLocal?: string,
): CheerioSelection[] {
  const result: CheerioSelection[] = [];
  const target = targetLocal ? targetLocal.toLowerCase() : undefined;
  const node = parent.get(0) as XmlNodeLike | undefined;
  if (!node || !node.children) return result;
  for (const child of node.children) {
    if (child.type !== 'tag' || !child.name) continue;
    if (!target || localNameOf(child.name) === target) {
      result.push($(child as never));
    }
  }
  return result;
}

function getDescendantsByLocal(
  $: CheerioRoot,
  root: CheerioSelection,
  targetLocal: string,
): CheerioSelection[] {
  const result: CheerioSelection[] = [];
  const target = targetLocal.toLowerCase();
  const stack: XmlNodeLike[] = [];
  const rootNode = root.get(0) as XmlNodeLike | undefined;
  if (!rootNode) return result;
  if (rootNode.children) {
    for (let i = rootNode.children.length - 1; i >= 0; i--) {
      stack.push(rootNode.children[i]);
    }
  }
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.type === 'tag' && current.name) {
      if (localNameOf(current.name) === target) {
        result.push($(current as never));
      }
    }
    if (current.children) {
      for (let i = current.children.length - 1; i >= 0; i--) {
        stack.push(current.children[i]);
      }
    }
  }
  return result;
}

function findRootElement($: CheerioRoot, targetLocal: string) {
  const root = $.root();
  const children = getChildElements($, root, targetLocal);
  if (children.length > 0) return children[0];
  const all = getDescendantsByLocal($, root, targetLocal);
  return all.length > 0 ? all[0] : null;
}

// ---------------------------------------------------------------------------
// EPUB 2 & EPUB 3 parser
// ---------------------------------------------------------------------------

function extractPlainTextFromHtml(html: string): string {
  const $ = parseHTML(html);
  $('script, style, noscript').remove();
  return $.text().replace(/\s+/g, ' ').trim();
}

function normalizeChapterHtml(
  rawHtml: string,
  options: {
    baseUrl?: string;
    archive?: ZipArchive;
    chapterDir?: string;
    embedImages?: boolean;
    xmlMode?: boolean;
  },
): string {
  const xmlMode =
    options.xmlMode !== undefined
      ? options.xmlMode
      : /^\s*<\?xml/i.test(rawHtml) || /xmlns\s*=/i.test(rawHtml);

  const $ = parseHTML(rawHtml, { xmlMode });

  // Strip non-content elements
  $('script, style, link, meta, title, base, iframe, object, embed, noscript')
    .toArray()
    .forEach(el => {
      $(el).remove();
    });

  // Convert SVG <image> wrappers to standard <img> elements
  $('svg')
    .toArray()
    .forEach(svgEl => {
      const svg = $(svgEl);
      const imageEls = getDescendantsByLocal($, svg, 'image');
      if (imageEls.length === 1 && !svg.text().trim()) {
        const imgNode = imageEls[0];
        const href = getAttrByLocal(imgNode, 'href');
        if (href) {
          const replacement = $('<img />');
          replacement.attr('src', href);
          svg.replaceWith(replacement);
        }
      }
    });

  // Rewrite image src attributes
  $('img')
    .toArray()
    .forEach(imgEl => {
      const img = $(imgEl);
      const src = img.attr('src');
      if (!src) return;
      const trimmed = src.trim();
      if (/^data:/i.test(trimmed)) return;

      if (options.archive && options.chapterDir !== undefined) {
        if (/^https?:\/\//i.test(trimmed)) return;
        const resolved = resolveZipRelativePath(options.chapterDir, trimmed);
        if (options.embedImages !== false) {
          const entry = findZipEntry(options.archive, resolved);
          if (entry) {
            const imgBytes = extractZipEntry(options.archive, entry);
            const mime = getMimeType(entry.normalizedName, 'image/png');
            img.attr('src', `data:${mime};base64,${bytesToBase64(imgBytes)}`);
            return;
          }
        }
        img.attr('alt', img.attr('alt') || resolved);
        img.removeAttr('src');
      } else if (options.baseUrl) {
        img.attr('src', resolveAbsoluteUrl(trimmed, options.baseUrl));
      }
    });

  // Unwrap <a> tags while keeping inner formatting / images
  $('a')
    .toArray()
    .forEach(aEl => {
      const a = $(aEl);
      const contents = a.contents();
      if (contents.length === 0) {
        a.remove();
      } else {
        a.replaceWith(contents);
      }
    });

  // Remove empty self-closing non-void elements so HTML5 WebView renders safely
  $('*')
    .toArray()
    .forEach(el => {
      const node = el as unknown as XmlNodeLike;
      if (!node.name) return;
      const tag = node.name.toLowerCase();
      if (VOID_HTML_TAGS[tag]) return;
      if (
        tag === 'span' &&
        (!node.children || node.children.length === 0) &&
        !$(el).attr('id')
      ) {
        $(el).remove();
      }
    });

  const bodyCandidates = getDescendantsByLocal($, $.root(), 'body');
  const container = bodyCandidates.length > 0 ? bodyCandidates[0] : $.root();
  let outputHtml = container.html() || '';

  if (xmlMode) {
    // Expand self-closing non-void tags such as <div/> or <p/>
    outputHtml = outputHtml.replace(
      /<([a-zA-Z][\w:-]*)(\s[^>]*?)?\/>/g,
      (match, tagName: string, attrs?: string) => {
        if (VOID_HTML_TAGS[tagName.toLowerCase()]) {
          return match;
        }
        return `<${tagName}${attrs || ''}></${tagName}>`;
      },
    );
  }

  return outputHtml.trim();
}

function assertHasReadableContent(html: string, errorMessage?: string): string {
  const $ = parseHTML(html);
  const imgCount = $('img').length;
  $('script, style, noscript').remove();
  const text = $.text().replace(/\s+/g, ' ').trim();
  if (!text && imgCount === 0) {
    throw createPluginError(PluginError.EmptyContent, {
      message: errorMessage || PluginError.EmptyContent,
    });
  }
  return html;
}

function extractHeadingFromXhtml(xhtml: string): string {
  const $ = parseHTML(xhtml, { xmlMode: true });
  const headingTags = ['h1', 'h2', 'h3', 'title'];
  for (const headingTag of headingTags) {
    const matches = getDescendantsByLocal($, $.root(), headingTag);
    for (const match of matches) {
      const text = match.text().replace(/\s+/g, ' ').trim();
      if (text) return text;
    }
  }
  return '';
}

function parseNavTocTitles(
  archive: ZipArchive,
  navPath: string,
): Record<string, string> {
  const titles: Record<string, string> = {};
  const navText = extractZipText(archive, navPath);
  if (!navText) return titles;

  const navDir = getDirName(navPath);
  const $ = parseHTML(navText, { xmlMode: true });
  const navEls = getDescendantsByLocal($, $.root(), 'nav');

  let tocNav: CheerioSelection | null = null;
  for (const navEl of navEls) {
    const epubType = (getAttrByLocal(navEl, 'type') || '').toLowerCase();
    if (epubType.indexOf('toc') !== -1) {
      tocNav = navEl;
      break;
    }
  }
  if (!tocNav && navEls.length > 0) {
    tocNav = navEls[0];
  }
  if (!tocNav) return titles;

  const links = getDescendantsByLocal($, tocNav, 'a');
  for (const link of links) {
    const href = getAttrByLocal(link, 'href');
    const label = link.text().replace(/\s+/g, ' ').trim();
    if (!href || !label) continue;
    const resolved = resolveZipRelativePath(navDir, href);
    const decoded = normalizeZipPath(safeDecodeURIComponent(resolved));
    if (resolved && !titles[resolved]) titles[resolved] = label;
    if (decoded && !titles[decoded]) titles[decoded] = label;
  }
  return titles;
}

function parseNcxTocTitles(
  archive: ZipArchive,
  ncxPath: string,
): Record<string, string> {
  const titles: Record<string, string> = {};
  const ncxText = extractZipText(archive, ncxPath);
  if (!ncxText) return titles;

  const ncxDir = getDirName(ncxPath);
  const $ = parseHTML(ncxText, { xmlMode: true });
  const navPoints = getDescendantsByLocal($, $.root(), 'navpoint');

  for (const navPoint of navPoints) {
    const navLabels = getChildElements($, navPoint, 'navlabel');
    const contents = getChildElements($, navPoint, 'content');
    if (navLabels.length === 0 || contents.length === 0) continue;
    const textEls = getChildElements($, navLabels[0], 'text');
    const label =
      textEls.length > 0 ? textEls[0].text().replace(/\s+/g, ' ').trim() : '';
    const src = getAttrByLocal(contents[0], 'src');
    if (!label || !src) continue;
    const resolved = resolveZipRelativePath(ncxDir, src);
    const decoded = normalizeZipPath(safeDecodeURIComponent(resolved));
    if (resolved && !titles[resolved]) titles[resolved] = label;
    if (decoded && !titles[decoded]) titles[decoded] = label;
  }
  return titles;
}

function getEncryptedNonObfuscatedPaths(
  archive: ZipArchive,
): Record<string, boolean> {
  const encrypted: Record<string, boolean> = {};
  const encXml = extractZipText(archive, 'META-INF/encryption.xml');
  if (!encXml) return encrypted;

  const $ = parseHTML(encXml, { xmlMode: true });
  const dataEls = getDescendantsByLocal($, $.root(), 'encrypteddata');
  for (const dataEl of dataEls) {
    const methods = getDescendantsByLocal($, dataEl, 'encryptionmethod');
    const algorithm =
      methods.length > 0
        ? (getAttrByLocal(methods[0], 'algorithm') || '').trim().toLowerCase()
        : '';
    if (algorithm && FONT_OBFUSCATION_ALGORITHMS[algorithm]) {
      continue;
    }
    const refs = getDescendantsByLocal($, dataEl, 'cipherreference');
    for (const ref of refs) {
      const uri = getAttrByLocal(ref, 'uri');
      if (!uri) continue;
      const norm = normalizeZipPath(uri);
      const decoded = normalizeZipPath(safeDecodeURIComponent(uri));
      if (norm) encrypted[norm] = true;
      if (decoded) encrypted[decoded] = true;
    }
  }
  return encrypted;
}

function parseEpubArchive(url: string, bytes: Uint8Array): CachedEpub {
  const archive = parseZipArchive(bytes);
  const containerXml = extractZipText(archive, 'META-INF/container.xml');
  if (!containerXml) {
    throw createPluginError(PluginError.InvalidResponse, {
      message: 'EPUB is missing META-INF/container.xml.',
      url,
    });
  }

  const $container = parseHTML(containerXml, { xmlMode: true });
  const rootfiles = getDescendantsByLocal(
    $container,
    $container.root(),
    'rootfile',
  );
  let opfPath = '';
  for (const rootfile of rootfiles) {
    const fullPath = getAttrByLocal(rootfile, 'full-path');
    if (fullPath) {
      opfPath = normalizeZipPath(fullPath);
      break;
    }
  }
  if (!opfPath) {
    throw createPluginError(PluginError.InvalidResponse, {
      message: 'EPUB container.xml does not specify an OPF package file.',
      url,
    });
  }

  const opfXml = extractZipText(archive, opfPath);
  if (!opfXml) {
    throw createPluginError(PluginError.InvalidResponse, {
      message: `EPUB package file not found: ${opfPath}`,
      url,
    });
  }

  const opfDir = getDirName(opfPath);
  const $opf = parseHTML(opfXml, { xmlMode: true });
  const pkg = findRootElement($opf, 'package');
  if (!pkg) {
    throw createPluginError(PluginError.InvalidResponse, {
      message: 'Invalid EPUB OPF package document.',
      url,
    });
  }

  // Metadata
  const metadataEls = getChildElements($opf, pkg, 'metadata');
  let title = '';
  const authors: string[] = [];
  const subjects: string[] = [];
  let description = '';
  let publisher = '';
  let language = '';
  let pubDate = '';
  let coverMetaId = '';

  if (metadataEls.length > 0) {
    const meta = metadataEls[0];
    const titleEls = getDescendantsByLocal($opf, meta, 'title');
    if (titleEls.length > 0) {
      title = titleEls[0].text().replace(/\s+/g, ' ').trim();
    }
    const creatorEls = getDescendantsByLocal($opf, meta, 'creator');
    for (const creatorEl of creatorEls) {
      const c = creatorEl.text().replace(/\s+/g, ' ').trim();
      if (c && authors.indexOf(c) === -1) authors.push(c);
    }
    const descEls = getDescendantsByLocal($opf, meta, 'description');
    if (descEls.length > 0) {
      description = extractPlainTextFromHtml(descEls[0].text());
    }
    const subjEls = getDescendantsByLocal($opf, meta, 'subject');
    for (const subjEl of subjEls) {
      const s = subjEl.text().replace(/\s+/g, ' ').trim();
      if (s && subjects.indexOf(s) === -1) subjects.push(s);
    }
    const pubEls = getDescendantsByLocal($opf, meta, 'publisher');
    if (pubEls.length > 0) {
      publisher = pubEls[0].text().replace(/\s+/g, ' ').trim();
    }
    const langEls = getDescendantsByLocal($opf, meta, 'language');
    if (langEls.length > 0) {
      language = langEls[0].text().replace(/\s+/g, ' ').trim();
    }
    const dateEls = getDescendantsByLocal($opf, meta, 'date');
    if (dateEls.length > 0) {
      pubDate = dateEls[0].text().replace(/\s+/g, ' ').trim();
    }
    const metaTags = getChildElements($opf, meta, 'meta');
    for (const metaTag of metaTags) {
      const nameAttr = (getAttrByLocal(metaTag, 'name') || '').toLowerCase();
      if (nameAttr === 'cover') {
        coverMetaId = getAttrByLocal(metaTag, 'content') || '';
      }
    }
  }

  // Manifest
  const manifestById: Record<string, EpubManifestItem> = {};
  let navItem: EpubManifestItem | null = null;
  let ncxItem: EpubManifestItem | null = null;
  let coverPath: string | undefined;

  const manifestEls = getChildElements($opf, pkg, 'manifest');
  if (manifestEls.length > 0) {
    const items = getChildElements($opf, manifestEls[0], 'item');
    for (const itemEl of items) {
      const id = getAttrByLocal(itemEl, 'id') || '';
      const href = getAttrByLocal(itemEl, 'href') || '';
      const mediaType = (
        getAttrByLocal(itemEl, 'media-type') || ''
      ).toLowerCase();
      const properties = (
        getAttrByLocal(itemEl, 'properties') || ''
      ).toLowerCase();
      if (!id || !href) continue;

      const resolvedPath = resolveZipRelativePath(opfDir, href);
      const manifestItem: EpubManifestItem = {
        id,
        href,
        mediaType,
        properties,
        resolvedPath,
      };
      manifestById[id] = manifestItem;

      if (properties.split(/\s+/).indexOf('nav') !== -1) {
        navItem = manifestItem;
      }
      if (mediaType === 'application/x-dtbncx+xml') {
        ncxItem = manifestItem;
      }
      if (properties.split(/\s+/).indexOf('cover-image') !== -1) {
        coverPath = resolvedPath;
      }
    }
  }

  if (!coverPath && coverMetaId && manifestById[coverMetaId]) {
    coverPath = manifestById[coverMetaId].resolvedPath;
  }

  // Spine
  const spineEls = getChildElements($opf, pkg, 'spine');
  if (spineEls.length === 0) {
    throw createPluginError(PluginError.InvalidResponse, {
      message: 'EPUB package does not contain a spine.',
      url,
    });
  }
  const tocAttr = getAttrByLocal(spineEls[0], 'toc');
  if (!ncxItem && tocAttr && manifestById[tocAttr]) {
    ncxItem = manifestById[tocAttr];
  }

  // Resolve TOC titles (EPUB 3 nav preferred, supplemented by EPUB 2 NCX)
  const tocTitles: Record<string, string> = {};
  if (navItem) {
    const navTitles = parseNavTocTitles(archive, navItem.resolvedPath);
    const navKeys = Object.keys(navTitles);
    for (const navKey of navKeys) {
      tocTitles[navKey] = navTitles[navKey];
    }
  }
  if (ncxItem) {
    const ncxTitles = parseNcxTocTitles(archive, ncxItem.resolvedPath);
    const ncxKeys = Object.keys(ncxTitles);
    for (const ncxKey of ncxKeys) {
      if (!tocTitles[ncxKey]) {
        tocTitles[ncxKey] = ncxTitles[ncxKey];
      }
    }
  }

  const encryptedPaths = getEncryptedNonObfuscatedPaths(archive);
  const itemRefs = getChildElements($opf, spineEls[0], 'itemref');
  const spine: EpubSpineEntry[] = [];

  for (const itemRef of itemRefs) {
    const idref = getAttrByLocal(itemRef, 'idref');
    if (!idref || !manifestById[idref]) continue;
    const item = manifestById[idref];
    const decodedPath = normalizeZipPath(
      safeDecodeURIComponent(item.resolvedPath),
    );
    if (encryptedPaths[item.resolvedPath] || encryptedPaths[decodedPath]) {
      throw createPluginError(PluginError.InvalidResponse, {
        message: 'This EPUB is DRM-encrypted and cannot be read.',
        url,
      });
    }

    const zipEntry = findZipEntry(archive, item.resolvedPath);
    if (!zipEntry) continue;
    if ((zipEntry.flags & 1) !== 0) {
      throw createPluginError(PluginError.InvalidResponse, {
        message: 'This EPUB is DRM-encrypted and cannot be read.',
        url,
      });
    }

    let chapterTitle = tocTitles[item.resolvedPath] || tocTitles[decodedPath];
    if (!chapterTitle) {
      const rawText = extractZipText(archive, item.resolvedPath);
      if (rawText) {
        chapterTitle = extractHeadingFromXhtml(rawText);
      }
    }
    if (!chapterTitle) {
      chapterTitle = `Chapter ${spine.length + 1}`;
    }

    spine.push({
      title: chapterTitle,
      path: item.resolvedPath,
      mediaType: item.mediaType,
    });
  }

  const info: { label: string; value: string }[] = [];
  if (publisher) info.push({ label: 'Publisher', value: publisher });
  if (language) info.push({ label: 'Language', value: language });
  if (pubDate) info.push({ label: 'Published', value: pubDate });

  return {
    url,
    byteLength: bytes.length,
    archive,
    opfDir,
    novelMeta: {
      name: title || 'Untitled',
      author: authors.length > 0 ? authors.join(', ') : undefined,
      summary: description || undefined,
      genres: subjects.length > 0 ? subjects.join(', ') : undefined,
      info: info.length > 0 ? info : undefined,
    },
    spine,
    coverPath,
    lastUsed: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// OPDS 1.2 / 2.0 / Readium WebPub parsers
// ---------------------------------------------------------------------------

function normalizeRelList(rel: unknown): string[] {
  if (Array.isArray(rel)) {
    const out: string[] = [];
    for (const item of rel) {
      if (typeof item === 'string' && item.trim()) {
        out.push(item.trim().toLowerCase());
      }
    }
    return out;
  }
  if (typeof rel === 'string' && rel.trim()) {
    return rel
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(r => r.length > 0);
  }
  return [];
}

function hasRel(link: OpdsLink, target: string): boolean {
  const lower = target.toLowerCase();
  for (const r of link.rel) {
    if (r === lower) return true;
  }
  return false;
}

function hasRelContaining(link: OpdsLink, substring: string): boolean {
  const lower = substring.toLowerCase();
  for (const r of link.rel) {
    if (r.indexOf(lower) !== -1) return true;
  }
  return false;
}

function isImageLink(link: OpdsLink): boolean {
  return (
    hasRel(link, 'http://opds-spec.org/image') ||
    hasRel(link, 'http://opds-spec.org/image/thumbnail') ||
    hasRel(link, 'x-stanza-cover-image') ||
    hasRel(link, 'x-stanza-cover-image-thumbnail')
  );
}

function pickCoverFromLinks(links: OpdsLink[]): string | undefined {
  let thumbnail: string | undefined;
  for (const link of links) {
    if (
      hasRel(link, 'http://opds-spec.org/image') ||
      hasRel(link, 'x-stanza-cover-image')
    ) {
      return link.href;
    }
    if (
      !thumbnail &&
      (hasRel(link, 'http://opds-spec.org/image/thumbnail') ||
        hasRel(link, 'x-stanza-cover-image-thumbnail'))
    ) {
      thumbnail = link.href;
    }
  }
  return thumbnail;
}

function pickAcquisitionNovelPath(links: OpdsLink[]): string | null {
  let epubUrl = '';
  let webpubUrl = '';
  let htmlUrl = '';
  let textUrl = '';
  let pseUrl = '';
  let pseCount = 0;
  let fallbackUrl = '';

  for (const link of links) {
    const type = link.type.toLowerCase();
    const isAcq = hasRelContaining(link, 'opds-spec.org/acquisition');
    const isStream = hasRel(link, 'http://vaemendis.net/opds-pse/stream');

    if (
      type.indexOf('application/webpub+json') !== -1 ||
      (isAcq && type.indexOf('webpub') !== -1)
    ) {
      if (!webpubUrl) webpubUrl = link.href;
      continue;
    }
    if (isStream && link.count && link.count > 0) {
      if (!pseUrl) {
        pseUrl = link.href;
        pseCount = link.count;
      }
      continue;
    }
    if (
      type.indexOf('application/epub+zip') !== -1 ||
      (isAcq && /\.epub(?:[?#]|$)/i.test(link.href))
    ) {
      if (!epubUrl) epubUrl = link.href;
      continue;
    }
    if (
      isAcq &&
      (type.indexOf('text/html') !== -1 ||
        type.indexOf('application/xhtml+xml') !== -1)
    ) {
      if (!htmlUrl) htmlUrl = link.href;
      continue;
    }
    if (isAcq && type.indexOf('text/plain') !== -1) {
      if (!textUrl) textUrl = link.href;
      continue;
    }
    if (
      !fallbackUrl &&
      (hasRel(link, 'alternate') || hasRel(link, 'self')) &&
      !isImageLink(link)
    ) {
      if (
        type.indexOf('atom+xml') !== -1 ||
        type.indexOf('opds+json') !== -1 ||
        type.indexOf('webpub+json') !== -1 ||
        type.indexOf('html') !== -1 ||
        type === ''
      ) {
        fallbackUrl = link.href;
      }
    }
  }

  if (webpubUrl) return `webpub|${webpubUrl}`;
  if (epubUrl) return `epub|${epubUrl}`;
  if (htmlUrl) return `html|${htmlUrl}`;
  if (textUrl) return `text|${textUrl}`;
  if (pseUrl && pseCount > 0) return `pse|${pseCount}|${pseUrl}`;
  if (fallbackUrl) return `entry|${fallbackUrl}`;
  return null;
}

function isFeedNavigationLink(link: OpdsLink): boolean {
  if (isImageLink(link)) return false;
  if (
    hasRel(link, 'self') ||
    hasRel(link, 'start') ||
    hasRel(link, 'search') ||
    hasRel(link, 'next') ||
    hasRel(link, 'previous') ||
    hasRel(link, 'prev') ||
    hasRel(link, 'up') ||
    hasRel(link, 'first') ||
    hasRel(link, 'last') ||
    hasRelContaining(link, 'opds-spec.org/acquisition') ||
    hasRel(link, 'http://vaemendis.net/opds-pse/stream')
  ) {
    return false;
  }
  const type = link.type.toLowerCase();
  if (
    type.indexOf('atom+xml') !== -1 ||
    type.indexOf('opds+json') !== -1 ||
    type.indexOf('opds-catalog') !== -1 ||
    hasRel(link, 'subsection') ||
    hasRelContaining(link, 'opds-spec.org/sort/') ||
    hasRelContaining(link, 'opds-spec.org/featured')
  ) {
    return true;
  }
  return false;
}

function extractLocalizedString(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (isRecord(value)) {
    if (typeof value.en === 'string') return value.en.trim();
    const keys = Object.keys(value);
    for (const key of keys) {
      const candidate = value[key];
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim();
      }
    }
  }
  return '';
}

function extractNameList(value: unknown): string[] {
  const out: string[] = [];
  if (!value) return out;
  const items = Array.isArray(value) ? value : [value];
  for (const item of items) {
    let name = '';
    if (typeof item === 'string') {
      name = item.trim();
    } else if (isRecord(item)) {
      name = extractLocalizedString(item.name);
      if (!name && typeof item.sortAs === 'string') {
        name = item.sortAs.trim();
      }
    }
    if (name && out.indexOf(name) === -1) {
      out.push(name);
    }
  }
  return out;
}

function parseOpds1Link(
  el: CheerioSelection,
  baseUrl: string,
): OpdsLink | null {
  const rawHref = getAttrByLocal(el, 'href');
  if (!rawHref) return null;
  const countStr = getAttrByLocal(el, 'count');
  const count = countStr ? parseInt(countStr, 10) : undefined;
  const templated = rawHref.indexOf('{') !== -1;
  return {
    href: templated
      ? resolveTemplateBase(rawHref, baseUrl)
      : resolveAbsoluteUrl(rawHref, baseUrl),
    rel: normalizeRelList(getAttrByLocal(el, 'rel')),
    type: (getAttrByLocal(el, 'type') || '').trim(),
    title: (getAttrByLocal(el, 'title') || '').trim(),
    templated,
    count: count && !isNaN(count) ? count : undefined,
  };
}

function parseOpds1Entry(
  $: CheerioRoot,
  entryEl: CheerioSelection,
  baseUrl: string,
): OpdsEntryDetail {
  const titleEls = getChildElements($, entryEl, 'title');
  const name =
    titleEls.length > 0
      ? titleEls[0].text().replace(/\s+/g, ' ').trim()
      : 'Untitled';

  const linkEls = getChildElements($, entryEl, 'link');
  const links: OpdsLink[] = [];
  for (const linkEl of linkEls) {
    const parsed = parseOpds1Link(linkEl, baseUrl);
    if (parsed) links.push(parsed);
  }

  const authors: string[] = [];
  const authorEls = getChildElements($, entryEl, 'author');
  for (const authorEl of authorEls) {
    const nameEls = getChildElements($, authorEl, 'name');
    if (nameEls.length > 0) {
      const a = nameEls[0].text().replace(/\s+/g, ' ').trim();
      if (a && authors.indexOf(a) === -1) authors.push(a);
    }
  }

  const genres: string[] = [];
  const catEls = getChildElements($, entryEl, 'category');
  for (const catEl of catEls) {
    const label =
      getAttrByLocal(catEl, 'label') || getAttrByLocal(catEl, 'term');
    if (label && genres.indexOf(label.trim()) === -1) {
      genres.push(label.trim());
    }
  }

  let summary = '';
  const summaryEls = getChildElements($, entryEl, 'summary');
  if (summaryEls.length > 0) {
    summary = extractPlainTextFromHtml(summaryEls[0].text());
  }
  if (!summary) {
    const contentEls = getChildElements($, entryEl, 'content');
    if (contentEls.length > 0) {
      summary = extractPlainTextFromHtml(contentEls[0].text());
    }
  }

  const info: { label: string; value: string }[] = [];
  const pubEls = getChildElements($, entryEl, 'published');
  if (pubEls.length > 0) {
    const val = pubEls[0].text().trim();
    if (val) info.push({ label: 'Published', value: val });
  }
  const updEls = getChildElements($, entryEl, 'updated');
  if (updEls.length > 0) {
    const val = updEls[0].text().trim();
    if (val) info.push({ label: 'Updated', value: val });
  }
  const publisherEls = getChildElements($, entryEl, 'publisher');
  if (publisherEls.length > 0) {
    const val = publisherEls[0].text().trim();
    if (val) info.push({ label: 'Publisher', value: val });
  }

  const path = pickAcquisitionNovelPath(links) || '';
  const cover = pickCoverFromLinks(links);

  return {
    name: name || 'Untitled',
    path,
    cover,
    author: authors.length > 0 ? authors.join(', ') : undefined,
    summary: summary || undefined,
    genres: genres.length > 0 ? genres.join(', ') : undefined,
    status: NovelStatus.Unknown,
    info: info.length > 0 ? info : undefined,
    links,
  };
}

function parseOpds1Feed(xml: string, url: string): OpdsParsedFeed {
  const $ = parseHTML(xml, { xmlMode: true });
  const feedEl = findRootElement($, 'feed');
  if (!feedEl) {
    throw createPluginError(PluginError.InvalidResponse, {
      message: 'Response is not a valid OPDS 1.2 Atom feed.',
      url,
    });
  }

  const feedLinks: OpdsLink[] = [];
  const linkEls = getChildElements($, feedEl, 'link');
  let nextUrl: string | undefined;
  const searchLinks: OpdsLink[] = [];
  const navigationLinks: OpdsLink[] = [];

  for (const linkEl of linkEls) {
    const link = parseOpds1Link(linkEl, url);
    if (!link) continue;
    feedLinks.push(link);
    if (hasRel(link, 'next') && !nextUrl) {
      nextUrl = link.href;
    } else if (hasRel(link, 'search')) {
      searchLinks.push(link);
    } else if (isFeedNavigationLink(link)) {
      navigationLinks.push(link);
    }
  }

  const novels: Plugin.NovelItem[] = [];
  const entriesByPath: Record<string, OpdsEntryDetail> = {};
  const entryEls = getChildElements($, feedEl, 'entry');

  for (const entryEl of entryEls) {
    const detail = parseOpds1Entry($, entryEl, url);

    const hasAcquisition = detail.links.some(
      l =>
        hasRelContaining(l, 'opds-spec.org/acquisition') ||
        hasRel(l, 'http://vaemendis.net/opds-pse/stream') ||
        l.type.toLowerCase().indexOf('application/epub+zip') !== -1 ||
        l.type.toLowerCase().indexOf('application/webpub+json') !== -1,
    );

    if (hasAcquisition && detail.path) {
      const item: Plugin.NovelItem = {
        name: detail.name,
        path: detail.path,
      };
      if (detail.cover) item.cover = detail.cover;
      novels.push(item);
      entriesByPath[detail.path] = detail;
    } else {
      // Treat non-acquisition entry as a navigation link for auto-follow
      let addedNav = false;
      for (const link of detail.links) {
        if (isFeedNavigationLink(link)) {
          navigationLinks.push({
            ...link,
            title: link.title || detail.name,
          });
          addedNav = true;
          break;
        }
      }
      if (!addedNav && detail.path) {
        const item: Plugin.NovelItem = {
          name: detail.name,
          path: detail.path,
        };
        if (detail.cover) item.cover = detail.cover;
        novels.push(item);
        entriesByPath[detail.path] = detail;
      }
    }
  }

  return {
    kind: 'opds1',
    url,
    novels,
    navigationLinks,
    nextUrl,
    searchLinks,
    entriesByPath,
  };
}

function parseOpds2Links(raw: unknown, baseUrl: string): OpdsLink[] {
  if (!Array.isArray(raw)) return [];
  const out: OpdsLink[] = [];
  for (const obj of raw) {
    if (!isRecord(obj) || typeof obj.href !== 'string') continue;
    const rawHref = obj.href.trim();
    if (!rawHref) continue;
    const templated = Boolean(obj.templated) || rawHref.indexOf('{') !== -1;
    out.push({
      href: templated
        ? resolveTemplateBase(rawHref, baseUrl)
        : resolveAbsoluteUrl(rawHref, baseUrl),
      rel: normalizeRelList(obj.rel),
      type: typeof obj.type === 'string' ? obj.type.trim() : '',
      title: typeof obj.title === 'string' ? obj.title.trim() : '',
      templated,
    });
  }
  return out;
}

function resolveTemplateBase(href: string, baseUrl: string): string {
  if (/^https?:\/\//i.test(href)) return href;
  const braceIdx = href.indexOf('{');
  if (braceIdx === -1) return resolveAbsoluteUrl(href, baseUrl);
  const prefix = href.slice(0, braceIdx);
  const suffix = href.slice(braceIdx);
  return resolveAbsoluteUrl(prefix, baseUrl) + suffix;
}

function parseOpds2Publication(
  pub: Opds2Object,
  baseUrl: string,
): OpdsEntryDetail | null {
  const metadata = isRecord(pub.metadata) ? pub.metadata : {};
  const title = extractLocalizedString(metadata.title) || 'Untitled';
  const links = parseOpds2Links(pub.links, baseUrl);
  const images = parseOpds2Links(pub.images, baseUrl);
  const allLinks = links.concat(images);

  // If links contain an explicit self/alternate pointing to a WebPub manifest, prefer it
  const path = pickAcquisitionNovelPath(links);
  if (!path) return null;

  let cover: string | undefined;
  if (images.length > 0) {
    cover = images[0].href;
  } else {
    cover = pickCoverFromLinks(allLinks);
  }

  const authors = extractNameList(metadata.author);
  const genres = extractNameList(metadata.subject);
  const description = extractLocalizedString(metadata.description);
  const publisher = extractNameList(metadata.publisher).join(', ');
  const language = extractNameList(metadata.language).join(', ');

  const info: { label: string; value: string }[] = [];
  if (publisher) info.push({ label: 'Publisher', value: publisher });
  if (language) info.push({ label: 'Language', value: language });
  if (typeof metadata.published === 'string' && metadata.published.trim()) {
    info.push({ label: 'Published', value: metadata.published.trim() });
  }
  if (typeof metadata.modified === 'string' && metadata.modified.trim()) {
    info.push({ label: 'Modified', value: metadata.modified.trim() });
  }

  return {
    name: title,
    path,
    cover,
    author: authors.length > 0 ? authors.join(', ') : undefined,
    summary: description ? extractPlainTextFromHtml(description) : undefined,
    genres: genres.length > 0 ? genres.join(', ') : undefined,
    status: NovelStatus.Unknown,
    info: info.length > 0 ? info : undefined,
    links,
  };
}

function parseOpds2Feed(jsonText: string, url: string): OpdsParsedFeed {
  let data: unknown;
  try {
    data = JSON.parse(jsonText);
  } catch {
    throw createPluginError(PluginError.InvalidResponse, {
      message: 'Failed to parse OPDS 2.0 JSON feed.',
      url,
    });
  }
  if (!isRecord(data)) {
    throw createPluginError(PluginError.InvalidResponse, {
      message: 'OPDS 2.0 response must be a JSON object.',
      url,
    });
  }

  const links = parseOpds2Links(data.links, url);
  const navigation = parseOpds2Links(data.navigation, url);
  let nextUrl: string | undefined;
  const searchLinks: OpdsLink[] = [];
  const navigationLinks: OpdsLink[] = navigation.slice();

  for (const link of links) {
    if (hasRel(link, 'next') && !nextUrl) {
      nextUrl = link.href;
    } else if (hasRel(link, 'search')) {
      searchLinks.push(link);
    } else if (isFeedNavigationLink(link)) {
      navigationLinks.push(link);
    }
  }

  const novels: Plugin.NovelItem[] = [];
  const entriesByPath: Record<string, OpdsEntryDetail> = {};
  const seenPaths: Record<string, boolean> = {};

  const addPublications = (rawList: unknown) => {
    if (!Array.isArray(rawList)) return;
    for (const pub of rawList) {
      if (!isRecord(pub)) continue;
      const detail = parseOpds2Publication(pub, url);
      if (!detail || seenPaths[detail.path]) continue;
      seenPaths[detail.path] = true;
      const item: Plugin.NovelItem = {
        name: detail.name,
        path: detail.path,
      };
      if (detail.cover) item.cover = detail.cover;
      novels.push(item);
      entriesByPath[detail.path] = detail;
    }
  };

  addPublications(data.publications);

  if (Array.isArray(data.groups)) {
    for (const group of data.groups) {
      if (!isRecord(group)) continue;
      addPublications(group.publications);
      const groupNav = parseOpds2Links(group.navigation, url);
      for (const nav of groupNav) {
        navigationLinks.push(nav);
      }
      const groupLinks = parseOpds2Links(group.links, url);
      const groupMeta = isRecord(group.metadata) ? group.metadata : {};
      const groupTitle = extractLocalizedString(groupMeta.title);
      for (const link of groupLinks) {
        if (!hasRel(link, 'next') && !hasRel(link, 'search')) {
          navigationLinks.push({
            ...link,
            title: link.title || groupTitle,
          });
        }
      }
    }
  }

  const isWebPub =
    Array.isArray(data.readingOrder) &&
    !Array.isArray(data.publications) &&
    !Array.isArray(data.groups);

  return {
    kind: isWebPub ? 'webpub' : 'opds2',
    url,
    novels,
    navigationLinks,
    nextUrl,
    searchLinks,
    entriesByPath,
  };
}

type TocNode = {
  title?: string;
  href?: string;
  children?: TocNode[];
};

function flattenToc(nodes: unknown): TocNode[] {
  if (!Array.isArray(nodes)) return [];
  const out: TocNode[] = [];
  for (const item of nodes) {
    if (!isRecord(item)) continue;
    const node: TocNode = {
      title: typeof item.title === 'string' ? item.title.trim() : undefined,
      href: typeof item.href === 'string' ? item.href.trim() : undefined,
    };
    out.push(node);
    if (Array.isArray(item.children)) {
      const nested = flattenToc(item.children);
      for (const nestedItem of nested) {
        out.push(nestedItem);
      }
    }
  }
  return out;
}

function parseWebPubManifest(
  jsonText: string,
  manifestUrl: string,
  novelPath: string,
): Plugin.SourceNovel {
  let data: unknown;
  try {
    data = JSON.parse(jsonText);
  } catch {
    throw createPluginError(PluginError.InvalidResponse, {
      message: 'Failed to parse Readium WebPub manifest.',
      url: manifestUrl,
    });
  }
  if (!isRecord(data)) {
    throw createPluginError(PluginError.InvalidResponse, {
      message: 'Invalid Readium WebPub manifest.',
      url: manifestUrl,
    });
  }

  const metadata = isRecord(data.metadata) ? data.metadata : {};
  const title = extractLocalizedString(metadata.title) || 'Untitled';
  const authors = extractNameList(metadata.author);
  const genres = extractNameList(metadata.subject);
  const description = extractLocalizedString(metadata.description);
  const images = parseOpds2Links(data.images, manifestUrl);
  const cover = images.length > 0 ? images[0].href : undefined;

  const toc = flattenToc(data.toc);
  const tocMap: Record<string, string> = {};
  for (const entry of toc) {
    if (!entry.href || !entry.title) continue;
    const abs = resolveAbsoluteUrl(entry.href, manifestUrl).split('#')[0];
    if (!tocMap[abs]) tocMap[abs] = entry.title;
  }

  const readingOrder = Array.isArray(data.readingOrder)
    ? data.readingOrder
    : [];
  const chapters: Plugin.ChapterItem[] = [];
  for (const item of readingOrder) {
    if (!isRecord(item) || typeof item.href !== 'string') continue;
    const chapterUrl = resolveAbsoluteUrl(item.href, manifestUrl);
    const key = chapterUrl.split('#')[0];
    const chapterTitle =
      (typeof item.title === 'string' && item.title.trim()) ||
      tocMap[key] ||
      `Chapter ${chapters.length + 1}`;
    chapters.push({
      name: chapterTitle,
      path: `webpub-ch|${chapterUrl}`,
      chapterNumber: chapters.length + 1,
    });
  }

  const novel: Plugin.SourceNovel = {
    path: novelPath,
    name: title,
    status: NovelStatus.Unknown,
    chapters,
  };
  if (cover) novel.cover = cover;
  if (authors.length > 0) novel.author = authors.join(', ');
  if (description) novel.summary = extractPlainTextFromHtml(description);
  if (genres.length > 0) novel.genres = genres.join(', ');
  return novel;
}

function chooseNavigationLink(
  links: OpdsLink[],
  mode: string,
  visited: Record<string, boolean>,
): OpdsLink | null {
  const candidates = links.filter(l => !visited[l.href]);
  if (candidates.length === 0) return null;

  const scoreLink = (link: OpdsLink): number => {
    const label =
      `${link.title} ${link.href} ${link.rel.join(' ')}`.toLowerCase();
    let score = 0;
    if (mode === 'latest') {
      if (hasRel(link, 'http://opds-spec.org/sort/new')) score += 100;
      if (/\b(new|latest|recent|updated|newly|added)\b/.test(label))
        score += 60;
      if (/\b(all|books|catalog)\b/.test(label)) score += 10;
    } else if (mode === 'popular') {
      if (hasRel(link, 'http://opds-spec.org/sort/popular')) score += 100;
      if (hasRelContaining(link, 'opds-spec.org/featured')) score += 90;
      if (/\b(popular|featured|best|top|trending|recommended)\b/.test(label)) {
        score += 60;
      }
      if (/\b(all|books|catalog)\b/.test(label)) score += 10;
    } else if (mode === 'all') {
      if (/\b(all|catalog|books|titles|alphabetical)\b/.test(label))
        score += 80;
    } else {
      // auto
      if (hasRel(link, 'http://opds-spec.org/sort/popular')) score += 90;
      if (hasRelContaining(link, 'opds-spec.org/featured')) score += 80;
      if (/\b(popular|featured|best|top)\b/.test(label)) score += 60;
      if (hasRel(link, 'http://opds-spec.org/sort/new')) score += 50;
      if (/\b(new|latest|recent)\b/.test(label)) score += 40;
      if (/\b(all|books|catalog|titles)\b/.test(label)) score += 30;
    }
    if (link.type.toLowerCase().indexOf('kind=acquisition') !== -1) score += 25;
    if (hasRelContaining(link, 'opds-spec.org/acquisition')) score += 20;
    if (/\b(author|authors|tag|tags|series|subject|publisher)\b/.test(label)) {
      score -= 15;
    }
    return score;
  };

  let best = candidates[0];
  let bestScore = scoreLink(best);
  for (let i = 1; i < candidates.length; i++) {
    const score = scoreLink(candidates[i]);
    if (score > bestScore) {
      bestScore = score;
      best = candidates[i];
    }
  }
  return best;
}

function isLikelyJsonResponse(contentType: string, text: string): boolean {
  const ct = contentType.toLowerCase();
  if (ct.indexOf('json') !== -1) return true;
  if (ct.indexOf('xml') !== -1) return false;
  return text.trimStart().charAt(0) === '{';
}

// ---------------------------------------------------------------------------
// Plugin class
// ---------------------------------------------------------------------------

class OpdsPlugin implements Plugin.PluginBase {
  id = 'opds';
  name = 'OPDS';
  icon = 'src/multi/opds/icon.png';
  site = 'https://opds.io';
  version = '1.0.0';
  imageRequestInit: Plugin.ImageRequestInit = { headers: {} };

  private epubCache: CachedEpub[] = [];
  private paginationCache: Record<string, PaginationCacheEntry> = {};
  private entryMetaCache: Record<string, OpdsEntryDetail> = {};
  private searchTemplateCache: Record<string, OpdsLink[]> = {};

  private readSettings(): OpdsSettings {
    const rawUrl = String(storage.get('feedUrl') || '').trim();
    const rawAuth = String(storage.get('authType') || 'auto').trim();
    const authType: OpdsSettings['authType'] =
      rawAuth === 'none' ||
      rawAuth === 'basic' ||
      rawAuth === 'bearer' ||
      rawAuth === 'apikey'
        ? rawAuth
        : 'auto';
    const embedRaw = storage.get('embedEpubImages');
    const splitRaw = storage.get('splitEpubChapters');
    const settings: OpdsSettings = {
      feedUrl: rawUrl,
      authType,
      username: String(storage.get('username') || ''),
      password: String(storage.get('password') || ''),
      popularFeedPath: String(storage.get('popularFeedPath') || '').trim(),
      latestFeedPath: String(storage.get('latestFeedPath') || '').trim(),
      embedEpubImages: embedRaw === undefined ? true : Boolean(embedRaw),
      splitEpubChapters: splitRaw === undefined ? true : Boolean(splitRaw),
    };
    this.syncImageHeaders(settings);
    return settings;
  }

  private buildAuthHeaders(settings: OpdsSettings): Record<string, string> {
    const headers: Record<string, string> = {};
    let mode = settings.authType;
    if (mode === 'auto') {
      mode = settings.username || settings.password ? 'basic' : 'none';
    }
    if (mode === 'basic' && (settings.username || settings.password)) {
      headers.Authorization = `Basic ${utf8ToBase64(`${settings.username}:${settings.password}`)}`;
    } else if (mode === 'bearer' && settings.password) {
      headers.Authorization = `Bearer ${settings.password}`;
    } else if (mode === 'apikey' && settings.password) {
      headers['X-API-Key'] = settings.password;
    }
    return headers;
  }

  private syncImageHeaders(settings: OpdsSettings): void {
    if (!this.imageRequestInit.headers) {
      this.imageRequestInit.headers = {};
    }
    const headers = this.imageRequestInit.headers;
    delete headers.Authorization;
    delete headers['X-API-Key'];
    const authHeaders = this.buildAuthHeaders(settings);
    const keys = Object.keys(authHeaders);
    for (const key of keys) {
      headers[key] = authHeaders[key];
    }
  }

  private requireFeedUrl(settings: OpdsSettings): string {
    if (!settings.feedUrl) {
      throw createPluginError(PluginError.InvalidResponse, {
        message:
          'OPDS Catalog URL is not configured. Open plugin settings to set your OPDS feed URL.',
      });
    }
    if (!/^https?:\/\//i.test(settings.feedUrl)) {
      throw createPluginError(PluginError.InvalidResponse, {
        message: 'OPDS Catalog URL must start with http:// or https://.',
      });
    }
    return settings.feedUrl;
  }

  private async fetchRaw(
    url: string,
    settings: OpdsSettings,
    accept?: string,
    options?: {
      search?: boolean;
      notFoundCode?: (typeof PluginError)[keyof typeof PluginError];
    },
  ): Promise<Response> {
    const headers = this.buildAuthHeaders(settings);
    headers.Accept =
      accept ||
      'application/opds+json, application/atom+xml;q=0.9, application/xml;q=0.8, application/json;q=0.8, */*;q=0.5';
    const res = await fetchApi(url, { headers });
    return checkResponse(res, {
      search: options?.search,
      notFoundCode: options?.notFoundCode,
    });
  }

  private async fetchBytes(
    url: string,
    settings: OpdsSettings,
    accept: string,
    notFoundCode?: (typeof PluginError)[keyof typeof PluginError],
  ): Promise<Uint8Array> {
    const res = await this.fetchRaw(url, settings, accept, { notFoundCode });
    if (typeof res.arrayBuffer === 'function') {
      const buf = await res.arrayBuffer();
      return new Uint8Array(buf);
    }
    if (typeof res.blob === 'function' && typeof FileReader !== 'undefined') {
      const blob = await res.blob();
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const fr = new FileReader();
        fr.onloadend = () => resolve(String(fr.result || ''));
        fr.onerror = () =>
          reject(
            createPluginError(PluginError.NetworkError, {
              message: 'Failed to read binary response.',
              url,
            }),
          );
        fr.readAsDataURL(blob);
      });
      const comma = dataUrl.indexOf(',');
      return comma === -1
        ? new Uint8Array(0)
        : base64ToBytes(dataUrl.slice(comma + 1));
    }
    throw createPluginError(PluginError.InvalidResponse, {
      message: 'Runtime cannot read binary EPUB responses.',
      url,
    });
  }

  private async fetchAndParseFeed(
    url: string,
    settings: OpdsSettings,
    options?: { search?: boolean },
  ): Promise<OpdsParsedFeed> {
    const res = await this.fetchRaw(url, settings, undefined, {
      search: options?.search,
    });
    if (options?.search && res.status === 404) {
      return {
        kind: 'opds1',
        url,
        novels: [],
        navigationLinks: [],
        searchLinks: [],
        entriesByPath: {},
      };
    }
    const contentType = res.headers.get('content-type') || '';
    const text = await res.text();
    const feed = isLikelyJsonResponse(contentType, text)
      ? parseOpds2Feed(text, res.url || url)
      : parseOpds1Feed(text, res.url || url);

    const entryKeys = Object.keys(feed.entriesByPath);
    for (const key of entryKeys) {
      this.entryMetaCache[key] = feed.entriesByPath[key];
    }
    if (feed.searchLinks.length > 0) {
      this.searchTemplateCache[settings.feedUrl] = feed.searchLinks;
    }
    return feed;
  }

  private async resolveAcquisitionFeed(
    startUrl: string,
    mode: string,
    allowAutoFollow: boolean,
    settings: OpdsSettings,
  ): Promise<OpdsParsedFeed> {
    let currentUrl = startUrl;
    const visited: Record<string, boolean> = {};
    let feed = await this.fetchAndParseFeed(currentUrl, settings);
    visited[currentUrl] = true;
    visited[feed.url] = true;

    if (!allowAutoFollow) {
      return feed;
    }

    let depth = 0;
    while (
      feed.novels.length === 0 &&
      feed.navigationLinks.length > 0 &&
      depth < MAX_NAV_DEPTH
    ) {
      const nextLink = chooseNavigationLink(
        feed.navigationLinks,
        mode,
        visited,
      );
      if (!nextLink) break;
      currentUrl = nextLink.href;
      visited[currentUrl] = true;
      feed = await this.fetchAndParseFeed(currentUrl, settings);
      visited[feed.url] = true;
      depth++;
    }
    return feed;
  }

  private async loadPaginatedFeed(
    cacheKey: string,
    pageNo: number,
    fetchFirstPage: () => Promise<OpdsParsedFeed>,
    settings: OpdsSettings,
    isSearch = false,
  ): Promise<OpdsParsedFeed | null> {
    if (pageNo <= 1) {
      const firstFeed = await fetchFirstPage();
      this.paginationCache[cacheKey] = {
        pages: {
          1: firstFeed.url,
          2: firstFeed.nextUrl || null,
        },
        lastPageLoaded: 1,
      };
      return firstFeed;
    }

    let cache = this.paginationCache[cacheKey];
    if (!cache) {
      const firstFeed = await fetchFirstPage();
      cache = {
        pages: {
          1: firstFeed.url,
          2: firstFeed.nextUrl || null,
        },
        lastPageLoaded: 1,
      };
      this.paginationCache[cacheKey] = cache;
    }

    while (cache.lastPageLoaded < pageNo) {
      const targetPage = cache.lastPageLoaded + 1;
      const targetUrl = cache.pages[targetPage];
      if (!targetUrl) return null;
      const nextFeed = await this.fetchAndParseFeed(targetUrl, settings, {
        search: isSearch,
      });
      cache.pages[targetPage] = nextFeed.url;
      cache.pages[targetPage + 1] = nextFeed.nextUrl || null;
      cache.lastPageLoaded = targetPage;
      if (targetPage === pageNo) {
        return nextFeed;
      }
    }

    const urlForPage = cache.pages[pageNo];
    if (!urlForPage) return null;
    return await this.fetchAndParseFeed(urlForPage, settings, {
      search: isSearch,
    });
  }

  private async getEpub(
    epubUrl: string,
    settings: OpdsSettings,
  ): Promise<CachedEpub> {
    for (const cached of this.epubCache) {
      if (cached.url === epubUrl) {
        cached.lastUsed = Date.now();
        return cached;
      }
    }

    const bytes = await this.fetchBytes(
      epubUrl,
      settings,
      'application/epub+zip, application/octet-stream, */*;q=0.5',
      PluginError.NovelNotFound,
    );
    const parsed = parseEpubArchive(epubUrl, bytes);
    this.epubCache.push(parsed);

    // Enforce bounded LRU cache (max 2 books / 32 MB)
    const getTotalBytes = () => {
      let sum = 0;
      for (const cached of this.epubCache) {
        sum += cached.byteLength;
      }
      return sum;
    };
    while (
      this.epubCache.length > 1 &&
      (this.epubCache.length > MAX_EPUB_CACHE_BOOKS ||
        getTotalBytes() > MAX_EPUB_CACHE_BYTES)
    ) {
      let oldestIdx = 0;
      for (let i = 1; i < this.epubCache.length; i++) {
        if (this.epubCache[i].lastUsed < this.epubCache[oldestIdx].lastUsed) {
          oldestIdx = i;
        }
      }
      this.epubCache.splice(oldestIdx, 1);
    }

    return parsed;
  }

  private async discoverSearchTemplates(
    settings: OpdsSettings,
  ): Promise<OpdsLink[]> {
    const feedUrl = this.requireFeedUrl(settings);
    let searchLinks = this.searchTemplateCache[feedUrl];
    if (!searchLinks || searchLinks.length === 0) {
      const rootFeed = await this.fetchAndParseFeed(feedUrl, settings);
      searchLinks = rootFeed.searchLinks;
      if (searchLinks.length === 0 && rootFeed.navigationLinks.length > 0) {
        const navFeed = await this.resolveAcquisitionFeed(
          feedUrl,
          'auto',
          true,
          settings,
        );
        searchLinks = navFeed.searchLinks;
      }
    }
    this.searchTemplateCache[feedUrl] = searchLinks;
    return searchLinks;
  }

  private async resolveSearchUrl(
    searchTerm: string,
    settings: OpdsSettings,
  ): Promise<string | null> {
    const searchLinks = await this.discoverSearchTemplates(settings);
    for (const link of searchLinks) {
      const type = link.type.toLowerCase();
      if (link.templated || link.href.indexOf('{') !== -1) {
        return expandUrlTemplate(link.href, searchTerm);
      }
      if (type.indexOf('opensearchdescription') !== -1) {
        const res = await this.fetchRaw(
          link.href,
          settings,
          'application/opensearchdescription+xml, application/xml, */*;q=0.5',
        );
        const xml = await res.text();
        const $ = parseHTML(xml, { xmlMode: true });
        const urlEls = getDescendantsByLocal($, $.root(), 'url');
        let bestTemplate = '';
        for (const urlEl of urlEls) {
          const tpl = getAttrByLocal(urlEl, 'template');
          const urlType = (getAttrByLocal(urlEl, 'type') || '').toLowerCase();
          if (!tpl) continue;
          if (
            urlType.indexOf('atom+xml') !== -1 ||
            urlType.indexOf('opds+json') !== -1
          ) {
            bestTemplate = tpl;
            break;
          }
          if (!bestTemplate) bestTemplate = tpl;
        }
        if (bestTemplate) {
          return expandUrlTemplate(
            resolveTemplateBase(bestTemplate, res.url || link.href),
            searchTerm,
          );
        }
      }
      if (type.indexOf('atom+xml') !== -1 || type.indexOf('opds+json') !== -1) {
        const sep = link.href.indexOf('?') === -1 ? '?' : '&';
        return `${link.href}${sep}query=${encodeURIComponent(searchTerm)}`;
      }
    }
    return null;
  }

  async popularNovels(
    pageNo: number,
    options: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const settings = this.readSettings();
    const feedUrl = this.requireFeedUrl(settings);

    const sectionFilter = String(options?.filters?.section?.value || 'auto');
    const subfeedInput = String(
      options?.filters?.subfeedUrl?.value || '',
    ).trim();
    const mode = options?.showLatestNovels ? 'latest' : sectionFilter;

    let startUrl = feedUrl;
    let allowAutoFollow = mode !== 'direct';

    if (subfeedInput) {
      startUrl = resolveAbsoluteUrl(subfeedInput, feedUrl);
      allowAutoFollow = mode !== 'direct';
    } else if (mode === 'latest' && settings.latestFeedPath) {
      startUrl = resolveAbsoluteUrl(settings.latestFeedPath, feedUrl);
      allowAutoFollow = false;
    } else if (
      (mode === 'popular' || mode === 'auto') &&
      settings.popularFeedPath
    ) {
      startUrl = resolveAbsoluteUrl(settings.popularFeedPath, feedUrl);
      allowAutoFollow = false;
    }

    const cacheKey = `${settings.feedUrl}|${mode}|${startUrl}|${allowAutoFollow}`;
    const feed = await this.loadPaginatedFeed(
      cacheKey,
      pageNo,
      () =>
        this.resolveAcquisitionFeed(startUrl, mode, allowAutoFollow, settings),
      settings,
    );
    return feed ? feed.novels : [];
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const settings = this.readSettings();
    this.requireFeedUrl(settings);

    const query = searchTerm.trim();
    if (!query) return [];

    const searchUrl = await this.resolveSearchUrl(query, settings);
    if (searchUrl) {
      const cacheKey = `search|${settings.feedUrl}|${searchUrl}`;
      const feed = await this.loadPaginatedFeed(
        cacheKey,
        pageNo,
        () => this.fetchAndParseFeed(searchUrl, settings, { search: true }),
        settings,
        true,
      );
      return feed ? feed.novels : [];
    }

    // Client-side fallback when catalog advertises no search endpoint
    if (pageNo > 1) return [];
    const fallbackFeed = await this.resolveAcquisitionFeed(
      settings.feedUrl,
      'auto',
      true,
      settings,
    );
    const needle = query.toLowerCase();
    return fallbackFeed.novels.filter(novel => {
      if (novel.name.toLowerCase().indexOf(needle) !== -1) return true;
      const meta = this.entryMetaCache[novel.path];
      if (!meta) return false;
      return (
        (meta.author || '').toLowerCase().indexOf(needle) !== -1 ||
        (meta.genres || '').toLowerCase().indexOf(needle) !== -1
      );
    });
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const settings = this.readSettings();
    const cachedMeta = this.entryMetaCache[novelPath];

    if (novelPath.indexOf('webpub|') === 0) {
      const manifestUrl = novelPath.slice('webpub|'.length);
      const res = await this.fetchRaw(
        manifestUrl,
        settings,
        'application/webpub+json, application/json, */*;q=0.5',
        { notFoundCode: PluginError.NovelNotFound },
      );
      const text = await res.text();
      return parseWebPubManifest(text, res.url || manifestUrl, novelPath);
    }

    if (novelPath.indexOf('epub|') === 0) {
      const epubUrl = novelPath.slice('epub|'.length);
      const epub = await this.getEpub(epubUrl, settings);
      const chapters: Plugin.ChapterItem[] = [];

      if (settings.splitEpubChapters && epub.spine.length > 0) {
        for (let i = 0; i < epub.spine.length; i++) {
          const item = epub.spine[i];
          chapters.push({
            name: item.title,
            path: `epub-ch|${epubUrl}::${item.path}`,
            chapterNumber: i + 1,
          });
        }
      } else {
        chapters.push({
          name: epub.novelMeta.name || cachedMeta?.name || 'Full Book',
          path: `epub-all|${epubUrl}`,
          chapterNumber: 1,
        });
      }

      const novel: Plugin.SourceNovel = {
        path: novelPath,
        name: cachedMeta?.name || epub.novelMeta.name || 'Untitled',
        status: cachedMeta?.status || NovelStatus.Completed,
        chapters,
      };
      if (cachedMeta?.cover) novel.cover = cachedMeta.cover;
      if (cachedMeta?.author || epub.novelMeta.author) {
        novel.author = cachedMeta?.author || epub.novelMeta.author;
      }
      if (cachedMeta?.summary || epub.novelMeta.summary) {
        novel.summary = cachedMeta?.summary || epub.novelMeta.summary;
      }
      if (cachedMeta?.genres || epub.novelMeta.genres) {
        novel.genres = cachedMeta?.genres || epub.novelMeta.genres;
      }
      if (cachedMeta?.info || epub.novelMeta.info) {
        novel.info = cachedMeta?.info || epub.novelMeta.info;
      }
      return novel;
    }

    if (novelPath.indexOf('pse|') === 0) {
      const rest = novelPath.slice(4);
      const sep = rest.indexOf('|');
      const count = sep === -1 ? 0 : parseInt(rest.slice(0, sep), 10);
      const streamUrl = sep === -1 ? rest : rest.slice(sep + 1);
      const chapters: Plugin.ChapterItem[] = [];
      for (let i = 0; i < count; i++) {
        const pageUrl = streamUrl
          .replace(/\{pageNumber\}|%7BpageNumber%7D/gi, String(i))
          .replace(/[?&][^=&]*=(?:\{[^}]+\}|%7B[^%]+%7D)/g, '')
          .replace(/\{[^}]+\}|%7B[^%]+%7D/g, '');
        chapters.push({
          name: `Page ${i + 1}`,
          path: `pse-ch|${pageUrl}`,
          chapterNumber: i + 1,
        });
      }
      const novel: Plugin.SourceNovel = {
        path: novelPath,
        name: cachedMeta?.name || 'Untitled',
        status: cachedMeta?.status || NovelStatus.Unknown,
        chapters,
      };
      if (cachedMeta?.cover) novel.cover = cachedMeta.cover;
      if (cachedMeta?.author) novel.author = cachedMeta.author;
      if (cachedMeta?.summary) novel.summary = cachedMeta.summary;
      if (cachedMeta?.genres) novel.genres = cachedMeta.genres;
      return novel;
    }

    if (novelPath.indexOf('html|') === 0) {
      const htmlUrl = novelPath.slice('html|'.length);
      const novel: Plugin.SourceNovel = {
        path: novelPath,
        name: cachedMeta?.name || 'Untitled',
        status: cachedMeta?.status || NovelStatus.Completed,
        chapters: [
          {
            name: cachedMeta?.name || 'Full Text',
            path: `html-ch|${htmlUrl}`,
            chapterNumber: 1,
          },
        ],
      };
      if (cachedMeta?.cover) novel.cover = cachedMeta.cover;
      if (cachedMeta?.author) novel.author = cachedMeta.author;
      if (cachedMeta?.summary) novel.summary = cachedMeta.summary;
      if (cachedMeta?.genres) novel.genres = cachedMeta.genres;
      return novel;
    }

    if (novelPath.indexOf('text|') === 0) {
      const textUrl = novelPath.slice('text|'.length);
      const novel: Plugin.SourceNovel = {
        path: novelPath,
        name: cachedMeta?.name || 'Untitled',
        status: cachedMeta?.status || NovelStatus.Completed,
        chapters: [
          {
            name: cachedMeta?.name || 'Full Text',
            path: `text-ch|${textUrl}`,
            chapterNumber: 1,
          },
        ],
      };
      if (cachedMeta?.cover) novel.cover = cachedMeta.cover;
      if (cachedMeta?.author) novel.author = cachedMeta.author;
      if (cachedMeta?.summary) novel.summary = cachedMeta.summary;
      if (cachedMeta?.genres) novel.genres = cachedMeta.genres;
      return novel;
    }

    // Fallback for entry| or raw URL
    const targetUrl = unwrapPath(novelPath);
    const res = await this.fetchRaw(targetUrl, settings, undefined, {
      notFoundCode: PluginError.NovelNotFound,
    });
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const resolvedUrl = res.url || targetUrl;

    if (
      contentType.indexOf('application/epub+zip') !== -1 ||
      /\.epub(?:[?#]|$)/i.test(resolvedUrl)
    ) {
      return await this.parseNovel(`epub|${resolvedUrl}`);
    }

    const body = await res.text();
    if (isLikelyJsonResponse(contentType, body)) {
      let json: unknown;
      try {
        json = JSON.parse(body);
      } catch {
        throw createPluginError(PluginError.InvalidResponse, {
          message: 'Invalid JSON novel response.',
          url: resolvedUrl,
        });
      }
      if (isRecord(json) && Array.isArray(json.readingOrder)) {
        return parseWebPubManifest(body, resolvedUrl, novelPath);
      }
      if (isRecord(json) && Array.isArray(json.links)) {
        const pub = parseOpds2Publication(json, resolvedUrl);
        if (pub && pub.path && pub.path !== novelPath) {
          this.entryMetaCache[pub.path] = pub;
          return await this.parseNovel(pub.path);
        }
      }
    } else if (
      contentType.indexOf('atom+xml') !== -1 ||
      contentType.indexOf('xml') !== -1
    ) {
      const $ = parseHTML(body, { xmlMode: true });
      const entryEl = findRootElement($, 'entry');
      if (entryEl) {
        const detail = parseOpds1Entry($, entryEl, resolvedUrl);
        if (
          detail.path &&
          detail.path !== novelPath &&
          unwrapPath(detail.path) !== targetUrl
        ) {
          this.entryMetaCache[detail.path] = detail;
          return await this.parseNovel(detail.path);
        }
      }
    }

    return {
      path: novelPath,
      name: cachedMeta?.name || 'Untitled',
      cover: cachedMeta?.cover,
      author: cachedMeta?.author,
      summary: cachedMeta?.summary,
      genres: cachedMeta?.genres,
      status: NovelStatus.Unknown,
      chapters: [
        {
          name: cachedMeta?.name || 'Full Text',
          path: `html-ch|${resolvedUrl}`,
          chapterNumber: 1,
        },
      ],
    };
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const settings = this.readSettings();

    if (chapterPath.indexOf('epub-ch|') === 0) {
      const body = chapterPath.slice('epub-ch|'.length);
      const sep = body.lastIndexOf('::');
      if (sep === -1) {
        throw createPluginError(PluginError.ChapterNotFound, {
          message: 'Invalid EPUB chapter path.',
        });
      }
      const epubUrl = body.slice(0, sep);
      const spinePath = body.slice(sep + 2);
      const epub = await this.getEpub(epubUrl, settings);
      const rawXhtml = extractZipText(epub.archive, spinePath);
      if (rawXhtml === null) {
        throw createPluginError(PluginError.ChapterNotFound, {
          message: `EPUB chapter not found: ${spinePath}`,
          url: epubUrl,
        });
      }
      const html = normalizeChapterHtml(rawXhtml, {
        archive: epub.archive,
        chapterDir: getDirName(spinePath),
        embedImages: settings.embedEpubImages,
        xmlMode: true,
      });
      return assertHasReadableContent(html);
    }

    if (chapterPath.indexOf('epub-all|') === 0) {
      const epubUrl = chapterPath.slice('epub-all|'.length);
      const epub = await this.getEpub(epubUrl, settings);
      const sections: string[] = [];
      for (const spineItem of epub.spine) {
        const rawXhtml = extractZipText(epub.archive, spineItem.path);
        if (!rawXhtml) continue;
        const html = normalizeChapterHtml(rawXhtml, {
          archive: epub.archive,
          chapterDir: getDirName(spineItem.path),
          embedImages: settings.embedEpubImages,
          xmlMode: true,
        });
        if (html) sections.push(`<section>${html}</section>`);
      }
      return assertHasReadableContent(sections.join('\n<hr />\n'));
    }

    if (chapterPath.indexOf('pse-ch|') === 0) {
      const imageUrl = chapterPath.slice('pse-ch|'.length);
      return `<img src="${imageUrl}" />`;
    }

    if (chapterPath.indexOf('webpub-ch|') === 0) {
      const chapterUrl = chapterPath.slice('webpub-ch|'.length);
      const res = await this.fetchRaw(
        chapterUrl,
        settings,
        'application/xhtml+xml, text/html, */*;q=0.5',
        { notFoundCode: PluginError.ChapterNotFound },
      );
      const rawHtml = await res.text();
      const html = normalizeChapterHtml(rawHtml, {
        baseUrl: res.url || chapterUrl,
      });
      return assertHasReadableContent(html);
    }

    if (chapterPath.indexOf('text-ch|') === 0) {
      const textUrl = chapterPath.slice('text-ch|'.length);
      const res = await this.fetchRaw(
        textUrl,
        settings,
        'text/plain, */*;q=0.5',
        {
          notFoundCode: PluginError.ChapterNotFound,
        },
      );
      const text = await res.text();
      const trimmed = text.trim();
      if (!trimmed) {
        throw createPluginError(PluginError.EmptyContent);
      }
      const paragraphs = trimmed.split(/\r?\n\s*\r?\n/);
      const escaped = paragraphs.map(p => {
        const safe = p
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/\r?\n/g, '<br />');
        return `<p>${safe}</p>`;
      });
      return escaped.join('\n');
    }

    const chapterUrl = unwrapPath(chapterPath);
    const res = await this.fetchRaw(
      chapterUrl,
      settings,
      'application/xhtml+xml, text/html, text/plain, */*;q=0.5',
      { notFoundCode: PluginError.ChapterNotFound },
    );
    const rawHtml = await res.text();
    const html = normalizeChapterHtml(rawHtml, {
      baseUrl: res.url || chapterUrl,
    });
    return assertHasReadableContent(html);
  }

  resolveUrl(path: string): string {
    return unwrapPath(path);
  }

  filters = {
    section: {
      value: 'auto',
      label: 'Feed Section',
      options: [
        { label: 'Auto', value: 'auto' },
        { label: 'Popular', value: 'popular' },
        { label: 'New / Recent', value: 'latest' },
        { label: 'All Books', value: 'all' },
        { label: 'Direct Feed (no auto-follow)', value: 'direct' },
      ],
      type: FilterTypes.Picker,
    },
    subfeedUrl: {
      value: '',
      label: 'Sub-feed URL or Path (optional)',
      type: FilterTypes.TextInput,
    },
  } satisfies Filters;

  pluginSettings: Plugin.PluginSettings = {
    feedUrl: {
      value: '',
      label: 'OPDS Catalog URL',
      type: 'Text',
    },
    authType: {
      value: 'auto',
      label: 'Authentication',
      type: 'Select',
      options: [
        { label: 'Auto (Basic if credentials set)', value: 'auto' },
        { label: 'None', value: 'none' },
        { label: 'HTTP Basic (Username / Password)', value: 'basic' },
        { label: 'Bearer Token', value: 'bearer' },
        { label: 'API Key Header (X-API-Key)', value: 'apikey' },
      ],
    },
    username: {
      value: '',
      label: 'Username (for Basic Auth)',
      type: 'Text',
    },
    password: {
      value: '',
      label: 'Password / Token / API Key',
      type: 'Text',
    },
    popularFeedPath: {
      value: '',
      label: 'Custom Popular / Browse Feed URL (optional)',
      type: 'Text',
    },
    latestFeedPath: {
      value: '',
      label: 'Custom Latest / New Feed URL (optional)',
      type: 'Text',
    },
    embedEpubImages: {
      value: true,
      label: 'Embed EPUB Images (Data URI)',
      type: 'Switch',
    },
    splitEpubChapters: {
      value: true,
      label: 'Split EPUB into Chapters',
      type: 'Switch',
    },
  };
}

export default new OpdsPlugin();

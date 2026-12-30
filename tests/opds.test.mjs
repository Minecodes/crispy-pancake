import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test, describe, before, after } from 'node:test';
import zlib from 'node:zlib';

import { utf8ToBytes, bytesToUtf8 } from '@noble/ciphers/utils.js';
import { load as cheerioLoad } from 'cheerio';

import { createRepoServer } from '../scripts/serve-repo.js';

// ---------------------------------------------------------------------------
// Minimal ZIP / EPUB builder (uses Node zlib.deflateRawSync for test fixtures)
// ---------------------------------------------------------------------------

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) {
    c ^= byte;
    for (let j = 0; j < 8; j++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(files, options = {}) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const raw = Buffer.isBuffer(file.data)
      ? file.data
      : Buffer.from(file.data, 'utf8');
    const method = file.method ?? 8;
    const flags = file.flags ?? 0;
    const crc = crc32(raw);
    const compressed =
      method === 0
        ? raw
        : zlib.deflateRawSync(raw, {
            level: file.level ?? 6,
            strategy: file.strategy ?? zlib.constants.Z_DEFAULT_STRATEGY,
          });

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(flags, 8);
    cdHeader.writeUInt16LE(method, 10);
    cdHeader.writeUInt16LE(0, 12);
    cdHeader.writeUInt16LE(0, 14);
    cdHeader.writeUInt32LE(crc, 16);
    cdHeader.writeUInt32LE(compressed.length, 20);
    cdHeader.writeUInt32LE(raw.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt16LE(0, 34);
    cdHeader.writeUInt16LE(0, 36);
    cdHeader.writeUInt32LE(0, 38);
    cdHeader.writeUInt32LE(offset, 42);

    cdParts.push(cdHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const commentBuf = Buffer.from(options.comment || '', 'utf8');
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(commentBuf.length, 20);

  return Buffer.concat([...localParts, cdBuf, eocd, commentBuf]);
}

// Minimal 1x1 PNG buffer
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function buildEpub3Fixture() {
  const largeRepeat = 'AlphaBetaGammaDelta! '.repeat(4000); // > 80KB multi-block / LZ77 overlap
  return buildZip(
    [
      { name: 'mimetype', data: 'application/epub+zip', method: 0 },
      {
        name: 'META-INF/container.xml',
        data: `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
      },
      {
        // Font obfuscation should be ALLOWED (not treated as DRM)
        name: 'META-INF/encryption.xml',
        data: `<?xml version="1.0" encoding="UTF-8"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/fonts/sample.woff"/></enc:CipherData>
  </enc:EncryptedData>
</encryption>`,
      },
      {
        name: 'OEBPS/fonts/sample.woff',
        data: Buffer.from('obfuscated-font-bytes'),
        method: 0,
      },
      {
        name: 'OEBPS/content.opf',
        data: `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:epub3-test</dc:identifier>
    <dc:title>Starlight Chronicles</dc:title>
    <dc:creator>Ada Lovelace</dc:creator>
    <dc:subject>Sci-Fi</dc:subject>
    <dc:subject>Adventure</dc:subject>
    <dc:description>&lt;p&gt;A voyage across &lt;b&gt;distant stars&lt;/b&gt;.&lt;/p&gt;</dc:description>
    <dc:publisher>Orbital Press</dc:publisher>
    <dc:language>en</dc:language>
    <dc:date>2026-01-15</dc:date>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="text/ch%201.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch3" href="text/ch3.xhtml" media-type="application/xhtml+xml"/>
    <item id="img1" href="images/dot.png" media-type="image/png"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
    <itemref idref="ch3"/>
  </spine>
</package>`,
      },
      {
        name: 'OEBPS/nav.xhtml',
        data: `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <body>
    <nav epub:type="toc">
      <ol>
        <li><a href="text/ch%201.xhtml">Chapter One: Lift Off</a></li>
        <li><a href="text/ch2.xhtml">Chapter Two: Illustrated Log</a></li>
        <li><a href="text/ch3.xhtml">Chapter Three: Long Signal</a></li>
      </ol>
    </nav>
  </body>
</html>`,
      },
      {
        name: 'OEBPS/text/ch 1.xhtml',
        method: 0, // stored
        data: `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Ignored Title</title><style>.x{color:red}</style><script>alert(1)</script></head>
  <body>
    <h1>Lift Off</h1>
    <p>Engines ignited over <a href="https://example.com">Earth</a>.</p>
    <p><img src="../images/dot.png" alt="Star"/></p>
  </body>
</html>`,
      },
      {
        name: 'OEBPS/text/ch2.xhtml',
        method: 8,
        strategy: zlib.constants.Z_FIXED, // fixed Huffman
        data: `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:xlink="http://www.w3.org/1999/xlink">
  <body>
    <svg xmlns="http://www.w3.org/2000/svg" width="1" height="1">
      <image xlink:href="../images/dot.png" width="1" height="1"/>
    </svg>
  </body>
</html>`,
      },
      {
        name: 'OEBPS/text/ch3.xhtml',
        method: 8,
        level: 9, // dynamic Huffman + >64KB + overlapping LZ77 back-references
        data: `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <body><p>${largeRepeat}</p></body>
</html>`,
      },
      {
        name: 'OEBPS/images/dot.png',
        data: TINY_PNG,
        method: 0,
      },
    ],
    { comment: 'EPUB test archive comment' },
  );
}

function buildEpub2NcxFixture() {
  return buildZip([
    { name: 'mimetype', data: 'application/epub+zip', method: 0 },
    {
      name: 'META-INF/container.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`,
    },
    {
      name: 'OPS/book.opf',
      data: `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="b">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Old World Tales</dc:title>
    <dc:creator>Grace Hopper</dc:creator>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="c1"/>
  </spine>
</package>`,
    },
    {
      name: 'OPS/toc.ncx',
      data: `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <navMap>
    <navPoint id="np1" playOrder="1">
      <navLabel><text>Prologue (NCX)</text></navLabel>
      <content src="c1.xhtml#start"/>
    </navPoint>
  </navMap>
</ncx>`,
    },
    {
      name: 'OPS/c1.xhtml',
      data: `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <body><p id="start">Once upon a time in COBOL land.</p></body>
</html>`,
    },
  ]);
}

function buildDrmEpubFixture() {
  return buildZip([
    { name: 'mimetype', data: 'application/epub+zip', method: 0 },
    {
      name: 'META-INF/container.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`,
    },
    {
      name: 'META-INF/encryption.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/ch1.xhtml"/></enc:CipherData>
  </enc:EncryptedData>
</encryption>`,
    },
    {
      name: 'OEBPS/content.opf',
      data: `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Locked Book</dc:title></metadata>
  <manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="ch1"/></spine>
</package>`,
    },
    {
      name: 'OEBPS/ch1.xhtml',
      data: 'encrypted-ciphertext',
    },
  ]);
}

// ---------------------------------------------------------------------------
// Strict LNReader Host Sandbox Loader (matches lnreader/lnreader pluginManager.ts)
// ---------------------------------------------------------------------------

function createStrictPluginSandbox() {
  const memStore = new Map();
  const storage = {
    get: key => memStore.get(key),
    set: (key, value) => memStore.set(key, value),
    delete: key => memStore.delete(key),
    clearAll: () => memStore.clear(),
    getAllKeys: () => Array.from(memStore.keys()),
  };

  const PluginError = {
    Captcha: 'Captcha error, please open in webview',
    Cloudflare: 'Cloudflare is blocking requests. Try again later.',
    RateLimited: 'Too many requests (429). Please try again later.',
    NotFound:
      'Content not found (404), it may have been removed from this source.',
    NovelNotFound:
      'Novel not found (404), it may have been removed from this source.',
    ChapterNotFound:
      'Chapter not found (404), it may have been removed from this source.',
    AuthRequired: 'Authentication required. Please log in via WebView.',
    EmptyContent: 'No readable content was found.',
    InvalidResponse: 'Invalid response from source.',
    NetworkError: 'Could not reach site, please try to open in webview.',
  };

  const createPluginError = (code, opts) => {
    const err = new Error(opts?.message || code);
    err.name = 'PluginError';
    err.code = code;
    if (opts?.status !== undefined) err.status = opts.status;
    if (opts?.url) err.url = opts.url;
    return err;
  };

  const statusToCode = {
    401: PluginError.AuthRequired,
    403: PluginError.Cloudflare,
    404: PluginError.NotFound,
    429: PluginError.RateLimited,
    503: PluginError.Cloudflare,
  };

  const checkResponse = (res, opts) => {
    if (res.ok || (opts?.search && res.status === 404)) return res;
    if (res.status === 404 && opts?.notFoundCode) {
      throw createPluginError(opts.notFoundCode, {
        status: res.status,
        message: opts.message,
        url: res.url || undefined,
      });
    }
    const code = statusToCode[res.status] || PluginError.NetworkError;
    throw createPluginError(code, {
      status: res.status,
      message: opts?.message || code,
      url: res.url || undefined,
    });
  };

  const whitelistedPackages = {
    'cheerio': { load: cheerioLoad },
    '@libs/fetch': {
      fetchApi: (url, init) => fetch(url, init),
      fetchText: async (url, init) => (await fetch(url, init)).text(),
    },
    '@libs/storage': {
      storage,
      localStorage: { get: () => undefined },
      sessionStorage: { get: () => undefined },
    },
    '@libs/novelStatus': {
      NovelStatus: {
        Unknown: 'Unknown',
        Ongoing: 'Ongoing',
        Completed: 'Completed',
        Licensed: 'Licensed',
        PublishingFinished: 'Publishing Finished',
        Cancelled: 'Cancelled',
        OnHiatus: 'On Hiatus',
        STUB: 'STUB',
        Inactive: 'Inactive',
      },
    },
    '@libs/pluginError': {
      PluginError,
      createPluginError,
      checkResponse,
    },
    '@libs/filterInputs': {
      FilterTypes: {
        TextInput: 'Text',
        Picker: 'Picker',
        CheckboxGroup: 'Checkbox',
        Switch: 'Switch',
        ExcludableCheckboxGroup: 'XCheckbox',
        MultiText: 'MultiText',
      },
    },
    '@libs/utils': { utf8ToBytes, bytesToUtf8 },
  };

  const strictRequire = pkgName => {
    if (!Object.prototype.hasOwnProperty.call(whitelistedPackages, pkgName)) {
      throw new Error(`Disallowed host require() in plugin bundle: ${pkgName}`);
    }
    return whitelistedPackages[pkgName];
  };

  const bundlePath = path.resolve('.js/src/plugins/multi/opds.js');
  const rawCode = fs.readFileSync(bundlePath, 'utf8');
  const plugin = Function(
    'require',
    'module',
    `const exports = module.exports = {};\n${rawCode};\nreturn exports.default;`,
  )(strictRequire, {});

  return { plugin, storage, PluginError };
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('LNReader OPDS plugin (compiled bundle in strict host sandbox)', () => {
  const epub3Bytes = buildEpub3Fixture();
  const epub2Bytes = buildEpub2NcxFixture();
  const drmEpubBytes = buildDrmEpubFixture();
  const lastAuthHeaders = [];
  let server;
  let baseUrl;

  before(async () => {
    server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      const p = reqUrl.pathname;
      if (req.headers.authorization || req.headers['x-api-key']) {
        lastAuthHeaders.push({
          path: p,
          authorization: req.headers.authorization || null,
          apiKey: req.headers['x-api-key'] || null,
        });
      }

      // Auth & error simulation routes
      if (p === '/auth/basic') {
        const expected =
          'Basic ' + Buffer.from('alice:pässwörd', 'utf8').toString('base64');
        if (req.headers.authorization !== expected) {
          res.writeHead(401, { 'Content-Type': 'text/plain' });
          res.end('Unauthorized');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/atom+xml' });
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Private Catalog</title>
  <entry>
    <title>Secret Tome</title>
    <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="${baseUrl}/epub/epub2.epub"/>
  </entry>
</feed>`);
        return;
      }

      if (p === '/auth/bearer') {
        if (req.headers.authorization !== 'Bearer tok-123') {
          res.writeHead(401);
          res.end('Unauthorized');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/opds+json' });
        res.end(
          JSON.stringify({
            metadata: { title: 'Bearer Catalog' },
            publications: [
              {
                metadata: { title: 'Token Book' },
                links: [
                  {
                    rel: 'http://opds-spec.org/acquisition',
                    type: 'application/epub+zip',
                    href: '/epub/epub2.epub',
                  },
                ],
              },
            ],
          }),
        );
        return;
      }

      if (p === '/auth/apikey') {
        if (req.headers['x-api-key'] !== 'secret-key-99') {
          res.writeHead(401);
          res.end('Unauthorized');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/opds+json' });
        res.end(
          JSON.stringify({
            metadata: { title: 'API Key Catalog' },
            publications: [],
          }),
        );
        return;
      }

      if (p === '/error/429') {
        res.writeHead(429);
        res.end('Too many requests');
        return;
      }

      if (p === '/error/404') {
        res.writeHead(404);
        res.end('Missing');
        return;
      }

      // Binary EPUB routes
      if (p === '/epub/epub3.epub') {
        res.writeHead(200, { 'Content-Type': 'application/epub+zip' });
        res.end(epub3Bytes);
        return;
      }
      if (p === '/epub/epub2.epub') {
        res.writeHead(200, { 'Content-Type': 'application/epub+zip' });
        res.end(epub2Bytes);
        return;
      }
      if (p === '/epub/drm.epub') {
        res.writeHead(200, { 'Content-Type': 'application/epub+zip' });
        res.end(drmEpubBytes);
        return;
      }

      // Plain HTML & text routes
      if (p === '/books/story.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<html><head><script>bad()</script></head><body><p>Hello from HTML book.</p><img src="/img/cover.png"/></body></html>',
        );
        return;
      }
      if (p === '/books/note.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('First paragraph.\n\nSecond paragraph & <tag>.');
        return;
      }

      // OPDS 1.2 routes
      if (p === '/opds1/root.xml') {
        res.writeHead(200, { 'Content-Type': 'application/atom+xml' });
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Root Catalog</title>
  <link rel="search" type="application/opensearchdescription+xml" href="/opds1/opensearch.xml"/>
  <entry>
    <title>Popular Books</title>
    <link rel="http://opds-spec.org/sort/popular" type="application/atom+xml;profile=opds-catalog;kind=acquisition" href="/opds1/popular.xml"/>
  </entry>
  <entry>
    <title>New Arrivals</title>
    <link rel="http://opds-spec.org/sort/new" type="application/atom+xml;profile=opds-catalog;kind=acquisition" href="/opds1/latest.xml"/>
  </entry>
</feed>`);
        return;
      }

      if (p === '/opds1/popular.xml') {
        res.writeHead(200, { 'Content-Type': 'application/atom+xml' });
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:pse="http://vaemendis.net/opds-pse/ns">
  <title>Popular Page 1</title>
  <link rel="next" type="application/atom+xml" href="/opds1/popular-2.xml"/>
  <entry>
    <title>Starlight Chronicles</title>
    <author><name>Ada Lovelace</name></author>
    <category label="Sci-Fi"/>
    <summary>OPDS summary</summary>
    <link rel="http://opds-spec.org/image" href="/img/starlight.png"/>
    <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="/epub/epub3.epub"/>
  </entry>
  <entry>
    <title>HTML Essay</title>
    <link rel="http://opds-spec.org/acquisition" type="text/html" href="/books/story.html"/>
  </entry>
  <entry>
    <title>Plain Text Note</title>
    <link rel="http://opds-spec.org/acquisition" type="text/plain" href="/books/note.txt"/>
  </entry>
  <entry>
    <title>PSE Stream Comic</title>
    <link rel="http://vaemendis.net/opds-pse/stream" type="image/jpeg" href="/pse/page/{pageNumber}.jpg" pse:count="3"/>
  </entry>
</feed>`);
        return;
      }

      if (p === '/opds1/popular-2.xml') {
        res.writeHead(200, { 'Content-Type': 'application/atom+xml' });
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Popular Page 2</title>
  <entry>
    <title>Old World Tales</title>
    <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="/epub/epub2.epub"/>
  </entry>
</feed>`);
        return;
      }

      if (p === '/opds1/latest.xml') {
        res.writeHead(200, { 'Content-Type': 'application/atom+xml' });
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Latest</title>
  <entry>
    <title>Brand New Release</title>
    <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="/epub/epub2.epub"/>
  </entry>
</feed>`);
        return;
      }

      if (p === '/opds1/opensearch.xml') {
        res.writeHead(200, {
          'Content-Type': 'application/opensearchdescription+xml',
        });
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">
  <Url type="application/atom+xml;profile=opds-catalog" template="${baseUrl}/opds1/search.xml?q={searchTerms}"/>
</OpenSearchDescription>`);
        return;
      }

      if (p === '/opds1/search.xml') {
        const q = reqUrl.searchParams.get('q') || '';
        res.writeHead(200, { 'Content-Type': 'application/atom+xml' });
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Search: ${q}</title>
  <entry>
    <title>Found: ${q}</title>
    <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="/epub/epub2.epub"/>
  </entry>
</feed>`);
        return;
      }

      // OPDS 2.0 + WebPub routes
      if (p === '/opds2/catalog.json') {
        res.writeHead(200, { 'Content-Type': 'application/opds+json' });
        res.end(
          JSON.stringify({
            metadata: { title: 'OPDS 2.0 Root' },
            links: [
              {
                rel: 'search',
                href: '/opds2/search.json{?query}',
                type: 'application/opds+json',
                templated: true,
              },
            ],
            navigation: [
              {
                rel: 'http://opds-spec.org/sort/popular',
                href: '/opds2/popular.json',
                title: 'Popular',
                type: 'application/opds+json',
              },
            ],
            groups: [
              {
                metadata: { title: 'Featured' },
                publications: [
                  {
                    metadata: {
                      title: { en: 'WebPub Odyssey' },
                      author: [{ name: 'Katherine Johnson' }],
                      subject: ['Space', 'Math'],
                      description: 'Orbital mechanics handbook.',
                    },
                    images: [{ href: '/img/odyssey.jpg' }],
                    links: [
                      {
                        rel: 'http://opds-spec.org/acquisition',
                        type: 'application/webpub+json',
                        href: '/webpub/odyssey/manifest.json',
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        );
        return;
      }

      if (p === '/opds2/nosearch.json') {
        res.writeHead(200, { 'Content-Type': 'application/opds+json' });
        res.end(
          JSON.stringify({
            metadata: { title: 'No Search Catalog' },
            publications: [
              {
                metadata: {
                  title: 'Dune Chronicles',
                  author: 'Frank Herbert',
                  subject: 'Desert',
                },
                links: [
                  {
                    rel: 'http://opds-spec.org/acquisition',
                    type: 'application/epub+zip',
                    href: '/epub/epub2.epub',
                  },
                ],
              },
              {
                metadata: {
                  title: 'Ocean Depths',
                  author: 'Sylvia Earle',
                },
                links: [
                  {
                    rel: 'http://opds-spec.org/acquisition',
                    type: 'application/epub+zip',
                    href: '/epub/epub2.epub',
                  },
                ],
              },
            ],
          }),
        );
        return;
      }

      if (p === '/opds2/search.json') {
        const q = reqUrl.searchParams.get('query') || '';
        res.writeHead(200, { 'Content-Type': 'application/opds+json' });
        res.end(
          JSON.stringify({
            metadata: { title: 'Search Results' },
            links: [
              {
                rel: 'next',
                href: `/opds2/search-2.json?query=${encodeURIComponent(q)}`,
                type: 'application/opds+json',
              },
            ],
            publications: [
              {
                metadata: { title: `OPDS2 Hit 1: ${q}` },
                links: [
                  {
                    rel: 'http://opds-spec.org/acquisition',
                    type: 'application/epub+zip',
                    href: '/epub/epub2.epub',
                  },
                ],
              },
            ],
          }),
        );
        return;
      }

      if (p === '/opds2/search-2.json') {
        const q = reqUrl.searchParams.get('query') || '';
        res.writeHead(200, { 'Content-Type': 'application/opds+json' });
        res.end(
          JSON.stringify({
            metadata: { title: 'Search Results Page 2' },
            publications: [
              {
                metadata: { title: `OPDS2 Hit 2: ${q}` },
                links: [
                  {
                    rel: 'http://opds-spec.org/acquisition',
                    type: 'application/epub+zip',
                    href: '/epub/epub2.epub',
                  },
                ],
              },
            ],
          }),
        );
        return;
      }

      if (p === '/webpub/odyssey/manifest.json') {
        res.writeHead(200, { 'Content-Type': 'application/webpub+json' });
        res.end(
          JSON.stringify({
            metadata: {
              title: 'WebPub Odyssey',
              author: ['Katherine Johnson'],
            },
            images: [{ href: '/img/odyssey.jpg' }],
            toc: [
              { title: 'Part 1', href: 'ch1.xhtml#top' },
              {
                title: 'Nested',
                children: [{ title: 'Appendix A', href: 'ch2.xhtml' }],
              },
            ],
            readingOrder: [{ href: 'ch1.xhtml' }, { href: 'ch2.xhtml' }],
          }),
        );
        return;
      }

      if (p === '/webpub/odyssey/ch1.xhtml') {
        res.writeHead(200, { 'Content-Type': 'application/xhtml+xml' });
        res.end(
          '<html><body><p>Launch trajectory calculated.</p><img src="images/orbit.png"/></body></html>',
        );
        return;
      }

      if (p === '/webpub/odyssey/ch2.xhtml') {
        res.writeHead(200, { 'Content-Type': 'application/xhtml+xml' });
        res.end('<html><body><p>Appendix notes.</p></body></html>');
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  test('OPDS 1.2: navigation auto-follow, pagination, OpenSearch, HTML/text/PSE', async () => {
    const { plugin, storage } = createStrictPluginSandbox();
    storage.set('feedUrl', `${baseUrl}/opds1/root.xml`);

    // Auto-follow to popular page 1
    const p1 = await plugin.popularNovels(1, { filters: {} });
    assert.equal(p1.length, 4);
    assert.equal(p1[0].name, 'Starlight Chronicles');
    assert.equal(p1[0].cover, `${baseUrl}/img/starlight.png`);
    assert.equal(p1[0].path, `epub|${baseUrl}/epub/epub3.epub`);
    assert.equal(p1[1].path, `html|${baseUrl}/books/story.html`);
    assert.equal(p1[2].path, `text|${baseUrl}/books/note.txt`);
    assert.equal(p1[3].path, `pse|3|${baseUrl}/pse/page/{pageNumber}.jpg`);

    // Pagination page 2 and end-of-feed
    const p2 = await plugin.popularNovels(2, { filters: {} });
    assert.equal(p2.length, 1);
    assert.equal(p2[0].name, 'Old World Tales');
    const p3 = await plugin.popularNovels(3, { filters: {} });
    assert.deepEqual(p3, []);

    // Latest mode follows rel="http://opds-spec.org/sort/new"
    const latest = await plugin.popularNovels(1, {
      showLatestNovels: true,
      filters: {},
    });
    assert.equal(latest.length, 1);
    assert.equal(latest[0].name, 'Brand New Release');

    // Direct mode does not auto-follow navigation feed
    const direct = await plugin.popularNovels(1, {
      filters: { section: { type: 'Picker', value: 'direct' } },
    });
    assert.deepEqual(direct, []);

    // OpenSearch XML discovery & search
    const hits = await plugin.searchNovels('space opera', 1);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].name, 'Found: space opera');

    // HTML & plain text books
    const htmlNovel = await plugin.parseNovel(p1[1].path);
    const htmlContent = await plugin.parseChapter(htmlNovel.chapters[0].path);
    assert.match(htmlContent, /Hello from HTML book/);
    assert.ok(!htmlContent.includes('<script'));
    assert.ok(htmlContent.includes(`${baseUrl}/img/cover.png`));

    const txtNovel = await plugin.parseNovel(p1[2].path);
    const txtContent = await plugin.parseChapter(txtNovel.chapters[0].path);
    assert.equal(
      txtContent,
      '<p>First paragraph.</p>\n<p>Second paragraph &amp; &lt;tag&gt;.</p>',
    );

    // OPDS-PSE streaming book
    const pseNovel = await plugin.parseNovel(p1[3].path);
    assert.equal(pseNovel.chapters.length, 3);
    assert.equal(
      await plugin.parseChapter(pseNovel.chapters[0].path),
      `<img src="${baseUrl}/pse/page/0.jpg" />`,
    );

    // resolveUrl unwraps prefixes cleanly
    assert.equal(plugin.resolveUrl(p1[0].path), `${baseUrl}/epub/epub3.epub`);
    assert.equal(
      plugin.resolveUrl(pseNovel.chapters[1].path),
      `${baseUrl}/pse/page/1.jpg`,
    );
  });

  test('EPUB 3 (stored, fixed Huffman, dynamic >64KB LZ77, images, SVG, font obfuscation) & EPUB 2 NCX & DRM', async () => {
    const { plugin, storage, PluginError } = createStrictPluginSandbox();
    storage.set('embedEpubImages', true);
    storage.set('splitEpubChapters', true);

    const novel = await plugin.parseNovel(`epub|${baseUrl}/epub/epub3.epub`);
    assert.equal(novel.name, 'Starlight Chronicles');
    assert.equal(novel.author, 'Ada Lovelace');
    assert.equal(novel.genres, 'Sci-Fi, Adventure');
    assert.match(novel.summary, /A voyage across distant stars/);
    assert.equal(novel.chapters.length, 3);
    assert.equal(novel.chapters[0].name, 'Chapter One: Lift Off');
    assert.equal(novel.chapters[1].name, 'Chapter Two: Illustrated Log');
    assert.equal(novel.chapters[2].name, 'Chapter Three: Long Signal');

    // Chapter 1: stored, scripts/styles stripped, <a> unwrapped, image embedded as data URI
    const ch1 = await plugin.parseChapter(novel.chapters[0].path);
    assert.match(ch1, /Engines ignited over Earth\./);
    assert.ok(!ch1.includes('<script'));
    assert.ok(!ch1.includes('<style'));
    assert.ok(!ch1.includes('<a '));
    assert.ok(ch1.includes('data:image/png;base64,'));

    // Chapter 2: fixed Huffman, SVG <image> converted to <img> data URI
    const ch2 = await plugin.parseChapter(novel.chapters[1].path);
    assert.ok(ch2.includes('<img'));
    assert.ok(ch2.includes('data:image/png;base64,'));
    assert.ok(!ch2.includes('<svg'));

    // Chapter 3: dynamic Huffman, >64KB multi-block with overlapping LZ77 distances
    const ch3 = await plugin.parseChapter(novel.chapters[2].path);
    const expectedLen = 'AlphaBetaGammaDelta! '.repeat(4000).length;
    assert.ok(ch3.length >= expectedLen);

    // Disable image embedding dynamically via storage (no re-instantiation!)
    storage.set('embedEpubImages', false);
    const ch1NoImg = await plugin.parseChapter(novel.chapters[0].path);
    assert.ok(!ch1NoImg.includes('data:image/png;base64,'));

    // Single-chapter full-book mode
    storage.set('splitEpubChapters', false);
    const fullBook = await plugin.parseNovel(`epub|${baseUrl}/epub/epub3.epub`);
    assert.equal(fullBook.chapters.length, 1);
    const fullHtml = await plugin.parseChapter(fullBook.chapters[0].path);
    assert.match(fullHtml, /Lift Off/);
    assert.match(fullHtml, /AlphaBetaGammaDelta/);

    // EPUB 2 NCX titles
    storage.set('splitEpubChapters', true);
    const epub2 = await plugin.parseNovel(`epub|${baseUrl}/epub/epub2.epub`);
    assert.equal(epub2.name, 'Old World Tales');
    assert.equal(epub2.author, 'Grace Hopper');
    assert.equal(epub2.chapters[0].name, 'Prologue (NCX)');
    const epub2Ch1 = await plugin.parseChapter(epub2.chapters[0].path);
    assert.match(epub2Ch1, /COBOL land/);

    // DRM-encrypted spine rejected with PluginError.InvalidResponse
    await assert.rejects(
      () => plugin.parseNovel(`epub|${baseUrl}/epub/drm.epub`),
      err =>
        err.code === PluginError.InvalidResponse && /DRM/i.test(err.message),
    );
  });

  test('OPDS 2.0 JSON: groups, RFC 6570 search pagination, Readium WebPub manifest', async () => {
    const { plugin, storage } = createStrictPluginSandbox();
    storage.set('feedUrl', `${baseUrl}/opds2/catalog.json`);

    const novels = await plugin.popularNovels(1, { filters: {} });
    assert.equal(novels.length, 1);
    assert.equal(novels[0].name, 'WebPub Odyssey');
    assert.equal(novels[0].cover, `${baseUrl}/img/odyssey.jpg`);
    assert.equal(
      novels[0].path,
      `webpub|${baseUrl}/webpub/odyssey/manifest.json`,
    );

    const novel = await plugin.parseNovel(novels[0].path);
    assert.equal(novel.author, 'Katherine Johnson');
    assert.equal(novel.chapters.length, 2);
    assert.equal(novel.chapters[0].name, 'Part 1');
    assert.equal(novel.chapters[1].name, 'Appendix A');

    const ch1 = await plugin.parseChapter(novel.chapters[0].path);
    assert.match(ch1, /Launch trajectory calculated/);
    assert.ok(
      ch1.includes(`${baseUrl}/webpub/odyssey/images/orbit.png`),
      'Relative image URL should resolve against chapter URL',
    );

    // Search with RFC 6570 {?query} and rel="next" pagination
    const s1 = await plugin.searchNovels('orbit', 1);
    assert.equal(s1[0].name, 'OPDS2 Hit 1: orbit');
    const s2 = await plugin.searchNovels('orbit', 2);
    assert.equal(s2[0].name, 'OPDS2 Hit 2: orbit');
    const s3 = await plugin.searchNovels('orbit', 3);
    assert.deepEqual(s3, []);
  });

  test('Auth modes, live settings reactivity, client-side search fallback, and error codes', async () => {
    const { plugin, storage, PluginError } = createStrictPluginSandbox();

    // Missing feedUrl error
    await assert.rejects(
      () => plugin.popularNovels(1, { filters: {} }),
      err =>
        err.code === PluginError.InvalidResponse &&
        /not configured/i.test(err.message),
    );

    // HTTP Basic auth with UTF-8 password (auto mode)
    storage.set('feedUrl', `${baseUrl}/auth/basic`);
    storage.set('authType', 'auto');
    storage.set('username', 'alice');
    storage.set('password', 'pässwörd');
    const basicNovels = await plugin.popularNovels(1, { filters: {} });
    assert.equal(basicNovels[0].name, 'Secret Tome');
    assert.equal(
      plugin.imageRequestInit.headers.Authorization,
      'Basic ' + Buffer.from('alice:pässwörd', 'utf8').toString('base64'),
    );

    // Bearer token (same plugin instance, live settings switch)
    storage.set('feedUrl', `${baseUrl}/auth/bearer`);
    storage.set('authType', 'bearer');
    storage.set('password', 'tok-123');
    const bearerNovels = await plugin.popularNovels(1, { filters: {} });
    assert.equal(bearerNovels[0].name, 'Token Book');
    assert.equal(
      plugin.imageRequestInit.headers.Authorization,
      'Bearer tok-123',
    );

    // X-API-Key header
    storage.set('feedUrl', `${baseUrl}/auth/apikey`);
    storage.set('authType', 'apikey');
    storage.set('password', 'secret-key-99');
    const apiKeyNovels = await plugin.popularNovels(1, { filters: {} });
    assert.deepEqual(apiKeyNovels, []);
    assert.equal(plugin.imageRequestInit.headers['X-API-Key'], 'secret-key-99');
    assert.equal(plugin.imageRequestInit.headers.Authorization, undefined);

    // 401 AuthRequired
    storage.set('password', 'wrong');
    await assert.rejects(
      () => plugin.popularNovels(1, { filters: {} }),
      err => err.code === PluginError.AuthRequired && err.status === 401,
    );

    // 429 RateLimited with status 429
    storage.set('authType', 'none');
    storage.set('feedUrl', `${baseUrl}/error/429`);
    await assert.rejects(
      () => plugin.popularNovels(1, { filters: {} }),
      err => err.code === PluginError.RateLimited && err.status === 429,
    );

    // 404 NovelNotFound & ChapterNotFound
    await assert.rejects(
      () => plugin.parseNovel(`epub|${baseUrl}/error/404`),
      err => err.code === PluginError.NovelNotFound && err.status === 404,
    );
    await assert.rejects(
      () => plugin.parseChapter(`html-ch|${baseUrl}/error/404`),
      err => err.code === PluginError.ChapterNotFound && err.status === 404,
    );

    // Client-side search fallback when no search endpoint is advertised
    storage.set('feedUrl', `${baseUrl}/opds2/nosearch.json`);
    const fallbackHits = await plugin.searchNovels('herbert', 1);
    assert.equal(fallbackHits.length, 1);
    assert.equal(fallbackHits[0].name, 'Dune Chronicles');
    assert.deepEqual(await plugin.searchNovels('herbert', 2), []);

    assert.ok(lastAuthHeaders.length >= 3);
  });

  test('Generated manifest (.dist/plugins.json & plugins.min.json) is valid', () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.resolve('.dist/plugins.json'), 'utf8'),
    );
    const minManifest = JSON.parse(
      fs.readFileSync(path.resolve('.dist/plugins.min.json'), 'utf8'),
    );
    assert.deepEqual(manifest, minManifest);
    const opdsEntry = manifest.find(p => p.id === 'opds');
    assert.ok(opdsEntry, 'opds plugin should exist in manifest');
    assert.equal(opdsEntry.name, 'OPDS');
    assert.equal(opdsEntry.lang, 'Multi');
    assert.equal(opdsEntry.version, '1.0.0');
    assert.equal(opdsEntry.hasSettings, true);
    assert.match(opdsEntry.url, /\.js\/src\/plugins\/multi\/opds\.js$/);
    assert.match(
      opdsEntry.iconUrl,
      /public\/static\/src\/multi\/opds\/icon\.png$/,
    );

    // Every asset referenced in the manifest exists on disk and is trackable by git
    const assetPaths = [
      '.dist/plugins.json',
      '.dist/plugins.min.json',
      '.js/src/plugins/multi/opds.js',
      'public/static/src/multi/opds/icon.png',
    ];
    for (const relPath of assetPaths) {
      assert.equal(fs.existsSync(path.resolve(relPath)), true, relPath);
      const ignoreCheck = spawnSync('git', ['check-ignore', '-q', relPath]);
      assert.notEqual(
        ignoreCheck.status,
        0,
        `${relPath} must not be ignored by .gitignore`,
      );
    }
    const ignoredIntermediate = spawnSync('git', [
      'check-ignore',
      '-q',
      '.js/plugins/multi/opds.js',
    ]);
    assert.equal(
      ignoredIntermediate.status,
      0,
      '.js/plugins/ should remain ignored',
    );
  });

  test('Built-in local repo server serves rewritten manifest, bundle, and icon', async () => {
    const repoServer = createRepoServer({ rootDir: process.cwd() });
    await new Promise(resolve => repoServer.listen(0, '127.0.0.1', resolve));
    try {
      const addr = repoServer.address();
      const origin = `http://127.0.0.1:${addr.port}`;

      const manifestRes = await fetch(`${origin}/.dist/plugins.min.json`);
      assert.equal(manifestRes.status, 200);
      const entries = await manifestRes.json();
      const opdsEntry = entries.find(p => p.id === 'opds');
      assert.ok(opdsEntry, 'opds plugin should be served in manifest');
      assert.equal(opdsEntry.url, `${origin}/.js/src/plugins/multi/opds.js`);
      assert.equal(
        opdsEntry.iconUrl,
        `${origin}/public/static/src/multi/opds/icon.png`,
      );

      const bundleRes = await fetch(opdsEntry.url);
      assert.equal(bundleRes.status, 200);
      assert.match(bundleRes.headers.get('content-type') || '', /javascript/);
      const bundleText = await bundleRes.text();
      assert.ok(bundleText.length > 1000);

      const iconRes = await fetch(opdsEntry.iconUrl);
      assert.equal(iconRes.status, 200);
      assert.equal(iconRes.headers.get('content-type'), 'image/png');
      const iconBuf = Buffer.from(await iconRes.arrayBuffer());
      assert.deepEqual(
        iconBuf.subarray(0, 8),
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      );

      // Path traversal must be rejected
      const traversalRes = await fetch(
        `${origin}/public/static/../../../package.json`,
      );
      assert.equal(traversalRes.status, 404);
    } finally {
      await new Promise(resolve => repoServer.close(resolve));
    }
  });
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { load as cheerioLoad } from 'cheerio';

function createStrictKavitaSandbox() {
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
  };

  const strictRequire = pkgName => {
    if (!Object.prototype.hasOwnProperty.call(whitelistedPackages, pkgName)) {
      throw new Error(`Disallowed host require() in plugin bundle: ${pkgName}`);
    }
    return whitelistedPackages[pkgName];
  };

  const bundlePath = path.resolve('.js/src/plugins/multi/kavita.js');
  const rawCode = fs.readFileSync(bundlePath, 'utf8');
  const plugin = Function(
    'require',
    'module',
    `const exports = module.exports = {};\n${rawCode};\nreturn exports.default;`,
  )(strictRequire, {});

  return { plugin, storage, PluginError };
}

describe('LNReader Kavita plugin (compiled bundle in strict host sandbox)', () => {
  let server;
  let baseUrl;
  let tokenCounter = 0;
  let expireNextAuth = false;
  let lastFilterPayload = null;

  const libraries = [
    { id: 1, name: 'Manga Vault', type: 0 }, // Manga -> excluded
    { id: 2, name: 'Comics Flexible', type: 1 }, // Comic -> excluded
    { id: 3, name: 'Classic Books', type: 2 }, // Book -> allowed
    { id: 4, name: 'Art Images', type: 3 }, // Image -> excluded
    { id: 5, name: 'Light Novels', type: 4 }, // LightNovel -> allowed
    { id: 6, name: 'DC Comics', type: 5 }, // ComicVine -> excluded
    { id: 7, name: 'Hidden Books', type: 2 }, // Book -> excluded by visibility setting
  ];

  const seriesList = [
    {
      id: 101,
      name: 'Epic Light Novel',
      format: 3, // EPUB
      libraryId: 5,
      libraryName: 'Light Novels',
    },
    {
      id: 102,
      name: 'Moby Dick',
      format: 3, // EPUB
      libraryId: 3,
      libraryName: 'Classic Books',
    },
    {
      id: 103,
      name: 'PDF Textbook',
      format: 4, // PDF -> excluded
      libraryId: 3,
      libraryName: 'Classic Books',
    },
    {
      id: 104,
      name: 'CBZ Inside Books',
      format: 1, // Archive -> excluded
      libraryId: 3,
      libraryName: 'Classic Books',
    },
    {
      id: 105,
      name: 'One Piece Manga',
      format: 1, // Archive -> excluded
      libraryId: 1,
      libraryName: 'Manga Vault',
    },
    {
      id: 106,
      name: 'Batman Comic',
      format: 1, // Archive -> excluded
      libraryId: 2,
      libraryName: 'Comics Flexible',
    },
    {
      id: 107,
      name: 'Private Novel',
      format: 3, // EPUB inside Hidden Books
      libraryId: 7,
      libraryName: 'Hidden Books',
    },
  ];

  const validTokens = new Set();

  function readBody(req) {
    return new Promise(resolve => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
  }

  function requireBearer(req, res) {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!token || !validTokens.has(token) || expireNextAuth) {
      expireNextAuth = false;
      validTokens.delete(token);
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('Unauthorized');
      return false;
    }
    return true;
  }

  before(async () => {
    server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      const p = reqUrl.pathname;

      if (p === '/api/Plugin/authenticate' && req.method === 'POST') {
        const apiKey = reqUrl.searchParams.get('apiKey');
        if (apiKey !== 'valid-api-key-42') {
          res.writeHead(401);
          res.end('Invalid API key');
          return;
        }
        const token = `jwt-api-${++tokenCounter}`;
        validTokens.add(token);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ username: 'reader', token, apiKey }));
        return;
      }

      if (p === '/api/Account/login' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req));
        if (body.username !== 'alice' || body.password !== 'hunter2') {
          res.writeHead(401);
          res.end('Bad credentials');
          return;
        }
        const token = `jwt-user-${++tokenCounter}`;
        validTokens.add(token);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            username: 'alice',
            token,
            apiKey: 'derived-key-99',
          }),
        );
        return;
      }

      if (!requireBearer(req, res)) return;

      if (p === '/api/Library/libraries') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(libraries));
        return;
      }

      if (p === '/api/Series/all-v2' && req.method === 'POST') {
        const pageNumber = parseInt(
          reqUrl.searchParams.get('pageNumber') || '1',
          10,
        );
        const body = JSON.parse(await readBody(req));
        lastFilterPayload = body;

        const libStmt = body.statements.find(s => s.field === 19);
        const allowedLibs = new Set(
          (libStmt?.value || '')
            .split(',')
            .filter(Boolean)
            .map(n => parseInt(n, 10)),
        );
        const fmtStmt = body.statements.find(s => s.field === 21);
        const allowedFmts = new Set(
          (fmtStmt?.value || '')
            .split(',')
            .filter(Boolean)
            .map(n => parseInt(n, 10)),
        );

        let matched = seriesList.filter(
          s => allowedLibs.has(s.libraryId) && allowedFmts.has(s.format),
        );
        if (body.sortOptions?.sortField === 4) {
          matched = matched.slice().reverse();
        }
        const totalPages = 1;
        const pageItems = pageNumber === 1 ? matched : [];
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Pagination': JSON.stringify({
            currentPage: pageNumber,
            itemsPerPage: 20,
            totalItems: matched.length,
            totalPages,
          }),
        });
        res.end(JSON.stringify(pageItems));
        return;
      }

      if (p === '/api/Search/search') {
        const q = (reqUrl.searchParams.get('queryString') || '').toLowerCase();
        // Deliberately return ALL series (including manga/comic/pdf) so we prove client-side enforcement
        const hits = seriesList
          .filter(s => !q || s.name.toLowerCase().includes(q) || q === 'all')
          .map(s => ({
            seriesId: s.id,
            name: s.name,
            format: s.format,
            libraryId: s.libraryId,
            libraryName: s.libraryName,
          }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ series: hits }));
        return;
      }

      if (p.startsWith('/api/Series/') && /^\/api\/Series\/\d+$/.test(p)) {
        const id = parseInt(p.split('/').pop(), 10);
        const found = seriesList.find(s => s.id === id);
        if (!found) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(found));
        return;
      }

      if (p === '/api/Series/metadata') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            summary: '<p>An <b>amazing</b> adventure.</p>',
            writers: [{ name: 'Jane Doe' }],
            coverArtists: [{ name: 'John Ink' }],
            publishers: [{ name: 'Novel House' }],
            genres: [{ title: 'Fantasy' }],
            tags: [{ title: 'Isekai' }, { title: 'Fantasy' }],
            language: 'en',
            releaseYear: 2025,
            publicationStatus: 0, // OnGoing
          }),
        );
        return;
      }

      if (p === '/api/Series/volumes') {
        const seriesId = parseInt(
          reqUrl.searchParams.get('seriesId') || '0',
          10,
        );
        if (seriesId === 101) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify([
              {
                // Special volume (minNumber 0) should sort AFTER numbered volumes
                id: 90,
                minNumber: 0,
                name: '0',
                chapters: [
                  {
                    id: 503,
                    title: 'Side Story',
                    pages: 2,
                    files: [{ format: 3 }],
                  },
                ],
              },
              {
                id: 91,
                minNumber: 1,
                name: '1',
                chapters: [
                  {
                    id: 501,
                    title: 'Volume 1',
                    pages: 6,
                    releaseDate: '2025-05-01T00:00:00',
                    files: [{ format: 3 }],
                  },
                  {
                    // Non-EPUB chapter should be skipped
                    id: 502,
                    title: 'PDF Extra',
                    pages: 10,
                    files: [{ format: 4 }],
                  },
                ],
              },
            ]),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              id: 95,
              minNumber: 1,
              name: '1',
              chapters: [
                {
                  id: 601,
                  title: 'Full Book',
                  pages: 3,
                  files: [{ format: 3 }],
                },
              ],
            },
          ]),
        );
        return;
      }

      if (p === '/api/Book/501/chapters') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              title: 'Chapter 1: Awakening',
              page: 0,
              children: [{ title: 'Scene 1.2', page: 2 }],
            },
            { title: 'Chapter 2: Departure', page: 4 },
          ]),
        );
        return;
      }

      if (p === '/api/Book/503/chapters' || p === '/api/Book/601/chapters') {
        // Empty TOC fallback
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([]));
        return;
      }

      if (p === '/api/Book/501/book-page') {
        const page = reqUrl.searchParams.get('page');
        if (page === '0') {
          // ASP.NET JSON-quoted HTML string + protocol-relative URL + script/style + SVG image
          const html = `<html><head><script>bad()</script><style>.a{}</style></head><body><p>Page 0 intro.</p><img src="//${req.headers.host}/api/Book/501/book-resources?file=p0.png"/></body></html>`;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(html));
          return;
        }
        if (page === '1') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            '<div><p>Page 1 continuation.</p><svg><image xlink:href="book-resources?file=svg1.png"/></svg></div>',
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<p>Page ${page} content.</p>`);
        return;
      }

      if (p === '/api/Book/601/book-page') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<div><script>onlyScript()</script></div>');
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

  test('OPDS URL auto-extraction, API Key auth, strict comic/manga & non-EPUB exclusion', async () => {
    const { plugin, storage, PluginError } = createStrictKavitaSandbox();

    // User pastes Kavita OPDS URL directly with embedded API key
    storage.set('serverUrl', `${baseUrl}/api/opds/valid-api-key-42`);

    const novels = await plugin.popularNovels(1, { filters: {} });
    // Should include Book (3, 7) and LightNovel (5) EPUB series only — NO Manga/Comic/Image/ComicVine/PDF/Archive!
    assert.deepEqual(novels.map(n => n.name).sort(), [
      'Epic Light Novel',
      'Moby Dick',
      'Private Novel',
    ]);
    assert.ok(
      novels[0].cover.includes('apiKey=valid-api-key-42'),
      'Cover URL should include apiKey',
    );
    assert.ok(
      plugin.imageRequestInit.headers.Authorization.startsWith('Bearer '),
    );

    // Check payload sent to /api/Series/all-v2 explicitly filters Formats=3 (EPUB)
    const fmtStmt = lastFilterPayload.statements.find(s => s.field === 21);
    assert.equal(fmtStmt.value, '3');

    // Pagination beyond totalPages returns []
    assert.deepEqual(await plugin.popularNovels(2, { filters: {} }), []);

    // Search strictly excludes manga, comics, PDFs, and CBZs even if server returns them
    const searchHits = await plugin.searchNovels('all', 1);
    assert.deepEqual(searchHits.map(n => n.name).sort(), [
      'Epic Light Novel',
      'Moby Dick',
      'Private Novel',
    ]);

    // Direct parseNovel on a comic/manga/PDF series is rejected
    await assert.rejects(
      () => plugin.parseNovel('series/105'),
      err => err.code === PluginError.NovelNotFound,
    );
    await assert.rejects(
      () => plugin.parseNovel('series/103'),
      err => err.code === PluginError.NovelNotFound,
    );
  });

  test('Library visibility settings, filter suggestions, and excluded library enforcement', async () => {
    const { plugin, storage, PluginError } = createStrictKavitaSandbox();
    storage.set('serverUrl', baseUrl);
    storage.set('apiKey', 'valid-api-key-42');

    // Exclude Hidden Books by name
    storage.set('excludedLibraries', 'Hidden Books');
    let novels = await plugin.popularNovels(1, { filters: {} });
    assert.deepEqual(novels.map(n => n.name).sort(), [
      'Epic Light Novel',
      'Moby Dick',
    ]);

    // Direct access to a series in a hidden library is blocked
    await assert.rejects(
      () => plugin.parseNovel('series/107'),
      err => err.code === PluginError.NovelNotFound,
    );

    // Filter suggestions only include visible Book / LightNovel libraries
    const suggestions = await plugin.getFilterSuggestions('library', '');
    assert.deepEqual(suggestions, [
      { label: 'Classic Books (ID: 3)', value: '3' },
      { label: 'Light Novels (ID: 5)', value: '5' },
    ]);

    // Restrict to Light Novels only
    storage.set('allowedLibraryTypes', 'lightnovel');
    novels = await plugin.popularNovels(1, { filters: {} });
    assert.deepEqual(
      novels.map(n => n.name),
      ['Epic Light Novel'],
    );

    // Include by library ID override (Classic Books = 3 with allowedLibraryTypes=both)
    storage.set('allowedLibraryTypes', 'both');
    storage.set('includedLibraries', '3');
    novels = await plugin.popularNovels(1, { filters: {} });
    assert.deepEqual(
      novels.map(n => n.name),
      ['Moby Dick'],
    );

    // Excluding all included libraries yields []
    storage.set('excludedLibraries', '3');
    novels = await plugin.popularNovels(1, { filters: {} });
    assert.deepEqual(novels, []);

    // Latest mode uses sortField 4 (LastChapterAdded) desc
    storage.set('includedLibraries', '');
    storage.set('excludedLibraries', 'Hidden Books');
    novels = await plugin.popularNovels(1, {
      showLatestNovels: true,
      filters: {},
    });
    assert.equal(lastFilterPayload.sortOptions.sortField, 4);
    assert.equal(lastFilterPayload.sortOptions.isAscending, false);
    assert.equal(novels.length, 2);
  });

  test('Username/Password login, 401 token refresh, TOC splitting, and chapter HTML cleanup', async () => {
    const { plugin, storage, PluginError } = createStrictKavitaSandbox();
    storage.set('serverUrl', baseUrl);
    storage.set('username', 'alice');
    storage.set('password', 'hunter2');
    storage.set('excludedLibraries', 'Hidden Books');
    storage.set('splitBookChapters', true);

    // First call authenticates via /api/Account/login
    const list = await plugin.popularNovels(1, { filters: {} });
    assert.equal(list.length, 2);

    // Force next authenticated call to 401 -> plugin refreshes JWT once and succeeds!
    expireNextAuth = true;
    const novel = await plugin.parseNovel('series/101');
    assert.equal(novel.name, 'Epic Light Novel');
    assert.equal(novel.author, 'Jane Doe');
    assert.equal(novel.artist, 'John Ink');
    assert.equal(novel.genres, 'Fantasy, Isekai');
    assert.equal(novel.status, 'Ongoing');
    assert.equal(novel.summary, 'An amazing adventure.');
    // Volume 1 (minNumber 1) comes before Special volume (minNumber 0); PDF extra (502) skipped!
    // TOC entries: Ch1 (0-1), Scene 1.2 (2-3), Ch2 (4-5), Side Story empty TOC (page 0, page 1)
    assert.equal(novel.chapters.length, 5);
    assert.equal(novel.chapters[0].name, 'Volume 1 - Chapter 1: Awakening');
    assert.equal(novel.chapters[0].path, 'book/501/0/1');
    assert.equal(novel.chapters[1].name, 'Volume 1 - Scene 1.2');
    assert.equal(novel.chapters[1].path, 'book/501/2/3');
    assert.equal(novel.chapters[2].name, 'Volume 1 - Chapter 2: Departure');
    assert.equal(novel.chapters[2].path, 'book/501/4/5');
    assert.equal(novel.chapters[3].path, 'book/503/0/0');

    // Chapter HTML cleanup: JSON string unwrap, script/style removal, protocol-relative & relative URL resolution + SVG image conversion
    const chHtml = await plugin.parseChapter('book/501/0/1');
    assert.match(chHtml, /Page 0 intro\./);
    assert.match(chHtml, /Page 1 continuation\./);
    assert.ok(!chHtml.includes('<script'));
    assert.ok(!chHtml.includes('<style'));
    assert.ok(!chHtml.includes('<svg'));
    const $ch = cheerioLoad(chHtml);
    const imgSrcs = $ch('img')
      .toArray()
      .map(el => $ch(el).attr('src'));
    assert.deepEqual(imgSrcs, [
      `${baseUrl}/api/Book/501/book-resources?file=p0.png&apiKey=derived-key-99`,
      `${baseUrl}/api/Book/501/book-resources?file=svg1.png&apiKey=derived-key-99`,
    ]);

    // splitBookChapters=false exposes one entry per EPUB book
    storage.set('splitBookChapters', false);
    const unsplit = await plugin.parseNovel('series/101');
    assert.equal(unsplit.chapters.length, 2);
    assert.equal(unsplit.chapters[0].path, 'book/501/0/5');
    assert.equal(unsplit.chapters[1].path, 'book/503/0/1');

    // Empty chapter throws PluginError.EmptyContent
    await assert.rejects(
      () => plugin.parseChapter('book/601/0/0'),
      err => err.code === PluginError.EmptyContent,
    );

    // resolveUrl
    assert.equal(
      plugin.resolveUrl('series/101'),
      `${baseUrl}/library/5/series/101`,
    );
    assert.equal(
      plugin.resolveUrl('book/501/2/3'),
      `${baseUrl}/api/Book/501/book-page?page=2`,
    );
  });

  test('Manifest & tracked repo artifacts include Kavita plugin', () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.resolve('.dist/plugins.json'), 'utf8'),
    );
    const minManifest = JSON.parse(
      fs.readFileSync(path.resolve('.dist/plugins.min.json'), 'utf8'),
    );
    assert.deepEqual(manifest, minManifest);
    const entry = manifest.find(p => p.id === 'kavita');
    assert.ok(entry, 'kavita plugin should exist in manifest');
    assert.equal(entry.name, 'Kavita');
    assert.equal(entry.lang, 'Multi');
    assert.equal(entry.version, '1.0.0');
    assert.equal(entry.hasSettings, true);
    assert.match(entry.url, /\.js\/src\/plugins\/multi\/kavita\.js$/);
    assert.match(
      entry.iconUrl,
      /public\/static\/src\/multi\/kavita\/icon\.png$/,
    );

    for (const relPath of [
      '.js/src/plugins/multi/kavita.js',
      'public/static/src/multi/kavita/icon.png',
    ]) {
      assert.equal(fs.existsSync(path.resolve(relPath)), true, relPath);
      const ignoreCheck = spawnSync('git', ['check-ignore', '-q', relPath]);
      assert.notEqual(
        ignoreCheck.status,
        0,
        `${relPath} must not be ignored by .gitignore`,
      );
    }
  });
});

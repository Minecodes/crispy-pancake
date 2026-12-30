# LNReader OPDS & Kavita Plugins

Self-hosted **OPDS 1.2 / 2.0** and **Kavita** plugins for [LNReader](https://github.com/lnreader/lnreader) with built-in **EPUB 2 / EPUB 3** and **Readium WebPub** reading support.

This repository is structured to be both:
- **Standalone**: includes a built-in LNReader plugin repository (`/.dist/plugins.min.json`, `/.js/src/plugins/multi/*.js`).
- **Drop-in compatible** with [`lnreader/lnreader-plugins`](https://github.com/lnreader/lnreader-plugins): copy `plugins/multi/*.ts` and `public/static/src/multi/*/icon.png` directly into upstream `lnreader-plugins`.

## Plugins Included

### 1. OPDS (`plugins/multi/opds.ts`)
- **OPDS 1.2 (Atom XML)** and **OPDS 2.0 (JSON)** auto-detection (navigation catalogs, acquisition feeds, `groups`, `rel="next"` pagination)
- **Built-in pure-JS EPUB 2 & EPUB 3 reader** (zero extra runtime dependencies — pure-JS RFC 1951 DEFLATE inflate & ZIP parser compatible with LNReader's Android/Hermes runtime)
  - Supports **EPUB 3 `nav`** and **EPUB 2 `toc.ncx`** chapter titles
  - Optional chapter splitting or single-chapter full-book mode
  - Optional inline **data URI image embedding** + SVG `<image>` conversion
  - Font obfuscation tolerance (`idpf.org/2008/embedding`, `ns.adobe.com/pdf/enc#RC`) with DRM rejection for encrypted spine content
  - Bounded in-memory LRU cache (max 2 books / 32 MB) so reading chapters doesn't re-download the EPUB
- **Readium WebPub Manifest (`application/webpub+json`)** support (reading order, nested TOC, relative image resolution)
- **HTML, plain text, and OPDS-PSE streaming (`http://vaemendis.net/opds-pse/stream`)** fallback support
- **Search discovery**: OpenSearch XML (`application/opensearchdescription+xml`), OPDS 2.0 RFC 6570 templates (`{?query}` / `{?q}` / `{searchTerms}`), direct Atom search, and client-side fallback filtering
- **Authentication**: Auto, None, HTTP Basic (UTF-8 safe), Bearer Token, API Key (`X-API-Key`), synced to `imageRequestInit.headers`
- **Navigation auto-follow & feed filters**: `Feed Section` (`Auto`, `Popular`, `New / Recent`, `All Books`, `Direct Feed`) and `Sub-feed URL or Path`

### 2. Kavita (`plugins/multi/kavita.ts`)
Uses the **Kavita REST API** directly and accepts either your Kavita server URL or your **Kavita OPDS URL** (`http://host:5000/api/opds/<apiKey>` — automatically extracts the server base URL and API key).
- **Automatic Comic/Manga/PDF exclusion**: strictly restricts results across browse, search, and direct series lookup to **Book** (`LibraryType = 2`) and **Light Novel** (`LibraryType = 4`) libraries containing **EPUB** (`MangaFormat = 3`) files. Manga, Comic, Image, ComicVine, Archive (CBZ/CBR), and PDF items are never displayed.
- **Library visibility controls**:
  - `Allowed Library Types`: `Books & Light Novels (No Comics/Manga)`, `Light Novels Only`, or `Books Only`
  - `Visible Libraries`: comma-separated allowlist of library names or IDs (empty = all allowed Book/Light Novel libraries)
  - `Hidden Libraries`: comma-separated blocklist of library names or IDs
  - In-app `Library` filter with autocomplete suggestions from your visible libraries
- **Authentication**: API Key / OPDS Key (`/api/Plugin/authenticate`, recommended) or Username/Password (`/api/Account/login`), with automatic JWT refresh retry on `401` and `Authorization` header syncing on `imageRequestInit`.
- **Chapter & metadata support**: splits EPUB books using Kavita's `/api/Book/{id}/chapters` TOC (with nested children, single-book toggle, and empty-TOC fallback), maps full metadata/status/genres/authors, and resolves `book-resources` and SVG `<image>` URLs with your API key.

## Installation in LNReader

This repository includes a built-in LNReader plugin repository (`/.dist/plugins.min.json`, `/.dist/plugins.json`, and `/.js/src/plugins/multi/opds.js`), so you can add it to LNReader in any of three ways:

### Option 1: Built-in on `main` (ready right after pushing)
In LNReader, go to **More → Settings → Repositories → Add repository** and enter:
```text
https://raw.githubusercontent.com/Minecodes/crispy-pancake/main/.dist/plugins.min.json
```

### Option 2: Automated publish branch (`plugins/v3.0.0`)
The included [GitHub Actions workflow](.github/workflows/publish-plugins.yml) automatically builds and publishes to `plugins/v3.0.0`:
```text
https://raw.githubusercontent.com/Minecodes/crispy-pancake/plugins/v3.0.0/.dist/plugins.min.json
```

### Option 3: Local server (LAN device or Android emulator)
Run the built-in zero-dependency repo server:
```bash
npm run serve
```
Then add:
- **Android emulator**: `http://10.0.2.2:3000/.dist/plugins.min.json`
- **Phone on the same Wi-Fi**: `http://<your-lan-ip>:3000/.dist/plugins.min.json`

After adding the repository:
1. Install the **OPDS** plugin from the **Browse** tab.
2. Tap the **cog/settings icon** on the installed OPDS plugin and configure your feed URL and credentials.

## Common OPDS Server URLs

| Server | Typical OPDS URL | Auth Mode |
| --- | --- | --- |
| **Calibre** | `http://<host>:8080/opds` | Auto / Basic (if enabled) |
| **Calibre-Web** | `http://<host>:8083/opds` | Basic |
| **Kavita** | `http://<host>:5000/api/opds/<api-key>` | None (key in URL) |
| **Komga** | `http://<host>:25600/opds/v2/catalog` or `/opds/v1.2/catalog` | Basic or API Key |
| **Standard Ebooks** | `https://standardebooks.org/feeds/opds` | None (or patron Basic auth) |
| **Project Gutenberg** | `https://m.gutenberg.org/ebooks.opds/` | None |

> **Note:** On Android, local HTTP servers use your machine's LAN IP (e.g. `http://192.168.x.x:8080/opds`) or `http://10.0.2.2:8080/opds` in the Android emulator.

## Plugin Settings

| Setting | Description |
| --- | --- |
| **OPDS Catalog URL** | Root URL of your OPDS 1.2 or 2.0 catalog (`http://` or `https://`) |
| **Authentication** | `Auto`, `None`, `HTTP Basic`, `Bearer Token`, or `API Key Header (X-API-Key)` |
| **Username** | Username for HTTP Basic authentication |
| **Password / Token / API Key** | Secret for Basic Auth, Bearer Token, or `X-API-Key` |
| **Custom Popular / Browse Feed URL** | Optional override URL or relative path for Popular/Auto browsing |
| **Custom Latest / New Feed URL** | Optional override URL or relative path for Latest/New browsing |
| **Embed EPUB Images (Data URI)** | Embed images inside EPUB chapters as `data:` URIs (default: enabled) |
| **Split EPUB into Chapters** | Expose each EPUB spine item as its own chapter (default: enabled) |

## Development

Prerequisites: Node.js >= 22

```bash
npm install
npm run typecheck
npm run lint
npm run build:full
npm test
npm run format:check
```

The test suite (`tests/opds.test.mjs`) loads the **compiled and Terser-minified** `.js/src/plugins/multi/opds.js` inside a strict sandbox exposing only LNReader's whitelisted host `require()` modules, and runs end-to-end tests against a local HTTP server covering OPDS 1.2, OPDS 2.0, WebPub, EPUB 2/3, pure-JS DEFLATE/ZIP extraction, authentication, pagination, search, and error codes.

import { fetchApi } from '@libs/fetch';
import { FilterOption, Filters, FilterTypes } from '@libs/filterInputs';
import { NovelStatus } from '@libs/novelStatus';
import {
  PluginError,
  checkResponse,
  createPluginError,
} from '@libs/pluginError';
import { storage } from '@libs/storage';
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

// Verified Kavita enums from Kareadita/Kavita
const LibraryType = {
  Manga: 0,
  Comic: 1,
  Book: 2,
  Image: 3,
  LightNovel: 4,
  ComicVine: 5,
} as const;

const MangaFormat = {
  Image: 0,
  Archive: 1,
  Unknown: 2,
  Epub: 3,
  Pdf: 4,
} as const;

const PublicationStatusEnum = {
  OnGoing: 0,
  Hiatus: 1,
  Completed: 2,
  Cancelled: 3,
  Ended: 4,
} as const;

const SeriesFilterField = {
  SeriesName: 1,
  PublicationStatus: 2,
  Libraries: 19,
  ReadProgress: 20,
  Formats: 21,
} as const;

const FilterComparison = {
  Equal: 0,
  GreaterThan: 1,
  LessThan: 3,
  Contains: 5,
} as const;

const FilterCombination = {
  And: 1,
} as const;

const SeriesSortField = {
  SortName: 1,
  CreatedDate: 2,
  LastChapterAdded: 4,
  ReleaseYear: 6,
  ReadProgress: 7,
  Random: 9,
  UserRating: 10,
} as const;

const PAGE_SIZE = 20;
const LIBRARY_CACHE_TTL_MS = 60 * 1000;

type KavitaSettings = {
  baseUrl: string;
  apiKey: string;
  username: string;
  password: string;
  allowedLibraryTypes: 'both' | 'book' | 'lightnovel';
  includedLibraries: string[];
  excludedLibraries: string[];
  splitBookChapters: boolean;
  fingerprint: string;
};

type KavitaLibrary = {
  id: number;
  name?: string | null;
  type: number;
};

type KavitaUserDto = {
  token?: string;
  apiKey?: string;
};

type KavitaPerson = {
  name?: string;
};

type KavitaTag = {
  title?: string;
};

type KavitaSeriesDto = {
  id: number;
  name?: string | null;
  localizedName?: string | null;
  format: number;
  libraryId: number;
  libraryName?: string;
};

type KavitaSeriesMetadataDto = {
  summary?: string;
  genres?: KavitaTag[];
  tags?: KavitaTag[];
  writers?: KavitaPerson[];
  coverArtists?: KavitaPerson[];
  publishers?: KavitaPerson[];
  language?: string;
  releaseYear?: number;
  publicationStatus?: number;
};

type KavitaChapterDto = {
  id: number;
  range?: string;
  title?: string;
  titleName?: string;
  number?: string;
  minNumber?: number;
  isSpecial?: boolean;
  pages?: number;
  releaseDate?: string;
  files?: { format?: number }[];
};

type KavitaVolumeDto = {
  id: number;
  minNumber?: number;
  name?: string;
  chapters?: KavitaChapterDto[];
};

type KavitaBookChapterItem = {
  title?: string;
  part?: string;
  page?: number;
  children?: KavitaBookChapterItem[];
};

type KavitaSearchResultDto = {
  seriesId: number;
  name?: string;
  localizedName?: string;
  format: number;
  libraryId: number;
  libraryName?: string;
};

type KavitaSearchResponse = {
  series?: KavitaSearchResultDto[];
};

type FlattenedTocItem = {
  title: string;
  page: number;
};

type SeriesFilterStatement = {
  comparison: number;
  field: number;
  value: string;
};

type SeriesFilterPayload = {
  id: number;
  statements: SeriesFilterStatement[];
  combination: number;
  sortOptions: {
    sortField: number;
    isAscending: boolean;
  };
  limitTo: number;
};

function parseCsvList(raw: string): string[] {
  return raw
    .split(',')
    .map(part => part.trim())
    .filter(part => part.length > 0);
}

function normalizeServerInput(rawUrl: string, explicitApiKey: string) {
  let cleaned = rawUrl.trim().replace(/\/+$/, '');
  let derivedKey = explicitApiKey.trim();

  // Support pasting a Kavita OPDS URL directly: http(s)://host[:port][/base]/api/opds/<apiKey>
  const opdsKeyMatch = cleaned.match(
    /^(.*?)\/api\/opds\/([^/?#]+)(?:[/?#].*)?$/i,
  );
  if (opdsKeyMatch) {
    cleaned = opdsKeyMatch[1].replace(/\/+$/, '');
    if (!derivedKey) {
      derivedKey = decodeURIComponentSafe(opdsKeyMatch[2]);
    }
  } else {
    const opdsBareMatch = cleaned.match(/^(.*?)\/api\/opds(?:[/?#].*)?$/i);
    if (opdsBareMatch) {
      cleaned = opdsBareMatch[1].replace(/\/+$/, '');
    }
  }

  return { baseUrl: cleaned, apiKey: derivedKey };
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function mapPublicationStatus(status?: number): string {
  switch (status) {
    case PublicationStatusEnum.OnGoing:
      return NovelStatus.Ongoing;
    case PublicationStatusEnum.Hiatus:
      return NovelStatus.OnHiatus;
    case PublicationStatusEnum.Completed:
      return NovelStatus.Completed;
    case PublicationStatusEnum.Cancelled:
      return NovelStatus.Cancelled;
    case PublicationStatusEnum.Ended:
      return NovelStatus.PublishingFinished;
    default:
      return NovelStatus.Unknown;
  }
}

function matchesLibraryToken(lib: KavitaLibrary, token: string): boolean {
  const lower = token.toLowerCase();
  if (/^\d+$/.test(token) && lib.id === parseInt(token, 10)) {
    return true;
  }
  return (lib.name || '').trim().toLowerCase() === lower;
}

function uniqueNames(items?: KavitaPerson[]): string[] {
  const out: string[] = [];
  if (!items) return out;
  for (const item of items) {
    const name = (item.name || '').trim();
    if (name && out.indexOf(name) === -1) out.push(name);
  }
  return out;
}

function uniqueTags(items?: KavitaTag[]): string[] {
  const out: string[] = [];
  if (!items) return out;
  for (const item of items) {
    const title = (item.title || '').trim();
    if (title && out.indexOf(title) === -1) out.push(title);
  }
  return out;
}

function localNameOf(name: string): string {
  const idx = name.indexOf(':');
  return (idx === -1 ? name : name.slice(idx + 1)).toLowerCase();
}

function getAttrByLocal(
  el: CheerioSelection,
  targetLocal: string,
): string | undefined {
  const node = el.get(0) as XmlNodeLike | undefined;
  if (!node || !node.attribs) return undefined;
  const target = targetLocal.toLowerCase();
  for (const key of Object.keys(node.attribs)) {
    if (localNameOf(key) === target) {
      return node.attribs[key];
    }
  }
  return undefined;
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

function resolveAbsoluteUrl(href: string, baseUrl: string): string {
  const trimmed = href.trim();
  if (!trimmed || /^data:/i.test(trimmed)) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.indexOf('//') === 0) {
    const schemeMatch = baseUrl.match(/^(https?:)/i);
    const scheme = schemeMatch ? schemeMatch[1] : 'https:';
    return scheme + trimmed;
  }
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    if (trimmed.charAt(0) === '/') {
      const originMatch = baseUrl.match(/^(https?:\/\/[^/?#]+)/i);
      return originMatch ? originMatch[1] + trimmed : trimmed;
    }
    const cleanBase = baseUrl.split('#')[0].split('?')[0];
    const slash = cleanBase.lastIndexOf('/');
    const dir =
      slash > cleanBase.indexOf('://') + 2
        ? cleanBase.slice(0, slash + 1)
        : cleanBase + '/';
    return dir + trimmed;
  }
}

function attachApiKeyToResourceUrl(url: string, apiKey: string): string {
  if (!apiKey) return url;
  if (!/\/book-resources(?:\?|$)/i.test(url)) return url;
  if (/[?&]apiKey=/i.test(url)) return url;
  const sep = url.indexOf('?') === -1 ? '?' : '&';
  return `${url}${sep}apiKey=${encodeURIComponent(apiKey)}`;
}

function cleanKavitaBookPageHtml(
  rawBody: string,
  chapterId: number,
  baseUrl: string,
  apiKey: string,
): string {
  let html = rawBody;
  const trimmed = rawBody.trim();
  if (trimmed.charAt(0) === '"' && trimmed.charAt(trimmed.length - 1) === '"') {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'string') {
        html = parsed;
      }
    } catch {
      // Keep rawBody if not a valid JSON string literal
    }
  }

  const $ = parseHTML(html);
  $('script, style, link, meta, title, base, iframe, object, embed, noscript')
    .toArray()
    .forEach(el => {
      $(el).remove();
    });

  // Convert SVG <image> wrappers to <img>
  $('svg')
    .toArray()
    .forEach(svgEl => {
      const svg = $(svgEl);
      const imageEls = getDescendantsByLocal($, svg, 'image');
      if (imageEls.length === 1 && !svg.text().trim()) {
        const href = getAttrByLocal(imageEls[0], 'href');
        if (href) {
          const replacement = $('<img />');
          replacement.attr('src', href);
          svg.replaceWith(replacement);
        }
      }
    });

  const resourceBase = `${baseUrl}/api/Book/${chapterId}/`;
  $('img')
    .toArray()
    .forEach(imgEl => {
      const img = $(imgEl);
      const src = img.attr('src');
      if (!src) return;
      const absUrl = resolveAbsoluteUrl(src, resourceBase);
      img.attr('src', attachApiKeyToResourceUrl(absUrl, apiKey));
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

  const body = $('body');
  const contentHtml = body.length > 0 ? body.html() || '' : $.html();
  return contentHtml.trim();
}

function flattenBookToc(items: KavitaBookChapterItem[]): FlattenedTocItem[] {
  const out: FlattenedTocItem[] = [];
  for (const item of items) {
    const title = (item.title || '').replace(/\s+/g, ' ').trim();
    const page = typeof item.page === 'number' ? item.page : -1;
    if (page >= 0 && title) {
      out.push({ title, page });
    }
    if (Array.isArray(item.children) && item.children.length > 0) {
      const nested = flattenBookToc(item.children);
      for (const child of nested) {
        out.push(child);
      }
    }
  }
  return out;
}

function isEpubChapter(chapter: KavitaChapterDto): boolean {
  if (!chapter.pages || chapter.pages <= 0) return false;
  if (Array.isArray(chapter.files) && chapter.files.length > 0) {
    return chapter.files.some(file => file.format === MangaFormat.Epub);
  }
  return true;
}

function formatBookLabel(
  vol: KavitaVolumeDto,
  chapter: KavitaChapterDto,
): string {
  const explicit = (chapter.titleName || chapter.title || '').trim();
  if (explicit) return explicit;
  const volNum = typeof vol.minNumber === 'number' ? vol.minNumber : -1;
  const volName = (vol.name || '').trim();
  if (volNum > 0) {
    return volName && volName !== String(volNum)
      ? `Volume ${volName}`
      : `Volume ${volNum}`;
  }
  if (chapter.range && chapter.range.trim()) {
    return chapter.range.trim();
  }
  return `Book ${chapter.id}`;
}

function parsePaginationTotalPages(headerValue: string | null): number | null {
  if (!headerValue) return null;
  try {
    const parsed: unknown = JSON.parse(headerValue);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as { totalPages?: unknown }).totalPages === 'number'
    ) {
      return (parsed as { totalPages: number }).totalPages;
    }
  } catch {
    // Ignore malformed Pagination header
  }
  return null;
}

function extractPlainSummary(raw?: string): string | undefined {
  if (!raw) return undefined;
  const $ = parseHTML(raw);
  $('script, style, noscript').remove();
  const text = $.text().replace(/\s+/g, ' ').trim();
  return text || undefined;
}

class KavitaPlugin implements Plugin.PluginBase {
  id = 'kavita';
  name = 'Kavita';
  icon = 'src/multi/kavita/icon.png';
  site = 'https://www.kavitareader.com';
  version = '1.0.0';
  imageRequestInit: Plugin.ImageRequestInit = { headers: {} };

  private lastFingerprint = '';
  private jwtToken = '';
  private activeApiKey = '';
  private librariesCache: KavitaLibrary[] | null = null;
  private librariesFetchedAt = 0;
  private seriesLibraryCache: Record<number, number> = {};

  private readSettings(): KavitaSettings {
    const rawServerUrl = String(storage.get('serverUrl') || '');
    const rawApiKey = String(storage.get('apiKey') || '');
    const username = String(storage.get('username') || '').trim();
    const password = String(storage.get('password') || '');
    const rawAllowed = String(
      storage.get('allowedLibraryTypes') || 'both',
    ).trim();
    const allowedLibraryTypes: KavitaSettings['allowedLibraryTypes'] =
      rawAllowed === 'book' || rawAllowed === 'lightnovel'
        ? rawAllowed
        : 'both';
    const includedRaw = String(storage.get('includedLibraries') || '');
    const excludedRaw = String(storage.get('excludedLibraries') || '');
    const splitRaw = storage.get('splitBookChapters');

    const { baseUrl, apiKey } = normalizeServerInput(rawServerUrl, rawApiKey);
    const fingerprint = `${baseUrl}|${apiKey}|${username}|${password}`;

    if (fingerprint !== this.lastFingerprint) {
      this.lastFingerprint = fingerprint;
      this.jwtToken = '';
      this.activeApiKey = apiKey;
      this.librariesCache = null;
      this.librariesFetchedAt = 0;
      this.seriesLibraryCache = {};
      this.syncImageHeaders();
    }

    return {
      baseUrl,
      apiKey,
      username,
      password,
      allowedLibraryTypes,
      includedLibraries: parseCsvList(includedRaw),
      excludedLibraries: parseCsvList(excludedRaw),
      splitBookChapters: splitRaw === undefined ? true : Boolean(splitRaw),
      fingerprint,
    };
  }

  private requireServerUrl(settings: KavitaSettings): string {
    if (!settings.baseUrl) {
      throw createPluginError(PluginError.InvalidResponse, {
        message:
          'Kavita Server URL is not configured. Open plugin settings to enter your Kavita URL or OPDS URL.',
      });
    }
    if (!/^https?:\/\//i.test(settings.baseUrl)) {
      throw createPluginError(PluginError.InvalidResponse, {
        message: 'Kavita Server URL must start with http:// or https://.',
      });
    }
    return settings.baseUrl;
  }

  private syncImageHeaders(): void {
    if (!this.imageRequestInit.headers) {
      this.imageRequestInit.headers = {};
    }
    if (this.jwtToken) {
      this.imageRequestInit.headers.Authorization = `Bearer ${this.jwtToken}`;
    } else {
      delete this.imageRequestInit.headers.Authorization;
    }
  }

  private async authenticate(
    settings: KavitaSettings,
    forceRefresh = false,
  ): Promise<string> {
    const baseUrl = this.requireServerUrl(settings);
    if (this.jwtToken && !forceRefresh) {
      return this.jwtToken;
    }

    let res: Response;
    if (settings.apiKey) {
      const authUrl = `${baseUrl}/api/Plugin/authenticate?apiKey=${encodeURIComponent(settings.apiKey)}&pluginName=LNReader`;
      res = await fetchApi(authUrl, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
        },
      });
    } else if (settings.username && settings.password) {
      res = await fetchApi(`${baseUrl}/api/Account/login`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          username: settings.username,
          password: settings.password,
        }),
      });
    } else {
      throw createPluginError(PluginError.AuthRequired, {
        status: 401,
        message:
          'Kavita credentials are not configured. Set an API Key (or OPDS URL) or Username/Password in plugin settings.',
      });
    }

    checkResponse(res, {
      message:
        res.status === 401
          ? 'Kavita authentication failed. Check your API Key or Username/Password in plugin settings.'
          : undefined,
    });

    const user = (await res.json()) as KavitaUserDto;
    if (!user?.token) {
      throw createPluginError(PluginError.InvalidResponse, {
        message: 'Kavita login response did not include an auth token.',
      });
    }

    this.jwtToken = user.token;
    if (user.apiKey) {
      this.activeApiKey = user.apiKey;
    } else if (settings.apiKey) {
      this.activeApiKey = settings.apiKey;
    }
    this.syncImageHeaders();
    return this.jwtToken;
  }

  private async apiRequest(
    settings: KavitaSettings,
    apiPath: string,
    init?: {
      method?: string;
      body?: string;
      accept?: string;
      contentType?: string;
      notFoundCode?: (typeof PluginError)[keyof typeof PluginError];
      search?: boolean;
    },
  ): Promise<Response> {
    const baseUrl = this.requireServerUrl(settings);
    const url = `${baseUrl}${apiPath}`;
    const execute = async (token: string): Promise<Response> => {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        Accept: init?.accept || 'application/json',
      };
      if (init?.contentType) {
        headers['Content-Type'] = init.contentType;
      }
      return await fetchApi(url, {
        method: init?.method || 'GET',
        headers,
        body: init?.body,
      });
    };

    let token = await this.authenticate(settings, false);
    let res = await execute(token);

    if (res.status === 401) {
      token = await this.authenticate(settings, true);
      res = await execute(token);
    }

    return checkResponse(res, {
      notFoundCode: init?.notFoundCode,
      search: init?.search,
    });
  }

  private async getVisibleLibraries(
    settings: KavitaSettings,
    libraryFilter?: string,
  ): Promise<KavitaLibrary[]> {
    const now = Date.now();
    if (
      !this.librariesCache ||
      now - this.librariesFetchedAt > LIBRARY_CACHE_TTL_MS
    ) {
      const res = await this.apiRequest(settings, '/api/Library/libraries');
      const data: unknown = await res.json();
      if (!Array.isArray(data)) {
        throw createPluginError(PluginError.InvalidResponse, {
          message:
            'Kavita /api/Library/libraries returned an unexpected response.',
        });
      }
      this.librariesCache = data as KavitaLibrary[];
      this.librariesFetchedAt = now;
    }

    const visible: KavitaLibrary[] = [];
    for (const lib of this.librariesCache) {
      // Strictly exclude Manga (0), Comic (1), Image (3), ComicVine (5)
      const isBook = lib.type === LibraryType.Book;
      const isLightNovel = lib.type === LibraryType.LightNovel;
      if (!isBook && !isLightNovel) continue;

      if (settings.allowedLibraryTypes === 'book' && !isBook) continue;
      if (settings.allowedLibraryTypes === 'lightnovel' && !isLightNovel) {
        continue;
      }

      if (settings.includedLibraries.length > 0) {
        const included = settings.includedLibraries.some(token =>
          matchesLibraryToken(lib, token),
        );
        if (!included) continue;
      }

      if (settings.excludedLibraries.length > 0) {
        const excluded = settings.excludedLibraries.some(token =>
          matchesLibraryToken(lib, token),
        );
        if (excluded) continue;
      }

      if (libraryFilter && libraryFilter.trim()) {
        const target = libraryFilter.trim();
        const lower = target.toLowerCase();
        const idMatch = /^\d+$/.test(target) && lib.id === parseInt(target, 10);
        const nameMatch = (lib.name || '').toLowerCase().indexOf(lower) !== -1;
        if (!idMatch && !nameMatch) continue;
      }

      visible.push(lib);
    }

    return visible;
  }

  private buildCoverUrl(baseUrl: string, seriesId: number): string {
    const keyParam = this.activeApiKey
      ? `&apiKey=${encodeURIComponent(this.activeApiKey)}`
      : '';
    return `${baseUrl}/api/Image/series-cover?seriesId=${seriesId}${keyParam}`;
  }

  async getFilterSuggestions(
    filterKey: string,
    query: string,
  ): Promise<FilterOption[]> {
    if (filterKey !== 'library') return [];
    const settings = this.readSettings();
    const visible = await this.getVisibleLibraries(settings);
    const needle = query.trim().toLowerCase();
    const options: FilterOption[] = [];
    for (const lib of visible) {
      const name = (lib.name || `Library ${lib.id}`).trim();
      if (
        needle &&
        name.toLowerCase().indexOf(needle) === -1 &&
        String(lib.id) !== needle
      ) {
        continue;
      }
      options.push({
        label: `${name} (ID: ${lib.id})`,
        value: String(lib.id),
      });
    }
    return options;
  }

  async popularNovels(
    pageNo: number,
    options: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const settings = this.readSettings();
    const baseUrl = this.requireServerUrl(settings);

    const libraryFilter = String(options?.filters?.library?.value || '');
    const visible = await this.getVisibleLibraries(settings, libraryFilter);
    if (visible.length === 0) return [];

    const visibleIds = visible.map(lib => lib.id);
    const visibleIdSet: Record<number, boolean> = {};
    for (const id of visibleIds) {
      visibleIdSet[id] = true;
    }

    const statements: SeriesFilterStatement[] = [
      {
        comparison: FilterComparison.Contains,
        field: SeriesFilterField.Libraries,
        value: visibleIds.join(','),
      },
      {
        // Strictly restrict to EPUB format (exclude Image=0, Archive=1, Pdf=4)
        comparison: FilterComparison.Contains,
        field: SeriesFilterField.Formats,
        value: String(MangaFormat.Epub),
      },
    ];

    const statusValue = String(options?.filters?.status?.value || '');
    if (statusValue) {
      statements.push({
        comparison: FilterComparison.Contains,
        field: SeriesFilterField.PublicationStatus,
        value: statusValue,
      });
    }

    const readStatusValue = String(options?.filters?.readStatus?.value || '');
    if (readStatusValue === 'unread') {
      statements.push({
        comparison: FilterComparison.Equal,
        field: SeriesFilterField.ReadProgress,
        value: '0',
      });
    } else if (readStatusValue === 'inProgress') {
      statements.push({
        comparison: FilterComparison.GreaterThan,
        field: SeriesFilterField.ReadProgress,
        value: '0',
      });
      statements.push({
        comparison: FilterComparison.LessThan,
        field: SeriesFilterField.ReadProgress,
        value: '100',
      });
    } else if (readStatusValue === 'read') {
      statements.push({
        comparison: FilterComparison.Equal,
        field: SeriesFilterField.ReadProgress,
        value: '100',
      });
    }

    let sortField: number = SeriesSortField.SortName;
    let isAscending: boolean;
    if (options?.showLatestNovels) {
      sortField = SeriesSortField.LastChapterAdded;
      isAscending = false;
    } else {
      const sortRaw = String(options?.filters?.sort?.value || '1:asc');
      const parts = sortRaw.split(':');
      const parsedField = parseInt(parts[0], 10);
      if (!isNaN(parsedField)) sortField = parsedField;
      isAscending = parts[1] !== 'desc';
    }

    const payload: SeriesFilterPayload = {
      id: 0,
      statements,
      combination: FilterCombination.And,
      sortOptions: { sortField, isAscending },
      limitTo: 0,
    };

    const res = await this.apiRequest(
      settings,
      `/api/Series/all-v2?pageNumber=${pageNo}&pageSize=${PAGE_SIZE}`,
      {
        method: 'POST',
        contentType: 'application/json',
        body: JSON.stringify(payload),
      },
    );

    const totalPages = parsePaginationTotalPages(res.headers.get('pagination'));
    if (totalPages !== null && pageNo > totalPages) {
      return [];
    }

    const data: unknown = await res.json();
    if (!Array.isArray(data)) {
      throw createPluginError(PluginError.InvalidResponse, {
        message: 'Kavita /api/Series/all-v2 returned an unexpected response.',
      });
    }

    const novels: Plugin.NovelItem[] = [];
    for (const item of data as KavitaSeriesDto[]) {
      if (item.format !== MangaFormat.Epub) continue;
      if (!visibleIdSet[item.libraryId]) continue;
      this.seriesLibraryCache[item.id] = item.libraryId;
      novels.push({
        name: (item.name || item.localizedName || `Series ${item.id}`).trim(),
        path: `series/${item.id}`,
        cover: this.buildCoverUrl(baseUrl, item.id),
      });
    }
    return novels;
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const query = searchTerm.trim();
    if (!query || pageNo > 1) return [];

    const settings = this.readSettings();
    const baseUrl = this.requireServerUrl(settings);
    const visible = await this.getVisibleLibraries(settings);
    if (visible.length === 0) return [];

    const visibleIdSet: Record<number, boolean> = {};
    for (const lib of visible) {
      visibleIdSet[lib.id] = true;
    }

    const res = await this.apiRequest(
      settings,
      `/api/Search/search?queryString=${encodeURIComponent(query)}&includeChapterAndFiles=false`,
      { search: true },
    );
    if (res.status === 404) return [];

    const data = (await res.json()) as KavitaSearchResponse;
    const list = Array.isArray(data?.series) ? data.series : [];
    const novels: Plugin.NovelItem[] = [];
    for (const item of list) {
      if (item.format !== MangaFormat.Epub) continue;
      if (!visibleIdSet[item.libraryId]) continue;
      this.seriesLibraryCache[item.seriesId] = item.libraryId;
      novels.push({
        name: (
          item.name ||
          item.localizedName ||
          `Series ${item.seriesId}`
        ).trim(),
        path: `series/${item.seriesId}`,
        cover: this.buildCoverUrl(baseUrl, item.seriesId),
      });
    }
    return novels;
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const settings = this.readSettings();
    const baseUrl = this.requireServerUrl(settings);

    const match = novelPath.match(/^(?:series\/)?(\d+)/);
    if (!match) {
      throw createPluginError(PluginError.NovelNotFound, {
        status: 404,
        message: `Invalid Kavita series path: ${novelPath}`,
      });
    }
    const seriesId = parseInt(match[1], 10);

    const [seriesRes, metaRes, volumesRes] = await Promise.all([
      this.apiRequest(settings, `/api/Series/${seriesId}`, {
        notFoundCode: PluginError.NovelNotFound,
      }),
      this.apiRequest(settings, `/api/Series/metadata?seriesId=${seriesId}`, {
        notFoundCode: PluginError.NovelNotFound,
      }),
      this.apiRequest(settings, `/api/Series/volumes?seriesId=${seriesId}`, {
        notFoundCode: PluginError.NovelNotFound,
      }),
    ]);

    const series = (await seriesRes.json()) as KavitaSeriesDto;
    const metadata = (await metaRes.json()) as KavitaSeriesMetadataDto;
    const volumesRaw: unknown = await volumesRes.json();

    if (series.format !== MangaFormat.Epub) {
      throw createPluginError(PluginError.NovelNotFound, {
        status: 404,
        message:
          'Only EPUB books are supported by LNReader. Comics, manga, and PDFs are excluded.',
      });
    }

    const visible = await this.getVisibleLibraries(settings);
    const isVisible = visible.some(lib => lib.id === series.libraryId);
    if (!isVisible) {
      throw createPluginError(PluginError.NovelNotFound, {
        status: 404,
        message:
          'This series belongs to a hidden or unsupported (comic/manga) Kavita library.',
      });
    }

    this.seriesLibraryCache[series.id] = series.libraryId;

    const genres = uniqueTags(metadata.genres).concat(
      uniqueTags(metadata.tags),
    );
    const uniqueGenreList: string[] = [];
    for (const g of genres) {
      if (uniqueGenreList.indexOf(g) === -1) uniqueGenreList.push(g);
    }

    const info: { label: string; value: string }[] = [];
    const publishers = uniqueNames(metadata.publishers);
    if (publishers.length > 0) {
      info.push({ label: 'Publisher', value: publishers.join(', ') });
    }
    if (metadata.language && metadata.language.trim()) {
      info.push({ label: 'Language', value: metadata.language.trim() });
    }
    if (metadata.releaseYear && metadata.releaseYear > 0) {
      info.push({ label: 'Release Year', value: String(metadata.releaseYear) });
    }
    if (series.libraryName && series.libraryName.trim()) {
      info.push({ label: 'Library', value: series.libraryName.trim() });
    }

    const volumes = Array.isArray(volumesRaw)
      ? (volumesRaw as KavitaVolumeDto[]).slice()
      : [];
    volumes.sort((a, b) => {
      const aNum = typeof a.minNumber === 'number' ? a.minNumber : -1;
      const bNum = typeof b.minNumber === 'number' ? b.minNumber : -1;
      const aSpecial = aNum <= 0 ? 1 : 0;
      const bSpecial = bNum <= 0 ? 1 : 0;
      if (aSpecial !== bSpecial) return aSpecial - bSpecial;
      return aNum - bNum;
    });

    const books: { vol: KavitaVolumeDto; chapter: KavitaChapterDto }[] = [];
    for (const vol of volumes) {
      const chList = Array.isArray(vol.chapters) ? vol.chapters.slice() : [];
      chList.sort((a, b) => (a.minNumber ?? 0) - (b.minNumber ?? 0));
      for (const ch of chList) {
        if (!isEpubChapter(ch)) continue;
        books.push({ vol, chapter: ch });
      }
    }

    const multiBook = books.length > 1;
    const chapters: Plugin.ChapterItem[] = [];

    for (const entry of books) {
      const { vol, chapter } = entry;
      const totalPages = Math.max(1, chapter.pages || 1);
      const bookLabel = formatBookLabel(vol, chapter);
      const releaseTime =
        chapter.releaseDate && !/^0001-/.test(chapter.releaseDate)
          ? chapter.releaseDate
          : undefined;

      if (!settings.splitBookChapters) {
        chapters.push({
          name: bookLabel,
          path: `book/${chapter.id}/0/${totalPages - 1}`,
          releaseTime,
          chapterNumber: chapters.length + 1,
        });
        continue;
      }

      let tocEntries: FlattenedTocItem[] = [];
      try {
        const tocRes = await this.apiRequest(
          settings,
          `/api/Book/${chapter.id}/chapters`,
        );
        const tocData: unknown = await tocRes.json();
        if (Array.isArray(tocData)) {
          tocEntries = flattenBookToc(tocData as KavitaBookChapterItem[]);
        }
      } catch {
        tocEntries = [];
      }

      // Sort by page and deduplicate identical start pages
      tocEntries.sort((a, b) => a.page - b.page);
      const deduped: FlattenedTocItem[] = [];
      const seenPages: Record<number, boolean> = {};
      for (const item of tocEntries) {
        if (item.page < 0 || item.page >= totalPages) continue;
        if (seenPages[item.page]) continue;
        seenPages[item.page] = true;
        deduped.push(item);
      }

      if (deduped.length > 0) {
        for (let i = 0; i < deduped.length; i++) {
          const current = deduped[i];
          const next = deduped[i + 1];
          const startPage = current.page;
          const endPage = next
            ? Math.max(startPage, next.page - 1)
            : totalPages - 1;
          const title = multiBook
            ? `${bookLabel} - ${current.title}`
            : current.title;
          chapters.push({
            name: title,
            path: `book/${chapter.id}/${startPage}/${endPage}`,
            releaseTime,
            chapterNumber: chapters.length + 1,
          });
        }
      } else if (totalPages <= 50) {
        for (let page = 0; page < totalPages; page++) {
          const label = multiBook
            ? `${bookLabel} - Page ${page + 1}`
            : `Page ${page + 1}`;
          chapters.push({
            name: label,
            path: `book/${chapter.id}/${page}/${page}`,
            releaseTime,
            chapterNumber: chapters.length + 1,
          });
        }
      } else {
        chapters.push({
          name: bookLabel,
          path: `book/${chapter.id}/0/${totalPages - 1}`,
          releaseTime,
          chapterNumber: chapters.length + 1,
        });
      }
    }

    const novel: Plugin.SourceNovel = {
      path: `series/${series.id}`,
      name: (
        series.name ||
        series.localizedName ||
        `Series ${series.id}`
      ).trim(),
      cover: this.buildCoverUrl(baseUrl, series.id),
      status: mapPublicationStatus(metadata.publicationStatus),
      chapters,
    };
    const authors = uniqueNames(metadata.writers);
    if (authors.length > 0) novel.author = authors.join(', ');
    const artists = uniqueNames(metadata.coverArtists);
    if (artists.length > 0) novel.artist = artists.join(', ');
    const summary = extractPlainSummary(metadata.summary);
    if (summary) novel.summary = summary;
    if (uniqueGenreList.length > 0) novel.genres = uniqueGenreList.join(', ');
    if (info.length > 0) novel.info = info;
    return novel;
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const settings = this.readSettings();
    const baseUrl = this.requireServerUrl(settings);

    const match = chapterPath.match(/^book\/(\d+)\/(\d+)(?:\/(\d+))?$/);
    if (!match) {
      throw createPluginError(PluginError.ChapterNotFound, {
        status: 404,
        message: `Invalid Kavita chapter path: ${chapterPath}`,
      });
    }

    const chapterId = parseInt(match[1], 10);
    const startPage = parseInt(match[2], 10);
    const endPage =
      match[3] !== undefined
        ? Math.max(startPage, parseInt(match[3], 10))
        : startPage;

    const parts: string[] = [];
    for (let page = startPage; page <= endPage; page++) {
      const res = await this.apiRequest(
        settings,
        `/api/Book/${chapterId}/book-page?page=${page}`,
        {
          accept: 'text/html, text/plain, */*',
          notFoundCode: PluginError.ChapterNotFound,
        },
      );
      const rawBody = await res.text();
      const cleaned = cleanKavitaBookPageHtml(
        rawBody,
        chapterId,
        baseUrl,
        this.activeApiKey || settings.apiKey,
      );
      if (cleaned) {
        parts.push(cleaned);
      }
    }

    const combined = parts.join('\n').trim();
    const $check = parseHTML(combined);
    const imgCount = $check('img').length;
    $check('script, style, noscript').remove();
    const text = $check.text().replace(/\s+/g, ' ').trim();
    if (!text && imgCount === 0) {
      throw createPluginError(PluginError.EmptyContent);
    }

    return combined;
  }

  resolveUrl(path: string): string {
    const settings = this.readSettings();
    if (!settings.baseUrl) return path;

    const seriesMatch = path.match(/^series\/(\d+)/);
    if (seriesMatch) {
      const seriesId = parseInt(seriesMatch[1], 10);
      const libId = this.seriesLibraryCache[seriesId];
      if (libId) {
        return `${settings.baseUrl}/library/${libId}/series/${seriesId}`;
      }
      return `${settings.baseUrl}/series/${seriesId}`;
    }

    const bookMatch = path.match(/^book\/(\d+)\/(\d+)/);
    if (bookMatch) {
      return `${settings.baseUrl}/api/Book/${bookMatch[1]}/book-page?page=${bookMatch[2]}`;
    }

    return settings.baseUrl;
  }

  filters = {
    library: {
      value: '',
      label: 'Library (name or ID)',
      type: FilterTypes.TextInput,
      autocomplete: true,
    },
    sort: {
      value: '1:asc',
      label: 'Sort By',
      options: [
        { label: 'Name (A-Z)', value: '1:asc' },
        { label: 'Name (Z-A)', value: '1:desc' },
        { label: 'Recently Updated', value: '4:desc' },
        { label: 'Recently Added', value: '2:desc' },
        { label: 'Read Progress', value: '7:desc' },
        { label: 'Release Year', value: '6:desc' },
        { label: 'User Rating', value: '10:desc' },
        { label: 'Random', value: '9:asc' },
      ],
      type: FilterTypes.Picker,
    },
    status: {
      value: '',
      label: 'Publication Status',
      options: [
        { label: 'All', value: '' },
        { label: 'Ongoing', value: '0' },
        { label: 'Hiatus', value: '1' },
        { label: 'Completed', value: '2' },
        { label: 'Cancelled', value: '3' },
        { label: 'Ended', value: '4' },
      ],
      type: FilterTypes.Picker,
    },
    readStatus: {
      value: '',
      label: 'Read Progress',
      options: [
        { label: 'All', value: '' },
        { label: 'Unread', value: 'unread' },
        { label: 'In Progress', value: 'inProgress' },
        { label: 'Read', value: 'read' },
      ],
      type: FilterTypes.Picker,
    },
  } satisfies Filters;

  pluginSettings: Plugin.PluginSettings = {
    serverUrl: {
      value: '',
      label: 'Kavita Server URL (or OPDS URL)',
      type: 'Text',
    },
    apiKey: {
      value: '',
      label: 'API Key / OPDS Key (recommended)',
      type: 'Text',
    },
    username: {
      value: '',
      label: 'Username (optional, if not using API Key)',
      type: 'Text',
    },
    password: {
      value: '',
      label: 'Password (optional, if not using API Key)',
      type: 'Text',
    },
    allowedLibraryTypes: {
      value: 'both',
      label: 'Allowed Library Types',
      type: 'Select',
      options: [
        { label: 'Books & Light Novels (No Comics/Manga)', value: 'both' },
        { label: 'Light Novels Only', value: 'lightnovel' },
        { label: 'Books Only', value: 'book' },
      ],
    },
    includedLibraries: {
      value: '',
      label:
        'Visible Libraries (comma-separated names or IDs; empty = all allowed)',
      type: 'Text',
    },
    excludedLibraries: {
      value: '',
      label: 'Hidden Libraries (comma-separated names or IDs)',
      type: 'Text',
    },
    splitBookChapters: {
      value: true,
      label: 'Split EPUB Books by Table of Contents',
      type: 'Switch',
    },
  };
}

export default new KavitaPlugin();

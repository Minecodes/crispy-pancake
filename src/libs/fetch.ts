/* global RequestInit */

export type FetchInit = {
  headers?: Record<string, string | undefined> | Headers;
  method?: string;
  body?: FormData | string;
  [x: string]:
    | string
    | Record<string, string | undefined>
    | undefined
    | FormData
    | Headers;
};

const makeInit = async (init?: FetchInit): Promise<FetchInit> => {
  const defaultHeaders: Record<string, string> = {
    'Connection': 'keep-alive',
    'Accept': '*/*',
    'Accept-Language': '*',
    'Sec-Fetch-Mode': 'cors',
    'Accept-Encoding': 'gzip, deflate',
    ...(typeof window === 'undefined'
      ? {
          'User-Agent':
            'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
        }
      : {}),
  };
  if (init?.headers) {
    if (init.headers instanceof Headers) {
      for (const [name, value] of Object.entries(defaultHeaders)) {
        if (!init.headers.get(name)) init.headers.set(name, value);
      }
    } else {
      init.headers = {
        ...defaultHeaders,
        ...init.headers,
      };
    }
  } else {
    init = {
      ...init,
      headers: defaultHeaders,
    };
  }
  return init;
};

const SENSITIVE_HEADER_RE =
  /^(?:cookie|authorization|proxy-authorization|x-api-key)$/i;

const sanitizeInitForLog = (init?: FetchInit): FetchInit | undefined => {
  if (!init?.headers) return init;
  const sanitizedHeaders: Record<string, string | undefined> = {};
  if (init.headers instanceof Headers) {
    init.headers.forEach((value, key) => {
      sanitizedHeaders[key] = SENSITIVE_HEADER_RE.test(key)
        ? '[REDACTED]'
        : value;
    });
  } else {
    for (const [key, value] of Object.entries(init.headers)) {
      sanitizedHeaders[key] = SENSITIVE_HEADER_RE.test(key)
        ? '[REDACTED]'
        : value;
    }
  }
  return { ...init, headers: sanitizedHeaders };
};

const logFetch = (url: string, init?: FetchInit) => {
  if (
    typeof process !== 'undefined' &&
    process.env?.LNREADER_QUIET_FETCH === '1'
  ) {
    return;
  }
  console.log(url, sanitizeInitForLog(init));
};

export async function fetchApi(url: string, init?: FetchInit) {
  init = await makeInit(init);
  logFetch(url, init);
  return await fetch(url, init as RequestInit);
}

export const fetchText = async function (
  url: string,
  init?: FetchInit,
  encoding?: string,
): Promise<string> {
  init = await makeInit(init);
  logFetch(url, init);
  try {
    const res = await fetch(url, init as RequestInit);
    if (!res.ok) return '';
    const arrayBuffer = await res.arrayBuffer();
    const decoder = new TextDecoder(encoding);
    return decoder.decode(arrayBuffer);
  } catch {
    return '';
  }
};

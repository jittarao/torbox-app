/**
 * Server-only: read the chapters of a remote audio file, using HTTP range requests.
 */

import { makeTokenizer } from '@tokenizer/http';
import { parseFromTokenizer, parseWebStream } from 'music-metadata';

const CHAPTER_TIMEOUT_MS = 60000;

const PARSE_OPTIONS = { includeChapters: true, skipCovers: true };

/**
 * Falls back to downloading the file if the server ignores range requests.
 *
 * @param {string} url - HTTP(S) URL of the audio file
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ title: string, startSeconds: number }[]>}
 */
export async function readChapters(url, { timeoutMs = CHAPTER_TIMEOUT_MS } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  let rangeIgnored = false;
  let metadata;
  try {
    metadata = await parseRanges(url, signal, () => {
      rangeIgnored = true;
    });
  } catch (err) {
    if (!rangeIgnored) throw err;
    metadata = await parseStream(url, signal);
  }
  return (metadata.format.chapters ?? []).map((chapter, index) => ({
    title: chapter.title || `Chapter ${index + 1}`,
    startSeconds: chapter.start / (chapter.timeScale ?? 1),
  }));
}

async function parseRanges(url, signal, onRangeIgnored) {
  const tokenizer = await makeTokenizer(
    url,
    // Time-limited URLs may be valid for GET only
    { abortSignal: signal, avoidHeadRequests: true },
    {
      resolveUrl: true,
      fetch: async (requestUrl, init) => {
        const response = await fetch(requestUrl, init);
        // Every request has a range, so the status should be 206
        if (response.status === 200) onRangeIgnored();
        return response;
      },
    }
  );
  try {
    return await parseFromTokenizer(tokenizer, PARSE_OPTIONS);
  } finally {
    await tokenizer.close();
  }
}

async function parseStream(url, signal) {
  const download = new AbortController();
  const response = await fetch(url, { signal: AbortSignal.any([signal, download.signal]) });
  try {
    if (!response.ok || !response.body) {
      throw new Error(`Unexpected HTTP response status=${response.status}`);
    }
    const size = Number(response.headers.get('content-length')) || undefined;
    const mimeType = response.headers.get('content-type') ?? undefined;
    return await parseWebStream(response.body, { mimeType, size }, PARSE_OPTIONS);
  } catch (err) {
    // The parser may report a timeout as an error of its own
    signal.throwIfAborted();
    throw err;
  } finally {
    // Stop downloading what the parser did not read
    download.abort();
  }
}

/**
 * Map a failure of readChapters() to an API response.
 * @param {any} err
 * @returns {{ code: string, status: number, error: string, hint: string, details: string }}
 */
export function classifyChapterError(err) {
  const message = err?.message || 'Chapter extraction failed';
  // fetch() reports network failures as "fetch failed", with the reason as cause
  const cause = err?.cause?.message || err?.cause?.code;
  const details = (cause ? `${message}: ${cause}` : message).slice(0, 500);

  if (err?.name === 'TimeoutError') {
    return {
      code: 'TIMEOUT',
      status: 500,
      error: 'Chapter extraction timed out; the URL may be too slow.',
      hint: 'Try again or use a faster CDN. Timeout is 60s.',
      details,
    };
  }
  if (/status=(401|403|404|410)\b/.test(message)) {
    return {
      code: 'ACCESS_DENIED',
      status: 401,
      error: 'Chapter extraction failed: link may have expired or file is not accessible.',
      hint: 'Request a new link, or use a URL which is reachable from this server without cookies.',
      details,
    };
  }
  if (/partial requests|content range|file-size/i.test(message)) {
    return {
      code: 'RANGE_NOT_SUPPORTED',
      status: 500,
      error: 'Chapter extraction failed: the server gave an invalid response to a range request.',
      hint: 'Use a URL which supports HTTP range requests.',
      details,
    };
  }
  if (err?.name === 'CouldNotDetermineFileTypeError' || err?.name === 'UnsupportedFileTypeError') {
    return {
      code: 'UNSUPPORTED_FILE',
      status: 500,
      error: 'Chapter extraction failed: the URL does not return a supported audio file.',
      hint: 'The URL might point to an HTML error page instead of an audio file.',
      details,
    };
  }
  // The wording depends on the runtime
  if (/fetch failed|unable to connect|ECONN|ENOTFOUND|ETIMEDOUT/i.test(details)) {
    return {
      code: 'NETWORK_ERROR',
      status: 500,
      error: 'Chapter extraction failed: server could not reach the URL.',
      hint: 'Check that the URL is reachable from this server (DNS, firewall, VPN).',
      details,
    };
  }
  return {
    code: 'EXTRACTION_FAILED',
    status: 500,
    error: 'Chapter extraction failed.',
    hint: 'Check that the URL returns an audio file (e.g. .m4a, .m4b) and is reachable without auth from this server.',
    details,
  };
}

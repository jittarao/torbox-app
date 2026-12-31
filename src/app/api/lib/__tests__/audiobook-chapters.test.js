import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { classifyChapterError, readChapters } from '../audiobook-chapters';

const audiobook = await readFile(new URL('./fixtures/chapters.m4b', import.meta.url));

/** Serve a range of the audiobook, as a CDN does. */
function sendRange(request, response) {
  const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range);
  const start = Number(first);
  const end = Math.min(Number(last), audiobook.length - 1);
  response.writeHead(206, {
    'Content-Type': 'audio/mp4',
    'Content-Length': end - start + 1,
    'Content-Range': `bytes ${start}-${end}/${audiobook.length}`,
  });
  response.end(audiobook.subarray(start, end + 1));
}

describe('readChapters', () => {
  let server;
  let url;
  let handler;
  let requests;

  const failure = async (options) => {
    try {
      await readChapters(url, options);
    } catch (err) {
      return classifyChapterError(err);
    }
    throw new Error('Expected readChapters() to fail');
  };

  beforeEach(async () => {
    requests = [];
    handler = sendRange;
    server = http.createServer((request, response) => {
      requests.push({ method: request.method, path: request.url });
      handler(request, response);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${server.address().port}/book.m4b`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    // Resolves with an error if the test closed the server
    await new Promise((resolve) => server.close(resolve));
  });

  test('reads the titles and start times, without HEAD requests', async () => {
    expect(await readChapters(url)).toEqual([
      { title: 'Opening', startSeconds: 0 },
      { title: 'Second chapter', startSeconds: 1.5 },
    ]);
    expect(requests.every(({ method }) => method === 'GET')).toBe(true);
  });

  test('follows a redirect', async () => {
    handler = (request, response) => {
      if (request.url === '/book.m4b') {
        response.writeHead(302, { Location: '/cdn/book.m4b' });
        response.end();
        return;
      }
      sendRange(request, response);
    };
    expect(await readChapters(url)).toHaveLength(2);
  });

  test.each([401, 403, 404, 410])('reports status %i as access denied', async (status) => {
    handler = (_request, response) => {
      response.writeHead(status);
      response.end();
    };
    expect(await failure()).toMatchObject({ code: 'ACCESS_DENIED', status: 401 });
  });

  test.each([true, false])(
    'downloads the file if the server ignores ranges, Content-Length: %p',
    async (hasLength) => {
      handler = (_request, response) => {
        response.writeHead(200, {
          'Content-Type': 'audio/mp4',
          ...(hasLength && { 'Content-Length': audiobook.length }),
        });
        response.end(audiobook);
      };
      expect(await readChapters(url)).toHaveLength(2);
      expect(requests).toHaveLength(2);
    }
  );

  test('reports a timeout while downloading the file', async () => {
    handler = (_request, response) => {
      response.writeHead(200, { 'Content-Length': audiobook.length });
      response.write(audiobook.subarray(0, 100));
    };
    expect(await failure({ timeoutMs: 200 })).toMatchObject({ code: 'TIMEOUT', status: 500 });
  });

  test('reports a range response without Content-Range', async () => {
    handler = (_request, response) => {
      response.writeHead(206, { 'Content-Length': audiobook.length });
      response.end(audiobook);
    };
    expect(await failure()).toMatchObject({ code: 'RANGE_NOT_SUPPORTED', status: 500 });
  });

  test('reports a file which is not audio', async () => {
    const page = Buffer.from('<!DOCTYPE html><html><body>Link expired</body></html>');
    handler = (_request, response) => {
      response.writeHead(206, {
        'Content-Type': 'text/html',
        'Content-Length': page.length,
        'Content-Range': `bytes 0-${page.length - 1}/${page.length}`,
      });
      response.end(page);
    };
    expect(await failure()).toMatchObject({ code: 'UNSUPPORTED_FILE', status: 500 });
  });

  test('reports a timeout', async () => {
    handler = () => {};
    expect(await failure({ timeoutMs: 50 })).toMatchObject({ code: 'TIMEOUT', status: 500 });
  });

  test('reports a server which cannot be reached', async () => {
    await new Promise((resolve) => server.close(resolve));
    expect(await failure()).toMatchObject({ code: 'NETWORK_ERROR', status: 500 });
  });
});

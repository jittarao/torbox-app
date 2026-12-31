import { NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { getChapterCache, setChapterCache } from '@/app/api/lib/audiobook-cache';
import { classifyChapterError, readChapters } from '@/app/api/lib/audiobook-chapters';

/**
 * POST /api/audiobook/chapters
 * Body: { id: string, file_id: string, url: string } — cache key is id+file_id; url is the stream/CDN URL.
 * Requires x-api-key header. URL must be HTTP or HTTPS (self-hosted setups often use localhost or private URLs).
 */
export async function POST(request) {
  const headersList = await headers();
  const apiKey = headersList.get('x-api-key');
  if (!apiKey || !apiKey.trim()) {
    return NextResponse.json({ success: false, error: 'API key is required' }, { status: 401 });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  const id = body.id != null ? String(body.id) : '';
  const fileId = body.file_id != null ? String(body.file_id) : '';
  const cdnUrl = typeof body.url === 'string' ? body.url.trim() : '';

  if (!id || !fileId) {
    return NextResponse.json(
      { success: false, error: 'id and file_id are required' },
      { status: 400 }
    );
  }
  if (!cdnUrl || (!cdnUrl.startsWith('http://') && !cdnUrl.startsWith('https://'))) {
    return NextResponse.json(
      { success: false, error: 'url must be a valid HTTP(s) URL' },
      { status: 400 }
    );
  }

  try {
    new URL(cdnUrl);
  } catch {
    return NextResponse.json(
      { success: false, error: 'url must be a valid HTTP(s) URL' },
      { status: 400 }
    );
  }

  const cached = await getChapterCache(id, fileId);
  if (cached) {
    return NextResponse.json({ chapters: cached, cached: true });
  }

  let chapters;
  try {
    chapters = await readChapters(cdnUrl);
  } catch (err) {
    const { status, ...failure } = classifyChapterError(err);
    if (failure.code !== 'TIMEOUT') {
      console.error('Audiobook chapters: extraction failed', {
        id,
        fileId,
        code: failure.code,
        message: failure.details,
      });
    }
    return NextResponse.json({ success: false, ...failure }, { status });
  }

  await setChapterCache(id, fileId, chapters);
  return NextResponse.json({ chapters });
}

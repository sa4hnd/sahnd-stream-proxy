import { connect } from 'cloudflare:sockets';

const PROXY_ORIGIN = 'https://sahnd-stream-proxy.sahndplus.workers.dev';

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders() });
    }

    const reqUrl = new URL(request.url);

    if (reqUrl.pathname !== '/stream') {
      return new Response('Not found', { status: 404 });
    }

    const streamUrl = reqUrl.searchParams.get('url');
    if (!streamUrl) {
      return new Response('Missing ?url= parameter', { status: 400 });
    }

    let parsed: URL;
    try {
      parsed = new URL(streamUrl);
    } catch {
      return new Response('Invalid URL', { status: 400 });
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return new Response('Only http/https URLs allowed', { status: 400 });
    }

    try {
      const { status, headers: upstreamHeaders, body } = await rawHttpGet(parsed);

      const contentType = upstreamHeaders['content-type'] || 'application/octet-stream';
      const isM3U8 = contentType.includes('mpegurl') ||
        contentType.includes('x-mpegurl') ||
        streamUrl.endsWith('.m3u8');

      const respHeaders = new Headers(corsHeaders());
      respHeaders.set('Cache-Control', 'no-cache, no-store');

      if (isM3U8) {
        // Rewrite relative URLs in m3u8 to go through the proxy
        const text = new TextDecoder().decode(body);
        const baseUrl = streamUrl.substring(0, streamUrl.lastIndexOf('/') + 1);
        const rewritten = rewriteM3U8(text, baseUrl);
        respHeaders.set('Content-Type', 'application/vnd.apple.mpegurl');
        return new Response(rewritten, { status, headers: respHeaders });
      }

      // Binary content (ts segments etc) — stream directly
      respHeaders.set('Content-Type', contentType);
      return new Response(body, { status, headers: respHeaders });
    } catch (err: any) {
      return new Response(`Upstream error: ${err.message}`, {
        status: 502,
        headers: corsHeaders(),
      });
    }
  },
};

/**
 * Rewrite relative/absolute URLs in m3u8 playlists to go through our proxy.
 */
function rewriteM3U8(content: string, baseUrl: string): string {
  return content
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      // Skip empty lines, comments, and tags (except URI= inside tags)
      if (!trimmed || trimmed.startsWith('#')) {
        // Handle URI="..." inside EXT tags (e.g. EXT-X-KEY)
        return trimmed.replace(/URI="([^"]+)"/g, (_, uri) => {
          const absolute = resolveUrl(uri, baseUrl);
          return `URI="${PROXY_ORIGIN}/stream?url=${encodeURIComponent(absolute)}"`;
        });
      }
      // This is a URL line (segment or playlist reference)
      const absolute = resolveUrl(trimmed, baseUrl);
      return `${PROXY_ORIGIN}/stream?url=${encodeURIComponent(absolute)}`;
    })
    .join('\n');
}

function resolveUrl(url: string, base: string): string {
  if (url.startsWith('http://') || url.startsWith('https://')) {
    return url;
  }
  // Resolve relative URL against base
  // Handle ../
  const baseParts = base.split('/');
  const urlParts = url.split('/');

  // Remove empty last element from base (trailing slash)
  if (baseParts[baseParts.length - 1] === '') baseParts.pop();

  for (const part of urlParts) {
    if (part === '..') {
      baseParts.pop();
    } else if (part !== '.') {
      baseParts.push(part);
    }
  }

  return baseParts.join('/');
}

/**
 * Raw HTTP/1.0 GET via TCP socket — bypasses CF's IP-address blocking.
 * Uses HTTP/1.0 to avoid chunked transfer encoding.
 */
async function rawHttpGet(
  parsed: URL
): Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }> {
  const host = parsed.hostname;
  const port = parseInt(parsed.port || '80', 10);
  const path = parsed.pathname + parsed.search;

  const socket = connect({ hostname: host, port });

  const writer = socket.writable.getWriter();
  const httpReq =
    `GET ${path} HTTP/1.0\r\n` +
    `Host: ${host}\r\n` +
    `User-Agent: Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36\r\n` +
    `Accept: */*\r\n` +
    `Connection: close\r\n` +
    `\r\n`;

  await writer.write(new TextEncoder().encode(httpReq));
  writer.releaseLock();

  // Read entire response
  const reader = socket.readable.getReader();
  let buf = new Uint8Array(0);

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    const merged = new Uint8Array(buf.length + value.length);
    merged.set(buf);
    merged.set(value, buf.length);
    buf = merged;
  }

  // Split headers from body at \r\n\r\n
  let headerEnd = -1;
  for (let i = 0; i < buf.length - 3; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a && buf[i + 2] === 0x0d && buf[i + 3] === 0x0a) {
      headerEnd = i;
      break;
    }
  }

  if (headerEnd === -1) {
    throw new Error('No valid HTTP response');
  }

  const headerText = new TextDecoder().decode(buf.slice(0, headerEnd));
  const body = buf.slice(headerEnd + 4);

  const headerLines = headerText.split('\r\n');
  const statusCode = parseInt(headerLines[0].split(' ')[1], 10) || 200;

  const headers: Record<string, string> = {};
  for (let i = 1; i < headerLines.length; i++) {
    const colonIdx = headerLines[i].indexOf(':');
    if (colonIdx > 0) {
      const key = headerLines[i].slice(0, colonIdx).trim().toLowerCase();
      const val = headerLines[i].slice(colonIdx + 1).trim();
      headers[key] = val;
    }
  }

  return { status: statusCode, headers, body };
}

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

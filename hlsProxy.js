const axios = require('axios');
const { unwrapPixelSegment } = require('./segmentUnwrap');

// Header-locked HLS (DaddyLive et al.) can't be recorded via a plain redirect:
// the CDN requires a Referer/Origin the player can't be told to send. So we
// proxy the manifest, rewriting every segment/variant/key URI to come back
// through /hlsseg, and fetch those with the required headers on the server side.

// Resolve a possibly-relative URI against the manifest URL and route it through
// the segment proxy, carrying the stream id so /hlsseg can look up headers.
//
// The path ends in a file name because ffmpeg (7.1.1 and later) refuses HLS
// segment URLs without an allowed media extension ("is not in
// allowed_segment_extensions"). The name only satisfies that check; /hlsseg
// ignores it and fetches `u`.
function proxyUri(uri, manifestUrl, base, streamId) {
  const abs = new URL(uri, manifestUrl).href;
  return `${base}/hlsseg/${encodeURIComponent(streamId)}/${proxyFileName(abs)}?u=${encodeURIComponent(abs)}`;
}

// Extensions ffmpeg accepts for segments; anything else (StreamFree's ".js",
// TikTok's extensionless objects, pixel-packed ".png") is served as MPEG-TS.
const SEGMENT_EXTS = new Set([
  'ts',
  'm2ts',
  'mts',
  'aac',
  'ac3',
  'ec3',
  'mp3',
  'm4s',
  'mp4',
  'm4a',
  'm4v',
  'vtt',
  'webvtt',
]);

function proxyFileName(absUrl) {
  let path = '';
  try {
    path = new URL(absUrl).pathname;
  } catch {
    // fall through to the default
  }
  const m = /\.([a-z0-9]{1,6})$/i.exec(path);
  const ext = m ? m[1].toLowerCase() : '';
  if (SEGMENT_EXTS.has(ext)) return `seg.${ext}`;
  if (ext === 'm3u8' || ext === 'm3u' || /load-playlist(-[a-z]+)?$/i.test(path))
    return 'index.m3u8';
  return 'seg.ts';
}

// Apply `mapUri` to every URI in an m3u8 body. Variant playlists
// (#EXT-X-STREAM-INF) and segment lines are bare URIs; EXT-X-KEY /
// EXT-X-MEDIA / EXT-X-MAP carry URI="..." attributes.
function mapManifestUris(manifestText, mapUri) {
  return String(manifestText)
    .split(/\r?\n/)
    .map(line => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_m, uri) => `URI="${mapUri(uri)}"`);
      }
      return mapUri(trimmed);
    })
    .join('\n');
}

function rewriteManifest(manifestText, manifestUrl, base, streamId) {
  return mapManifestUris(manifestText, uri => proxyUri(uri, manifestUrl, base, streamId));
}

// Same playlist, served from somewhere other than where it was fetched: every
// relative URI is pinned to the upstream it was relative to.
function absolutizeManifest(manifestText, manifestUrl) {
  return mapManifestUris(manifestText, uri => new URL(uri, manifestUrl).href);
}

function variantHeight(streamInfLine) {
  const m = /RESOLUTION=\d+x(\d+)/i.exec(streamInfLine);
  return m ? Number(m[1]) : null;
}

const STREAM_INF_RE = /^#EXT-X-STREAM-INF:/i;

// Tallest rendition a master playlist advertises, or null for a media playlist
// or a master that states no RESOLUTION.
function maxVariantHeight(manifestText) {
  let max = null;
  for (const line of String(manifestText).split(/\r?\n/)) {
    if (!STREAM_INF_RE.test(line.trim())) continue;
    const h = variantHeight(line);
    if (h && (max === null || h > max)) max = h;
  }
  return max;
}

// Drop master-playlist renditions shorter than `minHeight`, but only when one
// at or above it remains. Players (Plex especially) start on the lowest
// rendition and often never climb, so a 240p entry in the list is what the
// viewer ends up watching. Renditions with no RESOLUTION are kept: unknown
// isn't known-bad.
function filterLowVariants(manifestText, minHeight) {
  const text = String(manifestText);
  if (!minHeight) return text;
  const lines = text.split(/\r?\n/);
  const heights = lines.filter(l => STREAM_INF_RE.test(l.trim())).map(variantHeight);
  const keepsOne = heights.some(h => h !== null && h >= minHeight);
  const dropsOne = heights.some(h => h !== null && h < minHeight);
  if (!keepsOne || !dropsOne) return text;
  const out = [];
  let dropUri = false;
  for (const line of lines) {
    const t = line.trim();
    if (STREAM_INF_RE.test(t)) {
      const h = variantHeight(t);
      dropUri = h !== null && h < minHeight;
      if (dropUri) continue;
    } else if (dropUri && t && !t.startsWith('#')) {
      dropUri = false;
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

function isManifest(url, contentType) {
  return /\.m3u8(\?|$)/i.test(url) || /mpegurl/i.test(contentType || '');
}

// Body-level check. Several of these CDNs serve playlists from extensionless
// paths ("/playlist/123/load-playlist") as text/plain or octet-stream, so the
// URL/content-type test alone misses them.
function looksLikeManifest(text) {
  return /^\uFEFF?\s*#EXTM3U/.test(String(text ?? ''));
}

// Media types that are never a playlist; everything else gets its first bytes
// sniffed so a disguised manifest is still rewritten.
const NEVER_MANIFEST_RE = /^(video|audio|image)\//i;

// Resolve with the first chunk of a readable (or null at EOF) and leave the
// stream paused so the caller can decide between buffering and piping.
function peekFirstChunk(stream) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onErr);
    };
    const onData = chunk => {
      cleanup();
      stream.pause();
      resolve(chunk);
    };
    const onEnd = () => {
      cleanup();
      resolve(null);
    };
    const onErr = e => {
      cleanup();
      reject(e);
    };
    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('error', onErr);
  });
}

// Read the rest of a stream into one buffer. Async iteration (rather than an
// 'end' listener) also terminates cleanly when a short body already emitted
// 'end' while it sat paused after peekFirstChunk.
async function collect(stream, first, maxBytes = Infinity) {
  const chunks = first ? [first] : [];
  let size = first ? first.length : 0;
  for await (const c of stream) {
    chunks.push(c);
    size += c.length;
    if (size > maxBytes) {
      stream.destroy();
      throw new Error(`body exceeds ${maxBytes} bytes`);
    }
  }
  return Buffer.concat(chunks);
}

// What a CDN answers when it rejects the embed's Referer/Origin. Rate limits
// and outages won't clear on a second request, so they aren't retried.
const REFERER_REFUSALS = new Set([403, 404]);

const EMBED_HEADERS = new Set(['referer', 'origin']);
// follow-redirects drops credentials on a cross-host hop. The bare retry goes
// to that host directly, so it has to drop them too, or an M3U source's
// "|Cookie=..." would reach a host the user never configured.
const CREDENTIAL_HEADERS = new Set(['cookie', 'authorization', 'proxy-authorization']);

function hasEmbedHeaders(headers) {
  return Object.keys(headers).some(k => EMBED_HEADERS.has(k.toLowerCase()));
}

function bareHeaders(headers) {
  return Object.fromEntries(
    Object.entries(headers).filter(([k]) => {
      const key = k.toLowerCase();
      return !EMBED_HEADERS.has(key) && !CREDENTIAL_HEADERS.has(key);
    }),
  );
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

const SF_MARK = '#sf=';

// "<primary>#sf=<url-encoded fallback>" -> { primary, fallback }, else null.
function splitFallback(url) {
  const s = String(url || '');
  const i = s.indexOf(SF_MARK);
  if (i <= 0) return null;
  let fallback;
  try {
    fallback = decodeURIComponent(s.slice(i + SF_MARK.length));
  } catch {
    return null;
  }
  if (!/^https?:\/\//i.test(fallback)) return null;
  return { primary: s.slice(0, i), fallback };
}

const MAX_MANIFEST_BYTES = 5 * 1024 * 1024;
const MAX_SEGMENT_BYTES = 64 * 1024 * 1024;
const WHOLE_BODY_RANGE_RE = /^\s*bytes\s*=\s*0\s*-\s*$/i;
const PEEK_TIMEOUT_MS = 15000;

// Probe a stream URL with the headers it needs and classify it:
//   { kind: 'hls', text, finalUrl, height }   a playlist with segments/variants;
//                                       height is the tallest advertised
//                                       rendition, null when not stated
//   { kind: 'direct', contentType, finalUrl }   a non-HLS media body (an
//                                       endless MPEG-TS feed, a progressive file)
//   null                                not playable
// Only the first chunk of a non-HLS body is read, so probing a continuous TS
// stream doesn't download it. Dead feeds often answer 200 with an empty
// "#EXTM3U" shell or an HTML error page; both come back null so the aggregator
// can fall through to the next source instead of serving a black channel.
async function probeStream(url, headers, { http = axios, timeout = 15000 } = {}) {
  const r = await http.get(url, {
    headers: headers || {},
    responseType: 'stream',
    timeout,
    maxRedirects: 5,
    validateStatus: () => true,
  });
  const body = r.data;
  const destroy = () => {
    if (body && typeof body.destroy === 'function') body.destroy();
  };
  const finalUrl = r.request?.res?.responseUrl || url;
  if (r.status !== 200 || !body || typeof body.on !== 'function') {
    destroy();
    return null;
  }
  const ctype = (r.headers && r.headers['content-type']) || '';
  let timer;
  const first = await Promise.race([
    peekFirstChunk(body),
    new Promise(resolve => (timer = setTimeout(() => resolve(null), PEEK_TIMEOUT_MS))),
  ]).finally(() => clearTimeout(timer));
  if (!first) {
    destroy();
    return null;
  }
  const head = first.subarray(0, 512).toString('utf8');
  if (!looksLikeManifest(head)) {
    destroy();
    // An error page isn't media, whatever the status code says.
    if (/text\/html/i.test(ctype) || /^\s*</.test(head)) return null;
    return { kind: 'direct', contentType: ctype, finalUrl };
  }
  const buf = await collect(body, first, MAX_MANIFEST_BYTES);
  const text = buf.toString('utf8');
  if (!/#EXTINF|#EXT-X-STREAM-INF/.test(text)) return null;
  return { kind: 'hls', text, finalUrl, height: maxVariantHeight(text) };
}

// HLS-only variant of probeStream for sources that are always HLS: returns
// { text, finalUrl } for a playable playlist, otherwise null.
async function fetchManifest(url, headers, opts = {}) {
  const p = await probeStream(url, headers, opts);
  return p && p.kind === 'hls' ? { text: p.text, finalUrl: p.finalUrl } : null;
}

// Headers worth relaying on a passthrough segment so players can seek/resume.
// content-length is deliberately absent: axios transparently decompresses but
// keeps the upstream (compressed) length, which would truncate the response.
const PASSTHROUGH_HEADERS = ['content-range', 'accept-ranges'];

// Express handler factory. `lookupHeaders(streamId)` returns the headers stored
// for that stream at resolve time (or null).
// `minHeight` is the quality floor applied to every master playlist served.
function createHlsHandlers({ lookupHeaders, baseUrlFor, http = axios, minHeight = 0 }) {
  // GET /channel manifest entrypoint is handled by app.js; this serves the
  // nested manifest + segments once the entry URL is known. Pass `manifest`
  // (from fetchManifest) when the caller already downloaded it while
  // validating, to skip a second upstream round trip.
  async function serveManifest(req, res, { streamId, url, headers, base, manifest }) {
    const m = manifest || (await fetchManifest(url, headers, { http }));
    if (!m) {
      res.status(502).send('upstream manifest unavailable');
      return;
    }
    res
      .type('application/vnd.apple.mpegurl')
      .send(
        rewriteManifest(filterLowVariants(m.text, minHeight), m.finalUrl || url, base, streamId),
      );
  }

  // For a stream that needs no headers and would otherwise be a 302: when its
  // master lists renditions below the floor, serve the filtered master
  // ourselves, with variant URIs pointing straight upstream so segments still
  // bypass this server. Returns false (nothing sent) when there is nothing to
  // filter, so the caller can redirect as before.
  //
  // The upstream now sees the master fetched from this server and the
  // variants from the player. That holds for the usual same-network setup; a
  // source that pins tokens to the fetching IP across different networks would
  // break here, and MIN_VIDEO_HEIGHT=0 restores the plain redirect.
  function serveFilteredMaster(res, { url, manifest }) {
    if (!manifest || manifest.kind !== 'hls') return false;
    const filtered = filterLowVariants(manifest.text, minHeight);
    if (filtered === manifest.text) return false;
    res
      .type('application/vnd.apple.mpegurl')
      .send(absolutizeManifest(filtered, manifest.finalUrl || url));
    return true;
  }

  async function segment(req, res) {
    const streamId = req.params.streamId;
    const target = req.query.u;
    const headers = lookupHeaders(streamId);
    if (!target || !headers) {
      res.status(404).send('unknown segment');
      return;
    }
    const reqHeaders = { ...headers };
    // ffmpeg sends "Range: bytes=0-" on every segment. That is the whole body,
    // and forwarding it turns the upstream 200 into a 206, which would skip the
    // pixel-segment unwrap below.
    if (req.headers && req.headers.range && !WHOLE_BODY_RANGE_RE.test(req.headers.range)) {
      reqHeaders.Range = req.headers.range;
      // Byte ranges only line up with what we relay if the body isn't re-encoded.
      reqHeaders['Accept-Encoding'] = 'identity';
    }
    const get = (url, headers = reqHeaders) =>
      http.get(url, {
        headers,
        responseType: 'stream',
        timeout: 20000,
        maxRedirects: 5,
        validateStatus: () => true,
      });
    const ok = r => r.status === 200 || r.status === 206;
    // StreamFree's external CDN writes segments as "<primary>#sf=<encoded
    // fallback>": a third-party copy first, its own CDN if that fails. HTTP
    // drops the fragment, so the fallback has to be taken here.
    const sf = splitFallback(target);
    const discard = r => {
      if (r?.data && typeof r.data.destroy === 'function') r.data.destroy();
    };
    let upstream;
    let requested = target;
    if (sf) {
      requested = sf.primary;
      upstream = await get(sf.primary).catch(() => null);
      if (!upstream || !ok(upstream)) {
        discard(upstream);
        requested = sf.fallback;
        upstream = await get(sf.fallback);
      }
    } else {
      upstream = await get(target);
    }
    // Redirects keep our Referer/Origin, and some CDNs refuse a foreign one:
    // thetvapp's segments hop through red.fsms1.space to NFL's CDN, which
    // answers 404 to the embed's Referer and 200 to a bare request.
    let bareRetry = '';
    const redirectedTo = upstream.request?.res?.responseUrl;
    if (
      REFERER_REFUSALS.has(upstream.status) &&
      redirectedTo &&
      hostOf(redirectedTo) !== hostOf(requested) &&
      hasEmbedHeaders(reqHeaders)
    ) {
      const retry = await get(redirectedTo, bareHeaders(reqHeaders)).catch(e => e);
      if (retry instanceof Error) {
        bareRetry = retry.code || retry.message;
      } else if (ok(retry)) {
        discard(upstream);
        upstream = retry;
      } else {
        bareRetry = String(retry.status);
        discard(retry);
      }
    }
    const body = upstream.data;
    if (!ok(upstream)) {
      if (body && typeof body.destroy === 'function') body.destroy();
      const note = bareRetry ? ` (bare retry ${bareRetry})` : '';
      res.status(502).send(`upstream segment ${upstream.status}${note}`);
      return;
    }
    // Stop pulling from the CDN as soon as the player hangs up; otherwise every
    // channel change leaves a segment download running to completion.
    res.on('close', () => {
      if (body && typeof body.destroy === 'function' && !body.destroyed) body.destroy();
    });

    const ctype = upstream.headers['content-type'] || '';
    const sendManifest = buf => {
      const base = baseUrlFor(req);
      const finalUrl = upstream.request?.res?.responseUrl || target;
      res
        .type('application/vnd.apple.mpegurl')
        .send(
          rewriteManifest(
            filterLowVariants(buf.toString('utf8'), minHeight),
            finalUrl,
            base,
            streamId,
          ),
        );
    };

    // Nested manifests (variant -> media playlist) must be rewritten too;
    // everything else streams straight through.
    if (isManifest(target, ctype)) {
      sendManifest(await collect(body));
      return;
    }
    if (!NEVER_MANIFEST_RE.test(ctype)) {
      const first = await peekFirstChunk(body);
      if (first && looksLikeManifest(first.subarray(0, 64).toString('utf8'))) {
        sendManifest(await collect(body, first));
        return;
      }
      relayHeaders(res, upstream, ctype);
      if (first) res.write(first);
      // A one-chunk body may have finished while paused; pipe() would then
      // never see 'end' and leave the response hanging.
      if (body.readableEnded) res.end();
      else body.pipe(res);
      return;
    }
    // A byte range of a pixel-packed segment can't be decoded, so only whole
    // image bodies are unwrapped.
    if (/^image\/png/i.test(ctype) && upstream.status === 200) {
      const buf = await collect(body, null, MAX_SEGMENT_BYTES);
      const ts = await unwrapPixelSegment(buf);
      if (ts) {
        res.status(200).type('video/mp2t').send(ts);
      } else {
        relayHeaders(res, upstream, ctype);
        res.send(buf);
      }
      return;
    }
    relayHeaders(res, upstream, ctype);
    body.pipe(res);
  }

  // Non-HLS stream (continuous MPEG-TS, progressive file) that needs request
  // headers: relay the body as-is, since there are no segment URIs to rewrite.
  async function passthrough(req, res, { url, headers }) {
    const reqHeaders = { ...headers };
    if (req.headers && req.headers.range) {
      reqHeaders.Range = req.headers.range;
      reqHeaders['Accept-Encoding'] = 'identity';
    }
    const upstream = await http.get(url, {
      headers: reqHeaders,
      responseType: 'stream',
      timeout: 20000,
      maxRedirects: 5,
      validateStatus: () => true,
    });
    const body = upstream.data;
    if (upstream.status !== 200 && upstream.status !== 206) {
      if (body && typeof body.destroy === 'function') body.destroy();
      res.status(502).send(`upstream stream ${upstream.status}`);
      return;
    }
    res.on('close', () => {
      if (body && typeof body.destroy === 'function' && !body.destroyed) body.destroy();
    });
    relayHeaders(res, upstream, upstream.headers['content-type'] || '');
    body.pipe(res);
  }

  return { serveManifest, serveFilteredMaster, segment, passthrough };
}

function relayHeaders(res, upstream, ctype) {
  res.status(upstream.status);
  if (ctype) res.type(ctype);
  for (const h of PASSTHROUGH_HEADERS) {
    if (upstream.headers[h] != null) res.set(h, upstream.headers[h]);
  }
}

module.exports = {
  rewriteManifest,
  absolutizeManifest,
  maxVariantHeight,
  filterLowVariants,
  splitFallback,
  proxyUri,
  isManifest,
  looksLikeManifest,
  probeStream,
  fetchManifest,
  createHlsHandlers,
};

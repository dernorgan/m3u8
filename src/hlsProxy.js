const dns = require('dns');
const net = require('net');
const { pipeline } = require('stream/promises');
const { Agent, request } = require('undici');

const { normalizeSourceUrl } = require('./sourceUrl');

const MAX_REDIRECTS = 5;
const MAX_MANIFEST_BYTES = 10 * 1024 * 1024;
const USER_AGENT = 'Mozilla/5.0';
const FORWARDED_HEADERS = ['content-type', 'content-length', 'content-range', 'content-encoding', 'accept-ranges', 'etag', 'last-modified'];
/** Tags whose URI (attribute or following line) points to another playlist. */
const PLAYLIST_TAGS = /^#EXT-X-(STREAM-INF|MEDIA|I-FRAME-STREAM-INF|RENDITION-REPORT):/;

class ProxyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const privateAddresses = new net.BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
].forEach(([address, prefix]) => privateAddresses.addSubnet(address, prefix, 'ipv4'));
[
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
].forEach(([address, prefix]) => privateAddresses.addSubnet(address, prefix, 'ipv6'));

function isPrivateAddress(address) {
  return privateAddresses.check(address, net.isIPv6(address) ? 'ipv6' : 'ipv4');
}

/** DNS lookup that refuses hosts resolving to the server's own network. */
function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) {
      callback(error);
    } else if (addresses.some(({ address }) => isPrivateAddress(address))) {
      callback(new ProxyError(403, 'This host is not allowed.'));
    } else if (options.all) {
      callback(null, addresses);
    } else {
      callback(null, addresses[0].address, addresses[0].family);
    }
  });
}

function rewriteManifest(body, baseUrl) {
  const toProxyUrl = (uri, isPlaylist) => {
    let url;

    try {
      url = new URL(uri, baseUrl);
    } catch {
      return uri;
    }

    // data:, skd: and similar URIs are handled by the player itself.
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return uri;
    }

    return `/proxy/${isPlaylist ? 'manifest' : 'stream'}?url=${encodeURIComponent(url.href)}`;
  };

  let nextIsPlaylist = false;

  return body
    .split(/\r?\n/)
    .map((rawLine) => {
      const line = rawLine.trim();

      if (!line) {
        return line;
      }

      if (line.startsWith('#')) {
        const isPlaylist = PLAYLIST_TAGS.test(line);
        nextIsPlaylist ||= line.startsWith('#EXT-X-STREAM-INF:');
        return line.startsWith('#EXT')
          ? line.replace(/([:,]URI=")([^"]+)"/g, (_, prefix, uri) => `${prefix}${toProxyUrl(uri, isPlaylist)}"`)
          : line;
      }

      const rewritten = toProxyUrl(line, nextIsPlaylist);
      nextIsPlaylist = false;
      return rewritten;
    })
    .join('\n');
}

async function readText(stream, limit) {
  const chunks = [];
  let size = 0;

  for await (const chunk of stream) {
    size += chunk.length;

    if (size > limit) {
      throw new ProxyError(502, 'Remote manifest is too large.');
    }

    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString('utf8');
}

function registerHlsProxy(app, { allowPrivateHosts = process.env.ALLOW_PRIVATE_HOSTS === '1' } = {}) {
  const dispatcher = new Agent({
    headersTimeout: 15_000,
    bodyTimeout: 30_000,
    connect: { timeout: 10_000, ...(allowPrivateHosts ? {} : { lookup: publicLookup }) },
  });

  /** Opens the URL, following redirects and re-checking every hop. */
  async function openUpstream(startUrl, { signal, range }) {
    let url = startUrl;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const { hostname, origin } = new URL(url);
      const host = hostname.replace(/^\[|\]$/g, '');

      // IP literals never reach the DNS lookup, so they are checked here.
      if (!allowPrivateHosts && net.isIP(host) && isPrivateAddress(host)) {
        throw new ProxyError(403, 'This host is not allowed.');
      }

      const upstream = await request(url, {
        dispatcher,
        signal,
        headers: {
          'user-agent': USER_AGENT,
          accept: '*/*',
          referer: `${origin}/`,
          ...(range ? { range } : {}),
        },
      });
      const { statusCode, headers, body } = upstream;

      if (statusCode >= 200 && statusCode < 300) {
        return { ...upstream, url };
      }

      await body.dump();

      if (statusCode < 300 || statusCode >= 400 || !headers.location) {
        throw new ProxyError(statusCode >= 400 ? statusCode : 502, `Remote source responded with ${statusCode}.`);
      }

      url = normalizeSourceUrl(new URL(headers.location, url).href);

      if (!url) {
        throw new ProxyError(502, 'Remote source returned an invalid redirect.');
      }
    }

    throw new ProxyError(502, 'Too many redirects.');
  }

  function proxyRoute(handler, { forwardRange = false } = {}) {
    return async (req, res) => {
      const url = normalizeSourceUrl(req.query.url);

      if (!url) {
        res.status(400).json({ error: 'Missing or invalid URL.' });
        return;
      }

      // Stop downloading as soon as the viewer seeks away or closes the page.
      const abort = new AbortController();
      res.on('close', () => abort.abort());

      // Remote content must never run as a page on our origin.
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader('X-Content-Type-Options', 'nosniff');

      try {
        const range = forwardRange ? req.headers.range : undefined;
        const upstream = await openUpstream(url, { signal: abort.signal, range });
        await handler(upstream, res);
      } catch (error) {
        if (abort.signal.aborted) {
          return;
        }

        if (res.headersSent) {
          res.destroy();
          return;
        }

        const isKnown = error instanceof ProxyError;
        res
          .status(isKnown ? error.status : 502)
          .json({ error: isKnown ? error.message : 'Unable to fetch the remote source.' });
      }
    };
  }

  app.get('/proxy/manifest', proxyRoute(async ({ body, url }, res) => {
    const manifest = await readText(body, MAX_MANIFEST_BYTES);

    if (!manifest.replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U')) {
      throw new ProxyError(502, 'Remote source is not an HLS playlist.');
    }

    res.setHeader('Cache-Control', 'no-cache');
    res.type('application/vnd.apple.mpegurl').send(rewriteManifest(manifest, url));
  }));

  app.get('/proxy/stream', proxyRoute(async ({ statusCode, headers, body }, res) => {
    res.status(statusCode);

    FORWARDED_HEADERS.forEach((name) => {
      if (headers[name]) {
        res.setHeader(name, headers[name]);
      }
    });

    // Lets the browser reuse segments when somebody seeks back.
    res.setHeader('Cache-Control', headers['cache-control'] || 'private, max-age=300');
    await pipeline(body, res);
  }, { forwardRange: true }));
}

module.exports = { registerHlsProxy, rewriteManifest, isPrivateAddress };

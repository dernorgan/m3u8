const MAX_URL_LENGTH = 8192;

/** Returns a normalized http(s) URL, or '' when the input is not one. */
function normalizeSourceUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length > MAX_URL_LENGTH) {
    return '';
  }

  try {
    const url = new URL(rawUrl.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
  } catch {
    return '';
  }
}

module.exports = { normalizeSourceUrl };

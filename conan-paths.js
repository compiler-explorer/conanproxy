// Requests under /v1 and /v2 are handed to the conan server, which turns the path (and some JSON body fields)
// into file names. The conan server decodes the path itself, and anything in between may normalise it differently
// from us. So rather than look for bad patterns in whatever the client sent, accept only paths made of plain
// segments and forward the path rebuilt from those segments: what was checked is exactly what the server sees.

// Names, versions, hashes, revisions and file names. Nothing conan clients send falls outside this.
const plainSegment = /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,199}$/;
const maxSegments = 40;

// `path` is the URL path without the query string. Returns the path to forward, or null to refuse.
function canonicalConanPath(path) {
    if (typeof path !== 'string' || path[0] !== '/') return null;
    const rawSegments = path.slice(1).split('/');
    if (rawSegments.length > maxSegments) return null;
    const segments = [];
    for (const raw of rawSegments) {
        let decoded;
        try {
            decoded = decodeURIComponent(raw);
        } catch (e) {
            return null;
        }
        if (!plainSegment.test(decoded)) return null;
        segments.push(decoded);
    }
    return '/' + segments.map(encodeURIComponent).join('/');
}

function isUnsafeBodyString(value) {
    if (value.length > 1000) return true;
    if (/[\\\0]/.test(value) || value[0] === '/') return true;
    return value.split('/').some(segment => segment === '.' || segment === '..');
}

// The conan server builds file names from strings in JSON bodies too (file lists, package ids).
function hasUnsafeBody(body, depth = 0) {
    if (depth > 8) return true;
    if (typeof body === 'string') return isUnsafeBodyString(body);
    if (Array.isArray(body)) return body.some(item => hasUnsafeBody(item, depth + 1));
    if (body && typeof body === 'object') {
        return Object.entries(body).some(([key, value]) => isUnsafeBodyString(key) || hasUnsafeBody(value, depth + 1));
    }
    return false;
}

// What conan clients do: read with GET or HEAD, send files with PUT, and POST a JSON file list to ask where to
// upload. The conan server also has delete routes; nothing of ours calls them through here.
const readOrUpload = new Set(['GET', 'HEAD', 'PUT']);

function baseContentType(req) {
    return ((req.headers && req.headers['content-type']) || '').split(';')[0].trim().toLowerCase();
}

// Express middleware for the routes that proxy to the conan server. Mounted, so `req.url` has no /v1 or /v2 prefix.
function guardConanApi(req, res, next) {
    const queryAt = req.url.indexOf('?');
    const path = queryAt === -1 ? req.url : req.url.slice(0, queryAt);
    const query = queryAt === -1 ? '' : req.url.slice(queryAt);
    const canonical = canonicalConanPath(path);
    if (canonical === null) {
        res.sendStatus(400);
        return;
    }
    if (req.method === 'POST') {
        // The body must be JSON that was parsed here (body-parser sets `_body`), so it has been through the check
        // below and is what forwardParsedBody sends on.
        if (!canonical.endsWith('/upload_urls') || baseContentType(req) !== 'application/json' || !req._body ||
            hasUnsafeBody(req.body)) {
            res.sendStatus(400);
            return;
        }
    } else if (!readOrUpload.has(req.method)) {
        res.sendStatus(405);
        return;
    }
    req.url = canonical + query;
    next();
}

// For http-proxy's `proxyReq` event. body-parser has already consumed a body it parsed, so nothing would be
// piped upstream: write it out again, whatever it was (an empty object included), with a length that matches.
// Otherwise the upstream server waits for bytes that never come.
function forwardParsedBody(proxyReq, req) {
    if (!req._body) return;
    const contentType = baseContentType(req);
    let bodyData;
    if (contentType === 'application/x-www-form-urlencoded') {
        bodyData = typeof req.body === 'string' ? req.body :
            Object.entries(req.body || {}).map(([key, value]) =>
                encodeURIComponent(key) + '=' + encodeURIComponent(value)).join('&');
    } else {
        bodyData = JSON.stringify(req.body === undefined ? {} : req.body);
    }
    // body-parser has also undone any chunking and compression.
    proxyReq.removeHeader('Transfer-Encoding');
    proxyReq.removeHeader('Content-Encoding');
    proxyReq.setHeader('Content-Length', Buffer.byteLength(bodyData));
    proxyReq.write(bodyData);
}

module.exports = {canonicalConanPath, hasUnsafeBody, guardConanApi, forwardParsedBody};

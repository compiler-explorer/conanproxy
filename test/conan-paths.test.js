const test = require('node:test');
const assert = require('node:assert');
const {canonicalConanPath, hasUnsafeBody, guardConanApi, forwardParsedBody} = require('../conan-paths');

test('paths conan clients send pass through unchanged', () => {
    for (const path of [
        '/ping',
        '/users/authenticate',
        '/conans/search',
        '/conans/fmt/10.0.0/fmt/10.0.0/search',
        '/conans/fmt/trunk/fmt/trunk/packages/128761e3414122b3e51ee08576029f442aee0ae7/download_urls',
        '/files/sqlite/3.40.0/sqlite/3.40.0/0/package/882d9e2501226719fb02e24cda07ede0af8fb77d/0/conan_package.tgz',
        '/files/benchmark/trunk/benchmark/trunk/0/export/conanmanifest.txt',
        '/conans/zlib/1.2.11/_/_/revisions',
    ]) {
        assert.strictEqual(canonicalConanPath(path), path);
    }
});

test('an encoded plus in a version is kept encoded', () => {
    assert.strictEqual(canonicalConanPath('/conans/toml/1.2.3%2Bspec-1.1.0/toml/1.2.3%2Bspec-1.1.0/search'),
        '/conans/toml/1.2.3%2Bspec-1.1.0/toml/1.2.3%2Bspec-1.1.0/search');
    assert.strictEqual(canonicalConanPath('/conans/toml/1.2.3+spec/toml/1.2.3+spec/search'),
        '/conans/toml/1.2.3%2Bspec/toml/1.2.3%2Bspec/search');
});

test('anything that is not a plain segment is refused', () => {
    const base = '/conans/aa/1.0/xx/yy/revisions/0/packages/zz/revisions/0/files/';
    for (const path of [
        base + '../x',
        base + '..',
        base + '.',
        base + '%2e%2e/x',
        base + '.%2e/x',
        base + '%2fetc/hostname',
        base + '%2Fetc%2Fhostname',
        base + '%252fetc/hostname',
        base + '%25252fetc/hostname',
        base + '/etc/hostname',
        base + 'a//b',
        base + 'a/',
        base + '%5cetc',
        base + 'a%5c..%5cb',
        base + 'a%00b',
        base + 'a%0ab',
        base + 'a b',
        base + 'a%20b',
        base + '.hidden',
        base + '%',
        base + '%zz',
        base + '%c0%af',
        base + 'caf%C3%A9',
        base + 'a;b',
        base + 'a:b',
        base + '~',
        base + 'x'.repeat(201),
        '',
        '/',
        'conans',
        '//conans',
        '/conans/' + 'a/'.repeat(40) + 'a',
    ]) {
        assert.strictEqual(canonicalConanPath(path), null, path);
    }
});

test('bodies: file lists and ids pass, path tricks do not', () => {
    assert.strictEqual(hasUnsafeBody(undefined), false);
    assert.strictEqual(hasUnsafeBody({}), false);
    assert.strictEqual(hasUnsafeBody({'conan_package.tgz': 1234, 'conaninfo.txt': 10}), false);
    assert.strictEqual(hasUnsafeBody({files: ['conanfile.py', 'sub/dir/file.txt']}), false);
    assert.strictEqual(hasUnsafeBody({package_ids: ['128761e3414122b3e51ee08576029f442aee0ae7']}), false);
    assert.strictEqual(hasUnsafeBody({'../x': 1}), true);
    assert.strictEqual(hasUnsafeBody({'/home/ce/x': 1}), true);
    assert.strictEqual(hasUnsafeBody({files: ['a/../../b']}), true);
    assert.strictEqual(hasUnsafeBody({files: ['a\\b']}), true);
    assert.strictEqual(hasUnsafeBody({files: ['a\0b']}), true);
    assert.strictEqual(hasUnsafeBody({a: {b: {c: ['..']}}}), true);
    assert.strictEqual(hasUnsafeBody('/abs'), true);
});

function run(url, {method = 'GET', body, headers = {}, parsed = false} = {}) {
    const req = {url, method, body, headers, _body: parsed};
    const result = {};
    guardConanApi(req, {sendStatus: status => { result.status = status; }}, () => { result.next = true; });
    return {...result, url: req.url};
}

const json = {'content-type': 'application/json'};

test('middleware forwards the rebuilt path and keeps the query string', () => {
    assert.deepStrictEqual(run('/files/fmt/1.0/fmt/1.0/0/export/conanfile.py?signature=a.b.c%2F%3D'),
        {next: true, url: '/files/fmt/1.0/fmt/1.0/0/export/conanfile.py?signature=a.b.c%2F%3D'});
    assert.deepStrictEqual(run('/conans/search?q=fmt/*'), {next: true, url: '/conans/search?q=fmt/*'});
    assert.strictEqual(run('/files/fmt/1.0/fmt/1.0/0/export/conanfile.py?signature=x', {method: 'PUT'}).next, true);
    assert.strictEqual(run('/ping', {method: 'HEAD'}).next, true);
});

test('middleware refuses bad paths whatever the method', () => {
    const bad = '/conans/a/1/b/c/revisions/0/packages/z/revisions/0/files/%2fetc/hostname';
    for (const method of ['GET', 'PUT', 'POST', 'DELETE']) assert.strictEqual(run(bad, {method}).status, 400);
});

test('only reads, file uploads and upload_urls requests go through', () => {
    const packages = '/conans/fmt/1.0/fmt/1.0/revisions/0/packages';
    for (const method of ['DELETE', 'PATCH', 'TRACE', 'CONNECT', 'OPTIONS']) {
        assert.strictEqual(run(packages, {method}).status, 405, method);
    }
    const ok = {method: 'POST', headers: json, parsed: true};
    assert.strictEqual(run('/conans/fmt/1.0/fmt/1.0/upload_urls', {...ok, body: {'conanfile.py': 3}}).next, true);
    assert.strictEqual(run('/conans/fmt/1.0/fmt/1.0/packages/abc/upload_urls', {...ok, body: {}}).next, true);
    assert.strictEqual(run('/conans/fmt/1.0/fmt/1.0/packages/delete', {...ok, body: {}}).status, 400);
    assert.strictEqual(run('/conans/fmt/1.0/fmt/1.0/remove_files', {...ok, body: {files: []}}).status, 400);
});

test('a POST body must be JSON that was parsed and checked here', () => {
    const url = '/conans/fmt/1.0/fmt/1.0/upload_urls';
    assert.strictEqual(run(url, {method: 'POST', headers: json, parsed: true, body: {'../../x': 3}}).status, 400);
    assert.strictEqual(run(url, {method: 'POST', headers: {'content-type': 'text/plain'}, body: {}}).status, 400);
    assert.strictEqual(run(url, {method: 'POST', headers: {'content-type': 'application/json-rpc'}, body: {}}).status, 400);
    assert.strictEqual(run(url, {method: 'POST', headers: json, parsed: false, body: {}}).status, 400);
    assert.strictEqual(run(url, {method: 'POST', body: {}}).status, 400);
    assert.strictEqual(run(url, {method: 'POST', headers: {'content-type': 'Application/JSON; charset=utf-8'},
        parsed: true, body: {'conanfile.py': 3}}).next, true);
});

function forwarded(req) {
    const sent = {headers: {'transfer-encoding': 'chunked', 'content-encoding': 'gzip'}, body: null};
    forwardParsedBody({
        setHeader: (name, value) => { sent.headers[name.toLowerCase()] = value; },
        removeHeader: name => { delete sent.headers[name.toLowerCase()]; },
        write: data => { sent.body = data; },
    }, req);
    return sent;
}

test('a body parsed here is written upstream with a matching length', () => {
    for (const [headers, body, expected] of [
        [json, {'conanfile.py': 3}, '{"conanfile.py":3}'],
        [json, {}, '{}'],
        [{'content-type': 'application/json; charset=utf-8'}, {a: 'é'}, '{"a":"é"}'],
        [{'content-type': 'application/x-www-form-urlencoded'}, {a: 'b c', d: 'e'}, 'a=b%20c&d=e'],
        [{'content-type': 'application/x-www-form-urlencoded'}, {}, ''],
    ]) {
        const sent = forwarded({headers, body, _body: true});
        assert.strictEqual(sent.body, expected);
        assert.strictEqual(sent.headers['content-length'], Buffer.byteLength(expected));
        assert.strictEqual(sent.headers['transfer-encoding'], undefined);
        assert.strictEqual(sent.headers['content-encoding'], undefined);
    }
});

test('a body that was not parsed here is left to be piped', () => {
    const sent = forwarded({headers: {'content-type': 'application/octet-stream'}, body: {}});
    assert.strictEqual(sent.body, null);
    assert.strictEqual(sent.headers['transfer-encoding'], 'chunked');
});

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {S3Client} = require('@aws-sdk/client-s3');
const {BuildLogging} = require('../build-logging');
const {PublicExport} = require('../public-export');

class FakeS3 extends S3Client {
    constructor() {
        super({region: 'us-east-1'});
        this.objects = new Map();
        this.puts = [];
        this.failing = false;
    }

    async send(command) {
        const input = command.input;
        if (command.constructor.name === 'ListObjectsV2Command') {
            return {Contents: [...this.objects.keys()].filter((key) => key.startsWith(input.Prefix)).map((Key) => ({Key}))};
        }
        if (this.failing) throw new Error('S3 is down');
        this.puts.push(input.Key);
        this.objects.set(input.Key, input);
        return {};
    }
}

async function setup(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'conanproxy-'));
    const logging = new BuildLogging(path.join(directory, 'builds.db'));
    await logging.connect();

    // Answers every path with its own (decoded) name, unless the test says otherwise.
    const responses = new Map();
    const server = http.createServer((req, res) => {
        const url = decodeURIComponent(req.url);
        const {status, body} = {status: 200, body: url, ...responses.get(url)};
        res.writeHead(status, {'Content-Type': 'text/plain', 'Content-Disposition': 'inline'});
        res.end(body);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    t.after(async () => {
        server.close();
        await logging.connection.close();
        fs.rmSync(directory, {recursive: true});
    });

    const s3 = new FakeS3();
    const origin = `http://127.0.0.1:${server.address().port}`;
    return {logging, responses, s3, publicExport: new PublicExport(s3, 'bucket', origin, logging)};
}

test('publishes pages, lists, packages and logs under the paths people use', async (t) => {
    const {logging, s3, publicExport} = await setup(t);
    await logging.setBuildFailed('fmt', '1.1+spec', 'gcc', 'g141', '', 'libstdc++', '', 'the log', 'abc');
    const [{build_dt}] = await logging.listFailuresForVersion('fmt', '1.1+spec');

    await publicExport.run(['zlib/1.3.1']);

    for (const key of ['index.html', 'libraries', 'libraries/cpp', 'failures', 'failures/zlib/1.3.1',
        'failures/fmt/1.1+spec', 'annotations/zlib/1.3.1', 'binaries/zlib/1.3.1', `getlogging/fmt/1.1+spec/ /${build_dt}`]) {
        assert.strictEqual(s3.objects.get(key).Body.toString(), `/${key}`);
    }
    assert.strictEqual(s3.objects.get('libraries').ContentType, 'text/plain');
    assert.strictEqual(s3.objects.get('libraries').ContentDisposition, 'inline');
});

test('a second run writes only what changed', async (t) => {
    const {logging, responses, s3, publicExport} = await setup(t);
    await publicExport.run(['zlib/1.3.1']);
    s3.puts = [];

    responses.set('/libraries', {body: 'new'});
    await logging.queueExport('binaries/zlib/1.3.1');
    await publicExport.run(['zlib/1.3.1']);

    assert.deepStrictEqual(s3.puts, ['libraries', 'binaries/zlib/1.3.1']);
});

test('a version whose failures were cleared is published again', async (t) => {
    const {logging, s3, publicExport} = await setup(t);
    await logging.setBuildFailed('fmt', '1', 'gcc', 'g141', '', '', '', 'the log', 'abc');
    await publicExport.run([]);
    await logging.connection.run('delete from latest');
    s3.puts = [];

    // As after a restart, when nothing is remembered.
    publicExport.published.clear();
    await publicExport.run([]);
    assert.ok(s3.puts.includes('failures/fmt/1'));
});

test('a server error is not published and is tried again', async (t) => {
    const {responses, s3, publicExport} = await setup(t);
    t.mock.method(console, 'error', () => {});
    responses.set('/binaries/zlib/1.3.1', {status: 500});
    await publicExport.run(['zlib/1.3.1']);
    assert.ok(!s3.objects.has('binaries/zlib/1.3.1'));
    assert.ok(s3.objects.has('annotations/zlib/1.3.1'));

    responses.clear();
    await publicExport.run(['zlib/1.3.1']);
    assert.ok(s3.objects.has('binaries/zlib/1.3.1'));
});

test('a log that has gone since it was queued is dropped', async (t) => {
    const {logging, responses, s3, publicExport} = await setup(t);
    await logging.queueExport('getlogging/fmt/1/x86/2');
    responses.set('/getlogging/fmt/1/x86/2', {status: 404});
    await publicExport.run([]);
    assert.ok(!s3.objects.has('getlogging/fmt/1/x86/2'));
    assert.deepStrictEqual(await logging.listQueuedExports(10), []);
});

test('nothing leaves the queue while S3 is failing', async (t) => {
    const {logging, s3, publicExport} = await setup(t);
    await logging.queueExport('getlogging/fmt/1/x86/2');
    s3.failing = true;
    await assert.rejects(publicExport.publishQueued(), /S3 is down/);
    assert.strictEqual((await logging.listQueuedExports(10)).length, 1);
});

test('a path queued again while it is being copied stays queued', async (t) => {
    const {logging, s3, publicExport} = await setup(t);
    await logging.queueExport('binaries/zlib/1.3.1');
    const send = s3.send.bind(s3);
    s3.send = async (command) => {
        await logging.queueExport('binaries/zlib/1.3.1');
        return send(command);
    };
    await publicExport.publishQueued();
    assert.strictEqual((await logging.listQueuedExports(10)).length, 1);
});

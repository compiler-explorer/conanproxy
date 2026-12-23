const
    crypto = require('crypto'),
    fs = require('fs').promises,
    { PutObjectCommand, paginateListObjectsV2 } = require('@aws-sdk/client-s3');

const listPaths = ['libraries', 'libraries/cpp', 'libraries/rust', 'libraries/fortran', 'libraries/go',
    'compilerfailurerates', 'failures'];

// How many queued paths one run copies, so that the lists above stay fresh while a long queue drains.
const batchSize = 5000;

// Copies what this server shows people to an S3 bucket, which is what the public sees. Every object is the response
// of the same path here, so the pages work the same from either place.
class PublicExport {
    constructor(s3, bucket, origin, buildlogging) {
        this.s3 = s3;
        this.bucket = bucket;
        this.origin = origin;
        this.buildlogging = buildlogging;
        this.published = new Map();
    }

    // Returns null when there is nothing at that path (any more).
    async read(path) {
        const url = `${this.origin}/${path.split('/').map(encodeURIComponent).join('/')}`;
        // eslint-disable-next-line no-undef
        const response = await fetch(url);
        const body = Buffer.from(await response.arrayBuffer());
        if (response.status >= 400 && response.status < 500) return null;
        if (!response.ok) throw new Error(`${url} returned ${response.status}`);
        return {
            body,
            type: response.headers.get('content-type'),
            disposition: response.headers.get('content-disposition') || undefined
        };
    }

    async write(path, page) {
        await this.s3.send(new PutObjectCommand({
            Bucket: this.bucket,
            Key: path,
            Body: page.body,
            ContentType: page.type,
            ContentDisposition: page.disposition,
            CacheControl: 'max-age=300'
        }));
    }

    async publishIfChanged(path) {
        const page = await this.read(path);
        if (!page) return;
        const hash = crypto.createHash('sha256').update(page.body).digest('hex');
        if (this.published.get(path) === hash) return;
        await this.write(path, page);
        this.published.set(path, hash);
    }

    // Every 'library/version' published under kind/.
    async publishedVersions(kind) {
        const versions = new Set();
        for await (const list of paginateListObjectsV2({ client: this.s3 }, { Bucket: this.bucket, Prefix: `${kind}/` })) {
            for (const object of list.Contents || []) versions.add(object.Key.substring(kind.length + 1));
        }
        return versions;
    }

    async queueUnpublishedPackages(versions) {
        for (const kind of ['annotations', 'binaries']) {
            const existing = await this.publishedVersions(kind);
            for (const version of versions) {
                if (!existing.has(version)) await this.buildlogging.queueExport(`${kind}/${version}`);
            }
        }
    }

    async publishQueued() {
        for (const { id, path } of await this.buildlogging.listQueuedExports(batchSize)) {
            let page;
            try {
                page = await this.read(path);
            } catch (e) {
                // Stays queued, for the next run to try again.
                console.error('Public export:', e);
                continue;
            }
            if (page) await this.write(path, page);
            await this.buildlogging.removeQueuedExport(id);
        }
    }

    // versions: every 'library/version' that has packages.
    async run(versions) {
        for (const file of await fs.readdir('html')) await this.publishIfChanged(file);
        for (const path of listPaths) await this.publishIfChanged(path);

        const failing = (await this.buildlogging.listFailedVersions()).map((row) => `${row.library}/${row.library_version}`);
        // Those published before too: their failures may have been cleared since.
        const published = await this.publishedVersions('failures');
        for (const version of new Set([...versions, ...failing, ...published])) await this.publishIfChanged(`failures/${version}`);

        await this.queueUnpublishedPackages(versions);
        await this.publishQueued();
    }
}

module.exports = {
    PublicExport
};

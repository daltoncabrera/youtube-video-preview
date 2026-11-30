const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { root, read } = require('./helpers.cjs');

function readPngDimensions(filePath) {
    const buffer = fs.readFileSync(filePath);
    assert.deepEqual(buffer.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), `${filePath} must be a valid PNG`);
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

test('manifest references existing files and loads shared state before the content script', () => {
    const manifest = JSON.parse(read('youtube_preview_popup/manifest.json'));
    assert.equal(manifest.manifest_version, 3);
    const scripts = manifest.content_scripts[0].js;
    assert.ok(scripts.indexOf('state-store.js') < scripts.indexOf('content.js'));
    const actionIcons = typeof manifest.action.default_icon === 'string'
        ? [manifest.action.default_icon]
        : Object.values(manifest.action.default_icon || {});
    const assets = [manifest.action.default_popup, manifest.background.service_worker,
        ...Object.values(manifest.icons), ...actionIcons,
        ...manifest.content_scripts.flatMap(item => [...item.js, ...(item.css || [])])];
    for (const asset of assets) assert.ok(fs.existsSync(path.join(root, 'youtube_preview_popup', asset)), asset);
});

test('manifest icons have exact declared PNG pixel dimensions', () => {
    const manifest = JSON.parse(read('youtube_preview_popup/manifest.json'));
    for (const iconMap of [manifest.icons, manifest.action.default_icon]) {
        for (const [size, relPath] of Object.entries(iconMap)) {
            const expected = Number(size);
            const dims = readPngDimensions(path.join(root, 'youtube_preview_popup', relPath));
            assert.equal(dims.width, expected, `${relPath} width`);
            assert.equal(dims.height, expected, `${relPath} height`);
        }
    }
});

test('popup HTML references existing assets and complies with MV3 CSP (no inline scripts or handlers)', () => {
    const html = read('youtube_preview_popup/popup.html');
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), 'popup.html must not contain inline scripts');
    assert.ok(!/\son[a-z]+\s*=/i.test(html), 'popup.html must not contain inline event handlers');
    for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
        const relPath = match[1];
        if (!/^https?:\/\//.test(relPath)) {
            assert.ok(fs.existsSync(path.join(root, 'youtube_preview_popup', relPath)), `Missing asset ${relPath}`);
        }
    }
});

test('thumbnail interaction protection is installed before YouTube page scripts', () => {
    const manifest = JSON.parse(read('youtube_preview_popup/manifest.json'));
    const guard = manifest.content_scripts.find(item => item.js.includes('preview-interactions.js'));
    assert.equal(guard.run_at, 'document_start');
    assert.equal(guard.all_frames, manifest.content_scripts[0].all_frames);
});

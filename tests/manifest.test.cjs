const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { root, read } = require('./helpers.cjs');

test('manifest references existing files and loads shared state before the content script', () => {
    const manifest = JSON.parse(read('youtube_preview_popup/manifest.json'));
    const scripts = manifest.content_scripts[0].js;
    assert.ok(scripts.indexOf('state-store.js') < scripts.indexOf('content.js'));
    const assets = [manifest.action.default_popup, manifest.background.service_worker, ...Object.values(manifest.icons),
        ...manifest.content_scripts.flatMap(item => [...item.js, ...(item.css || [])])];
    for (const asset of assets) assert.ok(fs.existsSync(path.join(root, 'youtube_preview_popup', asset)), asset);
});

test('thumbnail interaction protection is installed before YouTube page scripts', () => {
    const manifest = JSON.parse(read('youtube_preview_popup/manifest.json'));
    const guard = manifest.content_scripts.find(item => item.js.includes('preview-interactions.js'));
    assert.equal(guard.run_at, 'document_start');
    assert.equal(guard.all_frames, manifest.content_scripts[0].all_frames);
});

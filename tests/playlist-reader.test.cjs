const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const reader = require('../youtube_preview_popup/playlist-reader.js');
const { read, content, playbackHarness, A, B, C, D, E } = require('./helpers.cjs');

const legacy = id => ({ playlistVideoRenderer: { videoId: id, title: { simpleText: id } } });
const modern = id => ({ lockupViewModel: { contentId: id, contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
    metadata: { lockupMetadataViewModel: { title: { content: id } } } } });
const continuation = token => ({ continuationItemViewModel: {
    continuationCommand: { innertubeCommand: { continuationCommand: { token } } }
} });
function html(items, config = true, counts = null) {
    const data = { contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: {
        selected: true, content: { sectionListRenderer: { contents: items } }
    } }] } }, metadata: { playlistMetadataRenderer: { title: 'A playlist' } } };
    if (counts) {
        data.header = { playlistHeaderRenderer: { numVideosText: { simpleText: `${counts.total} videos` } } };
        data.alerts = counts.alerts || [{ alertRenderer: { text: { simpleText: `${counts.hidden} unavailable videos are hidden` } } }];
        if (counts.duplicate) data.alerts.push(data.alerts[0]);
    }
    return `<script>var ytInitialData = ${JSON.stringify(data)};</script>` + (config
        ? '<script>ytcfg.set({"INNERTUBE_API_KEY":"public-test-key","INNERTUBE_CONTEXT":{"client":{"clientName":"WEB","clientVersion":"test"}}});</script>' : '');
}

test('first-video lookup reads current playlist cards and excludes recommendations and unavailable entries', async () => {
    const page = html([{ playlistVideoRenderer: { videoId: E, isPlayable: false } }, modern(D), legacy(C)], false);
    let requests = 0;
    const result = await reader.load('PLtest', { firstOnly: true, fetcher: async () => {
        requests++; return { ok: true, text: async () => page };
    } });
    assert.deepEqual(result.videos.map(v => v.videoId), [D]); assert.equal(requests, 1);
});

test('whole-playlist lookup follows continuation pages in order and deduplicates', async () => {
    const requests = [];
    const result = await reader.load('PLtest', { fetcher: async (url, options) => {
        requests.push({ url, options });
        if (requests.length === 1) return { ok: true, text: async () => html([legacy(A), continuation('one')]) };
        const items = requests.length === 2 ? [modern(A), modern(B), continuation('two')] : [modern(C)];
        return { ok: true, json: async () => ({ onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: items } }] }) };
    } });
    assert.deepEqual(result.videos.map(v => v.videoId), [A, B, C]); assert.equal(requests.length, 3);
    assert.equal(JSON.parse(requests[1].options.body).continuation, 'one');
    assert.equal(JSON.parse(requests[2].options.body).continuation, 'two');
    assert.ok(requests.every(request => request.options.credentials === 'include'));
});

test('a declared playable count proves completion despite a terminal token', async () => {
    let calls = 0;
    const result = await reader.load('PLtest', { fetcher: async () => {
        calls++; return { ok: true, text: async () => html([legacy(A), modern(B), modern(C), continuation('terminal')], false, { total: 5, hidden: 2 }) };
    } });
    assert.equal(result.videos.length, 3); assert.equal(calls, 1);
});

test('Liked videos with an unnumbered hidden-video notice imports all playable pages', async () => {
    const initial = html([legacy(A), continuation('more')], true, { total: 192, alerts: [
        { alertWithButtonRenderer: { text: { runs: [{ text: 'Se ocultaron los ' }, { text: 'videos no disponibles' }] } } }
    ] });
    const load = data => reader.load('LL', { fetcher: async (url, options) => options.body
        ? { ok: true, json: async () => data }
        : { ok: true, text: async () => initial } });
    const result = await load({ onResponseReceivedActions: [{ appendContinuationItemsAction: {
        continuationItems: [modern(B), modern(C)]
    } }] });
    assert.deepEqual(result.videos.map(video => video.videoId), [A, B, C]);
    await assert.rejects(load({ responseContext: {} }), /complete/);
});

test('a numbered notice takes precedence over a generic hidden-video notice in either order', () => {
    const generic = { alertRenderer: { text: { simpleText: 'Unavailable videos are hidden' } } };
    const exact = { alertRenderer: { text: { simpleText: '2 unavailable videos are hidden' } } };
    for (const alerts of [[generic, exact], [exact, generic]]) {
        assert.equal(reader.extractPage(html([legacy(A)], false, { total: 3, alerts })).expectedVideos, 1);
    }
});

for (const stalled of [false, true]) {
    test(`account playlist pagination ${stalled ? 'rejects a stalled native request' : 'waits for the last native page'} and removes its frame`, async () => {
        let time = 0, removed = false;
        const marker = {};
        const list = {
            querySelector() {
                if (time <= 1000) return marker;
                return null;
            },
            querySelectorAll() {
                const ids = time < 1000 ? [A] : time < 5000 || stalled ? [A, B] : [A, B, C];
                return ids.map(id => ({ href: `https://www.youtube.com/watch?v=${id}&list=LL`,
                    textContent: id, closest: () => list }));
            }
        };
        const frame = {
            style: {}, setAttribute() {}, remove() { removed = true; },
            contentDocument: { querySelectorAll: () => list.querySelectorAll(),
                documentElement: { scrollHeight: 100 }, defaultView: { scrollTo() {} } }
        };
        const context = vm.createContext({ URL, AbortSignal, Date: { now: () => time },
            setTimeout(resolve, ms) { time += ms; resolve(); },
            document: { createElement: () => frame, body: { appendChild() {} } } });
        vm.runInContext(read('youtube_preview_popup/playlist-reader.js'), context);
        const promise = context.YTPreviewPlaylist.load('LL', { fetcher: async (url, options) => options.body
            ? { ok: true, json: async () => ({ responseContext: {} }) }
            : { ok: true, text: async () => html([legacy(A), continuation('private-page')]) } });
        if (stalled) await assert.rejects(promise, /No videos were added/);
        else assert.deepEqual(Array.from((await promise).videos, video => video.videoId), [A, B, C]);
        assert.equal(removed, true);
    });
}

test('course pagination follows the video section rather than the surrounding page', async () => {
    const section = { itemSectionRenderer: { contents: [modern(A), continuation('next-videos')] } };
    const page = html([section, continuation('next-section')], true, { total: 2, hidden: 0 });
    const result = await reader.load('PLcourse', { fetcher: async (url, options) => {
        if (!options.body) return { ok: true, text: async () => page };
        assert.equal(JSON.parse(options.body).continuation, 'next-videos');
        return { ok: true, json: async () => ({ onResponseReceivedActions: [
            { appendContinuationItemsAction: { continuationItems: [modern(B)] } }
        ] }) };
    } });
    assert.deepEqual(result.videos.map(video => video.videoId), [A, B]);
});

test('empty continuation responses cannot masquerade as a complete playlist', async () => {
    for (const response of [{}, { responseContext: {} }, { onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: [] } }] }]) {
        let calls = 0;
        await assert.rejects(reader.load('PLtest', { fetcher: async () => ++calls === 1
            ? { ok: true, text: async () => html([legacy(A), continuation('more')]) }
            : { ok: true, json: async () => response } }), /complete/);
    }
});

test('reload continuation responses are read instead of silently ending the import', async () => {
    let calls = 0;
    const result = await reader.load('PLtest', { fetcher: async () => ++calls === 1
        ? { ok: true, text: async () => html([legacy(A), continuation('more')]) }
        : { ok: true, json: async () => ({ onResponseReceivedActions: [{ reloadContinuationItemsCommand: { continuationItems: [modern(B)] } }] }) } });
    assert.deepEqual(result.videos.map(v => v.videoId), [A, B]);
});

test('duplicate unavailable-video notices cannot falsely prove a partial list complete', async () => {
    let calls = 0;
    await assert.rejects(reader.load('PLtest', { fetcher: async () => ++calls === 1
        ? { ok: true, text: async () => html([legacy(A), continuation('more')], true, { total: 5, hidden: 2, duplicate: true }) }
        : { ok: true, json: async () => ({ responseContext: {} }) } }), /complete/);
    assert.equal(calls, 2);
});

test('abbreviated playlist counts cannot falsely prove completion', async () => {
    let calls = 0;
    await assert.rejects(reader.load('PLtest', { fetcher: async () => ++calls === 1
        ? { ok: true, text: async () => html([legacy(A), continuation('more')], true, { total: '1K', hidden: 0 }) }
        : { ok: true, json: async () => ({ responseContext: {} }) } }), /complete/);
    assert.equal(calls, 2);
});

test('duplicate-only final pages cannot falsely prove completion without a declared count', async () => {
    let calls = 0;
    await assert.rejects(reader.load('PLtest', { fetcher: async () => ++calls === 1
        ? { ok: true, text: async () => html([legacy(A), continuation('more')]) }
        : { ok: true, json: async () => ({ onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: [modern(A)] } }] }) } }), /complete/);
});

test('an empty declared playlist cannot use recommendation videos as its first video', async () => {
    await assert.rejects(reader.load('PLtest', { firstOnly: true, fetcher: async () => ({ ok: true,
        text: async () => html([modern(A)], false, { total: 0, hidden: 0 }) }) }), /No playable/);
});

test('an unavailable playlist and an incomplete or looping import fail instead of returning partial videos', async () => {
    await assert.rejects(reader.load('PLtest', { fetcher: async () => ({ ok: false }) }));
    await assert.rejects(reader.load('PLtest', { fetcher: async () => ({ ok: true,
        text: async () => html([legacy(A), continuation('one')], false) }) }), /remaining/);
    let calls = 0;
    await assert.rejects(reader.load('PLtest', { fetcher: async () => ++calls === 1
        ? { ok: true, text: async () => html([legacy(A), continuation('same')]) }
        : { ok: true, json: async () => ({ onResponseReceivedActions: [{ appendContinuationItemsAction: {
            continuationItems: [continuation('same')] } }] }) } }), /complete/);
    await assert.rejects(reader.load('RDmix', { fetcher: () => { throw new Error('Should not request a mix'); } }), /fixed/);
});

test('playlist metadata is parsed as JSON without evaluating scripts', () => {
    global.playlistInjected = false;
    assert.throws(() => reader.extractPage('<script>var ytInitialData = {x: (global.playlistInjected=true)};</script>'));
    assert.equal(global.playlistInjected, false); delete global.playlistInjected;
});

test('a playlist thumbnail uses its own primary link rather than secondary video links', () => {
    const context = vm.createContext({ URL, PREVIEW_VIDEO_LINK_SELECTOR: 'video links' });
    const start = content.indexOf('    function getPreviewTarget(');
    vm.runInContext(content.slice(start, content.indexOf('    // --- Button Injection', start)), context);
    const extract = content.indexOf('    function extractVideoId(');
    vm.runInContext(content.slice(extract, content.indexOf('    // Helper to extract video title', extract)), context);
    const primary = { getAttribute: () => `https://www.youtube.com/playlist?list=PLtest` };
    const host = { matches: () => false, closest: () => null, querySelector: () => primary };
    const target = context.getPreviewTarget(host, `https://www.youtube.com/watch?v=${E}`);
    assert.equal(target.playlistId, 'PLtest'); assert.equal(target.videoId, '');
    assert.match(target.url, /playlist\?list=PLtest/);
    primary.getAttribute = () => `/watch?v=${D}&list=PLtest`;
    assert.equal(context.getPreviewTarget(host, `/watch?v=${E}`).videoId, D);
});

for (const action of ['queue-insert', 'queue-append', 'queue-playlist']) {
    test(`${action} on a playlist card adds the first video or explicitly the whole list without playback`, async () => {
        const { state, worker } = await playbackHarness(); const requests = [], opened = [];
        const dropdown = { dataset: {}, style: {}, addEventListener() {} };
        const wrapper = { dataset: { videoId: '', playlistId: 'PLtest', previewUrl: 'https://www.youtube.com/playlist?list=PLtest' },
            _previewContainer: { querySelector: () => null } };
        const context = vm.createContext({ PlaybackState: state, hasValidExtensionContext: () => true, showNotification() {}, detectYouTubePlaylist: () => null,
            openPreview: url => opened.push(url), YTPreviewPlaylist: { async load(id, options) {
                requests.push({ id, options });
                return { videos: options.firstOnly ? [{ videoId: D, title: 'First' }] : [{ videoId: D }, { videoId: E }] };
            } } });
        const start = content.indexOf('    function setupDropdownEvents(');
        vm.runInContext(content.slice(start, content.indexOf('    // Refresh all dropdowns', start)), context);
        context.setupDropdownEvents(wrapper, dropdown);
        const button = { dataset: { action } };
        await dropdown._handlePreviewClick({ preventDefault() {}, stopPropagation() {} }, button);
        while (state.pendingWrites) await state.writeChain;
        assert.deepEqual(opened, []); assert.ok(worker.data.ytPreviewQueue.includes(D));
        assert.equal(worker.data.ytPreviewQueue.includes(E), action === 'queue-playlist');
        assert.equal(worker.data.ytPreviewCurrentVideoId, B);
        assert.equal(requests[0].options.firstOnly, action !== 'queue-playlist');
        assert.equal(button.disabled, false);
    });
}

test('a whole-playlist import preserves the current video and existing queue order in one write', async () => {
    const { state, worker } = await playbackHarness();
    const added = state.queueAppendMany([{ videoId: D }, { videoId: B }, { videoId: E }, { videoId: D }]);
    while (state.pendingWrites) await state.writeChain;
    assert.deepEqual(worker.data.ytPreviewQueue, [A, B, C, D, E]);
    assert.equal(worker.data.ytPreviewCurrentVideoId, B); assert.equal(worker.changes.length, 1);
    assert.equal(added, 2);
});

test('a slow first-video Preview waits for another click if native PiP activation expires', async () => {
    const { state } = await playbackHarness(); let requests = 0, previews = 0;
    const dropdown = { dataset: {}, style: {}, addEventListener() {} };
    const wrapper = { dataset: { videoId: '', playlistId: 'PLtest', previewUrl: '/playlist?list=PLtest' },
        _previewContainer: { querySelector: () => null } };
    const activation = { isActive: false };
    const context = vm.createContext({ PlaybackState: state, hasValidExtensionContext: () => true, navigator: { userActivation: activation }, currentStrategy: 'pip',
        showNotification() {}, detectYouTubePlaylist: () => null, openPreview: () => { previews++; },
        YTPreviewPlaylist: { async load() { requests++; return { videos: [{ videoId: D }] }; } } });
    const start = content.indexOf('    function setupDropdownEvents(');
    vm.runInContext(content.slice(start, content.indexOf('    // Refresh all dropdowns', start)), context);
    context.setupDropdownEvents(wrapper, dropdown);
    const button = { dataset: { action: 'preview-now' } }, event = { preventDefault() {}, stopPropagation() {} };
    await dropdown._handlePreviewClick(event, button);
    assert.equal(previews, 0); assert.equal(wrapper.dataset.videoId, D);
    activation.isActive = true; await dropdown._handlePreviewClick(event, button);
    assert.equal(previews, 1); assert.equal(requests, 1);
    while (state.pendingWrites) await state.writeChain;
});

test('missing JSON brace after ytInitialData fails cleanly instead of scanning index -1', () => {
    assert.throws(() => reader.extractPage('<style>body{color:red}</style><script>var ytInitialData = null;</script>'));
});

test('malformed INNERTUBE_CONTEXT does not break firstOnly playlist lookup', async () => {
    const page = html([legacy(A)], false) + '<script>"INNERTUBE_CONTEXT": not-json</script>';
    const result = await reader.load('PLtest', { firstOnly: true, fetcher: async () => ({ ok: true, text: async () => page }) });
    assert.deepEqual(result.videos.map(v => v.videoId), [A]);
});

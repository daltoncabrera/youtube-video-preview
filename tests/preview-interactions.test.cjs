const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { read, content, playbackHarness, D, B } = require('./helpers.cjs');

test('thumbnail scans skip image links in video descriptions and result snippets', () => {
    const added = [];
    const links = ['#description', '.metadata-snippet-container', 'ytd-thumbnail'].map(region => ({
        closest(selector) { return selector.split(/,\s*/).includes(region) ? this : null; },
        querySelector: selector => selector === 'img' ? {} : null,
        getAttribute: () => '/watch?v=' + D
    }));
    const context = vm.createContext({
        document: { querySelectorAll: () => links },
        PlaybackState: { persistedState: {} }, PREVIEW_VIDEO_LINK_SELECTOR: 'a',
        createPreviewButton: target => added.push(target)
    });
    vm.runInContext(content.slice(content.indexOf('    const DESCRIPTION_SELECTOR'),
        content.indexOf('    const Z_INDEX_POPUP')), context);
    vm.runInContext(content.slice(content.indexOf('    function processThumbnails()'),
        content.indexOf('    function getPreviewTarget')), context);
    context.processThumbnails();
    assert.deepEqual(added, [links[2]]);
});

async function harness() {
    const { state, worker } = await playbackHarness();
    const listeners = new Map(), timers = new Map(), calls = []; let timerId = 0, siteEvents = 0, lastDelay;
    const classes = new Set();
    const wrapper = {
        dataset: { videoId: D, videoTitle: '' }, _previewContainer: { querySelector: () => null },
        classList: { add: name => classes.add(name), remove: name => classes.delete(name) },
        querySelector: () => dropdown
    };
    const dropdown = {
        dataset: {}, style: {}, addEventListener() {}, closest: () => wrapper,
        querySelector: () => button('preview-now')
    };
    function button(action) {
        return {
            dataset: { action },
            closest(selector) {
                if (selector === '.yt-preview-wrapper') return wrapper;
                if (selector === '.yt-preview-dropdown') return dropdown;
                return this;
            },
            matches: selector => action === 'main' && selector === '.yt-preview-btn-main'
        };
    }
    const outside = { closest: () => null };
    const context = vm.createContext({
        AbortController,
        window: { addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        } },
        PlaybackState: state, hasValidExtensionContext: () => true, PREVIEW_WRAPPER_CLASS: 'yt-preview-wrapper',
        showNotification() {}, detectYouTubePlaylist: () => null,
        openPreview: url => calls.push(url), buildDropdownHTML: () => 'new menu',
        document: { querySelectorAll: () => [dropdown] },
        setTimeout(fn, delay) { lastDelay = delay; timers.set(++timerId, fn); return timerId; }, clearTimeout(id) { timers.delete(id); }
    });
    vm.runInContext(read('youtube_preview_popup/preview-interactions.js'), context);
    const start = content.indexOf('    function setupDropdownEvents(');
    const end = content.indexOf('    // Show notification toast', start);
    vm.runInContext(content.slice(start, end), context);
    context.setupDropdownEvents(wrapper, dropdown);
    wrapper._refreshPreviewDropdown = context.refreshAllDropdowns;
    function fire(type, target = outside, detail = 1, properties = {}) {
        let stopped = false, prevented = false;
        const event = {
            target, detail, ...properties, preventDefault() { prevented = true; },
            stopPropagation() {}, stopImmediatePropagation() { stopped = true; }
        };
        for (const fn of listeners.get(type) || []) { fn(event); if (stopped) break; }
        // A YouTube capture listener registered later must never see this gesture.
        if (!stopped) siteEvents++;
        return prevented;
    }
    return { state, worker, wrapper, dropdown, context, calls, button, outside, fire,
        siteEvents: () => siteEvents,
        lastDelay: () => lastDelay,
        flushTimers() { for (const [id, fn] of timers) { timers.delete(id); fn(); } },
        async flush() { while (state.pendingWrites) await state.writeChain; }
    };
}

for (const action of ['queue-insert', 'queue-append']) {
    test(`${action} blocks site capture handlers through the complete pointer sequence`, async () => {
        const h = await harness(); const button = h.button(action);
        for (let i = 0; i < 2; i++) {
            for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) h.fire(type, button);
            h.flushTimers();
        }
        await h.flush();
        assert.equal(h.siteEvents(), 0); assert.deepEqual(h.calls, []);
        assert.ok(h.worker.data.ytPreviewQueue.includes(D));
        assert.equal(h.state.currentVideoId, B);
    });
}

for (const retarget of ['main', 'outside']) {
    test(`a queue press retargeted to ${retarget} cannot play or navigate`, async () => {
        const h = await harness(); h.fire('pointerdown', h.button('queue-insert'));
        const target = retarget === 'main' ? h.button('main') : h.outside;
        h.fire('pointerup', target); h.fire('click', target); await h.flush();
        assert.deepEqual(h.calls, []); assert.equal(h.siteEvents(), 0);
        assert.ok(!h.state.queue.includes(D));
    });
}

test('a delayed click retains its queue origin even after the pointerup timer runs', async () => {
    const h = await harness(); h.fire('pointerdown', h.button('queue-insert'));
    h.fire('pointerup', h.button('main')); h.flushTimers();
    assert.equal(h.wrapper._previewPointerActive, false);
    h.fire('click', h.button('main')); await h.flush();
    assert.deepEqual(h.calls, []); assert.equal(h.siteEvents(), 0);
});

test('touch input keeps the menu pinned for a delayed tap click', async () => {
    const h = await harness(); const button = h.button('queue-append');
    h.fire('pointerdown', button, 1, { pointerType: 'touch' });
    h.fire('pointerup', button, 1, { pointerType: 'touch' });
    assert.equal(h.lastDelay(), 500); assert.equal(h.wrapper._previewPointerActive, true);
    h.fire('click', button); await h.flush();
    assert.ok(h.state.queue.includes(D)); assert.equal(h.wrapper._previewPointerActive, false);
});

test('a requested portal restoration runs after processing the queue click', async () => {
    const h = await harness(); const button = h.button('queue-insert'); let restored = 0;
    h.wrapper._restoreFloatingPreview = () => { restored++; };
    h.fire('pointerdown', button); h.wrapper._previewRestorePending = true;
    assert.equal(restored, 0); h.fire('pointerup', button); h.fire('click', button); await h.flush();
    assert.equal(restored, 1); assert.ok(h.state.queue.includes(D));
    assert.equal(h.wrapper._previewRestorePending, false);
});

test('a recycled thumbnail cannot enqueue or preview a different video from the one pressed', async () => {
    const h = await harness(); const button = h.button('queue-append'); h.fire('pointerdown', button);
    h.wrapper.dataset.videoId = 'EEEEEEEEEEE'; h.fire('pointerup', button); h.fire('click', button);
    await h.flush(); assert.deepEqual(h.calls, []); assert.equal(h.siteEvents(), 0);
    assert.ok(!h.state.queue.includes('EEEEEEEEEEE'));
});

test('Preview Now still opens when hovering rewrites the same video URL during a click', async () => {
    const h = await harness();
    const button = h.button('preview-now');
    h.wrapper.dataset.previewUrl = '/watch?v=' + D;
    h.fire('pointerdown', button);
    h.wrapper.dataset.previewUrl += '&t=4&pp=tracking';
    h.fire('pointerup', button); h.fire('click', button);
    assert.deepEqual(h.calls, ['https://www.youtube.com/watch?v=' + D]);
    assert.equal(h.siteEvents(), 0);
});

test('a press cannot follow a recycled card into another playlist with the same first video', async () => {
    const h = await harness();
    const button = h.button('preview-now');
    h.wrapper.dataset.playlistId = 'PLone';
    h.fire('pointerdown', button);
    h.wrapper.dataset.playlistId = 'PLtwo';
    h.fire('pointerup', button); h.fire('click', button);
    assert.deepEqual(h.calls, []);
});

test('a recycled playlist card without a video ID cannot change playlists during a press', async () => {
    const h = await harness(); const button = h.button('queue-append');
    h.wrapper.dataset.videoId = ''; h.wrapper.dataset.previewUrl = '/playlist?list=PLone';
    h.fire('pointerdown', button); h.wrapper.dataset.previewUrl = '/playlist?list=PLtwo';
    h.fire('pointerup', button); h.fire('click', button); await h.flush();
    assert.deepEqual(h.calls, []); assert.equal(h.siteEvents(), 0);
    assert.ok(!h.state.queue.includes(''));
});

test('keyboard activation still enqueues and the explicit main button still previews', async () => {
    const h = await harness(); h.fire('click', h.button('queue-append'), 0); await h.flush();
    assert.ok(h.state.queue.includes(D)); assert.deepEqual(h.calls, []);
    h.fire('click', h.button('main'), 0); await h.flush();
    assert.equal(h.calls.length, 1); assert.match(h.calls[0], new RegExp(D));
});

test('a menu refresh is deferred until after the pending queue click', async () => {
    const h = await harness(); const button = h.button('queue-insert');
    h.fire('pointerdown', button); h.context.refreshAllDropdowns();
    assert.equal(h.dropdown.innerHTML, undefined); assert.equal(h.wrapper._previewRefreshPending, true);
    h.fire('pointerup', button); h.fire('click', button); await h.flush();
    assert.equal(h.dropdown.innerHTML, 'new menu'); assert.ok(h.state.queue.includes(D));
    assert.equal(h.wrapper._previewPointerActive, false); assert.deepEqual(h.calls, []);
});

test('ordinary YouTube clicks are unaffected and cancelled gestures release the menu', async () => {
    const h = await harness(); assert.equal(h.fire('click', h.outside), false);
    assert.equal(h.siteEvents(), 1);
    h.fire('pointerdown', h.button('queue-append')); h.fire('pointercancel');
    assert.equal(h.wrapper._previewPointerActive, false);
    h.fire('pointerdown', h.button('queue-append')); h.fire('blur');
    assert.equal(h.wrapper._previewPointerActive, false); assert.deepEqual(h.calls, []);
});

test('right-clicking or middle-clicking the preview button does not poison later YouTube clicks', async () => {
    const h = await harness();
    h.fire('pointerdown', h.button('queue-append'), 1, { button: 2 });
    h.fire('pointerup', h.button('queue-append'), 1, { button: 2 });
    assert.equal(h.fire('click', h.outside), false);
    assert.equal(h.siteEvents(), 1);

    h.fire('pointerdown', h.button('queue-append'), 1, { button: 0 });
    h.fire('auxclick', h.button('queue-append'), 1, { button: 1 });
    assert.equal(h.fire('click', h.outside), false);
    assert.equal(h.siteEvents(), 2);
});

test('a click during extension reload gives feedback before changing the queue', async () => {
    const h = await harness();
    const queue = [...h.state.queue];
    const messages = [];
    h.context.hasValidExtensionContext = () => false;
    h.context.showNotification = message => messages.push(message);
    h.fire('click', h.button('preview-now'), 0);
    assert.deepEqual([...h.state.queue], queue);
    assert.equal(h.state.currentVideoId, B);
    assert.equal(h.calls.length, 0);
    assert.match(messages[0], /reload this tab/i);
});

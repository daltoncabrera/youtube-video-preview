const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { content, read } = require('./helpers.cjs');

function eventTarget() {
    const listeners = new Map();
    return {
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
        fire(type, values = {}) {
            for (const fn of listeners.get(type) || []) fn({ stopPropagation() {}, ...values });
        }
    };
}

function pipHarness() {
    const calls = [], timers = new Map(), elements = new Map(); let timerId = 0;
    function element(id) {
        if (!elements.has(id)) {
            const node = {
                ...eventTarget(), style: {}, classList: { toggle() {}, contains: () => false },
                querySelectorAll: () => [], closest: () => node,
                cloneNode: () => node, parentNode: { replaceChild() {} },
                setAttribute() {}, contentWindow: { postMessage: value => calls.push(['player', value.action]) }
            };
            elements.set(id, node);
        }
        return elements.get(id);
    }
    const doc = {
        ...eventTarget(), documentElement: eventTarget(), getElementById: element,
        querySelectorAll: () => [], write() {}, close() {}
    };
    const pipWindow = {
        ...eventTarget(), document: doc, closed: false, innerWidth: 400, innerHeight: 300,
        blur: () => calls.push(['blurPiP']), close: () => calls.push(['closePiP'])
    };
    const window = {
        ...eventTarget(), focus: () => calls.push(['focusOpener']),
        documentPictureInPicture: { requestWindow: async () => pipWindow }
    };
    const context = vm.createContext({
        window, document: { querySelector: () => null }, console: { log() {}, warn() {}, error() {} },
        PlaybackState: {
            queue: [], lists: {}, writeChain: Promise.resolve(),
            getActiveItems: () => [], getActiveSourceName: () => 'Queue',
            hasPrevious: () => false, hasNext: () => false, getPositionInfo: () => ''
        },
        shuffleMode: false, repeatMode: false, pipRestoreUnloadHandler: null, defSize: 'medium',
        closeYouTubeMiniPlayer() {}, startMiniPlayerWatcher() {}, stopMiniPlayerWatcher() {},
        getInitialSize: () => ({ width: 400, height: 254 }),
        getProxyUrl: () => 'https://example.test/player', buildSourceOptions: () => '',
        escapeHTML: text => text, controlIcon: () => '', setupDelayedMenuClose() {},
        saveLocalStateSafely() {}, getProxyOrigin: () => 'https://example.test',
        openEmbeddedProxy: () => { throw new Error('Unexpected PiP fallback'); },
        sendRuntimeMessageSafely: message => {
            if (message.action !== 'closeZenPreview') calls.push(['runtime', message.action]);
        },
        setTimeout(fn) { const id = ++timerId; timers.set(id, fn); return id; },
        clearTimeout(id) { timers.delete(id); }
    });
    vm.runInContext(content.slice(content.indexOf('    let zenTabId ='),
        content.indexOf('    // Build source options HTML for PiP')), context);
    vm.runInContext(content.slice(content.indexOf('    function setupPiPControls('),
        content.indexOf('    // Strategy 3: Embedded Proxy')), context);
    return {
        calls, doc, pipWindow, element, context,
        flushTimers() { for (const [id, fn] of timers) { timers.delete(id); fn(); } }
    };
}

test('opening PiP and crossing its document or iframe boundaries never focuses YouTube', async () => {
    const h = pipHarness(); await h.context.openPiPWindow('AAAAAAAAAAA');
    h.flushTimers();
    for (let i = 0; i < 3; i++) {
        for (const target of [h.pipWindow, h.doc.documentElement, h.element('pip-iframe')]) {
            for (const type of ['mouseenter', 'mouseleave', 'pointerenter', 'pointerleave']) {
                target.fire(type, { clientX: 0, clientY: 0 });
            }
        }
        h.flushTimers();
    }
    assert.deepEqual(h.calls, []);
});

test('losing PiP focus to another app never activates the opener or closes PiP', async () => {
    const h = pipHarness(); await h.context.openPiPWindow('AAAAAAAAAAA'); h.flushTimers();
    h.calls.length = 0;
    for (const target of [h.pipWindow, h.doc, h.doc.documentElement, h.element('pip-iframe')]) {
        target.fire('focus'); target.fire('focusin');
        target.fire('blur', { relatedTarget: null });
        target.fire('focusout', { relatedTarget: null });
        target.fire('mouseleave', { clientX: 0, clientY: 0 });
    }
    h.doc.fire('visibilitychange'); h.flushTimers();
    assert.deepEqual(h.calls, []);
});

test('only the focus button requests the original YouTube tab and window, keeping PiP open', async () => {
    const h = pipHarness(); await h.context.openPiPWindow('AAAAAAAAAAA'); h.flushTimers();
    h.calls.length = 0;
    h.element('pip-focus-tab').fire('click'); h.flushTimers();
    assert.deepEqual(h.calls, [['blurPiP'], ['runtime', 'focusYouTubeWindow']]);
});

test('playback controls do not request browser focus', async () => {
    const h = pipHarness(); await h.context.openPiPWindow('AAAAAAAAAAA'); h.flushTimers();
    h.calls.length = 0;
    h.element('pip-pause').fire('click'); h.element('pip-shuffle').fire('click');
    h.element('pip-repeat').fire('click'); h.flushTimers();
    assert.deepEqual(h.calls, [['player', 'pause']]);
});

test('closing PiP waits for pending edits then requests the configured queue cleanup once', async () => {
    const h = pipHarness(); let finishWrite;
    h.context.PlaybackState.writeChain = new Promise(resolve => { finishWrite = resolve; });
    await h.context.openPiPWindow('AAAAAAAAAAA');
    h.pipWindow.fire('pagehide'); h.pipWindow.fire('pagehide');
    assert.deepEqual(h.calls, []);
    finishWrite(); await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.calls, [['runtime', 'pipClosed']]);
    assert.equal(h.context.PlaybackState.pipWindow, null);
});

test('reloading the opener preserves the queue and remembers PiP for restoration', async () => {
    const h = pipHarness(); await h.context.openPiPWindow('AAAAAAAAAAA');
    h.context.window.fire('beforeunload'); h.context.window.fire('pagehide'); h.pipWindow.fire('pagehide');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.calls, [['runtime', 'rememberPiPRestore']]);
});

test('cancelled navigation does not suppress cleanup when PiP is subsequently closed', async () => {
    const h = pipHarness(); await h.context.openPiPWindow('AAAAAAAAAAA');
    h.context.window.fire('beforeunload', { defaultPrevented: true });
    h.pipWindow.fire('pagehide'); await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.calls, [['runtime', 'pipClosed']]);
});

test('a failed PiP replacement cannot record the old player for restoration', async () => {
    const h = pipHarness(); await h.context.openPiPWindow('AAAAAAAAAAA');
    h.context.window.documentPictureInPicture.window = h.pipWindow;
    h.context.window.documentPictureInPicture.requestWindow = async () => { throw new Error('NotAllowedError'); };
    h.context.openEmbeddedProxy = () => h.calls.push(['fallback']);
    h.pipWindow.close = () => h.pipWindow.fire('pagehide');
    await h.context.openPiPWindow('BBBBBBBBBBB');
    h.context.window.fire('beforeunload'); h.context.window.fire('pagehide');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.calls, [['fallback']]);
    assert.equal(h.context.pipRestoreUnloadHandler, null);
    assert.equal(h.context.PlaybackState.onStateChange, null);
});

test('replacing PiP does not clear the queue or tear down the new player', async () => {
    const h = pipHarness(); await h.context.openPiPWindow('AAAAAAAAAAA');
    const replacement = { ...eventTarget(), document: h.doc, closed: false };
    h.context.window.documentPictureInPicture.window = h.pipWindow;
    h.context.window.documentPictureInPicture.requestWindow = async () => replacement;
    h.pipWindow.close = () => h.pipWindow.fire('pagehide');
    await h.context.openPiPWindow('BBBBBBBBBBB');
    h.pipWindow.fire('pagehide');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.calls, []);
    assert.equal(h.context.PlaybackState.pipWindow, replacement);
    assert.equal(h.context.PlaybackState.currentVideoId, 'BBBBBBBBBBB');
});

function focusWorker({ failActivation = false } = {}) {
    const calls = [], warnings = []; let listener;
    vm.runInNewContext(read('youtube_preview_popup/background.js'), {
        importScripts() {}, console: { warn: (...args) => warnings.push(args) },
        chrome: {
            runtime: { onMessage: { addListener: fn => { listener = fn; } } },
            tabs: { async update(id, options) {
                calls.push(['tab', id, options.active]);
                if (failActivation) throw new Error('Tab closed');
            } },
            windows: { async update(id, options) { calls.push(['window', id, options.focused]); } }
        }
    });
    return { calls, warnings, send: sender => listener({ action: 'focusYouTubeWindow' }, sender, () => {}) };
}

test('Zen reuses its browser tab after navigation and only closes the owning preview', async () => {
    const session = {}, tabs = new Map(), closed = [];
    let nextId = 40, listener;
    vm.runInNewContext(read('youtube_preview_popup/background.js'), {
        importScripts() {}, chrome: {
            runtime: { onMessage: { addListener(fn) { listener = fn; } } },
            storage: { session: {
                get: async () => structuredClone(session),
                set: async data => Object.assign(session, structuredClone(data))
            } },
            tabs: {
                get: async id => tabs.get(id),
                update: async (id, { url }) => { tabs.get(id).url = url; },
                remove: async id => { tabs.delete(id); closed.push(id); }
            },
            windows: {
                get: async () => ({ type: 'popup' }), update: async () => {},
                create: async ({ url }) => {
                    const id = nextId++;
                    tabs.set(id, { id, url, windowId: id });
                    return { tabs: [tabs.get(id)] };
                }
            }
        }
    });
    const send = (owner, message) => new Promise(resolve => listener(message, { tab: { id: owner } }, resolve));
    const open = { action: 'openZenPreview', videoId: 'AAAAAAAAAAA' };
    const first = await send(1, open);
    tabs.get(first.tabId).url = 'https://www.youtube.com/watch?v=AAAAAAAAAAA';
    assert.equal((await send(1, { ...open, videoId: 'BBBBBBBBBBB' })).tabId, first.tabId);
    const other = await send(2, open);
    await send(1, { action: 'closeZenPreview' });
    assert.deepEqual(closed, [first.tabId]);
    assert.equal(tabs.has(other.tabId), true);
    tabs.get(other.tabId).url = 'https://example.org/';
    await send(2, { action: 'closeZenPreview' });
    assert.deepEqual(closed, [first.tabId]);
});

test('explicit focus activates the sender tab before focusing its browser window', async () => {
    const h = focusWorker(); h.send({ tab: { id: 7, windowId: 9 } });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.calls, [['tab', 7, true], ['window', 9, true]]);
});

test('a missing or closed sender tab cannot focus a different browser tab', async () => {
    const h = focusWorker({ failActivation: true });
    h.send({}); h.send({ tab: { windowId: 9 } }); h.send({ tab: { id: 7, windowId: 9 } });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.calls, [['tab', 7, true]]); assert.equal(h.warnings.length, 1);
});

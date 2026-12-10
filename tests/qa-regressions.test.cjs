const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { read, content, store, playbackHarness, workerHarness, initial, A, B, C, D, E } = require('./helpers.cjs');

const flush = async state => { while (state.pendingWrites) await state.writeChain; };

test('clearQueue persists queue removal and preserves an active saved list', async () => {
    const input = initial();
    input.ytPreviewLists.list_favs = { name: 'Favs', items: [D, E] };
    input.ytPreviewActiveSource = 'list:list_favs';
    input.ytPreviewCurrentIndex = 1;
    input.ytPreviewCurrentVideoId = E;
    const worker = workerHarness(input);
    const { state } = await playbackHarness(worker);

    assert.equal(state.clearQueue(), true);
    await flush(state);
    assert.deepEqual(worker.data.ytPreviewQueue, []);
    assert.equal(worker.data.ytPreviewActiveSource, 'list:list_favs');
    assert.equal(worker.data.ytPreviewCurrentVideoId, E);
    assert.equal(worker.data.ytPreviewCurrentIndex, 1);
});

test('clearQueue clears active queue selection when queue is the active source', async () => {
    const worker = workerHarness(initial());
    const { state } = await playbackHarness(worker);

    assert.equal(state.clearQueue(), true);
    await flush(state);
    assert.deepEqual(worker.data.ytPreviewQueue, []);
    assert.equal(worker.data.ytPreviewCurrentVideoId, null);
    assert.equal(worker.data.ytPreviewCurrentIndex, -1);
});

test('createListWithVideos and listAppendMany persist batches in a single write each', async () => {
    const worker = workerHarness(initial());
    const { state } = await playbackHarness(worker);

    const created = await state.createListWithVideos('Batch', [
        { videoId: D, title: 'Delta' },
        { videoId: E, title: 'Echo' },
        { videoId: D, title: 'Delta' },
        { videoId: 'bad-id', title: 'Ignored' }
    ]);
    await flush(state);
    assert.equal(created.added, 2);
    assert.equal(worker.changes.length, 1);
    assert.deepEqual(worker.data.ytPreviewLists[created.id].items, [D, E]);
    assert.equal(worker.data.ytVideoTitles[D], 'Delta');
    assert.equal(worker.data.ytVideoTitles[E], 'Echo');

    const added = await state.listAppendMany(created.id, [
        { videoId: E, title: 'Echo' },
        { videoId: A, title: 'Alpha' }
    ]);
    await flush(state);
    assert.equal(added, 1);
    assert.equal(worker.changes.length, 2);
    assert.deepEqual(worker.data.ytPreviewLists[created.id].items, [D, E, A]);
});

test('state-store sanitizes malformed patches and prunes unreferenced title cache beyond cap', () => {
    assert.doesNotThrow(() => store.applyPatch(initial(), null));
    assert.doesNotThrow(() => store.applyPatch(initial(), {
        lists: [{ type: 'create', id: 'list_bad', list: null }, { type: 'create', id: '__proto__', list: { name: 'X' } }],
        titles: { __proto__: 'bad', badId: 'bad', [A]: 123, [B]: 'Valid Title' }
    }));

    const titles = { [A]: 'Keep A', [B]: 'Keep B', [C]: 'Keep C' };
    for (let i = 0; i < 600; i++) {
        titles[`VID${String(i).padStart(8, '0')}`] = `Title ${i}`;
    }
    const normalized = store.normalize({ ...initial(), ytVideoTitles: titles });
    assert.ok(Object.keys(normalized.ytVideoTitles).length <= 500);
    assert.equal(normalized.ytVideoTitles[A], 'Keep A');
    assert.equal(normalized.ytVideoTitles[B], 'Keep B');
    assert.equal(normalized.ytVideoTitles[C], 'Keep C');
});

test('storage updates to repeatMode and shuffleMode notify open player UI immediately', async () => {
    const h = await playbackHarness();
    h.connectChanges();
    let notifications = 0;
    h.state.onStateChange = () => { notifications++; };

    await h.worker.local.set({ repeatMode: true });
    await h.worker.local.set({ shuffleMode: true });
    assert.equal(h.context.repeatMode, true);
    assert.equal(h.context.shuffleMode, true);
    assert.equal(notifications, 2);
});

test('background worker cleans up PiP restore state when a tab closes and rejects invalid patches', async () => {
    const removedKeys = [];
    let messageListener, tabRemovedListener;
    vm.runInNewContext(read('youtube_preview_popup/background.js'), {
        importScripts() {},
        YTPreviewStore: store,
        console: { warn() {}, log() {}, error() {} },
        chrome: {
            runtime: { onMessage: { addListener: fn => { messageListener = fn; } } },
            tabs: { onRemoved: { addListener: fn => { tabRemovedListener = fn; } } },
            storage: {
                local: { get: async () => ({}), set: async () => {} },
                session: { get: async () => ({}), remove: async key => { removedKeys.push(key); } }
            }
        }
    });

    await tabRemovedListener(42);
    assert.deepEqual(removedKeys, ['ytPreviewRestore:42']);

    const response = await new Promise(resolve => {
        messageListener({ action: 'applyPreviewPatch', patch: null }, { tab: { id: 1 } }, resolve);
    });
    assert.equal(response.success, false);
});

test('extractVideoId handles /watch, /shorts, /live and rejects malformed URLs or invalid IDs', () => {
    const ctx = vm.createContext({ URL });
    const start = content.indexOf('    function extractVideoId(');
    const end = content.indexOf('    // Helper to extract video title', start);
    vm.runInContext(content.slice(start, end), ctx);

    assert.equal(ctx.extractVideoId(`https://www.youtube.com/watch?v=${A}`), A);
    assert.equal(ctx.extractVideoId(`/shorts/${B}?feature=share`), B);
    assert.equal(ctx.extractVideoId(`/live/${C}`), C);
    assert.equal(ctx.extractVideoId('/shorts/feed'), null);
    assert.equal(ctx.extractVideoId('http://[::1'), null);
    assert.equal(ctx.extractVideoId(''), null);
});

test('getProxyUrl sanitizes unsafe proxy schemes and trims whitespace', () => {
    const ctx = vm.createContext({
        URL, encodeURIComponent,
        DEFAULT_PROXY_URL: 'https://daltoncabrera.github.io/youtube-video-preview',
        iframeProxyUrl: 'javascript:alert(1)'
    });
    const start = content.indexOf('    // --- Helper: Construct Proxy URL ---');
    const end = content.indexOf('    // Shared deduplicated', start);
    vm.runInContext(content.slice(start, end), ctx);

    assert.equal(ctx.getProxyUrl(A), `https://daltoncabrera.github.io/youtube-video-preview/?v=${A}`);
    ctx.iframeProxyUrl = '  https://custom.example/?v=  ';
    assert.equal(ctx.getProxyUrl(A), `https://custom.example/?v=${A}`);
    ctx.iframeProxyUrl = 'http://evil.example/?v=';
    assert.equal(ctx.getProxyUrl(A), `https://daltoncabrera.github.io/youtube-video-preview/?v=${A}`);
    ctx.iframeProxyUrl = 'http://localhost:3000/?v=';
    assert.equal(ctx.getProxyUrl(A), `http://localhost:3000/?v=${A}`);
});

test('styles.css defines .yt-preview-wrapper.center and updateAllButtonPositions clears center class', () => {
    const css = read('youtube_preview_popup/styles.css');
    assert.match(css, /\.yt-preview-wrapper\.center\s*\{/);

    const classes = new Set(['yt-preview-wrapper', 'center']);
    const wrapper = {
        classList: {
            remove: (...names) => names.forEach(n => classes.delete(n)),
            add: name => classes.add(name),
            contains: name => classes.has(name)
        },
        parentElement: null
    };
    const ctx = vm.createContext({
        PREVIEW_WRAPPER_CLASS: 'yt-preview-wrapper',
        PREVIEW_BTN_CLASS: 'yt-preview-button',
        btnPos: 'top-right',
        document: { querySelectorAll: sel => sel.includes('wrapper') ? [wrapper] : [] },
        adjustWrapperPosition() {}, adjustButtonPosition() {}
    });
    const start = content.indexOf('    function updateAllButtonPositions()');
    const end = content.indexOf('    // --- Observer Logic ---', start);
    vm.runInContext(content.slice(start, end), ctx);

    ctx.updateAllButtonPositions();
    assert.equal(classes.has('center'), false);
    assert.equal(classes.has('top-right'), true);
});

test('showHtmlDialog respects IME composition on Enter and focuses Cancel on danger confirmations', async () => {
    function makeNode(tag) {
        const listeners = new Map();
        return {
            tagName: tag.toUpperCase(), style: {}, children: [], focused: false, selected: false,
            open: false, returnValue: '', value: '',
            setAttribute() {},
            append(...nodes) { this.children.push(...nodes); },
            appendChild(node) { this.children.push(node); return node; },
            remove() { this.removed = true; },
            focus() { this.focused = true; },
            select() { this.selected = true; },
            showModal() { this.open = true; },
            close(val = '') {
                this.open = false;
                this.returnValue = val;
                this.fire('close');
            },
            addEventListener(type, fn) {
                if (!listeners.has(type)) listeners.set(type, []);
                listeners.get(type).push(fn);
            },
            fire(type, event = {}) {
                for (const fn of listeners.get(type) || []) fn({ preventDefault() {}, ...event });
            }
        };
    }

    const created = [];
    const doc = {
        body: makeNode('body'),
        defaultView: { HTMLDialogElement: { prototype: { closedBy: 'any' } } },
        createElement(tag) { const node = makeNode(tag); created.push(node); return node; },
        addEventListener() {}, removeEventListener() {}
    };
    const ctx = vm.createContext({ document: doc, Math, Promise });
    const start = content.indexOf('    function attachDialogLightDismissFallback(');
    const end = content.indexOf('    function showHtmlConfirm(', start);
    vm.runInContext(content.slice(start, end), ctx);

    // 1. Prompt ignores IME-composing Enter and resolves on normal Enter
    const promptPromise = ctx.showHtmlDialog(doc, { title: 'New list', input: true });
    const input = created.find(n => n.tagName === 'INPUT');
    input.value = '日本語リスト';
    input.fire('keydown', { key: 'Enter', isComposing: true });
    const dialog1 = created.find(n => n.tagName === 'DIALOG');
    assert.equal(dialog1.open, true, 'IME composition Enter must not submit dialog');
    input.fire('keydown', { key: 'Enter', isComposing: false, keyCode: 229 });
    assert.equal(dialog1.open, true, 'keyCode 229 Enter must not submit dialog');
    input.fire('keydown', { key: 'Enter', isComposing: false, keyCode: 13 });
    assert.equal(await promptPromise, '日本語リスト');

    // 2. Danger confirmation focuses Cancel (not Confirm)
    created.length = 0;
    const confirmPromise = ctx.showHtmlDialog(doc, { title: 'Delete list', danger: true });
    const buttons = created.filter(n => n.tagName === 'BUTTON');
    const cancelBtn = buttons.find(b => b.value === 'cancel');
    const confirmBtn = buttons.find(b => b.value === 'confirm');
    assert.equal(cancelBtn.focused, true);
    assert.equal(confirmBtn.focused, false);
    cancelBtn.fire('click');
    assert.equal(await confirmPromise, false);
});

test('missing list in addSingleVideo does not throw and notifies the user', async () => {
    const { state } = await playbackHarness();
    const notifications = [];
    let refreshed = 0;
    const ctx = vm.createContext({
        PlaybackState: state,
        showNotification: msg => notifications.push(msg),
        refreshAllDropdowns: () => { refreshed++; }
    });
    const start = content.indexOf('    function addSingleVideo(');
    const end = content.indexOf('    // Helper to add all playlist videos', start);
    vm.runInContext(content.slice(start, end), ctx);

    assert.doesNotThrow(() => ctx.addSingleVideo('list-append', D, 'Title', 'list_deleted'));
    assert.match(notifications[0], /no longer exists/i);
    assert.equal(refreshed, 1);
});

test('Zen popup window only injects Zen styles and does not register main content listeners', () => {
    let messageListeners = 0;
    let observerCount = 0;
    const appended = [];
    const ctx = vm.createContext({
        URLSearchParams,
        window: { location: { pathname: '/watch', search: '?v=AAAAAAAAAAA&preview_popup=1' }, top: null },
        document: {
            head: { appendChild: el => appended.push(el) },
            createElement: tag => ({ tagName: tag, textContent: '' })
        },
        MutationObserver: class { constructor() { observerCount++; } observe() {} },
        chrome: { runtime: { onMessage: { addListener() { messageListeners++; } } } }
    });
    ctx.window.top = ctx.window;
    vm.runInContext(content, ctx);

    assert.equal(appended.length, 1);
    assert.equal(observerCount, 0);
    assert.equal(messageListeners, 0);
});

test('PiP play/pause state resets on Next navigation and syncs with iframe playbackState messages', () => {
    const listeners = new Map();
    const elements = new Map();
    const sent = [];
    const makeEl = (id) => {
        if (!elements.has(id)) {
            const handlers = new Map();
            const el = {
                id, style: {}, title: '', innerHTML: '', disabled: false, textContent: '',
                classList: { toggle() {}, contains: () => false, remove() {} },
                querySelector: () => null, querySelectorAll: () => [], closest: () => el,
                cloneNode: () => el, parentNode: { replaceChild() {} },
                setAttribute(k, v) { this[k] = v; },
                contentWindow: { postMessage: msg => sent.push(msg.action) },
                addEventListener(type, fn) { handlers.set(type, fn); },
                fire(type, e = {}) { handlers.get(type)?.({ stopPropagation() {}, preventDefault() {}, ...e }); }
            };
            elements.set(id, el);
        }
        return elements.get(id);
    };
    const doc = { getElementById: makeEl, querySelectorAll: () => [] };
    const pipWindow = {
        document: doc, closed: false,
        addEventListener(type, fn) { listeners.set(type, fn); }
    };
    const ctx = vm.createContext({
        console: { log() {}, warn() {}, error() {} },
        PlaybackState: {
            queue: [A, B], lists: {}, currentIndex: 0, currentVideoId: A, activeSource: 'queue',
            getActiveItems: () => [A, B], getActiveSourceName: () => 'Queue',
            hasPrevious: () => false, hasNext: () => true, getPositionInfo: () => '1/2',
            next() { this.currentIndex = 1; this.currentVideoId = B; return B; },
            previous: () => null, getVideoTitle: () => 'Title'
        },
        shuffleMode: false, repeatMode: false,
        escapeHTML: v => v, buildSourceOptions: () => '', buildItemOptionsMenu: () => '',
        controlIcon: name => `[${name}]`,
        loadVideoWithoutReplacingFrame: (iframe, id) => sent.push(`load:${id}`),
        getProxyOrigin: () => 'https://daltoncabrera.github.io',
        setupDelayedMenuClose() {}, saveLocalStateSafely() {}, focusOpenerWindow() {}
    });
    const start = content.indexOf('    function setupPiPControls(');
    const end = content.indexOf('    // Strategy 3: Embedded Proxy', start);
    vm.runInContext(content.slice(start, end), ctx);
    ctx.setupPiPControls(pipWindow);

    const pauseBtn = makeEl('pip-pause');
    const nextBtn = makeEl('pip-next');
    const iframe = makeEl('pip-iframe');

    // Pause video
    pauseBtn.fire('click');
    assert.equal(pauseBtn.title, 'Play');
    assert.equal(sent.at(-1), 'pause');

    // Navigating to Next resets pause button back to Pause (playing)
    nextBtn.fire('click');
    assert.equal(pauseBtn.title, 'Pause');
    assert.equal(pauseBtn.innerHTML, '[pause]');

    // Clicking Pause again immediately sends 'pause' (not stale 'play')
    pauseBtn.fire('click');
    assert.equal(sent.at(-1), 'pause');
    assert.equal(pauseBtn.title, 'Play');

    // Receiving playbackState from trusted origin syncs button back to Pause
    listeners.get('message')({
        source: iframe.contentWindow,
        origin: 'https://daltoncabrera.github.io',
        data: { action: 'playbackState', state: 'playing' }
    });
    assert.equal(pauseBtn.title, 'Pause');

    // Untrusted origin playbackState is ignored
    listeners.get('message')({
        source: iframe.contentWindow,
        origin: 'https://evil.example',
        data: { action: 'playbackState', state: 'paused' }
    });
    assert.equal(pauseBtn.title, 'Pause');
});

test('extension reload reconnects a released document and defers a legacy watch-page refresh', () => {
    const page = new EventTarget();
    let reloads = 0;
    const buttons = [];
    const location = { pathname: '/watch', search: '?v=AAAAAAAAAAA', reload() { reloads++; } };
    const document = {
        body: { appendChild: el => buttons.push(el) },
        querySelector: selector => selector.includes('.yt-preview-wrapper') ? {} : null,
        querySelectorAll: () => [],
        getElementById: id => buttons.find(el => el.id === id),
        createElement: () => Object.assign(new EventTarget(), { style: {} })
    };
    const ctx = vm.createContext({ Event, URLSearchParams, document, window: page, location,
        chrome: { runtime: { onMessage: { addListener() {} } } }, importScripts() {} });
    vm.runInContext(read('youtube_preview_popup/background.js'), ctx);
    page.addEventListener('yt-preview-reconnect', e => e.preventDefault(), { once: true });
    assert.equal(ctx.prepareOpenPreviewDocument(true), true);
    assert.equal(buttons.length, 0);
    assert.equal(ctx.prepareOpenPreviewDocument(true), false);
    assert.equal(ctx.prepareOpenPreviewDocument(true), false);
    assert.equal(buttons.length, 1);
    assert.equal(reloads, 0);
    buttons[0].dispatchEvent(new Event('click'));
    assert.equal(reloads, 1);
    location.pathname = '/feed/playlists';
    assert.equal(ctx.prepareOpenPreviewDocument(true), false);
    assert.equal(reloads, 2);
    ctx.ytPreviewPageActive = true;
    assert.equal(ctx.prepareOpenPreviewDocument(true), false);
    assert.equal(reloads, 2);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { content, playbackHarness, workerHarness, store, initial, A, B, C, D, E } = require('./helpers.cjs');

const flush = async state => { while (state.pendingWrites) await state.writeChain; };
const consistent = state => assert.equal(state.getActiveItems()[state.currentIndex], state.currentVideoId);

for (const enabled of [undefined, false, true]) {
    test(`PiP close clears only the queue when explicitly enabled (${enabled})`, async () => {
        const input = initial(); input.clearQueueOnPiPClose = enabled;
        input.ytPreviewLists = { list_saved: { name: 'Saved', items: [D, E] } };
        const worker = workerHarness(input);
        await worker.send({ action: 'pipClosed' });
        assert.deepEqual(worker.data.ytPreviewQueue, enabled === true ? [] : [A, B, C]);
        assert.deepEqual(worker.data.ytPreviewLists, input.ytPreviewLists);
        assert.equal(worker.data.ytPreviewCurrentVideoId, enabled === true ? null : B);
        assert.equal(worker.data.ytPreviewCurrentIndex, enabled === true ? -1 : 1);
    });
}

test('clearing queue on PiP close preserves selection in a saved playlist', async () => {
    const input = initial(); input.clearQueueOnPiPClose = true;
    input.ytPreviewLists = { list_saved: { name: 'Saved', items: [D, E] } };
    input.ytPreviewActiveSource = 'list:list_saved'; input.ytPreviewCurrentVideoId = E;
    const worker = workerHarness(input); await worker.send({ action: 'pipClosed' });
    assert.deepEqual(worker.data.ytPreviewQueue, []);
    assert.deepEqual(worker.data.ytPreviewLists, input.ytPreviewLists);
    assert.equal(worker.data.ytPreviewActiveSource, 'list:list_saved');
    assert.equal(worker.data.ytPreviewCurrentVideoId, E);
    assert.equal(worker.data.ytPreviewCurrentIndex, 1);
});

test('close cleanup serializes with queue edits and preserves edits requested after closing', async () => {
    const worker = workerHarness({ ...initial(), clearQueueOnPiPClose: true });
    const before = worker.send({ action: 'applyPreviewPatch', patch: { queue: [{ type: 'place', videoId: D }] } });
    const close = worker.send({ action: 'pipClosed' });
    const after = worker.send({ action: 'applyPreviewPatch', patch: { queue: [{ type: 'place', videoId: E }] } });
    await Promise.all([before, close, after]);
    assert.deepEqual(worker.data.ytPreviewQueue, [E]);
    assert.equal(worker.data.clearQueueOnPiPClose, true);
});

async function dropdownAction(state, action, videoId) {
    const dropdown = { dataset: {}, style: {}, handlers: {}, addEventListener(type, callback) { this.handlers[type] = callback; } };
    const wrapper = { dataset: { videoId, videoTitle: '' }, _previewContainer: { querySelector: () => null } };
    const start = content.indexOf('    function setupDropdownEvents(');
    const end = content.indexOf('    // Refresh all dropdowns', start);
    const context = vm.createContext({
        PlaybackState: state, hasValidExtensionContext: () => true, setTimeout() {}, showNotification() {}, refreshAllDropdowns() {},
        detectYouTubePlaylist: () => null, openPreview() {}
    });
    vm.runInContext(content.slice(start, end), context);
    context.setupDropdownEvents(wrapper, dropdown);
    await dropdown.handlers.click({ preventDefault() {}, stopPropagation() {}, target: { closest: () => ({ dataset: { action } }) } });
}

test('normal navigation, repeat and shuffle agree with enabled controls', async () => {
    const { state, context } = await playbackHarness();
    assert.equal(state.next(), C); assert.equal(state.previous(), B);
    await flush(state);
    state.currentIndex = 2; state.currentVideoId = C; context.repeatMode = true;
    assert.equal(state.next(), A); assert.equal(state.previous(), C);
    await flush(state);
    context.repeatMode = false; context.shuffleMode = true;
    assert.equal(state.hasNext(), true);
    assert.notEqual(state.next(), C);
    state.currentIndex = 0; state.currentVideoId = A;
    assert.equal(state.hasPrevious(), true);
    consistent(state);
    await flush(state);
});

for (const method of ['queueInsert', 'queueAppend']) {
    for (const video of [A, B, C, D]) {
        test(`${method} ${video} preserves the playing video locally and after save`, async () => {
            const { state, worker } = await playbackHarness();
            state[method](video);
            consistent(state); assert.equal(state.currentVideoId, B);
            await flush(state);
            consistent(state); assert.equal(worker.data.ytPreviewCurrentVideoId, B);
            assert.equal(worker.data.ytPreviewQueue[worker.data.ytPreviewCurrentIndex], B);
            assert.equal(new Set(state.queue).size, state.queue.length);
        });
    }
}

for (const method of ['listInsert', 'listAppend']) {
    for (const video of [A, B, C, D]) {
        test(`${method} ${video} preserves active playback`, async () => {
            const input = initial(); input.ytPreviewLists.list_test = { name: 'Test', items: [A, B, C] };
            input.ytPreviewActiveSource = 'list:list_test';
            const { state } = await playbackHarness(workerHarness(input));
            await state[method]('list_test', video);
            consistent(state); assert.equal(state.currentVideoId, B);
        });
    }
}

test('reorder, sort and clear persist while retaining selection when applicable', async () => {
    const { state, worker } = await playbackHarness();
    await state.reorderActiveItem(1, 2); await flush(state);
    consistent(state); assert.equal(state.currentIndex, 2);
    await state.saveVideoTitle(A, 'Zulu'); await state.saveVideoTitle(B, 'Alpha'); await state.saveVideoTitle(C, 'Beta');
    await state.sortActiveItems('title-asc'); await flush(state);
    consistent(state); assert.deepEqual(Array.from(state.queue), [B, C, A]);
    await state.clearActiveItems(); await flush(state);
    assert.deepEqual(worker.data.ytPreviewQueue, []);
    assert.equal(state.currentIndex, -1); assert.equal(state.currentVideoId, null);
});

test('two tabs appending at the same time retain both additions', async () => {
    const worker = workerHarness();
    const a = await playbackHarness(worker), b = await playbackHarness(worker);
    a.state.queueAppend(D); b.state.queueAppend(E);
    await Promise.all([flush(a.state), flush(b.state)]);
    assert.deepEqual(worker.data.ytPreviewQueue, [A, B, C, D, E]);
    assert.equal(worker.data.ytPreviewCurrentVideoId, B);
});

test('concurrent edits to the same list and title cache are merged', async () => {
    const input = initial(); input.ytPreviewLists.list_test = { name: 'Test', items: [A] };
    const worker = workerHarness(input);
    const a = await playbackHarness(worker), b = await playbackHarness(worker);
    await Promise.all([
        a.state.listAppend('list_test', D), b.state.listAppend('list_test', E),
        a.state.saveVideoTitle(D, 'Delta'), b.state.saveVideoTitle(E, 'Echo')
    ]);
    await Promise.all([flush(a.state), flush(b.state)]);
    assert.deepEqual(worker.data.ytPreviewLists.list_test.items, [A, D, E]);
    assert.equal(worker.data.ytVideoTitles[D], 'Delta'); assert.equal(worker.data.ytVideoTitles[E], 'Echo');
});

test('storage broadcasts reconcile concurrent tabs after their pending writes finish', async () => {
    const worker = workerHarness();
    const a = await playbackHarness(worker), b = await playbackHarness(worker);
    a.connectChanges(); b.connectChanges();
    a.state.queueAppend(D); b.state.queueAppend(E);
    await Promise.all([flush(a.state), flush(b.state)]);
    assert.deepEqual(Array.from(a.state.queue), [A, B, C, D, E]);
    assert.deepEqual(Array.from(b.state.queue), [A, B, C, D, E]);
    consistent(a.state); consistent(b.state);
});

test('storage broadcasts update an idle tab without erasing its subsequent edit', async () => {
    const worker = workerHarness();
    const a = await playbackHarness(worker), b = await playbackHarness(worker);
    a.connectChanges(); b.connectChanges();
    a.state.queueAppend(D); await flush(a.state);
    assert.ok(b.state.queue.includes(D));
    b.state.queueAppend(E); await flush(b.state);
    assert.deepEqual(worker.data.ytPreviewQueue, [A, B, C, D, E]);
});

test('saving an empty custom proxy restores the default hosted player', async () => {
    const h = await playbackHarness(); h.connectChanges();
    await h.worker.local.set({ proxyUrl: '' });
    assert.equal(h.context.iframeProxyUrl, h.context.DEFAULT_PROXY_URL);
});

test('a delayed response cannot replace a newer stored revision', async () => {
    const { state } = await playbackHarness();
    state.applyStoredState({ ...initial(), ytPreviewQueue: [A, B, C, D], ytPreviewStateRevision: 2 });
    state.applyStoredState({ ...initial(), ytPreviewStateRevision: 1 });
    assert.ok(state.queue.includes(D)); assert.equal(state.storageRevision, 2);
});

test('a stale tab editing a different list does not resurrect a deleted list', async () => {
    const input = initial(); input.ytPreviewLists = { list_one: { name: 'One', items: [A] }, list_two: { name: 'Two', items: [B] } };
    const worker = workerHarness(input);
    const a = await playbackHarness(worker), b = await playbackHarness(worker);
    await a.state.deleteList('list_one'); await flush(a.state);
    await b.state.listAppend('list_two', C);
    assert.equal(worker.data.ytPreviewLists.list_one, undefined);
    assert.deepEqual(worker.data.ytPreviewLists.list_two.items, [B, C]);
});

test('queued writes continue after a storage failure and report the failure', async () => {
    const worker = workerHarness(); const { state, notifications } = await playbackHarness(worker);
    worker.control.failNextWrite = true;
    state.queueAppend(D); await flush(state);
    assert.equal(notifications.length, 1); assert.ok(!state.queue.includes(D));
    state.queueAppend(E); await flush(state);
    assert.ok(worker.data.ytPreviewQueue.includes(E)); assert.equal(state.pendingWrites, 0);
});

test('sequence edit patches reproduce each permutation and preserve unrelated concurrent additions', () => {
    const permutations = [[A, B, C], [A, C, B], [B, A, C], [B, C, A], [C, A, B], [C, B, A], [], [D, A], [D, E]];
    for (const queue of permutations) {
        const before = store.normalize(initial());
        const patch = store.createPatch(before, { ...before, ytPreviewQueue: queue });
        const after = store.applyPatch(before, patch);
        assert.deepEqual(after.ytPreviewQueue, queue);
        const concurrent = store.applyPatch({ ...before, ytPreviewQueue: [A, B, C, E] }, patch);
        if (!queue.includes(E)) assert.ok(concurrent.ytPreviewQueue.includes(E));
    }
});

for (const mode of ['pip', 'embed']) {
    test(`${mode} sidebar clicks persist the selection`, async () => {
        const { state, worker } = await playbackHarness();
        const start = content.indexOf(`sidebarList.querySelectorAll('.${mode}-sidebar-item').forEach(item => {`);
        const handler = content.slice(start).match(/item\.addEventListener\('click', \(e\) => \{[\s\S]*?\n                \}\);/)[0];
        const item = { dataset: { index: '2', videoId: C }, addEventListener(type, callback) { this[type] = callback; } };
        const context = vm.createContext({
            PlaybackState: state, item, overlay: {}, navigateToVideo() {}, updateSidebar() {},
            updateEmbedControls() {}, updateEmbedSidebar() {}
        });
        vm.runInContext(handler, context);
        item.click({ target: { closest: () => null } });
        await flush(state);
        assert.equal(worker.data.ytPreviewCurrentIndex, 2);
        assert.equal(worker.data.ytPreviewCurrentVideoId, C);
    });
}

test('inserting the playing list video into the queue persists the source switch', async () => {
    const input = initial();
    input.ytPreviewLists.list_test = { name: 'Test', items: [B] };
    input.ytPreviewActiveSource = 'list:list_test'; input.ytPreviewCurrentIndex = 0;
    const { state, worker } = await playbackHarness(workerHarness(input));
    state.queueInsert(B); await flush(state);
    assert.equal(worker.data.ytPreviewActiveSource, 'queue');
    assert.deepEqual(worker.data.ytPreviewQueue, [A, B, C]);
});

for (const entry of ['single', 'dropdown']) {
    for (const action of ['queue-insert', 'queue-append']) {
        test(`${entry} ${action} queues without opening a player or changing the selection`, async () => {
            const { state, worker } = await playbackHarness();
            let opened;
            const wrapper = { dataset: { videoId: D, videoTitle: '' }, _previewContainer: { querySelector: () => null } };
            const dropdown = { dataset: {}, style: {}, handlers: {}, addEventListener(type, callback) { this.handlers[type] = callback; } };
            const context = vm.createContext({
                PlaybackState: state, hasValidExtensionContext: () => true, setTimeout() {}, showNotification() {}, refreshAllDropdowns() {},
                detectYouTubePlaylist: () => null, openPreview: url => { opened = url; }
            });
            const name = entry === 'single' ? 'addSingleVideo' : 'setupDropdownEvents';
            const start = content.indexOf(`    function ${name}(`);
            const end = content.indexOf(entry === 'single' ? '    // Helper to add all playlist videos' : '    // Refresh all dropdowns', start);
            vm.runInContext(content.slice(start, end), context);
            if (entry === 'single') context.addSingleVideo(action, D, '', null);
            else {
                context.setupDropdownEvents(wrapper, dropdown);
                await dropdown.handlers.click({ preventDefault() {}, stopPropagation() {}, target: { closest: () => ({ dataset: { action } }) } });
            }
            await flush(state);
            assert.equal(opened, undefined);
            assert.ok(worker.data.ytPreviewQueue.includes(D));
            assert.equal(worker.data.ytPreviewCurrentVideoId, B);
            assert.equal(worker.data.ytPreviewQueue[worker.data.ytPreviewCurrentIndex], B);
        });
    }
}

test('pointerdown leaves the menu and queue untouched until the actual click', async () => {
    const { state } = await playbackHarness();
    let syntheticClicks = 0, restores = 0;
    const button = { dataset: { action: 'queue-append' }, click() { syntheticClicks++; } };
    const dropdown = { dataset: {}, style: {}, handlers: {}, addEventListener(type, callback) { this.handlers[type] = callback; } };
    const wrapper = { dataset: { videoId: D }, _restoreFloatingPreview() { restores++; } };
    const start = content.indexOf('    function setupDropdownEvents(');
    const end = content.indexOf('    // Refresh all dropdowns', start);
    const context = vm.createContext({ PlaybackState: state, setTimeout() {} });
    vm.runInContext(content.slice(start, end), context); context.setupDropdownEvents(wrapper, dropdown);
    dropdown.handlers.pointerdown({ preventDefault() {}, stopPropagation() {}, target: { closest: () => button } });
    assert.equal(syntheticClicks, 0);
    assert.equal(restores, 0);
    assert.equal(dropdown.style.display, undefined);
    assert.deepEqual(Array.from(state.queue), [A, B, C]);
});

for (const action of ['queue-insert', 'queue-append']) {
    test(`${action} preserves an active player without requesting another preview`, async () => {
        const { state } = await playbackHarness(); state.isPlaying = true;
        await dropdownAction(state, action, D); await flush(state);
        assert.equal(state.currentVideoId, B);
        assert.ok(state.queue.includes(D));
    });
}

for (const action of ['queue-insert', 'queue-append']) {
    test(`${action} keeps the menu in place across consecutive clicks`, async () => {
        const { state } = await playbackHarness(); let restores = 0, previews = 0;
        const dropdown = { dataset: {}, style: {}, handlers: {}, addEventListener(type, callback) { this.handlers[type] = callback; } };
        const wrapper = {
            dataset: { videoId: D, videoTitle: '' }, _previewContainer: { querySelector: () => null },
            _restoreFloatingPreview() { restores++; }
        };
        const start = content.indexOf('    function setupDropdownEvents(');
        const end = content.indexOf('    // Refresh all dropdowns', start);
        const context = vm.createContext({
            PlaybackState: state, hasValidExtensionContext: () => true, showNotification() {}, detectYouTubePlaylist: () => null,
            openPreview() { previews++; }
        });
        vm.runInContext(content.slice(start, end), context); context.setupDropdownEvents(wrapper, dropdown);
        const event = { preventDefault() {}, stopPropagation() {}, target: { closest: () => ({ dataset: { action } }) } };
        await dropdown.handlers.click(event); await dropdown.handlers.click(event); await flush(state);
        assert.equal(restores, 0); assert.equal(dropdown.style.display, undefined);
        assert.equal(previews, 0); assert.equal(state.currentVideoId, B);
        assert.equal(state.queue.filter(id => id === D).length, 1);
    });
}

for (const action of ['queueInsert', 'queueAppend', 'preview-now']) {
    for (const currentVideo of [A, D]) {
        test(`${action} from a list preserves the saved queue (current ${currentVideo})`, async () => {
            const input = initial(); input.ytPreviewLists.list_test = { name: 'Test', items: [currentVideo] };
            input.ytPreviewActiveSource = 'list:list_test'; input.ytPreviewCurrentIndex = 0; input.ytPreviewCurrentVideoId = currentVideo;
            const worker = workerHarness(input); const h = await playbackHarness(worker);
            if (action === 'preview-now') await dropdownAction(h.state, action, E);
            else h.state[action](E);
            await flush(h.state);
            for (const id of [A, B, C, E]) assert.ok(worker.data.ytPreviewQueue.includes(id), `Lost ${id}`);
            assert.equal(worker.data.ytPreviewActiveSource, 'queue');
            consistent(h.state);
        });
    }
}

test('a live player retains its own selection when another tab selects a video', async () => {
    const worker = workerHarness();
    const a = await playbackHarness(worker), b = await playbackHarness(worker);
    a.connectChanges(); b.connectChanges(); a.state.isPlaying = true;
    b.state.currentVideoId = A; b.state.currentIndex = 0; b.state.commitPlayback();
    await flush(b.state); await a.state.storageRefresh;
    assert.equal(a.state.currentVideoId, B); assert.equal(worker.data.ytPreviewCurrentVideoId, A);
    await a.state.saveVideoTitle(C, 'Charlie');
    assert.equal(worker.data.ytPreviewCurrentVideoId, A, 'Saving a title must not overwrite the remote resume selection');
    assert.equal(a.state.next(), C); await flush(a.state);
    assert.equal(worker.data.ytPreviewCurrentVideoId, C);
});

test('remotely removing the playing video keeps a standalone preview instead of selecting another video', async () => {
    const worker = workerHarness();
    const a = await playbackHarness(worker), b = await playbackHarness(worker);
    a.connectChanges(); b.connectChanges(); a.state.isPlaying = true;
    b.state.queue.splice(1, 1); b.state.currentVideoId = C; b.state.commitPlayback();
    await flush(b.state); await a.state.storageRefresh;
    assert.equal(a.state.currentVideoId, B); assert.equal(a.state.activeSource, null);
    assert.equal(a.state.hasNext(), false);
});

test('late and reordered storage events cannot erase a newer worker snapshot', async () => {
    const worker = workerHarness(); const h = await playbackHarness(worker);
    let receive;
    h.context.chrome.storage.onChanged = { addListener: fn => { receive = fn; } }; h.connectChanges();
    let releaseResponse;
    const responseGate = new Promise(resolve => { releaseResponse = resolve; });
    h.context.sendRuntimeMessageSafely = async message => {
        const response = await worker.send(message);
        await responseGate;
        return response;
    };
    // Revision 1 arrives while our revision 2 response is in flight.
    const before = store.normalize(worker.data);
    await worker.send({ action: 'applyPreviewPatch', patch: store.createPatch(before, { ...before, ytPreviewQueue: [A, B, C, E] }) });
    h.state.queueAppend(D);
    receive(worker.changes[0], 'local');
    await new Promise(resolve => setImmediate(resolve));
    const ownEvent = worker.changes.at(-1);
    const current = store.normalize(worker.data);
    await worker.send({ action: 'applyPreviewPatch', patch: store.createPatch(current, { ...current, ytVideoTitles: { [A]: 'Alpha' } }) });
    receive(worker.changes.at(-1), 'local');
    releaseResponse(); await flush(h.state);
    assert.deepEqual(Array.from(h.state.queue), worker.data.ytPreviewQueue);
    receive(ownEvent, 'local'); await h.state.storageRefresh;
    assert.deepEqual(Array.from(h.state.queue), worker.data.ytPreviewQueue);
});

test('an edit attempted before initialization is reported instead of silently dropped', async () => {
    const h = await playbackHarness(); h.state.persistedState = null;
    h.state.queueAppend(D); await flush(h.state);
    assert.match(h.notifications[0], /loading/);
});

test('malformed stored metadata does not block subsequent writes', () => {
    for (const source of [5, {}, [], false]) {
        const state = store.normalize({ ...initial(), ytPreviewActiveSource: source, ytVideoTitles: 'bad', ytPreviewStateRevision: 'bad' });
        assert.equal(state.ytPreviewActiveSource, null); assert.deepEqual(state.ytVideoTitles, {});
        assert.doesNotThrow(() => store.applyPatch(state, { queue: [{ type: 'place', videoId: D }], titles: {} }));
    }
});

test('initial loading recovers a corrupt source and title cache before enabling edits', { timeout: 1000 }, async () => {
    const input = { ...initial(), ytPreviewActiveSource: 5, ytVideoTitles: 'abc' };
    const { state, worker } = await playbackHarness(workerHarness(input));
    assert.ok(state.persistedState);
    assert.equal(state.activeSource, null); assert.deepEqual(Object.keys(state.videoTitles), []);
    state.queueAppend(D); await flush(state);
    assert.ok(worker.data.ytPreviewQueue.includes(D));
    assert.equal(worker.data.ytPreviewActiveSource, 'queue');
});

test('initial loading recovers a missing active list using the saved queue', { timeout: 1000 }, async () => {
    const input = { ...initial(), ytPreviewActiveSource: 'list:missing' };
    const { state } = await playbackHarness(workerHarness(input));
    assert.equal(state.activeSource, 'queue'); assert.equal(state.currentVideoId, B);
    consistent(state);
});

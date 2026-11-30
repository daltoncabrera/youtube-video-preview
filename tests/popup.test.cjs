const test = require('node:test');
const assert = require('node:assert/strict');
const { popupHarness, A, B } = require('./helpers.cjs');

test('an open popup reflects queue and list updates and removal', () => {
    const data = {};
    const h = popupHarness(data);
    const summary = h.elements['queue-summary'];
    data.ytPreviewQueue = [A, B];
    h.storageChanged({ ytPreviewQueue: { newValue: [A, B] } }, 'local');
    assert.equal(summary.textContent, '2 in queue');
    data.ytPreviewLists = { saved: { items: [B] } };
    h.storageChanged({ ytPreviewLists: { newValue: data.ytPreviewLists } }, 'local');
    assert.equal(summary.textContent, '2 in queue · 1 list');
    delete data.ytPreviewQueue;
    h.storageChanged({ ytPreviewQueue: { oldValue: [A, B] } }, 'local');
    assert.equal(summary.textContent, '1 list');
});

test('clearing queue on PiP close defaults off and can be saved and loaded', () => {
    const h = popupHarness({}); const checkbox = h.elements['clear-queue-on-pip-close'];
    assert.equal(checkbox.checked, false);
    checkbox.checked = true; checkbox.handlers.change();
    assert.equal(h.calls.find(call => call[0] === 'set')[1].clearQueueOnPiPClose, true);
    assert.equal(popupHarness({ clearQueueOnPiPClose: true }).elements['clear-queue-on-pip-close'].checked, true);
    checkbox.checked = false; checkbox.handlers.change();
    assert.equal(h.calls.filter(call => call[0] === 'set').at(-1)[1].clearQueueOnPiPClose, false);
});

test('popup resumes the saved queue index in the main frame', async () => {
    const h = popupHarness({ ytPreviewQueue: [A, B], ytPreviewActiveSource: 'queue', ytPreviewCurrentIndex: 1 });
    await h.click();
    const sent = h.calls.find(call => call[0] === 'send');
    assert.equal(sent[2].videoId, B); assert.equal(sent[3].frameId, 0);
    assert.ok(h.calls.some(call => call[0] === 'close'));
});

test('popup searches past empty recent lists', async () => {
    const h = popupHarness({ ytPreviewLists: { list_old: { name: 'Old', items: [A] }, list_new: { name: 'Empty', items: [] } } });
    await h.click();
    assert.equal(h.calls.find(call => call[0] === 'send')[2].videoId, A);
});

for (const activeUrl of ['https://example.test/?ref=youtube.com', 'https://youtube.com.evil.test/', 'https://m.youtube.com/', 'https://www.youtube.com/embed/AAAAAAAAAAA', 'http://www.youtube.com/']) {
    test(`popup does not send to unsupported tab ${activeUrl}`, async () => {
        const h = popupHarness({ ytPreviewQueue: [A] }, { activeUrl });
        await h.click();
        assert.ok(!h.calls.some(call => call[0] === 'send'));
        assert.ok(h.calls.some(call => call[0] === 'create'));
    });
}

test('missing content script produces a recovery message without closing the popup', async () => {
    const h = popupHarness({ ytPreviewQueue: [A] }, { noReceiver: true });
    await h.click();
    assert.match(h.elements['save-status'].textContent, /Reload YouTube/);
    assert.equal(h.elements['open-preview-btn'].disabled, false);
    assert.ok(!h.calls.some(call => call[0] === 'close'));
});

test('a negative content script response is displayed as an error', async () => {
    const h = popupHarness({ ytPreviewQueue: [A] }, { response: { success: false } });
    await h.click();
    assert.match(h.elements['save-status'].textContent, /Could not open/);
    assert.ok(!h.calls.some(call => call[0] === 'close'));
});

test('a supported tab in another window is activated and focused', async () => {
    const h = popupHarness({ ytPreviewQueue: [A] }, {
        activeUrl: 'https://example.test', otherTabs: [{ id: 2, windowId: 4, url: 'https://www.youtube.com/' }]
    });
    await h.click();
    assert.equal(h.calls.find(call => call[0] === 'send')[1], 2);
    assert.equal(h.calls.find(call => call[0] === 'focusWindow')[1], 4);
});

test('empty queues and lists show a useful message', async () => {
    const h = popupHarness({}); await h.click();
    assert.match(h.elements['save-status'].textContent, /No videos/);
    assert.equal(h.elements['open-preview-btn'].disabled, false);
});

test('the popup skips embed tabs when choosing a receiver', async () => {
    const h = popupHarness({ ytPreviewQueue: [A] }, {
        activeUrl: 'https://example.test', otherTabs: [
            { id: 2, url: `https://www.youtube.com/embed/${A}` }, { id: 3, url: 'https://www.youtube.com/' }
        ]
    });
    await h.click();
    assert.equal(h.calls.find(call => call[0] === 'send')[1], 3);
});

test('only embed tabs open a supported YouTube page instead of showing a connection error', async () => {
    const h = popupHarness({ ytPreviewQueue: [A] }, {
        activeUrl: 'https://example.test', otherTabs: [{ id: 2, url: `https://www.youtube.com/embed/${A}` }]
    });
    await h.click();
    assert.ok(h.calls.some(call => call[0] === 'create'));
    assert.ok(!h.calls.some(call => call[0] === 'send'));
});

test('failure to focus a window does not report an already opened preview as failed', async () => {
    const h = popupHarness({ ytPreviewQueue: [A] }, {
        activeUrl: 'https://example.test', otherTabs: [{ id: 2, windowId: 3, url: 'https://www.youtube.com/' }], focusFailure: true
    });
    await h.click();
    assert.ok(h.calls.some(call => call[0] === 'close'));
    assert.equal(h.elements['save-status'].textContent, '');
});

test('popup skips Zen preview popup windows when choosing a receiver', async () => {
    const h = popupHarness({ ytPreviewQueue: [A] }, {
        activeUrl: `https://www.youtube.com/watch?v=${A}&preview_popup=1`,
        otherTabs: [{ id: 4, url: 'https://www.youtube.com/' }]
    });
    await h.click();
    assert.equal(h.calls.find(call => call[0] === 'send')[1], 4);
});

test('popup rejects unsafe or malformed proxy URLs and accepts valid https/localhost URLs', () => {
    const h = popupHarness({});
    const proxyInput = h.elements['proxy-url'];
    const proxyError = h.elements['proxy-error'];

    for (const invalid of ['javascript:alert(1)', 'not-a-url', 'http://evil.example/player']) {
        proxyInput.value = invalid;
        proxyInput.handlers.blur();
        assert.equal(h.calls.filter(c => c[0] === 'set').length, 0, `Should not save ${invalid}`);
        assert.match(proxyError.textContent, /valid https:\/\//);
    }

    proxyInput.value = '  https://my-proxy.example/?v=  ';
    proxyInput.handlers.blur();
    assert.equal(h.calls.filter(c => c[0] === 'set').at(-1)[1].proxyUrl, 'https://my-proxy.example/?v=');
    assert.equal(proxyError.textContent, '');

    proxyInput.value = 'http://localhost:8080/?v=';
    proxyInput.handlers.blur();
    assert.equal(h.calls.filter(c => c[0] === 'set').at(-1)[1].proxyUrl, 'http://localhost:8080/?v=');
});

test('popup displays a summary of queued videos and saved lists', () => {
    const h = popupHarness({
        ytPreviewQueue: [A, B],
        ytPreviewLists: { list_1: { name: 'Mix', items: [A] }, list_2: { name: 'Empty', items: [] } }
    });
    assert.equal(h.elements['queue-summary'].textContent, '2 in queue · 1 list');
});

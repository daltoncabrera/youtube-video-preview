importScripts('state-store.js');

// Keep read/modify/write transactions in order, including requests from other tabs.
let previewWriteQueue = Promise.resolve();

function enqueueWrite(task) {
    const previous = previewWriteQueue;
    const transaction = (async () => {
        await previous;
        return await task();
    })();
    previewWriteQueue = transaction.catch(() => {});
    return transaction;
}

// A YouTube navigation can sever window.opener even while Zen keeps playing.
// Browser tab IDs survive that navigation and service-worker suspension.
async function setZenPreview(owner, videoId) {
    const { zenTabs = {} } = await chrome.storage.session.get('zenTabs');
    const previous = zenTabs[owner];
    let tab = previous == null ? null : await chrome.tabs.get(previous).catch(() => null);
    if (tab) {
        const location = tab.pendingUrl || tab.url || '';
        const currentWindow = await chrome.windows.get(tab.windowId).catch(() => null);
        if (currentWindow?.type !== 'popup' || !location.startsWith('https://www.youtube.com/watch?')) {
            tab = null;
        }
    }
    if (videoId == null) {
        if (tab) await chrome.tabs.remove(tab.id);
        if (previous != null) {
            delete zenTabs[owner];
            await chrome.storage.session.set({ zenTabs });
        }
        return null;
    }

    const url = `https://www.youtube.com/watch?v=${videoId}&preview_popup=1&autoplay=1`;
    if (tab) {
        await chrome.tabs.update(tab.id, { url, active: true });
        await chrome.windows.update(tab.windowId, { focused: true });
        return tab.id;
    }
    const popup = await chrome.windows.create({
        url, type: 'popup', width: 854, height: 480, focused: true
    });
    const id = popup.tabs[0].id;
    zenTabs[owner] = id;
    try {
        await chrome.storage.session.set({ zenTabs });
    } catch (error) {
        await chrome.tabs.remove(id).catch(() => {});
        throw error;
    }
    return id;
}

if (chrome.tabs?.onRemoved?.addListener) {
    chrome.tabs.onRemoved.addListener(async (tabId) => {
        if (!chrome.storage?.session) return;
        try {
            await chrome.storage.session.remove(`ytPreviewRestore:${tabId}`);
            const opener = await enqueueWrite(async () => {
                const { zenTabs = {} } = await chrome.storage.session.get('zenTabs');
                const owner = Object.keys(zenTabs).find(key => zenTabs[key] === tabId);
                if (owner == null && zenTabs[tabId] == null) return;
                delete zenTabs[tabId];
                if (owner != null) delete zenTabs[owner];
                await chrome.storage.session.set({ zenTabs });
                return owner;
            });
            if (opener != null) {
                await chrome.tabs.sendMessage(Number(opener), { action: 'zenClosed', tabId }, { frameId: 0 }).catch(() => {});
            }
        } catch (error) {
            console.warn('[YouTube Preview] Could not clean up PiP restore state:', error);
        }
    });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (['openZenPreview', 'closeZenPreview'].includes(message?.action) && sender.tab?.id != null) {
        const opening = message.action === 'openZenPreview';
        if (opening && !/^[\w-]{11}$/.test(message.videoId || '')) {
            sendResponse({ success: false });
            return;
        }
        enqueueWrite(() => setZenPreview(sender.tab.id, opening ? message.videoId : null))
            .then(tabId => sendResponse({ success: true, tabId }))
            .catch(error => sendResponse({ success: false, error: error.message }));
        return true;
    }
    if (message?.action === 'applyPreviewPatch' && sender.tab?.id != null) {
        (async () => {
            if (!message.patch || typeof message.patch !== 'object') {
                sendResponse({ success: false, error: 'Invalid patch' });
                return;
            }
            try {
                const state = await enqueueWrite(async () => {
                    const current = await chrome.storage.local.get(YTPreviewStore.keys);
                    const nextState = YTPreviewStore.applyPatch(current, message.patch);
                    await chrome.storage.local.set(nextState);
                    return nextState;
                });
                sendResponse({ success: true, state });
            } catch (error) {
                console.warn('[YouTube Preview] Could not save state:', error);
                sendResponse({ success: false, error: error.message });
            }
        })();
        return true;
    }

    if (message?.action === 'pipClosed' && sender.tab?.id != null) {
        (async () => {
            try {
                const state = await enqueueWrite(async () => {
                    const current = await chrome.storage.local.get([...YTPreviewStore.keys, 'clearQueueOnPiPClose']);
                    if (current.clearQueueOnPiPClose !== true) return null;
                    const queue = YTPreviewStore.normalize(current).ytPreviewQueue;
                    if (!queue.length) return null;
                    const nextState = YTPreviewStore.applyPatch(current, {
                        queue: queue.map(videoId => ({ type: 'remove', videoId }))
                    });
                    await chrome.storage.local.set(nextState);
                    return nextState;
                });
                sendResponse({ success: true, state });
            } catch (error) {
                console.warn('[YouTube Preview] Could not clear queue after PiP closed:', error);
                sendResponse({ success: false, error: error.message });
            }
        })();
        return true;
    }

    if (message?.action === 'focusYouTubeWindow' && sender.tab?.id != null && sender.tab?.windowId != null) {
        (async () => {
            try {
                await chrome.tabs.update(sender.tab.id, { active: true });
                await chrome.windows.update(sender.tab.windowId, { focused: true });
            } catch (error) {
                console.warn('[YouTube Preview] Could not focus the YouTube window:', error);
            }
        })();
        return;
    }

    if (sender.tab?.id == null || !chrome.storage?.session) return;
    const restoreKey = `ytPreviewRestore:${sender.tab.id}`;

    if (message?.action === 'rememberPiPRestore') {
        if (!message.state || typeof message.state !== 'object') return;
        (async () => {
            try {
                await chrome.storage.session.set({ [restoreKey]: message.state });
            } catch (error) {
                console.warn('[YouTube Preview] Could not remember PiP state:', error);
            }
        })();
        return;
    }

    if (message?.action === 'takePiPRestore') {
        (async () => {
            try {
                const result = await chrome.storage.session.get(restoreKey);
                await chrome.storage.session.remove(restoreKey);
                sendResponse({ state: result[restoreKey] || null });
            } catch (error) {
                console.warn('[YouTube Preview] Could not read PiP state:', error);
                sendResponse({ state: null });
            }
        })();
        return true;
    }
});

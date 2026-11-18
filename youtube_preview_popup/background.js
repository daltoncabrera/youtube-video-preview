importScripts('state-store.js');

// Keep read/modify/write transactions in order, including requests from other tabs.
let previewWriteQueue = Promise.resolve();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.action === 'applyPreviewPatch' && sender.tab?.id != null) {
        const transaction = previewWriteQueue.then(async () => {
            const current = await chrome.storage.local.get(YTPreviewStore.keys);
            const state = YTPreviewStore.applyPatch(current, message.patch);
            await chrome.storage.local.set(state);
            return state;
        });
        previewWriteQueue = transaction.catch(() => {});
        transaction.then(state => sendResponse({ success: true, state })).catch(error => {
            console.warn('[YouTube Preview] Could not save state:', error);
            sendResponse({ success: false, error: error.message });
        });
        return true;
    }

    if (message?.action === 'pipClosed' && sender.tab?.id != null) {
        const transaction = previewWriteQueue.then(async () => {
            const current = await chrome.storage.local.get([...YTPreviewStore.keys, 'clearQueueOnPiPClose']);
            if (current.clearQueueOnPiPClose !== true) return null;
            const queue = YTPreviewStore.normalize(current).ytPreviewQueue;
            if (!queue.length) return null;
            const state = YTPreviewStore.applyPatch(current, {
                queue: queue.map(videoId => ({ type: 'remove', videoId }))
            });
            await chrome.storage.local.set(state);
            return state;
        });
        previewWriteQueue = transaction.catch(() => {});
        transaction.then(state => sendResponse({ success: true, state })).catch(error => {
            console.warn('[YouTube Preview] Could not clear queue after PiP closed:', error);
            sendResponse({ success: false, error: error.message });
        });
        return true;
    }

    if (message?.action === 'focusYouTubeWindow' && sender.tab?.id != null && sender.tab?.windowId != null) {
        chrome.tabs.update(sender.tab.id, { active: true }).then(() =>
            chrome.windows.update(sender.tab.windowId, { focused: true })
        ).catch((error) => {
            console.warn('[YouTube Preview] Could not focus the YouTube window:', error);
        });
        return;
    }

    if (sender.tab?.id == null) return;
    const restoreKey = `ytPreviewRestore:${sender.tab.id}`;

    if (message?.action === 'rememberPiPRestore') {
        chrome.storage.session.set({ [restoreKey]: message.state }).catch((error) => {
            console.warn('[YouTube Preview] Could not remember PiP state:', error);
        });
        return;
    }

    if (message?.action === 'takePiPRestore') {
        chrome.storage.session.get(restoreKey).then(async (result) => {
            await chrome.storage.session.remove(restoreKey);
            sendResponse({ state: result[restoreKey] || null });
        }).catch((error) => {
            console.warn('[YouTube Preview] Could not read PiP state:', error);
            sendResponse({ state: null });
        });
        return true;
    }
});

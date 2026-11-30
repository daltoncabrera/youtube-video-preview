document.addEventListener('DOMContentLoaded', () => {
    const pipRadio = document.querySelector('input[value="pip"]');
    const zenRadio = document.querySelector('input[value="zen"]');
    const embedRadio = document.querySelector('input[value="embed"]');
    const embedSettings = document.getElementById('embed-settings');
    const proxyInput = document.getElementById('proxy-url');
    const proxyError = document.getElementById('proxy-error');
    const sizeSelect = document.getElementById('def-size');
    const posSelect = document.getElementById('def-pos');
    const btnPosSelect = document.getElementById('btn-pos');
    const autoSkipCheckbox = document.getElementById('auto-skip');
    const repeatCheckbox = document.getElementById('repeat-mode');
    const shuffleCheckbox = document.getElementById('shuffle-mode');
    const clearQueueOnPiPCloseCheckbox = document.getElementById('clear-queue-on-pip-close');
    const restorePromptCheckbox = document.getElementById('restore-preview-prompt');
    const status = document.getElementById('save-status');
    const queueSummary = document.getElementById('queue-summary');
    const openPreviewBtn = document.getElementById('open-preview-btn');

    let statusTimer = null;
    let settingsLoaded = false;

    function showStatus(message, isError = false, duration = isError ? 2500 : 1200) {
        clearTimeout(statusTimer);
        statusTimer = null;
        status.textContent = message;
        status.style.color = isError ? '#ff6b6b' : '#4CAF50';
        if (duration > 0) {
            statusTimer = setTimeout(() => {
                status.textContent = '';
                status.style.color = '#4CAF50';
                statusTimer = null;
            }, duration);
        }
    }

    function isValidProxyUrl(rawValue) {
        const trimmed = String(rawValue || '').trim();
        if (!trimmed) return true;
        try {
            const parsed = new URL(trimmed);
            if (parsed.protocol === 'https:') return true;
            return parsed.protocol === 'http:'
                && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
        } catch (_) {
            return false;
        }
    }

    function updateProxyValidation(rawValue) {
        const valid = isValidProxyUrl(rawValue);
        if (proxyError) {
            proxyError.textContent = valid ? '' : 'Enter a valid https:// URL (or leave blank for default).';
        }
        proxyInput.setAttribute?.('aria-invalid', valid ? 'false' : 'true');
        return valid;
    }

    function updateQueueSummary(data = {}) {
        if (!queueSummary) return;
        const queueCount = Array.isArray(data.ytPreviewQueue) ? data.ytPreviewQueue.length : 0;
        const lists = data.ytPreviewLists && typeof data.ytPreviewLists === 'object' ? Object.values(data.ytPreviewLists) : [];
        const nonEmptyLists = lists.filter(list => Array.isArray(list?.items) && list.items.length > 0).length;
        const parts = [];
        if (queueCount > 0) parts.push(`${queueCount} in queue`);
        if (nonEmptyLists > 0) parts.push(`${nonEmptyLists} list${nonEmptyLists === 1 ? '' : 's'}`);
        queueSummary.textContent = parts.length ? parts.join(' · ') : 'Queue empty';
    }

    // Handle Open Preview button click
    openPreviewBtn.addEventListener('click', async () => {
        openPreviewBtn.disabled = true;
        try {
            // Get queue and lists from storage
            const data = await chrome.storage.local.get(['ytPreviewQueue', 'ytPreviewLists', 'ytPreviewActiveSource', 'ytPreviewCurrentIndex']);

            let videoId = null;
            let source = null;
            let index = 0;

            const queue = Array.isArray(data.ytPreviewQueue) ? data.ytPreviewQueue : [];
            const lists = data.ytPreviewLists && typeof data.ytPreviewLists === 'object' ? data.ytPreviewLists : {};
            const listIds = Object.keys(lists);

            const savedSource = data.ytPreviewActiveSource;
            const savedIndex = Number.isInteger(data.ytPreviewCurrentIndex) ? data.ytPreviewCurrentIndex : 0;

            // Resume the active source first; fall back to queue, then newest non-empty list.
            if (savedSource === 'queue' && queue.length > 0) {
                index = Math.min(Math.max(savedIndex, 0), queue.length - 1);
                videoId = queue[index];
                source = 'queue';
            } else if (savedSource?.startsWith('list:') && lists[savedSource.slice(5)]?.items?.length) {
                const activeList = lists[savedSource.slice(5)];
                index = Math.min(Math.max(savedIndex, 0), activeList.items.length - 1);
                videoId = activeList.items[index];
                source = savedSource;
            } else if (queue.length > 0) {
                videoId = queue[0];
                source = 'queue';
                index = 0;
            } else if (listIds.length > 0) {
                const lastListId = [...listIds].reverse().find(id => lists[id]?.items?.length);
                const lastList = lists[lastListId];
                if (lastList && lastList.items && lastList.items.length > 0) {
                    videoId = lastList.items[0];
                    source = `list:${lastListId}`;
                    index = 0;
                }
            }

            if (!videoId) {
                showStatus('No videos in queue or lists', true, 2000);
                return;
            }

            // First check if current active tab is YouTube
            const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
            const isActiveYouTube = isSupportedYouTubeUrl(activeTab?.url);

            if (isActiveYouTube) {
                // Use current YouTube tab
                const response = await chrome.tabs.sendMessage(activeTab.id, {
                    action: 'openPreview',
                    videoId: videoId,
                    source: source,
                    index: index
                }, { frameId: 0 });
                if (!response?.success) throw new Error('Preview could not be opened');
            } else {
                // Check for any other YouTube tab
                const ytTabs = (await chrome.tabs.query({ url: 'https://www.youtube.com/*' }))
                    .filter(tab => isSupportedYouTubeUrl(tab.url));

                if (ytTabs.length === 0) {
                    // No YouTube tab open - open YouTube with params to trigger preview
                    await chrome.tabs.create({
                        url: `https://www.youtube.com/?ytPreviewAutoOpen=${encodeURIComponent(videoId)}&source=${encodeURIComponent(source)}&index=${index}`
                    });
                } else {
                    // Send message to first YouTube tab and focus it
                    const response = await chrome.tabs.sendMessage(ytTabs[0].id, {
                        action: 'openPreview',
                        videoId: videoId,
                        source: source,
                        index: index
                    }, { frameId: 0 });
                    if (!response?.success) throw new Error('Preview could not be opened');
                    try {
                        await chrome.tabs.update(ytTabs[0].id, { active: true });
                        if (ytTabs[0].windowId != null) {
                            await chrome.windows.update(ytTabs[0].windowId, { focused: true });
                        }
                    } catch (error) {
                        console.warn('[YouTube Preview] Preview opened but could not focus its tab:', error);
                    }
                }
            }

            window.close();
        } catch (error) {
            console.warn('[YouTube Preview] Could not open preview:', error);
            showStatus('Could not open Preview. Reload YouTube and try again.', true, 0);
        } finally {
            openPreviewBtn.disabled = false;
        }
    });

    function isSupportedYouTubeUrl(value) {
        try {
            const url = new URL(value);
            return url.protocol === 'https:' && url.hostname === 'www.youtube.com'
                && !url.pathname.startsWith('/embed/')
                && !url.searchParams.has('preview_popup');
        } catch (_) {
            return false;
        }
    }

    // Load saved settings
    chrome.storage.onChanged.addListener((changes, namespace) => {
        if (namespace === 'local' && (changes.ytPreviewQueue || changes.ytPreviewLists)) {
            chrome.storage.local.get(['ytPreviewQueue', 'ytPreviewLists'], updateQueueSummary);
        }
    });
    chrome.storage.local.get([
        'strategy', 'proxyUrl', 'defSize', 'defPos', 'btnPos',
        'autoSkip', 'repeatMode', 'shuffleMode', 'clearQueueOnPiPClose',
        'restorePreviewPromptDisabled', 'ytPreviewQueue', 'ytPreviewLists'
    ], (result = {}) => {
        // Default to 'pip' if not set
        const strategy = result.strategy || 'pip';

        if (strategy === 'pip') {
            pipRadio.checked = true;
            embedSettings.classList.add('visible'); // PiP also uses size settings
        } else if (strategy === 'embed') {
            embedRadio.checked = true;
            embedSettings.classList.add('visible');
        } else {
            zenRadio.checked = true;
            embedSettings.classList.remove('visible');
        }

        if (result.proxyUrl) proxyInput.value = result.proxyUrl;
        updateProxyValidation(proxyInput.value);
        if (result.defSize) sizeSelect.value = result.defSize;
        if (result.defPos) posSelect.value = result.defPos;
        if (result.btnPos) btnPosSelect.value = result.btnPos;
        else btnPosSelect.value = 'top-left'; // Default

        // Default AutoSkip to TRUE if undefined
        autoSkipCheckbox.checked = (result.autoSkip !== false);
        repeatCheckbox.checked = (result.repeatMode === true);
        shuffleCheckbox.checked = (result.shuffleMode === true);
        clearQueueOnPiPCloseCheckbox.checked = (result.clearQueueOnPiPClose === true);
        restorePromptCheckbox.checked = (result.restorePreviewPromptDisabled !== true);
        updateQueueSummary(result);
        settingsLoaded = true;
    });

    // Handle Radio Change
    function handleRadioChange() {
        if (embedRadio.checked || pipRadio.checked) {
            embedSettings.classList.add('visible');
        } else {
            embedSettings.classList.remove('visible');
        }
        triggerSave();
    }

    pipRadio.addEventListener('change', handleRadioChange);
    zenRadio.addEventListener('change', handleRadioChange);
    embedRadio.addEventListener('change', handleRadioChange);

    // Handle Input/Select Changes
    proxyInput.addEventListener('input', () => {
        if (updateProxyValidation(proxyInput.value)) debounceSave();
        else clearTimeout(timeout);
    });
    proxyInput.addEventListener('blur', () => {
        clearTimeout(timeout);
        if (updateProxyValidation(proxyInput.value)) triggerSave();
    });
    sizeSelect.addEventListener('change', triggerSave);
    posSelect.addEventListener('change', triggerSave);
    btnPosSelect.addEventListener('change', triggerSave);
    autoSkipCheckbox.addEventListener('change', triggerSave);
    repeatCheckbox.addEventListener('change', triggerSave);
    shuffleCheckbox.addEventListener('change', triggerSave);
    clearQueueOnPiPCloseCheckbox.addEventListener('change', triggerSave);
    restorePromptCheckbox.addEventListener('change', triggerSave);

    let timeout;
    function debounceSave() {
        clearTimeout(timeout);
        timeout = setTimeout(triggerSave, 400);
    }

    function triggerSave() {
        if (!settingsLoaded) return;
        const trimmedProxy = String(proxyInput.value || '').trim();
        if (!updateProxyValidation(trimmedProxy)) return;

        // Correct strategy logic based on radio
        let strategy = 'pip'; // Default
        if (embedRadio.checked) strategy = 'embed';
        else if (zenRadio.checked) strategy = 'zen';
        else if (pipRadio.checked) strategy = 'pip';
        saveSettings({
            strategy,
            proxyUrl: trimmedProxy,
            defSize: sizeSelect.value,
            defPos: posSelect.value,
            btnPos: btnPosSelect.value,
            autoSkip: autoSkipCheckbox.checked,
            repeatMode: repeatCheckbox.checked,
            shuffleMode: shuffleCheckbox.checked,
            clearQueueOnPiPClose: clearQueueOnPiPCloseCheckbox.checked,
            restorePreviewPromptDisabled: !restorePromptCheckbox.checked
        });
    }

    function saveSettings(settings) {
        try {
            const maybePromise = chrome.storage.local.set(settings, () => {
                if (chrome.runtime?.lastError) {
                    showStatus('Could not save settings.', true);
                    return;
                }
                showStatus('Saved!');
            });
            if (maybePromise && typeof maybePromise.catch === 'function') {
                maybePromise.catch(() => showStatus('Could not save settings.', true));
            }
        } catch (error) {
            console.warn('[YouTube Preview] Could not save settings:', error);
            showStatus('Could not save settings.', true);
        }
    }
});

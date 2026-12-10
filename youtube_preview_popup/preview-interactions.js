// Register before YouTube installs its own capture listeners. The controls are
// added later by content.js, in the same isolated extension world.
(() => {
    if (window.top && window !== window.top) return;
    if (globalThis.ytPreviewInteractions) return;
    const controller = new AbortController();
    globalThis.ytPreviewInteractions = controller;
    const capture = { capture: true, signal: controller.signal };
    window.addEventListener('yt-preview-reconnect', () => {
        if (!chrome.runtime?.id) controller.abort();
    }, { signal: controller.signal });
    const PRESS_STALE_MS = 1500;
    let press = null;
    let releaseTimer = null;
    const getWrapper = event => event.target?.closest?.('.yt-preview-wrapper');
    // YouTube rewrites tracking and start-time parameters as a thumbnail plays.
    // Only changing the actual video or playlist should cancel a pressed action.
    const playlistTarget = data => data.playlistId || (!data.videoId && data.previewUrl) || '';
    const getActivePress = () => {
        if (!press) return null;
        if (press.releasedAt && Date.now() - press.releasedAt > PRESS_STALE_MS) {
            press = null;
            return null;
        }
        return press;
    };
    const release = (keepPress = false) => {
        clearTimeout(releaseTimer);
        releaseTimer = null;
        const wrapper = press?.wrapper;
        if (!keepPress) press = null;
        else if (press && !press.releasedAt) press.releasedAt = Date.now();
        if (!wrapper) return;
        wrapper._previewPointerActive = false;
        wrapper.classList.remove('interaction-active');
        if (!keepPress && wrapper._previewRefreshPending) {
            wrapper._previewRefreshPending = false;
            wrapper._refreshPreviewDropdown?.();
        }
        if (!keepPress && wrapper._previewRestorePending) {
            wrapper._previewRestorePending = false;
            wrapper._restoreFloatingPreview?.();
        }
    };
    controller.signal.addEventListener('abort', () => release(), { once: true });
    const stop = event => {
        event.preventDefault();
        event.stopImmediatePropagation();
    };
    window.addEventListener('pointerdown', event => {
        release();
        const wrapper = getWrapper(event);
        if (!wrapper) return;
        stop(event);
        if (typeof event.button === 'number' && event.button !== 0) return;
        press = { wrapper, button: event.target.closest('button'), videoId: wrapper.dataset.videoId,
            playlist: playlistTarget(wrapper.dataset), releasedAt: 0 };
        wrapper._previewPointerActive = true;
        wrapper.classList.add('interaction-active');
    }, capture);
    for (const type of ['mousedown', 'mouseup', 'pointerup']) {
        window.addEventListener(type, event => {
            const activePress = getActivePress();
            if (!getWrapper(event) && !activePress) return;
            event.stopImmediatePropagation();
            // Some inputs deliver click in a later task. Unlock the visual
            // layer but retain its origin until click/cancel/the next press.
            if (type === 'pointerup' && activePress) {
                const delay = event.pointerType && event.pointerType !== 'mouse' ? 500 : 0;
                releaseTimer = setTimeout(() => release(true), delay);
            }
        }, capture);
    }
    window.addEventListener('click', event => {
        const wrapper = getWrapper(event);
        const pointerPress = event.detail !== 0 ? getActivePress() : null;
        if (!wrapper && !pointerPress) return;
        stop(event);
        const button = event.target?.closest?.('button');
        try {
            if (!wrapper || !button || (pointerPress
                && (pointerPress.wrapper !== wrapper || pointerPress.button !== button
                    || pointerPress.videoId !== wrapper.dataset.videoId
                    || pointerPress.playlist !== playlistTarget(wrapper.dataset)))) return;
            if (button.matches('.yt-preview-btn-main')) {
                const dropdown = wrapper.querySelector('.yt-preview-dropdown');
                dropdown?._handlePreviewClick?.(event, dropdown.querySelector('[data-action="preview-now"]'));
            } else {
                button.closest('.yt-preview-dropdown')?._handlePreviewClick?.(event, button);
            }
        } finally {
            release();
        }
    }, capture);
    for (const type of ['auxclick', 'dblclick']) {
        window.addEventListener(type, event => {
            if (getWrapper(event) || getActivePress()) {
                stop(event);
                if (type === 'auxclick') release();
            }
        }, capture);
    }
    window.addEventListener('pointercancel', () => release(), capture);
    window.addEventListener('blur', () => release(), { signal: controller.signal });
})();

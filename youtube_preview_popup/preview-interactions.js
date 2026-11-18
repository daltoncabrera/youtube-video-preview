// Register before YouTube installs its own capture listeners. The controls are
// added later by content.js, in the same isolated extension world.
(() => {
    let press = null;
    let releaseTimer = null;
    const getWrapper = event => event.target?.closest?.('.yt-preview-wrapper');
    const release = (keepPress = false) => {
        clearTimeout(releaseTimer);
        releaseTimer = null;
        const wrapper = press?.wrapper;
        if (!keepPress) press = null;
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
    const stop = event => {
        event.preventDefault();
        event.stopImmediatePropagation();
    };
    window.addEventListener('pointerdown', event => {
        release();
        const wrapper = getWrapper(event);
        if (!wrapper) return;
        stop(event);
        press = { wrapper, button: event.target.closest('button'), videoId: wrapper.dataset.videoId,
            url: wrapper.dataset.previewUrl };
        wrapper._previewPointerActive = true;
        wrapper.classList.add('interaction-active');
    }, true);
    for (const type of ['mousedown', 'mouseup', 'pointerup']) {
        window.addEventListener(type, event => {
            if (!getWrapper(event) && !press) return;
            event.stopImmediatePropagation();
            // Some inputs deliver click in a later task. Unlock the visual
            // layer but retain its origin until click/cancel/the next press.
            if (type === 'pointerup') {
                const delay = event.pointerType && event.pointerType !== 'mouse' ? 500 : 0;
                releaseTimer = setTimeout(() => release(true), delay);
            }
        }, true);
    }
    window.addEventListener('click', event => {
        const wrapper = getWrapper(event);
        const pointerPress = event.detail !== 0 ? press : null;
        if (!wrapper && !pointerPress) return;
        stop(event);
        const button = event.target?.closest?.('button');
        try {
            if (!wrapper || !button || (pointerPress
                && (pointerPress.wrapper !== wrapper || pointerPress.button !== button
                    || pointerPress.videoId !== wrapper.dataset.videoId
                    || pointerPress.url !== wrapper.dataset.previewUrl))) return;
            if (button.matches('.yt-preview-btn-main')) {
                const dropdown = wrapper.querySelector('.yt-preview-dropdown');
                dropdown?._handlePreviewClick?.(event, dropdown.querySelector('[data-action="preview-now"]'));
            } else {
                button.closest('.yt-preview-dropdown')?._handlePreviewClick?.(event, button);
            }
        } finally {
            release();
        }
    }, true);
    for (const type of ['auxclick', 'dblclick']) {
        window.addEventListener(type, event => {
            if (getWrapper(event) || press) stop(event);
        }, true);
    }
    window.addEventListener('pointercancel', () => release(), true);
    window.addEventListener('blur', () => release());
})();

// --- Auto-Skip Logic for Embeds ---
if (window.location.pathname.startsWith('/embed/')) {
    const AD_PLAYBACK_RATE = 8;
    const AD_TRANSITION_SETTLE_MS = 300;
    const SKIP_RETRY_MS = 2000;
    const skipSelectors = [
        '.ytp-ad-skip-button', '.ytp-ad-skip-button-modern', '.videoAdUiSkipButton',
        '.ytp-skip-ad-button', '.ytp-ad-skip-button-slot button'
    ].join(', ');
    const adSignalSelectors = [
        '.ytp-ad-simple-ad-badge', '.ytp-ad-badge', '.ytp-ad-text',
        '.ytp-ad-duration-remaining', '.ytp-ad-preview-container',
        '.ytp-ad-preview-text', '.ytp-ad-player-overlay-instream-info'
    ].join(', ');
    // Wait for the saved preference before touching an already playing ad.
    let autoSkipEnabled = false;
    let adPlaybackState = null;
    let activeAdMedia = null;
    let lastContentState = null;
    let lastRestoredState = null;
    let watchedVideo = null;
    let adTransition = null;
    let transitionCheck = null;
    let hasAcceleratedAds = false;
    let stopped = false;
    let suspended = false;
    const modifiedVideos = new Set();
    let lastSkipAttempt = null;
    const mediaEvents = ['ratechange', 'volumechange', 'loadedmetadata', 'playing', 'ended'];

    const getPlayer = () => document.querySelector('#movie_player') || document.querySelector('.html5-video-player');
    const isShowingAd = () => {
        const player = getPlayer();
        return Boolean(player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting')));
    };
    const readPlayback = video => ({ muted: video.muted, playbackRate: video.playbackRate });
    const mediaSource = video => video?.currentSrc || video?.src || '';
    const adProgress = signals => {
        const text = signals.map(signal => signal.text).join(' ');
        const position = text.match(/\b(\d+)\s*(?:de|of|\/)\s*(\d+)\b/i);
        const remaining = [...text.matchAll(/\b(\d+):(\d{2})\b/g)]
            .map(match => Number(match[1]) * 60 + Number(match[2]));
        return { position: position ? [Number(position[1]), Number(position[2])] : null,
            remaining: remaining.length ? Math.max(...remaining) : null };
    };
    const adSignals = () => {
        const elements = getPlayer()?.querySelectorAll?.(adSignalSelectors)
            || document.querySelectorAll(adSignalSelectors);
        return Array.from(elements).flatMap(element => {
            const text = element.textContent?.replace(/\s+/g, ' ').trim();
            const style = window.getComputedStyle?.(element);
            return text && element.getClientRects().length && style?.visibility !== 'hidden' && style?.opacity !== '0'
                ? [{ element, text }] : [];
        });
    };
    const restorePlayback = (video, state) => {
        if (video.muted !== state.muted) video.muted = state.muted;
        if (Number.isFinite(state.playbackRate) && state.playbackRate > 0
            && video.playbackRate !== state.playbackRate) {
            video.playbackRate = state.playbackRate;
        }
    };

    const restoreAdPlayback = () => {
        if (!adPlaybackState) return;
        const state = adPlaybackState;
        adPlaybackState = null;
        activeAdMedia = null;
        lastRestoredState = state;
        for (const video of modifiedVideos) restorePlayback(video, state);
        modifiedVideos.clear();
        // YouTube can replace the ad element with one inheriting its 8x rate.
        const video = document.querySelector('video');
        if (video?.playbackRate === AD_PLAYBACK_RATE) restorePlayback(video, state);
    };

    const beginAdTransition = reason => {
        const video = document.querySelector('video');
        if (reason === 'skip' && adTransition?.reason === reason
            && adTransition.video === video && adTransition.source === mediaSource(video)
            && Date.now() - adTransition.at < 100) {
            restoreAdPlayback();
            return;
        }
        const baseline = adPlaybackState || lastContentState || lastRestoredState || (video && readPlayback(video));
        // YouTube's earlier ended listener may already have installed the next
        // stream/UI. Compare it with the ad we actually accelerated, not that UI.
        const previousAd = reason === 'ended' ? activeAdMedia : null;
        adTransition = {
            ...(previousAd || {
                video, source: mediaSource(video), duration: video?.duration,
                time: video?.currentTime, mediaRate: video?.playbackRate,
                signals: new Map(adSignals().map(signal => [signal.element, signal.text]))
            }),
            reason, at: Date.now(), baseline
        };
        if (baseline) lastRestoredState = baseline;
        restoreAdPlayback();
        clearTimeout(transitionCheck);
        transitionCheck = setTimeout(() => {
            transitionCheck = null;
            updatePlayback();
        }, AD_TRANSITION_SETTLE_MS);
    };

    const canResumeAd = (video, signals) => {
        if (!video || video.ended || video.paused || video.readyState < 2 || !signals.length
            || Date.now() - adTransition.at < AD_TRANSITION_SETTLE_MS) return false;
        // Node replacement, visibility changes, and a decreasing old countdown
        // also happen while YouTube tears down an ad. Require ad progression.
        const before = adProgress([...adTransition.signals.values()].map(text => ({ text })));
        const after = adProgress(signals);
        const freshAd = (before.position && after.position
            && before.position[1] === after.position[1] && after.position[0] > before.position[0])
            || (before.remaining !== null && after.remaining !== null
                && after.remaining > before.remaining + 1);
        // A failed/cancelled skip can leave the same ad playing. Recheck its
        // source and timeline; a source change alone never proves another ad.
        const continuingAd = adTransition.reason === 'skip' && video === adTransition.video
            && adTransition.source && mediaSource(video) === adTransition.source
            && video.duration === adTransition.duration && video.currentTime > adTransition.time + 0.05;
        return freshAd || continuingAd;
    };

    function handleMediaEvent(event) {
        if (stopped || suspended) return;
        if (event.type === 'ended' && adPlaybackState) {
            // Natural completion can precede removal of the ad classes. Stop
            // the boost before YouTube reuses this element for the real video.
            beginAdTransition('ended');
        }
        if (adTransition && watchedVideo && !adSignals().length
            && (event.type === 'volumechange' || (event.type === 'ratechange'
                && watchedVideo.playbackRate !== AD_PLAYBACK_RATE
                && watchedVideo.playbackRate !== adTransition.mediaRate))) {
            lastContentState = readPlayback(watchedVideo);
        }
        updatePlayback();
    }

    const updatePlayback = () => {
        if (stopped || suspended) return;
        const video = document.querySelector('video');
        if (video !== watchedVideo) {
            // A native ended listener can replace the element before ours
            // runs. Restore before detaching it; its callback may never run.
            if (watchedVideo && adPlaybackState) beginAdTransition('ended');
            for (const event of mediaEvents) watchedVideo?.removeEventListener(event, handleMediaEvent);
            watchedVideo = video;
            for (const event of mediaEvents) watchedVideo?.addEventListener(event, handleMediaEvent);
        }
        const isAd = isShowingAd();
        const signals = adTransition ? adSignals() : [];
        if (autoSkipEnabled && isAd && adTransition && canResumeAd(video, signals)) {
            adPlaybackState = lastContentState || adTransition.baseline;
            adTransition = null;
            clearTimeout(transitionCheck);
            transitionCheck = null;
        }
        if (!autoSkipEnabled || !isAd || adTransition) {
            restoreAdPlayback();
            // Repair delayed player writes after the ad transition, without
            // overriding a user's other playback speeds.
            const state = lastContentState || lastRestoredState;
            if (video && hasAcceleratedAds && video.playbackRate === AD_PLAYBACK_RATE
                && state && state.playbackRate !== AD_PLAYBACK_RATE) {
                restorePlayback(video, state);
            }
            if (!isAd) {
                adTransition = null;
                clearTimeout(transitionCheck);
                transitionCheck = null;
            }
            // The speed of an unskipped ad is not the content's saved speed.
            if (video && (!isAd || !autoSkipEnabled)) {
                lastContentState = readPlayback(video);
            }
            return;
        }
        if (!video) return;
        // Capture once per ad break, including when YouTube replaces the video.
        adPlaybackState ||= lastContentState || readPlayback(video);
        // MutationObserver can run between YouTube's ended listener (which
        // loads the next stream) and ours. Retain the previous playable ad's
        // snapshot until our ended handler has compared it with the new UI.
        if (!activeAdMedia || (!video.ended && !video.paused && video.readyState >= 2)) {
            activeAdMedia = {
                video, source: mediaSource(video), duration: video.duration,
                time: video.currentTime, mediaRate: video.playbackRate,
                signals: new Map(adSignals().map(signal => [signal.element, signal.text]))
            };
        }
        modifiedVideos.add(video);
        hasAcceleratedAds = true;
        if (!video.muted) video.muted = true;
        if (video.playbackRate !== AD_PLAYBACK_RATE) video.playbackRate = AD_PLAYBACK_RATE;
    };

    const prepareToSkip = () => {
        if (!isShowingAd()) return;
        beginAdTransition('skip');
    };
    const handleManualSkip = event => {
        if (autoSkipEnabled && event.target?.closest?.(skipSelectors)) prepareToSkip();
    };
    document.addEventListener('pointerdown', handleManualSkip, true);
    document.addEventListener('click', handleManualSkip, true);

    const interval = setInterval(() => {
        if (stopped || suspended) return;
        if (autoSkipEnabled) {
            const button = Array.from(document.querySelectorAll(skipSelectors)).find(button => {
                const style = window.getComputedStyle?.(button);
                return !button.disabled && button.getAttribute('aria-disabled') !== 'true'
                    && button.getClientRects().length
                    && style?.visibility !== 'hidden' && style?.opacity !== '0';
            });
            if (button) {
                const video = document.querySelector('video');
                const lastAttempt = lastSkipAttempt;
                const sameMedia = lastAttempt?.video === video && lastAttempt.source === mediaSource(video)
                    && lastAttempt.duration === video?.duration && !(video?.currentTime + 0.5 < lastAttempt.time);
                // Restore before the source changes. Do not reapply 8x while
                // the ad CSS classes are still being removed after the click.
                if (!sameMedia || Date.now() - lastAttempt.at >= SKIP_RETRY_MS) {
                    lastSkipAttempt = {
                        video, source: mediaSource(video), duration: video?.duration,
                        time: video?.currentTime, at: Date.now()
                    };
                    prepareToSkip();
                    button.click();
                }
            }
        }
        updatePlayback();
    }, 750);

    const observer = new MutationObserver(mutations => {
        if (mutations.some(mutation => mutation.type === 'childList' || mutation.type === 'characterData'
            || mutation.attributeName === 'src' || mutation.target === getPlayer()
            || mutation.target.matches?.(adSignalSelectors))) updatePlayback();
    });
    observer.observe(document.documentElement, {
        childList: true, characterData: true, subtree: true, attributes: true,
        attributeFilter: ['class', 'src', 'style', 'hidden', 'aria-hidden']
    });

    const handleSettingsChange = (changes, namespace) => {
        if (namespace === 'local' && changes.autoSkip) {
            autoSkipEnabled = changes.autoSkip.newValue !== false;
            updatePlayback();
        }
    };
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        chrome.storage.local.get(['autoSkip'], result => {
            if (stopped) return;
            autoSkipEnabled = result?.autoSkip !== false;
            updatePlayback();
        });
        chrome.storage.onChanged.addListener(handleSettingsChange);
    }
    updatePlayback();

    window.addEventListener('pagehide', (event = {}) => {
        if (event.persisted) {
            suspended = true;
            restoreAdPlayback();
            return;
        }
        stopped = true;
        clearTimeout(transitionCheck);
        restoreAdPlayback();
        clearInterval(interval);
        observer.disconnect();
        for (const event of mediaEvents) watchedVideo?.removeEventListener(event, handleMediaEvent);
        document.removeEventListener('pointerdown', handleManualSkip, true);
        document.removeEventListener('click', handleManualSkip, true);
        if (typeof chrome !== 'undefined') chrome.storage?.onChanged?.removeListener?.(handleSettingsChange);
    });
    window.addEventListener('pageshow', event => {
        if (event.persisted && !stopped) {
            suspended = false;
            updatePlayback();
        }
    });
} else if (window.top && window !== window.top) {
    // Skip non-embed YouTube subframes (e.g. live chat) so preview UI only runs in the top frame.
} else if (new URLSearchParams(window.location.search).has('preview_popup')) {

    // --- Zen Mode Logic (Popup Window) ---
    // Strip down the UI and stop before registering thumbnail observers or playback listeners.
    const style = document.createElement('style');
    style.textContent = `
        /* Hide everything except the player */
        ytd-masthead, #secondary, #below, #comments, #chat, #merch-shelf, ytd-watch-metadata, #related, #header, #masthead-container, tp-yt-app-drawer, ytd-mini-guide-renderer { display: none !important; }
        
        /* Reset layout constraints to fill window */
        #page-manager { margin: 0 !important; margin-top: 0 !important; overflow: hidden !important; }
        #columns { max-width: 100% !important; margin: 0 !important; }
        #primary { max-width: 100% !important; padding: 0 !important; margin: 0 !important; }
        #player, #player-container-outer, #player-container-inner { max-width: none !important; margin: 0 !important; width: 100vw !important; height: 100vh !important; }
        ytd-watch-flexy { max-width: 100% !important; margin: 0 !important; padding: 0 !important; }
        
        /* Force player to fill viewport */
        html, body { overflow: hidden !important; background: #000 !important; }
        #movie_player, .html5-video-player { position: fixed !important; inset: 0 !important; width: 100vw !important; height: 100vh !important; z-index: 99999 !important; }
        video { object-fit: contain !important; }
        ::-webkit-scrollbar { display: none; }
    `;

    const injectStyles = () => {
        if (document.head || document.documentElement) {
            (document.head || document.documentElement).appendChild(style);
        } else {
            requestAnimationFrame(injectStyles);
        }
    };
    injectStyles();
} else if (!globalThis.ytPreviewPageActive) {

    // --- YouTube Preview Popup Content Script ---
    globalThis.ytPreviewPageActive = true;
    const pageBindings = new AbortController();

    const PREVIEW_BTN_CLASS = "yt-preview-button";
    const PREVIEW_WRAPPER_CLASS = "yt-preview-wrapper";
    const PREVIEW_VIDEO_LINK_SELECTOR = 'a[href*="/watch?v="], a[href*="/shorts/"], a[href*="/live/"], a[href*="/playlist?list="]';
    const DESCRIPTION_SELECTOR = '#description, #description-inline-expander, ytd-watch-metadata, '
        + 'ytd-text-inline-expander, ytd-structured-description-content-renderer, .metadata-snippet-container';
    const LOCKUP_SELECTOR = 'yt-lockup-view-model, ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2';
    const CARD_SELECTOR = LOCKUP_SELECTOR + ', ytd-rich-item-renderer, ytd-grid-video-renderer, '
        + 'ytd-compact-video-renderer, ytd-video-renderer, ytd-playlist-renderer, ytd-compact-playlist-renderer, '
        + 'ytd-playlist-video-renderer, ytd-playlist-panel-video-renderer, ytd-reel-item-renderer, ytd-rich-grid-slim-media';
    const THUMBNAIL_SELECTOR = 'ytd-thumbnail, yt-thumbnail-view-model, #thumbnail, '
        + 'a.yt-lockup-view-model__content-image, a.ytLockupViewModelContentImage, a.reel-item-endpoint[href*="/shorts/"]';
    const Z_INDEX_POPUP = 2147483647;
    const VALID_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
    const previewWrappersByHost = new WeakMap();

    function hasValidExtensionContext() {
        try {
            return Boolean(chrome?.runtime?.id);
        } catch (_) {
            return false;
        }
    }

    function sendRuntimeMessageSafely(message) {
        if (!hasValidExtensionContext()) return Promise.resolve(null);
        try {
            return chrome.runtime.sendMessage(message).catch(() => null);
        } catch (_) {
            return Promise.resolve(null);
        }
    }

    function saveLocalStateSafely(values) {
        if (!hasValidExtensionContext()) return Promise.resolve();
        try {
            return chrome.storage.local.set(values).catch(() => {});
        } catch (_) {
            return Promise.resolve();
        }
    }

    function escapeHTML(value) {
        return String(value ?? '')
            .replaceAll('&', '&amp;')
            .replaceAll('<', '&lt;')
            .replaceAll('>', '&gt;')
            .replaceAll('"', '&quot;')
            .replaceAll("'", '&#039;');
    }

    function attachDialogLightDismissFallback(dialogEl) {
        if (!dialogEl || ('closedBy' in (dialogEl.ownerDocument?.defaultView?.HTMLDialogElement?.prototype || {}))) {
            return;
        }
        const outside = (event) => {
            const rect = dialogEl.getBoundingClientRect();
            return event.clientX < rect.left || event.clientX > rect.right
                || event.clientY < rect.top || event.clientY > rect.bottom;
        };
        let pressedOutside = false;
        dialogEl.addEventListener('pointerdown', (event) => {
            pressedOutside = outside(event);
        });
        dialogEl.addEventListener('pointerup', (event) => {
            if (pressedOutside && outside(event) && dialogEl.open) {
                dialogEl.close('');
            }
            pressedOutside = false;
        });
    }

    function showHtmlDialog(targetDocument, options = {}) {
        return new Promise((resolve) => {
            const doc = targetDocument || document;
            const titleId = 'yt-preview-dialog-title-' + Math.random().toString(36).slice(2, 9);
            const dialog = doc.createElement('dialog');
            const useNativeModal = typeof dialog.showModal === 'function';
            let container = dialog;

            if (useNativeModal) {
                dialog.className = 'yt-preview-modal';
                dialog.setAttribute('closedby', 'any');
                dialog.setAttribute('aria-labelledby', titleId);
            } else {
                container = doc.createElement('div');
                container.style.cssText = `
                    position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;
                    padding:18px;background:rgba(0,0,0,.68);backdrop-filter:blur(4px);
                `;
            }

            const surface = doc.createElement('form');
            surface.method = 'dialog';
            if (!useNativeModal) {
                surface.setAttribute('role', 'dialog');
                surface.setAttribute('aria-modal', 'true');
                surface.setAttribute('aria-labelledby', titleId);
            }
            surface.style.cssText = `
                width:min(320px,100%);padding:18px;background:#1b1b1f;color:#f4f4f5;
                border:1px solid rgba(255,255,255,.11);border-radius:14px;
                box-shadow:0 18px 50px rgba(0,0,0,.55);font-family:Arial,sans-serif;
            `;

            const title = doc.createElement('h2');
            title.id = titleId;
            title.textContent = options.title || 'Confirm action';
            title.style.cssText = 'margin:0 0 7px;font-size:14px;font-weight:700;';

            const message = doc.createElement('p');
            message.textContent = options.message || '';
            message.style.cssText = 'margin:0 0 16px;font-size:12px;line-height:1.45;color:#aaaab0;';

            let input = null;
            if (options.input) {
                input = doc.createElement('input');
                input.type = 'text';
                input.value = options.defaultValue || '';
                input.placeholder = options.placeholder || '';
                input.setAttribute('aria-label', options.placeholder || options.title || 'Input');
                input.style.cssText = `
                    width:100%;height:36px;margin:-4px 0 16px;padding:0 10px;color:#fff;
                    background:#101012;border:1px solid rgba(255,255,255,.14);
                    border-radius:8px;box-sizing:border-box;
                `;
                input.addEventListener('keydown', (event) => {
                    if (event.key === 'Enter') {
                        event.preventDefault();
                        if (event.isComposing || event.keyCode === 229) return;
                        closeWith('confirm');
                    }
                });
            }

            const actions = doc.createElement('div');
            actions.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;';
            const cancelButton = doc.createElement('button');
            cancelButton.type = 'button';
            cancelButton.value = 'cancel';
            cancelButton.textContent = options.cancelLabel || 'Cancel';
            const confirmButton = doc.createElement('button');
            confirmButton.type = 'submit';
            confirmButton.value = 'confirm';
            confirmButton.textContent = options.confirmLabel || 'Confirm';

            [cancelButton, confirmButton].forEach(button => {
                button.style.cssText = `
                    min-width:76px;height:34px;padding:0 12px;border-radius:8px;
                    border:1px solid rgba(255,255,255,.1);cursor:pointer;font-weight:600;
                `;
            });
            cancelButton.style.background = 'rgba(255,255,255,.06)';
            cancelButton.style.color = '#ddd';
            confirmButton.style.background = options.danger ? '#b3262d' : '#e8e8eb';
            confirmButton.style.color = options.danger ? '#fff' : '#111';

            // Destructive confirmations focus the safe Cancel action; prompts focus the input.
            const initialFocusTarget = input || (options.danger ? cancelButton : confirmButton);
            initialFocusTarget.autofocus = true;

            let settled = false;
            const settle = (confirmed) => {
                if (settled) return;
                settled = true;
                if (!useNativeModal) doc.removeEventListener('keydown', handleFallbackKeydown, true);
                container.remove();
                resolve(options.input ? (confirmed ? input.value.trim() : null) : confirmed);
            };
            const closeWith = (value) => {
                if (useNativeModal && dialog.open) {
                    dialog.close(value);
                } else {
                    settle(value === 'confirm');
                }
            };
            const handleFallbackKeydown = (event) => {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    settle(false);
                }
            };

            cancelButton.addEventListener('click', () => closeWith('cancel'));
            surface.addEventListener('submit', (event) => {
                event.preventDefault();
                closeWith('confirm');
            });

            if (useNativeModal) {
                dialog.addEventListener('close', () => {
                    const value = dialog.returnValue;
                    dialog.returnValue = '';
                    settle(value === 'confirm');
                });
                attachDialogLightDismissFallback(dialog);
            } else {
                container.addEventListener('click', (event) => {
                    if (event.target === container) settle(false);
                });
                doc.addEventListener('keydown', handleFallbackKeydown, true);
            }

            surface.append(title, message);
            if (input) surface.appendChild(input);
            actions.append(cancelButton, confirmButton);
            surface.appendChild(actions);
            container.appendChild(surface);
            (doc.body || doc.documentElement).appendChild(container);
            if (useNativeModal) dialog.showModal();
            initialFocusTarget.focus();
            if (input) input.select();
        });
    }

    function showHtmlConfirm(doc, options) {
        return showHtmlDialog(doc, options);
    }

    function showHtmlPrompt(doc, options) {
        return showHtmlDialog(doc, { ...options, input: true });
    }

    function showRestorePreviewDialog(doc) {
        return new Promise((resolve) => {
            const titleId = 'yt-preview-restore-title';
            const dialog = doc.createElement('dialog');
            const useNativeModal = typeof dialog.showModal === 'function';
            let container = dialog;

            if (useNativeModal) {
                dialog.className = 'yt-preview-modal';
                dialog.setAttribute('closedby', 'any');
                dialog.setAttribute('aria-labelledby', titleId);
            } else {
                container = doc.createElement('div');
                container.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;padding:18px;background:rgba(0,0,0,.68);backdrop-filter:blur(4px);';
            }

            const surface = doc.createElement('div');
            if (!useNativeModal) {
                surface.setAttribute('role', 'dialog');
                surface.setAttribute('aria-modal', 'true');
                surface.setAttribute('aria-labelledby', titleId);
            }
            surface.style.cssText = 'width:min(350px,100%);padding:18px;background:#1b1b1f;color:#f4f4f5;border:1px solid rgba(255,255,255,.11);border-radius:14px;box-shadow:0 18px 50px rgba(0,0,0,.55);font-family:Arial,sans-serif;';
            surface.innerHTML = `
                <h2 id="${titleId}" style="margin:0 0 7px;font-size:14px;font-weight:700;">Restore Preview?</h2>
                <p style="margin:0 0 16px;font-size:12px;line-height:1.45;color:#aaaab0;">The page was reloaded while Preview was open.</p>
                <div style="display:flex;flex-direction:column;gap:8px;">
                    <button type="button" data-choice="restore">Restore Preview</button>
                    <button type="button" data-choice="never">No, don’t ask again</button>
                    <button type="button" data-choice="cancel">Cancel</button>
                </div>`;

            const buttons = surface.querySelectorAll('button');
            buttons.forEach((button) => {
                button.style.cssText = 'width:100%;min-height:36px;padding:0 12px;border:1px solid rgba(255,255,255,.1);border-radius:8px;background:rgba(255,255,255,.06);color:#ddd;cursor:pointer;font-weight:600;';
            });
            const restoreButton = surface.querySelector('[data-choice="restore"]');
            restoreButton.style.background = '#e8e8eb';
            restoreButton.style.color = '#111';
            restoreButton.autofocus = true;

            let settled = false;
            const settle = (choice) => {
                if (settled) return;
                settled = true;
                if (!useNativeModal) doc.removeEventListener('keydown', handleKeydown, true);
                container.remove();
                resolve(choice || 'cancel');
            };
            const finish = (choice) => {
                if (useNativeModal && dialog.open) {
                    dialog.close(choice);
                } else {
                    settle(choice);
                }
            };
            const handleKeydown = (event) => {
                if (event.key === 'Escape') settle('cancel');
            };
            buttons.forEach(button => button.addEventListener('click', () => finish(button.dataset.choice)));
            if (useNativeModal) {
                dialog.addEventListener('close', () => {
                    const value = dialog.returnValue;
                    dialog.returnValue = '';
                    settle(value || 'cancel');
                });
                attachDialogLightDismissFallback(dialog);
            } else {
                container.addEventListener('click', (event) => {
                    if (event.target === container) settle('cancel');
                });
                doc.addEventListener('keydown', handleKeydown, true);
            }
            container.appendChild(surface);
            (doc.body || doc.documentElement).appendChild(container);
            if (useNativeModal) dialog.showModal();
            restoreButton.focus();
        });
    }

    function setupDelayedMenuClose(container, menu, delay = 280) {
        let closeTimer = null;
        const cancelClose = () => {
            clearTimeout(closeTimer);
            closeTimer = null;
        };
        const scheduleClose = () => {
            cancelClose();
            closeTimer = setTimeout(() => menu.classList.remove('open'), delay);
        };
        container.addEventListener('mouseenter', cancelClose);
        container.addEventListener('mouseleave', scheduleClose);
        menu.addEventListener('mouseenter', cancelClose);
        menu.addEventListener('mouseleave', scheduleClose);
    }

    // ====== PLAYBACK STATE MANAGEMENT ======
    const PlaybackState = {
        // Current playback source: null | 'queue' | 'list:listId'
        activeSource: null,
        // Queue: persisted locally and shared across YouTube tabs
        queue: [],
        // Current index in queue/list
        currentIndex: 0,
        // Currently playing video ID
        currentVideoId: null,
        // Lists are loaded from storage
        lists: {},
        // Video titles cache (videoId -> title)
        videoTitles: {},
        // Reference to current PiP window
        pipWindow: null,
        // Track if a video is currently playing (any mode)
        isPlaying: false,
        // Callback to notify UI of queue/list changes
        onStateChange: null,
        persistedState: null,
        pendingWrites: 0,
        writeChain: Promise.resolve(),
        storageRevision: 0,
        storageRefresh: null,
        needsStorageRefresh: false,

        // Notify UI of state changes
        notifyChange() {
            if (this.onStateChange) {
                try {
                    this.onStateChange();
                } catch (e) {
                    console.warn('[State] onStateChange callback failed:', e);
                    this.onStateChange = null;
                }
            }
        },

        isValidVideoId(videoId) {
            return typeof videoId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(videoId);
        },

        // Initialize lists and titles from storage
        async loadLists() {
            if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local && hasValidExtensionContext()) {
                return new Promise((resolve) => {
                    try {
                        chrome.storage.local.get(YTPreviewStore.keys, (result) => {
                            this.applyStoredState(result || {});
                            resolve();
                        });
                    } catch (error) {
                        console.warn('[State] Could not load stored state:', error);
                        this.applyStoredState({});
                        resolve();
                    }
                });
            }
            this.applyStoredState({});
        },

        normalizePlayback() {
            const items = this.getActiveItems();
            if (!items.length) {
                this.currentIndex = -1;
                if (this.activeSource) this.currentVideoId = null;
                return;
            }
            this.currentIndex = Math.min(Math.max(this.currentIndex, 0), items.length - 1);
            this.currentVideoId = items[this.currentIndex];
        },

        getStoredState() {
            return {
                ytPreviewQueue: this.queue,
                ytPreviewLists: this.lists,
                ytVideoTitles: this.videoTitles,
                ytPreviewActiveSource: this.activeSource,
                ytPreviewCurrentIndex: this.currentIndex,
                ytPreviewCurrentVideoId: this.currentVideoId,
                ytPreviewStateRevision: this.storageRevision
            };
        },

        applyStoredState(input) {
            const state = YTPreviewStore.normalize(input);
            if (state.ytPreviewStateRevision < this.storageRevision) return;
            const playingId = this.currentVideoId;
            const playingSource = this.activeSource;
            const keepPlayerSelection = playingId && (this.isPlaying || (this.pipWindow && !this.pipWindow.closed));
            const listNames = lists => Object.entries(lists).map(([id, list]) => [id, list.name]);
            const menusChanged = JSON.stringify(listNames(this.lists)) !== JSON.stringify(listNames(state.ytPreviewLists));
            this.queue = state.ytPreviewQueue;
            this.lists = state.ytPreviewLists;
            this.videoTitles = state.ytVideoTitles;
            this.activeSource = state.ytPreviewActiveSource;
            this.currentIndex = state.ytPreviewCurrentIndex;
            this.currentVideoId = state.ytPreviewCurrentVideoId;
            this.storageRevision = state.ytPreviewStateRevision;
            if (keepPlayerSelection) {
                this.activeSource = playingSource;
                this.currentVideoId = playingId;
                this.currentIndex = this.getActiveItems().indexOf(playingId);
                // A remotely removed video can finish as a standalone preview.
                if (this.currentIndex < 0) this.activeSource = null;
            }
            // Remote resume metadata must not become a new local selection
            // change just because this tab later saves a title or list edit.
            this.persistedState = YTPreviewStore.clone(this.getStoredState());
            this.notifyChange();
            if (menusChanged) refreshAllDropdowns();
        },

        refreshStoredState() {
            this.needsStorageRefresh = true;
            if (this.pendingWrites || this.storageRefresh) return this.storageRefresh || Promise.resolve();
            this.storageRefresh = (async () => {
                while (this.needsStorageRefresh && !this.pendingWrites) {
                    this.needsStorageRefresh = false;
                    const state = await chrome.storage.local.get(YTPreviewStore.keys);
                    if (this.pendingWrites) {
                        this.needsStorageRefresh = true;
                        break;
                    }
                    this.applyStoredState(state);
                }
            })().catch(error => {
                this.needsStorageRefresh = false;
                console.warn('[State] Could not refresh stored state:', error);
            }).finally(() => {
                this.storageRefresh = null;
                if (this.needsStorageRefresh && !this.pendingWrites) return this.refreshStoredState();
            });
            return this.storageRefresh;
        },

        savePlayback() {
            if (!hasValidExtensionContext()) return Promise.resolve();
            if (!this.persistedState) {
                showNotification('Preview is loading. Please try again in a moment.');
                return Promise.resolve();
            }
            const snapshot = YTPreviewStore.clone(this.getStoredState());
            const patch = YTPreviewStore.createPatch(this.persistedState, snapshot);
            if (!YTPreviewStore.hasChanges(patch)) return this.writeChain;
            this.persistedState = snapshot;
            this.pendingWrites++;
            this.writeChain = this.writeChain.then(async () => {
                const response = await sendRuntimeMessageSafely({ action: 'applyPreviewPatch', patch });
                if (!response?.success) throw new Error(response?.error || 'Extension connection unavailable');
                return response.state;
            }).catch(async (error) => {
                console.warn('[State] Could not persist changes:', error);
                showNotification('Could not save changes. Please reload YouTube and try again.');
                try {
                    return await chrome.storage.local.get(YTPreviewStore.keys);
                } catch (_) {
                    return null;
                }
            }).then(async state => {
                this.pendingWrites--;
                if (!this.pendingWrites) {
                    if (state) this.applyStoredState(state);
                    // Read a coherent snapshot instead of merging partial deltas
                    // that may arrive before or after a worker response.
                    await this.refreshStoredState();
                }
            });
            return this.writeChain;
        },

        commitPlayback() {
            this.savePlayback().catch(error => console.warn('[State] Could not persist playback:', error));
            this.notifyChange();
        },

        // Save lists to storage
        async saveLists() {
            await this.savePlayback();
        },

        // Save video title
        async saveVideoTitle(videoId, title) {
            if (!this.isValidVideoId(videoId) || typeof title !== 'string' || !title) return;
            if (this.videoTitles[videoId] === title) return;
            this.videoTitles[videoId] = title;
            await this.savePlayback();
        },

        // Save multiple video titles in a single write
        async saveVideoTitles(entries) {
            if (!entries || typeof entries !== 'object') return;
            let changed = false;
            for (const [videoId, title] of Object.entries(entries)) {
                if (this.isValidVideoId(videoId) && typeof title === 'string' && title && this.videoTitles[videoId] !== title) {
                    this.videoTitles[videoId] = title;
                    changed = true;
                }
            }
            if (changed) await this.savePlayback();
        },

        // Get video title
        getVideoTitle(videoId) {
            return this.videoTitles[videoId] || null;
        },

        // Create a new list
        async createList(name) {
            const id = 'list_' + crypto.randomUUID();
            this.lists[id] = { name, items: [] };
            await this.saveLists();
            return id;
        },

        // Create a new list pre-populated with videos and titles in a single atomic write
        async createListWithVideos(name, videos = []) {
            const id = 'list_' + crypto.randomUUID();
            const items = [];
            const seen = new Set();
            for (const video of videos) {
                if (this.isValidVideoId(video?.videoId) && !seen.has(video.videoId)) {
                    seen.add(video.videoId);
                    items.push(video.videoId);
                }
                if (this.isValidVideoId(video?.videoId) && typeof video.title === 'string' && video.title) {
                    this.videoTitles[video.videoId] = video.title;
                }
            }
            this.lists[id] = { name, items };
            await this.saveLists();
            this.notifyChange();
            return { id, added: items.length };
        },

        // Rename a list
        async renameList(listId, newName) {
            if (!this.lists[listId]) {
                console.warn('[List] List not found:', listId);
                return false;
            }
            this.lists[listId].name = newName;
            await this.saveLists();
            console.log('[List] Renamed:', listId, 'to', newName);
            this.notifyChange();
            return true;
        },

        // Delete a list
        async deleteList(listId) {
            if (!this.lists[listId]) {
                console.warn('[List] List not found:', listId);
                return false;
            }
            // If this list is active, switch to queue
            if (this.activeSource === `list:${listId}`) {
                this.activeSource = 'queue';
                this.currentIndex = this.queue.length > 0 ? 0 : -1;
                this.currentVideoId = this.queue[this.currentIndex] || null;
            }
            delete this.lists[listId];
            await this.saveLists();
            console.log('[List] Deleted:', listId);
            this.commitPlayback();
            return true;
        },

        // Get active items array
        getActiveItems() {
            if (this.activeSource === 'queue') {
                return this.queue;
            } else if (this.activeSource && this.activeSource.startsWith('list:')) {
                const listId = this.activeSource.replace('list:', '');
                return this.lists[listId]?.items || [];
            }
            return [];
        },

        // Get active source name
        getActiveSourceName() {
            if (this.activeSource === 'queue') return 'Queue';
            if (this.activeSource && this.activeSource.startsWith('list:')) {
                const listId = this.activeSource.replace('list:', '');
                return this.lists[listId]?.name || 'List';
            }
            return 'Preview';
        },

        // Preview action: clear source, play single item
        preview(videoId) {
            this.activeSource = null;
            this.queue = [];
            this.currentIndex = 0;
            this.currentVideoId = videoId;
            this.commitPlayback();
        },

        // Queue insert: insert after current
        useQueue() {
            if (this.activeSource === 'queue') return;
            this.activeSource = 'queue';
            if (this.currentVideoId && !this.queue.includes(this.currentVideoId)) {
                this.queue.push(this.currentVideoId);
            }
            this.currentIndex = this.currentVideoId ? this.queue.indexOf(this.currentVideoId) : -1;
        },

        queueInsert(videoId) {
            if (!this.isValidVideoId(videoId)) return;
            this.useQueue();
            const currentId = this.currentVideoId;
            // Inserting the playing video "next" must not move its playhead.
            if (videoId === currentId && this.queue.includes(videoId)) {
                this.commitPlayback();
                return;
            }
            // Remove duplicate if exists
            const existingIdx = this.queue.indexOf(videoId);
            if (existingIdx !== -1) {
                this.queue.splice(existingIdx, 1);
                if (existingIdx <= this.currentIndex) {
                    this.currentIndex--;
                }
            }
            // Insert after current position (or at start if nothing playing)
            const insertPos = Math.max(0, this.currentIndex + 1);
            this.queue.splice(insertPos, 0, videoId);
            // If nothing was playing, set index to new item
            if (this.currentIndex < 0) {
                this.currentIndex = 0;
            }
            this.currentIndex = currentId && this.queue.includes(currentId)
                ? this.queue.indexOf(currentId) : this.currentIndex;
            this.currentVideoId = this.queue[this.currentIndex] || null;
            console.log('[Queue] Insert:', videoId, 'Queue:', this.queue, 'Index:', this.currentIndex);
            this.commitPlayback();
        },

        // Queue append: add to end
        queueAppendMany(videos) {
            this.useQueue();
            const seen = new Set(this.queue);
            let added = 0;
            for (const video of videos) {
                if (!this.isValidVideoId(video?.videoId)) continue;
                if (!seen.has(video.videoId)) { seen.add(video.videoId); this.queue.push(video.videoId); added++; }
                if (video.title) this.videoTitles[video.videoId] = video.title;
            }
            this.normalizePlayback();
            this.commitPlayback();
            return added;
        },

        queueAppend(videoId) {
            if (!this.isValidVideoId(videoId)) return;
            this.useQueue();
            const currentId = this.currentVideoId;
            // Remove duplicate if exists
            const existingIdx = this.queue.indexOf(videoId);
            if (existingIdx !== -1) {
                this.queue.splice(existingIdx, 1);
                if (existingIdx <= this.currentIndex) {
                    this.currentIndex--;
                }
            }
            this.queue.push(videoId);
            // If nothing was playing, set index to first item
            if (this.currentIndex < 0) {
                this.currentIndex = 0;
            }
            this.currentIndex = currentId && this.queue.includes(currentId)
                ? this.queue.indexOf(currentId) : this.currentIndex;
            this.currentVideoId = this.queue[this.currentIndex] || null;
            console.log('[Queue] Append:', videoId, 'Queue:', this.queue, 'Index:', this.currentIndex);
            this.commitPlayback();
        },

        clearQueue() {
            if (!this.queue.length) return false;
            this.queue = [];
            if (this.activeSource === 'queue') {
                this.currentIndex = -1;
                this.currentVideoId = null;
            }
            this.commitPlayback();
            return true;
        },

        // List insert: insert after current in specified list
        // Does NOT change active source - just adds to the list
        async listInsert(listId, videoId) {
            if (!this.isValidVideoId(videoId)) return;
            if (!this.lists[listId]) {
                console.warn('[List] List not found:', listId);
                return;
            }

            // Remove duplicate if exists
            const items = this.lists[listId].items;
            const currentId = this.currentVideoId;
            if (this.activeSource === `list:${listId}` && videoId === currentId && items.includes(videoId)) return;
            const existingIdx = items.indexOf(videoId);
            if (existingIdx !== -1) {
                items.splice(existingIdx, 1);
                if (this.activeSource === `list:${listId}` && existingIdx <= this.currentIndex) {
                    this.currentIndex--;
                }
            }

            // If this list is the active source, insert after current position
            if (this.activeSource === `list:${listId}`) {
                const insertPos = Math.max(0, this.currentIndex + 1);
                items.splice(insertPos, 0, videoId);
            } else {
                // Otherwise just add to end (since there's no "current position" in inactive list)
                items.push(videoId);
            }

            if (this.activeSource === `list:${listId}`) {
                this.currentIndex = currentId ? items.indexOf(currentId) : 0;
                this.normalizePlayback();
            }
            await this.saveLists();
            console.log('[List] Insert:', videoId, 'to list:', listId, 'Items:', this.lists[listId].items);
            if (this.activeSource === `list:${listId}`) this.commitPlayback();
            else this.notifyChange();
        },

        // List append: add to end of specified list
        // Does NOT change active source - just adds to the list
        async listAppend(listId, videoId) {
            if (!this.isValidVideoId(videoId)) return;
            if (!this.lists[listId]) {
                console.warn('[List] List not found:', listId);
                return;
            }

            // Remove duplicate if exists
            const items = this.lists[listId].items;
            const currentId = this.currentVideoId;
            const existingIdx = items.indexOf(videoId);
            if (existingIdx !== -1) {
                items.splice(existingIdx, 1);
                if (this.activeSource === `list:${listId}` && existingIdx <= this.currentIndex) {
                    this.currentIndex--;
                }
            }

            items.push(videoId);
            if (this.activeSource === `list:${listId}`) {
                this.currentIndex = currentId ? items.indexOf(currentId) : 0;
                this.normalizePlayback();
            }
            await this.saveLists();
            console.log('[List] Append:', videoId, 'to list:', listId, 'Items:', this.lists[listId].items);
            if (this.activeSource === `list:${listId}`) this.commitPlayback();
            else this.notifyChange();
        },

        // Append many videos to a list in a single atomic write
        async listAppendMany(listId, videos = []) {
            if (!this.lists[listId]) {
                console.warn('[List] List not found:', listId);
                return 0;
            }
            const items = this.lists[listId].items;
            const seen = new Set(items);
            let added = 0;
            for (const video of videos) {
                if (!this.isValidVideoId(video?.videoId)) continue;
                if (!seen.has(video.videoId)) {
                    seen.add(video.videoId);
                    items.push(video.videoId);
                    added++;
                }
                if (video.title) this.videoTitles[video.videoId] = video.title;
            }
            if (this.activeSource === `list:${listId}`) {
                this.normalizePlayback();
            }
            await this.saveLists();
            this.notifyChange();
            return added;
        },

        // Navigation (respects repeatMode and shuffleMode from outer scope)
        hasNext() {
            const items = this.getActiveItems();
            if (items.length === 0) return false;
            // With repeat, there's always a next (loops back)
            if (typeof repeatMode !== 'undefined' && repeatMode) return true;
            if (shuffleMode && items.length > 1) return true;
            return this.currentIndex < items.length - 1;
        },

        hasPrevious() {
            const items = this.getActiveItems();
            if (items.length === 0) return false;
            // With repeat, there's always a previous (loops back)
            if (typeof repeatMode !== 'undefined' && repeatMode) return true;
            if (shuffleMode && items.length > 1) return true;
            return this.currentIndex > 0;
        },

        next() {
            const items = this.getActiveItems();
            if (items.length === 0) return null;

            // Shuffle mode: pick random video (different from current if possible)
            if (typeof shuffleMode !== 'undefined' && shuffleMode && items.length > 1) {
                let randomIndex;
                do {
                    randomIndex = Math.floor(Math.random() * items.length);
                } while (randomIndex === this.currentIndex && items.length > 1);
                this.currentIndex = randomIndex;
                this.currentVideoId = items[this.currentIndex];
                this.commitPlayback();
                return this.currentVideoId;
            }

            // Normal next
            if (this.currentIndex < items.length - 1) {
                this.currentIndex++;
                this.currentVideoId = items[this.currentIndex];
                this.commitPlayback();
                return this.currentVideoId;
            }

            // Repeat mode: loop back to start
            if (typeof repeatMode !== 'undefined' && repeatMode && items.length > 0) {
                this.currentIndex = 0;
                this.currentVideoId = items[0];
                this.commitPlayback();
                return this.currentVideoId;
            }

            return null;
        },

        previous() {
            const items = this.getActiveItems();
            if (items.length === 0) return null;

            // Shuffle mode: pick random video
            if (typeof shuffleMode !== 'undefined' && shuffleMode && items.length > 1) {
                let randomIndex;
                do {
                    randomIndex = Math.floor(Math.random() * items.length);
                } while (randomIndex === this.currentIndex && items.length > 1);
                this.currentIndex = randomIndex;
                this.currentVideoId = items[this.currentIndex];
                this.commitPlayback();
                return this.currentVideoId;
            }

            // Normal previous
            if (this.currentIndex > 0) {
                this.currentIndex--;
                this.currentVideoId = items[this.currentIndex];
                this.commitPlayback();
                return this.currentVideoId;
            }

            // Repeat mode: loop to end
            if (typeof repeatMode !== 'undefined' && repeatMode && items.length > 0) {
                this.currentIndex = items.length - 1;
                this.currentVideoId = items[this.currentIndex];
                this.commitPlayback();
                return this.currentVideoId;
            }

            return null;
        },

        // Switch source
        switchSource(source) {
            this.activeSource = source;
            const items = this.getActiveItems();
            this.currentIndex = items.length > 0 ? 0 : -1;
            this.currentVideoId = items[0] || null;
            console.log('[Source] Switched to:', source, 'Items:', items.length);
            this.commitPlayback();
        },

        async reorderActiveItem(fromIndex, toIndex) {
            const items = this.getActiveItems();
            if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0
                || fromIndex >= items.length || toIndex >= items.length) return false;

            const currentId = this.currentVideoId;
            const [movedItem] = items.splice(fromIndex, 1);
            items.splice(toIndex, 0, movedItem);
            this.currentIndex = currentId ? items.indexOf(currentId) : -1;

            if (this.activeSource?.startsWith('list:')) await this.saveLists();
            this.commitPlayback();
            return true;
        },

        async sortActiveItems(mode) {
            const items = this.getActiveItems();
            if (items.length < 2 || !['title-asc', 'title-desc'].includes(mode)) return false;

            const currentId = this.currentVideoId;
            const direction = mode === 'title-desc' ? -1 : 1;
            items.sort((a, b) => {
                const titleA = this.getVideoTitle(a) || a;
                const titleB = this.getVideoTitle(b) || b;
                return titleA.localeCompare(titleB, undefined, { sensitivity: 'base' }) * direction;
            });
            this.currentIndex = currentId ? items.indexOf(currentId) : -1;

            if (this.activeSource?.startsWith('list:')) await this.saveLists();
            this.commitPlayback();
            return true;
        },

        async clearActiveItems() {
            const items = this.getActiveItems();
            if (!items.length) return false;
            items.splice(0, items.length);
            this.currentIndex = -1;
            this.currentVideoId = null;
            if (this.activeSource?.startsWith('list:')) await this.saveLists();
            this.commitPlayback();
            return true;
        },

        // Get position info
        getPositionInfo() {
            const items = this.getActiveItems();
            if (!this.activeSource || items.length === 0) return null;
            return `${this.currentIndex + 1}/${items.length}`;
        }
    };

    // Load lists on init
    const playbackReady = PlaybackState.loadLists().then(() => {
        processThumbnails();
        refreshAllDropdowns();
        injectPlaylistPanelButtons();
    });

    // --- Load Settings ---
    let currentStrategy = 'pip'; // Default
    const DEFAULT_PROXY_URL = 'https://daltoncabrera.github.io/youtube-video-preview';
    let iframeProxyUrl = DEFAULT_PROXY_URL;
    let defSize = 'medium';
    let defPos = 'bottom-right';
    let btnPos = 'top-left'; // Button Default
    let repeatMode = false;
    let shuffleMode = false;
    let pipRestoreUnloadHandler = null;

    function loadSettings() {
        return new Promise((resolve) => {
            if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local && hasValidExtensionContext()) {
                try {
                    chrome.storage.local.get(['strategy', 'proxyUrl', 'defSize', 'defPos', 'btnPos', 'repeatMode', 'shuffleMode'], (result = {}) => {
                        if (result.strategy) currentStrategy = result.strategy;
                        if (result.proxyUrl) iframeProxyUrl = result.proxyUrl;
                        if (result.defSize) defSize = result.defSize;
                        if (result.defPos) defPos = result.defPos;
                        if (result.btnPos && result.btnPos !== btnPos) {
                            btnPos = result.btnPos;
                            updateAllButtonPositions();
                        }
                        repeatMode = result.repeatMode === true;
                        shuffleMode = result.shuffleMode === true;
                        resolve();
                    });
                } catch (error) {
                    console.warn('[Settings] Could not load settings:', error);
                    resolve();
                }
            } else {
                console.warn("[Warning] chrome.storage.local not available. Using default settings.");
                resolve();
            }
        });
    }
    const settingsReady = loadSettings();

    async function offerPiPRestore() {
        try {
            const [preference, response] = await Promise.all([
                chrome.storage.local.get('restorePreviewPromptDisabled'),
                sendRuntimeMessageSafely({ action: 'takePiPRestore' })
            ]);
            const state = response?.state;
            const isRecent = state?.timestamp && Date.now() - state.timestamp < 120000;
            if (preference.restorePreviewPromptDisabled || !isRecent || !state.videoId) return;

            const choice = await showRestorePreviewDialog(document);
            if (choice === 'never') {
                await saveLocalStateSafely({ restorePreviewPromptDisabled: true });
                return;
            }
            if (choice !== 'restore') return;

            PlaybackState.activeSource = state.source || 'queue';
            const items = PlaybackState.getActiveItems();
            let restoredIndex = items[state.index] === state.videoId
                ? state.index
                : items.indexOf(state.videoId);
            if (restoredIndex === -1) {
                PlaybackState.activeSource = 'queue';
                PlaybackState.queue.push(state.videoId);
                restoredIndex = PlaybackState.queue.length - 1;
            }
            PlaybackState.currentIndex = restoredIndex;
            PlaybackState.currentVideoId = state.videoId;
            PlaybackState.commitPlayback();
            openPiPWindow(state.videoId);
        } catch (error) {
            console.warn('[YouTube Preview] Could not offer PiP restore:', error);
        }
    }

    playbackReady.then(offerPiPRestore);

    // Listen for changes
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
        chrome.storage.onChanged.addListener((changes, namespace) => {
            if (namespace === 'local') {
                if (changes.strategy) currentStrategy = changes.strategy.newValue;
                if (changes.proxyUrl) iframeProxyUrl = changes.proxyUrl.newValue || DEFAULT_PROXY_URL;
                if (changes.defSize) defSize = changes.defSize.newValue;
                if (changes.defPos) defPos = changes.defPos.newValue;
                if (changes.btnPos) {
                    btnPos = changes.btnPos.newValue;
                    updateAllButtonPositions();
                }
                if (changes.repeatMode !== undefined) {
                    repeatMode = changes.repeatMode.newValue === true;
                    PlaybackState.notifyChange();
                }
                if (changes.shuffleMode !== undefined) {
                    shuffleMode = changes.shuffleMode.newValue === true;
                    PlaybackState.notifyChange();
                }
                if (YTPreviewStore.keys.some(key => changes[key])) {
                    PlaybackState.refreshStoredState();
                }

                // Apply Live Updates to Active Overlay
                const overlay = document.querySelector('.yt-preview-embed-overlay');
                if (overlay && (changes.defSize || changes.defPos)) {
                    // Determine values to use (newly updated globals)
                    const size = getInitialSize(defSize);
                    const pos = getInitialPosition(defPos, size.width, size.height);

                    Object.assign(overlay.style, {
                        width: size.width + 'px',
                        height: (size.height + 76) + 'px',
                        ...pos
                    });
                }
            }
        });
    }

    function updateAllButtonPositions() {
        const positionClasses = ['top-left', 'top-right', 'center', 'bottom-left', 'bottom-right'];
        // Update wrapper-based buttons
        const wrappers = document.querySelectorAll(`.${PREVIEW_WRAPPER_CLASS}`);
        wrappers.forEach(wrapper => {
            wrapper.classList.remove(...positionClasses);
            wrapper.classList.add(btnPos);
            if (!wrapper.classList.contains('floating')) {
                adjustWrapperPosition(wrapper, wrapper.parentElement);
            }
        });

        // Legacy: update old-style buttons
        const buttons = document.querySelectorAll(`.${PREVIEW_BTN_CLASS}`);
        buttons.forEach(btn => {
            btn.classList.remove(...positionClasses);
            btn.classList.add(btnPos);
            adjustButtonPosition(btn, btn.parentElement);
        });
    }

    // --- Observer Logic ---
    // We need aggressive observation because YouTube native preview replaces DOM elements on hover.
    let thumbnailScanTimer = null;
    const scheduleThumbnailScan = () => {
        if (thumbnailScanTimer) return;
        thumbnailScanTimer = setTimeout(() => {
            thumbnailScanTimer = null;
            processThumbnails();
        }, 250);
    };

    const isExtensionNode = (node) => node?.nodeType === 1 && (
        node.classList?.contains(PREVIEW_WRAPPER_CLASS)
        || node.classList?.contains('yt-preview-toast')
        || node.classList?.contains('yt-preview-embed-overlay')
        || node.classList?.contains('yt-preview-import-btns')
        || node.classList?.contains('yt-preview-modal')
        || node.classList?.contains('embed-item-options-menu')
    );

    const observer = new MutationObserver((mutations) => {
        // Determine if relevant non-extension nodes were added/removed
        let shouldProcess = false;
        for (const mutation of mutations) {
            if (mutation.type !== 'childList') continue;
            const hasRelevantNode = [...mutation.addedNodes, ...mutation.removedNodes]
                .some(node => node.nodeType === 1 && !isExtensionNode(node));
            if (hasRelevantNode) {
                shouldProcess = true;
                break;
            }
        }
        if (shouldProcess) {
            scheduleThumbnailScan();
        }
    });

    observer.observe(document.body, {
        childList: true,
        subtree: true
    });

    window.addEventListener('resize', () => restoreFloatingPreviewControls(), { signal: pageBindings.signal });
    window.addEventListener('yt-navigate-finish', () => {
        restoreFloatingPreviewControls();
        scheduleThumbnailScan();
        injectPlaylistPanelButtons();
    }, { signal: pageBindings.signal });

    function restoreFloatingPreviewControls(exceptHost = null) {
        document.querySelectorAll(`.${PREVIEW_WRAPPER_CLASS}.floating`).forEach((wrapper) => {
            if (exceptHost && wrapper._previewHost === exceptHost) return;
            wrapper._restoreFloatingPreview?.();
        });
    }

    // JUST-IN-TIME injection and portal activation. pointerover runs before a
    // possible pointerdown/click, so moving the control cannot cancel the
    // user's first click.
    document.body.addEventListener('pointerover', (e) => {
        if (!e.target || !e.target.closest) return;
        if (e.target.closest(DESCRIPTION_SELECTOR)) return;
        // YouTube's hover player can cover the image before the pointer enters
        // it. Use the underlying card's control rather than creating a copy.
        const hoverPlayer = e.target.closest('ytd-video-preview');
        const thumbnail = hoverPlayer
            ? document.elementsFromPoint(e.clientX, e.clientY).find(element =>
                !hoverPlayer.contains(element) && element.matches(THUMBNAIL_SELECTOR))
            : e.target.closest(THUMBNAIL_SELECTOR) || e.target.closest('ytd-reel-item-renderer');
        const activeFloatingControl = e.target.closest(`.${PREVIEW_WRAPPER_CLASS}.floating`);

        if (thumbnail) {
            let anchor = thumbnail.closest(PREVIEW_VIDEO_LINK_SELECTOR)
                || thumbnail.querySelector(PREVIEW_VIDEO_LINK_SELECTOR);
            if (!anchor && thumbnail.parentElement) {
                anchor = thumbnail.parentElement.querySelector(PREVIEW_VIDEO_LINK_SELECTOR);
            }

            if (anchor) {
                const card = thumbnail.closest(CARD_SELECTOR);
                const previewHost = card?.querySelector(THUMBNAIL_SELECTOR) || thumbnail;
                restoreFloatingPreviewControls(previewHost);
                createPreviewButton(previewHost, anchor.getAttribute('href'));
                previewWrappersByHost.get(previewHost)?._floatAboveYouTube?.(e);
            }
        } else if (activeFloatingControl) {
            restoreFloatingPreviewControls(activeFloatingControl._previewHost);
        }
    }, { capture: true, signal: pageBindings.signal }); // Capture phase

    // YouTube hides decorative thumbnails from assistive technology. Place
    // the control after the accessible title in those cards' tab order.
    function accessibleCardTitle(thumbnail) {
        const card = thumbnail.closest(LOCKUP_SELECTOR);
        if (!card || card.closest('[aria-hidden="true"]')) return null;
        const title = card.querySelector('h3 a[href]');
        return title && !title.closest('[aria-hidden="true"]') ? title : null;
    }

    document.body.addEventListener('focusin', event => {
        const title = event.target.closest?.('h3 a[href]');
        const thumbnail = title?.closest(LOCKUP_SELECTOR)?.querySelector(THUMBNAIL_SELECTOR);
        if (thumbnail && title === accessibleCardTitle(thumbnail)) {
            createPreviewButton(thumbnail, title.getAttribute('href'));
        }
    }, { signal: pageBindings.signal });

    // On older Chromium versions use the focused card's viewport coordinates
    // for the same keyboard control. Pointer hover uses the floating layer.
    if (typeof CSS !== 'undefined' && !CSS.supports('anchor-scope', '--yt-preview-thumbnail')) {
        let frame = 0;
        let lastCard, lastBounds;
        const updateKeyboardAnchor = () => {
            frame = 0;
            if (pageBindings.signal.aborted) return;
            const card = document.activeElement?.closest(LOCKUP_SELECTOR);
            const thumbnail = card?.querySelector('.yt-preview-thumbnail-anchor');
            if (!thumbnail) {
                lastCard = null;
                return;
            }
            const rect = thumbnail.getBoundingClientRect();
            const right = document.documentElement.clientWidth - rect.right;
            const bottom = document.documentElement.clientHeight - rect.bottom;
            const bounds = [rect.left, rect.top, right, bottom, rect.width];
            if (card !== lastCard || bounds.some((n, i) => n !== lastBounds[i])) {
                card.style.setProperty('--yt-preview-image-top', `${rect.top}px`);
                card.style.setProperty('--yt-preview-image-left', `${rect.left}px`);
                card.style.setProperty('--yt-preview-image-right', `${right}px`);
                card.style.setProperty('--yt-preview-image-bottom', `${bottom}px`);
                card.style.setProperty('--yt-preview-image-center', `${rect.left + rect.width / 2}px`);
                lastCard = card;
                lastBounds = bounds;
            }
            // Follow layout shifts as well as scrolling while the card has focus.
            frame = requestAnimationFrame(updateKeyboardAnchor);
        };
        document.body.addEventListener('focusin', () => {
            if (!frame) updateKeyboardAnchor();
        }, { signal: pageBindings.signal });
    }

    // Periodic cleanup/check
    const thumbnailTimer = setInterval(processThumbnails, 5000);

    // Check for playlist panel on watch pages
    const playlistPanelTimer = setInterval(injectPlaylistPanelButtons, 4000);

    window.addEventListener('yt-preview-reconnect', event => {
        if (hasValidExtensionContext()) return;
        event.preventDefault();
        pageBindings.abort();
        observer.disconnect();
        clearTimeout(thumbnailScanTimer);
        clearInterval(thumbnailTimer);
        clearInterval(playlistPanelTimer);
        stopMiniPlayerWatcher();
        thumbnailBatchId++;
        document.querySelectorAll('.yt-preview-wrapper').forEach(wrapper => {
            if (!wrapper._previewHost) return;
            wrapper._previewPointerActive = false;
            if (wrapper.classList.contains('floating')) wrapper._restoreFloatingPreview();
            wrapper.remove();
        });
        document.querySelectorAll('.yt-preview-import-btns').forEach(element => element.remove());
    }, { signal: pageBindings.signal });

    let thumbnailBatchId = 0;

    function processThumbnails() {
        if (!PlaybackState.persistedState) return;
        const links = document.querySelectorAll(PREVIEW_VIDEO_LINK_SELECTOR);
        const candidates = [];
        const seenTargets = new Set();

        links.forEach((anchor) => {
            if (anchor.closest(DESCRIPTION_SELECTOR) || anchor.closest('ytd-video-preview')) return;
            const hasImg = anchor.querySelector('img') || anchor.querySelector('yt-image');
            // Shorts renderers are different, sometimes ytd-rich-grid-slim-media or ytd-reel-item-renderer
            const parentThumbnail = anchor.closest('ytd-thumbnail')
                || anchor.closest('yt-thumbnail-view-model')
                || anchor.closest('#thumbnail')
                || anchor.closest('a.yt-lockup-view-model__content-image')
                || anchor.closest('ytd-reel-item-renderer')
                || anchor.closest('ytd-rich-grid-slim-media')
                || anchor.querySelector('ytd-thumbnail, yt-thumbnail-view-model, #thumbnail');

            if (!hasImg && !parentThumbnail) return;

            const target = parentThumbnail || anchor;
            if (seenTargets.has(target)) return;
            if (target.closest('[aria-hidden="true"]') && !accessibleCardTitle(target)) return;
            seenTargets.add(target);

            candidates.push([target, anchor.getAttribute("href")]);
        });

        const BATCH_SIZE = 24;
        if (candidates.length <= BATCH_SIZE) {
            for (const [target, href] of candidates) createPreviewButton(target, href);
            return;
        }

        const currentBatch = ++thumbnailBatchId;
        let offset = 0;
        const processBatch = () => {
            if (currentBatch !== thumbnailBatchId) return;
            const end = Math.min(offset + BATCH_SIZE, candidates.length);
            for (let i = offset; i < end; i++) {
                const [target, href] = candidates[i];
                if (target.isConnected) createPreviewButton(target, href);
            }
            offset = end;
            if (offset < candidates.length) {
                requestAnimationFrame(processBatch);
            }
        };
        requestAnimationFrame(processBatch);
    }

    function getPreviewTarget(host, fallbackUrl) {
        const anchor = host.matches(PREVIEW_VIDEO_LINK_SELECTOR) ? host
            : host.closest(PREVIEW_VIDEO_LINK_SELECTOR) || host.querySelector(PREVIEW_VIDEO_LINK_SELECTOR);
        const rawUrl = anchor?.getAttribute('href') || fallbackUrl;
        if (!rawUrl) return { url: '', videoId: '', playlistId: '' };
        try {
            const url = new URL(rawUrl, 'https://www.youtube.com');
            const id = extractVideoId(url.href);
            return { url: url.href, videoId: /^[\w-]{11}$/.test(id || '') ? id : '',
                playlistId: url.searchParams.get('list') || '' };
        } catch (_) {
            return { url: '', videoId: '', playlistId: '' };
        }
    }

    // --- Button Injection (with Dropdown) ---
    function createPreviewButton(targetContainer, videoUrl) {
        if (!PlaybackState.persistedState || targetContainer.closest(DESCRIPTION_SELECTOR)) return;
        // Determine the most stable parent to inject into.
        const card = targetContainer.closest(CARD_SELECTOR);

        const container = card || targetContainer;
        // Keep the control in the thumbnail's own stacking context. YouTube adds
        // hover overlays inside the thumbnail that can otherwise sit above a
        // button appended to the outer card.
        // Playlist renderers can expose multiple video links that previously
        // resolved to different hosts and produced two Preview controls.
        const buttonHost = card?.querySelector(THUMBNAIL_SELECTOR) || targetContainer;
        const hiddenThumbnail = buttonHost.closest('[aria-hidden="true"]');
        const titleAnchor = hiddenThumbnail && accessibleCardTitle(buttonHost);
        if (hiddenThumbnail && !titleAnchor) return;
        const target = getPreviewTarget(buttonHost, videoUrl);
        const videoId = target.videoId;
        if (!videoId && !target.playlistId) return;

        // Check if wrapper already exists, including when it is temporarily
        // portaled to document.body to escape YouTube's stacking contexts.
        const wrappersInCard = card
            ? Array.from(card.querySelectorAll(`.${PREVIEW_WRAPPER_CLASS}`))
            : [];
        let wrapper = previewWrappersByHost.get(buttonHost)
            || wrappersInCard.find(candidate => candidate._previewHost === buttonHost);
        wrappersInCard.forEach(candidate => {
            if (candidate !== wrapper) candidate.remove();
        });

        if (wrapper) {
            // Keep the existing pointer handlers when YouTube replaces just
            // the title. Reattach its control in the new title's tab order.
            if (titleAnchor && !wrapper.classList.contains('floating')
                && titleAnchor.nextElementSibling !== wrapper) titleAnchor.after(wrapper);
            else if (!wrapper.isConnected) buttonHost.appendChild(wrapper);
            // Use the primary thumbnail link, not a secondary playlist link.
            if (wrapper.dataset.previewUrl !== target.url) {
                const previousPlaylistId = wrapper.dataset.playlistId || '';
                wrapper.dataset.previewUrl = target.url;
                wrapper.dataset.playlistId = target.playlistId;
                wrapper.dataset.videoId = videoId;
                wrapper.dataset.videoTitle = videoId ? extractVideoTitle(container) || '' : '';
                if (previousPlaylistId !== target.playlistId && !wrapper._previewPointerActive) {
                    const existingDropdown = wrapper.querySelector('.yt-preview-dropdown');
                    if (existingDropdown) {
                        existingDropdown.innerHTML = buildDropdownHTML(target.playlistId);
                        setupDropdownEvents(wrapper, existingDropdown);
                    }
                }
            }
            if (buttonHost.matches(':hover') && wrapper._floatAboveYouTube) {
                wrapper._floatAboveYouTube();
            }
            return;
        }

        // Extract video title from the container
        const videoTitle = extractVideoTitle(container);

        // Create wrapper element
        wrapper = document.createElement("div");
        wrapper.className = `${PREVIEW_WRAPPER_CLASS} ${btnPos}`;
        wrapper.dataset.videoId = videoId;
        wrapper.dataset.videoTitle = videoId ? videoTitle || '' : '';
        wrapper.dataset.previewUrl = target.url;
        wrapper.dataset.playlistId = target.playlistId;
        wrapper._previewContainer = container;
        wrapper._refreshPreviewDropdown = refreshAllDropdowns;

        // Create main button
        const mainBtn = document.createElement("button");
        mainBtn.type = 'button';
        mainBtn.className = "yt-preview-btn-main";
        mainBtn.innerHTML = 'Preview <span class="arrow">▼</span>';

        // Create dropdown
        const dropdown = document.createElement("div");
        dropdown.className = "yt-preview-dropdown";
        dropdown.innerHTML = buildDropdownHTML(target.playlistId);

        wrapper.appendChild(mainBtn);
        wrapper.appendChild(dropdown);

        // Style adjustments
        const style = window.getComputedStyle(buttonHost);
        if (style.position === 'static') {
            buttonHost.style.position = 'relative';
        }
        buttonHost.style.isolation = 'isolate';

        // Event handlers
        setupDropdownEvents(wrapper, dropdown);
        mainBtn.addEventListener('pointerdown', (event) => {
            event.preventDefault();
            event.stopPropagation();
        });
        mainBtn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            dropdown._handlePreviewClick?.(event, dropdown.querySelector('[data-action="preview-now"]'));
        });
        mainBtn.addEventListener('pointerenter', () => {
            dropdown.style.removeProperty('display');
        });
        mainBtn.addEventListener('keydown', (event) => {
            if (event.key !== 'ArrowDown') return;
            event.preventDefault();
            event.stopPropagation();
            dropdown.style.display = 'block';
            dropdown.querySelector('button')?.focus();
        });
        wrapper.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            mainBtn.focus();
            dropdown.style.display = 'none';
        });
        wrapper.addEventListener('focusout', (event) => {
            if (!wrapper.contains(event.relatedTarget)) dropdown.style.removeProperty('display');
        });

        const mountWrapper = () => {
            const title = buttonHost.closest('[aria-hidden="true"]') && accessibleCardTitle(buttonHost);
            buttonHost.classList.toggle('yt-preview-thumbnail-anchor', Boolean(title));
            wrapper.classList.toggle('by-title', Boolean(title));
            if (title) title.after(wrapper);
            else buttonHost.appendChild(wrapper);
        };
        mountWrapper();
        previewWrappersByHost.set(buttonHost, wrapper);
        setupFloatingPreviewLayer(wrapper, buttonHost, mountWrapper);
        adjustWrapperPosition(wrapper, buttonHost);
    }

    function setupFloatingPreviewLayer(wrapper, host, mountWrapper) {
        let restoreTimer = null;
        let watchdogInterval = null;
        let isFloating = false;
        let anchorRect = null;
        let cardRect = null;
        let lastPointer = null;

        const pointInsideRect = (point, rect) => Boolean(point && rect
            && point.x >= rect.left && point.x <= rect.right
            && point.y >= rect.top && point.y <= rect.bottom);
        const pointerOverThumbnail = point => point?.target instanceof Node && (
            host.contains(point.target)
            || (point.target.closest?.('ytd-video-preview') && pointInsideRect(point, anchorRect))
        );

        const getVisibleThumbnailRect = () => {
            const candidates = [host, ...host.querySelectorAll('yt-image, img')]
                .map(element => element.getBoundingClientRect())
                .filter(rect => rect.width > 0 && rect.height > 0);
            return candidates.reduce((largest, rect) => (
                !largest || rect.width * rect.height > largest.width * largest.height ? rect : largest
            ), null) || host.getBoundingClientRect();
        };

        const positionFloatingWrapper = () => {
            if (!anchorRect) return;
            const margin = 10;
            const buttonRect = wrapper.querySelector('.yt-preview-btn-main')?.getBoundingClientRect();
            const buttonWidth = buttonRect?.width || 56;
            const buttonHeight = buttonRect?.height || 24;
            const isPlaylistThumbnail = Boolean(host.closest(
                'ytd-playlist-video-renderer, ytd-playlist-panel-video-renderer'
            ));
            const dropdown = wrapper.querySelector('.yt-preview-dropdown');

            if (isPlaylistThumbnail) {
                const compactLeft = btnPos === 'center'
                    ? anchorRect.left + (anchorRect.width - buttonWidth) / 2
                    : btnPos.includes('right')
                        ? anchorRect.right - buttonWidth - margin
                        : anchorRect.left + margin;
                const compactTop = btnPos.includes('bottom')
                    ? anchorRect.bottom - buttonHeight - margin
                    : anchorRect.top + margin;
                Object.assign(wrapper.style, {
                    display: 'block',
                    visibility: 'visible',
                    opacity: '1',
                    position: 'fixed',
                    zIndex: String(Z_INDEX_POPUP),
                    padding: '0',
                    boxSizing: 'content-box',
                    background: 'transparent',
                    top: compactTop + 'px',
                    right: 'auto',
                    bottom: 'auto',
                    left: compactLeft + 'px',
                    transform: 'none'
                });
                wrapper.style.setProperty('width', 'auto', 'important');
                wrapper.style.setProperty('height', 'auto', 'important');
                if (dropdown) {
                    dropdown.style.top = buttonHeight + 'px';
                    if (btnPos.includes('right')) {
                        dropdown.style.left = 'auto';
                        dropdown.style.right = '0';
                    } else {
                        dropdown.style.left = '0';
                        dropdown.style.right = 'auto';
                    }
                }
                return;
            }

            const protectionWidth = Math.min(180, anchorRect.width);
            const protectionHeight = 80;
            const isRight = btnPos.includes('right');
            const isBottom = btnPos.includes('bottom');
            const isCenter = btnPos === 'center';
            const left = isCenter
                ? anchorRect.left + (anchorRect.width - protectionWidth) / 2
                : isRight ? anchorRect.right - protectionWidth : anchorRect.left;
            const top = isBottom ? anchorRect.bottom - protectionHeight : anchorRect.top;
            const paddingLeft = isCenter
                ? Math.max(0, (protectionWidth - buttonWidth) / 2)
                : isRight ? Math.max(0, protectionWidth - buttonWidth - margin) : margin;
            const paddingTop = isBottom
                ? Math.max(0, protectionHeight - buttonHeight - margin)
                : margin;
            Object.assign(wrapper.style, {
                display: 'block',
                visibility: 'visible',
                opacity: '1',
                position: 'fixed',
                zIndex: String(Z_INDEX_POPUP),
                width: protectionWidth + 'px',
                height: protectionHeight + 'px',
                padding: `${paddingTop}px 0 0 ${paddingLeft}px`,
                boxSizing: 'border-box',
                background: 'transparent',
                top: top + 'px',
                right: 'auto',
                bottom: 'auto',
                left: left + 'px',
                transform: 'none'
            });
            wrapper.style.setProperty('width', protectionWidth + 'px', 'important');
            wrapper.style.setProperty('height', protectionHeight + 'px', 'important');
            if (dropdown) {
                dropdown.style.top = (paddingTop + buttonHeight) + 'px';
                if (isRight) {
                    dropdown.style.left = 'auto';
                    dropdown.style.right = margin + 'px';
                } else {
                    dropdown.style.left = paddingLeft + 'px';
                    dropdown.style.right = 'auto';
                }
            }
        };

        const keepPreviewAlive = () => {
            if (!isFloating) return;
            if (!host.isConnected) {
                restore();
                return;
            }
            if (wrapper.parentElement !== document.body) document.body.appendChild(wrapper);
            wrapper.classList.add('floating');
            positionFloatingWrapper();
        };

        const restore = () => {
            if (wrapper._previewPointerActive) {
                wrapper._previewRestorePending = true;
                return;
            }
            wrapper._previewRestorePending = false;
            clearTimeout(restoreTimer);
            clearInterval(watchdogInterval);
            watchdogInterval = null;
            isFloating = false;
            document.removeEventListener('pointermove', handlePointerMove, true);
            document.removeEventListener('scroll', handleScroll, true);
            if (host.isConnected) mountWrapper();
            else wrapper.remove();
            wrapper.classList.remove('floating');
            wrapper.style.removeProperty('display');
            wrapper.style.removeProperty('visibility');
            wrapper.style.removeProperty('opacity');
            wrapper.style.removeProperty('position');
            wrapper.style.removeProperty('z-index');
            wrapper.style.removeProperty('width');
            wrapper.style.removeProperty('height');
            wrapper.style.removeProperty('padding');
            wrapper.style.removeProperty('box-sizing');
            wrapper.style.removeProperty('background');
            wrapper.style.removeProperty('top');
            wrapper.style.removeProperty('right');
            wrapper.style.removeProperty('bottom');
            wrapper.style.removeProperty('left');
            wrapper.style.removeProperty('transform');
            const dropdown = wrapper.querySelector('.yt-preview-dropdown');
            dropdown?.style.removeProperty('top');
            dropdown?.style.removeProperty('left');
            dropdown?.style.removeProperty('right');
        };

        const scheduleRestore = () => {
            clearTimeout(restoreTimer);
            restoreTimer = setTimeout(() => {
                const pointerTarget = lastPointer?.target;
                const stillInside = pointerTarget instanceof Node
                    && (pointerOverThumbnail(lastPointer) || wrapper.contains(pointerTarget));

                if (stillInside) {
                    keepPreviewAlive();
                    return;
                }
                restore();
            }, 2000);
        };

        const handlePointerMove = (event) => {
            if (!isFloating) return;
            lastPointer = { x: event.clientX, y: event.clientY, target: event.target };
            const insideThumbnail = pointerOverThumbnail(lastPointer);
            const insideCurrentCard = pointInsideRect(lastPointer, cardRect);
            const insidePreview = event.target instanceof Node && wrapper.contains(event.target);

            if (insideThumbnail || insidePreview) {
                clearTimeout(restoreTimer);
            } else if (insideCurrentCard) {
                scheduleRestore();
            } else {
                restore();
            }
        };

        const handleScroll = () => {
            // Fixed coordinates become stale as soon as YouTube scrolls.
            // Restore the control to its thumbnail instead of letting it drift.
            restore();
        };

        const floatAboveYouTube = (event) => {
            clearTimeout(restoreTimer);
            if (!host.isConnected) return;

            if (event && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
                lastPointer = { x: event.clientX, y: event.clientY, target: event.target };
            }
            if (isFloating && wrapper.parentElement === document.body) {
                keepPreviewAlive();
                return;
            }
            anchorRect = getVisibleThumbnailRect();
            const card = host.closest(CARD_SELECTOR);
            cardRect = (card || host).getBoundingClientRect();
            isFloating = true;
            wrapper.classList.add('floating');
            document.body.appendChild(wrapper);
            document.addEventListener('pointermove', handlePointerMove, true);
            document.addEventListener('scroll', handleScroll, true);
            keepPreviewAlive();
            clearInterval(watchdogInterval);
            watchdogInterval = setInterval(keepPreviewAlive, 100);
        };

        wrapper._floatAboveYouTube = floatAboveYouTube;
        wrapper._restoreFloatingPreview = restore;
        wrapper._previewHost = host;

        host.addEventListener('mouseenter', floatAboveYouTube, { signal: pageBindings.signal });
        wrapper.addEventListener('mouseenter', () => clearTimeout(restoreTimer));

        // Keep the complete pointer sequence inside the extension control.
        // The menu stays in place until click, so pointerup cannot hit the card.
        ['pointerdown', 'pointerup', 'mousedown', 'mouseup'].forEach(type => {
            wrapper.addEventListener(type, event => event.stopPropagation());
        });
        wrapper.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
        });
        wrapper.addEventListener('auxclick', (event) => {
            event.preventDefault();
            event.stopPropagation();
        });

        // YouTube can insert the paid-promotion card before this control is
        // ready. In that race, mouseenter has already happened, so promote the
        // control immediately when its thumbnail is already under the pointer.
        requestAnimationFrame(() => {
            if (host.isConnected && host.matches(':hover')) floatAboveYouTube();
        });
    }

    // Build dropdown HTML
    function buildDropdownHTML(playlistId = '') {
        let html = `<div class="yt-preview-dropdown-inner">
            <div class="yt-preview-dropdown-header">Queue</div>
            <button type="button" class="yt-preview-dropdown-item primary" data-action="preview-now">
                ▶ Preview Now
            </button>
            <button type="button" class="yt-preview-dropdown-item" data-action="queue-insert">
                ↳ Insert next
            </button>
            <button type="button" class="yt-preview-dropdown-item" data-action="queue-append">
                + Add to end
            </button>
        `;

        if (playlistId && !/^RD/.test(playlistId)) {
            html += `<button type="button" class="yt-preview-dropdown-item" data-action="queue-playlist">+ Add whole playlist to end</button>`;
        }

        // Add lists section
        const listIds = Object.keys(PlaybackState.lists);
        if (listIds.length > 0 || true) { // Always show lists section
            html += `
                <div class="yt-preview-dropdown-divider"></div>
                <div class="yt-preview-dropdown-header yt-preview-lists-header">
                    <span>Lists</span>
                    <button type="button" class="yt-preview-new-list-btn" data-action="new-list" title="Create list" aria-label="Create list">+</button>
                </div>
            `;

            listIds.forEach(id => {
                const list = PlaybackState.lists[id];
                const safeId = escapeHTML(id);
                html += `
                    <div class="yt-preview-submenu">
                        <button type="button" class="yt-preview-dropdown-item">
                            ${escapeHTML(list.name)} <span class="icon">▶</span>
                        </button>
                        <div class="yt-preview-submenu-content">
                            <div class="yt-preview-submenu-content-inner">
                                <button type="button" class="yt-preview-dropdown-item primary" data-action="list-preview" data-list-id="${safeId}">
                                    ▶ Preview Now
                                </button>
                                <button type="button" class="yt-preview-dropdown-item" data-action="list-insert" data-list-id="${safeId}">
                                    ↳ Insert next
                                </button>
                                <button type="button" class="yt-preview-dropdown-item" data-action="list-append" data-list-id="${safeId}">
                                    + Add to end
                                </button>
                            </div>
                        </div>
                    </div>
                `;
            });
        }

        html += `</div>`; // Close inner wrapper
        return html;
    }

    // Helper to add single video
    function addSingleVideo(action, videoId, videoTitle, listId) {
        if (videoId && videoTitle) {
            PlaybackState.saveVideoTitle(videoId, videoTitle);
        }

        switch (action) {
            case 'queue-insert':
                PlaybackState.queueInsert(videoId);
                showNotification('Added to queue (next)');
                break;
            case 'queue-append':
                PlaybackState.queueAppend(videoId);
                showNotification('Added to queue');
                break;
            case 'list-insert': {
                const targetList = PlaybackState.lists[listId];
                if (!targetList) {
                    showNotification('List no longer exists.');
                    refreshAllDropdowns();
                    break;
                }
                const listName = targetList.name;
                return (async () => {
                    await PlaybackState.listInsert(listId, videoId);
                    showNotification(`Added to ${listName}`);
                    refreshAllDropdowns();
                })();
            }
            case 'list-append': {
                const targetList = PlaybackState.lists[listId];
                if (!targetList) {
                    showNotification('List no longer exists.');
                    refreshAllDropdowns();
                    break;
                }
                const listName = targetList.name;
                return (async () => {
                    await PlaybackState.listAppend(listId, videoId);
                    showNotification(`Added to ${listName}`);
                    refreshAllDropdowns();
                })();
            }
        }
    }

    // Helper to add all playlist videos
    async function addAllPlaylistVideos(action, listId, playlistName) {
        const videos = getPlaylistVideoIds();
        if (videos.length === 0) {
            showNotification('No videos found in playlist');
            return;
        }

        if (action === 'new-list') {
            // Create new list with all playlist videos and titles in a single write
            const { added } = await PlaybackState.createListWithVideos(playlistName, videos);
            showNotification(`Created "${playlistName}" with ${added} video${added === 1 ? '' : 's'}`);
            refreshAllDropdowns();
        } else {
            // Add to current source (queue or active list) in a single atomic write
            if (PlaybackState.activeSource === 'queue' || !PlaybackState.activeSource) {
                const added = PlaybackState.queueAppendMany(videos);
                showNotification(added ? `Added ${added} video${added === 1 ? '' : 's'} to queue`
                    : 'All playlist videos are already in the queue.');
            } else if (PlaybackState.activeSource.startsWith('list:')) {
                const currentListId = PlaybackState.activeSource.slice(5);
                const targetList = PlaybackState.lists[currentListId];
                if (!targetList) {
                    showNotification('Active list no longer exists.');
                    return;
                }
                const added = await PlaybackState.listAppendMany(currentListId, videos);
                showNotification(added ? `Added ${added} video${added === 1 ? '' : 's'} to ${targetList.name}`
                    : `All playlist videos are already in ${targetList.name}.`);
                refreshAllDropdowns();
            }
        }
    }

    // Setup dropdown event handlers
    function setupDropdownEvents(wrapper, dropdown) {
        if (dropdown.dataset.eventsBound === 'true') return;
        dropdown.dataset.eventsBound = 'true';

        // Cancel the thumbnail interaction, but keep the menu in place through
        // pointerup. The trusted click also supplies user activation for PiP.
        dropdown.addEventListener('pointerdown', (event) => {
            const button = event.target.closest('[data-action]');
            if (!button) return;

            event.preventDefault();
            event.stopPropagation();
        });

        const canUseControls = () => {
            if (hasValidExtensionContext()) return true;
            showNotification('Preview disconnected. If it does not reconnect, reload this tab.');
            return false;
        };

        const handleClick = async (e, selectedButton) => {
            e.preventDefault();
            e.stopPropagation();

            const btn = selectedButton || e.target.closest('[data-action]');
            if (!btn?.dataset.action || !canUseControls()) return;

            const action = btn.dataset.action;
            let videoId = wrapper.dataset.videoId;
            let videoTitle = wrapper.dataset.videoTitle;
            const listId = btn.dataset.listId;
            const playlistId = wrapper.dataset.playlistId;
            const previewUrl = wrapper.dataset.previewUrl;

            if (action === 'queue-playlist' || (!videoId && playlistId && action !== 'new-list')) {
                if (btn.disabled) return;
                btn.disabled = true;
                showNotification(action === 'queue-playlist' ? 'Loading playlist…' : 'Loading first playlist video…');
                try {
                    const result = await YTPreviewPlaylist.load(playlistId, { firstOnly: action !== 'queue-playlist' });
                    if (!canUseControls()) return;
                    if (action === 'queue-playlist') {
                        const added = PlaybackState.queueAppendMany(result.videos);
                        showNotification(added ? `Added ${added} playlist video${added === 1 ? '' : 's'} to queue`
                            : 'This playlist is already in the queue.');
                        return;
                    }
                    videoId = result.videos[0].videoId;
                    videoTitle = result.videos[0].title;
                    if (wrapper.dataset.previewUrl === previewUrl) {
                        wrapper.dataset.videoId = videoId;
                        wrapper.dataset.videoTitle = videoTitle || '';
                    }
                    if (action === 'preview-now' && typeof currentStrategy !== 'undefined' && currentStrategy === 'pip'
                        && typeof navigator !== 'undefined' && navigator.userActivation?.isActive === false) {
                        showNotification('First video is ready. Click Preview again to play.');
                        return;
                    }
                } catch (error) {
                    showNotification(error.message || 'Could not load this playlist.');
                    return;
                } finally {
                    btn.disabled = false;
                }
            }

            // Queue edits leave the hovered/focused control in place: closing
            // it here would make a second click land on YouTube's thumbnail.
            if (['list-preview', 'list-insert', 'list-append'].includes(action)) {
                dropdown.style.display = 'none';
                wrapper._restoreFloatingPreview?.();
            }

            // Check if this is a playlist item (for queue/list add actions)
            const container = wrapper._previewContainer
                || wrapper.closest('ytd-playlist-video-renderer, ytd-playlist-panel-video-renderer, ytd-rich-item-renderer, ytd-video-renderer');
            const videoUrl = previewUrl || container?.querySelector('a[href*="/watch"]')?.href || `https://www.youtube.com/watch?v=${videoId}`;
            const playlistInfo = detectYouTubePlaylist(container, videoUrl);

            // For queue/list actions, check if we should show playlist dialog
            if (playlistInfo && ['queue-insert', 'queue-append', 'list-insert', 'list-append'].includes(action)) {
                showPlaylistActionDialog(playlistInfo, videoId, videoTitle, async (dialogAction) => {
                    if (!dialogAction) return; // Cancelled

                    if (dialogAction === 'single') {
                        addSingleVideo(action, videoId, videoTitle, listId);
                    } else if (dialogAction === 'all-new') {
                        await addAllPlaylistVideos('new-list', null, playlistInfo.name);
                    } else if (dialogAction === 'all-current') {
                        await addAllPlaylistVideos('current', null, null);
                    }
                });
                return;
            }

            // Save video title if we have one
            if (videoId && videoTitle) {
                PlaybackState.saveVideoTitle(videoId, videoTitle);
            }

            switch (action) {
                case 'preview-now': {
                    // Reuse an existing queue item instead of inserting a duplicate.
                    const existingIndex = PlaybackState.queue.indexOf(videoId);
                    if (existingIndex !== -1) {
                        PlaybackState.activeSource = 'queue';
                        PlaybackState.currentIndex = existingIndex;
                        PlaybackState.currentVideoId = videoId;
                        PlaybackState.commitPlayback();
                        console.log('[Preview Now] Playing existing queue item:', videoId, 'Index:', existingIndex);
                        openPreview(`https://www.youtube.com/watch?v=${videoId}`);
                        break;
                    }

                    // Otherwise insert into the queue and play immediately.
                    PlaybackState.useQueue();
                    // Insert after current position
                    const insertPos = Math.max(0, PlaybackState.currentIndex + 1);
                    PlaybackState.queue.splice(insertPos, 0, videoId);
                    // Move to the inserted video
                    PlaybackState.currentIndex = insertPos;
                    PlaybackState.currentVideoId = videoId;
                    PlaybackState.commitPlayback();
                    console.log('[Preview Now] Inserted and playing:', videoId, 'Queue:', PlaybackState.queue, 'Index:', PlaybackState.currentIndex);
                    openPreview(`https://www.youtube.com/watch?v=${videoId}`);
                    break;
                }

                case 'queue-insert':
                    PlaybackState.queueInsert(videoId);
                    showNotification('Added to queue (next)');
                    break;

                case 'queue-append':
                    PlaybackState.queueAppend(videoId);
                    showNotification('Added to queue');
                    break;

                case 'list-insert': {
                    const targetList = PlaybackState.lists[listId];
                    if (!targetList) {
                        showNotification('List no longer exists.');
                        refreshAllDropdowns();
                        break;
                    }
                    await PlaybackState.listInsert(listId, videoId);
                    showNotification(`Added to ${targetList.name}`);
                    refreshAllDropdowns();
                    // Do NOT auto-play - just add to list
                    break;
                }

                case 'list-preview': {
                    const targetList = PlaybackState.lists[listId];
                    if (!targetList) {
                        showNotification('List no longer exists.');
                        refreshAllDropdowns();
                        break;
                    }

                    let targetIndex = targetList.items.indexOf(videoId);
                    if (targetIndex === -1) {
                        targetList.items.push(videoId);
                        targetIndex = targetList.items.length - 1;
                        await PlaybackState.saveLists();
                    }

                    PlaybackState.activeSource = `list:${listId}`;
                    PlaybackState.currentIndex = targetIndex;
                    PlaybackState.currentVideoId = videoId;
                    PlaybackState.commitPlayback();
                    showNotification(`Playing from ${targetList.name}`);
                    openPreview(`https://www.youtube.com/watch?v=${videoId}`);
                    break;
                }

                case 'list-append': {
                    const targetList = PlaybackState.lists[listId];
                    if (!targetList) {
                        showNotification('List no longer exists.');
                        refreshAllDropdowns();
                        break;
                    }
                    await PlaybackState.listAppend(listId, videoId);
                    showNotification(`Added to ${targetList.name}`);
                    refreshAllDropdowns();
                    // Do NOT auto-play - just add to list
                    break;
                }

                case 'new-list':
                    const name = await showHtmlPrompt(document, {
                        title: 'New list',
                        message: 'Enter a name for the list.',
                        placeholder: 'List name',
                        confirmLabel: 'Create'
                    });
                    if (name && name.trim()) {
                        await PlaybackState.createList(name.trim());
                        refreshAllDropdowns();
                        showNotification(`Created list: ${name.trim()}`);
                    }
                    break;
            }
        };
        dropdown._handlePreviewClick = handleClick;
        dropdown.addEventListener('click', handleClick);
    }

    // Refresh all dropdowns (after list changes)
    function refreshAllDropdowns() {
        document.querySelectorAll('.yt-preview-dropdown').forEach(dropdown => {
            const wrapper = dropdown.closest(`.${PREVIEW_WRAPPER_CLASS}`);
            if (wrapper?._previewPointerActive) {
                wrapper._previewRefreshPending = true;
                return;
            }
            dropdown.innerHTML = buildDropdownHTML(wrapper?.dataset.playlistId);
            if (wrapper) {
                setupDropdownEvents(wrapper, dropdown);
            }
        });
    }

    // Show notification toast
    let notificationTimer = null;

    function showNotification(message) {
        let toast = document.querySelector('.yt-preview-toast');
        if (!toast) {
            toast = document.createElement('div');
            toast.className = 'yt-preview-toast';
            toast.setAttribute('role', 'status');
            toast.setAttribute('aria-live', 'polite');
            toast.setAttribute('aria-atomic', 'true');
            toast.style.cssText = `
                position: fixed;
                bottom: 20px;
                left: 50%;
                transform: translateX(-50%);
                background: rgba(0, 0, 0, 0.9);
                color: white;
                padding: 10px 20px;
                border-radius: 6px;
                font-size: 12px;
                z-index: 2147483647;
                transition: opacity 0.3s;
                pointer-events: none;
            `;
            (document.body || document.documentElement).appendChild(toast);
        }
        clearTimeout(notificationTimer);
        toast.textContent = message;
        toast.style.opacity = '1';
        notificationTimer = setTimeout(() => {
            toast.style.opacity = '0';
            notificationTimer = null;
        }, 2000);
    }

    // Adjust wrapper position (similar to old button positioning)
    function adjustWrapperPosition(wrapper, container) {
        wrapper.style.zIndex = '2147483647';

        if (btnPos.startsWith('bottom') && container) {
            const thumbnail = container.querySelector('ytd-thumbnail') || container.querySelector('#thumbnail') || container.querySelector('ytd-reel-item-renderer') || container.querySelector('ytd-rich-grid-slim-media');
            if (thumbnail && thumbnail.offsetHeight > 0) {
                const offset = thumbnail.offsetHeight - 40;
                wrapper.style.top = offset + 'px';
                wrapper.style.bottom = 'auto';
                if (btnPos === 'bottom-left') {
                    wrapper.style.left = '8px';
                    wrapper.style.right = 'auto';
                } else {
                    wrapper.style.right = '8px';
                    wrapper.style.left = 'auto';
                }
                return;
            }
        }
        wrapper.style.removeProperty('top');
        wrapper.style.removeProperty('bottom');
        wrapper.style.removeProperty('left');
        wrapper.style.removeProperty('right');
    }

    // Legacy function kept for compatibility
    function adjustButtonPosition(button, container) {
        adjustWrapperPosition(button, container);
    }

    // Helper to extract video ID
    function extractVideoId(videoUrl) {
        if (!videoUrl) return null;
        let urlObj;
        try {
            urlObj = new URL(videoUrl, "https://www.youtube.com");
        } catch (_) {
            return null;
        }

        const isValidId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id);

        // Check for standard v= parameter
        const v = urlObj.searchParams.get("v");
        if (isValidId(v)) return v;

        // Check for Shorts or Live URL paths: /shorts/ID or /live/ID
        const parts = urlObj.pathname.split('/').filter(Boolean);
        for (const segment of ['shorts', 'live']) {
            const idx = parts.indexOf(segment);
            if (idx !== -1 && isValidId(parts[idx + 1])) {
                return parts[idx + 1];
            }
        }

        return null;
    }

    // Helper to extract video title from container element
    function extractVideoTitle(container) {
        // For mix/playlist items, we need to be careful to get the individual video title
        // not the playlist/mix name. The key is to look for #video-title within the
        // item's metadata section, which always contains the specific video's title.

        // Check if this is a playlist/mix item (various renderers)
        const isPlaylistItem = container.matches('ytd-playlist-video-renderer, ytd-playlist-panel-video-renderer') ||
            container.closest('ytd-playlist-video-renderer, ytd-playlist-panel-video-renderer');

        // Check if we're on a mix/watch page with playlist panel
        const isInMixPanel = container.closest('ytd-playlist-panel-renderer') ||
            container.closest('ytd-watch-next-secondary-results-renderer');

        // Priority 1: For playlist/mix items, get the video title from within the item itself
        if (isPlaylistItem || isInMixPanel) {
            // Look for the video title element within the specific video item
            const videoTitleEl = container.querySelector('#video-title, a#video-title, [id="video-title"]');
            if (videoTitleEl) {
                // The title attribute has the full untruncated title
                const title = videoTitleEl.getAttribute('title') || videoTitleEl.textContent?.trim();
                if (title) return title;
            }
        }

        // Priority 2: Standard and modern (yt-lockup-view-model) video title selectors
        const selectors = [
            '#video-title',
            '#video-title-link',
            'a#video-title',
            '[id="video-title"]',
            'yt-formatted-string#video-title',
            'a.yt-lockup-metadata-view-model__title',
            '.yt-lockup-metadata-view-model-wiz__title',
            'yt-lockup-metadata-view-model h3',
            'h3 a',
            'h3 .yt-core-attributed-string',
            '.title'
        ];

        for (const selector of selectors) {
            const el = container.querySelector(selector);
            if (el) {
                // Prefer title attribute (has full title), then text content
                const title = el.getAttribute('title') || el.textContent?.trim() || el.getAttribute('aria-label');
                if (title) return title;
            }
        }

        // Priority 3: Try aria-label on video links (extract just the video name)
        const links = container.querySelectorAll('a[href*="/watch"], a[href*="/shorts/"], a[href*="/live/"]');
        for (const link of links) {
            const label = link.getAttribute('aria-label') || link.getAttribute('title');
            if (label) {
                // aria-label often contains extra info like "Video Title by Channel - 1M views - 10 minutes"
                // Extract just the video title part (before " by ")
                const cleanTitle = label.split(' by ')[0].trim();
                if (cleanTitle) return cleanTitle;
            }
        }

        // Priority 4: For mix videos on home/search pages, check parent elements
        // Mix videos can appear as regular video cards but might have different structure
        const parentItem = container.closest('ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, yt-lockup-view-model');
        if (parentItem && parentItem !== container) {
            const titleEl = parentItem.querySelector('#video-title, a#video-title, a.yt-lockup-metadata-view-model__title, h3 a');
            if (titleEl) {
                const title = titleEl.getAttribute('title') || titleEl.textContent?.trim();
                if (title) return title;
            }
        }

        return null;
    }

    // Helper to detect if video is part of a YouTube playlist
    function detectYouTubePlaylist(container, videoUrl) {
        // Guard against null container
        if (!container) return null;

        // Check if container is a playlist item
        const isPlaylistItem = container.matches('ytd-playlist-video-renderer, ytd-playlist-panel-video-renderer') ||
            container.closest('ytd-playlist-video-renderer, ytd-playlist-panel-video-renderer') ||
            container.closest('ytd-playlist-video-list-renderer');

        if (!isPlaylistItem) return null;

        // Try to get playlist ID from URL
        try {
            const url = new URL(videoUrl, 'https://www.youtube.com');
            const listId = url.searchParams.get('list');
            if (!listId) return null;

            // Get playlist name
            let playlistName = null;

            // Try to find playlist title in the page (legacy and modern headers)
            const playlistTitleEl = document.querySelector(
                'ytd-playlist-header-renderer #container h1 a, ' +
                'ytd-playlist-header-renderer .metadata-wrapper yt-formatted-string, ' +
                'yt-page-header-view-model h1, ' +
                'yt-dynamic-text-view-model h1, ' +
                '#playlist-header h3 a, ' +
                'ytd-playlist-panel-renderer #playlist-title, ' +
                '#header-description h3'
            );
            if (playlistTitleEl) {
                playlistName = playlistTitleEl.textContent?.trim() || playlistTitleEl.getAttribute('title');
            }

            // Count videos in playlist
            const playlistItems = document.querySelectorAll(
                'ytd-playlist-video-renderer, ytd-playlist-panel-video-renderer'
            );

            return {
                listId,
                name: playlistName || 'YouTube Playlist',
                videoCount: playlistItems.length
            };
        } catch (e) {
            return null;
        }
    }

    // Get all video IDs from a YouTube playlist on the page
    function getPlaylistVideoIds() {
        const items = document.querySelectorAll(
            'ytd-playlist-video-renderer a#video-title, ' +
            'ytd-playlist-panel-video-renderer a#video-title'
        );
        const videos = [];
        const seen = new Set();
        items.forEach(item => {
            const href = item.getAttribute('href');
            if (href) {
                const videoId = extractVideoId(href);
                const title = item.getAttribute('title') || item.textContent?.trim();
                if (videoId && !seen.has(videoId)) {
                    seen.add(videoId);
                    videos.push({ videoId, title });
                }
            }
        });
        return videos;
    }

    // Show playlist action dialog
    function showPlaylistActionDialog(playlistInfo, videoId, videoTitle, callback) {
        // Remove existing dialog and backdrop if any
        document.querySelectorAll('.yt-preview-playlist-dialog, .yt-preview-playlist-backdrop').forEach(el => el.remove());

        const titleId = 'yt-preview-playlist-dialog-title';
        const modal = document.createElement('dialog');
        const useNativeModal = typeof modal.showModal === 'function';
        let root = modal;
        let fallbackBackdrop = null;

        if (useNativeModal) {
            modal.className = 'yt-preview-modal yt-preview-playlist-dialog';
            modal.setAttribute('closedby', 'any');
            modal.setAttribute('aria-labelledby', titleId);
        } else {
            fallbackBackdrop = document.createElement('div');
            fallbackBackdrop.className = 'yt-preview-playlist-backdrop';
            fallbackBackdrop.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:2147483646;';
            root = document.createElement('div');
            root.className = 'yt-preview-playlist-dialog';
            root.setAttribute('role', 'dialog');
            root.setAttribute('aria-modal', 'true');
            root.setAttribute('aria-labelledby', titleId);
            root.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:2147483647;';
        }

        const surface = document.createElement('div');
        surface.style.cssText = `
            position: relative;
            background: rgba(28, 28, 28, 0.98);
            border: 1px solid rgba(255, 255, 255, 0.2);
            border-radius: 12px;
            padding: 20px;
            min-width: 320px;
            max-width: 400px;
            box-shadow: 0 8px 32px rgba(0, 0, 0, 0.6);
            font-family: 'YouTube Sans', 'Roboto', Arial, sans-serif;
        `;

        surface.innerHTML = `
            <div style="margin-bottom: 16px; padding-right: 24px;">
                <h2 id="${titleId}" style="margin: 0 0 8px 0; color: #fff; font-size: 16px;">Playlist Detected</h2>
                <p style="margin: 0; color: #aaa; font-size: 12px;">${escapeHTML(playlistInfo.name)} (${playlistInfo.videoCount} videos)</p>
            </div>
            <div style="display: flex; flex-direction: column; gap: 8px;">
                <button type="button" class="dialog-btn" data-action="single" style="
                    background: rgba(255, 255, 255, 0.1);
                    border: 1px solid rgba(255, 255, 255, 0.2);
                    border-radius: 6px;
                    padding: 10px 16px;
                    color: #fff;
                    font-size: 13px;
                    cursor: pointer;
                    text-align: left;
                ">
                    <strong>Add this video only</strong>
                    <span style="display: block; font-size: 11px; color: #aaa; margin-top: 2px;">${escapeHTML(videoTitle || videoId)}</span>
                </button>
                <button type="button" class="dialog-btn" data-action="all-new" style="
                    background: rgba(255, 0, 0, 0.2);
                    border: 1px solid rgba(255, 0, 0, 0.3);
                    border-radius: 6px;
                    padding: 10px 16px;
                    color: #fff;
                    font-size: 13px;
                    cursor: pointer;
                    text-align: left;
                ">
                    <strong>Import entire playlist</strong>
                    <span style="display: block; font-size: 11px; color: #aaa; margin-top: 2px;">Create new list: "${escapeHTML(playlistInfo.name)}"</span>
                </button>
                <button type="button" class="dialog-btn" data-action="all-current" style="
                    background: rgba(255, 255, 255, 0.1);
                    border: 1px solid rgba(255, 255, 255, 0.2);
                    border-radius: 6px;
                    padding: 10px 16px;
                    color: #fff;
                    font-size: 13px;
                    cursor: pointer;
                    text-align: left;
                ">
                    <strong>Add all to current queue/list</strong>
                    <span style="display: block; font-size: 11px; color: #aaa; margin-top: 2px;">Append ${playlistInfo.videoCount} videos</span>
                </button>
            </div>
            <button type="button" class="dialog-cancel" aria-label="Cancel" style="
                position: absolute;
                top: 12px;
                right: 12px;
                background: none;
                border: none;
                color: #aaa;
                font-size: 18px;
                cursor: pointer;
                padding: 4px 6px;
            ">✕</button>
        `;

        root.appendChild(surface);

        let settled = false;
        const finish = (choice) => {
            if (settled) return;
            settled = true;
            if (!useNativeModal) document.removeEventListener('keydown', handleEscape, true);
            fallbackBackdrop?.remove();
            root.remove();
            callback(choice || null);
        };
        const closeWith = (choice) => {
            if (useNativeModal && modal.open) {
                modal.close(choice || '');
            } else {
                finish(choice);
            }
        };
        const handleEscape = (event) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                finish(null);
            }
        };

        surface.querySelectorAll('.dialog-btn').forEach(btn => {
            btn.addEventListener('mouseenter', () => { btn.style.background = 'rgba(255, 0, 0, 0.3)'; });
            btn.addEventListener('mouseleave', () => {
                btn.style.background = btn.dataset.action === 'all-new'
                    ? 'rgba(255, 0, 0, 0.2)'
                    : 'rgba(255, 255, 255, 0.1)';
            });
            btn.addEventListener('click', () => closeWith(btn.dataset.action));
        });

        surface.querySelector('.dialog-cancel').addEventListener('click', () => closeWith(null));

        if (useNativeModal) {
            modal.addEventListener('close', () => {
                const value = modal.returnValue;
                modal.returnValue = '';
                finish(value || null);
            });
            attachDialogLightDismissFallback(modal);
            (document.body || document.documentElement).appendChild(modal);
            modal.showModal();
        } else {
            fallbackBackdrop.addEventListener('click', () => finish(null));
            document.addEventListener('keydown', handleEscape, true);
            (document.body || document.documentElement).appendChild(fallbackBackdrop);
            (document.body || document.documentElement).appendChild(root);
        }

        surface.querySelector('.dialog-btn')?.focus();
    }

    // --- Helper: Close YouTube's native mini player ---
    let miniPlayerObserver = null;

    function closeYouTubeMiniPlayer() {
        try {
            // Find YouTube's mini player element
            const miniPlayer = document.querySelector('ytd-miniplayer[active]');
            if (miniPlayer) {
                // Try clicking the close button
                const closeBtn = miniPlayer.querySelector('.ytp-miniplayer-close-button, button[aria-label="Close"]');
                if (closeBtn) {
                    closeBtn.click();
                    console.log('[YouTube Preview] Closed YouTube mini player via button');
                } else {
                    // Fallback: remove active attribute
                    miniPlayer.removeAttribute('active');
                    console.log('[YouTube Preview] Closed YouTube mini player via attribute');
                }
            }

            // Also try to pause any playing video in the main player
            const mainVideo = document.querySelector('video.html5-main-video');
            if (mainVideo && !mainVideo.paused) {
                mainVideo.pause();
                console.log('[YouTube Preview] Paused main YouTube video');
            }
        } catch (err) {
            console.warn('[YouTube Preview] Error closing mini player:', err);
        }
    }

    // Interval-based watcher for YouTube mini player
    let miniPlayerWatcherInterval = null;

    function startMiniPlayerWatcher() {
        if (miniPlayerWatcherInterval) return; // Already watching

        console.log('[YouTube Preview] Starting mini player watcher');

        miniPlayerWatcherInterval = setInterval(() => {
            // Check if mini player is active
            const miniPlayer = document.querySelector('ytd-miniplayer');
            if (miniPlayer && miniPlayer.hasAttribute('active')) {
                console.log('[YouTube Preview] Detected active mini player, closing it');
                closeYouTubeMiniPlayer();
            }

            // Also check for video playing in mini player
            const miniPlayerVideo = document.querySelector('ytd-miniplayer video');
            if (miniPlayerVideo && !miniPlayerVideo.paused) {
                miniPlayerVideo.pause();
                console.log('[YouTube Preview] Paused mini player video');
            }
        }, 500); // Check every 500ms
    }

    function stopMiniPlayerWatcher() {
        if (miniPlayerWatcherInterval) {
            clearInterval(miniPlayerWatcherInterval);
            miniPlayerWatcherInterval = null;
            console.log('[YouTube Preview] Stopped mini player watcher');
        }
    }

    // --- Helper: Construct Proxy URL ---
    function getSafeProxyBase() {
        const trimmed = String(iframeProxyUrl || '').trim();
        if (!trimmed) return DEFAULT_PROXY_URL;
        try {
            const parsed = new URL(trimmed);
            if (parsed.protocol === 'https:'
                || (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'))) {
                return trimmed;
            }
        } catch (_) {
            // Fall back to default hosted player for malformed URLs.
        }
        return DEFAULT_PROXY_URL;
    }

    function getProxyUrl(videoId) {
        let embedSrc = getSafeProxyBase();

        // Logic for "daltoncabrera.github.io" style proxies that expect ?v=
        if (embedSrc.includes('youtube-video-preview')) {
            // Ensure we have the query param structure
            if (!embedSrc.includes('?v=')) {
                // Check for trailing slash or file extension
                if (!embedSrc.endsWith('/') && !embedSrc.match(/\.\w+$/)) {
                    embedSrc += '/';
                }
                // If it ends with a file (e.g. index.html), assume we just append ?v=
                embedSrc += '?v=';
            }
            embedSrc = embedSrc + encodeURIComponent(videoId);
        } else if (embedSrc.includes('?v=') || embedSrc.endsWith('=')) {
            // Generic query param proxy
            embedSrc = embedSrc + encodeURIComponent(videoId);
        } else {
            // Fallback for standard path-based proxies like "/embed/"
            if (!embedSrc.endsWith('/')) {
                embedSrc += '/';
            }
            embedSrc = embedSrc + encodeURIComponent(videoId) + "?autoplay=1";
        }
        return embedSrc;
    }

    // Shared deduplicated & throttled oEmbed video title fetcher
    const inFlightTitleRequests = new Map();

    async function fetchYouTubeTitle(videoId) {
        const storedTitle = PlaybackState.getVideoTitle(videoId);
        if (storedTitle) return { title: storedTitle, fetched: false };
        if (inFlightTitleRequests.has(videoId)) return inFlightTitleRequests.get(videoId);

        const request = (async () => {
            try {
                const response = await fetch(
                    `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`,
                    { signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined }
                );
                if (response.ok) {
                    const data = await response.json();
                    if (typeof data?.title === 'string' && data.title) {
                        return { title: data.title, fetched: true };
                    }
                }
            } catch (error) {
                console.warn('[Title] Failed to fetch title for:', videoId, error?.message || error);
            }
            return { title: videoId, fetched: false };
        })().finally(() => {
            inFlightTitleRequests.delete(videoId);
        });

        inFlightTitleRequests.set(videoId, request);
        return request;
    }

    async function fetchTitlesInBatches(videoIds, { onTitle, shouldContinue = () => true, concurrency = 5 } = {}) {
        const missing = [...new Set(videoIds)].filter(id => !PlaybackState.getVideoTitle(id));
        if (!missing.length) return;
        const newlyFetched = {};
        let cursor = 0;

        async function worker() {
            while (cursor < missing.length && shouldContinue()) {
                const videoId = missing[cursor++];
                const { title, fetched } = await fetchYouTubeTitle(videoId);
                if (fetched) newlyFetched[videoId] = title;
                if (shouldContinue()) onTitle?.(videoId, title);
            }
        }

        const workerCount = Math.min(concurrency, missing.length);
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
        if (Object.keys(newlyFetched).length) {
            await PlaybackState.saveVideoTitles(newlyFetched);
        }
    }

    function getProxyOrigin(videoId) {
        try {
            return new URL(getProxyUrl(videoId), window.location.href).origin;
        } catch {
            return '*';
        }
    }

    function loadVideoWithoutReplacingFrame(iframe, videoId) {
        if (!iframe?.contentWindow || !videoId) return false;
        iframe.contentWindow.postMessage(
            { action: 'loadVideo', videoId },
            getProxyOrigin(videoId)
        );
        return true;
    }

    function controlIcon(name) {
        const paths = {
            previous: '<path d="M7 5v14M18 6l-8 6 8 6V6z"/>',
            next: '<path d="M17 5v14M6 6l8 6-8 6V6z"/>',
            pause: '<path d="M8 5h3v14H8zM14 5h3v14h-3z"/>',
            play: '<path d="M8 5v14l11-7z"/>',
            shuffle: '<path d="M4 7h3.5c4 0 5 10 9 10H20M17 14l3 3-3 3M4 17h3.5c1.5 0 2.6-1.4 3.7-3M17 4l3 3-3 3"/>',
            repeat: '<path d="M17 2l3 3-3 3M20 5H8a4 4 0 0 0-4 4v1M7 22l-3-3 3-3M4 19h12a4 4 0 0 0 4-4v-1"/>',
            list: '<path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/>',
            focus: '<path d="M9 7l-5 5 5 5M4 12h11a5 5 0 0 1 5 5"/>',
            gear: '<path d="M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.83 2.83-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.03 1.56V21h-4v-.08A1.7 1.7 0 0 0 9 19.37a1.7 1.7 0 0 0-1.88.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.63 15 1.7 1.7 0 0 0 3.08 14H3v-4h.08A1.7 1.7 0 0 0 4.63 9a1.7 1.7 0 0 0-.34-1.88l-.06-.06 2.83-2.83.06.06A1.7 1.7 0 0 0 9 4.63h.01A1.7 1.7 0 0 0 10 3.08V3h4v.08A1.7 1.7 0 0 0 15 4.63a1.7 1.7 0 0 0 1.88-.34l.06-.06 2.83 2.83-.06.06A1.7 1.7 0 0 0 19.37 9v.01A1.7 1.7 0 0 0 20.92 10H21v4h-.08A1.7 1.7 0 0 0 19.4 15z"/>',
            chevronRight: '<path d="M9 5l7 7-7 7"/>'
        };
        return `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">${paths[name] || ''}</svg>`;
    }

    function buildItemOptionsMenu(prefix, index, itemCount) {
        const activeListId = PlaybackState.activeSource?.startsWith('list:')
            ? PlaybackState.activeSource.slice(5)
            : null;
        const targetLists = Object.entries(PlaybackState.lists)
            .filter(([listId]) => listId !== activeListId);
        const optionStyle = 'display:block;width:100%;padding:7px 10px;border:0;background:transparent;color:#ddd;text-align:left;font-size:11px;cursor:pointer;white-space:nowrap;';
        const targetButtons = (action) => targetLists.length
            ? targetLists.map(([listId, list]) => `<button style="${optionStyle}padding-left:18px;" data-item-action="${action}" data-list-id="${escapeHTML(listId)}">${escapeHTML(list.name)}</button>`).join('')
            : `<button style="${optionStyle}padding-left:18px;opacity:.4;cursor:default;" disabled>No other lists</button>`;

        return `
            <div class="${prefix}-item-menu-wrap" style="position:relative;flex-shrink:0;">
                <button class="${prefix}-item-menu-toggle" data-index="${index}" title="Video options" aria-label="Video options" style="width:26px;height:26px;border:0;border-radius:6px;background:transparent;color:#aaa;cursor:pointer;font-size:18px;line-height:1;">⋮</button>
                <div class="${prefix}-item-options-menu" style="display:none;position:fixed;z-index:2147483647;width:170px;padding:5px;background:#202024;border:1px solid rgba(255,255,255,.12);border-radius:9px;box-shadow:0 10px 28px rgba(0,0,0,.55);">
                    <button style="${optionStyle}" data-item-action="move-beginning" ${index === 0 ? 'disabled' : ''}>Move to beginning</button>
                    <button style="${optionStyle}" data-item-action="move-up" ${index === 0 ? 'disabled' : ''}>Move up</button>
                    <button style="${optionStyle}" data-item-action="move-down" ${index === itemCount - 1 ? 'disabled' : ''}>Move down</button>
                    <button style="${optionStyle}" data-item-action="move-end" ${index === itemCount - 1 ? 'disabled' : ''}>Move to end</button>
                    <div style="height:1px;margin:4px;background:rgba(255,255,255,.1);"></div>
                    <button style="${optionStyle}display:flex;justify-content:space-between;" data-item-submenu-toggle="move"><span>Move to list</span><span>›</span></button>
                    <div data-item-submenu="move" style="display:none;position:fixed;z-index:2147483647;width:160px;max-height:240px;overflow-y:auto;padding:5px;background:#202024;border:1px solid rgba(255,255,255,.12);border-radius:9px;box-shadow:0 10px 28px rgba(0,0,0,.55);">
                        ${targetButtons('move-to-list')}
                    </div>
                    <button style="${optionStyle}display:flex;justify-content:space-between;" data-item-submenu-toggle="copy"><span>Copy to list</span><span>›</span></button>
                    <div data-item-submenu="copy" style="display:none;position:fixed;z-index:2147483647;width:160px;max-height:240px;overflow-y:auto;padding:5px;background:#202024;border:1px solid rgba(255,255,255,.12);border-radius:9px;box-shadow:0 10px 28px rgba(0,0,0,.55);">
                        ${targetButtons('copy-to-list')}
                    </div>
                    <div style="height:1px;margin:4px;background:rgba(255,255,255,.1);"></div>
                    <button style="${optionStyle}color:#ff7479;" data-item-action="delete">Delete</button>
                </div>
            </div>`;
    }

    function bindItemOptionsMenu(doc, item, prefix, onAction) {
        const toggle = item.querySelector(`.${prefix}-item-menu-toggle`);
        const menu = item.querySelector(`.${prefix}-item-options-menu`);
        if (!toggle || !menu) return;
        let mouseLeaveTimer = null;
        let listenerBindTimer = null;

        const closeSubmenus = () => {
            menu.querySelectorAll('[data-item-submenu]').forEach(submenu => {
                submenu.style.display = 'none';
            });
            menu.querySelectorAll('[data-item-submenu-toggle]').forEach(submenuToggle => {
                submenuToggle.style.background = 'transparent';
                submenuToggle.style.color = '#ddd';
            });
        };

        const closeMenu = () => {
            clearTimeout(mouseLeaveTimer);
            mouseLeaveTimer = null;
            clearTimeout(listenerBindTimer);
            listenerBindTimer = null;
            menu.style.display = 'none';
            closeSubmenus();
            if (toggle.parentElement && menu.parentElement !== toggle.parentElement) {
                toggle.parentElement.appendChild(menu);
            }
            doc.removeEventListener('pointerdown', closeOnOutsidePointer, true);
            doc.removeEventListener('focusin', closeOnOutsideFocus, true);
            doc.removeEventListener('keydown', closeOnEscape, true);
            doc.removeEventListener('scroll', closeOnOutsideScroll, true);
            doc.defaultView.removeEventListener('blur', closeMenu);
        };
        const closeOnOutsidePointer = (event) => {
            if (!menu.contains(event.target) && event.target !== toggle) closeMenu();
        };
        const closeOnOutsideFocus = (event) => {
            if (!menu.contains(event.target) && event.target !== toggle) closeMenu();
        };
        const closeOnEscape = (event) => {
            if (event.key === 'Escape') closeMenu();
        };
        const closeOnOutsideScroll = (event) => {
            if (!menu.contains(event.target)) closeMenu();
        };
        menu._closeItemMenu = closeMenu;

        const positionMenu = () => {
            const rect = toggle.getBoundingClientRect();
            const menuHeight = menu.offsetHeight;
            menu.style.left = Math.max(6, rect.right - 170) + 'px';
            menu.style.top = Math.max(6, Math.min(rect.bottom + 4, doc.defaultView.innerHeight - menuHeight - 6)) + 'px';
        };
        const positionSubmenu = (submenu, submenuToggle) => {
            const menuRect = menu.getBoundingClientRect();
            const toggleRect = submenuToggle.getBoundingClientRect();
            const submenuWidth = submenu.offsetWidth;
            const submenuHeight = submenu.offsetHeight;
            const preferredLeft = menuRect.right + 6;
            const left = preferredLeft + submenuWidth <= doc.defaultView.innerWidth - 6
                ? preferredLeft
                : Math.max(6, menuRect.left - submenuWidth - 6);
            submenu.style.left = left + 'px';
            submenu.style.top = Math.max(6, Math.min(toggleRect.top, doc.defaultView.innerHeight - submenuHeight - 6)) + 'px';
        };
        const openSubmenu = (submenuToggle) => {
            const submenuName = submenuToggle.dataset.itemSubmenuToggle;
            menu.querySelectorAll('[data-item-submenu-toggle]').forEach(candidate => {
                const isActive = candidate === submenuToggle;
                candidate.style.background = isActive ? 'rgba(255,255,255,.11)' : 'transparent';
                candidate.style.color = isActive ? '#fff' : '#ddd';
            });
            menu.querySelectorAll('[data-item-submenu]').forEach(submenu => {
                const shouldOpen = submenu.dataset.itemSubmenu === submenuName;
                submenu.style.display = shouldOpen ? 'block' : 'none';
                if (shouldOpen) positionSubmenu(submenu, submenuToggle);
            });
        };

        menu.addEventListener('mouseenter', () => {
            clearTimeout(mouseLeaveTimer);
            mouseLeaveTimer = null;
        });
        menu.addEventListener('mouseleave', () => {
            clearTimeout(mouseLeaveTimer);
            mouseLeaveTimer = setTimeout(closeMenu, 240);
        });
        menu.querySelectorAll('[data-item-submenu-toggle]').forEach(submenuToggle => {
            submenuToggle.addEventListener('mouseenter', () => openSubmenu(submenuToggle));
        });
        menu.querySelectorAll(':scope > button:not([data-item-submenu-toggle])').forEach(mainAction => {
            mainAction.addEventListener('mouseenter', closeSubmenus);
        });
        menu.querySelectorAll('[data-item-submenu]').forEach(submenu => {
            submenu.addEventListener('mouseenter', () => {
                clearTimeout(mouseLeaveTimer);
                mouseLeaveTimer = null;
            });
            submenu.addEventListener('mouseleave', () => {
                clearTimeout(mouseLeaveTimer);
                mouseLeaveTimer = setTimeout(closeMenu, 240);
            });
        });

        toggle.addEventListener('pointerdown', (event) => event.stopPropagation());
        toggle.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            doc.querySelectorAll(`.${prefix}-item-options-menu`).forEach(other => {
                if (other !== menu) other._closeItemMenu?.();
            });
            const opening = menu.style.display !== 'block';
            if (!opening) {
                closeMenu();
                return;
            }
            doc.body.appendChild(menu);
            menu.style.display = 'block';
            positionMenu();
            listenerBindTimer = setTimeout(() => {
                listenerBindTimer = null;
                doc.addEventListener('pointerdown', closeOnOutsidePointer, true);
                doc.addEventListener('focusin', closeOnOutsideFocus, true);
                doc.addEventListener('keydown', closeOnEscape, true);
                doc.addEventListener('scroll', closeOnOutsideScroll, true);
                doc.defaultView.addEventListener('blur', closeMenu);
            }, 0);
        });

        menu.addEventListener('pointerdown', (event) => event.stopPropagation());
        menu.addEventListener('click', async (event) => {
            const submenuToggle = event.target.closest('[data-item-submenu-toggle]');
            if (submenuToggle) {
                event.preventDefault();
                event.stopPropagation();
                openSubmenu(submenuToggle);
                return;
            }
            const option = event.target.closest('[data-item-action]');
            if (!option || option.disabled) return;
            event.preventDefault();
            event.stopPropagation();
            closeMenu();
            await onAction(option.dataset.itemAction, option.dataset.listId || null);
        });
    }

    async function runItemOptionsAction(action, index, targetListId, removeItem, refresh) {
        const items = PlaybackState.getActiveItems();
        const videoId = items[index];
        if (!videoId) return;

        const moveTargets = {
            'move-beginning': 0,
            'move-up': Math.max(0, index - 1),
            'move-down': Math.min(items.length - 1, index + 1),
            'move-end': items.length - 1
        };

        if (Object.hasOwn(moveTargets, action)) {
            await PlaybackState.reorderActiveItem(index, moveTargets[action]);
            refresh();
            return;
        }
        if (action === 'delete') {
            await removeItem(index);
            return;
        }
        if (['move-to-list', 'copy-to-list'].includes(action)
            && targetListId && PlaybackState.lists[targetListId]) {
            const source = PlaybackState.activeSource;
            const wasCurrent = videoId === PlaybackState.currentVideoId;
            await PlaybackState.listAppend(targetListId, videoId);
            if (action === 'copy-to-list') {
                refresh();
                return;
            }

            // Remove from the original source without navigating the player.
            // If the playing item was moved, make the destination list active
            // and keep the same video ID loaded in the existing iframe.
            const sourceItems = source === 'queue'
                ? PlaybackState.queue
                : PlaybackState.lists[source?.slice(5)]?.items;
            if (!sourceItems) return;
            const currentPos = sourceItems[index] === videoId ? index : sourceItems.indexOf(videoId);
            if (currentPos === -1) return;
            sourceItems.splice(currentPos, 1);

            if (wasCurrent) {
                PlaybackState.activeSource = `list:${targetListId}`;
                PlaybackState.currentIndex = PlaybackState.lists[targetListId].items.indexOf(videoId);
                PlaybackState.currentVideoId = videoId;
            } else {
                PlaybackState.currentIndex = PlaybackState.currentVideoId
                    ? sourceItems.indexOf(PlaybackState.currentVideoId)
                    : -1;
            }

            if (source?.startsWith('list:')) await PlaybackState.saveLists();
            PlaybackState.commitPlayback();
            refresh();
        }
    }

    // --- Dispatcher ---
    function openPreview(videoUrl) {
        if (!hasValidExtensionContext()) return;
        const urlObj = new URL(videoUrl, "https://www.youtube.com");
        // Use our robust extractor to ensure we catch shorts URLs too if passed here
        // (Although usually we extract before calling this, safe to re-check)
        const videoId = extractVideoId(videoUrl) || urlObj.searchParams.get("v");
        if (!videoId) return;

        console.log('[Preview] Opening video:', videoId, 'Strategy:', currentStrategy);
        PlaybackState.isPlaying = true;
        setTimeout(() => restoreFloatingPreviewControls(), 0);

        if (currentStrategy === 'zen') {
            openZenPopup(videoId);
        } else if (currentStrategy === 'pip') {
            openPiPWindow(videoId);
        } else {
            openEmbeddedProxy(videoId);
        }
    }

    let zenTabId = null;
    let previewRequest = 0;

    function closeOtherPreviewPlayers(mode) {
        previewRequest++;
        if (mode !== 'zen') {
            zenTabId = null;
            sendRuntimeMessageSafely({ action: 'closeZenPreview' });
        }
        if (mode !== 'embed') {
            const overlay = document.querySelector('.yt-preview-embed-overlay');
            if (overlay) {
                overlay.dispatchEvent(new Event('yt-preview-cleanup'));
                overlay.remove();
                PlaybackState.onStateChange = null;
            }
        }
        // Closing PiP to replace it must not clear the queue or offer restore.
        const pip = window.documentPictureInPicture?.window;
        if (pip) {
            if (pipRestoreUnloadHandler) {
                window.removeEventListener('pagehide', pipRestoreUnloadHandler);
                pipRestoreUnloadHandler = null;
            }
            PlaybackState.pipWindow = null;
            PlaybackState.onStateChange = null;
            pip.close();
        }
        return previewRequest;
    }

    // Strategy 1: Zen Popup (uses YouTube's native watch player)
    async function openZenPopup(videoId) {
        const request = ++previewRequest;
        const response = await sendRuntimeMessageSafely({ action: 'openZenPreview', videoId });
        if (request !== previewRequest) return;
        if (!response?.success) {
            PlaybackState.isPlaying = Boolean(PlaybackState.pipWindow || zenTabId != null
                || document.querySelector('.yt-preview-embed-overlay'));
            showNotification('Could not open the Zen window. Please try again.');
            return;
        }
        closeOtherPreviewPlayers('zen');
        zenTabId = response.tabId;
        closeYouTubeMiniPlayer();
        startMiniPlayerWatcher();
    }

    // Strategy 2: Picture-in-Picture (Always on Top)
    function focusOpenerWindow(pipWindow) {
        if (pipWindow.closed) return;
        pipWindow.blur();
        sendRuntimeMessageSafely({ action: 'focusYouTubeWindow' });
    }

    async function openPiPWindow(videoId) {
        // Check if Document PiP API is available
        if (!('documentPictureInPicture' in window)) {
            console.warn('[YouTube Preview] Document PiP API not available. Falling back to embedded proxy.');
            openEmbeddedProxy(videoId);
            return;
        }

        const request = closeOtherPreviewPlayers('pip');
        try {
            // Close YouTube's native mini player if active and start watching
            closeYouTubeMiniPlayer();
            startMiniPlayerWatcher();

            // Get size settings
            const size = getInitialSize(defSize);

            // Request PiP window
            const pipWindow = await window.documentPictureInPicture.requestWindow({
                width: size.width,
                height: size.height + 46
            });

            if (request !== previewRequest) {
                if (pipWindow !== PlaybackState.pipWindow) pipWindow.close();
                return;
            }

            // Store reference
            PlaybackState.pipWindow = pipWindow;
            PlaybackState.currentVideoId = videoId;

            // Build the proxy URL
            const embedSrc = getProxyUrl(videoId);

            // Build source dropdown options
            const sourceOptions = buildSourceOptions();

            // Inject styles and content into PiP window with controls
            pipWindow.document.write(`
                <!DOCTYPE html>
                <html>
                <head>
                    <meta charset="UTF-8">
                    <title>YouTube Preview</title>
                    <style>
                        * { margin: 0; padding: 0; box-sizing: border-box; }
                        html, body {
                            width: 100%;
                            height: 100%;
                            overflow: hidden;
                            background: #000;
                            font-family: Arial, sans-serif;
                        }
                        .pip-container {
                            display: flex;
                            flex-direction: column;
                            width: 100%;
                            height: 100%;
                            min-height: 0;
                            background: #090909;
                        }
                        .pip-video-surface {
                            flex: 1;
                            min-height: 0;
                            background: #000;
                        }
                        iframe {
                            display: block;
                            width: 100%;
                            height: 100%;
                            border: none;
                        }
                        .pip-control-bar {
                            flex: 0 0 46px;
                            height: 46px;
                            background: linear-gradient(180deg, #18181b 0%, #101012 100%);
                            border-top: 1px solid rgba(255, 255, 255, 0.08);
                            display: flex;
                            align-items: center;
                            justify-content: space-between;
                            padding: 0 10px;
                            box-shadow: 0 -8px 24px rgba(0, 0, 0, 0.18);
                        }
                        .pip-bar-left {
                            display: flex;
                            align-items: center;
                            gap: 6px;
                        }
                        .pip-bar-center {
                            display: flex;
                            align-items: center;
                            gap: 6px;
                        }
                        .pip-bar-right {
                            display: flex;
                            align-items: center;
                            gap: 6px;
                        }
                        .pip-bar-btn {
                            width: 32px;
                            height: 32px;
                            background: transparent;
                            border: 1px solid transparent;
                            color: #d8d8dc;
                            cursor: pointer;
                            padding: 7px;
                            border-radius: 9px;
                            transition: color .15s, background .15s, border-color .15s, transform .15s;
                            display: flex;
                            align-items: center;
                            justify-content: center;
                        }
                        .pip-bar-btn svg, .pip-list-toggle svg {
                            width: 17px;
                            height: 17px;
                            fill: none;
                            stroke: currentColor;
                            stroke-width: 1.8;
                            stroke-linecap: round;
                            stroke-linejoin: round;
                        }
                        .pip-bar-btn:hover:not(:disabled) {
                            color: #fff;
                            background: rgba(255, 255, 255, 0.08);
                            border-color: rgba(255, 255, 255, 0.08);
                        }
                        .pip-bar-btn:disabled {
                            opacity: 0.3;
                            cursor: not-allowed;
                        }
                        .pip-bar-btn.pip-toggle-btn {
                            opacity: 0.58;
                        }
                        .pip-bar-btn.pip-toggle-btn.active {
                            opacity: 1;
                            color: #ff4e55;
                            background: rgba(255, 54, 62, 0.1);
                        }
                        .pip-bar-btn.pip-play-pause {
                            width: 36px;
                            height: 36px;
                            color: #f2f2f4;
                            background: rgba(255, 255, 255, 0.08);
                            border-color: rgba(255, 255, 255, 0.1);
                            border-radius: 50%;
                            padding: 9px;
                        }
                        .pip-bar-btn.pip-play-pause:hover:not(:disabled) {
                            color: #fff;
                            background: rgba(255, 255, 255, 0.14);
                            border-color: rgba(255, 255, 255, 0.16);
                            transform: scale(1.04);
                        }
                        .pip-source-indicator {
                            position: relative;
                            background: rgba(255, 255, 255, 0.055);
                            border: 1px solid rgba(255, 255, 255, 0.08);
                            color: #ededf0;
                            padding: 7px 9px;
                            border-radius: 9px;
                            font-size: 11px;
                            cursor: pointer;
                            white-space: nowrap;
                        }
                        .pip-source-indicator:hover {
                            background: rgba(255, 255, 255, 0.1);
                        }
                        .pip-source-dropdown {
                            display: none;
                            position: absolute;
                            bottom: 100%;
                            left: 0;
                            padding-bottom: 6px; /* Hoverable bridge */
                            z-index: 100;
                        }
                        .pip-source-dropdown-inner {
                            background: rgba(28, 28, 28, 0.95);
                            border: 1px solid rgba(255, 255, 255, 0.2);
                            border-radius: 6px;
                            min-width: 120px;
                            box-shadow: 0 4px 12px rgba(0, 0, 0, 0.6);
                            overflow: hidden;
                        }
                        .pip-source-indicator:hover .pip-source-dropdown,
                        .pip-source-indicator:focus-within .pip-source-dropdown {
                            display: block;
                        }
                        button:focus-visible,
                        .pip-source-indicator:focus-visible,
                        .pip-sidebar-item:focus-visible {
                            outline: 2px solid #3ea6ff;
                            outline-offset: 2px;
                        }
                        dialog.yt-preview-modal {
                            padding: 0;
                            border: none;
                            background: transparent;
                            color: inherit;
                            max-width: calc(100vw - 24px);
                            max-height: calc(100vh - 24px);
                            overflow: visible;
                        }
                        dialog.yt-preview-modal:modal {
                            overscroll-behavior: contain;
                        }
                        dialog.yt-preview-modal::backdrop {
                            background: rgba(0, 0, 0, 0.68);
                            backdrop-filter: blur(4px);
                            overflow: hidden;
                            overscroll-behavior: contain;
                        }
                        .pip-source-item {
                            padding: 8px 12px;
                            color: white;
                            font-size: 11px;
                            cursor: pointer;
                            border: none;
                            background: none;
                            width: 100%;
                            text-align: left;
                            display: flex;
                            align-items: center;
                            justify-content: space-between;
                            gap: 8px;
                        }
                        .pip-source-item:hover {
                            background: rgba(255, 255, 255, 0.1);
                        }
                        .pip-source-item.active {
                            background: rgba(255, 0, 0, 0.3);
                        }
                        .pip-source-item.disabled {
                            opacity: 0.4;
                            cursor: not-allowed;
                        }
                        .pip-source-item.disabled:hover {
                            background: none;
                        }
                        .pip-source-name {
                            flex: 1;
                            overflow: hidden;
                            text-overflow: ellipsis;
                            white-space: nowrap;
                        }
                        .pip-source-actions {
                            display: none;
                            gap: 4px;
                        }
                        .pip-source-item:hover .pip-source-actions {
                            display: flex;
                        }
                        .pip-list-action {
                            background: none;
                            border: none;
                            color: rgba(255, 255, 255, 0.6);
                            cursor: pointer;
                            font-size: 10px;
                            padding: 2px 4px;
                            border-radius: 3px;
                            line-height: 1;
                        }
                        .pip-list-action:hover {
                            background: rgba(255, 255, 255, 0.2);
                            color: white;
                        }
                        .pip-list-action[data-action="delete"]:hover,
                        .pip-list-action[data-action="clear-queue"]:hover {
                            background: rgba(255, 0, 0, 0.4);
                            color: white;
                        }
                        .pip-queue-counter {
                            color: rgba(255, 255, 255, 0.7);
                            font-size: 11px;
                            white-space: nowrap;
                        }
                        /* Sidebar Panel */
                        .pip-main-wrapper {
                            display: flex;
                            width: 100%;
                            height: 100%;
                        }
                        .pip-player-area {
                            flex: 1;
                            position: relative;
                            min-width: 0;
                        }
                        .pip-sidebar {
                            width: 0;
                            background: #1a1a1a;
                            border-left: 1px solid #333;
                            overflow: hidden;
                            transition: width 0.2s ease;
                            display: flex;
                            flex-direction: column;
                        }
                        .pip-sidebar.open {
                            width: 200px;
                        }
                        .pip-sidebar-header {
                            padding: 8px 10px;
                            background: #252525;
                            border-bottom: 1px solid #333;
                            font-size: 11px;
                            font-weight: 600;
                            color: #fff;
                            display: flex;
                            justify-content: space-between;
                            align-items: center;
                            gap: 6px;
                        }
                        .pip-sidebar-heading {
                            min-width: 0;
                            flex: 1;
                            overflow: hidden;
                            text-overflow: ellipsis;
                            white-space: nowrap;
                        }
                        .pip-sidebar-source-wrap { position: relative; flex: 1; min-width: 0; }
                        button.pip-sidebar-heading {
                            width: 100%; padding: 4px 6px; border: 0; border-radius: 6px;
                            color: #fff; background: transparent; text-align: left; cursor: pointer;
                        }
                        button.pip-sidebar-heading:hover { background: rgba(255,255,255,.07); }
                        .pip-sidebar-source-menu {
                            display: none; position: absolute; top: 26px; left: 0; z-index: 21;
                            min-width: 150px; max-width: 190px; padding: 5px; background: #18181b;
                            border: 1px solid rgba(255,255,255,.1); border-radius: 8px;
                            box-shadow: 0 8px 24px rgba(0,0,0,.45);
                        }
                        .pip-sidebar-source-menu.open { display: block; }
                        .pip-sidebar-source-menu button {
                            width: 100%; padding: 7px 8px; border: 0; border-radius: 5px;
                            color: #ddd; background: transparent; text-align: left; font-size: 10px;
                            overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer;
                        }
                        .pip-sidebar-source-menu button:hover { color: #fff; background: rgba(255,255,255,.08); }
                        .pip-sidebar-source-menu button.active { color: #fff; background: rgba(255,78,85,.16); }
                        .pip-sidebar-menu-wrap { position: relative; }
                        .pip-sidebar-icon-btn {
                            width: 26px;
                            height: 26px;
                            padding: 5px;
                            color: #d8d8dc;
                            background: transparent;
                            border: 1px solid rgba(255,255,255,.1);
                            border-radius: 6px;
                            cursor: pointer;
                            display: grid;
                            place-items: center;
                        }
                        .pip-sidebar-icon-btn:hover { background: rgba(255,255,255,.08); color: #fff; }
                        .pip-sidebar-icon-btn svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
                        .pip-sidebar-menu {
                            display: none;
                            position: absolute;
                            top: 26px;
                            right: 0;
                            z-index: 20;
                            min-width: 142px;
                            padding: 5px;
                            background: #18181b;
                            border: 1px solid rgba(255,255,255,.1);
                            border-radius: 8px;
                            box-shadow: 0 8px 24px rgba(0,0,0,.45);
                        }
                        .pip-sidebar-menu.open { display: block; }
                        .pip-sidebar-menu button {
                            width: 100%; padding: 7px 8px; border: 0; border-radius: 5px;
                            color: #ddd; background: transparent; text-align: left; font-size: 10px; cursor: pointer;
                        }
                        .pip-sidebar-menu button:hover:not(:disabled) { background: rgba(255,255,255,.08); color: #fff; }
                        .pip-sidebar-menu button.danger { color: #ff7479; }
                        .pip-sidebar-menu button:disabled { opacity: .35; cursor: default; }
                        .pip-sidebar-menu-divider { height: 1px; margin: 4px; background: rgba(255,255,255,.08); }
                        .pip-sidebar-close {
                            background: none;
                            border: none;
                            color: #888;
                            cursor: pointer;
                            font-size: 14px;
                            padding: 0;
                            line-height: 1;
                        }
                        .pip-sidebar-close:hover {
                            color: #fff;
                        }
                        .pip-sidebar-list {
                            flex: 1;
                            overflow-y: auto;
                            overflow-x: hidden;
                        }
                        .pip-sidebar-list::-webkit-scrollbar {
                            width: 6px;
                        }
                        .pip-sidebar-list::-webkit-scrollbar-track {
                            background: #1a1a1a;
                        }
                        .pip-sidebar-list::-webkit-scrollbar-thumb {
                            background: #444;
                            border-radius: 3px;
                        }
                        .pip-sidebar-list::-webkit-scrollbar-thumb:hover {
                            background: #555;
                        }
                        .pip-sidebar-item {
                            display: flex;
                            align-items: center;
                            padding: 6px 8px;
                            gap: 8px;
                            cursor: pointer;
                            border-bottom: 1px solid #2a2a2a;
                            transition: background 0.15s;
                        }
                        .pip-sidebar-item:hover {
                            background: rgba(255, 255, 255, 0.1);
                        }
                        .pip-sidebar-item.active {
                            background: rgba(255, 0, 0, 0.2);
                        }
                        .pip-sidebar-item.dragging {
                            opacity: .38;
                        }
                        .pip-sidebar-item.drag-over {
                            box-shadow: inset 0 2px 0 #ff4e55;
                        }
                        .pip-sidebar-thumb {
                            width: 60px;
                            height: 34px;
                            background: #333;
                            border-radius: 3px;
                            flex-shrink: 0;
                            object-fit: cover;
                        }
                        .pip-sidebar-info {
                            flex: 1;
                            min-width: 0;
                            display: flex;
                            flex-direction: column;
                            gap: 2px;
                        }
                        .pip-sidebar-title {
                            font-size: 10px;
                            color: #fff;
                            overflow: hidden;
                            text-overflow: ellipsis;
                            display: -webkit-box;
                            -webkit-line-clamp: 2;
                            -webkit-box-orient: vertical;
                            line-height: 1.3;
                        }
                        .pip-item-menu-toggle {
                            background: none;
                            border: none;
                            color: #666;
                            cursor: pointer;
                            font-size: 18px;
                            padding: 4px;
                            opacity: 0;
                            transition: opacity 0.15s;
                        }
                        .pip-sidebar-item:hover .pip-item-menu-toggle,
                        .pip-item-menu-toggle:focus {
                            opacity: 1;
                        }
                        .pip-item-options-menu button:hover:not(:disabled) {
                            color: #fff !important;
                            background: rgba(255,255,255,.08) !important;
                        }
                        .pip-item-options-menu button:disabled {
                            opacity: .35;
                            cursor: default !important;
                        }
                        .pip-sidebar-empty {
                            padding: 20px;
                            text-align: center;
                            color: #666;
                            font-size: 11px;
                        }
                        .pip-list-toggle {
                            width: 32px;
                            height: 32px;
                            display: grid;
                            place-items: center;
                            background: transparent;
                            border: 1px solid transparent;
                            color: #d8d8dc;
                            cursor: pointer;
                            padding: 7px;
                            border-radius: 9px;
                        }
                        .pip-list-toggle:hover {
                            color: #fff;
                            background: rgba(255, 255, 255, 0.08);
                        }
                    </style>
                </head>
                <body>
                    <div class="pip-main-wrapper">
                        <div class="pip-player-area">
                            <div class="pip-container">
                                <div class="pip-video-surface">
                                    <iframe id="pip-iframe"
                                        title="YouTube Preview Player"
                                        src="${escapeHTML(embedSrc)}"
                                        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                                        allowfullscreen>
                                    </iframe>
                                </div>
                                <div class="pip-control-bar">
                                    <div class="pip-bar-left">
                                        <div class="pip-source-indicator" id="pip-source" tabindex="0" aria-label="Switch playback source">
                                            ${escapeHTML(PlaybackState.getActiveSourceName())} ▼
                                            <div class="pip-source-dropdown" id="pip-source-dropdown">
                                                ${sourceOptions}
                                            </div>
                                        </div>
                                        <button type="button" class="pip-list-toggle" id="pip-list-toggle" title="Show playlist" aria-label="Show playlist" aria-expanded="false">${controlIcon('list')}</button>
                                    </div>
                                    <div class="pip-bar-center">
                                        <button type="button" class="pip-bar-btn" id="pip-prev" title="Previous" aria-label="Previous">${controlIcon('previous')}</button>
                                        <button type="button" class="pip-bar-btn pip-play-pause" id="pip-pause" title="Pause" aria-label="Pause">${controlIcon('pause')}</button>
                                        <button type="button" class="pip-bar-btn" id="pip-next" title="Next" aria-label="Next">${controlIcon('next')}</button>
                                    </div>
                                    <div class="pip-bar-right">
                                        <button type="button" class="pip-bar-btn pip-toggle-btn ${shuffleMode ? 'active' : ''}" id="pip-shuffle" title="Shuffle" aria-label="Shuffle" aria-pressed="${shuffleMode}">${controlIcon('shuffle')}</button>
                                        <button type="button" class="pip-bar-btn pip-toggle-btn ${repeatMode ? 'active' : ''}" id="pip-repeat" title="Repeat" aria-label="Repeat" aria-pressed="${repeatMode}">${controlIcon('repeat')}</button>
                                        <span class="pip-queue-counter" id="pip-counter">${PlaybackState.getPositionInfo() || ''}</span>
                                        <button type="button" class="pip-bar-btn" id="pip-focus-tab" title="Focus YouTube tab" aria-label="Focus YouTube tab">${controlIcon('focus')}</button>
                                    </div>
                                </div>
                            </div>
                        </div>
                        <div class="pip-sidebar" id="pip-sidebar">
                            <div class="pip-sidebar-header">
                                <div class="pip-sidebar-source-wrap">
                                    <button type="button" class="pip-sidebar-heading" id="pip-sidebar-title" title="Switch list">Playlist ▾</button>
                                    <div class="pip-sidebar-source-menu" id="pip-sidebar-source-menu"></div>
                                </div>
                                <div class="pip-sidebar-menu-wrap">
                                    <button type="button" class="pip-sidebar-icon-btn" id="pip-sidebar-menu-toggle" title="List options" aria-label="List options">${controlIcon('gear')}</button>
                                    <div class="pip-sidebar-menu" id="pip-sidebar-menu">
                                        <button type="button" data-action="sort" data-sort="title-asc">Sort A–Z</button>
                                        <button type="button" data-action="sort" data-sort="title-desc">Sort Z–A</button>
                                        <div class="pip-sidebar-menu-divider"></div>
                                        <button type="button" data-action="rename">Rename list</button>
                                        <button type="button" data-action="clear">Clear list</button>
                                        <button type="button" class="danger" data-action="delete">Delete list</button>
                                    </div>
                                </div>
                                <button type="button" class="pip-sidebar-close pip-sidebar-icon-btn" id="pip-sidebar-close" title="Close list" aria-label="Close list">${controlIcon('chevronRight')}</button>
                            </div>
                            <div class="pip-sidebar-list" id="pip-sidebar-list">
                            </div>
                        </div>
                    </div>
                </body>
                </html>
            `);
            pipWindow.document.close();

            // Setup PiP control handlers
            setupPiPControls(pipWindow);

            let openerUnloading = false;
            if (pipRestoreUnloadHandler) {
                window.removeEventListener('pagehide', pipRestoreUnloadHandler);
            }
            pipRestoreUnloadHandler = () => {
                if (PlaybackState.pipWindow !== pipWindow) return;
                openerUnloading = true;
                if (!PlaybackState.currentVideoId) return;
                sendRuntimeMessageSafely({
                    action: 'rememberPiPRestore',
                    state: {
                        videoId: PlaybackState.currentVideoId,
                        source: PlaybackState.activeSource,
                        index: PlaybackState.currentIndex,
                        timestamp: Date.now()
                    }
                });
            };
            // beforeunload can be cancelled. Only an actual page departure
            // preserves the queue and records a preview to restore.
            window.addEventListener('pagehide', pipRestoreUnloadHandler);

            // Handle window close
            pipWindow.addEventListener('pagehide', () => {
                // An old window can finish closing after its replacement opens.
                if (PlaybackState.pipWindow !== pipWindow) return;
                console.log('[YouTube Preview] PiP window closed');
                if (pipRestoreUnloadHandler) {
                    window.removeEventListener('pagehide', pipRestoreUnloadHandler);
                    pipRestoreUnloadHandler = null;
                }
                PlaybackState.pipWindow = null;
                PlaybackState.isPlaying = false;
                PlaybackState.onStateChange = null; // Clear callback
                stopMiniPlayerWatcher(); // Stop watching for mini player
                if (!openerUnloading) {
                    // Flush edits already requested before clearing the queue.
                    // The worker checks the latest setting and serializes this
                    // with writes from other YouTube tabs.
                    PlaybackState.writeChain.catch(() => {}).then(() =>
                        sendRuntimeMessageSafely({ action: 'pipClosed' })
                    ).then(response => {
                        if (response?.state) PlaybackState.applyStoredState(response.state);
                    }).catch(error => {
                        console.warn('[YouTube Preview] Could not clear queue after PiP closed:', error);
                    });
                }
            });

        } catch (error) {
            if (request !== previewRequest) return;
            console.error('[YouTube Preview] Failed to open PiP window:', error);
            openEmbeddedProxy(videoId);
        }
    }

    // Build source options HTML for PiP
    function buildSourceOptions() {
        const activeSource = PlaybackState.activeSource;
        const queueCount = PlaybackState.queue.length;
        let html = `<div class="pip-source-dropdown-inner">
            <div class="pip-source-item ${activeSource === 'queue' ? 'active' : ''}" data-source="queue">
                <span class="pip-source-name">Queue ${queueCount > 0 ? `(${queueCount})` : ''}</span>
                ${queueCount > 0 ? `<span class="pip-source-actions">
                    <button class="pip-list-action" data-action="clear-queue" title="Clear queue">🗑</button>
                </span>` : ''}
            </div>
        `;

        Object.keys(PlaybackState.lists).forEach(id => {
            const list = PlaybackState.lists[id];
            const safeId = escapeHTML(id);
            const isActive = activeSource === `list:${id}`;
            const isEmpty = list.items.length === 0;
            html += `
                <div class="pip-source-item ${isActive ? 'active' : ''} ${isEmpty ? 'disabled' : ''}" data-source="list:${safeId}">
                    <span class="pip-source-name">${escapeHTML(list.name)} ${isEmpty ? '(empty)' : `(${list.items.length})`}</span>
                    <span class="pip-source-actions">
                        <button type="button" class="pip-list-action" data-action="rename" data-list-id="${safeId}" title="Rename" aria-label="Rename ${escapeHTML(list.name)}">✎</button>
                        <button type="button" class="pip-list-action" data-action="delete" data-list-id="${safeId}" title="Delete" aria-label="Delete ${escapeHTML(list.name)}">✕</button>
                    </span>
                </div>
            `;
        });

        html += `</div>`;
        return html;
    }

    // Setup PiP window controls
    function setupPiPControls(pipWindow) {
        const doc = pipWindow.document;
        const prevBtn = doc.getElementById('pip-prev');
        const nextBtn = doc.getElementById('pip-next');
        const pauseBtn = doc.getElementById('pip-pause');
        const iframe = doc.getElementById('pip-iframe');
        let isPaused = false;

        function setPausedState(paused) {
            isPaused = Boolean(paused);
            pauseBtn.innerHTML = controlIcon(isPaused ? 'play' : 'pause');
            pauseBtn.title = isPaused ? 'Play' : 'Pause';
            pauseBtn.setAttribute('aria-label', pauseBtn.title);
        }

        // Update button states
        function updateNavButtons() {
            prevBtn.disabled = !PlaybackState.hasPrevious();
            nextBtn.disabled = !PlaybackState.hasNext();

            const counter = doc.getElementById('pip-counter');
            const posInfo = PlaybackState.getPositionInfo();
            counter.textContent = posInfo || '';

            const sourceIndicator = doc.getElementById('pip-source');
            sourceIndicator.innerHTML = `${escapeHTML(PlaybackState.getActiveSourceName())} ▼
                <div class="pip-source-dropdown" id="pip-source-dropdown">
                    ${buildSourceOptions()}
                </div>
            `;
            // Re-attach source events
            attachSourceEvents();

            // Update shuffle/repeat button states
            const shuffleBtnEl = doc.getElementById('pip-shuffle');
            const repeatBtnEl = doc.getElementById('pip-repeat');
            if (shuffleBtnEl) {
                shuffleBtnEl.classList.toggle('active', shuffleMode);
                shuffleBtnEl.setAttribute('aria-pressed', String(Boolean(shuffleMode)));
            }
            if (repeatBtnEl) {
                repeatBtnEl.classList.toggle('active', repeatMode);
                repeatBtnEl.setAttribute('aria-pressed', String(Boolean(repeatMode)));
            }
        }

        // Navigate to video
        function navigateToVideo(videoId) {
            console.log('[Nav] Navigating to:', videoId);
            if (videoId) {
                PlaybackState.currentVideoId = videoId;
                setPausedState(false);
                loadVideoWithoutReplacingFrame(iframe, videoId);
                updateNavButtons();
                updateSidebar();
            } else {
                console.log('[Nav] No video ID, nothing to navigate');
            }
        }

        // Navigation handlers
        prevBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            console.log('[Nav] Prev clicked. Current state:', {
                source: PlaybackState.activeSource,
                index: PlaybackState.currentIndex,
                items: PlaybackState.getActiveItems()
            });
            const videoId = PlaybackState.previous();
            navigateToVideo(videoId);
        });

        nextBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            console.log('[Nav] Next clicked. Current state:', {
                source: PlaybackState.activeSource,
                index: PlaybackState.currentIndex,
                items: PlaybackState.getActiveItems()
            });
            const videoId = PlaybackState.next();
            navigateToVideo(videoId);
        });

        // Pause/Play handler - uses postMessage to communicate with iframe
        // NOTE: This requires the proxy page to listen for these messages
        pauseBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            console.log('[Pause] Button clicked, sending:', isPaused ? 'play' : 'pause');
            // Send message to iframe to toggle play/pause
            try {
                iframe.contentWindow.postMessage(
                    { action: isPaused ? 'play' : 'pause' },
                    getProxyOrigin(PlaybackState.currentVideoId)
                );
            } catch (err) {
                console.warn('[Pause] postMessage failed:', err);
            }
            setPausedState(!isPaused);
        });

        // Shuffle toggle handler
        const shuffleBtn = doc.getElementById('pip-shuffle');
        shuffleBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            shuffleMode = !shuffleMode;
            shuffleBtn.classList.toggle('active', shuffleMode);
            // Save to storage
            saveLocalStateSafely({ shuffleMode });
            updateNavButtons();
        });

        // Repeat toggle handler
        const repeatBtn = doc.getElementById('pip-repeat');
        repeatBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            repeatMode = !repeatMode;
            repeatBtn.classList.toggle('active', repeatMode);
            // Save to storage
            saveLocalStateSafely({ repeatMode });
            updateNavButtons();
        });

        // Focus YouTube tab handler (keeps PiP open)
        const focusTabBtn = doc.getElementById('pip-focus-tab');
        focusTabBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            focusOpenerWindow(pipWindow);
        });

        // Source selection handler using event delegation
        function attachSourceEvents() {
            const dropdown = doc.getElementById('pip-source-dropdown');
            if (!dropdown) return;

            // Remove old listener if exists (by replacing the element with a clone)
            const newDropdown = dropdown.cloneNode(true);
            dropdown.parentNode.replaceChild(newDropdown, dropdown);

            // Use event delegation for all clicks in dropdown
            newDropdown.addEventListener('click', (e) => {
                const target = e.target;

                // Check if clicking on delete button
                const deleteBtn = target.closest('.pip-list-action[data-action="delete"]');
                if (deleteBtn) {
                    e.preventDefault();
                    e.stopPropagation();

                    const listId = deleteBtn.dataset.listId;
                    const list = PlaybackState.lists[listId];
                    if (!list) return;

                    const item = deleteBtn.closest('.pip-source-item');
                    const nameSpan = item.querySelector('.pip-source-name');
                    const actionsSpan = item.querySelector('.pip-source-actions');

                    // Hide name and actions, show confirmation
                    nameSpan.style.display = 'none';
                    actionsSpan.style.display = 'none';

                    // Create confirmation UI
                    const confirmDiv = doc.createElement('div');
                    confirmDiv.className = 'pip-delete-confirm';
                    confirmDiv.style.cssText = `
                        display: flex;
                        align-items: center;
                        gap: 6px;
                        flex: 1;
                    `;
                    confirmDiv.innerHTML = `
                        <span style="font-size: 10px; color: #ff6b6b;">Delete?</span>
                        <button class="pip-confirm-yes" style="
                            background: #cc0000;
                            border: none;
                            color: white;
                            padding: 2px 8px;
                            border-radius: 3px;
                            font-size: 10px;
                            cursor: pointer;
                        ">Yes</button>
                        <button class="pip-confirm-no" style="
                            background: rgba(255,255,255,0.2);
                            border: none;
                            color: white;
                            padding: 2px 8px;
                            border-radius: 3px;
                            font-size: 10px;
                            cursor: pointer;
                        ">No</button>
                    `;

                    item.insertBefore(confirmDiv, actionsSpan);

                    // Handle confirmation clicks
                    confirmDiv.querySelector('.pip-confirm-yes').addEventListener('click', (ev) => {
                        ev.stopPropagation();
                        PlaybackState.deleteList(listId).then(() => {
                            updateNavButtons();
                        });
                    });

                    confirmDiv.querySelector('.pip-confirm-no').addEventListener('click', (ev) => {
                        ev.stopPropagation();
                        // Restore original UI
                        confirmDiv.remove();
                        nameSpan.style.display = '';
                        actionsSpan.style.display = '';
                    });

                    return;
                }

                // Check if clicking on clear queue button
                const clearQueueBtn = target.closest('.pip-list-action[data-action="clear-queue"]');
                if (clearQueueBtn) {
                    e.preventDefault();
                    e.stopPropagation();

                    // Persist queue removal without clobbering an active saved list
                    PlaybackState.clearQueue();
                    updateNavButtons();
                    if (typeof showNotification === 'function') showNotification('Queue cleared');

                    return;
                }

                // Check if clicking on rename button
                const renameBtn = target.closest('.pip-list-action[data-action="rename"]');
                if (renameBtn) {
                    e.stopPropagation();

                    const listId = renameBtn.dataset.listId;
                    const list = PlaybackState.lists[listId];
                    if (!list) return;

                    const item = renameBtn.closest('.pip-source-item');
                    const nameSpan = item.querySelector('.pip-source-name');
                    const actionsSpan = item.querySelector('.pip-source-actions');

                    // Hide name and actions, show input
                    nameSpan.style.display = 'none';
                    actionsSpan.style.display = 'none';

                    // Create input
                    const input = doc.createElement('input');
                    input.type = 'text';
                    input.value = list.name;
                    input.className = 'pip-rename-input';
                    input.setAttribute('aria-label', 'Rename list');
                    input.style.cssText = `
                        flex: 1;
                        background: rgba(255,255,255,0.1);
                        border: 1px solid rgba(255,255,255,0.3);
                        border-radius: 3px;
                        color: white;
                        font-size: 11px;
                        padding: 4px 6px;
                    `;

                    // Prevent click from bubbling
                    input.addEventListener('click', (ev) => {
                        ev.stopPropagation();
                    });

                    item.insertBefore(input, actionsSpan);
                    input.focus();
                    input.select();

                    let renameFinished = false;
                    // Save on Enter or blur (unless cancelled via Escape)
                    const saveRename = async () => {
                        if (renameFinished) return;
                        renameFinished = true;
                        const newName = input.value.trim();
                        if (newName && newName !== list.name) {
                            await PlaybackState.renameList(listId, newName);
                        }
                        updateNavButtons();
                    };

                    input.addEventListener('keydown', (ev) => {
                        if (ev.key === 'Enter') {
                            ev.preventDefault();
                            if (ev.isComposing || ev.keyCode === 229) return;
                            saveRename();
                        } else if (ev.key === 'Escape') {
                            ev.preventDefault();
                            renameFinished = true;
                            updateNavButtons();
                        }
                    });

                    input.addEventListener('blur', saveRename);
                    return;
                }

                // Check if clicking on input
                if (target.tagName === 'INPUT') {
                    e.stopPropagation();
                    return;
                }

                // Check if clicking on source item (not action buttons)
                const sourceItem = target.closest('.pip-source-item');
                if (sourceItem && !target.closest('.pip-list-action')) {
                    e.stopPropagation();

                    // Prevent selecting disabled (empty) lists
                    if (sourceItem.classList.contains('disabled')) {
                        return;
                    }

                    const source = sourceItem.dataset.source;
                    PlaybackState.switchSource(source);

                    const items = PlaybackState.getActiveItems();
                    if (items.length > 0) {
                        navigateToVideo(items[0]);
                    }
                    updateNavButtons();
                }
            });
        }

        attachSourceEvents();
        updateNavButtons();

        // Register callback for external queue/list changes
        PlaybackState.onStateChange = () => {
            console.log('[PiP] State changed, updating UI');
            updateNavButtons();
        };

        // Listen for playback events from proxy iframe (auto-play next & play/pause sync)
        // Note: The iframe posts to its parent, which is the PiP window
        pipWindow.addEventListener('message', (e) => {
            if (e.source !== iframe.contentWindow || !e.data) return;
            const expectedOrigin = getProxyOrigin(PlaybackState.currentVideoId);
            if (expectedOrigin !== '*' && e.origin && e.origin !== expectedOrigin) return;

            if (e.data.action === 'videoEnded') {
                console.log('[AutoPlay] Video ended, checking for next...');
                const nextVideoId = PlaybackState.next();
                if (nextVideoId) {
                    console.log('[AutoPlay] Playing next video:', nextVideoId);
                    navigateToVideo(nextVideoId);
                } else {
                    setPausedState(true);
                    console.log('[AutoPlay] No more videos in queue/list');
                }
            } else if (e.data.action === 'playbackState') {
                if (e.data.state === 'playing') setPausedState(false);
                else if (e.data.state === 'paused') setPausedState(true);
            }
        });

        // ===== SIDEBAR FUNCTIONALITY =====
        const sidebar = doc.getElementById('pip-sidebar');
        const sidebarList = doc.getElementById('pip-sidebar-list');
        const sidebarTitle = doc.getElementById('pip-sidebar-title');
        const sidebarSourceMenu = doc.getElementById('pip-sidebar-source-menu');
        const sidebarSourceWrap = sidebarTitle.closest('.pip-sidebar-source-wrap');
        const sidebarMenuToggle = doc.getElementById('pip-sidebar-menu-toggle');
        const sidebarMenu = doc.getElementById('pip-sidebar-menu');
        const sidebarMenuWrap = sidebarMenuToggle.closest('.pip-sidebar-menu-wrap');
        const listToggle = doc.getElementById('pip-list-toggle');
        const sidebarClose = doc.getElementById('pip-sidebar-close');

        // Toggle sidebar
        listToggle.addEventListener('click', (e) => {
            e.stopPropagation();
            sidebar.classList.toggle('open');
            const isOpen = sidebar.classList.contains('open');
            listToggle.setAttribute('aria-expanded', String(isOpen));
            if (isOpen) {
                updateSidebar();
            }
        });

        // Close sidebar
        sidebarClose.addEventListener('click', (e) => {
            e.stopPropagation();
            sidebar.classList.remove('open');
            listToggle.setAttribute('aria-expanded', 'false');
        });

        sidebarTitle.addEventListener('click', (e) => {
            e.stopPropagation();
            let html = `<button type="button" data-source="queue" class="${PlaybackState.activeSource === 'queue' ? 'active' : ''}">Queue (${PlaybackState.queue.length})</button>`;
            Object.entries(PlaybackState.lists).forEach(([id, list]) => {
                html += `<button type="button" data-source="list:${escapeHTML(id)}" class="${PlaybackState.activeSource === `list:${id}` ? 'active' : ''}">${escapeHTML(list.name)} (${list.items.length})</button>`;
            });
            sidebarSourceMenu.innerHTML = html;
            sidebarSourceMenu.classList.toggle('open');
        });
        setupDelayedMenuClose(sidebarSourceWrap, sidebarSourceMenu);
        sidebarSourceMenu.addEventListener('click', (e) => {
            e.stopPropagation();
            const button = e.target.closest('[data-source]');
            if (!button) return;
            PlaybackState.switchSource(button.dataset.source);
            const firstVideo = PlaybackState.getActiveItems()[0];
            if (firstVideo) navigateToVideo(firstVideo);
            sidebarSourceMenu.classList.remove('open');
            updateSidebar();
            updateNavButtons();
        });

        sidebarMenuToggle.addEventListener('click', (e) => {
            e.stopPropagation();
            const deleteButton = sidebarMenu.querySelector('[data-action="delete"]');
            const renameButton = sidebarMenu.querySelector('[data-action="rename"]');
            const clearButton = sidebarMenu.querySelector('[data-action="clear"]');
            const isList = PlaybackState.activeSource?.startsWith('list:');
            deleteButton.disabled = !isList;
            renameButton.disabled = !isList;
            clearButton.textContent = PlaybackState.activeSource === 'queue' ? 'Clear queue' : 'Clear list';
            sidebarMenu.classList.toggle('open');
        });
        setupDelayedMenuClose(sidebarMenuWrap, sidebarMenu);

        sidebarMenu.addEventListener('click', async (e) => {
            e.stopPropagation();
            const button = e.target.closest('[data-action]');
            if (!button || button.disabled) return;
            const action = button.dataset.action;
            if (action === 'sort') {
                await fetchTitlesInBatches(PlaybackState.getActiveItems(), {
                    onTitle: (videoId, title) => { titleCache[videoId] = title; },
                    shouldContinue: () => !pipWindow.closed
                });
                await PlaybackState.sortActiveItems(button.dataset.sort);
            } else if (action === 'rename' && PlaybackState.activeSource?.startsWith('list:')) {
                const listId = PlaybackState.activeSource.slice(5);
                const currentName = PlaybackState.lists[listId]?.name || '';
                const newName = await showHtmlPrompt(doc, {
                    title: 'Rename list',
                    message: 'Enter a new name for the list.',
                    defaultValue: currentName,
                    confirmLabel: 'Save'
                });
                if (newName && newName !== currentName) await PlaybackState.renameList(listId, newName);
            } else if (action === 'clear') {
                const label = PlaybackState.activeSource === 'queue' ? 'the queue' : 'this list';
                const confirmed = await showHtmlConfirm(doc, {
                    title: 'Clear contents',
                    message: `Clear ${label}? This action cannot be undone.`,
                    confirmLabel: 'Clear',
                    danger: true
                });
                if (confirmed) await PlaybackState.clearActiveItems();
            } else if (action === 'delete' && PlaybackState.activeSource?.startsWith('list:')) {
                const listId = PlaybackState.activeSource.slice(5);
                const confirmed = await showHtmlConfirm(doc, {
                    title: 'Delete list',
                    message: `Delete "${PlaybackState.lists[listId]?.name || 'list'}"? This action cannot be undone.`,
                    confirmLabel: 'Delete',
                    danger: true
                });
                if (confirmed) {
                    await PlaybackState.deleteList(listId);
                }
            }
            sidebarMenu.classList.remove('open');
            updateSidebar();
            updateNavButtons();
        });

        // Get YouTube thumbnail URL
        function getThumbUrl(videoId) {
            return `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
        }

        // Video title cache
        const titleCache = {};

        // Update sidebar content
        function updateSidebar() {
            doc.querySelectorAll('.pip-item-options-menu').forEach(menu => menu._closeItemMenu?.());
            const items = PlaybackState.getActiveItems();
            sidebarTitle.textContent = `${PlaybackState.getActiveSourceName()} ▾`;

            if (items.length === 0) {
                sidebarList.innerHTML = '<div class="pip-sidebar-empty">No videos</div>';
                return;
            }

            let html = '';
            items.forEach((videoId, index) => {
                const isActive = index === PlaybackState.currentIndex;
                // Check local cache, then persistent storage
                const cachedTitle = titleCache[videoId] || PlaybackState.getVideoTitle(videoId);
                if (cachedTitle && !titleCache[videoId]) {
                    titleCache[videoId] = cachedTitle; // Populate local cache
                }
                html += `
                    <div class="pip-sidebar-item ${isActive ? 'active' : ''}" role="button" tabindex="0" draggable="true" data-index="${index}" data-video-id="${videoId}">
                        <img class="pip-sidebar-thumb" src="${getThumbUrl(videoId)}" alt="">
                        <div class="pip-sidebar-info">
                            <span class="pip-sidebar-title" data-video-id="${escapeHTML(videoId)}">${escapeHTML(cachedTitle || 'Loading...')}</span>
                        </div>
                        ${buildItemOptionsMenu('pip', index, items.length)}
                    </div>
                `;
            });
            sidebarList.innerHTML = html;

            // Fetch missing titles with bounded concurrency and batched storage writes
            const missingIds = items.filter(videoId => !titleCache[videoId]);
            if (missingIds.length && typeof fetchTitlesInBatches === 'function') {
                fetchTitlesInBatches(missingIds, {
                    shouldContinue: () => !pipWindow.closed,
                    onTitle: (videoId, title) => {
                        titleCache[videoId] = title;
                        const titleEl = sidebarList.querySelector(`.pip-sidebar-title[data-video-id="${videoId}"]`);
                        if (titleEl) titleEl.textContent = title;
                    }
                });
            }

            // Attach event listeners
            sidebarList.querySelectorAll('.pip-sidebar-item').forEach(item => {
                item.addEventListener('click', (e) => {
                    if (e.target.closest('.pip-item-menu-wrap')) return;
                    const index = parseInt(item.dataset.index);
                    const videoId = item.dataset.videoId;
                    PlaybackState.currentIndex = index;
                    PlaybackState.currentVideoId = videoId;
                    PlaybackState.commitPlayback();
                    navigateToVideo(videoId);
                    updateSidebar();
                });
                item.addEventListener('keydown', (e) => {
                    if (e.target !== item) return;
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        item.click();
                    } else if (e.key === ' ') {
                        e.preventDefault();
                    }
                });
                item.addEventListener('keyup', (e) => {
                    if (e.target === item && e.key === ' ') {
                        item.click();
                    }
                });
                item.addEventListener('dragstart', (e) => {
                    item.classList.add('dragging');
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', item.dataset.index);
                });
                item.addEventListener('dragover', (e) => {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    item.classList.add('drag-over');
                });
                item.addEventListener('dragleave', () => item.classList.remove('drag-over'));
                item.addEventListener('drop', async (e) => {
                    e.preventDefault();
                    const fromIndex = Number.parseInt(e.dataTransfer.getData('text/plain'), 10);
                    const toIndex = Number.parseInt(item.dataset.index, 10);
                    await PlaybackState.reorderActiveItem(fromIndex, toIndex);
                    updateSidebar();
                    updateNavButtons();
                });
                item.addEventListener('dragend', () => {
                    sidebarList.querySelectorAll('.dragging, .drag-over').forEach(el => {
                        el.classList.remove('dragging', 'drag-over');
                    });
                });
                bindItemOptionsMenu(doc, item, 'pip', async (action, targetListId) => {
                    const index = Number.parseInt(item.dataset.index, 10);
                    await runItemOptionsAction(action, index, targetListId, removeFromSource, () => {
                        updateSidebar();
                        updateNavButtons();
                    });
                });
            });

            // Scroll active item into view
            const activeItem = sidebarList.querySelector('.pip-sidebar-item.active');
            if (activeItem) {
                activeItem.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            }
        }

        // Remove item from current source
        async function removeFromSource(index) {
            const source = PlaybackState.activeSource;
            if (source === 'queue') {
                PlaybackState.queue.splice(index, 1);
                // Adjust currentIndex if needed
                if (index < PlaybackState.currentIndex) {
                    PlaybackState.currentIndex--;
                } else if (index === PlaybackState.currentIndex) {
                    // Current video was removed
                    if (PlaybackState.queue.length === 0) {
                        PlaybackState.currentIndex = -1;
                        PlaybackState.currentVideoId = null;
                    } else if (index >= PlaybackState.queue.length) {
                        PlaybackState.currentIndex = PlaybackState.queue.length - 1;
                        PlaybackState.currentVideoId = PlaybackState.queue[PlaybackState.currentIndex];
                        navigateToVideo(PlaybackState.currentVideoId);
                    } else {
                        PlaybackState.currentVideoId = PlaybackState.queue[index];
                        navigateToVideo(PlaybackState.currentVideoId);
                    }
                }
            } else if (source && source.startsWith('list:')) {
                const listId = source.replace('list:', '');
                const list = PlaybackState.lists[listId];
                if (list) {
                    list.items.splice(index, 1);
                    // Adjust currentIndex if needed
                    if (index < PlaybackState.currentIndex) {
                        PlaybackState.currentIndex--;
                    } else if (index === PlaybackState.currentIndex) {
                        if (list.items.length === 0) {
                            PlaybackState.currentIndex = -1;
                            PlaybackState.currentVideoId = null;
                        } else if (index >= list.items.length) {
                            PlaybackState.currentIndex = list.items.length - 1;
                            PlaybackState.currentVideoId = list.items[PlaybackState.currentIndex];
                            navigateToVideo(PlaybackState.currentVideoId);
                        } else {
                            PlaybackState.currentVideoId = list.items[index];
                            navigateToVideo(PlaybackState.currentVideoId);
                        }
                    }
                }
            }
            PlaybackState.commitPlayback();
            updateSidebar();
            updateNavButtons();
        }

        // Update callback to also refresh sidebar
        PlaybackState.onStateChange = () => {
            console.log('[PiP] State changed, updating UI');
            updateNavButtons();
            if (sidebar.classList.contains('open')) {
                updateSidebar();
            }
        };
    }

    // Strategy 3: Embedded Proxy
    function openEmbeddedProxy(videoId) {
        closeOtherPreviewPlayers('embed');

        // Close YouTube's native mini player if active and start watching
        closeYouTubeMiniPlayer();
        startMiniPlayerWatcher();

        const embedSrc = getProxyUrl(videoId);

        // Check for existing overlay
        const existingOverlay = document.querySelector('.yt-preview-embed-overlay');

        if (existingOverlay) {
            // Reuse existing overlay: Just update the Iframe and sync controls
            const iframe = existingOverlay.querySelector('iframe');
            if (iframe && existingOverlay._setPausedState) {
                loadVideoWithoutReplacingFrame(iframe, videoId);
                PlaybackState.currentVideoId = videoId;
                existingOverlay._setPausedState?.(false);
                updateEmbedControls(existingOverlay);
                existingOverlay._updateEmbedSidebar?.();
                return; // Done
            } else {
                // Rebuild an incomplete overlay or one owned by an invalidated script.
                existingOverlay.dispatchEvent(new Event('yt-preview-cleanup'));
                existingOverlay.remove();
            }
        }

        // Create New Overlay
        const overlay = document.createElement('div');
        overlay.className = 'yt-preview-embed-overlay';

        // Calculate Layout
        const size = getInitialSize(defSize);
        const pos = getInitialPosition(defPos, size.width, size.height);

        Object.assign(overlay.style, {
            position: 'fixed',
            zIndex: Z_INDEX_POPUP, backgroundColor: 'black', boxShadow: '0 4px 12px rgba(0,0,0,0.5)',
            borderRadius: '8px', overflow: 'hidden', display: 'flex', flexDirection: 'column',
            border: '1px solid #333',
            resize: 'both',
            minWidth: '300px',
            minHeight: '200px',
            // Dynamic Props
            width: size.width + 'px',
            height: (size.height + 76) + 'px',
            ...pos
        });

        // Header with drag and close
        const header = document.createElement('div');
        Object.assign(header.style, {
            height: '30px', background: '#202020', display: 'flex', justifyContent: 'flex-end', alignItems: 'center', cursor: 'move'
        });

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.textContent = '×';
        closeBtn.title = 'Close preview';
        closeBtn.setAttribute('aria-label', 'Close preview');
        Object.assign(closeBtn.style, {
            background: 'none', border: 'none', color: '#ccc', fontSize: '24px', cursor: 'pointer', padding: '0 8px'
        });
        closeBtn.addEventListener('click', () => {
            overlay.dispatchEvent(new Event('yt-preview-cleanup'));
            overlay.remove();
            PlaybackState.isPlaying = false;
            PlaybackState.onStateChange = null;
            stopMiniPlayerWatcher(); // Stop watching for mini player
            console.log('[Embed] Overlay closed');
        });
        header.appendChild(closeBtn);
        overlay.appendChild(header);

        // Main wrapper for content + sidebar
        const mainWrapper = document.createElement('div');
        mainWrapper.className = 'embed-main-wrapper';
        Object.assign(mainWrapper.style, {
            display: 'flex',
            flex: '1',
            overflow: 'hidden'
        });

        // Content area with iframe
        const content = document.createElement('div');
        content.className = 'embed-player-area';
        Object.assign(content.style, {
            flex: '1',
            position: 'relative',
            minWidth: '0'
        });

        content.innerHTML = `<iframe
        title="YouTube Preview Player"
        src="${escapeHTML(embedSrc)}"
        style="width:100%; height:100%; border:none;"
        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
        allowfullscreen>
    </iframe>`;

        mainWrapper.appendChild(content);

        // Sidebar panel
        const sidebar = document.createElement('div');
        sidebar.className = 'embed-sidebar';
        Object.assign(sidebar.style, {
            width: '0',
            background: '#1a1a1a',
            borderLeft: '1px solid #333',
            overflow: 'hidden',
            transition: 'width 0.2s ease',
            display: 'flex',
            flexDirection: 'column'
        });
        sidebar.innerHTML = `
            <div class="embed-sidebar-header" style="padding:8px 10px;background:#252525;border-bottom:1px solid #333;font-size:11px;font-weight:600;color:#fff;display:flex;justify-content:space-between;align-items:center;gap:6px;">
                <div class="embed-sidebar-source-wrap">
                    <button type="button" class="embed-sidebar-title" title="Switch list">Playlist ▾</button>
                    <div class="embed-sidebar-source-menu"></div>
                </div>
                <div class="embed-sidebar-menu-wrap">
                    <button type="button" class="embed-sidebar-icon-btn embed-sidebar-menu-toggle" title="List options" aria-label="List options">${controlIcon('gear')}</button>
                    <div class="embed-sidebar-menu">
                        <button type="button" data-action="sort" data-sort="title-asc">Sort A–Z</button>
                        <button type="button" data-action="sort" data-sort="title-desc">Sort Z–A</button>
                        <div class="embed-sidebar-menu-divider"></div>
                        <button type="button" data-action="rename">Rename list</button>
                        <button type="button" data-action="clear">Clear list</button>
                        <button type="button" class="danger" data-action="delete">Delete list</button>
                    </div>
                </div>
                <button type="button" class="embed-sidebar-close embed-sidebar-icon-btn" title="Close list" aria-label="Close list">${controlIcon('chevronRight')}</button>
            </div>
            <div class="embed-sidebar-list" style="flex:1;overflow-y:auto;overflow-x:hidden;"></div>
        `;
        mainWrapper.appendChild(sidebar);

        overlay.appendChild(mainWrapper);

        // Control bar at bottom
        const controlBar = document.createElement('div');
        controlBar.className = 'embed-control-bar';
        Object.assign(controlBar.style, {
            flex: '0 0 46px',
            height: '46px',
            background: 'linear-gradient(180deg, #18181b 0%, #101012 100%)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '0 10px',
            borderTop: '1px solid rgba(255,255,255,.08)',
            boxShadow: '0 -8px 24px rgba(0,0,0,.18)'
        });

        controlBar.innerHTML = `
            <div class="embed-bar-left" style="display:flex;align-items:center;gap:6px;">
                <div class="embed-source-indicator" tabindex="0" aria-label="Switch playback source" style="position:relative;cursor:pointer;background:rgba(255,255,255,0.1);padding:4px 8px;border-radius:4px;font-size:11px;color:#fff;">
                    <span class="embed-source-name">${escapeHTML(PlaybackState.getActiveSourceName())}</span> ▼
                    <div class="embed-source-dropdown"></div>
                </div>
                <button type="button" class="embed-control-btn embed-list-toggle" title="Show playlist" aria-label="Show playlist" aria-expanded="false">${controlIcon('list')}</button>
            </div>
            <div class="embed-bar-center" style="display:flex;align-items:center;gap:8px;">
                <button type="button" class="embed-control-btn embed-prev" title="Previous" aria-label="Previous">${controlIcon('previous')}</button>
                <button type="button" class="embed-control-btn embed-pause primary" title="Pause" aria-label="Pause">${controlIcon('pause')}</button>
                <button type="button" class="embed-control-btn embed-next" title="Next" aria-label="Next">${controlIcon('next')}</button>
            </div>
            <div class="embed-bar-right" style="display:flex;align-items:center;gap:6px;">
                <button type="button" class="embed-control-btn embed-shuffle ${shuffleMode ? 'active' : ''}" title="Shuffle" aria-label="Shuffle" aria-pressed="${shuffleMode}">${controlIcon('shuffle')}</button>
                <button type="button" class="embed-control-btn embed-repeat ${repeatMode ? 'active' : ''}" title="Repeat" aria-label="Repeat" aria-pressed="${repeatMode}">${controlIcon('repeat')}</button>
                <span class="embed-counter" style="font-size:11px;color:rgba(255,255,255,0.7);"></span>
            </div>
        `;

        overlay.appendChild(controlBar);
        document.body.appendChild(overlay);

        // Setup control bar events
        setupEmbedControls(overlay);

        // Drag logic (clears center transform, clamps to viewport, prevents iframe capture)
        let isDragging = false;
        let startX, startY, initialLeft, initialTop;
        const setIframeDragBlock = (blocked) => {
            const activeIframe = overlay.querySelector('iframe');
            if (activeIframe) activeIframe.style.pointerEvents = blocked ? 'none' : '';
        };

        header.addEventListener('mousedown', (e) => {
            if (e.button !== 0 || e.target.closest('button')) return;
            isDragging = true;
            startX = e.clientX;
            startY = e.clientY;
            const rect = overlay.getBoundingClientRect();
            initialLeft = rect.left;
            initialTop = rect.top;

            // Reset transform and anchor to top/left so centered overlays don't jump
            overlay.style.transform = 'none';
            overlay.style.right = 'auto';
            overlay.style.bottom = 'auto';
            overlay.style.left = initialLeft + 'px';
            overlay.style.top = initialTop + 'px';
            setIframeDragBlock(true);

            e.preventDefault();
        });

        const handleDragMove = (e) => {
            if (!isDragging) return;
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            const width = overlay.offsetWidth || 300;
            const maxLeft = Math.max(0, window.innerWidth - Math.min(width, 120));
            const minLeft = -Math.max(0, width - 120);
            const maxTop = Math.max(0, window.innerHeight - 40);
            const clampedLeft = Math.min(maxLeft, Math.max(minLeft, initialLeft + dx));
            const clampedTop = Math.min(maxTop, Math.max(0, initialTop + dy));
            overlay.style.left = clampedLeft + 'px';
            overlay.style.top = clampedTop + 'px';
        };

        const handleDragEnd = () => {
            if (!isDragging) return;
            isDragging = false;
            setIframeDragBlock(false);
        };
        window.addEventListener('mousemove', handleDragMove);
        window.addEventListener('mouseup', handleDragEnd);
        window.addEventListener('blur', handleDragEnd);

        // Listen for playback events from iframe (auto-play next & play/pause sync)
        const handleEmbedMessage = (e) => {
            const activeIframe = overlay.querySelector('iframe');
            if (e.source !== activeIframe?.contentWindow || !e.data) return;
            const expectedOrigin = getProxyOrigin(PlaybackState.currentVideoId);
            if (expectedOrigin !== '*' && e.origin && e.origin !== expectedOrigin) return;

            if (e.data.action === 'videoEnded') {
                console.log('[Embed AutoPlay] Video ended, checking for next...');
                const nextVideoId = PlaybackState.next();
                if (nextVideoId) {
                    console.log('[Embed AutoPlay] Playing next video:', nextVideoId);
                    loadVideoWithoutReplacingFrame(activeIframe, nextVideoId);
                    PlaybackState.currentVideoId = nextVideoId;
                    overlay._setPausedState?.(false);
                    updateEmbedControls(overlay);
                    overlay._updateEmbedSidebar?.();
                } else {
                    overlay._setPausedState?.(true);
                    console.log('[Embed AutoPlay] No more videos in queue/list');
                }
            } else if (e.data.action === 'playbackState') {
                if (e.data.state === 'playing') overlay._setPausedState?.(false);
                else if (e.data.state === 'paused') overlay._setPausedState?.(true);
            }
        };
        window.addEventListener('message', handleEmbedMessage);
        overlay.addEventListener('yt-preview-cleanup', () => {
            handleDragEnd();
            window.removeEventListener('message', handleEmbedMessage);
            window.removeEventListener('mousemove', handleDragMove);
            window.removeEventListener('mouseup', handleDragEnd);
            window.removeEventListener('blur', handleDragEnd);
            document.querySelectorAll('.embed-item-options-menu').forEach(menu => {
                menu._closeItemMenu?.();
                if (menu.parentElement === document.body) menu.remove();
            });
        }, { once: true });
    }

    // Setup embed control bar events
    function setupEmbedControls(overlay) {
        const sourceIndicator = overlay.querySelector('.embed-source-indicator');
        const sourceDropdown = overlay.querySelector('.embed-source-dropdown');
        const prevBtn = overlay.querySelector('.embed-prev');
        const nextBtn = overlay.querySelector('.embed-next');
        const pauseBtn = overlay.querySelector('.embed-pause');
        const listToggle = overlay.querySelector('.embed-list-toggle');
        const sidebar = overlay.querySelector('.embed-sidebar');
        const sidebarList = overlay.querySelector('.embed-sidebar-list');
        const sidebarTitle = overlay.querySelector('.embed-sidebar-title');
        const sidebarSourceMenu = overlay.querySelector('.embed-sidebar-source-menu');
        const sidebarSourceWrap = overlay.querySelector('.embed-sidebar-source-wrap');
        const sidebarMenuToggle = overlay.querySelector('.embed-sidebar-menu-toggle');
        const sidebarMenu = overlay.querySelector('.embed-sidebar-menu');
        const sidebarMenuWrap = sidebarMenuToggle.closest('.embed-sidebar-menu-wrap');
        const sidebarClose = overlay.querySelector('.embed-sidebar-close');

        let isPaused = false;
        const embedTitleCache = {};

        function setPausedState(paused) {
            isPaused = Boolean(paused);
            pauseBtn.innerHTML = controlIcon(isPaused ? 'play' : 'pause');
            pauseBtn.title = isPaused ? 'Play' : 'Pause';
            pauseBtn.setAttribute('aria-label', pauseBtn.title);
        }
        overlay._setPausedState = setPausedState;

        // Navigate to video helper
        function navigateToVideo(videoId) {
            const iframe = overlay.querySelector('iframe');
            if (iframe) {
                setPausedState(false);
                loadVideoWithoutReplacingFrame(iframe, videoId);
                PlaybackState.currentVideoId = videoId;
            }
        }

        // Show/hide dropdown with hoverable bridge, delayed close, and click toggle
        let hoverOpenedAt = 0;
        sourceIndicator.addEventListener('mouseenter', () => {
            if (!sourceDropdown.classList.contains('open')) {
                updateSourceDropdown();
                sourceDropdown.classList.add('open');
                hoverOpenedAt = Date.now();
            }
        });
        sourceIndicator.addEventListener('click', (e) => {
            if (e.target.closest('.embed-source-dropdown')) return;
            e.stopPropagation();
            if (sourceDropdown.classList.contains('open') && Date.now() - hoverOpenedAt < 400) return;
            if (!sourceDropdown.classList.contains('open')) updateSourceDropdown();
            sourceDropdown.classList.toggle('open');
        });
        sourceIndicator.addEventListener('keydown', (e) => {
            if (e.target !== sourceIndicator) return;
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                if (!sourceDropdown.classList.contains('open')) updateSourceDropdown();
                sourceDropdown.classList.toggle('open');
            } else if (e.key === 'Escape') {
                sourceDropdown.classList.remove('open');
            }
        });
        setupDelayedMenuClose(sourceIndicator, sourceDropdown, 220);

        // Update source dropdown content
        function updateSourceDropdown() {
            const activeSource = PlaybackState.activeSource;
            const queueCount = PlaybackState.queue.length;
            let html = `<div class="embed-source-dropdown-inner">
                <div class="embed-source-item" data-source="queue" style="padding:8px 12px;color:#fff;font-size:11px;cursor:pointer;display:flex;align-items:center;justify-content:space-between;${activeSource === 'queue' ? 'background:rgba(255,0,0,0.3);' : ''}">
                    <span>Queue ${queueCount > 0 ? `(${queueCount})` : ''}</span>
                    ${queueCount > 0 ? `<button type="button" class="embed-clear-queue" style="background:none;border:none;color:rgba(255,255,255,0.6);cursor:pointer;font-size:10px;padding:2px 4px;" title="Clear queue" aria-label="Clear queue">🗑</button>` : ''}
                </div>
            `;
            Object.keys(PlaybackState.lists).forEach(id => {
                const list = PlaybackState.lists[id];
                const safeId = escapeHTML(id);
                const isActive = activeSource === `list:${id}`;
                const isEmpty = list.items.length === 0;
                html += `
                    <div class="embed-source-item ${isEmpty ? 'disabled' : ''}" data-source="list:${safeId}" style="padding:8px 12px;color:#fff;font-size:11px;cursor:${isEmpty ? 'not-allowed' : 'pointer'};display:flex;align-items:center;gap:8px;${isActive ? 'background:rgba(255,0,0,0.3);' : ''}${isEmpty ? 'opacity:0.4;' : ''}">
                        ${escapeHTML(list.name)} ${isEmpty ? '(empty)' : `(${list.items.length})`}
                    </div>
                `;
            });
            html += '</div>';
            sourceDropdown.innerHTML = html;

            // Add click events
            sourceDropdown.querySelectorAll('.embed-source-item').forEach(item => {
                item.addEventListener('mouseenter', () => {
                    if (!item.classList.contains('disabled')) {
                        item.style.background = 'rgba(255,255,255,0.1)';
                    }
                });
                item.addEventListener('mouseleave', () => {
                    const isActive = item.dataset.source === PlaybackState.activeSource;
                    item.style.background = isActive ? 'rgba(255,0,0,0.3)' : '';
                });
                item.addEventListener('click', (e) => {
                    // Don't switch source if clicking clear queue button
                    if (e.target.closest('.embed-clear-queue')) return;
                    if (item.classList.contains('disabled')) return;
                    const source = item.dataset.source;
                    PlaybackState.switchSource(source);
                    const items = PlaybackState.getActiveItems();
                    if (items.length > 0) {
                        navigateToVideo(items[0]);
                    }
                    updateEmbedControls(overlay);
                    updateEmbedSidebar();
                    sourceDropdown.classList.remove('open');
                });
            });

            // Add clear queue handler (preserves active saved list if playing from a list)
            const clearQueueBtn = sourceDropdown.querySelector('.embed-clear-queue');
            if (clearQueueBtn) {
                clearQueueBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    PlaybackState.clearQueue();
                    updateSourceDropdown();
                    updateEmbedControls(overlay);
                    updateEmbedSidebar();
                    showNotification('Queue cleared');
                });
            }
        }

        // Prev/Next buttons
        prevBtn.addEventListener('click', () => {
            const prevVideoId = PlaybackState.previous();
            if (prevVideoId) {
                navigateToVideo(prevVideoId);
                updateEmbedControls(overlay);
                updateEmbedSidebar();
            }
        });

        nextBtn.addEventListener('click', () => {
            const nextVideoId = PlaybackState.next();
            if (nextVideoId) {
                navigateToVideo(nextVideoId);
                updateEmbedControls(overlay);
                updateEmbedSidebar();
            }
        });

        // Play/Pause button
        pauseBtn.addEventListener('click', () => {
            const iframe = overlay.querySelector('iframe');
            if (iframe && iframe.contentWindow) {
                setPausedState(!isPaused);
                try {
                    iframe.contentWindow.postMessage(
                        { action: isPaused ? 'pause' : 'play' },
                        getProxyOrigin(PlaybackState.currentVideoId)
                    );
                } catch (err) {
                    console.warn('[Embed Pause] postMessage failed:', err);
                }
            }
        });

        // Shuffle toggle button
        const shuffleBtn = overlay.querySelector('.embed-shuffle');
        shuffleBtn.addEventListener('click', () => {
            shuffleMode = !shuffleMode;
            shuffleBtn.classList.toggle('active', shuffleMode);
            shuffleBtn.style.opacity = shuffleMode ? '1' : '0.5';
            shuffleBtn.setAttribute('aria-pressed', String(shuffleMode));
            saveLocalStateSafely({ shuffleMode });
            updateEmbedControls(overlay);
        });

        // Repeat toggle button
        const repeatBtn = overlay.querySelector('.embed-repeat');
        repeatBtn.addEventListener('click', () => {
            repeatMode = !repeatMode;
            repeatBtn.classList.toggle('active', repeatMode);
            repeatBtn.style.opacity = repeatMode ? '1' : '0.5';
            repeatBtn.setAttribute('aria-pressed', String(repeatMode));
            saveLocalStateSafely({ repeatMode });
            updateEmbedControls(overlay);
        });

        // List toggle button
        listToggle.addEventListener('click', () => {
            const isOpen = sidebar.style.width !== '0px' && sidebar.style.width !== '';
            sidebar.style.width = isOpen ? '0' : '180px';
            listToggle.setAttribute('aria-expanded', String(!isOpen));
            if (!isOpen) {
                updateEmbedSidebar();
            }
        });

        // Sidebar close button
        sidebarClose.addEventListener('click', () => {
            sidebar.style.width = '0';
            listToggle.setAttribute('aria-expanded', 'false');
        });

        sidebarTitle.addEventListener('click', (e) => {
            e.stopPropagation();
            let html = `<button type="button" data-source="queue" class="${PlaybackState.activeSource === 'queue' ? 'active' : ''}">Queue (${PlaybackState.queue.length})</button>`;
            Object.entries(PlaybackState.lists).forEach(([id, list]) => {
                html += `<button type="button" data-source="list:${escapeHTML(id)}" class="${PlaybackState.activeSource === `list:${id}` ? 'active' : ''}">${escapeHTML(list.name)} (${list.items.length})</button>`;
            });
            sidebarSourceMenu.innerHTML = html;
            sidebarSourceMenu.classList.toggle('open');
        });
        setupDelayedMenuClose(sidebarSourceWrap, sidebarSourceMenu);
        sidebarSourceMenu.addEventListener('click', (e) => {
            e.stopPropagation();
            const button = e.target.closest('[data-source]');
            if (!button) return;
            PlaybackState.switchSource(button.dataset.source);
            const firstVideo = PlaybackState.getActiveItems()[0];
            if (firstVideo) navigateToVideo(firstVideo);
            sidebarSourceMenu.classList.remove('open');
            updateEmbedSidebar();
            updateEmbedControls(overlay);
        });

        sidebarMenuToggle.addEventListener('click', (e) => {
            e.stopPropagation();
            const deleteButton = sidebarMenu.querySelector('[data-action="delete"]');
            const renameButton = sidebarMenu.querySelector('[data-action="rename"]');
            const clearButton = sidebarMenu.querySelector('[data-action="clear"]');
            const isList = PlaybackState.activeSource?.startsWith('list:');
            deleteButton.disabled = !isList;
            renameButton.disabled = !isList;
            clearButton.textContent = PlaybackState.activeSource === 'queue' ? 'Clear queue' : 'Clear list';
            sidebarMenu.classList.toggle('open');
        });
        setupDelayedMenuClose(sidebarMenuWrap, sidebarMenu);

        sidebarMenu.addEventListener('click', async (e) => {
            e.stopPropagation();
            const button = e.target.closest('[data-action]');
            if (!button || button.disabled) return;
            const action = button.dataset.action;
            if (action === 'sort') {
                await fetchTitlesInBatches(PlaybackState.getActiveItems(), {
                    onTitle: (videoId, title) => { embedTitleCache[videoId] = title; },
                    shouldContinue: () => overlay.isConnected
                });
                await PlaybackState.sortActiveItems(button.dataset.sort);
            } else if (action === 'rename' && PlaybackState.activeSource?.startsWith('list:')) {
                const listId = PlaybackState.activeSource.slice(5);
                const currentName = PlaybackState.lists[listId]?.name || '';
                const newName = await showHtmlPrompt(document, {
                    title: 'Rename list',
                    message: 'Enter a new name for the list.',
                    defaultValue: currentName,
                    confirmLabel: 'Save'
                });
                if (newName && newName !== currentName) await PlaybackState.renameList(listId, newName);
            } else if (action === 'clear') {
                const label = PlaybackState.activeSource === 'queue' ? 'the queue' : 'this list';
                const confirmed = await showHtmlConfirm(document, {
                    title: 'Clear contents',
                    message: `Clear ${label}? This action cannot be undone.`,
                    confirmLabel: 'Clear',
                    danger: true
                });
                if (confirmed) await PlaybackState.clearActiveItems();
            } else if (action === 'delete' && PlaybackState.activeSource?.startsWith('list:')) {
                const listId = PlaybackState.activeSource.slice(5);
                const confirmed = await showHtmlConfirm(document, {
                    title: 'Delete list',
                    message: `Delete "${PlaybackState.lists[listId]?.name || 'list'}"? This action cannot be undone.`,
                    confirmLabel: 'Delete',
                    danger: true
                });
                if (confirmed) {
                    await PlaybackState.deleteList(listId);
                }
            }
            sidebarMenu.classList.remove('open');
            updateEmbedSidebar();
            updateEmbedControls(overlay);
        });

        // Update sidebar content
        function updateEmbedSidebar() {
            document.querySelectorAll('.embed-item-options-menu').forEach(menu => menu._closeItemMenu?.());
            const items = PlaybackState.getActiveItems();
            sidebarTitle.textContent = `${PlaybackState.getActiveSourceName()} ▾`;

            if (items.length === 0) {
                sidebarList.innerHTML = '<div style="padding:20px;text-align:center;color:#666;font-size:11px;">No videos</div>';
                return;
            }

            let html = '';
            items.forEach((videoId, index) => {
                const isActive = index === PlaybackState.currentIndex;
                const cachedTitle = embedTitleCache[videoId] || PlaybackState.getVideoTitle(videoId);
                if (cachedTitle && !embedTitleCache[videoId]) embedTitleCache[videoId] = cachedTitle;
                html += `
                    <div class="embed-sidebar-item ${isActive ? 'active' : ''}" role="button" tabindex="0" draggable="true" data-index="${index}" data-video-id="${videoId}">
                        <img src="https://i.ytimg.com/vi/${videoId}/mqdefault.jpg" style="width:50px;height:28px;background:#333;border-radius:3px;flex-shrink:0;object-fit:cover;" alt="">
                        <span class="embed-sidebar-title" data-video-id="${escapeHTML(videoId)}" style="flex:1;font-size:10px;color:#fff;overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;line-height:1.3;">${escapeHTML(cachedTitle || 'Loading...')}</span>
                        ${buildItemOptionsMenu('embed', index, items.length)}
                    </div>
                `;
            });
            sidebarList.innerHTML = html;

            // Fetch missing titles with bounded concurrency and batched storage writes
            const missingIds = items.filter(videoId => !embedTitleCache[videoId]);
            if (missingIds.length) {
                fetchTitlesInBatches(missingIds, {
                    shouldContinue: () => overlay.isConnected,
                    onTitle: (videoId, title) => {
                        embedTitleCache[videoId] = title;
                        const titleEl = sidebarList.querySelector(`.embed-sidebar-title[data-video-id="${videoId}"]`);
                        if (titleEl) titleEl.textContent = title;
                    }
                });
            }

            // Attach click events
            sidebarList.querySelectorAll('.embed-sidebar-item').forEach(item => {
                item.addEventListener('click', (e) => {
                    if (e.target.closest('.embed-item-menu-wrap')) return;
                    const index = parseInt(item.dataset.index);
                    const videoId = item.dataset.videoId;
                    PlaybackState.currentIndex = index;
                    PlaybackState.currentVideoId = videoId;
                    PlaybackState.commitPlayback();
                    navigateToVideo(videoId);
                    updateEmbedControls(overlay);
                    updateEmbedSidebar();
                });
                item.addEventListener('keydown', (e) => {
                    if (e.target !== item) return;
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        item.click();
                    } else if (e.key === ' ') {
                        e.preventDefault();
                    }
                });
                item.addEventListener('keyup', (e) => {
                    if (e.target === item && e.key === ' ') {
                        item.click();
                    }
                });
                item.addEventListener('dragstart', (e) => {
                    item.classList.add('dragging');
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', item.dataset.index);
                });
                item.addEventListener('dragover', (e) => {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    item.classList.add('drag-over');
                });
                item.addEventListener('dragleave', () => item.classList.remove('drag-over'));
                item.addEventListener('drop', async (e) => {
                    e.preventDefault();
                    const fromIndex = Number.parseInt(e.dataTransfer.getData('text/plain'), 10);
                    const toIndex = Number.parseInt(item.dataset.index, 10);
                    await PlaybackState.reorderActiveItem(fromIndex, toIndex);
                    updateEmbedSidebar();
                    updateEmbedControls(overlay);
                });
                item.addEventListener('dragend', () => {
                    sidebarList.querySelectorAll('.dragging, .drag-over').forEach(el => {
                        el.classList.remove('dragging', 'drag-over');
                    });
                });
                bindItemOptionsMenu(document, item, 'embed', async (action, targetListId) => {
                    const index = Number.parseInt(item.dataset.index, 10);
                    await runItemOptionsAction(action, index, targetListId, removeFromEmbedSource, () => {
                        updateEmbedSidebar();
                        updateEmbedControls(overlay);
                    });
                });
            });

            // Scroll active into view
            const activeItem = sidebarList.querySelector('.embed-sidebar-item.active');
            if (activeItem) activeItem.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
        overlay._updateEmbedSidebar = () => {
            if (sidebar.style.width !== '0px' && sidebar.style.width !== '') {
                updateEmbedSidebar();
            }
        };

        // Remove item from source
        async function removeFromEmbedSource(index) {
            const source = PlaybackState.activeSource;
            if (source === 'queue') {
                PlaybackState.queue.splice(index, 1);
                if (index < PlaybackState.currentIndex) {
                    PlaybackState.currentIndex--;
                } else if (index === PlaybackState.currentIndex) {
                    if (PlaybackState.queue.length === 0) {
                        PlaybackState.currentIndex = -1;
                        PlaybackState.currentVideoId = null;
                    } else if (index >= PlaybackState.queue.length) {
                        PlaybackState.currentIndex = PlaybackState.queue.length - 1;
                        PlaybackState.currentVideoId = PlaybackState.queue[PlaybackState.currentIndex];
                        navigateToVideo(PlaybackState.currentVideoId);
                    } else {
                        PlaybackState.currentVideoId = PlaybackState.queue[index];
                        navigateToVideo(PlaybackState.currentVideoId);
                    }
                }
            } else if (source && source.startsWith('list:')) {
                const listId = source.replace('list:', '');
                const list = PlaybackState.lists[listId];
                if (list) {
                    list.items.splice(index, 1);
                    if (index < PlaybackState.currentIndex) {
                        PlaybackState.currentIndex--;
                    } else if (index === PlaybackState.currentIndex) {
                        if (list.items.length === 0) {
                            PlaybackState.currentIndex = -1;
                            PlaybackState.currentVideoId = null;
                        } else if (index >= list.items.length) {
                            PlaybackState.currentIndex = list.items.length - 1;
                            PlaybackState.currentVideoId = list.items[PlaybackState.currentIndex];
                            navigateToVideo(PlaybackState.currentVideoId);
                        } else {
                            PlaybackState.currentVideoId = list.items[index];
                            navigateToVideo(PlaybackState.currentVideoId);
                        }
                    }
                }
            }
            PlaybackState.commitPlayback();
            updateEmbedSidebar();
            updateEmbedControls(overlay);
        }

        // Register state change callback
        PlaybackState.onStateChange = () => {
            updateEmbedControls(overlay);
            if (sidebar.style.width !== '0px' && sidebar.style.width !== '') {
                updateEmbedSidebar();
            }
        };

        // Initial update
        updateEmbedControls(overlay);
    }

    // Update embed controls UI
    function updateEmbedControls(overlay) {
        if (!overlay) return;
        const sourceName = overlay.querySelector('.embed-source-name');
        const counter = overlay.querySelector('.embed-counter');
        const prevBtn = overlay.querySelector('.embed-prev');
        const nextBtn = overlay.querySelector('.embed-next');

        if (sourceName) {
            sourceName.textContent = PlaybackState.getActiveSourceName();
        }

        if (counter) {
            counter.textContent = PlaybackState.getPositionInfo() || '';
        }

        const canPrev = PlaybackState.hasPrevious();
        const canNext = PlaybackState.hasNext();

        if (prevBtn) {
            prevBtn.disabled = !canPrev;
            prevBtn.style.opacity = canPrev ? '1' : '0.3';
        }
        if (nextBtn) {
            nextBtn.disabled = !canNext;
            nextBtn.style.opacity = canNext ? '1' : '0.3';
        }

        // Update shuffle/repeat button states
        const shuffleBtn = overlay.querySelector('.embed-shuffle');
        const repeatBtn = overlay.querySelector('.embed-repeat');
        if (shuffleBtn) {
            shuffleBtn.style.opacity = shuffleMode ? '1' : '0.5';
            shuffleBtn.classList.toggle('active', shuffleMode);
            shuffleBtn.setAttribute('aria-pressed', String(Boolean(shuffleMode)));
        }
        if (repeatBtn) {
            repeatBtn.style.opacity = repeatMode ? '1' : '0.5';
            repeatBtn.classList.toggle('active', repeatMode);
            repeatBtn.setAttribute('aria-pressed', String(Boolean(repeatMode)));
        }
    }

    // --- Layout Helpers ---
    function getInitialSize(sizeKey) {
        switch (sizeKey) {
            case 'medium': return { width: 640, height: 360 };
            case 'large': return { width: 854, height: 480 };
            case 'small':
            default: return { width: 480, height: 270 };
        }
    }

    function getInitialPosition(posKey, w, h) {
        const margin = 20;
        switch (posKey) {
            case 'top-left': return { top: margin + 'px', left: margin + 'px', bottom: 'auto', right: 'auto', transform: 'none' };
            case 'top-right': return { top: margin + 'px', right: margin + 'px', bottom: 'auto', left: 'auto', transform: 'none' };
            case 'bottom-left': return { bottom: margin + 'px', left: margin + 'px', top: 'auto', right: 'auto', transform: 'none' };
            case 'center':
                return {
                    top: '50%',
                    left: '50%',
                    transform: 'translate(-50%, -50%)',
                    bottom: 'auto',
                    right: 'auto'
                };
            case 'bottom-right':
            default: return { bottom: margin + 'px', right: margin + 'px', top: 'auto', left: 'auto', transform: 'none' };
        }
    }

    // --- Playlist Panel Import Buttons ---
    // Injects import buttons into YouTube's playlist panel on watch pages
    function injectPlaylistPanelButtons() {
        if (!PlaybackState.persistedState) return;
        // Only run on watch pages
        if (!window.location.pathname.startsWith('/watch')) return;

        // Find the playlist panel
        const playlistPanel = document.querySelector('ytd-playlist-panel-renderer');
        if (!playlistPanel) return;

        // Check if we already injected buttons
        if (playlistPanel.querySelector('.yt-preview-import-btns')) return;

        // Find the header area to inject buttons
        const header = playlistPanel.querySelector('#header-contents, #header');
        if (!header) return;

        // Read the current playlist name dynamically so SPA playlist changes stay accurate
        const getPlaylistName = () => playlistPanel.querySelector('#playlist-title, .title')?.textContent?.trim() || 'YouTube Playlist';

        // Count videos
        const videoItems = playlistPanel.querySelectorAll('ytd-playlist-panel-video-renderer');
        const videoCount = videoItems.length;

        if (videoCount === 0) return;

        // Create import buttons container
        const btnContainer = document.createElement('div');
        btnContainer.className = 'yt-preview-import-btns';
        btnContainer.style.cssText = `
            position: relative;
            display: flex;
            gap: 6px;
            padding: 8px 16px;
            border-top: 1px solid rgba(255, 255, 255, 0.1);
            background: rgba(0, 0, 0, 0.2);
        `;

        // Build lists HTML for dropdown
        function buildImportListsHTML() {
            let listsHTML = '';
            const lists = PlaybackState.lists || {};
            const listIds = Object.keys(lists);
            if (listIds.length > 0) {
                listsHTML = `<div class="yt-preview-dropdown-divider"></div>
                    <div class="yt-preview-dropdown-header">Add to list</div>`;
                for (const id of listIds) {
                    listsHTML += `<button type="button" class="yt-preview-dropdown-item" data-action="add-to-list" data-list-id="${escapeHTML(id)}">
                        + ${escapeHTML(lists[id].name)}
                    </button>`;
                }
            }
            return listsHTML;
        }

        btnContainer.innerHTML = `
            <button type="button" class="yt-preview-import-btn primary" aria-expanded="false" style="
                flex: 1;
                background: rgba(255, 0, 0, 0.3);
                border: 1px solid rgba(255, 0, 0, 0.4);
                border-radius: 18px;
                padding: 6px 12px;
                color: #fff;
                font-size: 11px;
                cursor: pointer;
                display: flex;
                align-items: center;
                justify-content: center;
                gap: 4px;
                transition: background 0.2s;
            ">
                ▶ Preview
            </button>
            <div class="yt-preview-import-dropdown" style="
                display: none;
                position: absolute;
                top: 100%;
                left: 16px;
                right: 16px;
                background: #212121;
                border: 1px solid rgba(255, 255, 255, 0.2);
                border-radius: 8px;
                padding: 8px 0;
                z-index: 9999;
                box-shadow: 0 4px 12px rgba(0,0,0,0.5);
                max-height: 300px;
                overflow-y: auto;
            ">
                <button type="button" class="yt-preview-dropdown-item" data-action="add-queue" style="
                    display: block;
                    width: 100%;
                    padding: 8px 16px;
                    background: none;
                    border: none;
                    color: #fff;
                    font-size: 13px;
                    text-align: left;
                    cursor: pointer;
                ">
                    + Add to queue
                </button>
                <button type="button" class="yt-preview-dropdown-item" data-action="create-new" style="
                    display: block;
                    width: 100%;
                    padding: 8px 16px;
                    background: none;
                    border: none;
                    color: #fff;
                    font-size: 13px;
                    text-align: left;
                    cursor: pointer;
                ">
                    + Create list
                </button>
                ${buildImportListsHTML()}
            </div>
        `;

        const previewBtn = btnContainer.querySelector('.yt-preview-import-btn');
        const dropdown = btnContainer.querySelector('.yt-preview-import-dropdown');

        // Toggle dropdown on button click
        previewBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            const isVisible = dropdown.style.display === 'block';
            dropdown.style.display = isVisible ? 'none' : 'block';
            previewBtn.setAttribute('aria-expanded', String(!isVisible));
            // Refresh lists when opening
            if (!isVisible) {
                dropdown.querySelectorAll('[data-action="add-to-list"]').forEach(el => el.remove());
                dropdown.querySelectorAll('.yt-preview-dropdown-divider, .yt-preview-dropdown-header').forEach(el => el.remove());
                dropdown.insertAdjacentHTML('beforeend', buildImportListsHTML());
            }
        });

        // Hover effects for button
        previewBtn.addEventListener('mouseenter', (e) => {
            e.stopPropagation();
            previewBtn.style.background = 'rgba(255, 0, 0, 0.5)';
        });
        previewBtn.addEventListener('mouseleave', (e) => {
            e.stopPropagation();
            previewBtn.style.background = 'rgba(255, 0, 0, 0.3)';
        });

        // Close dropdown when clicking outside (self-cleans if panel is removed on SPA nav)
        const handleOutsideImportClick = (e) => {
            if (!btnContainer.isConnected) {
                document.removeEventListener('click', handleOutsideImportClick);
                return;
            }
            if (!btnContainer.contains(e.target)) {
                dropdown.style.display = 'none';
                previewBtn.setAttribute('aria-expanded', 'false');
            }
        };
        document.addEventListener('click', handleOutsideImportClick);

        // Stop propagation on container level
        btnContainer.addEventListener('mousedown', (e) => {
            e.stopPropagation();
        });

        // Handle dropdown item clicks
        dropdown.addEventListener('click', async (e) => {
            e.stopPropagation();
            e.preventDefault();

            const item = e.target.closest('.yt-preview-dropdown-item');
            if (!item) return;

            const action = item.dataset.action;
            dropdown.style.display = 'none';
            previewBtn.setAttribute('aria-expanded', 'false');

            // Get all videos from the playlist panel
            const videos = getPlaylistPanelVideos(playlistPanel);
            if (videos.length === 0) {
                showNotification('No videos found in playlist');
                return;
            }

            switch (action) {
                case 'add-queue': {
                    const added = PlaybackState.queueAppendMany(videos);
                    showNotification(added ? `Added ${added} video${added === 1 ? '' : 's'} to queue`
                        : 'All playlist videos are already in the queue.');
                    break;
                }

                case 'create-new': {
                    const playlistName = getPlaylistName();
                    const { id: newListId, added } = await PlaybackState.createListWithVideos(playlistName, videos);
                    if (!PlaybackState.isPlaying) PlaybackState.switchSource(`list:${newListId}`);
                    showNotification(`Created "${playlistName}" with ${added} video${added === 1 ? '' : 's'}`);
                    refreshAllDropdowns();
                    break;
                }

                case 'add-to-list': {
                    const listId = item.dataset.listId;
                    const targetList = listId && PlaybackState.lists[listId];
                    if (targetList) {
                        const added = await PlaybackState.listAppendMany(listId, videos);
                        showNotification(added ? `Added ${added} video${added === 1 ? '' : 's'} to ${targetList.name}`
                            : `All playlist videos are already in ${targetList.name}.`);
                    } else {
                        showNotification('List no longer exists.');
                    }
                    break;
                }
            }
        });

        // Add hover effect to dropdown items
        dropdown.addEventListener('mouseover', (e) => {
            const item = e.target.closest('.yt-preview-dropdown-item');
            if (item) {
                item.style.background = 'rgba(255, 255, 255, 0.1)';
            }
        });
        dropdown.addEventListener('mouseout', (e) => {
            const item = e.target.closest('.yt-preview-dropdown-item');
            if (item) {
                item.style.background = 'none';
            }
        });

        // Insert after header
        header.insertAdjacentElement('afterend', btnContainer);
        console.log('[Playlist Panel] Injected import buttons for:', getPlaylistName(), '(' + videoCount + ' videos)');
    }

    // Get all videos from the playlist panel
    function getPlaylistPanelVideos(panel) {
        const items = panel.querySelectorAll('ytd-playlist-panel-video-renderer');
        const videos = [];

        items.forEach(item => {
            const titleEl = item.querySelector('#video-title, a#video-title');
            const href = titleEl?.getAttribute('href') || item.querySelector('a')?.getAttribute('href');

            if (href) {
                const videoId = extractVideoId(href);
                const title = titleEl?.getAttribute('title') || titleEl?.textContent?.trim();

                if (videoId && !videos.some(v => v.videoId === videoId)) {
                    videos.push({ videoId, title });
                }
            }
        });

        return videos;
    }

    // Helper function to open preview using configured strategy
    function openPreviewWithStrategy(videoId) {
        if (!hasValidExtensionContext()) return;
        PlaybackState.isPlaying = true;
        console.log('[Preview] Opening video:', videoId, 'Strategy:', currentStrategy);
        setTimeout(() => restoreFloatingPreviewControls(), 0);
        if (currentStrategy === 'zen') {
            openZenPopup(videoId);
        } else if (currentStrategy === 'pip') {
            openPiPWindow(videoId);
        } else {
            openEmbeddedProxy(videoId);
        }
    }

    function applyIncomingPlaybackSelection(videoId, source, rawIndex) {
        if (source === 'queue') {
            PlaybackState.activeSource = 'queue';
        } else if (typeof source === 'string' && source.startsWith('list:') && PlaybackState.lists[source.slice(5)]) {
            PlaybackState.activeSource = source;
        }
        const items = PlaybackState.getActiveItems();
        if (items.length > 0) {
            const parsedIndex = Number.isInteger(rawIndex) ? rawIndex : 0;
            const resolvedIndex = items[parsedIndex] === videoId ? parsedIndex : items.indexOf(videoId);
            PlaybackState.currentIndex = resolvedIndex >= 0
                ? resolvedIndex
                : Math.min(Math.max(parsedIndex, 0), items.length - 1);
        } else {
            PlaybackState.currentIndex = -1;
        }
        PlaybackState.currentVideoId = videoId;
        PlaybackState.isPlaying = true;
        PlaybackState.commitPlayback();
    }

    // Listen for messages from popup to open preview
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (message?.action === 'zenClosed' && message.tabId === zenTabId) {
            zenTabId = null;
            PlaybackState.isPlaying = false;
            stopMiniPlayerWatcher();
            return;
        }
        if (message?.action !== 'openPreview') return;
        (async () => {
            try {
                await Promise.all([playbackReady, settingsReady]);
                const { videoId, source, index } = message;
                if (!VALID_VIDEO_ID_RE.test(videoId || '')) {
                    sendResponse({ success: false, error: 'Invalid video ID' });
                    return;
                }
                applyIncomingPlaybackSelection(videoId, source, index);
                openPreviewWithStrategy(videoId);
                sendResponse({ success: true });
            } catch (error) {
                sendResponse({ success: false, error: error.message });
            }
        })();
        return true;
    });

    // Check for auto-open from popup button
    const autoOpenParams = new URLSearchParams(window.location.search);
    const autoOpenVideoId = autoOpenParams.get('ytPreviewAutoOpen');
    if (autoOpenVideoId && VALID_VIDEO_ID_RE.test(autoOpenVideoId)) {
        const source = autoOpenParams.get('source') || 'queue';
        const parsedIndex = Number.parseInt(autoOpenParams.get('index') || '0', 10);
        const index = Number.isInteger(parsedIndex) ? parsedIndex : 0;

        // Clean only our extension query parameters without losing unrelated ones
        const cleanedUrl = new URL(window.location.href);
        cleanedUrl.searchParams.delete('ytPreviewAutoOpen');
        cleanedUrl.searchParams.delete('source');
        cleanedUrl.searchParams.delete('index');
        window.history.replaceState({}, '', cleanedUrl.pathname + cleanedUrl.search + cleanedUrl.hash);

        // Wait for page, settings, and state to be ready, then open preview
        setTimeout(async () => {
            await Promise.all([playbackReady, settingsReady]);
            applyIncomingPlaybackSelection(autoOpenVideoId, source, index);
            openPreviewWithStrategy(autoOpenVideoId);
        }, 1200);
    }
}

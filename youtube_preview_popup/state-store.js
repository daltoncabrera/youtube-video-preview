// Shared by the content script and service worker. Patches describe edits,
// rather than replacing another tab's entire queue or collection of lists.
(() => {
    const keys = [
        'ytPreviewQueue', 'ytPreviewLists', 'ytVideoTitles',
        'ytPreviewActiveSource', 'ytPreviewCurrentIndex', 'ytPreviewCurrentVideoId',
        'ytPreviewStateRevision'
    ];
    const MAX_CACHED_TITLES = 500;
    const clone = value => JSON.parse(JSON.stringify(value));
    const validVideo = value => typeof value === 'string' && /^[A-Za-z0-9_-]{11}$/.test(value);
    const videos = values => [...new Set((Array.isArray(values) ? values : []).filter(validVideo))];
    const sanitizeTitles = (rawTitles) => {
        const clean = {};
        if (!rawTitles || typeof rawTitles !== 'object' || Array.isArray(rawTitles)) return clean;
        for (const [id, title] of Object.entries(rawTitles)) {
            if (id !== '__proto__' && validVideo(id) && typeof title === 'string' && title.length > 0) {
                clean[id] = title;
            }
        }
        return clean;
    };
    const pruneTitles = (state) => {
        const entries = Object.entries(state.ytVideoTitles);
        if (entries.length <= MAX_CACHED_TITLES) return;
        const referenced = new Set(state.ytPreviewQueue);
        for (const list of Object.values(state.ytPreviewLists)) {
            for (const id of list.items) referenced.add(id);
        }
        if (state.ytPreviewCurrentVideoId) referenced.add(state.ytPreviewCurrentVideoId);
        const kept = {};
        for (const [id, title] of entries) {
            if (referenced.has(id)) kept[id] = title;
        }
        const remainingBudget = Math.max(0, MAX_CACHED_TITLES - Object.keys(kept).length);
        if (remainingBudget > 0) {
            const unreferenced = entries.filter(([id]) => !referenced.has(id)).slice(-remainingBudget);
            for (const [id, title] of unreferenced) kept[id] = title;
        }
        state.ytVideoTitles = kept;
    };

    function normalize(input = {}) {
        const state = {
            ytPreviewQueue: videos(input.ytPreviewQueue),
            ytPreviewLists: {},
            ytVideoTitles: sanitizeTitles(input.ytVideoTitles),
            ytPreviewActiveSource: typeof input.ytPreviewActiveSource === 'string'
                && (input.ytPreviewActiveSource === 'queue' || input.ytPreviewActiveSource.startsWith('list:'))
                ? input.ytPreviewActiveSource : null,
            ytPreviewCurrentIndex: Number.isInteger(input.ytPreviewCurrentIndex) ? input.ytPreviewCurrentIndex : -1,
            ytPreviewCurrentVideoId: validVideo(input.ytPreviewCurrentVideoId) ? input.ytPreviewCurrentVideoId : null,
            ytPreviewStateRevision: Number.isSafeInteger(input.ytPreviewStateRevision) && input.ytPreviewStateRevision >= 0
                ? input.ytPreviewStateRevision : 0
        };
        for (const [id, list] of Object.entries(input.ytPreviewLists || {})) {
            if (id === '__proto__' || !list || typeof list.name !== 'string') continue;
            state.ytPreviewLists[id] = { name: list.name, items: videos(list.items) };
        }
        const source = state.ytPreviewActiveSource;
        if (source && source !== 'queue' && !Object.hasOwn(state.ytPreviewLists, source.slice(5))) {
            state.ytPreviewActiveSource = 'queue';
        }
        const items = activeItems(state);
        if (!items.length) {
            state.ytPreviewCurrentIndex = -1;
            if (state.ytPreviewActiveSource) state.ytPreviewCurrentVideoId = null;
        } else {
            const index = items.indexOf(state.ytPreviewCurrentVideoId);
            state.ytPreviewCurrentIndex = index >= 0 ? index
                : Math.max(0, Math.min(state.ytPreviewCurrentIndex, items.length - 1));
            state.ytPreviewCurrentVideoId = items[state.ytPreviewCurrentIndex];
        }
        pruneTitles(state);
        return state;
    }

    function activeItems(state) {
        return state.ytPreviewActiveSource === 'queue' ? state.ytPreviewQueue
            : state.ytPreviewLists[state.ytPreviewActiveSource?.slice(5)]?.items || [];
    }

    function sequenceEdits(before = [], after = []) {
        const edits = [];
        const working = before.filter(id => {
            if (after.includes(id)) return true;
            edits.push({ type: 'remove', videoId: id });
            return false;
        });
        after.forEach((videoId, index) => {
            if (working[index] === videoId) return;
            const existing = working.indexOf(videoId);
            if (existing >= 0) working.splice(existing, 1);
            const beforeId = working[index] || null;
            edits.push({ type: 'place', videoId, beforeId });
            working.splice(index, 0, videoId);
        });
        return edits;
    }

    function createPatch(before, after) {
        const patch = { queue: sequenceEdits(before.ytPreviewQueue, after.ytPreviewQueue), lists: [], titles: {} };
        const oldLists = before.ytPreviewLists || {};
        const newLists = after.ytPreviewLists || {};
        for (const id of Object.keys(oldLists)) {
            if (!Object.hasOwn(newLists, id)) patch.lists.push({ type: 'delete', id });
        }
        for (const [id, list] of Object.entries(newLists)) {
            if (!Object.hasOwn(oldLists, id)) {
                patch.lists.push({ type: 'create', id, list: clone(list) });
            } else {
                const edits = sequenceEdits(oldLists[id].items, list.items);
                const renamed = list.name !== oldLists[id].name;
                if (edits.length || renamed) {
                    patch.lists.push({ type: 'update', id, edits, ...(renamed ? { name: list.name } : {}) });
                }
            }
        }
        for (const [id, title] of Object.entries(after.ytVideoTitles || {})) {
            if (before.ytVideoTitles?.[id] !== title) patch.titles[id] = title;
        }
        if (before.ytPreviewActiveSource !== after.ytPreviewActiveSource
            || before.ytPreviewCurrentVideoId !== after.ytPreviewCurrentVideoId) {
            patch.selection = {
                source: after.ytPreviewActiveSource,
                videoId: after.ytPreviewCurrentVideoId,
                index: after.ytPreviewCurrentIndex
            };
        }
        return patch;
    }

    function applyEdits(items, edits = []) {
        for (const edit of edits) {
            if (!validVideo(edit.videoId)) continue;
            const index = items.indexOf(edit.videoId);
            if (index >= 0) items.splice(index, 1);
            if (edit.type === 'place') {
                const anchor = items.indexOf(edit.beforeId);
                items.splice(anchor >= 0 ? anchor : items.length, 0, edit.videoId);
            }
        }
    }

    function applyPatch(input, patch) {
        const state = normalize(input);
        if (!patch || typeof patch !== 'object') return state;
        applyEdits(state.ytPreviewQueue, Array.isArray(patch.queue) ? patch.queue : []);
        for (const change of Array.isArray(patch.lists) ? patch.lists : []) {
            if (!change || typeof change.id !== 'string' || change.id === '__proto__') continue;
            if (change.type === 'delete') delete state.ytPreviewLists[change.id];
            else if (change.type === 'create'
                && !Object.hasOwn(state.ytPreviewLists, change.id)
                && change.list && typeof change.list.name === 'string') {
                state.ytPreviewLists[change.id] = {
                    name: change.list.name,
                    items: videos(change.list.items)
                };
            } else if (change.type === 'update' && Object.hasOwn(state.ytPreviewLists, change.id)) {
                const list = state.ytPreviewLists[change.id];
                if (typeof change.name === 'string') list.name = change.name;
                applyEdits(list.items, Array.isArray(change.edits) ? change.edits : []);
            }
        }
        Object.assign(state.ytVideoTitles, sanitizeTitles(patch.titles));
        if (patch.selection && typeof patch.selection === 'object') {
            state.ytPreviewActiveSource = patch.selection.source;
            state.ytPreviewCurrentVideoId = patch.selection.videoId;
            state.ytPreviewCurrentIndex = patch.selection.index;
        }
        state.ytPreviewStateRevision++;
        return normalize(state);
    }

    function hasChanges(patch) {
        return Boolean(patch.queue.length || patch.lists.length || Object.keys(patch.titles).length || patch.selection);
    }

    const api = { keys, clone, normalize, createPatch, applyPatch, hasChanges };
    globalThis.YTPreviewStore = api;
    if (typeof module !== 'undefined') module.exports = api;
})();

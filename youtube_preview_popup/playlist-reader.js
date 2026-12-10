// Read playlist metadata without navigating the user's tab.
(() => {
    const validVideo = id => typeof id === 'string' && /^[\w-]{11}$/.test(id);
    const text = value => value?.simpleText || value?.content || value?.runs?.map(run => run.text).join('') || '';
    function jsonObject(source, start) {
        if (start < 0 || source[start] !== '{') throw new Error('Could not read this playlist.');
        let depth = 0, quoted = false, escaped = false;
        for (let i = start; i < source.length; i++) {
            const char = source[i];
            if (quoted) {
                if (escaped) escaped = false;
                else if (char === '\\') escaped = true;
                else if (char === '"') quoted = false;
            } else if (char === '"') quoted = true;
            else if (char === '{') depth++;
            else if (char === '}' && --depth === 0) return JSON.parse(source.slice(start, i + 1));
        }
        throw new Error('Could not read this playlist.');
    }
    function extractPage(html) {
        const assignment = /(?:var\s+)?ytInitialData\s*=\s*|window\["ytInitialData"\]\s*=\s*/.exec(html);
        if (!assignment) throw new Error('This playlist is unavailable.');
        const data = jsonObject(html, html.indexOf('{', assignment.index + assignment[0].length));
        if (!data.metadata?.playlistMetadataRenderer) throw new Error('This playlist is unavailable.');
        const contextMatch = /"INNERTUBE_CONTEXT"\s*:\s*/.exec(html);
        let client = null;
        if (contextMatch) {
            try {
                client = jsonObject(html, html.indexOf('{', contextMatch.index + contextMatch[0].length)).client || null;
            } catch (_) {
                client = null;
            }
        }
        const apiKey = /"INNERTUBE_API_KEY"\s*:\s*"([^"\\]+)"/.exec(html)?.[1];
        const tabs = data.contents?.twoColumnBrowseResultsRenderer?.tabs || [];
        const tab = tabs.find(item => item.tabRenderer?.selected)?.tabRenderer || tabs[0]?.tabRenderer;
        const legacyCount = text(data.header?.playlistHeaderRenderer?.numVideosText)
            .match(/^\s*([\d.,]+(?:\s+\d{3})*)\s*(?:v[ií]deos?|vidéos?)?\s*$/i);
        const rows = data.header?.pageHeaderRenderer?.content?.pageHeaderViewModel?.metadata?.contentMetadataViewModel?.metadataRows || [];
        const countText = rows.flatMap(row => row.metadataParts || []).map(part => text(part.text))
            .find(value => /^\s*[\d.,\s]+\s+v[ií]deos?\b/i.test(value));
        const count = (legacyCount?.[1] || countText?.match(/[\d.,\s]+/)?.[0])?.trim();
        let expectedVideos = count && /^(?:\d+|\d{1,3}(?:[.,\s]\d{3})+)$/.test(count)
            ? Number(count.replace(/\D/g, '')) : null;
        let unknownHiddenCount = false;
        for (const alert of data.alerts || []) {
            const message = text((alert.alertWithButtonRenderer || alert.alertRenderer)?.text).replace(/\s+/g, ' ').trim();
            if (/^(?:Se (?:ocultaron|han ocultado) (?:los )?v[ií]deos no disponibles|Unavailable videos are hidden)[.!]?$/i.test(message)) {
                unknownHiddenCount = true;
            }
            const hidden = message.match(/^\s*(\d[\d.,]*)\s+unavailable\s+videos?\s+(?:are|is)\s+hidden[.!]?\s*$/i)
                || message.match(/^\s*Se\s+(?:ocult[oó]|ocultaron|han\s+ocultado)\s+(\d[\d.,]*)\s+v[ií]deos?\s+no\s+disponibles?[.!]?\s*$/i)
                || message.match(/^\s*(\d[\d.,]*)\s+v[ií]deos?\s+indispon[ií]ve(?:l|is)\s+(?:est[aá]o|foram)\s+ocultos?[.!]?\s*$/i)
                || message.match(/^\s*(\d[\d.,]*)\s+vid[eé]os?\s+indisponibles?\s+(?:sont|est)\s+masqu[eé]es?[.!]?\s*$/i);
            if (hidden && expectedVideos !== null) {
                expectedVideos = Math.max(0, expectedVideos - Number(hidden[1].replace(/\D/g, '')));
                unknownHiddenCount = false;
                break;
            }
        }
        // The displayed total includes hidden entries. Without their count,
        // only the playlist's own pagination can tell us when to finish.
        if (unknownHiddenCount && expectedVideos !== 0) expectedVideos = null;
        // A course can have a second continuation for the surrounding page.
        // Only the continuation beside the video rows paginates the playlist.
        const sections = tab?.content?.sectionListRenderer?.contents || [];
        const rowsBySection = sections.map(section => section.itemSectionRenderer?.contents || []);
        const playlistRows = rowsBySection.flat().find(item => item.playlistVideoListRenderer)?.playlistVideoListRenderer.contents
            || rowsBySection.find(items => items.some(item => item.playlistVideoRenderer
                || item.playlistPanelVideoRenderer || item.lockupViewModel?.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO'));
        return { ...extractItems(playlistRows || tab?.content), title: data.metadata?.playlistMetadataRenderer?.title || '',
            expectedVideos, apiKey, client: client && Object.fromEntries(['clientName', 'clientVersion', 'hl', 'gl', 'visitorData']
                .filter(key => client[key] !== undefined).map(key => [key, client[key]])) };
    }
    function extractItems(root) {
        const videos = [], seen = new Set(); let continuation = null;
        const add = (id, title) => {
            if (!validVideo(id) || seen.has(id)) return;
            seen.add(id); videos.push({ videoId: id, title });
        };
        const walk = node => {
            if (!node || typeof node !== 'object') return;
            const video = node.playlistVideoRenderer || node.playlistPanelVideoRenderer;
            if (video) { if (video.isPlayable !== false) add(video.videoId, text(video.title)); return; }
            const lockup = node.lockupViewModel;
            if (lockup) {
                if (lockup.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO') {
                    add(lockup.contentId, text(lockup.metadata?.lockupMetadataViewModel?.title));
                }
                return;
            }
            const next = node.continuationItemRenderer?.continuationEndpoint?.continuationCommand
                || node.continuationItemViewModel?.continuationCommand?.innertubeCommand?.continuationCommand;
            if (next?.token) { continuation = next.token; return; }
            for (const value of Object.values(node)) walk(value);
        };
        walk(root);
        return { videos, continuation };
    }
    // Account playlists can return their first page but omit the entries in a
    // direct continuation request. Let YouTube paginate its own signed-in view.
    async function readAccountPlaylist(playlistId, loaded, expectedVideos) {
        const frame = document.createElement('iframe');
        frame.src = 'https://www.youtube.com/playlist?list=' + encodeURIComponent(playlistId);
        frame.tabIndex = -1;
        frame.inert = true;
        frame.setAttribute('aria-hidden', 'true');
        frame.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:600px;opacity:0;pointer-events:none;border:0';
        document.body.appendChild(frame);
        const rowSelector = 'yt-lockup-view-model h3 a[href], ytd-playlist-video-renderer a#video-title[href]';
        const listSelector = 'ytd-playlist-video-list-renderer, yt-item-section-renderer, ytd-item-section-renderer';
        let lastCount = 0, requestedAtCount = 0, changedAt = Date.now();
        const started = changedAt;
        try {
            while (Date.now() - changedAt < 20000 && Date.now() - started < 180000) {
                await new Promise(resolve => setTimeout(resolve, 250));
                const doc = frame.contentDocument;
                if (!doc) continue;
                const first = Array.from(doc.querySelectorAll(rowSelector)).find(anchor => {
                    const params = new URL(anchor.href).searchParams;
                    return params.get('list') === playlistId && params.get('v') === loaded[0].videoId;
                });
                const list = first?.closest(listSelector);
                if (!list) continue;
                const rows = new Map();
                for (const anchor of list.querySelectorAll(rowSelector)) {
                    const params = new URL(anchor.href).searchParams;
                    const id = params.get('v');
                    if (params.get('list') === playlistId && validVideo(id) && !rows.has(id)) {
                        rows.set(id, { videoId: id, title: anchor.textContent.trim() });
                    }
                }
                if (rows.size !== lastCount) {
                    lastCount = rows.size;
                    changedAt = Date.now();
                }
                const next = list.querySelector('yt-continuation-item-view-model, ytd-continuation-item-renderer');
                // A continuation may disappear while its request is pending.
                // Require new rows after that request before declaring the end.
                if (next) requestedAtCount = rows.size;
                const complete = expectedVideos === null
                    ? !next && rows.size > Math.max(loaded.length, requestedAtCount) && Date.now() - changedAt >= 1500
                    : rows.size === expectedVideos;
                if (complete) {
                    const videos = Array.from(rows.values());
                    if (loaded.every((video, index) => videos[index]?.videoId === video.videoId)) return videos;
                    throw new Error('The playlist changed during import. Please try again.');
                }
                doc.defaultView.scrollTo(0, doc.documentElement.scrollHeight);
            }
            throw new Error('YouTube could not finish loading the playlist. No videos were added.');
        } finally {
            frame.remove();
        }
    }
    async function load(playlistId, { firstOnly = false, fetcher = fetch } = {}) {
        if (!/^[\w-]{2,150}$/.test(playlistId || '')) throw new Error('Invalid playlist.');
        if (!firstOnly && /^RD/.test(playlistId)) throw new Error('YouTube mixes do not have a fixed complete list.');
        const request = async (url, options = {}) => {
            let response;
            try { response = await fetcher(url, { credentials: 'include', signal: AbortSignal.timeout(15000), ...options }); }
            catch (_) { throw new Error('Could not load the playlist. Please try again.'); }
            if (!response.ok) throw new Error('Could not load the playlist. Please try again.');
            return response;
        };
        const response = await request(`https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`);
        let page;
        try { page = extractPage(await response.text()); }
        catch (_) { throw new Error('Could not read this playlist. It may be unavailable.'); }
        if (!page.videos.length || page.expectedVideos === 0) throw new Error('No playable videos found in this playlist.');
        if (firstOnly) return { videos: page.videos.slice(0, 1), title: page.title };
        const videos = [...page.videos], seen = new Set(videos.map(video => video.videoId)), tokens = new Set();
        let token = page.continuation;
        while (token) {
            // YouTube can leave a terminal token after hiding unavailable
            // videos. Only a matching declared count proves we have them all.
            if (page.expectedVideos !== null && videos.length === page.expectedVideos) break;
            if (!page.apiKey || !page.client?.clientVersion) throw new Error('YouTube did not provide the remaining playlist videos.');
            if (tokens.has(token) || tokens.size >= 100 || videos.length > 10000) throw new Error('Could not load the complete playlist. No videos were added.');
            tokens.add(token);
            const nextResponse = await request(`https://www.youtube.com/youtubei/v1/browse?key=${encodeURIComponent(page.apiKey)}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ context: { client: page.client }, continuation: token })
            });
            let data;
            try { data = await nextResponse.json(); }
            catch (_) { throw new Error('Could not read the remaining playlist videos.'); }
            if (data.error) throw new Error('Could not load the remaining playlist videos.');
            const actions = [...(data.onResponseReceivedActions || []), ...(data.onResponseReceivedEndpoints || [])];
            const items = actions.flatMap(action => action.appendContinuationItemsAction?.continuationItems
                || action.reloadContinuationItemsCommand?.continuationItems || []);
            if (!items.length) {
                if (typeof document !== 'undefined' && (playlistId === 'LL' || playlistId === 'WL')) {
                    return { videos: await readAccountPlaylist(playlistId, videos, page.expectedVideos), title: page.title };
                }
                throw new Error('YouTube did not return the next page of the complete playlist. No videos were added.');
            }
            const next = extractItems(items);
            if (!next.videos.length && !next.continuation) throw new Error('Could not load the complete playlist. No videos were added.');
            const previousSize = seen.size;
            for (const video of next.videos) {
                if (!seen.has(video.videoId)) { seen.add(video.videoId); videos.push(video); }
            }
            if (seen.size === previousSize && !next.continuation) throw new Error('Could not load the complete playlist. No videos were added.');
            token = next.continuation;
        }
        if (page.expectedVideos !== null && videos.length < page.expectedVideos) {
            throw new Error(`Could not load the complete playlist (${videos.length} of ${page.expectedVideos} videos). No videos were added.`);
        }
        return { videos, title: page.title };
    }
    const api = { extractPage, extractItems, load };
    globalThis.YTPreviewPlaylist = api;
    if (typeof module !== 'undefined') module.exports = api;
})();

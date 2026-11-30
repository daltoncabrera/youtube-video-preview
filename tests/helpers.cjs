const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const store = require('../youtube_preview_popup/state-store.js');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const content = read('youtube_preview_popup/content.js');
const quiet = { log() {}, warn() {}, error() {} };
const A = 'AAAAAAAAAAA', B = 'BBBBBBBBBBB', C = 'CCCCCCCCCCC', D = 'DDDDDDDDDDD', E = 'EEEEEEEEEEE';
const initial = () => ({
    ytPreviewQueue: [A, B, C], ytPreviewLists: {}, ytVideoTitles: {},
    ytPreviewActiveSource: 'queue', ytPreviewCurrentIndex: 1, ytPreviewCurrentVideoId: B
});

function workerHarness(input = initial()) {
    const data = structuredClone(input);
    const listeners = [];
    const changes = [];
    const subscribers = [];
    const control = { failNextWrite: false };
    const local = {
        async get(keys, callback) {
            const result = structuredClone(data);
            if (callback) callback(result);
            return result;
        },
        async set(values) {
            if (control.failNextWrite) {
                control.failNextWrite = false;
                throw new Error('Storage write failed');
            }
            const delta = {};
            for (const [key, value] of Object.entries(values)) {
                if (JSON.stringify(data[key]) !== JSON.stringify(value)) {
                    delta[key] = { oldValue: data[key], newValue: structuredClone(value) };
                }
            }
            Object.assign(data, structuredClone(values));
            changes.push(delta);
            subscribers.forEach(listener => listener(delta, 'local'));
        }
    };
    const context = vm.createContext({
        console: quiet, YTPreviewStore: store, importScripts() {},
        chrome: { storage: { local }, runtime: { onMessage: { addListener: fn => listeners.push(fn) } } }
    });
    vm.runInContext(read('youtube_preview_popup/background.js'), context);
    function send(message, tabId = 1) {
        return new Promise(resolve => {
            const keepAlive = listeners[0](message, { tab: { id: tabId } }, resolve);
            if (keepAlive !== true) resolve(null);
        });
    }
    return { data, local, send, changes, control, subscribe: listener => subscribers.push(listener) };
}

async function playbackHarness(worker = workerHarness()) {
    const notifications = [];
    const context = vm.createContext({
        console: quiet, crypto: webcrypto, YTPreviewStore: store,
        repeatMode: false, shuffleMode: false,
        hasValidExtensionContext: () => true,
        sendRuntimeMessageSafely: message => worker.send(message),
        chrome: { storage: { local: worker.local, onChanged: { addListener: fn => worker.subscribe(fn) } } },
        currentStrategy: 'pip', DEFAULT_PROXY_URL: 'https://daltoncabrera.github.io/youtube-video-preview',
        iframeProxyUrl: 'https://custom.test/?v=', defSize: 'medium', defPos: 'bottom-right', btnPos: 'top-left',
        document: { querySelector: () => null }, updateAllButtonPositions() {},
        refreshAllDropdowns() {}, showNotification: message => notifications.push(message)
    });
    const objectCode = content.slice(content.indexOf('    const PlaybackState = {'), content.indexOf('    // Load lists on init'));
    vm.runInContext(`${objectCode}\nglobalThis.state = PlaybackState;`, context);
    const state = context.state;
    await state.loadLists();
    function connectChanges() {
        const start = content.indexOf('    // Listen for changes');
        const end = content.indexOf('    function updateAllButtonPositions', start);
        vm.runInContext(content.slice(start, end), context);
    }
    return { state, context, worker, notifications, connectChanges };
}

function popupHarness(data, options = {}) {
    let storageListener;
    const elements = {};
    const element = id => elements[id] ||= {
        value: '', style: {}, checked: false, textContent: '', disabled: false,
        classList: { add() {}, remove() {} }, handlers: {},
        addEventListener(type, fn) { this.handlers[type] = fn; }
    };
    const calls = [];
    const context = vm.createContext({
        console: quiet, URL, setTimeout: () => 0, clearTimeout() {},
        window: { close: () => calls.push(['close']) },
        document: {
            querySelector: element, getElementById: element,
            addEventListener(type, fn) { if (type === 'DOMContentLoaded') fn(); }
        },
        chrome: {
            storage: { onChanged: { addListener(fn) { storageListener = fn; } }, local: {
                get(keys, callback) { const result = structuredClone(data); if (callback) callback(result); return Promise.resolve(result); },
                set(values, callback) { calls.push(['set', values]); callback?.(); }
            } },
            tabs: {
                async query(query) {
                    calls.push(['query', query]);
                    return query.active ? [{ id: 1, url: options.activeUrl || 'https://www.youtube.com/' }] : options.otherTabs || [];
                },
                async sendMessage(id, message, frame) {
                    calls.push(['send', id, message, frame]);
                    if (options.noReceiver) throw new Error('Receiving end does not exist');
                    return options.response || { success: true };
                },
                async create(value) { calls.push(['create', value]); },
                async update(...args) { calls.push(['update', ...args]); }
            },
            windows: { async update(...args) {
                calls.push(['focusWindow', ...args]);
                if (options.focusFailure) throw new Error('Could not focus window');
            } }
        }
    });
    vm.runInContext(read('youtube_preview_popup/popup.js'), context);
    return { elements, calls, storageChanged: (...args) => storageListener(...args),
        click: () => element('open-preview-btn').handlers.click() };
}

class Element {
    constructor(tagName = 'DIV', owner) {
        this.tagName = tagName; this.owner = owner; this.style = {}; this.children = [];
        this.innerHTML = ''; this.textContent = ''; this.parentNode = null;
    }
    get isConnected() { return this === this.owner.body || Boolean(this.parentNode?.isConnected); }
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
    replaceWith(element) {
        const parent = this.parentNode;
        parent.children.splice(parent.children.indexOf(this), 1, element);
        element.parentNode = parent; this.parentNode = null;
    }
    remove() { if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); this.parentNode = null; }
    querySelector(selector) {
        if (selector === 'p') return this.paragraph ||= new Element('P', this.owner);
        return null;
    }
}

function hostHarness() {
    const calls = [], listeners = {};
    const document = {
        referrer: 'https://www.youtube.com/',
        createElement(tag) { return new Element(tag.toUpperCase(), document); },
        getElementById(id) {
            const find = node => node.id === id ? node : node.children.map(find).find(Boolean);
            return find(this.body) || null;
        },
        getElementsByTagName() { return [{ parentNode: { insertBefore() {} } }]; }
    };
    document.body = new Element('BODY', document);
    for (const id of ['player-container', 'landing-page']) {
        const node = document.createElement('div'); node.id = id; document.body.appendChild(node);
    }
    const parent = { postMessage() {} };
    const context = vm.createContext({
        console: quiet, URL, URLSearchParams, document,
        window: { location: { search: `?v=${A}` }, parent, addEventListener: (type, fn) => { listeners[type] = fn; } },
        YT: { PlayerState: { ENDED: 0 }, Player: function (id, options) {
            const oldNode = document.getElementById(id);
            const iframe = document.createElement('iframe'); iframe.id = id; oldNode.replaceWith(iframe);
            return {
                playVideo: () => calls.push(['play']), pauseVideo: () => calls.push(['pause']),
                cueVideoById: videoId => calls.push(['cue', videoId]),
                loadVideoById: videoId => calls.push(['load', videoId])
            };
        } }
    });
    const code = read('docs/index.html').match(/<script>([\s\S]*?)<\/script>/)[1];
    vm.runInContext(code, context);
    context.onYouTubeIframeAPIReady();
    return {
        context, calls, document,
        message: (data, origin = 'https://www.youtube.com', source = parent) => listeners.message({ data, origin, source }),
        ready: () => context.onPlayerReady({ target: context.player })
    };
}

module.exports = { read, root, content, store, workerHarness, playbackHarness, popupHarness, hostHarness, A, B, C, D, E, initial };

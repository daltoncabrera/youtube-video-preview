const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { read } = require('./helpers.cjs');

class Video extends EventTarget {
    constructor(playbackRate = 1.5, muted = false) {
        super(); this.rate = playbackRate; this.muted = muted;
        this.currentSrc = 'blob:ad-one'; this.duration = 30; this.currentTime = 10;
        this.readyState = 4; this.paused = false; this.ended = false;
    }
    get playbackRate() { return this.rate; }
    set playbackRate(value) {
        if (value === this.rate) return;
        this.rate = value;
        queueMicrotask(() => this.dispatchEvent(new Event('ratechange')));
    }
}

function adHarness(options = {}) {
    let tick, changeSetting, onPageHide, onPageShow, loadSettings;
    let now = 1000, timerId = 0;
    const timers = new Map();
    const observers = [], handlers = {};
    const player = { classList: { contains: () => document.ad } };
    const document = {
        ad: options.startWithAd === true, video: new Video(options.rate, options.muted), buttons: [], signals: [], documentElement: {},
        querySelector(selector) { return selector === 'video' ? this.video : player; },
        querySelectorAll(selector) {
            if (selector.includes('.ytp-ad-simple-ad-badge')) return this.signals;
            return selector.includes('.ytp-ad-skip-button') ? this.buttons : [];
        },
        addEventListener(type, callback) { (handlers[type] ||= new Set()).add(callback); },
        removeEventListener(type, callback) { handlers[type]?.delete(callback); },
        fire(type, target) { handlers[type]?.forEach(callback => callback({ target })); }
    };
    const window = {
        location: { pathname: '/embed/AAAAAAAAAAA' },
        addEventListener(type, callback) {
            if (type === 'pagehide') onPageHide = callback;
            if (type === 'pageshow') onPageShow = callback;
        }
    };
    const context = vm.createContext({
        document, window, console, MouseEvent: function () {},
        Date: class extends Date { static now() { return now; } },
        setInterval(callback) { tick = callback; return 1; }, clearInterval() { tick = null; },
        setTimeout(callback, delay) { const id = ++timerId; timers.set(id, { callback, at: now + delay }); return id; },
        clearTimeout(id) { timers.delete(id); },
        MutationObserver: class {
            constructor(callback) { this.callback = callback; observers.push(this); }
            observe() {} disconnect() { this.disconnected = true; }
        },
        chrome: { storage: {
            local: { get(keys, callback) {
                loadSettings = () => callback({ autoSkip: options.enabled !== false });
                if (!options.holdSettings) loadSettings();
            } },
            onChanged: { addListener(callback) { changeSetting = callback; } }
        } }
    });
    vm.runInContext(read('youtube_preview_popup/content.js'), context);
    const mutate = () => observers.forEach(observer => {
        if (!observer.disconnected) observer.callback([{ type: 'attributes', attributeName: 'class', target: player }]);
    });
    function skipButton(onClick = () => {}) {
        return {
            clicks: 0, disabled: false, getClientRects: () => [{}], getAttribute: () => null,
            closest() { return this; }, dispatchEvent() {},
            click() { this.clicks++; document.fire('click', this); onClick(); }
        };
    }
    return {
        document, skipButton, mutate,
        signal: text => ({ textContent: text, getClientRects: () => [{}] }),
        advance(ms) {
            now += ms;
            for (const [id, timer] of [...timers]) {
                if (timer.at <= now) { timers.delete(id); timer.callback(); }
            }
        },
        loadSettings: () => loadSettings(),
        tick: () => tick?.(),
        setEnabled: enabled => changeSetting({ autoSkip: { newValue: enabled } }, 'local'),
        cache: () => onPageHide?.({ persisted: true }),
        resume: () => onPageShow?.({ persisted: true }),
        close: () => onPageHide?.()
    };
}

test('normal ad completion restores the chosen speed and mute state', () => {
    const h = adHarness(); const video = h.document.video;
    h.document.ad = true; h.tick(); assert.equal(video.playbackRate, 8);
    h.document.ad = false; h.tick();
    assert.equal(video.playbackRate, 1.5); assert.equal(video.muted, false);
});

test('skipping an ad restores speed before clicking and does not accelerate during stale ad classes', () => {
    const h = adHarness(); h.document.ad = true; h.tick();
    let rateAtSkip;
    const button = h.skipButton(() => { rateAtSkip = h.document.video.playbackRate; });
    h.document.buttons = [button]; h.tick();
    assert.equal(rateAtSkip, 1.5);
    assert.equal(h.document.video.playbackRate, 1.5);
    h.tick(); assert.equal(h.document.video.playbackRate, 1.5);
});

test('replacing an accelerated ad video does not save 8x as the original content speed', () => {
    const h = adHarness(); const first = h.document.video;
    h.document.ad = true; h.tick();
    h.document.video = new Video(8, true); h.tick();
    h.document.ad = false; h.tick();
    assert.equal(first.playbackRate, 1.5);
    assert.equal(h.document.video.playbackRate, 1.5);
    assert.equal(h.document.video.muted, false);
});

test('a manual skip restores speed without waiting for the next polling tick', () => {
    const h = adHarness(); h.document.ad = true; h.tick();
    h.document.fire('pointerdown', h.skipButton());
    assert.equal(h.document.video.playbackRate, 1.5);
});

test('ad class removal restores speed through the observer before the next tick', () => {
    const h = adHarness(); h.document.ad = true; h.tick();
    h.document.ad = false; h.mutate();
    assert.equal(h.document.video.playbackRate, 1.5);
});

test('a delayed 8x update from the player is repaired after ad completion', async () => {
    const h = adHarness(); h.document.ad = true; h.tick();
    h.document.ad = false; h.tick();
    h.document.video.playbackRate = 8;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.document.video.playbackRate, 1.5);
});

test('user speed changes after an ad become the baseline for the next ad', async () => {
    const h = adHarness(); h.document.ad = true; h.tick();
    h.document.ad = false; h.tick();
    h.document.video.playbackRate = 2;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.document.video.playbackRate, 2);
    h.document.ad = true; h.tick(); h.document.ad = false; h.tick();
    assert.equal(h.document.video.playbackRate, 2);
});

test('disabling auto-skip during an ad restores speed immediately', () => {
    const h = adHarness({ rate: 1.25, muted: true }); h.document.ad = true; h.tick();
    h.setEnabled(false);
    assert.equal(h.document.video.playbackRate, 1.25);
    assert.equal(h.document.video.muted, true);
    h.tick(); assert.equal(h.document.video.playbackRate, 1.25);
});

test('disabled auto-skip never changes the video or clicks skip controls', () => {
    const h = adHarness({ enabled: false }); const button = h.skipButton();
    h.document.ad = true; h.document.buttons = [button]; h.tick();
    assert.equal(h.document.video.playbackRate, 1.5); assert.equal(button.clicks, 0);
});

test('hidden skip controls are ignored and visible controls receive a single click', () => {
    const h = adHarness(); const hidden = h.skipButton(); hidden.getClientRects = () => [];
    const visible = h.skipButton(); h.document.buttons = [hidden, visible]; h.document.ad = true; h.tick();
    assert.equal(hidden.clicks, 0); assert.equal(visible.clicks, 1);
});

test('closing the embed restores the video and stops ad acceleration', () => {
    const h = adHarness(); h.document.ad = true; h.tick(); h.close();
    assert.equal(h.document.video.playbackRate, 1.5);
    h.tick(); assert.equal(h.document.video.playbackRate, 1.5);
});

test('an ad cannot be accelerated before the saved disabled setting finishes loading', () => {
    const h = adHarness({ enabled: false, holdSettings: true, startWithAd: true });
    assert.equal(h.document.video.playbackRate, 1.5);
    h.tick(); assert.equal(h.document.video.playbackRate, 1.5);
    h.loadSettings(); h.tick(); assert.equal(h.document.video.playbackRate, 1.5);
});

test('a user speed change after skip is preserved even while ad classes linger', async () => {
    const h = adHarness(); h.document.ad = true; h.tick();
    h.document.fire('pointerdown', h.skipButton());
    h.document.video.playbackRate = 2;
    await new Promise(resolve => setImmediate(resolve));
    h.document.video.playbackRate = 8;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.document.video.playbackRate, 2);
});

test('the latest user mute choice before an ad is restored', () => {
    const h = adHarness(); h.document.video.muted = true;
    h.document.video.dispatchEvent(new Event('volumechange'));
    h.document.ad = true; h.tick(); h.document.ad = false; h.tick();
    assert.equal(h.document.video.muted, true);
});

test('a cached embed restores speed while suspended and resumes ad handling on return', () => {
    const h = adHarness(); h.document.ad = true; h.tick(); h.cache();
    assert.equal(h.document.video.playbackRate, 1.5);
    h.tick(); assert.equal(h.document.video.playbackRate, 1.5);
    h.document.ad = false; h.resume(); h.document.ad = true; h.tick();
    assert.equal(h.document.video.playbackRate, 8);
    h.document.ad = false; h.tick(); assert.equal(h.document.video.playbackRate, 1.5);
});

test('a skipped ad followed by another ad cannot re-accelerate content before the ad marker clears', () => {
    const h = adHarness(); h.document.ad = true; h.tick();
    h.document.fire('pointerdown', h.skipButton());
    h.document.video = new Video(8, true); h.tick();
    assert.equal(h.document.video.playbackRate, 1.5);
    const button = h.skipButton(); h.document.buttons = [button]; h.tick();
    assert.equal(button.clicks, 1);
    h.document.ad = false; h.document.buttons = []; h.tick();
    h.document.ad = true; h.tick(); assert.equal(h.document.video.playbackRate, 8);
});

test('natural ad completion restores speed on ended even if the ad CSS class has not cleared', () => {
    const h = adHarness(); h.document.ad = true; h.tick();
    h.document.video.dispatchEvent(new Event('ended'));
    assert.equal(h.document.video.playbackRate, 1.5);
    assert.equal(h.document.video.muted, false);
    h.tick(); assert.equal(h.document.video.playbackRate, 1.5);
});

test('content replacing a naturally ended ad cannot inherit 8x while ad classes linger', () => {
    const h = adHarness(); h.document.ad = true; h.tick();
    h.document.video.dispatchEvent(new Event('ended'));
    h.document.video = new Video(8, true); h.mutate(); h.tick();
    assert.equal(h.document.video.playbackRate, 1.5);
    assert.equal(h.document.video.muted, false);
});

test('an ended event in normal content does not change the user speed', () => {
    const h = adHarness({ rate: 2 });
    h.document.video.dispatchEvent(new Event('ended'));
    assert.equal(h.document.video.playbackRate, 2);
    h.document.ad = true; h.tick(); assert.equal(h.document.video.playbackRate, 8);
});

for (const completion of ['skip', 'ended']) {
    test(`a second confirmed ad accelerates after ${completion} without clearing the shared ad class`, () => {
        const h = adHarness(); const label = h.signal('Publicidad 1 de 2 · 0:20');
        h.document.signals = [label]; h.document.ad = true; h.tick();
        if (completion === 'ended') h.document.video.dispatchEvent(new Event('ended'));
        else h.document.fire('pointerdown', h.skipButton());
        h.document.video = new Video(1, false); h.document.video.currentSrc = 'blob:ad-two';
        h.document.video.currentTime = 0; label.textContent = 'Publicidad 2 de 2 · 0:15';
        h.mutate(); h.advance(400); h.tick();
        assert.equal(h.document.video.playbackRate, 8);
        assert.equal(h.document.video.muted, true);
        h.document.video.dispatchEvent(new Event('ended'));
        h.document.ad = false; h.tick();
        assert.equal(h.document.video.playbackRate, 1.5); assert.equal(h.document.video.muted, false);
    });
}

test('an ignored skip click resumes acceleration instead of disabling it for the whole ad', () => {
    const h = adHarness(); h.document.signals = [h.signal('Publicidad · 0:20')];
    h.document.ad = true; h.tick(); const button = h.skipButton(); h.document.buttons = [button];
    h.tick(); assert.equal(h.document.video.playbackRate, 1.5);
    h.document.video.currentTime += 1; h.advance(800); h.tick();
    assert.equal(h.document.video.playbackRate, 8);
    assert.equal(button.clicks, 1, 'Do not restart the transition on every poll of the same skip control');
    h.document.ad = false; h.tick(); assert.equal(h.document.video.playbackRate, 1.5);
});

test('an ignored skip before the first boost preserves the content speed baseline', () => {
    const h = adHarness(); h.document.video.playbackRate = 1;
    h.document.signals = [h.signal('Publicidad · 0:20')]; h.document.ad = true;
    h.document.buttons = [h.skipButton()]; h.tick();
    h.document.video.currentTime += 1; h.advance(800); h.tick();
    assert.equal(h.document.video.playbackRate, 8);
    h.document.ad = false; h.tick(); assert.equal(h.document.video.playbackRate, 1.5);
});

test('late ad UI does not replace the saved content speed with the unaccelerated ad speed', () => {
    const h = adHarness(); h.document.video.playbackRate = 1; h.document.ad = true;
    h.document.buttons = [h.skipButton()]; h.tick();
    h.document.signals = [h.signal('Publicidad · 0:20')];
    h.document.video.currentTime += 1; h.advance(800); h.tick();
    assert.equal(h.document.video.playbackRate, 8);
    h.document.ad = false; h.tick(); assert.equal(h.document.video.playbackRate, 1.5);
});

test('a second ad reusing the same media element and source accelerates with updated ad UI', () => {
    const h = adHarness(); const label = h.signal('Publicidad 1 de 2');
    h.document.signals = [label]; h.document.ad = true; h.tick();
    h.document.video.ended = true; h.document.video.dispatchEvent(new Event('ended'));
    h.document.video.ended = false; h.document.video.currentTime = 0;
    label.textContent = 'Publicidad 2 de 2';
    h.document.video.dispatchEvent(new Event('playing')); h.advance(400); h.tick();
    assert.equal(h.document.video.playbackRate, 8);
});

test('hidden refreshed ad UI is not evidence for accelerating replacement content', () => {
    const h = adHarness(); h.document.signals = [h.signal('Publicidad 1 de 2')];
    h.document.ad = true; h.tick(); h.document.video.dispatchEvent(new Event('ended'));
    h.document.video = new Video(8); h.document.video.currentSrc = 'blob:content';
    const hidden = h.signal('Publicidad 2 de 2'); hidden.getClientRects = () => [];
    h.document.signals = [hidden]; h.advance(1000); h.tick();
    assert.equal(h.document.video.playbackRate, 1.5);
});

for (const reused of [false, true]) {
    test(`a new ad installed before the extension's ended callback still accelerates (reuse=${reused})`, () => {
        const h = adHarness(); const label = h.signal('Publicidad 1 de 2');
        h.document.signals = [label]; h.document.ad = true; h.tick();
        const previous = h.document.video;
        if (!reused) h.document.video = new Video(1);
        h.document.video.currentSrc = 'blob:ad-two'; h.document.video.currentTime = 0;
        label.textContent = 'Publicidad 2 de 2';
        previous.dispatchEvent(new Event('ended'));
        h.advance(400); h.tick();
        assert.equal(h.document.video.playbackRate, 8);
    });
}

test('a replaced ad badge with unchanged text cannot prove another ad', () => {
    const h = adHarness(); h.document.signals = [h.signal('Publicidad')]; h.document.ad = true; h.tick();
    h.document.video.dispatchEvent(new Event('ended'));
    h.document.video = new Video(8); h.document.video.currentSrc = 'blob:ad-two';
    h.document.signals = [h.signal('Publicidad')]; h.advance(400); h.tick();
    assert.equal(h.document.video.playbackRate, 1.5);
});

test('an observer between native ended listeners preserves the previous playable ad snapshot', () => {
    const h = adHarness(); const label = h.signal('Publicidad 1 de 2 · 0:01');
    h.document.signals = [label]; h.document.ad = true; h.tick();
    h.document.video.currentSrc = 'blob:ad-two'; h.document.video.currentTime = 0;
    h.document.video.readyState = 0; label.textContent = 'Publicidad 2 de 2 · 0:16';
    h.mutate(); h.document.video.dispatchEvent(new Event('ended'));
    h.document.video.readyState = 4; h.advance(400); h.tick();
    assert.equal(h.document.video.playbackRate, 8);
});

for (const nextAd of [false, true]) {
    test(`replacement before the extension's native ended listener restores before detaching (nextAd=${nextAd})`, () => {
        const h = adHarness(); const label = h.signal('Publicidad 1 de 2 · 0:01');
        h.document.signals = [label]; h.document.ad = true; h.tick();
        const previous = h.document.video; previous.ended = true;
        const replacement = new Video(1.5); replacement.currentTime = 0; replacement.readyState = 0;
        replacement.currentSrc = nextAd ? 'blob:ad-two' : 'blob:content';
        if (nextAd) label.textContent = 'Publicidad 2 de 2 · 0:16';
        else replacement.duration = 600;
        h.document.video = replacement; h.mutate();
        previous.dispatchEvent(new Event('ended'));
        replacement.readyState = 4; h.advance(400); h.tick();
        assert.equal(replacement.playbackRate, nextAd ? 8 : 1.5);
        assert.equal(replacement.muted, nextAd);
    });
}

test('a reset ad countdown confirms a second ad without an ad index', () => {
    const h = adHarness(); const label = h.signal('Publicidad · 0:01');
    h.document.signals = [label]; h.document.ad = true; h.tick();
    h.document.video.dispatchEvent(new Event('ended'));
    h.document.video.currentSrc = 'blob:ad-two'; h.document.video.currentTime = 0;
    label.textContent = 'Publicidad · 0:20'; h.advance(400); h.tick();
    assert.equal(h.document.video.playbackRate, 8);
});

test('repainted stale skip text cannot accelerate replacement content', () => {
    const h = adHarness(); h.document.signals = [h.signal('Publicidad · 0:20'), h.signal('Saltar')];
    h.document.ad = true; h.tick(); h.document.fire('pointerdown', h.skipButton());
    h.document.video = new Video(8, true); h.document.video.currentSrc = 'blob:content';
    h.document.video.duration = 600; h.document.video.currentTime = 0;
    h.document.signals = [h.document.signals[0], h.signal('Saltar')];
    h.mutate(); h.advance(400); h.tick();
    assert.equal(h.document.video.playbackRate, 1.5);
});

test('previously hidden stale ad text cannot accelerate replacement content', () => {
    const h = adHarness(); const hidden = h.signal('El video se reproducirá después del anuncio');
    hidden.getClientRects = () => [];
    h.document.signals = [h.signal('Publicidad'), hidden]; h.document.ad = true; h.tick();
    h.document.fire('pointerdown', h.skipButton());
    h.document.video = new Video(8, true); h.document.video.currentSrc = 'blob:content';
    h.document.video.duration = 600; h.document.video.currentTime = 0;
    hidden.getClientRects = () => [{}]; h.mutate(); h.advance(400); h.tick();
    assert.equal(h.document.video.playbackRate, 1.5);
});

test('a decreasing stale countdown after ended cannot accelerate content', () => {
    const h = adHarness(); const label = h.signal('0:01');
    h.document.signals = [label]; h.document.ad = true; h.tick();
    h.document.video.dispatchEvent(new Event('ended'));
    h.document.video.currentSrc = 'blob:content'; h.document.video.duration = 600;
    h.document.video.currentTime = 0; label.textContent = '0:00';
    h.mutate(); h.advance(400); h.tick();
    assert.equal(h.document.video.playbackRate, 1.5);
});

test('replacing a skip button cannot bypass the media retry cooldown', () => {
    const h = adHarness(); h.document.signals = [h.signal('Publicidad · 0:20')];
    h.document.ad = true; h.tick(); let clicks = 0;
    for (let i = 0; i < 8; i++) {
        h.document.buttons = [h.skipButton(() => clicks++)]; h.tick();
        h.document.video.currentTime += 0.75; h.advance(750);
    }
    assert.equal(clicks, 3);
});

for (const completion of ['skip', 'ended']) {
    test(`stale ad UI cannot accelerate the main video after ${completion}`, () => {
        const h = adHarness(); h.document.signals = [h.signal('Publicidad 1 de 2 · 0:01')];
        h.document.ad = true; h.tick();
        if (completion === 'ended') h.document.video.dispatchEvent(new Event('ended'));
        else h.document.fire('pointerdown', h.skipButton());
        h.document.video = new Video(8, true); h.document.video.currentSrc = 'blob:content';
        h.document.video.duration = 600; h.document.video.currentTime = 0;
        h.advance(5000); h.tick();
        assert.equal(h.document.video.playbackRate, 1.5);
        assert.equal(h.document.video.muted, false);
    });
}

test('skip button with opacity: 0 or visibility: hidden is not clicked', () => {
    const h = adHarness();
    const invisible = h.skipButton();
    const visible = h.skipButton();
    h.document.buttons = [invisible, visible];
    const styles = new Map([[invisible, { visibility: 'hidden', opacity: '1' }], [visible, { visibility: 'visible', opacity: '1' }]]);
    // Verify with computed styles in an isolated context
    let tick;
    const player = { classList: { contains: () => true } };
    const doc = {
        video: new Video(1.5, false), documentElement: {},
        querySelector: s => s === 'video' ? doc.video : player,
        querySelectorAll: s => s.includes('.ytp-ad-skip-button') ? [invisible, visible] : [],
        addEventListener() {}, removeEventListener() {}
    };
    const ctx = vm.createContext({
        document: doc,
        window: { location: { pathname: '/embed/AAAAAAAAAAA' }, addEventListener() {}, getComputedStyle: el => styles.get(el) },
        console, setInterval: fn => { tick = fn; return 1; }, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
        MutationObserver: class { observe() {} disconnect() {} },
        chrome: { storage: { local: { get: (_, cb) => cb({ autoSkip: true }) }, onChanged: { addListener() {} } } }
    });
    vm.runInContext(read('youtube_preview_popup/content.js'), ctx);
    tick();
    assert.equal(invisible.clicks, 0);
    assert.equal(visible.clicks, 1);
});

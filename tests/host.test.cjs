const test = require('node:test');
const assert = require('node:assert/strict');
const { hostHarness, A, B, C } = require('./helpers.cjs');

test('loading a video and pausing before ready preserves both commands', () => {
    const h = hostHarness();
    h.message({ action: 'loadVideo', videoId: B }); h.message({ action: 'pause' }); h.ready();
    assert.deepEqual(h.calls, [['cue', B]]);
});

test('the newest video wins, and a load supersedes an earlier pause', () => {
    const h = hostHarness();
    h.message({ action: 'loadVideo', videoId: B }); h.message({ action: 'pause' });
    h.message({ action: 'loadVideo', videoId: C }); h.ready();
    assert.deepEqual(h.calls, [['load', C], ['play']]);
});

test('untrusted origins and invalid video IDs cannot replace the pending video', () => {
    const h = hostHarness();
    h.message({ action: 'loadVideo', videoId: B });
    h.message({ action: 'loadVideo', videoId: 'invalid' });
    h.message({ action: 'loadVideo', videoId: C }, 'https://evil.test'); h.ready();
    assert.deepEqual(h.calls, [['load', B], ['play']]);
});

for (const error of [101, 150, 100, 153]) {
    test(`player error ${error} renders a connected recovery panel for the current video`, () => {
        const h = hostHarness(); h.ready();
        h.message({ action: 'loadVideo', videoId: B }); h.context.onPlayerError({ data: error });
        const panel = h.document.getElementById('player-error');
        assert.ok(panel?.isConnected); assert.ok(panel.innerHTML.includes(`watch?v=${B}`));
        assert.ok(panel.querySelector('p').textContent);
        assert.equal(h.document.getElementById('player-container').isConnected, true);
        assert.equal(h.document.getElementById('youtube-player').style.display, 'none');
        h.message({ action: 'loadVideo', videoId: C });
        assert.equal(h.document.getElementById('player-error'), null);
        assert.equal(h.document.getElementById('youtube-player').style.display, 'block');
        assert.deepEqual(h.calls.at(-1), ['load', C]);
    });
}

test('an error before Ready links to the most recently requested video', () => {
    const h = hostHarness();
    h.message({ action: 'loadVideo', videoId: B });
    h.context.onPlayerError({ data: 153 });
    assert.ok(h.document.getElementById('player-error').innerHTML.includes(`watch?v=${B}`));
});

test('a pause before Ready cues the initial video without starting playback', () => {
    const h = hostHarness(); h.message({ action: 'pause' }); h.ready();
    assert.deepEqual(h.calls, [['cue', A]]);
});

test('PiP commands reach the host from the YouTube opener, including navigation', () => {
    const h = hostHarness();
    const opener = {};
    h.context.window.parent.opener = opener;
    h.ready();
    const start = h.calls.length;
    h.message({ action: 'pause' }, undefined, opener);
    h.message({ action: 'loadVideo', videoId: B }, undefined, opener);
    h.message({ action: 'pause' }, undefined, {});
    h.message({ action: 'pause' }, 'https://example.org', opener);
    assert.deepEqual(h.calls.slice(start), [['pause'], ['load', B]]);
});

test('an API load failure keeps the recovery link current as new video commands arrive', () => {
    const h = hostHarness(); h.context.tag.onerror();
    h.message({ action: 'loadVideo', videoId: B });
    assert.ok(h.document.getElementById('player-error').innerHTML.includes(`watch?v=${B}`));
});

test('about:blank referrer falls back to wildcard targetOrigin instead of opaque "null"', () => {
    const h = hostHarness();
    const posted = [];
    h.document.referrer = 'about:blank';
    h.context.window.parent.postMessage = (payload, origin) => posted.push({ payload: { ...payload }, origin });
    h.context.onPlayerStateChange({ data: 0 });
    h.context.onPlayerStateChange({ data: 1 });
    h.context.onPlayerStateChange({ data: 2 });
    assert.deepEqual(posted, [
        { payload: { action: 'videoEnded' }, origin: '*' },
        { payload: { action: 'playbackState', state: 'playing' }, origin: '*' },
        { payload: { action: 'playbackState', state: 'paused' }, origin: '*' }
    ]);
});

test('valid YouTube referrer scopes postMessage targetOrigin to YouTube', () => {
    const h = hostHarness();
    const posted = [];
    h.document.referrer = 'https://www.youtube.com/watch?v=AAAAAAAAAAA';
    h.context.window.parent.postMessage = (payload, origin) => posted.push({ payload: { ...payload }, origin });
    h.context.onPlayerStateChange({ data: 0 });
    assert.deepEqual(posted, [{ payload: { action: 'videoEnded' }, origin: 'https://www.youtube.com' }]);
});

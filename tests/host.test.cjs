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

test('an API load failure keeps the recovery link current as new video commands arrive', () => {
    const h = hostHarness(); h.context.tag.onerror();
    h.message({ action: 'loadVideo', videoId: B });
    assert.ok(h.document.getElementById('player-error').innerHTML.includes(`watch?v=${B}`));
});

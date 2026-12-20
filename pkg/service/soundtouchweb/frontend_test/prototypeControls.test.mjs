import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { api } from '../static/js/api.js';
import { controlTargets, startPrototypeLiveState } from '../static/js/prototypeData.js';

const hooks = registerHooks({
    resolve(specifier, context, next) {
        const vendor = { preact: 'preact.module.js', 'preact/hooks': 'preact-hooks.module.js' }[specifier];
        return next(vendor ? new URL('../static/lib/' + vendor, import.meta.url).href : specifier, context);
    },
});
const { h, render, options } = await import('../static/lib/preact.module.js');
const { createPrototypeVolume, muteAction, transportActions, usePrototypeTransport } =
    await import('../static/js/prototypeControls.js');
hooks.deregister();

const ok = data => ({ success: true, data });
const flush = () => new Promise(resolve => setImmediate(resolve));
const source = { Source: 'STORED_MUSIC', PlayStatus: 'PLAY_STATE', Track: 'Track one' };
const standalone = { leader: null };

function target(name = 'a', level = 35, revision = 1, nowPlaying = source) {
    return {
        hardwareId: name, id: name, identity: name,
        status: { epoch: 1, revision, nowPlayingRevision: revision, connectivity: 'online',
            nowPlaying, volume: { ActualVolume: level, MuteEnabled: false } },
    };
}

function pair() {
    return ['a', 'b'].map(id => ({
        card: { id }, reach: 'Online',
        device: { ...target(id), controlId: id, direct: true },
    }));
}

function project(bound, claims = [], reads = [standalone, standalone], fresh = true, extra = []) {
    return controlTargets(bound, [...bound.map(({ device }) => device), ...extra], claims, reads, fresh);
}

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { resolve, promise };
}

function volumeHarness(t, initial = target(), overrides = {}) {
    let current = initial;
    const writes = [];
    const reads = [];
    const pending = [];
    const volume = createPrototypeVolume({
        interval: 0,
        getTarget: () => current,
        onChange() {},
        onReadback(_id, status) {
            if (current && status.revision > current.status.revision) current = { ...current, status };
        },
        client: {
            zoneMemberVolume(master, member, level) {
                writes.push([master, member, level]);
                const request = deferred();
                pending.push(request);
                return request.promise;
            },
            volume(id, level) {
                writes.push([id, level]);
                if (overrides.volume) return overrides.volume();
                const request = deferred();
                pending.push(request);
                return request.promise;
            },
            async device(id) {
                reads.push(id);
                return overrides.device?.() ?? ok({ info: { device_id: id }, status: current.status });
            },
        },
    });
    t.after(volume.dispose);
    return {
        ...volume, writes, reads, pending,
        update(value) { current = value; return volume.state(); },
        submit(level) { volume.input(level); volume.commit(level); },
    };
}

test('T01: only a fresh, unique, directly addressable physical target can get controls', () => {
    const bound = pair();
    assert.ok(project(bound).every(item => item.target && item.transport));
    assert.ok(project(bound, [], [], false).every(item => !item.target && !item.transport));
    assert.equal(project(bound, [], [standalone, standalone], true, [bound[0].device])[0].target, null);
    for (const reach of ['Offline', 'Stale', 'Unknown', 'Unconfigured', 'Missing']) {
        assert.equal(project([{ ...bound[0], reach }, bound[1]])[0].target, null);
    }
    bound[0].device.direct = false;
    assert.equal(project(bound)[0].target, null);
});

test('T02: Play only resumes a paused current track and Pause uses its own key', () => {
    assert.deepEqual(transportActions(target()).toggle, { action: 'pause', key: 'PAUSE' });
    assert.deepEqual(transportActions(target('a', 35, 1, { ...source, PlayStatus: 'PAUSE_STATE' })).toggle,
        { action: 'play', key: 'PLAY' });
    for (const PlayStatus of ['STOP_STATE', 'STANDBY', 'BUFFERING_STATE', 'INVALID_PLAY_STATE']) {
        assert.equal(transportActions(target('a', 35, 1, { ...source, PlayStatus })).toggle, undefined);
    }
    assert.equal(transportActions(target('a', 35, 1, { Source: 'SPOTIFY', PlayStatus: 'PAUSE_STATE' })).toggle, undefined);
});

test('T03: Stop and directional skip obey the live source and each direction flag', () => {
    for (const Source of ['STORED_MUSIC', 'SPOTIFY']) {
        const actions = transportActions(target('a', 35, 1, { ...source, Source, SkipEnabled: {} }));
        assert.equal(actions.stop.key, 'STOP');
        assert.equal(actions.next.key, 'NEXT_TRACK');
        assert.equal(actions.previous, undefined);
        const previous = transportActions(target('a', 35, 1, { ...source, Source, SkipPreviousEnabled: {} }));
        assert.equal(previous.previous.key, 'PREV_TRACK');
        assert.equal(previous.next, undefined);
    }
    for (const Source of ['RADIO_BROWSER', 'TUNEIN', 'BLUETOOTH', 'AUX', 'STANDBY', 'UNKNOWN']) {
        assert.deepEqual(transportActions(target('a', 35, 1, { ...source, Source, SkipEnabled: {} })), {});
    }
});

test('T04: mute needs reliable boolean volume readback and a verified standalone target', () => {
    const own = { cardId: 'a', identity: 'a' };
    const speaker = target();
    assert.equal(muteAction(speaker, own).action, 'mute-on');
    speaker.status.volume.MuteEnabled = true;
    assert.equal(muteAction(speaker, own).action, 'mute-off');
    assert.equal(muteAction(speaker, { ...own, group: true }), null);
    assert.equal(muteAction(speaker, null), null);
    delete speaker.status.volume.MuteEnabled;
    assert.equal(muteAction(speaker, own), null);
});

test('T05: range input previews numbers and only change commits the final level', async t => {
    const volume = volumeHarness(t);
    volume.input(0);
    volume.input(100);
    assert.deepEqual(volume.writes, []);
    assert.deepEqual(volume.state(), { confirmed: 35, value: 100, message: '', enabled: true });
    volume.commit(100);
    volume.commit(100);
    assert.deepEqual(volume.writes, [['a', 100]]);
    volume.update(target('a', 100, 2));
    volume.pending[0].resolve(ok());
    await flush();
    assert.equal(volume.state().confirmed, 100);
    assert.equal(volume.state().message, 'Volume confirmed');
});

test('T06: live changes and older request completion cannot roll back a new drag', async t => {
    const volume = volumeHarness(t);
    volume.submit(44);
    volume.input(71);
    volume.update(target('a', 44, 2));
    volume.pending[0].resolve(ok());
    await flush();
    assert.equal(volume.state().value, 71);
    assert.equal(volume.state().confirmed, 44);
    volume.commit(71);
    assert.deepEqual(volume.writes, [['a', 44], ['a', 71]]);
    volume.pending[1].resolve(ok());
});

test('T07: keyboard commits collapse to the latest final value in request order', async t => {
    const volume = volumeHarness(t);
    volume.submit(36);
    volume.submit(37);
    volume.submit(38);
    volume.submit(38);
    assert.deepEqual(volume.writes, [['a', 36]]);
    volume.pending[0].resolve(ok());
    await flush();
    assert.deepEqual(volume.writes, [['a', 36], ['a', 38]]);
    volume.pending[1].resolve(ok());
});

test('T08: individual volume writes proceed independently across devices', async t => {
    const first = volumeHarness(t);
    const second = volumeHarness(t, target('b'));
    first.submit(48);
    second.submit(0);
    assert.deepEqual(first.writes, [['a', 48]]);
    assert.deepEqual(second.writes, [['b', 0]]);
    second.update(target('b', 0, 2));
    second.pending[0].resolve(ok());
    await flush();
    assert.equal(second.state().confirmed, 0);
    assert.equal(first.state().confirmed, 35);
    first.pending[0].resolve(ok());

    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
        requests.push([url, opts.method]);
        return { json: async () => ok() };
    });
    const direct = volumeHarness(t, { ...target(), id: 'a%20speaker' }, {
        volume: () => api.volume('a%20speaker', 57),
    });
    direct.submit(57);
    await flush();
    assert.deepEqual(requests, [['/api/control/devices/a%20speaker/volume/57', 'POST']]);
});

test('T09: a definitive error resyncs and surfaces failure without retrying', async t => {
    const volume = volumeHarness(t, target(), {
        volume: async () => ({ success: false, error: 'Device not found' }),
    });
    volume.submit(80);
    await flush();
    assert.equal(volume.state().message, 'Volume change failed');
    assert.equal(volume.state().value, 35);
    assert.deepEqual(volume.writes, [['a', 80]]);
    assert.deepEqual(volume.reads, ['a']);
});

test('T10: timeout keeps write ordering and late readback can verify the result', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const volume = volumeHarness(t);
    volume.submit(54);
    t.mock.timers.tick(5000);
    assert.match(volume.state().message, /timed out/);
    assert.deepEqual(volume.writes, [['a', 54]]);
    volume.update(target('a', 54, 2));
    volume.pending[0].resolve(ok());
    await flush();
    assert.equal(volume.state().message, 'Volume confirmed');
});

test('T11: ambiguous write failure is reconciled by matching fresh device readback', async t => {
    const volume = volumeHarness(t, target(), {
        volume: async () => { throw new Error('Connection lost'); },
        device: () => ok({ info: { device_id: 'a' }, status: target('a', 55, 2).status }),
    });
    volume.submit(55);
    await flush();
    assert.equal(volume.state().message, 'Volume confirmed');
    assert.equal(volume.state().value, 55);
    assert.equal(volume.writes.length, 1);
});

test('T12: wrong identity or older readback cannot replace the confirmed level', async t => {
    for (const info of [{ device_id: 'b' }, { device_id: 'a' }]) {
        const volume = volumeHarness(t, target('a', 35, 3), {
            volume: async () => ok(),
            device: () => ok({ info, status: target('a', 55, 2).status }),
        });
        volume.submit(55);
        await flush();
        assert.equal(volume.state().value, 35);
        assert.equal(volume.state().message, 'Volume change unverified');
    }
});

test('T13: target loss discards a queued write and an uncommitted gesture', async t => {
    const volume = volumeHarness(t);
    volume.submit(44);
    volume.submit(72);
    volume.input(90);
    assert.equal(volume.update(null).enabled, false);
    volume.update(target('a', 30, 2));
    volume.commit(90);
    volume.pending[0].resolve(ok());
    await flush();
    assert.deepEqual(volume.writes, [['a', 44]]);
    assert.deepEqual(volume.reads, []);
    assert.equal(volume.state().value, 30);
});

test('T14: common-zone members resolve to one verified leader and keep individual targets', () => {
    const bound = pair();
    const [first, second] = project(bound, [{ leader: 'b', members: ['a', 'b', 'c'] }], []);
    assert.deepEqual(first.transport, second.transport);
    assert.equal(first.transport.cardId, 'b');
    assert.equal(first.transport.group, true);
    assert.notEqual(first.target.id, second.target.id);
});

test('T15: conflicting claims, inconsistent members and external leaders are disabled', () => {
    const bound = pair();
    for (const [claims, reads] of [
        [[{ leader: 'c', members: ['a', 'b', 'c'] }], []],
        [[{ leader: 'a', members: ['a', 'b'] }, { leader: 'b', members: ['a', 'b'] }], []],
        [[], [{ leader: 'a', members: ['a', 'b'] }, { leader: 'a', members: ['a', 'b', 'c'] }]],
        [[], [standalone, { leader: 'b', members: ['a', 'b'] }]],
    ]) {
        assert.ok(project(bound, claims, reads).every(item => item.target && !item.transport));
    }
});

test('T16: a common-zone command is sent once through the leader across renders', async t => {
    const [first, second] = project(pair(), [{ leader: 'b', members: ['a', 'b'] }], []);
    const write = deferred();
    const preflight = deferred();
    const calls = [];
    const verification = [];
    const device = { ...second, id: 'b' };
    const root = { childNodes: [] };
    const original = options.requestAnimationFrame;
    options.requestAnimationFrame = callback => callback();
    t.after(() => { render(null, root); options.requestAnimationFrame = original; });
    t.mock.method(globalThis, 'fetch', (url, opts = {}) => {
        calls.push([url, opts.method ?? 'GET']);
        if (url.endsWith('/now-playing')) return Promise.resolve({
            json: async () => ok({ info: { device_id: 'b' },
                status: target('b', 35, 2, { ...source, PlayStatus: 'STOP_STATE' }).status }),
        });
        if (url.endsWith('/key/STOP')) return Promise.resolve({ ok: true, json: async () => ok() });
        return write.promise;
    });
    let controller;
    function Mount() {
        controller = usePrototypeTransport(device, () => device, () => {}, (originId, route) => {
            verification.push([originId, route.cardId]);
            return preflight.promise;
        });
        return null;
    }
    render(h(Mount), root);
    const action = transportActions(second.target).toggle;
    assert.ok(controller.run(first.transport, 'toggle', action, 'a'));
    render(h(Mount), root);
    assert.equal(controller.run(second.transport, 'toggle', action, 'b'), false);
    assert.deepEqual(verification, [['a', 'b']]);
    assert.deepEqual(calls, []);
    preflight.resolve(true);
    await flush();
    assert.equal(controller.run(second.transport, 'toggle', action, 'b'), false);
    assert.deepEqual(calls, [['/api/control/devices/b/key/PAUSE', 'POST']]);
    write.resolve({ ok: false, status: 400, json: async () => ({ success: false }) });
    await flush();
    render(h(Mount), root);
    assert.ok(controller.run(first.transport, 'stop', transportActions(second.target).stop, 'a'));
    await flush();
    assert.equal(controller.text, 'Playback stopped');
    assert.deepEqual(calls.slice(1), [
        ['/api/control/devices/b/key/STOP', 'POST'],
        ['/api/control/devices/b/now-playing', 'GET'],
    ]);
});

test('T17: live close, visibility loss and contradictory zone readbacks block commands', async () => {
    let socket;
    let controls;
    const document = new EventTarget();
    document.visibilityState = 'visible';
    const inventory = {
        a: { info: { device_id: 'a' }, status: target().status },
        b: { info: { device_id: 'b' }, status: target('b').status },
    };
    let zone = ok({ isStandalone: true, members: [] });
    const stop = startPrototypeLiveState({
        config: { 'soundtouch-10': 'a', 'wireless-link': 'b' }, onChange(_state, next) { controls = next; },
        mergeDevicesSnapshot: (_previous, next) => next,
        mergeStatusUpdate: (previous, id, status) => ({ ...previous, [id]: { ...previous[id], status } }),
        browser: {
            location: { protocol: 'https:', host: 'synthetic.invalid' }, document,
            WebSocket: class { constructor() { socket = this; } close() {} },
            setTimeout: () => 1, clearTimeout() {},
        },
        readAPI: { devices: () => new Promise(() => {}), zone: async () => zone },
    });
    const snapshot = () => socket.onmessage({ data: JSON.stringify({ type: 'devices', data: inventory }) });
    try {
        assert.equal(controls[0].target, null);
        snapshot();
        await flush();
        assert.ok(controls[0].target);
        const expected = controls[0].transport;
        assert.equal(await stop.verifyTransport('soundtouch-10', expected), true);
        zone = ok({ isSlave: true, masterHwId: 'external', members: [{ deviceIds: ['a'] }] });
        assert.equal(await stop.verifyTransport('soundtouch-10', expected), false);
        assert.equal(controls[0].transport, null);
        document.visibilityState = 'hidden';
        document.dispatchEvent(new Event('visibilitychange'));
        snapshot();
        assert.equal(controls[0].target, null);
        document.visibilityState = 'visible';
        document.dispatchEvent(new Event('visibilitychange'));
        assert.equal(controls[0].target, null);
        snapshot();
        assert.ok(controls[0].target);
        socket.onclose();
        assert.equal(controls[0].target, null);
    } finally {
        stop();
    }
});

test('T18: route cancellation and disposal never submit an unfinished range gesture', t => {
    const volume = volumeHarness(t);
    volume.input(80);
    volume.cancel();
    volume.commit(80);
    volume.input(82);
    volume.dispose();
    volume.commit(82);
    assert.deepEqual(volume.writes, []);
});

test('T19: overview is read-only and detail retains accessible prototype controls', async () => {
    const app = await readFile(new URL('../static/js/prototypeApp.js', import.meta.url), 'utf8');
    const index = await readFile(new URL('../static/index.html', import.meta.url), 'utf8');
    const css = await readFile(new URL('../static/css/prototype.css', import.meta.url), 'utf8');
    const overview = app.slice(app.indexOf('function Overview('), app.indexOf('function Detail('));
    const detail = app.slice(app.indexOf('function Detail('), app.indexOf('function Prototype('));
    const controls = app.slice(app.indexOf('function Controls('), app.indexOf('function Overview('));
    assert.match(overview, /<\$\{Reachability\}/);
    assert.match(overview, /<\$\{Playback\}/);
    assert.match(overview, /confirmedVolume\(device.target\)/);
    assert.match(overview, /Bestätigte Lautstärke .*Nicht verfügbar/);
    assert.match(overview, /<a class="at-row" href=\$\{devicePath/);
    assert.doesNotMatch(overview, /<\$\{Controls\}|<(?:button|input)\b|on(?:Click|Input|Change)=/);
    assert.match(detail, /<\$\{Controls\}/);
    for (const label of ['Previous', 'Play', 'Pause', 'Stop', 'Next', 'Mute', 'Unmute']) {
        assert.match(app, new RegExp("^    " + label + ": 'M", 'm'));
        assert.ok(controls.includes("'" + label + "'"), label);
    }
    assert.match(controls, /aria-label=\$\{controlLabels\[label\] \+ .*device.name\}/);
    assert.match(controls, /aria-busy=\$\{Boolean\(busy\)\}/);
    assert.match(controls, /disabled=\$\{!actions\[name\] \|\| !transport \|\| busy\}/);
    assert.doesNotMatch(controls, /Wiedergabe hier nicht steuerbar/);
    assert.ok(controls.includes('message && html`<p class="at-control-status"'));
    assert.match(controls, /<svg [^>]+aria-hidden="true" focusable="false"/);
    assert.match(controls, /<path d=\$\{controlSymbols\[label\]\}/);
    assert.match(css, /\.at-transport button \{[^}]*min-height: 44px;[^}]*min-width: 44px;/);
    assert.match(css, /\.at-transport button:focus-visible/);
    assert.match(controls, /<label .*for=.*volumeId/);
    assert.match(controls, /type="range" min="0" max="100" step="1"/);
    assert.match(controls, /onInput=.*volume.input/);
    assert.match(controls, /onChange=.*volume.commit/);
    assert.match(index, /preview \? '.*prototypeApp.js' : '.*app.js'/);
});

const station = { Source: 'RADIO_BROWSER', Location: '/fm4', ItemName: 'FM4', Type: 'stationurl' };
const playing = { Source: station.Source, PlayStatus: 'PLAY_STATE', ContentItem: station };

function radioHarness(t, reset = {}, grouped = false) {
    const device = { id: 'b', target: target('b', 5, 1, playing),
        transport: grouped ? { identity: 'pair', cardId: 'b', group: true, members: ['a', 'b'] }
            : { identity: 'b', cardId: 'b' } };
    const state = { device, keys: [], now: playing, bank: [{ ID: 3, ContentItem: station }], verified: true };
    device.target.status.presets = { Preset: structuredClone(state.bank) };
    const root = { childNodes: [] };
    let page = 'detail';
    function Mount() {
        state.controller = usePrototypeTransport(device, () => device, (_, status) => {
            device.target = { ...device.target, status };
            state.navigate(page);
        }, async () => state.verified);
        return null;
    }
    state.navigate = route => { page = route; render(h(Mount, { page }), root); };
    t.after(() => render(null, root));
    const reply = status => ok({ info: { device_id: 'b' }, status });
    t.mock.method(api, 'devicePresets', async (id, { headers }) => {
        if (state.bankError) throw new Error('Bank unavailable');
        assert.equal(id, 'b');
        assert.equal(headers['X-AfterTouch-Preset-Target'], 'b');
        assert.equal(headers['X-AfterTouch-Preset-Epoch'], '1');
        return reply({ ...device.target.status, revision: device.target.status.revision + 1, presets: state.bank === null ? null : { Preset: state.bank } });
    });
    t.mock.method(api, 'deviceNowPlaying', async () => {
        const { revision, nowPlayingRevision } = device.target.status;
        return reply({ ...device.target.status, revision: revision + 1,
            nowPlayingRevision: nowPlayingRevision + (state.stale ? 0 : 1), nowPlaying: state.now });
    });
    t.mock.method(api, 'keyChecked', async (id, key) => {
        state.keys.push([id, key]);
        state.now = key === 'STOP' ? reset : state.result || playing;
        state.stale = state.staleAfterWrite;
        return ok();
    });
    state.run = async name => {
        const controller = state.controller;
        assert.ok(controller.run(device.transport, name, controller.actions[name], grouped ? 'a' : 'b'));
        await flush();
        state.navigate(page);
    };
    state.navigate(page);
    return state;
}

for (const reset of [{}, null, { Source: 'STANDBY' }, { PlayStatus: 'STOP_STATE' }]) {
    test('confirmed radio STOP survives page change and resumes identical preset after ' + JSON.stringify(reset), async t => {
        const state = radioHarness(t, reset);
        await state.run('stop');
        assert.equal(state.controller.text, 'Playback stopped');
        for (const route of ['overview', 'library', 'radio', 'radio-browser', 'bluetooth', 'spotify', 'aux']) {
            state.navigate(route);
            assert.ok(state.controller.actions.toggle);
        }
        await state.run('toggle');
        assert.deepEqual(state.keys, [['b', 'STOP'], ['b', 'PRESET_3']]);
        assert.equal(state.controller.text, 'Station playback confirmed');
        assert.equal(state.controller.actions.toggle, undefined);
    });
}

for (const [reason, change] of Object.entries({
    external: s => { s.now = { ...playing, ContentItem: { ...station, Location: '/other' } }; },
    source: s => { s.now = { Source: 'AUX', PlayStatus: 'STOP_STATE' }; },
    account: s => { s.now = { ...playing, SourceAccount: 'other', PlayStatus: 'STOP_STATE' }; },
    duplicate: s => s.bank.push({ ID: 4, ContentItem: station }),
    mutation: s => { s.bank[0].ContentItem = { ...station, ItemName: 'Changed' }; },
    moved: s => { s.bank[0].ID = 5; },
    stale: s => { s.stale = true; },
    leader: s => { s.verified = false; },
})) {
    test('radio resume refuses ' + reason, async t => {
        const state = radioHarness(t, {}, reason === 'leader');
        await state.run('stop');
        change(state);
        await state.run('toggle');
        assert.deepEqual(state.keys, [['b', 'STOP']]);
        assert.match(state.controller.text, /changed|verified/i);
    });
}

for (const reason of ['offline', 'ambiguous', 'epoch', 'device', 'leader', 'group']) {
    test('radio memory expires on ' + reason + ' even after restoration', async t => {
        const state = radioHarness(t, {}, true);
        await state.run('stop');
        const { target, transport } = state.device;
        const saved = state.controller.actions.toggle;
        if (reason === 'offline') state.device.target = { ...target, status: { ...target.status, connectivity: 'offline' } };
        if (reason === 'ambiguous') state.device.target = null;
        if (reason === 'epoch') state.device.target = { ...target, status: { ...target.status, epoch: 2 } };
        if (reason === 'device') state.device.target = { ...target, hardwareId: 'a' };
        if (reason === 'leader') state.device.transport = { ...transport, cardId: 'a' };
        if (reason === 'group') state.device.transport = { cardId: 'b', identity: 'b' };
        state.navigate('overview');
        Object.assign(state.device, { target, transport });
        state.navigate('detail');
        assert.equal(state.controller.actions.toggle, undefined);
        assert.equal(state.controller.run(transport, 'toggle', saved, 'a'), false);
        assert.deepEqual(state.keys, [['b', 'STOP']]);
    });
}

test('stale STOP readback cannot arm Play', async t => {
    const state = radioHarness(t);
    state.staleAfterWrite = true;
    await state.run('stop');
    assert.equal(state.controller.actions.toggle, undefined);
    assert.equal(state.controller.text, 'Stop command unverified');
});

test('native radio Play checks the station returned by the leader', async t => {
    const state = radioHarness(t, { ...playing, PlayStatus: 'STOP_STATE', PlayEnabled: {} }, true);
    await state.run('stop');
    state.result = { ...playing, ContentItem: { ...station, Location: '/other' } };
    await state.run('toggle');
    assert.deepEqual(state.keys, [['b', 'STOP'], ['b', 'PLAY']]);
    assert.equal(state.controller.text, 'Station playback unverified');
});

test('a live Radio Browser stream without a preset reconnects through its provider', async t => {
    const state = radioHarness(t);
    state.bank = [];
    const requests = [];
    t.mock.method(api, 'radioBrowserPlayChecked', async (id, content) => {
        requests.push([id, content.location, content.type]);
        state.now = playing;
        return ok();
    });
    await state.run('stop');
    state.navigate('bluetooth');
    await state.run('toggle');
    assert.deepEqual(requests, [['b', '/fm4', 'stationurl']]);
    assert.deepEqual(state.keys, [['b', 'STOP']]);
    assert.equal(state.controller.text, 'Station playback confirmed');
});

for (const unavailable of ['rejected', 'missing', 'recovered']) {
    test('STOP confirms without reading presets when bank is ' + unavailable, async t => {
        const state = radioHarness(t, { Source: 'STANDBY' });
        delete state.device.target.status.presets;
        state.bankError = unavailable !== 'missing';
        if (!state.bankError) state.bank = null;
        const original = structuredClone(state.bank);
        await state.run('stop');
        assert.equal(api.devicePresets.mock.callCount(), 0);
        assert.deepEqual(state.keys, [['b', 'STOP']]);
        assert.equal(state.controller.text, 'Playback stopped');
        state.navigate('overview');
        if (unavailable === 'recovered') state.bankError = false;
        await state.run('toggle');
        assert.equal(api.devicePresets.mock.callCount(), 1);
        assert.deepEqual(state.bank, original);
        if (unavailable === 'recovered') {
            assert.deepEqual(state.keys, [['b', 'STOP'], ['b', 'PRESET_3']]);
            assert.equal(state.controller.text, 'Station playback confirmed');
        } else {
            assert.deepEqual(state.keys, [['b', 'STOP']]);
            assert.match(state.controller.text, /Preset changed or could not be uniquely verified/);
        }
    });
}

test('DLNA mode icons reflect reported settings and keys advance one step', () => {
    for (const [current, next, label] of [['OFF', 'ONE', 'Off'], ['ONE', 'ALL', 'One'], ['ALL', 'OFF', 'All']]) {
        const now = { ...source, RepeatSetting: 'REPEAT_' + current, ShuffleSetting: 'SHUFFLE_ON' };
        const actions = transportActions(target('a', 35, 1, now));
        assert.equal(actions.repeat.label, 'Repeat' + label);
        assert.equal(actions.repeat.key, 'REPEAT_' + next);
        assert.equal(actions.shuffle.label, 'ShuffleOn');
        assert.equal(actions.shuffle.key, 'SHUFFLE_OFF');
        now.ShuffleSetting = 'SHUFFLE_OFF';
        assert.equal(transportActions(target('a', 35, 1, now)).shuffle.key, 'SHUFFLE_ON');
        now.Source = 'SPOTIFY';
        assert.equal(transportActions(target('a', 35, 1, now)).repeat, undefined);
    }
    assert.equal(transportActions(target()).shuffle, undefined);
});

test('missing or unknown DLNA modes leave the other reported control available', () => {
    for (const value of [undefined, '', 'UNKNOWN']) {
        const actions = settings => transportActions(target('a', 35, 1, { ...source, ...settings }));
        const repeat = actions({ ShuffleSetting: value, RepeatSetting: 'REPEAT_ONE' });
        assert.equal(repeat.shuffle, undefined);
        assert.equal(repeat.repeat.label, 'RepeatOne');
        const shuffle = actions({ ShuffleSetting: 'SHUFFLE_OFF', RepeatSetting: value });
        assert.equal(shuffle.repeat, undefined);
        assert.equal(shuffle.shuffle.label, 'ShuffleOff');
    }
});

test('DLNA readbacks cannot substitute a different level for a slider gesture', t => {
    const volume = volumeHarness(t, target('a', 0));
    volume.input(5);
    volume.update(target('a', 10, 2, { Source: 'UPNP' }));
    volume.commit(40);
    volume.commit(5);
    assert.deepEqual(volume.writes, []);
    assert.equal(volume.state().value, 10);
});

test('individual member volume follows role swaps and discards a late member read', async t => {
    const bound = pair();
    bound[0].device.controlId = 'host:1';
    const route = leader => project(bound, [{ leader, members: ['a', 'b'] }])[1].target;
    const reply = deferred();
    const v = volumeHarness(t, route('a'), { device: () => reply.promise });
    v.submit(0);
    assert.deepEqual(v.writes, [['host%3A1', 'b', 0]]);
    v.pending[0].resolve(ok());
    await flush();
    assert.deepEqual(v.reads, ['b']);
    v.update(route('b'));
    reply.resolve(ok({ info: { device_id: 'b' }, status: target('b', 0, 2).status }));
    await flush();
    assert.equal(v.state().confirmed, 35);
    assert.equal(v.state().message, '');
    v.submit(0);
    assert.deepEqual(v.writes[1], ['b', 0]);
    v.update(route('a'));
    v.pending[1].resolve(ok());
    await flush();
    assert.deepEqual(v.reads, ['b']);
    assert.equal(v.update(project(bound, [], [])[1].target).enabled, false);
});

function storedHarness(t, grouped = false) {
    const state = radioHarness(t, {}, grouped);
    const status = state.device.target.status;
    status.nowPlaying = { Source: 'STORED_MUSIC', PlayStatus: 'PLAY_STATE', Track: 'One',
        SkipPreviousEnabled: true, SkipEnabled: true, Time: { Position: 30 } };
    state.navigate('library');
    return state;
}

test('explicit stored skips release on acceptance and observe restart separately from track change', async t => {
    const state = storedHarness(t);
    const status = state.device.target.status;
    await state.run('previous');
    assert.match(state.controller.text, /Previous accepted/);
    assert.equal(state.controller.isBusy(), false);
    status.nowPlaying = { ...status.nowPlaying, Time: { Position: 0 } };
    status.nowPlayingRevision++;
    state.navigate('library');
    assert.match(state.controller.text, /position reset/);
    await state.run('previous');
    status.nowPlaying = { ...status.nowPlaying, Track: 'Earlier' };
    status.nowPlayingRevision++;
    state.navigate('library');
    assert.equal(state.controller.text, 'Track changed.');
    await state.run('next');
    await state.run('next');
    assert.deepEqual(state.keys.map(([, key]) => key), ['PREV_TRACK', 'PREV_TRACK', 'NEXT_TRACK', 'NEXT_TRACK']);
    assert.equal(api.deviceNowPlaying.mock.callCount(), 0);
});

for (const reason of ['hardware', 'epoch', 'group', 'zone']) {
    test('stored skip rejects changed ' + reason, async t => {
        const state = storedHarness(t, reason === 'group');
        const { controller, device } = state;
        state.verified = reason !== 'zone';
        controller.run(device.transport, 'next', controller.actions.next, device.id);
        if (reason === 'epoch') device.target.status.epoch++;
        if (reason === 'hardware') device.target.hardwareId = 'wrong';
        await flush();
        assert.deepEqual(state.keys, []);
    });
}

test('uncertain stored skip never retries', async t => {
    const state = storedHarness(t);
    api.keyChecked.mock.mockImplementation(async () => { throw new Error('timeout'); });
    await state.run('next');
    assert.equal(api.keyChecked.mock.callCount(), 1);
    assert.equal(state.controller.text, 'Skip unverified.');
});

test('Spotify retains the discrete skip verification window', async t => {
    const state = radioHarness(t);
    state.device.target.status.nowPlaying = {
        Source: 'SPOTIFY', TrackID: 'before', PlayStatus: 'PLAY_STATE', SkipEnabled: true,
    };
    state.navigate('detail');
    await state.run('next');
    assert.equal(state.controller.isBusy(), true);
    assert.equal(state.controller.run(state.device.transport, 'next', state.controller.actions.next, 'b'), false);
    assert.deepEqual(state.keys, [['b', 'NEXT_TRACK']]);
});

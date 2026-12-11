import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createPrototypeSources, sourceView } from '../static/js/prototypeSources.js';

const hooks = registerHooks({
    resolve(specifier, context, next) {
        const vendors = { preact: 'preact.module.js', 'preact/hooks': 'preact-hooks.module.js' };
        const vendor = vendors[specifier];
        return next(vendor ? new URL('../static/lib/' + vendor, import.meta.url).href : specifier, context);
    },
});
const { transportActions } = await import('../static/js/prototypeControls.js');
hooks.deregister();

const bluetooth = 'BLUETOOTH';
const inventory = (Source, Status = 'READY') => ({ Source, Status });
const playing = (Source, Status) => ({
    Source, DeviceID: 'physical', ...(Status && { ConnectionStatusInfo: { Status } }),
});

function fixture({ type = bluetooth, items = [inventory(type)], now = playing('STANDBY'),
    after = playing(type), select, verify = async () => true, settingsSupport = true } = {}) {
    const calls = [];
    const status = { epoch: 1, revision: 1, nowPlayingRevision: 1, connectivity: 'online',
        sources: { SourceItem: items }, nowPlaying: now };
    const target = { hardwareId: 'physical', id: 'control', identity: 'target', status };
    const route = 'source-page';
    const context = { cardId: 'speaker', type, route, target, status, transport: { identity: target.identity, cardId: 'speaker' } };
    let reply = { success: true, data: { info: { device_id: 'physical' },
        status: { ...status, revision: 2, nowPlayingRevision: 2, nowPlaying: after } } };
    let current = context;
    const controller = createPrototypeSources({
        api: {
            settings: async () => ({ success: true, data: { targetIdentity: 'physical',
                support: { bluetoothPair: settingsSupport } } }),
            bluetoothPair: async (...args) => { calls.push(['pair', ...args]); return { success: true }; },
            selectSource: async (...args) => {
                calls.push(['select', ...args]);
                return select ? select() : { success: true };
            },
            deviceNowPlaying: async () => reply,
        },
        getRoute: () => current, verifyTransport: verify, onChange() {},
        resync: () => calls.push(['resync']),
        acceptReadback(id, status) {
            assert.equal(id, target.id);
            sync({ ...context, status, target: { ...target, status } });
        },
    });
    function sync(next) {
        current = next;
        controller.sync(next);
    }
    sync(context);
    return { controller, calls, context, sync, setReply: next => { reply = next; },
        run: action => controller.run(action, route) };
}

test('Bluetooth opens passively and distinguishes inventory, active source and connection', () => {
    const { controller, calls, context } = fixture();
    assert.deepEqual(calls, []);
    assert.deepEqual(sourceView(context.status, bluetooth), {
        availability: 'Ready', active: false, connection: 'Unknown', account: '',
    });
    assert.equal(controller.state().active, false);
    for (const [wire, label] of [['CONNECTED', 'Connected'], ['DISCONNECTED', 'Disconnected'],
        ['DISCOVERABLE', 'Pairing mode'], ['unexpected', 'Unknown']]) {
        const view = sourceView({ ...context.status, nowPlaying: playing(bluetooth, wire) }, bluetooth);
        assert.equal(view.active, true);
        assert.equal(view.connection, label);
    }
    assert.equal(sourceView({ ...context.status, sourcesStale: true }, bluetooth).availability, 'Unknown');
    assert.equal(fixture({ items: [inventory(bluetooth, 'UNAVAILABLE')] }).controller.state().availability, 'Unavailable');
});

test('explicit Bluetooth activation writes once and confirms newer readback', async () => {
    const f = fixture();
    await Promise.all([f.run('activate'), f.run('activate')]);
    await f.run('activate');
    assert.deepEqual(f.calls, [['select', 'control', bluetooth, '']]);
    assert.equal(f.controller.state().message, 'Source activation confirmed.');
});

test('explicit Bluetooth pairing requires supported settings and verifies discoverable mode', async () => {
    const f = fixture({ after: playing(bluetooth, 'DISCOVERABLE') });
    await f.run('pair');
    assert.deepEqual(f.calls, [['pair', 'control', 'physical']]);
    assert.equal(f.controller.state().message, 'Bluetooth pairing mode confirmed.');
    const unsupported = fixture({ settingsSupport: false });
    await unsupported.run('pair');
    assert.deepEqual(unsupported.calls, []);
});

test('Bluetooth rejection resynchronizes playback without repeating the write', async () => {
    const f = fixture({ select: async () => ({ success: false }), after: playing('STANDBY') });
    await f.run('activate');
    assert.equal(f.calls.length, 1);
    assert.equal(f.controller.state().message, 'Source request rejected.');
    assert.equal(f.controller.state().active, false);
});

test('Spotify inventory is per speaker and exposes no source write', async () => {
    const spotify = 'SPOTIFY';
    const wirelessLink = fixture({ type: spotify, now: { ...playing(spotify), Track: 'Current track' } });
    const soundTouch10 = fixture({ type: spotify, items: [inventory(spotify, 'UNAVAILABLE')] });
    assert.equal(wirelessLink.controller.state().availability, 'Ready');
    assert.equal(wirelessLink.controller.state().active, true);
    assert.equal(soundTouch10.controller.state().availability, 'Unavailable');
    for (const f of [wirelessLink, soundTouch10]) {
        await f.run('activate');
        await f.run('pair');
        assert.deepEqual(f.calls, []);
    }
});

test('AUX navigation is passive and explicit activation confirms the selected input', async () => {
    const aux = { ...inventory('AUX'), SourceAccount: 'AUX1' };
    const f = fixture({ type: 'AUX', items: [aux], after: { ...playing('AUX'), SourceAccount: 'AUX1' } });
    assert.deepEqual(f.calls, []);
    await f.run('activate');
    assert.deepEqual(f.calls, [['select', 'control', 'AUX', 'AUX1']]);
    assert.equal(f.controller.state().message, 'Source activation confirmed.');
    const wrongJack = fixture({ type: 'AUX', items: [aux], after: { ...playing('AUX'), SourceAccount: 'AUX2' } });
    await wrongJack.run('activate');
    assert.equal(wrongJack.controller.state().message, 'Source change unverified.');
});

test('missing or ambiguous AUX, offline targets and uncertain zones disable writes', async () => {
    for (const items of [[], [inventory('AUX', 'UNAVAILABLE')], [inventory('AUX'), inventory('AUX')]]) {
        const f = fixture({ type: 'AUX', items });
        await f.run('activate');
        assert.deepEqual(f.calls, []);
    }
    for (const patch of [{ target: null, status: null }, { transport: null },
        { transport: { identity: 'target', cardId: 'speaker', group: true } }]) {
        const f = fixture({ type: 'AUX' });
        f.sync({ ...f.context, ...patch });
        await f.run('activate');
        assert.deepEqual(f.calls, []);
    }
    const changedZone = fixture({ type: 'AUX', verify: async () => false });
    await changedZone.run('activate');
    assert.deepEqual(changedZone.calls, []);
});

test('route changes invalidate pending writes and discard late readback', async () => {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const check = fixture({ type: 'AUX', verify: () => pending });
    const first = check.run('activate');
    check.sync(null);
    check.sync(check.context);
    finish(true);
    await first;
    assert.deepEqual(check.calls, []);
    let finishWrite;
    const write = new Promise(resolve => { finishWrite = resolve; });
    const f = fixture({ type: 'AUX', select: () => write });
    const operation = f.run('activate');
    await Promise.resolve();
    assert.equal(f.calls.length, 1);
    f.sync(null);
    finishWrite({ success: true });
    await operation;
    assert.equal(f.controller.state().message, undefined);
});

test('invalid readback triggers resync and an external switch wins over an older reply', async () => {
    const invalid = fixture({ type: 'AUX' });
    invalid.setReply({ success: false });
    await invalid.run('activate');
    assert.deepEqual(invalid.calls, [['select', 'control', 'AUX', ''], ['resync']]);
    assert.equal(invalid.controller.state().message, 'Source change unverified.');

    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const f = fixture({ type: 'AUX', select: () => pending });
    const operation = f.run('activate');
    await Promise.resolve();
    const status = { ...f.context.status, revision: 3, nowPlayingRevision: 3, nowPlaying: playing('SPOTIFY') };
    f.sync({ ...f.context, status, target: { ...f.context.target, status } });
    finish({ success: true });
    await operation;
    assert.equal(f.controller.state().active, false);
    assert.equal(f.controller.state().message, 'Source change unverified.');
});

test('shared transport follows actual playback while another source is open', () => {
    const now = { ...playing('SPOTIFY'), Track: 'Current track', PlayStatus: 'PLAY_STATE', SkipEnabled: true };
    const f = fixture({ type: 'AUX', now });
    assert.equal(f.controller.state().active, false);
    assert.deepEqual(Object.keys(transportActions(f.context.target)), ['toggle', 'stop', 'next']);
    const bt = fixture({ now: { ...playing(bluetooth, 'CONNECTED'), PlayStatus: 'PLAY_STATE' } });
    assert.deepEqual(transportActions(bt.context.target), {});
});

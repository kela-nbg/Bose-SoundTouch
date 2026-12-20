import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createPrototypeRadio } from '../static/js/prototypeRadio.js';
import { readPrototypeConfig, sources, startPrototypeLiveState } from '../static/js/prototypeData.js';
import { devicePath, resolveRoute, sourcePath } from '../static/js/prototypeNavigation.mjs';

const vendors = {
    preact: 'preact.module.js',
    'preact/hooks': 'preact-hooks.module.js',
    htm: 'htm.module.js',
};
const hooks = registerHooks({
    resolve(specifier, context, next) {
        const vendor = vendors[specifier];
        return next(vendor ? new URL('../static/lib/' + vendor, import.meta.url).href : specifier, context);
    },
});
globalThis.document = { getElementById: () => null };
const { mergeDevicesSnapshot, mergeStatusUpdate } = await import('../static/js/app.js');
const { transportActions } = await import('../static/js/prototypeControls.js');
const { createPrototypeLibrary } = await import('../static/js/prototypeLibrary.js');
delete globalThis.document;
hooks.deregister();

const firstId = 'synthetic-hardware-a';
const secondId = 'synthetic-hardware-b';
const config = { 'soundtouch-10': firstId, 'wireless-link': secondId };
const status = (revision, extra) => ({ epoch: 1, revision, connectivity: 'online', ...extra });
const speaker = (id, current = status(1), name = 'Reported device') => ({
    info: { device_id: id, name }, status: current,
});
const both = (first, second) => ({ 'control #1': speaker(firstId, first), other: speaker(secondId, second) });
const ok = data => ({ success: true, data });
const standalone = ok({ isStandalone: true, members: [] });
const rawZone = (Master, ...members) => ({ Master, Members: members.map(DeviceID => ({ DeviceID })) });
const flush = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

function harness(t, options = {}) {
    const sockets = [];
    const snapshots = [];
    let latestControls;
    const calls = [];
    const timers = new Map();
    const document = new EventTarget();
    document.visibilityState = 'visible';
    let timerId = 0;
    class WebSocket {
        constructor(url) {
            this.url = url;
            sockets.push(this);
        }

        close() { this.closed = true; }
        send() { assert.fail('Unexpected WebSocket write'); }
        message(msg) { this.onmessage?.({ data: JSON.stringify(msg) }); }
        snapshot(data) { this.message({ type: 'devices', data }); }
        delta(data, deviceId = 'control #1') { this.message({ type: 'status_update', deviceId, data }); }
    }
    const browser = {
        location: { protocol: 'https:', host: 'isolated.invalid' },
        document, WebSocket,
        setTimeout(callback, delay) {
            timers.set(++timerId, { callback, delay });
            return timerId;
        },
        clearTimeout(id) { timers.delete(id); },
    };
    const stop = startPrototypeLiveState({
        config: options.config === undefined ? config : options.config,
        mergeDevicesSnapshot, mergeStatusUpdate, browser,
        onChange(state, controls) {
            snapshots.push(state);
            latestControls = controls;
            options.publish?.({ ...state.devices[0], ...controls[0] });
        },
        readAPI: options.useRealAPI ? undefined : {
            devices() {
                calls.push('devices');
                return options.devices?.() ?? new Promise(() => {});
            },
            zone(id) {
                calls.push(id);
                return options.zone?.(id) ?? Promise.resolve(standalone);
            },
        },
    });
    t.after(stop);
    return {
        sockets, snapshots, calls, timers, stop,
        get ws() { return sockets.at(-1); },
        get state() { return snapshots.at(-1); },
        get controls() { return latestControls; },
        visibility(value) {
            document.visibilityState = value;
            document.dispatchEvent(new Event('visibilitychange'));
        },
        retry() {
            const [id, { callback, delay }] = timers.entries().next().value;
            timers.delete(id);
            callback();
            return delay;
        },
    };
}

test('T01: two permanent named cards bind only configured hardware IDs', t => {
    const live = harness(t);
    const wrong = speaker('synthetic-unrelated', status(1), 'SoundTouch Wireless Link');
    live.ws.snapshot({ ...both(), [secondId]: wrong });
    assert.deepEqual(live.state.devices.map(({ name, reach }) => [name, reach]), [
        ['SoundTouch 10', 'Online'], ['SoundTouch Wireless Link', 'Online'],
    ]);
    live.ws.snapshot({ wrong, 'new control key': speaker(firstId, status(2), 'Renamed') });
    assert.deepEqual(live.state.devices.map(({ id, reach }) => [id, reach]), [
        ['soundtouch-10', 'Online'], ['wireless-link', 'Missing'],
    ]);
    assert.doesNotMatch(JSON.stringify(live.state), /synthetic-|new control key|Renamed/);
});

test('T02: runtime configuration comes from the server-rendered page', t => {
    const browser = textContent => ({
        document: { getElementById(id) {
            assert.equal(id, 'aftertouch-device-config');
            return textContent === undefined ? null : { textContent };
        } },
        get sessionStorage() {
            assert.fail('Device IDs must come from the server');
        },
    });
    assert.deepEqual(readPrototypeConfig(browser(JSON.stringify(config))), config);
    assert.equal(readPrototypeConfig(browser('null')), null);
    assert.equal(readPrototypeConfig(browser('{')), null);
    assert.equal(readPrototypeConfig(browser()), null);
    const live = harness(t, { config: null });
    live.ws.snapshot(both());
    assert.deepEqual(live.state.devices.map(device => device.reach), ['Unconfigured', 'Unconfigured']);
});

test('T03: unknown, ambiguous, missing, stale and offline stay distinct', t => {
    const live = harness(t);
    assert.equal(live.state.devices[0].reach, 'Unknown');
    live.ws.snapshot({ ...both(), duplicate: speaker(firstId) });
    assert.equal(live.state.devices[0].reach, 'Unknown');
    live.ws.snapshot({ 'control #1': speaker(firstId, {}) });
    assert.equal(live.state.devices[1].reach, 'Missing');
    live.ws.snapshot(both(status(2, { connectivity: 'offline' }), status(2, { connectivity: 'stale' })));
    assert.deepEqual(live.state.devices.map(device => device.reach), ['Offline', 'Stale']);
});

test('T04: overview, detail and source routes resolve the same current card', t => {
    const live = harness(t);
    live.ws.snapshot(both());
    live.ws.delta(status(2, { nowPlaying: { Track: 'Live track' } }));
    const { devices } = live.state;
    const [card] = devices;
    assert.equal(resolveRoute(devicePath(card.id), devices, sources).device, card);
    assert.equal(resolveRoute(sourcePath(card.id, 'radio'), devices, sources).device, card);
    assert.equal(card.playback.title, 'Live track');
    live.ws.snapshot({});
    assert.equal(resolveRoute(devicePath(card.id), live.state.devices, sources).device.reach, 'Missing');
    assert.equal(live.sockets.length, 1);
});

test('T05: initial REST snapshot, malformed payload and automatic socket recovery', async t => {
    const good = harness(t, { devices: async () => ok(both()) });
    const bad = harness(t, { devices: async () => ok([]) });
    await flush();
    assert.equal(good.state.devices[0].reach, 'Online');
    assert.match(bad.state.message, /Device API unavailable/);
    bad.ws.onmessage({ data: '{' });
    bad.ws.snapshot(both());
    assert.equal(bad.state.message, '');
    assert.equal(bad.state.devices[0].reach, 'Online');
    assert.equal(good.ws.url, 'wss://isolated.invalid/api/control/ws');
});

test('T06: delayed HTTP inventory cannot roll back live inventory, including removal', async t => {
    const first = deferred();
    const live = harness(t, { devices: () => first.promise });
    live.ws.snapshot(both(status(3), status(3)));
    live.ws.delta(status(4, { nowPlaying: { Track: 'Latest' } }));
    first.resolve(ok({ 'control #1': speaker(firstId, status(1)) }));
    await flush();
    assert.equal(live.state.devices[0].playback.title, 'Latest');
    assert.equal(live.state.devices[1].reach, 'Online');
    live.ws.snapshot(both(status(2), status(2)));
    assert.equal(live.state.devices[0].playback.title, 'Latest');
});

test('T07: reconnect marks data stale, backs off and accepts a new epoch', t => {
    const live = harness(t);
    live.ws.snapshot(both(status(50, { nowPlaying: { Track: 'Old' } })));
    live.ws.onclose();
    assert.equal(live.state.devices[0].reach, 'Stale');
    assert.equal(live.state.devices[0].playback.title, 'Playback unavailable');
    assert.equal(live.retry(), 1000);
    live.ws.onclose();
    assert.equal(live.retry(), 2000);
    live.ws.onopen();
    live.ws.snapshot(both(status(0, { epoch: 2, nowPlaying: { Track: 'Recovered' } })));
    assert.equal(live.state.devices[0].playback.title, 'Recovered');
    assert.equal(live.timers.size, 0);
});

test('T08: visible resync reuses the socket and rejects an overtaken foreground read', async t => {
    const foreground = deferred();
    const refreshed = deferred();
    let reads = 0;
    const live = harness(t, {
        devices: () => [Promise.resolve(ok(both())), foreground.promise, refreshed.promise][reads++],
    });
    live.ws.snapshot(both());
    await flush();
    live.visibility('hidden');
    assert.equal(reads, 1);
    live.visibility('visible');
    assert.equal(reads, 2);
    live.ws.delta(status(3, { nowPlaying: { Track: 'New event' } }));
    foreground.resolve(ok({}));
    await flush();
    assert.equal(live.state.devices[0].playback.title, 'New event');
    assert.equal(live.state.devices[1].reach, 'Online');
    assert.equal(live.controls[0].target, null);
    assert.equal(reads, 3);
    refreshed.resolve(ok(both()));
    await flush();
    assert.equal(live.controls[0].target?.status.revision, 3);
    assert.equal(live.controls[1].target?.status.revision, 1);
    let foregroundReads = 0;
    const foregroundOnly = harness(t, {
        devices: async () => ++foregroundReads === 1 ? ok(both()) : ok({}),
    });
    await flush();
    foregroundOnly.visibility('visible');
    await flush();
    assert.equal(foregroundOnly.state.devices[0].reach, 'Missing');
    assert.equal(foregroundOnly.sockets.length, 1);
    assert.equal(live.sockets.length, 1);
});

test('T09: cleanup closes the socket, cancels retries and ignores in-flight work', async t => {
    const pending = deferred();
    const live = harness(t, { devices: () => pending.promise });
    live.ws.onclose();
    assert.equal(live.timers.size, 1);
    live.stop();
    const count = live.snapshots.length;
    pending.resolve(ok(both()));
    live.visibility('visible');
    await flush();
    assert.equal(live.snapshots.length, count);
    assert.equal(live.timers.size, 0);
    const active = harness(t);
    active.stop();
    assert.equal(active.ws.closed, true);
    assert.equal(active.ws.onmessage, null);
});

test('T10: real metadata, artwork, source, play status and zero volume are retained', t => {
    const live = harness(t);
    live.ws.snapshot(both(status(2, {
        nowPlaying: { Track: 'Song', Artist: 'Artist', Album: 'Album', StationName: 'Station',
            Source: 'RADIO_BROWSER', PlayStatus: 'PLAY_STATE', Art: { URL: '/art/song' } },
        volume: { ActualVolume: 0 },
    })));
    assert.deepEqual(live.state.devices[0].playback, {
        title: 'Song', artist: 'Artist', album: 'Album', station: 'Station',
        artwork: '/art/song', source: 'RADIO_BROWSER', playStatus: 'PLAY_STATE', volume: 0,
    });
});

test('T11: standby, stopped, missing and offline data have no fake volume or cached track', t => {
    const live = harness(t);
    live.ws.snapshot(both());
    assert.deepEqual(live.state.devices[0].playback, { title: 'No track information', volume: null });
    live.ws.delta(status(2, { nowPlaying: { Source: 'STANDBY', Track: 'Cached' } }));
    assert.equal(live.state.devices[0].playback.title, 'Standby');
    live.ws.delta(status(3, { nowPlaying: { PlayStatus: 'STOP_STATE', Track: 'Cached' } }));
    assert.equal(live.state.devices[0].playback.title, 'No track');
    live.ws.delta(status(4, { connectivity: 'offline', nowPlaying: { Track: 'Cached' }, volume: { ActualVolume: 5 } }));
    assert.deepEqual(live.state.devices[0].playback, { title: 'Device is offline' });
});

test('T12: a live master claim establishes a common zone and leader, then dissolves', async t => {
    const live = harness(t);
    live.ws.snapshot(both(status(1, { zone: rawZone(firstId, secondId) })));
    assert.deepEqual(live.state.zone, { label: 'Multiroom · Common zone', leader: 'SoundTouch 10' });
    assert.deepEqual(live.calls, ['devices']);
    live.ws.delta(status(2));
    assert.equal(live.state.zone.label, 'Multiroom · Unknown');
    await flush();
    assert.equal(live.state.zone.label, 'Multiroom · Separate');
    assert.deepEqual(live.calls, ['devices', 'control%20%231', 'other']);
    live.ws.snapshot(both(status(3), status(3)));
    assert.equal(live.calls.length, 3);
    const external = 'synthetic-external';
    live.ws.snapshot({
        ...both(status(4), status(4)),
        external: speaker(external, status(1, { zone: rawZone(external, firstId, secondId) }), 'Other room'),
    });
    assert.deepEqual(live.state.zone, { label: 'Multiroom · Common zone', leader: 'Other room' });
    live.ws.snapshot({
        ...both(status(5), status(5)),
        external: speaker(external, status(2, { zone: rawZone(external, firstId, secondId) }), external),
    });
    assert.equal(live.state.zone.leader, undefined);
});

test('T13: late zone responses, failed reads and stereo/Bluetooth never stand in for multiroom', async t => {
    const pending = deferred();
    const live = harness(t, { zone: () => pending.promise });
    live.ws.snapshot({
        'control #1': {
            ...speaker(firstId, status(1, { nowPlaying: { Source: 'BLUETOOTH' }, group: { ID: 'stereo' } })),
            settingsTargets: [{ physicalId: secondId, controlId: 'hidden', role: 'RIGHT', status: status(1) }],
            stereoPair: { id: 'stereo' },
        },
    });
    assert.equal(live.state.devices[1].reach, 'Online');
    assert.equal(live.state.zone.label, 'Multiroom · Unknown');
    live.ws.snapshot(both(status(2, { connectivity: 'stale' }), status(2)));
    pending.resolve(standalone);
    await flush();
    assert.equal(live.state.zone.label, 'Multiroom · Unknown');
    const failing = harness(t, { zone: async () => { throw new Error(); } });
    failing.ws.snapshot(both());
    await flush();
    assert.equal(failing.state.zone.label, 'Multiroom · Unknown');
});

test('T14: the only API requests in the prototype are inventory and zone GETs', async t => {
    const requests = [];
    const responses = [ok(both()), standalone, standalone];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        requests.push([url, options.method ?? 'GET']);
        return { json: async () => responses.shift() };
    });
    const live = harness(t, { useRealAPI: true });
    await flush();
    assert.deepEqual(requests, [
        ['/api/control/devices', 'GET'],
        ['/api/control/devices/control%20%231/zone', 'GET'],
        ['/api/control/devices/other/zone', 'GET'],
    ]);
    assert.equal(live.state.zone.label, 'Multiroom · Separate');
    assert.equal(live.timers.size, 0);
});

test('T15: the default HTML entry point requires server configuration and honors explicit UI selection', async () => {
    const html = await readFile(new URL('../static/index.html', import.meta.url), 'utf8');
    const bootstrap = html.match(/<script>\s*(var ui =[\s\S]*?)<\/script>/)[1];
    const fallback = html.match(/id="aftertouch-device-config">([^<]+)<\/script>/)[1];
    const configured = JSON.stringify(config);
    const legacy = ['/app/static/js/app.js'];
    const prototype = ['/app/static/css/prototype.css', '/app/static/js/prototypeApp.js'];
    for (const [search, textContent, expected] of [
        ['', fallback, legacy],
        ['', configured, prototype],
        ['?ui=legacy', configured, legacy],
        ['?ui=other', configured, legacy],
        ['?ui=prototype', fallback, prototype],
        ['?ui=prototype', configured, prototype],
    ]) {
        const assets = [];
        const append = element => assets.push(element.href || element.src);
        runInNewContext(bootstrap, {
            URLSearchParams, location: { search },
            document: {
                getElementById: () => ({ textContent }),
                createElement: () => ({}),
                head: { appendChild: append },
                body: { appendChild: append },
            },
        });
        assert.deepEqual(assets, expected);
    }
});

test('E06/E13: browsing radio preserves the shared DLNA player and accepts external playback and volume', async t => {
    const live = harness(t);
    const playing = {
        Source: 'STORED_MUSIC', PlayStatus: 'PLAY_STATE', Track: 'DLNA track',
    };
    live.ws.snapshot(both(status(1, { nowPlayingRevision: 1, nowPlaying: playing, volume: { ActualVolume: 12 } })));
    await flush();
    const cardId = live.state.devices[0].id;
    const radio = createPrototypeRadio({
        getContext: () => ({
            provider: 'tunein',
            device: { ...live.state.devices[0], ...live.controls[0] },
        }),
        api: {
            tuneInBrowse: async () => ok({ bmx_sections: [{ items: [{ name: 'Local' }] }] }),
        },
        onChange() {},
    });
    const route = resolveRoute(sourcePath(cardId, 'radio'), live.state.devices, sources);
    assert.equal(route.device.id, cardId);
    radio.sync();
    await radio.browse();
    assert.equal(radio.state().sections[0].items[0].name, 'Local');
    assert.equal(live.state.devices[0].playback.title, 'DLNA track');
    assert.equal(transportActions(live.controls[0].target).toggle?.action, 'pause');

    live.ws.delta(status(2, {
        nowPlayingRevision: 2,
        nowPlaying: { ...playing, PlayStatus: 'PAUSE_STATE', TrackID: 'dlna-1' },
        volume: { ActualVolume: 33 },
    }));
    radio.sync();
    assert.equal(live.state.devices[0].playback.volume, 33);
    assert.equal(transportActions(live.controls[0].target).toggle?.action, 'play');
    assert.equal(radio.state().sections[0].items[0].name, 'Local');
    assert.ok(live.calls.every(call => ['devices', 'control%20%231', 'other'].includes(call)));
});

test('UPNP volume changes stay read-only and stale samples cannot replace newer levels', t => {
    const live = harness(t);
    const sample = (revision, level) => status(revision, {
        nowPlayingRevision: revision, nowPlaying: { Source: 'UPNP', PlayStatus: 'PLAY_STATE' },
        volume: { ActualVolume: level, TargetVolume: 0 },
    });
    live.ws.snapshot(both(sample(1, 0), sample(1, 0)));
    live.ws.delta(sample(3, 10));
    live.ws.delta(sample(2, 40));
    assert.equal(live.controls[0].target.status.volume.ActualVolume, 10);
    assert.equal(live.controls[1].target.status.volume.ActualVolume, 0);
    assert.deepEqual(transportActions(live.controls[0].target), {});
});

test('READY library remains read-only across foreground and socket loss, then revalidates', async t => {
    let device;
    const calls = [];
    const disk = { udn: 'disk', name: 'DiskStation', registered: true, ready: true };
    const folder = { name: 'Music', location: 'old-token', isDir: true, type: 'dir' };
    const library = createPrototypeLibrary({
        api: {
            libraryServers() { calls.push('list'); return ok([disk]); },
            libraryBrowse(_, frame) { calls.push(frame.location); return ok({ entries: [{ ...folder }] }); },
        },
        getDevice: () => device, onChange() {},
        verifyTransport() { calls.push('write'); return true; },
    });
    const live = harness(t, { publish(next) { device = next; library.sync(device); } });
    live.ws.snapshot(both(status(1, { nowPlayingRevision: 1 })));
    await flush();
    await library.openFolder(library.state().entries[0]);
    const old = library.state().stack.at(-1);
    live.visibility('hidden');
    live.visibility('visible');
    live.ws.onclose();
    assert.equal(library.state().server.name, 'DiskStation');
    assert.equal(library.state().cached, true);
    assert.equal(library.state().error, '');
    assert.equal(library.state().stack.at(-1).label, 'Music');
    await library.playFolder(old, () => false);
    live.retry();
    live.ws.snapshot(both(status(2, { epoch: 2, nowPlayingRevision: 2 })));
    await flush();
    await library.playFolder(old, () => false);
    assert.deepEqual(calls, ['list', '', 'old-token', 'list', '']);
    assert.equal(library.state().cached, false);
});

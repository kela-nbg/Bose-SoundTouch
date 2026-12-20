import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createLibraryHistory, libraryDeviceId, sourcePath } from '../static/js/prototypeNavigation.mjs';
import { registerHooks } from 'node:module';
import { api } from '../static/js/api.js';

const hooks = registerHooks({
    resolve(name, context, next) {
        const file = { preact: 'preact.module.js', 'preact/hooks': 'preact-hooks.module.js', htm: 'htm.module.js' }[name];
        return next(file ? new URL('../static/lib/' + file, import.meta.url).href : name, context);
    },
});
const { h, render, options } = await import('../static/lib/preact.module.js');
const { createPrototypeLibrary, filterLibraryEntries, libraryPlaybackReason, LibraryPlayback } =
    await import('../static/js/prototypeLibrary.js');
hooks.deregister();

let timers;
test.beforeEach(t => {
    timers = t.mock.timers;
    timers.enable({ apis: ['setTimeout', 'Date'] });
    t.mock.method(api, 'deviceNowPlaying', () => { throw new Error('Unexpected read'); });
    const original = options.requestAnimationFrame;
    options.requestAnimationFrame = callback => callback();
    t.after(() => { options.requestAnimationFrame = original; });
});

async function settle(pending) {
    await tick();
    for (const delay of [2000, 3000, 5000]) {
        timers.tick(delay);
        await tick();
    }
    return pending;
}

const disk = { udn: 'disk', name: 'DiskStation', ready: true, registered: true };
const other = { udn: 'other', name: 'Other', ready: true, registered: true };
const track = { name: 'Track', location: '/opaque%2Ftrack?x=1', type: 'track', playable: true };
const folder = { name: 'Folder', location: '/container/0%2F7', type: 'dir', isDir: true, playable: true };
const ok = data => ({ success: true, data });
const page = (entries, totalItems = entries.length) => ok({ entries, totalItems });
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => Promise.withResolvers();

function speaker(id = 'one', epoch = 1) {
    return {
        id,
        target: { id: id + '%3A123', hardwareId: id.toUpperCase(), identity: id + epoch,
            status: { epoch, revision: 10, connectivity: 'online', nowPlayingRevision: 10 } },
        transport: { cardId: id, identity: id + epoch },
    };
}

function fixture(overrides = {}, onNavigate) {
    let device = speaker();
    let relay;
    const calls = [];
    const reply = (changes = {}) => ok({
        info: { device_id: 'ONE' },
        status: { epoch: 1, revision: 12, nowPlayingRevision: 11, connectivity: 'online',
            nowPlaying: { DeviceID: 'ONE', Source: 'STORED_MUSIC', PlayStatus: 'PLAY_STATE',
                ContentItem: { Type: 'track', SourceAccount: 'disk/0', Location: track.location } },
            webSocketConnected: true,
            ...changes },
    });
    const endpoints = {
        servers: () => ok([disk]),
        refresh: async id => {
            const response = await endpoints.servers(id);
            return response.success ? ok({ servers: response.data, refreshed: false }) : response;
        },
        browse: () => page([folder, track]),
        play: () => ok({}),
        nowPlaying: reply,
        zone: () => true,
        ...overrides,
    };
    const call = name => (...args) => {
        calls.push([name, ...args]);
        return endpoints[name](...args);
    };
    const root = { childNodes: [] };
    api.deviceNowPlaying.mock.mockImplementation(call('nowPlaying'));
    function draw() {
        const request = library.playback();
        render(request ? h(LibraryPlayback, { key: request.key, request }) : null, root);
    }
    const library = createPrototypeLibrary({
        api: { libraryRemoveServer: call('remove'), devicePresets: call('bank'), storePresetContent: call('store'), libraryDiscover: call('discover'), libraryAddServer: call('add'), libraryServers: call('servers'), libraryRefreshServers: call('refresh'), libraryBrowse: call('browse'),
            libraryPlayChecked: call('play') },
        getDevice: () => device,
        getRelay: () => relay,
        verifyTransport: call('zone'),
        acceptReadback: (...args) => calls.push(['accept', ...args]),
        onChange: draw,
        onNavigate,
    });
    const set = (next, navigation) => { device = next; library.sync(device, navigation); draw(); };
    const start = async () => { set(device); await tick(); };
    const setRelay = next => { relay = next?.target; library.sync(device); };
    return { library, setRelay, state: library.state, start, set, calls, endpoints, reply,
        begin: (item = track) => library.play(item, () => false),
        play: (item = track, busy = () => false) => settle(library.play(item, busy)) };
}

test('T01 device route and physical read target stay separate', async () => {
    const devices = [speaker(), speaker('two')];
    const sources = [{ id: 'library' }, { id: 'radio' }];
    for (const { id } of devices) assert.equal(libraryDeviceId(sourcePath(id, 'library'), devices, sources), id);
    assert.equal(libraryDeviceId(sourcePath('one', 'radio'), devices, sources), null);
    assert.equal(libraryDeviceId(sourcePath('missing', 'library'), devices, sources), null);
    const f = fixture();
    f.set(devices[1]);
    await tick();
    assert.deepEqual(f.calls[0], ['servers', 'two%3A123']);
});

test('T02 single ready server auto-opens once, without playback', async () => {
    const f = fixture();
    await f.start();
    assert.equal(f.state().server, disk);
    assert.deepEqual(f.calls.map(call => call[0]), ['servers', 'browse']);
    assert.deepEqual(f.calls[1][2], { account: 'disk/0', location: '', type: '' });
    f.library.showServers();
    await f.library.refresh();
    assert.equal(f.state().message, 'Serverliste unverändert.');
    assert.equal(f.state().server, null);
    assert.deepEqual(f.calls.at(-1), ['refresh', 'one%3A123', 'ONE', 1]);
});

test('T03 multiple servers require selection, and unavailable servers cannot open', async () => {
    const offline = { ...other, ready: false };
    const f = fixture({ servers: () => ok([disk, offline]) });
    await f.start();
    assert.equal(f.calls.length, 1);
    await f.library.openServer(offline);
    assert.equal(f.calls.length, 1);
    await f.library.openServer(disk);
    assert.equal(f.state().server, disk);
});

test('T18 explicit refresh targets the owner and removes a disappeared server from the view', async () => {
    const f = fixture();
    await f.start();
    f.endpoints.servers = () => ok([other]);
    await f.library.refresh();
    assert.deepEqual(f.state().servers, [other]);
    assert.equal(f.state().server, null);
    assert.deepEqual(f.calls.at(-1), ['refresh', 'one%3A123', 'ONE', 1]);
});

test('T05–T07 nested browse uses opaque IDs, supports back, root, and server changes', async () => {
    const deeper = { ...folder, name: 'Nested', location: 'id/2?x=%20' };
    const f = fixture({ servers: () => ok([disk, other]), browse: () => page([folder, deeper, track]) });
    await f.start();
    await f.library.openServer(disk);
    await f.library.openFolder(folder);
    await f.library.openFolder(deeper);
    assert.deepEqual(f.state().stack.map(frame => frame.location), ['', folder.location, deeper.location]);
    assert.deepEqual(f.calls.at(-1)[2], { account: 'disk/0', location: deeper.location, type: 'dir' });
    await f.library.navTo(1);
    assert.equal(f.calls.at(-1)[2].location, folder.location);
    await f.library.navTo(0);
    assert.equal(f.calls.at(-1)[2].location, '');
    f.library.showServers();
    await f.library.openServer(other);
    assert.deepEqual(f.calls.at(-1)[2], { account: 'other/0', location: '', type: '' });
    assert.ok(f.calls.every(([name]) => name === 'servers' || name === 'browse'));
});

test('T05–T07 Back and Forward restore device, server, opaque folder and saved scroll without writes', async () => {
    const states = [null];
    let index = 0;
    const history = {
        get state() { return states[index]; },
        replaceState(state) { states[index] = structuredClone(state); },
        pushState(state) { states.splice(++index, Infinity, structuredClone(state)); },
    };
    const route = createLibraryHistory(history, 'test');
    const hash = sourcePath('one', 'library');
    const f = fixture({}, route.write);
    route.enter(hash, 'one');
    await f.start();
    assert.equal(index, 0, 'auto-open replaces the initial entry');
    route.recordScroll({ page: 380, results: 160 });
    await f.library.openFolder(folder);
    const child = states[1].atLibrary;
    assert.equal(child.deviceId, 'one');
    assert.equal(child.navigation.udn, disk.udn);
    assert.deepEqual(child.navigation.stack.map(frame => frame.location), ['', folder.location]);
    assert.equal(route.enter(hash, 'one'), null, 'a duplicate route event is ignored');

    index--;
    const back = route.enter(hash, 'one');
    assert.deepEqual(back.scroll, { page: 380, results: 160 });
    await f.library.restore(back.entry.navigation);
    assert.equal(f.calls.at(-1)[2].location, '');
    index++;
    const forward = route.enter(hash, 'one');
    await f.library.restore(forward.entry.navigation);
    assert.equal(f.calls.at(-1)[2].location, folder.location);
    assert.equal(states.length, 2, 'traversal does not create entries');
    assert.ok(f.calls.every(([name]) => name === 'servers' || name === 'browse'));

    f.set(speaker('two'));
    await tick();
    f.set(speaker(), forward.entry.navigation);
    await tick();
    assert.deepEqual(f.calls.at(-1), ['browse', 'one%3A123', {
        account: 'disk/0', location: folder.location, type: 'dir',
    }]);
});

test('T08 paging uses unfiltered offsets, handles errors and stops on empty pages', async () => {
    const f = fixture({ browse: () => page([folder, track], 8) });
    await f.start();
    f.library.setFilter('folder');
    assert.deepEqual(filterLibraryEntries(f.state().entries, f.state().filter), [folder]);
    f.endpoints.browse = () => ({ success: false });
    await f.library.loadMore();
    assert.match(f.state().error, /load more/);
    assert.equal(f.calls.at(-1)[2].start, 3);
    const next = { ...track, name: 'New' };
    f.endpoints.browse = () => page([next], 8);
    await f.library.loadMore();
    assert.deepEqual(f.state().entries, [folder, track, next]);
    assert.equal(f.state().filter, 'folder');
    f.endpoints.browse = () => page([], 8);
    await f.library.loadMore();
    assert.equal(f.calls.at(-1)[2].start, 4);
    assert.equal(f.state().total, 3);
});

test('T10 filter matches available metadata and clears on folder navigation', async () => {
    const media = { ...track, name: 'Example Album Track' };
    const f = fixture({ browse: () => page([folder, media]) });
    await f.start();
    f.library.setFilter('  aLBUM ');
    assert.deepEqual(filterLibraryEntries(f.state().entries, f.state().filter), [media]);
    assert.deepEqual(filterLibraryEntries(f.state().entries, 'missing'), []);
    await f.library.openFolder(folder);
    assert.equal(f.state().filter, '');
});

test('T04/T18 empty server and folder states are distinct from transient failures', async () => {
    const f = fixture({ servers: () => ok([]) });
    await f.start();
    assert.deepEqual(f.state().servers, []);
    assert.equal(f.state().error, '');
    f.endpoints.servers = () => ok([disk]);
    f.endpoints.browse = () => { throw new Error('HTTP 500'); };
    await f.library.refresh();
    await f.library.openServer(disk);
    assert.match(f.state().error, /Could not open/);
    f.endpoints.browse = () => page([]);
    await f.library.navTo(0);
    assert.equal(f.state().error, '');
    assert.deepEqual(f.state().entries, []);
    f.endpoints.servers = () => ({ success: false });
    await f.library.refresh();
    assert.equal(f.state().server, disk);
    assert.equal(f.state().cached, true);
    assert.equal(f.state().listVerified, false);
    assert.match(f.state().error, /Could not load media servers/);
});

test('T16 stale server replies are ignored across device switches and offline state', async () => {
    const first = deferred();
    const f = fixture({ servers: id => id.startsWith('one') ? first.promise : ok([other]) });
    await f.start();
    f.set(speaker('two'));
    await tick();
    first.resolve(ok([disk]));
    await tick();
    assert.equal(f.state().server, other);
    const before = f.calls.length;
    f.set({ id: 'two', reach: 'Offline' });
    await f.library.refresh();
    assert.equal(f.state().identity, undefined);
    assert.equal(f.calls.length, before);
});

test('T17 old pages cannot append after navigation; reconnect starts a new session', async () => {
    const oldPage = deferred();
    const f = fixture({ browse: (_, request) => request.start ? oldPage.promise : page([folder, track], 3) });
    await f.start();
    const pending = f.library.loadMore();
    await f.library.openFolder(folder);
    oldPage.resolve(page([{ name: 'Stale' }]));
    await pending;
    assert.deepEqual(f.state().entries, [folder, track]);
    assert.equal(f.state().stack.length, 2);
    f.set(speaker('one', 2));
    await tick();
    assert.equal(f.state().stack.length, 1);
});

test('T11 explicit media play sends one guarded request and confirms newer readback', async () => {
    const zone = deferred();
    const f = fixture({ zone: () => zone.promise });
    await f.start();
    const pending = f.begin();
    await f.begin();
    assert.equal(f.library.busy(), true);
    assert.equal(f.calls.filter(([name]) => name === 'zone').length, 1);
    zone.resolve(true);
    await settle(pending);
    assert.deepEqual(f.calls.find(([name]) => name === 'play'), ['play', 'one%3A123', {
        account: 'disk/0', location: track.location, type: 'track', name: track.name,
    }, speaker().target]);
    assert.deepEqual(f.calls.slice(-3).map(([name]) => name), ['play', 'nowPlaying', 'accept']);
    assert.equal(f.state().message, 'Playback confirmed.');
    assert.equal(f.library.busy(), false);
});

test('T11 folders, missing IDs, mismatched accounts, busy transport and foreign items cannot play', async () => {
    const missing = { ...track, location: '' };
    const wrongAccount = { ...track, sourceAccount: 'other/0' };
    const f = fixture({ browse: () => page([folder, track, missing, wrongAccount]) });
    await f.start();
    for (const entry of [folder, missing, wrongAccount, { ...track }]) await f.play(entry);
    await f.play(track, () => true);
    assert.deepEqual(f.calls.map(([name]) => name), ['servers', 'browse']);
});

test('T13 leader, member, unknown topology and missing verification are blocked', async () => {
    const f = fixture();
    await f.start();
    for (const transport of [undefined, { group: true, cardId: 'one' }, { group: true, cardId: 'two' }]) {
        const device = { ...speaker(), transport };
        f.set(device);
        assert.ok(libraryPlaybackReason(device));
        await f.play();
    }
    const device = speaker();
    delete device.target.status.nowPlayingRevision;
    f.set(device);
    await f.play();
    assert.equal(f.calls.length, 2);
});

test('T13 zone refusal, navigation, or target change during preflight blocks dispatch', async () => {
    for (const change of ['refuse', 'folder', 'leave', 'epoch']) {
        const zone = deferred();
        const f = fixture({ zone: () => zone.promise });
        await f.start();
        const pending = f.begin();
        if (change === 'folder') await f.library.openFolder(folder);
        if (change === 'leave') f.set(null);
        if (change === 'epoch') f.set(speaker('one', 2));
        zone.resolve(change !== 'refuse');
        await pending;
        assert.ok(!f.calls.some(([name]) => name === 'play'), change);
    }
});

test('T19 offline relay verifies registration and only browses matching servers', async () => {
    const f = fixture();
    await f.start();
    await f.library.openFolder(folder);
    const relayFolder = { ...folder, location: 'relay/child' };
    f.endpoints.servers = () => ok([other, disk]);
    f.endpoints.browse = id => id.startsWith('two') ? page([track, relayFolder], 3) : page([folder]);
    f.setRelay(speaker('two'));
    f.set({ id: 'one', reach: 'Offline' });
    await tick();
    assert.equal(f.state().cardId, 'one');
    assert.equal(f.state().relay, true);
    assert.deepEqual(f.state().servers, [disk]);
    assert.deepEqual(f.calls.at(-1), ['browse', 'two%3A123', {
        account: 'disk/0', location: folder.location, type: 'dir',
    }]);
    await f.play();
    await f.library.loadMore();
    assert.equal(f.calls.at(-1)[2].start, 3);
    await f.library.openFolder(relayFolder);
    assert.equal(f.calls.at(-1)[2].location, relayFolder.location);
    await f.library.navTo(0);
    assert.equal(f.calls.at(-1)[2].location, '');
    assert.ok(f.calls.every(([name]) => name === 'servers' || name === 'browse'));
    f.set(speaker('one', 2));
    await tick();
    assert.equal(f.calls.at(-1)[1], 'one%3A123');
    assert.deepEqual(f.state().entries, [folder]);
});

test('T19 unverifiable relay retains loaded items read-only and allows backing out', async () => {
    for (const servers of [[other], [{ ...disk, ready: false }], [{ ...disk, registered: false }]]) {
        const f = fixture();
        await f.start();
        await f.library.openFolder(folder);
        f.endpoints.servers = () => ok(servers);
        f.setRelay(speaker('two'));
        f.set({ id: 'one', reach: 'Offline' });
        await tick();
        assert.match(f.state().error, /Offline browsing is unavailable/);
        assert.equal(f.state().cached, true);
        assert.deepEqual(f.state().entries, [folder, track]);
        const before = f.calls.length;
        await f.library.openFolder(folder);
        await f.play();
        await f.library.navTo(0);
        assert.equal(f.state().stack.length, 1);
        assert.deepEqual(f.state().entries, []);
        f.library.showServers();
        assert.equal(f.state().server, null);
        assert.equal(f.calls.length, before);
    }
});

test('T19 cold offline or same physical speaker cannot relay', async () => {
    const f = fixture();
    f.set({ id: 'one', reach: 'Offline' });
    f.setRelay(speaker('two'));
    assert.match(f.state().error, /Offline browsing is unavailable/);
    assert.deepEqual(f.calls, []);
    f.set(speaker());
    await tick();
    f.setRelay({ ...speaker('two'), target: { ...speaker('two').target, hardwareId: 'ONE' } });
    f.set({ id: 'one', reach: 'Offline' });
    assert.equal(f.state().cached, true);
    assert.equal(f.calls.length, 2);
});

test('T19 stale relay listing and folder replies cannot cross connection epochs', async () => {
    const f = fixture();
    await f.start();
    const listing = deferred();
    const browse = deferred();
    f.endpoints.servers = () => listing.promise;
    f.endpoints.browse = id => id.startsWith('two') ? browse.promise : page([track]);
    f.setRelay(speaker('two'));
    f.set({ id: 'one', reach: 'Offline' });
    f.endpoints.servers = () => ok([disk]);
    f.setRelay(speaker('two', 2));
    await tick();
    listing.resolve(ok([other]));
    await tick();
    assert.equal(f.state().server, disk);
    assert.equal(f.state().loading, true);
    f.set(speaker('one', 2));
    await tick();
    browse.resolve(page([{ name: 'Stale' }]));
    await tick();
    assert.deepEqual(f.state().entries, [track]);
});

test('T09 missing optional metadata does not hide a titled item', async () => {
    const bare = { name: 'Title only', location: 'native', playable: true };
    const f = fixture({ browse: () => page([bare]) });
    await f.start();
    assert.deepEqual(filterLibraryEntries(f.state().entries, 'media'), [bare]);
    assert.deepEqual(filterLibraryEntries(f.state().entries, 'title'), [bare]);
});

test('T12 album folder browses and only a playable playlist item uses its firmware type', async () => {
    const album = { ...folder, name: 'Album' };
    const playlist = { ...track, name: 'Playlist', type: 'playlist' };
    const unavailablePlaylist = { ...playlist, playable: false };
    const f = fixture({ browse: () => page([album, playlist, unavailablePlaylist]) });
    await f.start();
    await f.play(album);
    await f.play(unavailablePlaylist);
    assert.equal(f.calls.length, 2);
    await f.library.openFolder(album);
    assert.equal(f.calls.at(-1)[2].location, album.location);
    await f.play(playlist);
    assert.deepEqual(f.calls.find(([name]) => name === 'play')[2], {
        account: 'disk/0', location: playlist.location, type: 'playlist', name: 'Playlist',
    });
});

test('T20 definitive refusal skips readback; ambiguous failure gets one readback without replay', async () => {
    for (const definitive of [true, false]) {
        const f = fixture({ play: () => { throw Object.assign(new Error('request failed'), { definitive }); } });
        await f.start();
        await f.play();
        assert.equal(f.calls.filter(([name]) => name === 'play').length, 1);
        assert.equal(f.calls.filter(([name]) => name === 'nowPlaying').length, definitive ? 0 : 1);
        assert.equal(f.state().message, definitive ? 'Library playback failed. request failed' : 'Playback confirmed.');
    }
});

test('T14/T20 stale revision, wrong epoch, hardware, account, location and missing readback are unverified', async () => {
    const f = fixture();
    await f.start();
    const baseline = f.reply();
    for (const change of [
        f.reply({ connectivity: 'offline' }),
        ...[{ DeviceID: 'TWO' }, { Source: 'TUNEIN' }, { SourceAccount: 'other/0' },
            { PlayStatus: 'PAUSE_STATE' }, { Track: track.name, ContentItem: null },
            { ContentItem: { ...baseline.data.status.nowPlaying.ContentItem, Type: 'playlist' } },
        ].map(fields => f.reply({ nowPlaying: { ...baseline.data.status.nowPlaying, ...fields } })),
        f.reply({ nowPlayingRevision: 10 }), f.reply({ epoch: 2 }),
        { ...baseline, data: { ...baseline.data, info: { device_id: 'TWO' } } },
        f.reply({ nowPlaying: { ...baseline.data.status.nowPlaying, ContentItem: { SourceAccount: 'other/0', Location: track.location } } }),
        f.reply({ nowPlaying: { ...baseline.data.status.nowPlaying, ContentItem: { SourceAccount: 'disk/0', Location: 'wrong' } } }),
        null,
    ]) {
        f.endpoints.nowPlaying = () => change;
        await f.play();
        assert.match(f.state().message, /Playback unverified|Library playback failed/);
    }
    assert.ok(!f.calls.some(([name]) => name === 'accept'));
});

test('one write, readbacks only at 2/5/10 seconds, no replay after unverified settlement', async () => {
    const times = [];
    const f = fixture({ nowPlaying: () => { times.push(Date.now()); return null; } });
    await f.start();
    const pending = f.begin();
    await tick();
    for (const delay of [1999, 1, 2999, 1, 4999, 1, 60000]) {
        timers.tick(delay);
        await tick();
    }
    await pending;
    assert.deepEqual(times, [2000, 5000, 10000]);
    assert.match(f.state().message, /^Playback unverified/);
    assert.equal(f.calls.filter(([name]) => name === 'play').length, 1);
    assert.equal(f.library.busy(), false);
});

test('native events survive failed reads, but a newer source switch revokes the match', async () => {
    for (const switched of [false, true]) {
        const f = fixture({ nowPlaying: () => null });
        await f.start();
        const pending = f.begin();
        await tick();
        const device = speaker();
        device.target.status = f.reply().data.status;
        f.set(device);
        await tick();
        assert.equal(f.state().message, 'Confirming playback…');
        if (switched) {
            device.target.status = f.reply({ revision: 13, nowPlayingRevision: 12,
                nowPlaying: { Source: 'AUX', Track: track.name, PlayStatus: 'PLAY_STATE' } }).data.status;
            f.set(device);
        }
        await settle(pending);
        assert.equal(f.state().message, switched ? 'Playback unverified.' : 'Playback confirmed.');
        assert.equal(f.calls.filter(([name]) => name === 'play').length, 1);
    }
});

test('INVALID_SOURCE with retained item and title is a real failure', async () => {
    const f = fixture();
    await f.start();
    const response = f.reply();
    Object.assign(response.data.status.nowPlaying, { Track: track.name, Source: 'INVALID_SOURCE' });
    f.endpoints.nowPlaying = () => response;
    await f.play();
    assert.match(f.state().message, /^Library playback failed/);
    assert.equal(f.calls.filter(([name]) => name === 'nowPlaying').length, 1);
    assert.equal(f.calls.at(-1)[2].nowPlaying.Source, 'INVALID_SOURCE');

    const device = speaker();
    const event = (revision, fields) => {
        device.target.status = f.reply({ revision, nowPlayingRevision: revision,
            nowPlaying: { ...f.reply().data.status.nowPlaying, ...fields } }).data.status;
        f.set(device);
    };
    event(13, { Track: track.name, ContentItem: null });
    assert.match(f.state().message, /^Library playback failed/);
    event(14, {});
    assert.equal(f.state().message, 'Playback confirmed.');
    event(15, { Source: 'AUX' });
    assert.equal(f.state().message, undefined);
    assert.equal(f.calls.filter(([name]) => name === 'play').length, 1);
});

test('a matching track under a different native parent cannot confirm', async () => {
    const f = fixture();
    await f.start();
    await f.library.openFolder(folder);
    const response = f.reply();
    const parent = { Source: 'STORED_MUSIC', SourceAccount: 'disk/0', Type: 'dir', Location: 'wrong' };
    response.data.status.nowPlaying.MediaItemContainer = { ContentItem: parent };
    f.endpoints.nowPlaying = () => response;
    await f.play();
    assert.match(f.state().message, /^Playback unverified/);
    parent.Location = folder.location;
    await f.play();
    assert.equal(f.state().message, 'Playback confirmed.');
});

test('T16/T20 leave during readback: no stale merge, no retry and no overlapping selection', async () => {
    const readback = deferred();
    const f = fixture({ nowPlaying: () => readback.promise });
    await f.start();
    const pending = f.begin();
    await tick();
    timers.tick(2000);
    await f.begin();
    f.set(null);
    f.set(speaker());
    await tick();
    readback.resolve(f.reply());
    await settle(pending);
    assert.equal(f.calls.filter(([name]) => name === 'play').length, 1);
    assert.ok(!f.calls.some(([name]) => name === 'accept'));
    assert.equal(f.state().message, undefined);
});

test('an older generation cannot confirm a later selection after the last deadline', async () => {
    const late = deferred();
    const f = fixture();
    await f.start();
    let reads = 0;
    f.endpoints.nowPlaying = () => ++reads === 1 ? late.promise : null;
    await f.play();
    const next = f.begin();
    await tick();
    late.resolve(f.reply());
    await settle(next);
    assert.match(f.state().message, /^Playback unverified/);
    assert.equal(f.calls.filter(([name]) => name === 'play').length, 2);
    assert.ok(!f.calls.some(([name]) => name === 'accept'));
});

test('T17/T20 folder traversal during readback discards the old playback result', async () => {
    const readback = deferred();
    const f = fixture({ nowPlaying: () => readback.promise });
    await f.start();
    const pending = f.begin();
    await tick();
    timers.tick(2000);
    assert.equal(f.calls.at(-1)[0], 'nowPlaying');
    await f.library.openFolder(folder);
    readback.resolve(f.reply());
    await settle(pending);
    assert.equal(f.state().stack.at(-1).location, folder.location);
    assert.equal(f.state().message, undefined);
    assert.ok(!f.calls.some(([name]) => name === 'accept'));
});

test('T15/T22/T23 prototype integrates the existing controls and default player retains its Library entry', () => {
    const source = file => readFileSync(new URL('../static/js/' + file, import.meta.url), 'utf8');
    assert.match(source('prototypeApp.js'), /at-library-controls[\s\S]*?<\$\{Controls\}[\s\S]*?<\$\{DeviceLibrary\}/);
    assert.match(source('prototypeApp.js'), /addEventListener\('popstate', onRouteChange\)/);
    assert.match(source('app.js'), /<\$\{Library\}/);
    assert.doesNotMatch(source('prototypeLibrary.js'), /WebSocket|setInterval/);
});

test('T03/T05/T11/T13 shared Library templates render actionable server, folder and media rows', async () => {
    const { registerHooks } = await import('node:module');
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            const modules = { preact: 'preact.module.js', 'preact/hooks': 'preact-hooks.module.js', htm: 'htm.module.js' };
            return next(Object.hasOwn(modules, specifier)
                ? new URL('../static/lib/' + modules[specifier], import.meta.url).href : specifier, context);
        },
    });
    let DeviceLibrary;
    try {
        ({ DeviceLibrary } = await import('../static/js/components/Library.js'));
    } finally {
        hooks.deregister();
    }
    function* descendants(node) {
        if (Array.isArray(node)) {
            for (const child of node) yield* descendants(child);
        } else if (node?.props) {
            yield node;
            yield* descendants(node.props.children);
        }
    }

    const f = fixture({ servers: () => ok([disk, other]) });
    await f.start();
    const props = { library: f.library, device: { ...speaker(), name: 'Speaker One' },
        transportBusy: () => false, playbackReason: '' };
    const nodes = () => [...descendants(DeviceLibrary(props))];
    const rows = () => nodes().filter(node => node.props.class === 'at-library-entry');
    assert.equal(rows().length, 2);
    f.endpoints.browse = () => page([
        folder, { ...track, artistName: '  Great Artist  ' },
        { ...track, name: 'Missing' }, { ...track, name: 'Blank', artistName: '   ' },
    ]);
    await rows()[0].props.onClick();
    assert.equal(rows().length, 1);
    assert.ok(nodes().some(node => node.props['aria-current'] === 'location'));
    const labels = nodes().filter(node => typeof node.type === 'function' && node.props.name)
        .map(node => [...descendants(node.type(node.props))]
            .filter(child => ['tunein-item-name', 'tunein-item-desc'].includes(child.props.class))
            .map(child => child.props.children));
    assert.deepEqual(labels, [['Folder', 'Folder'], ['Track', 'Great Artist'], ['Missing'], ['Blank']]);
    const mediaButton = () => nodes().find(node => node.props['aria-label'] === 'Track abspielen · Speaker One');
    assert.equal(mediaButton().props.disabled, false);
    props.playbackReason = 'Library playback is unavailable while grouped.';
    assert.equal(mediaButton().props.disabled, true);
    await rows()[0].props.onClick();
    assert.equal(f.state().stack.at(-1).location, folder.location);
    assert.ok(!f.calls.some(([name]) => name === 'play'));
});


test('open folder uses its native token and a matching NowPlaying parent, without offset', async () => {
    const f = fixture();
    await f.start();
    await f.library.openFolder(folder);
    const frame = f.state().stack.at(-1);
    f.endpoints.nowPlaying = () => {
        const response = f.reply();
        response.data.status.nowPlaying.MediaItemContainer = {
            ContentItem: { Source: 'STORED_MUSIC', SourceAccount: 'disk/0', Location: folder.location },
        };
        return response;
    };
    await settle(f.library.playFolder(frame, () => false));
    assert.deepEqual(f.calls.find(([name]) => name === 'play'), ['play', speaker().target.id,
        { account: 'disk/0', location: folder.location, type: 'dir', name: folder.name }, speaker().target]);
    assert.equal(f.state().message, 'Playback confirmed.');
    // Speaker auto-next reports another child without a new client selection.
    const device = speaker();
    device.target.status = f.endpoints.nowPlaying().data.status;
    Object.assign(device.target.status, { revision: 14, nowPlayingRevision: 14 });
    device.target.status.nowPlaying.ContentItem.Location = 'second-child';
    f.set(device);
    assert.equal(f.state().message, 'Playback confirmed.');
    await f.library.navTo(0);
    await settle(f.library.playFolder(frame, () => false));
    assert.equal(f.calls.filter(([name]) => name === 'play').length, 1);
});

test('same titles never share artist data or send a parent offset', async () => {
    const bare = { ...track, container: { location: 'parent', offset: 73 } };
    const f = fixture({ browse: () => page([bare, { ...track, location: 'other', artistName: 'Artist' }]) });
    await f.start();
    assert.equal(f.state().entries[0].artistName, undefined);
    await f.play(bare);
    assert.equal('container' in f.calls.find(([name]) => name === 'play')[2], false);
});

test('discovery and registration are explicit and scoped to the current speaker', async () => {
    const f = fixture({ servers: () => ok([]), discover: () => ok([disk]), add: () => ok({}) });
    await f.start();
    await f.library.discover();
    await f.library.register(disk, () => false);
    assert.deepEqual(f.calls.map(c => c[0]), ['servers', 'discover', 'zone', 'add', 'servers']);
    assert.deepEqual(f.calls[3], ['add', speaker().target.id, { udn: disk.udn, name: disk.name }, speaker().target]);
    await f.library.discover();
    f.set(speaker('two'));
    await f.library.register(disk, () => false);
    assert.equal(f.calls.filter(c => c[0] === 'add').length, 1);
});

test('native selection binds the speaker and epoch without changing legacy endpoints', async t => {
    const { api } = await import('../static/js/api.js');
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
        requests.push([url, opts]);
        return { ok: true, status: 200, json: async () => ok({}) };
    });
    const target = speaker().target;
    const item = { account: 'disk/0', type: 'track', location: track.location };
    await api.libraryPlayChecked(target.id, item, target);
    assert.equal(requests[0][0], '/api/control/devices/one%3A123/library/play');
    assert.deepEqual(JSON.parse(requests[0][1].body), item);
    assert.equal(requests[0][1].headers['X-AfterTouch-Settings-Target'], 'ONE');
    assert.equal(requests[0][1].headers['X-Library-Epoch'], '1');
    await api.libraryRemoveServer(target.id, 'disk/0', target);
    const [url, options] = requests.pop();
    assert.equal(url, '/api/control/devices/one%3A123/library/servers/disk%2F0');
    assert.equal(options.method, 'DELETE');
    assert.equal(options.headers['X-AfterTouch-Settings-Target'], 'ONE');
    assert.equal(options.headers['X-Library-Epoch'], '1');
    await api.libraryPlay('one', { location: 'native' });
    await api.radioBrowserPlayChecked('one', { name: 'Radio' });
    await api.devicePresets('one');
    await api.volume('one', 23);
    await api.selectSource('one', 'AUX');
    assert.deepEqual(requests.slice(1).map(([url]) => url), [
        'library/play', 'providers/radiobrowser/play', 'presets', 'volume/23', 'action/source',
    ].map(path => '/api/control/devices/one/' + path));
});

test('old CDS history and stale speaker epochs cannot supply native folder tokens', async () => {
    for (const nativeIdentity of [undefined, 'one0']) {
        const f = fixture();
        f.set(speaker(), { nativeIdentity, udn: disk.udn, stack: [{ location: 'cds-id' }] });
        await tick();
        assert.equal(f.calls.at(-1)[2].location, '');
        await f.library.playFolder(f.state().stack.at(-1), () => false);
        assert.equal(f.calls.length, 2);
    }
});

test('removal requires current list membership and standalone verification', async () => {
    const f = fixture({ servers: () => ok([disk, other]), remove: () => ok({}) });
    await f.start();
    await f.library.remove({ ...disk }, () => false);
    f.endpoints.zone = () => false;
    await f.library.remove(disk, () => false);
    assert.equal(f.calls.some(([name]) => name === 'remove'), false);
    f.endpoints.zone = () => true;
    await f.library.remove(disk, () => false);
    assert.deepEqual(f.calls.filter(([name]) => name === 'remove'),
        [['remove', speaker().target.id, 'disk/0', speaker().target]]);
});

test('direct preset save uses the checked physical bank and no playback', async () => {
    for (const entry of [track, folder]) {
        let bank = [];
        const f = fixture({
            bank: () => ok({ info: { device_id: 'ONE' }, status: { epoch: 1, presets: { Preset: bank } } }),
            store: (id, slot, item, options) => {
                assert.equal(id, speaker().target.id);
                assert.equal(options.headers['X-AfterTouch-Preset-Target'], 'ONE');
                assert.equal(options.headers['X-AfterTouch-Preset-Epoch'], '1');
                assert.equal(item.type, entry.isDir ? '' : 'track');
                assert.equal(item.location, entry.location);
                assert.equal(item.sourceAccount, 'disk/0');
                bank = [{ ID: slot, ContentItem: item }];
                return ok({});
            },
        });
        await f.start();
        await f.library.savePreset(entry, 2, () => false);
        assert.deepEqual(f.calls.map(([name]) => name), ['servers', 'browse', 'zone', 'bank', 'store', 'bank']);
        f.endpoints.bank = () => {
            f.set(speaker('one', 2));
            return ok({ info: { device_id: 'ONE' }, status: { epoch: 1, presets: { Preset: [] } } });
        };
        await assert.rejects(f.library.savePreset(entry, 3, () => false));
        assert.equal(f.calls.filter(([name]) => name === 'store').length, 1);
    }
});

test('missing optional native attributes still permit exact token confirmation', async () => {
    const f = fixture();
    await f.start();
    f.endpoints.nowPlaying = () => {
        const response = f.reply();
        delete response.data.status.nowPlaying.ContentItem.Type;
        response.data.status.nowPlaying.MediaItemContainer = {};
        return response;
    };
    await f.play();
    assert.equal(f.state().message, 'Playback confirmed.');
});

test('unconfirmed recovery preserves the read-only view, authoritative non-READY clears it', async () => {
    const f = fixture();
    await f.start();
    await f.library.openFolder(folder);
    const old = f.state().stack.at(-1);
    f.set({ id: 'one', reach: 'Stale' });
    f.endpoints.servers = () => ok(null);
    f.set(speaker());
    await tick();
    assert.equal(f.state().cached, true);
    assert.deepEqual(f.state().entries, [folder, track]);
    assert.match(f.state().error, /Could not load/);
    await f.play();
    await f.library.playFolder(old, () => false);
    await assert.rejects(f.library.savePreset(track, 1, () => false));
    assert.deepEqual(f.calls.map(([name]) => name), ['servers', 'browse', 'browse', 'servers']);
    f.endpoints.servers = () => ok([{ ...disk, ready: false }]);
    await f.library.refresh();
    assert.equal(f.state().server, null);
    assert.deepEqual(f.state().entries, []);
    assert.match(f.state().error, /unavailable/);
});

test('slow browse survives five seconds, timeout retains read-only rows until recovery', async () => {
    const slow = deferred();
    const f = fixture({ browse: () => slow.promise });
    await f.start();
    timers.tick(6000);
    await tick();
    assert.equal(f.state().loading, true);
    slow.resolve(page([track]));
    await tick();
    const late = deferred();
    f.endpoints.browse = () => late.promise;
    const pending = f.library.refresh();
    await tick();
    timers.tick(30000);
    await pending;
    assert.equal(f.state().cached, true);
    await f.begin();
    assert.equal(f.calls.some(([name]) => name === 'play'), false);
    f.endpoints.browse = () => page([folder]);
    await f.library.refresh();
    late.resolve(page([track]));
    await tick();
    assert.equal(f.state().cached, false);
    assert.deepEqual(f.state().entries, [folder]);
});

test('station token alone can identify a track but cannot override a conflicting item', async () => {
    for (const conflict of [false, true]) {
        const f = fixture();
        await f.start();
        const response = f.reply();
        Object.assign(response.data.status.nowPlaying, { StationLocation: track.location,
            SourceAccount: 'disk/0', ContentItem: conflict ? { Location: 'other' } : null });
        f.endpoints.nowPlaying = () => response;
        await f.play();
        assert.equal(f.state().message === 'Playback confirmed.', !conflict);
    }
});

test('late native feedback after the polling window respects the newest revision', async () => {
    const f = fixture({ nowPlaying: () => null });
    await f.start();
    await f.play();
    assert.match(f.state().message, /unverified/);
    const device = speaker();
    for (const revision of [15, 14, 16]) {
        device.target.status = f.reply({ revision, nowPlayingRevision: revision }).data.status;
        if (revision === 15) device.target.status.nowPlaying.ContentItem.Location = 'other';
        f.set(device);
        assert.equal(f.state().message === 'Playback confirmed.', revision === 16);
    }
    assert.equal(f.calls.filter(([name]) => name === 'play').length, 1);
});

test('late standalone verification cannot dispatch a timed-out selection', async () => {
    const zone = deferred();
    const f = fixture({ zone: () => zone.promise });
    await f.start();
    const pending = f.begin();
    timers.tick(5000);
    await pending;
    zone.resolve(true);
    await tick();
    assert.deepEqual(f.calls.map(([name]) => name), ['servers', 'browse', 'zone']);
});

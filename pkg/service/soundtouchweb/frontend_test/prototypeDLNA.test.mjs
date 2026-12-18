import assert from 'node:assert/strict';
import test from 'node:test';
import { api } from '../static/js/api.js';
import {
    createDLNAController, createPrototypeLibrary, dlnaActions, dlnaMetadata, filterLibraryEntries,
} from '../static/js/prototypeLibrary.js';

const ok = data => ({ success: true, data });
const target = { hardwareId: 'A', id: 'one', identity: 'A1', status: { epoch: 1, nowPlayingRevision: 7 } };
const device = { id: 'left', target, transport: { cardId: 'left', identity: 'A1' } };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('DLNA nested folder and filter send only the chosen ID and direct parent', async () => {
    const commands = [];
    const items = Array.from({ length: 205 }, (_, i) => ({
        name: 'Song ' + i, location: String(i), playable: true, type: 'track', artist: 'Singer', album: 'LP', duration: 183,
    }));
    const client = {
        libraryServers: async () => ok([{ udn: 'disk', ready: true, registered: true }]),
        dlnaStatus: async () => ok({ generation: 1 }),
        dlnaCommand: async (speaker, command) => {
            assert.equal(speaker, target);
            commands.push(command);
            if (command.action === 'select') return ok({ generation: 2, device: 'A', track: items[203] });
            return ok({ entries: command.parent === '0' ? [{ isDir: true, location: 'album', name: 'LP' }] : items });
        },
    };
    const dlna = createDLNAController(client, () => {});
    await dlna.refresh();
    const library = createPrototypeLibrary({ api: client, dlna, getDevice: () => device,
        verifyTransport: async () => true, onChange() {} });
    library.sync(device);
    await tick();
    await library.openFolder(library.state().entries[0]);
    library.setFilter('Song 203');
    const { entries, filter } = library.state();
    const visible = filterLibraryEntries(entries, filter);
    assert.equal(entries.length, 205);
    assert.equal(visible.length, 1);
    assert.equal(visible[0].artistName, 'Singer · LP · 3:03');
    assert.equal(dlnaMetadata({}), '');
    await library.play(visible[0], () => false);
    assert.deepEqual(commands.at(-1), { action: 'select', generation: 1, server: 'disk', parent: 'album', item: '203' });
    library.sync(null);
    assert.equal(dlna.state().track.name, 'Song 203');
    assert.equal(commands.length, 3);
});

test('DLNA reload, multiple readers, automatic next and late status never cause writes', async () => {
    let view = { generation: 3, device: 'A', state: 'playing', track: { name: 'First' } };
    const client = { dlnaStatus: async () => ok(view) };
    const browser = () => createDLNAController(client, () => {});
    const first = browser(), second = browser();
    await Promise.all([first.refresh(), second.refresh()]);
    first.dispose();
    const reload = browser();
    await reload.refresh();
    assert.deepEqual(reload.state(), second.state());
    const late = Promise.withResolvers();
    client.dlnaStatus = () => late.promise;
    const pending = second.refresh();
    client.dlnaStatus = async () => ok({ ...view, generation: 4, track: { name: 'Next' } });
    await second.refresh();
    late.resolve(ok(view));
    await pending;
    assert.equal(second.state().track.name, 'Next');
    assert.equal(await second.run(target, { action: 'stop', generation: 3 }), false);
    assert.equal(await second.run({ hardwareId: 'B' }, { action: 'next', generation: 4 }), false);
});

test('DLNA controls follow confirmed modes and failed requests reconcile without replay', async () => {
    const view = { generation: 4, device: 'A', state: 'playing', shuffle: true, repeat: 2 };
    const actions = dlnaActions(view);
    assert.deepEqual(Object.values(actions).map(item => item.action), ['previous', 'next', 'stop', 'pause', 'shuffle', 'repeat']);
    assert.equal(actions.shuffle.label, 'ShuffleOn');
    assert.equal(dlnaActions({ state: 'paused' }).toggle.action, 'play');
    assert.deepEqual([0, 1, 2].map(repeat => dlnaActions({ repeat }).repeat.label), ['RepeatOff', 'RepeatAll', 'RepeatOne']);
    let calls = 0;
    const controller = createDLNAController({
        dlnaStatus: async () => ok(view),
        dlnaCommand: async () => { calls++; throw Error('conflict'); },
    }, () => {});
    await controller.refresh();
    const command = { action: 'pause', generation: 4 };
    await Promise.all([controller.run(target, command), controller.run(target, command)]);
    assert.equal(calls, 1);
    assert.equal(controller.state().state, 'playing');
    assert.ok(controller.message());
});

test('DLNA API binds the physical speaker and epoch, leaving Bose endpoints separate', async t => {
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
        requests.push([url, opts]);
        return { ok: true, status: 200, json: async () => ok({}) };
    });
    await api.dlnaCommand(target, { action: 'stop', generation: 2 });
    assert.equal(requests[0][0], '/api/control/devices/one/dlna');
    assert.deepEqual(JSON.parse(requests[0][1].body), { action: 'stop', generation: 2, device: 'A', epoch: 1 });
    await api.libraryPlay('one', { location: 'native' });
    await api.radioBrowserPlayChecked('one', { name: 'Radio' });
    await api.devicePresets('one');
    await api.volume('one', 23);
    await api.selectSource('one', 'AUX');
    assert.deepEqual(requests.slice(1).map(([url]) => url), [
        'library/play', 'providers/radiobrowser/play', 'presets', 'volume/23', 'action/source',
    ].map(path => '/api/control/devices/one/' + path));
});

test('paused Next and Previous follow the stopped selection across late polls', async () => {
    const paused = { generation: 4, device: 'A', state: 'paused', index: 0, track: { name: 'First' } };
    const calls = [];
    let release;
    const delayed = new Promise(resolve => { release = resolve; });
    let initial = true;
    const controller = createDLNAController({
        dlnaStatus: async () => initial ? ok(paused) : delayed,
        dlnaCommand: async (speaker, command) => {
            assert.equal(speaker, target);
            calls.push(command);
            const next = command.action === 'next';
            return ok({ ...paused, generation: command.generation + 1, state: 'stopped',
                index: next ? 1 : 0, track: { name: next ? 'Second' : 'First' } });
        },
    }, () => {});
    await controller.refresh();
    const run = action => controller.run(target, {
        ...dlnaActions(controller.state())[action], generation: controller.state().generation,
    });
    initial = false;
    const late = controller.refresh();
    await run('next');
    release(ok(paused));
    assert.equal(await late, false);
    assert.equal(controller.state().track.name, 'Second');
    assert.equal(await controller.run({ ...target, hardwareId: 'B' }, { action: 'previous', generation: 5 }), false);
    await run('previous');
    assert.equal(controller.state().track.name, 'First');
    assert.equal(controller.state().state, 'stopped');
    assert.deepEqual(calls, [{ action: 'next', generation: 4 }, { action: 'previous', generation: 5 }]);
});

test('DLNA invalid source follows confirmed session, epoch and interrupted readbacks', async () => {
    let view = { generation: 7, device: 'A', epoch: 1, state: 'playing', index: 2, count: 4 };
    const calls = [];
    const controller = createDLNAController({
        dlnaStatus: async () => ok(view),
        dlnaCommand: async (_, command) => {
            calls.push(command);
            return ok({ ...view, state: 'paused', generation: 8 });
        },
    }, () => {});
    const speaker = { ...target, status: { ...target.status, source: 'INVALID_SOURCE' } };
    await controller.refresh();
    const pause = { ...dlnaActions(controller.state()).toggle, generation: 7 };
    assert.equal(await controller.run({ ...speaker, status: { epoch: 2 } }, pause), false);
    await Promise.all([controller.run(speaker, pause), controller.run(speaker, pause)]);
    await controller.refresh();
    assert.equal(controller.state().state, 'paused');
    view = { ...view, generation: 9, state: 'error' };
    await controller.refresh();
    assert.match(controller.message(), /nicht bestätigt/);
    assert.deepEqual(dlnaActions(controller.state()), { stop: { action: 'stop' } });
    assert.equal(controller.state().index, 2);
    assert.equal(controller.state().count, 4);
    const mixed = { ...speaker, status: { ...speaker.status, source: 'AUX' } };
    for (const action of ['play', 'pause', 'next', 'previous']) {
        assert.equal(await controller.run(mixed, { action, generation: 9 }), false);
    }
    assert.equal(await controller.run(speaker, { action: 'play', generation: 9 }), false);
    view = { generation: 10, device: '', epoch: 0, state: 'stopped' };
    await controller.refresh();
    assert.equal(await controller.run(speaker, { action: 'next', generation: 10 }), false);
    assert.deepEqual(calls, [{ action: 'pause', generation: 7 }]);
});

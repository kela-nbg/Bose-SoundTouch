import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createDLNAController } from '../static/js/prototypeLibrary.js';

// Load the production components with bundled Preact, replacing only browser startup.
const app = new URL('../static/js/prototypeApp.js', import.meta.url).href;
const hooks = registerHooks({
    resolve(name, context, next) {
        const file = { preact: 'preact.module.js', 'preact/hooks': 'preact-hooks.module.js', htm: 'htm.module.js' }[name];
        return next(file ? new URL('../static/lib/' + file, import.meta.url).href : name, context);
    },
    load(url, context, next) {
        const result = next(url, context);
        if (url !== app) return result;
        const source = result.source.toString().split("document.body.classList.add")[0];
        return { ...result, source: source + `
            export function project(device, controller, transport) {
                devices = [device];
                dlna = controller;
                library = radio = { busy: () => false };
                volumes = { [device.id]: { state: () => ({ value: null }) } };
                return [Playback({ device }), Controls({ device, transports: { [device.id]: transport } })];
            }` };
    },
});
globalThis.document = { getElementById: () => null };
const { project } = await import(app);
const { transportActions } = await import('../static/js/prototypeControls.js');
hooks.deregister();
delete globalThis.document;

function nodes(tree) {
    if (Array.isArray(tree)) return tree.flatMap(nodes);
    if (!tree?.props) return [tree];
    return [tree, ...nodes(tree.props.children)];
}

test('Playback and Controls follow confirmed ownership across failure, FM4 and reselection', async () => {
    const target = { hardwareId: 'A', identity: 'A', status: { epoch: 7, nowPlayingRevision: 3,
        nowPlaying: { Source: 'RADIO_BROWSER', PlayStatus: 'PLAY_STATE', StationLocation: '/fm4' } } };
    const device = { target, id: 'a', name: 'Room', transport: { cardId: 'a', identity: 'A' },
        playback: { source: 'RADIO_BROWSER', title: 'FM4', playStatus: 'PLAY_STATE' } };
    let snapshot;
    const commands = [];
    const controller = createDLNAController({
        dlnaStatus: async () => ({ success: true, data: snapshot }),
        dlnaCommand: async (_, command) => { commands.push(command); return { success: true, data: snapshot }; },
    }, () => {});
    const transport = { actions: transportActions(target), isGroupBusy: () => false,
        run: (_, name, action) => commands.push([name, action.key]) };
    const track = { device: 'A', epoch: 7, track: { name: 'NAS track' }, repeat: 0 };
    async function show(next, expected) {
        snapshot = next;
        await controller.refresh();
        const [playback, controls] = project(device, controller, transport).map(nodes);
        assert.equal(playback.find(node => node?.type === 'strong').props.children, expected);
        const buttons = controls.filter(node => node?.type === 'button');
        const stop = buttons.find(node => node.props['aria-label'] === 'Stopp · Room');
        assert.equal(Boolean(stop.props.disabled), false);
        return { playback, controls, buttons, stop };
    }
    const fm4 = device.playback;
    device.playback = { source: 'INVALID_SOURCE', title: 'Unavailable' };
    let generation = 0;
    for (const state of ['playing', 'paused', 'stopped']) {
        const { buttons } = await show({ ...track, state, generation: ++generation }, 'NAS track');
        assert.equal(buttons.length, 7);
    }
    device.playback = fm4;
    const failure = { ...track, state: 'error', generation: ++generation };
    const failed = await show(failure, 'NAS track');
    assert.ok(failed.playback.includes('Fehler'));
    assert.ok(failed.controls.includes('Wiedergabe nicht bestätigt.'));
    assert.deepEqual(commands, []);
    await show({ generation: ++generation, state: 'stopped', device: '' }, 'FM4');
    const native = await show(failure, 'FM4');
    assert.ok(native.playback.includes('Läuft'));
    assert.ok(!native.controls.includes('Wiedergabe nicht bestätigt.'));
    assert.deepEqual(commands, [], 'confirmed takeover must be passive');
    native.stop.props.onClick();
    assert.deepEqual(commands.at(-1), ['stop', 'STOP']);
    await show({ ...failure, epoch: 6, generation: ++generation }, 'FM4');
    await show({ ...failure, device: 'B', generation: ++generation }, 'FM4');
    await show({ ...track, state: 'playing', generation: ++generation }, 'NAS track');
    const reselected = await show({ generation: 5, state: 'stopped' }, 'NAS track');
    assert.equal(reselected.buttons.length, 7);
    const newFailure = await show({ ...failure, generation: ++generation }, 'NAS track');
    assert.ok(newFailure.controls.includes('Wiedergabe nicht bestätigt.'));
    newFailure.stop.props.onClick();
    await Promise.resolve();
    assert.deepEqual(commands, [['stop', 'STOP'], { generation, action: 'stop' }]);
});

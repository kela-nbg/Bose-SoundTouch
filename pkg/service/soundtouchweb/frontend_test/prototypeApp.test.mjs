import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { readFileSync } from 'node:fs';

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
            export function actionsFor(device, browser) {
                library = browser;
                return LibraryActions({ device, transportBusy: () => false });
            }
            export function project(device, transport) {
                devices = [device];
                library = radio = { busy: () => false };
                volumes = { [device.id]: { state: () => ({ value: null }) } };
                return [Playback({ device }), Controls({ device, transports: { [device.id]: transport } })];
            }` };
    },
});
globalThis.document = { getElementById: () => null };
const { project, actionsFor } = await import(app);
const { transportActions } = await import('../static/js/prototypeControls.js');
hooks.deregister();
delete globalThis.document;

function nodes(tree) {
    if (Array.isArray(tree)) return tree.flatMap(nodes);
    if (!tree?.props) return [tree];
    return [tree, ...nodes(tree.props.children)];
}

test('native controls and metadata follow the speaker through source changes', () => {
    const commands = [];
    const target = { hardwareId: 'A', identity: 'A', status: { epoch: 7, nowPlayingRevision: 3 } };
    const device = { target, id: 'a', name: 'Room', transport: { cardId: 'a', identity: 'A' } };
    for (const [source, title] of [['STORED_MUSIC', 'NAS track'], ['RADIO_BROWSER', 'FM4']]) {
        target.status.nowPlaying = { Source: source, PlayStatus: 'PLAY_STATE', StationLocation: '/fm4' };
        device.playback = { source, title, playStatus: 'PLAY_STATE' };
        const transport = { actions: transportActions(target), isGroupBusy: () => false,
            run: (route, name, action) => commands.push([route.identity, name, action.key]) };
        const [playback, controls] = project(device, transport).map(nodes);
        assert.equal(playback.find(node => node?.type === 'strong').props.children, title);
        const stop = controls.find(node => node?.props?.['aria-label'] === 'Stopp · Room');
        assert.ok(!stop.props.disabled);
        stop.props.onClick();
    }
    assert.deepEqual(commands, [['A', 'stop', 'STOP'], ['A', 'stop', 'STOP']]);
});

test('no separate media playback controller or polling endpoint', () => {
    for (const file of ['prototypeApp.js', 'prototypeLibrary.js', 'api.js']) {
        assert.doesNotMatch(readFileSync(new URL('../static/js/' + file, import.meta.url), 'utf8'),
            /createDLNAController|pollSession|dlnaCommand|dlnaStatus|\/control\/dlna/);
    }
});

test('folder control selects only the current speaker’s open folder', () => {
    const device = { id: 'a', target: { identity: 'A', id: 'a', hardwareId: 'A',
        status: { epoch: 1, revision: 3, connectivity: 'online', nowPlayingRevision: 3 } },
        transport: { cardId: 'a', identity: 'A' } };
    const folder = { location: 'opaque', label: 'Album' };
    const state = { cardId: 'a', identity: 'A', stack: [folder], server: {} };
    const selected = [];
    const browser = { state: () => state, busy: () => false, playFolder: frame => selected.push(frame) };
    const button = actionsFor(device, browser);
    assert.equal(button.type, 'button');
    assert.ok(!button.props.disabled);
    button.props.onClick();
    assert.deepEqual(selected, [folder]);
    state.identity = 'B';
    assert.equal(actionsFor(device, browser), null);
});

test('INVALID_SOURCE remains visible alongside retained track metadata', () => {
    const device = { id: 'a', name: 'Room', playback: { source: 'INVALID_SOURCE', title: 'Song',
        artist: 'Original artist', album: 'Original album' } };
    const [playback] = project(device, { isGroupBusy: () => false });
    assert.ok(nodes(playback).includes('Song'));
    assert.ok(nodes(playback).includes('INVALID_SOURCE'));
    assert.ok(nodes(playback).includes('Original artist'));
    assert.ok(nodes(playback).includes('Original album'));
    assert.ok(!nodes(playback).includes('Läuft'));
});

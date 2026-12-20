import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { h } from '../static/lib/preact.module.js';
import htm from '../static/lib/htm.module.js';
import { detailSources, presetSlots } from '../static/js/prototypeContent.js';
import { devices, sources, startPrototypeLiveState } from '../static/js/prototypeData.js';
import { resolveRoute, sourcePath } from '../static/js/prototypeNavigation.mjs';

const vendors = { preact: 'preact.module.js', 'preact/hooks': 'preact-hooks.module.js', htm: 'htm.module.js' };
const hooks = registerHooks({
    resolve(specifier, context, next) {
        const vendor = vendors[specifier];
        return next(vendor ? new URL('../static/lib/' + vendor, import.meta.url).href : specifier, context);
    },
});
globalThis.document = { getElementById: () => null };
const { mergeDevicesSnapshot, mergeStatusUpdate } = await import('../static/js/app.js');
delete globalThis.document;
hooks.deregister();

test('source controls summary and playback title remain literal text', async () => {
    const app = await readFile(new URL('../static/js/prototypeApp.js', import.meta.url), 'utf8');
    // Load the view functions without starting the browser app or its live connections.
    const playback = app.slice(app.indexOf('function Playback('), app.indexOf('const zoneLabels'));
    const sourceControls = app.slice(app.indexOf('function SourceControls('), app.indexOf('function InputSourcePage('));
    const views = runInNewContext(playback + sourceControls + '\n({ Playback, SourceControls })', {
        html: htm.bind(h),
        sources: [],
        sourceLabel: () => '',
        playLabels: {},
        Controls: () => null,
    });

    const title = `Rock & Roll &amp; <live> "Mix" '24`;
    const device = { playback: { title } };
    const [summary] = views.SourceControls({ device }).props.children;
    assert.equal(summary.type, 'summary');
    assert.equal(summary.props.children, 'Wiedergabe & Lautstärke');
    assert.equal(summary.props.dangerouslySetInnerHTML, undefined);

    const [, metadata] = views.Playback({ device }).props.children;
    const [titleNode] = metadata.props.children;
    assert.equal(titleNode.type, 'strong');
    assert.equal(titleNode.props.children, title);
    assert.equal(titleNode.props.dangerouslySetInnerHTML, undefined);
    const stale = { playback: { title: 'Playback unavailable' }, reach: 'Stale' };
    const pending = views.Playback({ device: stale, libraryReady: true });
    assert.equal(pending.props.children[1].props.children[0].props.children, 'Wiedergabestatus wird geprüft…');
});

const [a, b] = devices.map(device => device.id);
const config = { [a]: 'synthetic-a', [b]: 'synthetic-b' };
const radio = { Source: 'RADIO_BROWSER', ItemName: 'Station A', Location: 'station-a', ContainerArt: '/art/a' };
const music = { Source: 'STORED_MUSIC', ItemName: 'Library B', Location: 'track-b', SourceAccount: 'library-b' };
const ready = (Source, SourceAccount) => ({ Source, SourceAccount, Status: 'READY' });
const bank = (item, ID = 1) => ({ Preset: [{ ID, ContentItem: item }] });
const playing = item => ({ Source: item.Source, ContentItem: item, PlayStatus: 'PLAY_STATE' });
const status = (item, revision = 1, extra) => ({
    epoch: 1, revision, nowPlayingRevision: revision, connectivity: 'online',
    sources: { SourceItem: [ready(item.Source, item.SourceAccount)] },
    presets: bank(item), ...extra,
});
const reply = (card, value) => ({ success: true, data: { info: { device_id: config[card] }, status: value } });
const standalone = { success: true, data: { isStandalone: true, members: [] } };
const flush = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

function harness(t, overrides = {}) {
    let selected = a;
    let state, socket;
    const calls = [];
    const snapshots = { [a]: status(radio), [b]: status(music) };
    const document = new EventTarget();
    document.visibilityState = 'visible';
    const browser = {
        document,
        location: { protocol: 'https:', host: 'synthetic.invalid' },
        WebSocket: class {
            constructor() { socket = this; }
            close() {}
            send() { assert.fail('Unexpected socket write'); }
        },
        setTimeout() { return 1; },
        clearTimeout() {},
    };
    const idFor = id => id === 'speaker%20A' ? a : b;
    function message(type, data, deviceId) {
        socket.onmessage({ data: JSON.stringify({ type, data, deviceId }) });
    }
    const stop = startPrototypeLiveState({
        browser, config, mergeDevicesSnapshot, mergeStatusUpdate, groupingEnabled: true,
        detailId: () => selected,
        onChange(next) { state = next; },
        readAPI: {
            devices: () => new Promise(() => {}),
            zone: async id => overrides.zone?.(id) ?? standalone,
            devicePresets(id, options) {
                const card = idFor(id);
                calls.push(['bank', id, options.headers]);
                return overrides.bank?.(card) ?? Promise.resolve(reply(card, snapshots[card]));
            },
            removePreset(id, slot, { headers }) {
                calls.push(['clear', id, slot, headers]);
                return overrides.clear?.(idFor(id));
            },
            keyChecked(id, key) {
                calls.push(['write', id, key]);
                return overrides.write?.() ?? Promise.resolve({ success: true });
            },
            deviceNowPlaying(id) {
                calls.push(['readback', id]);
                return overrides.readback?.() ?? Promise.resolve(reply(a, status(radio, 2, { nowPlaying: playing(radio) })));
            },
        },
    });
    t.after(stop);
    return {
        calls, stop,
        get detail() { return state.detail; },
        get writes() { return calls.filter(([action]) => action === 'write'); },
        route(card) { selected = card; stop.refreshDetail(); },
        click: (id = 1, item = radio) => stop.selectPreset(id, item),
        snapshot(first = snapshots[a], second = snapshots[b]) {
            message('devices', { 'speaker A': reply(a, first).data, 'speaker B': reply(b, second).data });
        },
        delta(value) { message('status_update', value, 'speaker A'); },
        close() { socket.onclose(); },
    };
}

test('T01–T04 · six ordered slots, confirmed emptiness, malformed banks and reliable active content', () => {
    const current = status(radio, 2, { nowPlaying: playing(radio) });
    assert.deepEqual(presetSlots(bank(radio, 3), current).map(({ id, state, active }) => [id, state, !!active]), [
        [1, 'Empty', false], [2, 'Empty', false], [3, 'Ready', true],
        [4, 'Empty', false], [5, 'Empty', false], [6, 'Empty', false],
    ]);
    assert.ok(presetSlots({ Preset: null }, current).every(slot => slot.state === 'Empty'));
    assert.ok(presetSlots({ Preset: [{ ID: 0, ContentItem: { Source: 'INVALID_SOURCE' } }] }, current)
        .every(slot => slot.state === 'Empty'));
    assert.ok(presetSlots({ Preset: [...bank(radio).Preset, ...bank(music).Preset] }, current)
        .every(slot => slot.state === 'Unknown'));
    const duplicateContent = { Preset: [...bank(radio).Preset, ...bank(radio, 2).Preset] };
    assert.ok(presetSlots(duplicateContent, current).every(slot => !slot.active));
    const [unknown] = presetSlots(bank(radio), { ...current, sourcesStale: true });
    assert.equal(unknown.state, 'Unknown');
    assert.equal(unknown.active, false);
    for (const nowPlaying of [
        { ...playing(radio), PlayStatus: 'STOP_STATE' },
        playing({ ...radio, Location: '' }),
        playing({ ...radio, SourceAccount: 'another-account' }),
        playing({ ...radio, Source: 'INVALID_SOURCE' }),
    ]) assert.ok(presetSlots(bank(radio), { ...current, nowPlaying }).every(slot => !slot.active));
});

test('T05–T07 · per-device sources, account-specific activity and preserved preview routes', () => {
    const rows = detailSources(status(music, 1, {
        nowPlaying: playing(music),
        sources: { SourceItem: [ready(music.Source, 'another'), ready(music.Source, music.SourceAccount),
            { Source: 'BLUETOOTH', Status: 'UNAVAILABLE' }, ready('AUX')] },
    }), sources);
    assert.deepEqual(rows.map(row => [row.type, row.available, row.active, row.route?.id]), [
        ['STORED_MUSIC', true, false, 'library'], ['STORED_MUSIC', true, true, 'library'],
        ['BLUETOOTH', false, false, 'bluetooth'], ['AUX', true, false, undefined],
    ]);
    assert.equal(detailSources(status(radio, 1, { sourcesStale: true }), sources), null);
    assert.deepEqual(detailSources({ sources: { SourceItem: null } }, sources), []);
    const route = resolveRoute(sourcePath(b, rows[1].route.id), devices, sources);
    assert.equal(route.device.id, b);
    assert.equal(resolveRoute(route.back, devices, sources).device.id, b);
});

test('T08–T10 · checked headers, route isolation and read failure isolated from sources', async t => {
    const old = deferred();
    const live = harness(t, { bank: card => card === a ? old.promise : Promise.resolve(reply(b, status(music))) });
    live.snapshot();
    assert.equal(live.detail.presets.slots[0].state, 'Unknown');
    live.route(b);
    await flush();
    assert.equal(live.detail.presets.slots[0].item.ItemName, music.ItemName);
    assert.deepEqual(live.calls[0], ['bank', 'speaker%20A', {
        'X-AfterTouch-Preset-Target': config[a], 'X-AfterTouch-Preset-Epoch': '1',
    }]);
    old.resolve(reply(a, status(radio, 9)));
    await flush();
    assert.equal(live.detail.presets.slots[0].item.ItemName, music.ItemName);
    assert.deepEqual(live.detail.sources.map(row => row.type), [music.Source]);
    live.route(null);
    assert.equal(live.detail, undefined);
    assert.equal(live.calls.length, 2);

    const bad = harness(t, { bank: () => Promise.resolve(reply(b, status(music))) });
    bad.snapshot();
    await flush();
    assert.equal(bad.detail.presets.slots[0].state, 'Unavailable');
    assert.equal(bad.detail.sources[0].type, radio.Source);
    assert.deepEqual(bad.writes, []);
});

test('T11–T12 · one explicit checked key, duplicate suppression and newer playback confirmation', async t => {
    const pending = deferred();
    const live = harness(t, { write: () => pending.promise });
    live.snapshot();
    await flush();
    assert.equal(live.detail.role, 'Standalone');
    assert.deepEqual(live.writes, []);
    const click = live.click();
    await live.click();
    await flush();
    assert.deepEqual(live.writes, [['write', 'speaker%20A', 'PRESET_1']]);
    assert.equal(live.detail.presets.slots[0].active, false);
    pending.resolve({ success: true });
    await click;
    assert.equal(live.detail.presets.slots[0].active, true);
    assert.match(live.detail.presets.message, /confirmed/);
});

test('T13–T15 · changed slot, changed zone and lost identity block dispatch', async t => {
    let reads = 0;
    const changed = harness(t, { bank: () => Promise.resolve(reply(a, ++reads === 1
        ? status(radio) : status(music, 2))) });
    changed.snapshot();
    await flush();
    await changed.click();
    assert.deepEqual(changed.writes, []);
    assert.match(changed.detail.presets.message, /selected slot/);

    let zones = 0;
    const zone = harness(t, { zone: () => ++zones <= 2 ? standalone : { success: false } });
    zone.snapshot();
    await flush();
    await zone.click();
    assert.deepEqual(zone.writes, []);
    assert.match(zone.detail.presets.reason, /standalone/);

    const bankRead = deferred();
    reads = 0;
    const lost = harness(t, { bank: () => ++reads === 1 ? Promise.resolve(reply(a, status(radio))) : bankRead.promise });
    lost.snapshot();
    await flush();
    const click = lost.click();
    lost.close();
    bankRead.resolve(reply(a, status(radio, 2)));
    await click;
    assert.deepEqual(lost.writes, []);
    assert.equal(lost.detail.presets.slots[0].state, 'Unknown');
});

test('T16–T17 · stale source and grouped speakers block activation without redirection', async t => {
    const stale = harness(t, { bank: () => Promise.resolve(reply(a, status(radio, 1, { sourcesStale: true }))) });
    stale.snapshot(status(radio, 1, { sourcesStale: true }));
    await flush();
    await stale.click();
    assert.equal(stale.detail.presets.slots[0].state, 'Unknown');
    assert.equal(stale.detail.sources, null);
    assert.deepEqual(stale.writes, []);

    const grouped = harness(t, { zone: id => ({ success: true, data: {
        masterHwId: config[a], isMaster: id === 'speaker%20A', isSlave: id !== 'speaker%20A',
        members: [{ deviceIds: [config[b]] }],
    } }) });
    grouped.snapshot();
    await flush();
    assert.equal(grouped.detail.role, 'Leader');
    assert.match(grouped.detail.presets.reason, /preserving this zone/);
    await grouped.click();
    grouped.route(b);
    await flush();
    assert.equal(grouped.detail.role, 'Member');
    await grouped.click(1, music);
    assert.deepEqual(grouped.writes, []);
});

test('T18 · refused, wrong-device, old-epoch and delayed playback never confirm or replay', async t => {
    for (const options of [
        { write: () => Promise.reject(Object.assign(new Error('refused'), { definitive: true })) },
        { readback: () => Promise.resolve(reply(b, status(radio, 9, { nowPlaying: playing(radio) }))) },
        { readback: () => Promise.resolve(reply(a, status(radio, 9, { epoch: 2, nowPlaying: playing(radio) }))) },
        { readback: () => Promise.resolve(reply(a, status(radio, 1, { nowPlaying: playing(radio) }))) },
    ]) {
        const live = harness(t, options);
        live.snapshot();
        await flush();
        await live.click();
        assert.equal(live.writes.length, 1);
        assert.equal(live.detail.presets.slots[0].active, false);
        assert.match(live.detail.presets.message, /failed|unverified/);
    }
    const late = deferred();
    const live = harness(t, { readback: () => late.promise });
    live.snapshot();
    await flush();
    const click = live.click();
    await flush();
    live.route(b);
    late.resolve(reply(a, status(radio, 9, { nowPlaying: playing(radio) })));
    await click;
    assert.equal(live.detail.presets.slots[0].item.ItemName, music.ItemName);
    assert.equal(live.detail.presets.message, '');
    assert.equal(live.writes.length, 1);
});

test('T19 · detail-only panels and role, three columns, and link-only source navigation', async () => {
    const app = await readFile(new URL('../static/js/prototypeApp.js', import.meta.url), 'utf8');
    const css = await readFile(new URL('../static/css/prototype.css', import.meta.url), 'utf8');
    const overview = app.slice(app.indexOf('function Overview'), app.indexOf('function Detail'));
    const sourcePanel = app.slice(app.indexOf('function MusicSources'), app.indexOf('function Overview'));
    assert.doesNotMatch(overview, /PhysicalPresets|MusicSources|Zone role/);
    assert.match(sourcePanel, /href=\$\{sourcePath\(device.id, route.id\)\}/);
    assert.doesNotMatch(sourcePanel, /onClick|keyChecked|selectPreset/);
    assert.match(css, /\.at-preset-grid\s*\{[^}]*repeat\(3, minmax\(0, 1fr\)\)/);
});

test('Review · fixed tile tracks, full text labels and confirmed-only accent', async () => {
    const [app, css] = await Promise.all([
        readFile(new URL('../static/js/prototypeApp.js', import.meta.url), 'utf8'),
        readFile(new URL('../static/css/prototype.css', import.meta.url), 'utf8'),
    ]);
    const presets = app.slice(app.indexOf('function PhysicalPresets'), app.indexOf('function MusicSources'));
    assert.match(css, /\.at-preset\s*\{[^}]*grid-template-rows: 1\.25em 3rem repeat\(4, 1\.25em\)/);
    assert.match(app, /data-level=\$\{route\.level \|\| undefined\}/);
    assert.match(css, /\[data-level\] \.at-preset\s*\{[^}]*grid-template-rows: repeat\(4, 1\.25em\)/);
    assert.match(css, /\.at-preset\s*\{[^}]*min-height: 44px/);
    assert.match(css, /\.at-preset-text\s*\{[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap/);
    assert.match(presets, /<strong class="at-preset-text" title=\$\{title \|\| undefined\}>\$\{title\}<\/strong>/);
    assert.match(presets, /<span class="at-preset-media" aria-hidden="true">/);
    assert.match(presets, /aria-current=\$\{active \? 'true' : undefined\}/);
    assert.match(presets, /<span class="at-preset-active">\$\{active && 'Aktiv'\}<\/span>/);
    assert.match(css, /\.at-preset\[aria-current="true"\]\s*\{[^}]*box-shadow:[^}]*var\(--at-accent\)/);
    assert.match(css, /\.at-preset:focus-visible\s*\{[^}]*outline:/);
    assert.match(css, /\.at-preset:disabled\s*\{[^}]*background:/);
});

test('T10/T13 · older bank responses yield to live state and invalid slots never write', async t => {
    const read = deferred();
    const live = harness(t, { bank: () => read.promise });
    live.snapshot();
    live.delta(status(radio, 4, {
        presets: bank({ ...radio, ItemName: 'Latest', Location: 'latest' }, 4),
        sources: { SourceItem: [{ Source: radio.Source, Status: 'UNAVAILABLE' }] },
    }));
    read.resolve(reply(a, status(radio, 2)));
    await flush();
    assert.equal(live.detail.presets.slots[0].state, 'Empty');
    assert.equal(live.detail.presets.slots[3].item.ItemName, 'Latest');
    assert.equal(live.detail.presets.slots[3].state, 'Unavailable');
    await live.click(0);
    await live.click(7);
    await live.click(4, live.detail.presets.slots[3].item);
    assert.deepEqual(live.writes, []);
    assert.equal(live.calls.length, 1);
});

test('T18 · a missing write response keeps the guard and an ambiguous failure uses one readback', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const write = deferred();
    const live = harness(t, { write: () => write.promise });
    live.snapshot();
    await flush();
    const click = live.click();
    await flush();
    t.mock.timers.tick(5000);
    assert.match(live.detail.presets.message, /timed out/);
    await live.click();
    assert.equal(live.writes.length, 1);
    write.resolve({ success: false });
    await click;
    assert.equal(live.calls.filter(([kind]) => kind === 'readback').length, 1);
    assert.match(live.detail.presets.message, /confirmed/);
    assert.equal(live.writes.length, 1);
});

test('clearing uses only the selected physical speaker and refreshes its bank without playback', async t => {
    const cleared = new Set();
    const live = harness(t, {
        clear: card => cleared.add(card),
        bank: card => reply(card, status(card === a ? radio : music, cleared.has(card) ? 2 : 1,
            cleared.has(card) ? { presets: { Preset: [] } } : {})),
    });
    live.snapshot();
    for (const [card, id, item] of [[a, 'speaker%20A', radio], [b, 'speaker%20B', music]]) {
        live.route(card);
        await flush();
        const view = live.detail.presets;
        await view.clear(1, item);
        assert.equal(live.detail.presets.message, 'Preset cleared.');
        assert.equal(live.detail.presets.slots[0].state, 'Empty');
        assert.deepEqual(live.calls.slice(-2), [
            ['clear', id, 1, { 'X-AfterTouch-Preset-Target': config[card], 'X-AfterTouch-Preset-Epoch': '1' }],
            ['bank', id, { 'X-AfterTouch-Preset-Target': config[card], 'X-AfterTouch-Preset-Epoch': '1' }],
        ]);
    }
    assert.equal(live.calls.filter(([action]) => action === 'clear').length, 2);
    assert.deepEqual(live.writes, []);
});

test('a stale preset view cannot clear another speaker', async t => {
    const live = harness(t);
    live.snapshot();
    await flush();
    const view = live.detail.presets;
    live.route(b);
    await flush();
    await view.clear(1, radio);
    assert.ok(live.calls.every(([action]) => action === 'bank'));
});

test('the speaker page offers a separate confirmed delete only for occupied presets', async () => {
    const app = await readFile(new URL('../static/js/prototypeApp.js', import.meta.url), 'utf8');
    const view = app.slice(app.indexOf('function PhysicalPresets('), app.indexOf('function MusicSources('));
    let confirmed = false;
    let prompt;
    const render = runInNewContext(view + '\nPhysicalPresets', {
        html: htm.bind(h), sourceLabel: value => value, artworkURL: () => null, SourceIcon: () => null,
        window: { confirm: message => { prompt = message; return confirmed; } },
    });
    const calls = [];
    const presets = { slots: presetSlots(bank(music, 6)), bankReady: true, clear: (...args) => calls.push(args) };
    const props = { presets, speaker: 'Speaker B', playBusy: false, clearBusy: false,
        onPlay: (...args) => calls.push(args) };
    const page = render(props);
    const grid = page.props.children.find(child => child?.props?.class === 'at-preset-grid');
    grid.props.children[5].props.onClick();
    assert.deepEqual(calls.splice(0), [[6, music]]);
    const busy = render({ ...props, clearBusy: true });
    const blocked = busy.props.children.find(child => child?.props?.class === 'at-radio-toolbar');
    assert.equal([blocked.props.children].flat()[0].props.disabled, true);
    const toolbar = page.props.children.find(child => child?.props?.class === 'at-radio-toolbar');
    const buttons = [toolbar.props.children].flat();
    assert.equal(buttons.length, 1);
    assert.equal(buttons[0].props.disabled, false);
    buttons[0].props.onClick();
    assert.match(prompt, /Speaker B löschen.*Je nach Sync-Einstellung.*Gesellix.*desselben Kontos/);
    assert.match(app, /Je nach Sync-Einstellung.*Gesellix.*gespeicherte Presets.*desselben Kontos/);
    assert.deepEqual(calls, []);
    confirmed = true;
    buttons[0].props.onClick();
    assert.deepEqual(calls, [[6, music]]);
});

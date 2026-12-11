import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createPrototypeZone, pairTopology, pairZoneRead } from '../static/js/prototypeZone.js';
import { startPrototypeLiveState } from '../static/js/prototypeData.js';

const ok = data => ({ success: true, data });
const ids = ['first %', 'second'];
const hardware = ['hw-a', 'hw-b'];
const playing = {
    nowPlaying: { Source: 'SPOTIFY', SourceAccount: 'account', PlayStatus: 'PLAY_STATE' },
    sources: { SourceItem: [{ Source: 'SPOTIFY', SourceAccount: 'account', MultiroomAllowed: true }] },
};
const makeTarget = (index, status = playing) => ({
    id: encodeURIComponent(ids[index]), hardwareId: hardware[index], identity: String(index), status,
});
const speaker = index => ({
    kind: 'speaker', hardwareId: hardware[index], controlId: ids[index], deviceIds: [hardware[index]],
    connectivity: 'online', available: true,
});
const standalone = {
    isStandalone: true, isMaster: false, isSlave: false, master: null, members: [],
};
const detail = (leader, index) => leader === null ? standalone : {
    isStandalone: false, isMaster: leader === index, isSlave: leader !== index,
    masterIp: ids[leader], masterHwId: hardware[leader], master: speaker(leader),
    members: [speaker(1 - leader)],
};
const candidates = ok(Object.fromEntries(ids.map((id, i) => [id, { info: { device_id: hardware[i] } }])));
const flush = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

function harness({ leader = null, second = {}, timeout, api = {} } = {}) {
    let actual = leader;
    const targets = [makeTarget(0), makeTarget(1, second)];
    const ctx = { targets, topology: leader, generation: 1, zoneGeneration: 1 };
    const calls = [];
    const snapshots = [];
    const reads = id => ok(detail(actual, ids.indexOf(decodeURIComponent(id))));
    const controller = createPrototypeZone({
        getContext: () => ctx,
        onChange: () => snapshots.push(controller.state()),
        api: {
            zone: async id => reads(id),
            zoneCandidates: async () => candidates,
            zoneAdd: async (...args) => { calls.push(['add', ...args]); actual = 0; return ok(); },
            zoneRemove: async (...args) => { calls.push(['remove', ...args]); actual = null; return ok(); },
            ...api,
        },
        acceptReads(replies) {
            ctx.topology = pairTopology(targets, [], targets.map((_, index) =>
                pairZoneRead(replies?.[index]?.data, targets, index)));
        },
        refresh() {},
        pause: async () => {},
        timeout,
    });
    return {
        ...controller, calls, ctx, snapshots, reads,
        click: (index = 0) => controller.run(controller.state().actions[index]?.key),
        change: value => { actual = value; },
    };
}

test('T01: bilateral standalone read and a unique playing leader', () => {
    const { state } = harness();
    assert.equal(state().topology, null);
    assert.deepEqual(state().actions.map(action => action.leader), [0]);
});

test('T02: both eligible leaders require an explicit choice', async () => {
    const zone = harness({ second: playing, api: { zoneAdd: async (...args) => {
        zone.calls.push(args);
        zone.change(1);
        return ok();
    } } });
    assert.deepEqual(zone.state().actions.map(action => action.leader), [0, 1]);
    await zone.run();
    assert.deepEqual(zone.calls, []);
    await zone.click(1);
    assert.deepEqual(zone.calls, [['second', 'first%20%25']]);
    assert.equal(zone.state().topology, 1);
});

test('T03: pause, standby, buffering, and stopped states offer no grouping', () => {
    for (const PlayStatus of ['PAUSE_STATE', 'STOP_STATE', 'BUFFERING_STATE', 'STANDBY']) {
        const zone = harness();
        zone.ctx.targets[0] = makeTarget(0, { ...playing, nowPlaying: { ...playing.nowPlaying, PlayStatus } });
        assert.deepEqual(zone.state().actions, []);
    }
});

test('T04: unsupported, stale, conflicting and ambiguous source data offer no grouping', () => {
    for (const status of [
        { ...playing, sourcesStale: true },
        { ...playing, sources: undefined },
        { ...playing, sources: { SourceItem: [{ ...playing.sources.SourceItem[0], MultiroomAllowed: false }] } },
        { ...playing, sources: { SourceItem: [...playing.sources.SourceItem, ...playing.sources.SourceItem] } },
        { ...playing, nowPlaying: { ...playing.nowPlaying, SourceAccount: 'different' } },
        { ...playing, nowPlaying: { ...playing.nowPlaying, ContentItem: { Source: 'AUX' } } },
    ]) {
        const zone = harness();
        zone.ctx.targets[0] = makeTarget(0, status);
        assert.deepEqual(zone.state().actions, []);
    }
});

test('T05: add dispatches once, and only bilateral readback confirms grouping', async () => {
    const zone = harness();
    await zone.click();
    assert.deepEqual(zone.calls, [['add', 'first%20%25', 'second']]);
    assert.equal(zone.state().topology, 0);
    assert.equal(zone.state().message, 'Devices grouped.');
});

test('T06: remove uses the confirmed leader and targets only the configured member', async () => {
    const zone = harness({ leader: 1 });
    await zone.click();
    assert.deepEqual(zone.calls, [['remove', 'second', 'first%20%25']]);
    assert.equal(zone.state().topology, null);
    assert.equal(zone.state().message, 'Devices ungrouped.');
});

test('T07: third-party leader or member and stereo projections are unsupported', () => {
    const targets = [makeTarget(0), makeTarget(1)];
    const pair = detail(0, 0);
    for (const data of [
        { ...pair, masterHwId: 'foreign' },
        { ...pair, members: [...pair.members, { deviceIds: ['foreign'] }] },
        { ...pair, members: [{ ...speaker(1), kind: 'stereoPair' }] },
        { ...pair, members: [{ ...speaker(1), available: false }] },
        { ...pair, master: null },
    ]) assert.equal(pairZoneRead(data, targets, 0), undefined);
});

test('T08: partial or contradictory role evidence remains unknown', () => {
    const targets = [makeTarget(0), makeTarget(1)];
    assert.equal(pairTopology(targets, [], [0, null]), undefined);
    assert.equal(pairTopology(targets, [], [0, undefined]), undefined);
    assert.equal(pairTopology(targets, [{ leader: 'hw-a', members: hardware }], [null, null]), undefined);
    assert.equal(pairTopology(targets, [{ leader: 'hw-a', members: [...hardware, 'external'] }], [0, 0]), undefined);
    assert.equal(pairZoneRead(detail(0, 0), targets, 1), undefined);
    assert.equal(pairZoneRead({ members: [], isStandalone: true }, targets, 0), undefined);
});

test('T09: absent, swapped or duplicate registry IDs block a mutation', async () => {
    for (const data of [{}, { ...candidates.data, duplicate: candidates.data[ids[0]] },
        { ...candidates.data, [ids[0]]: candidates.data[ids[1]] }]) {
        const zone = harness({ api: { zoneCandidates: async () => ok(data) } });
        await zone.click();
        assert.deepEqual(zone.calls, []);
        assert.match(zone.state().message, /check failed/);
    }
});

test('T10: fresh read detects an external change before dispatch', async () => {
    const zone = harness();
    zone.change(1);
    await zone.click();
    assert.deepEqual(zone.calls, []);
    assert.equal(zone.state().topology, 1);
});

test('T11: identity or freshness lost during preflight blocks the write', async () => {
    for (const target of [null, { ...makeTarget(0), identity: 'new-epoch' }]) {
        const pending = deferred();
        const zone = harness({ api: { zoneCandidates: () => pending.promise } });
        const operation = zone.click();
        zone.ctx.targets[0] = target;
        zone.ctx.generation++;
        pending.resolve(candidates);
        await operation;
        assert.deepEqual(zone.calls, []);
    }
});

test('T12: a captured leader choice is invalidated when eligibility changes', async () => {
    const pending = deferred();
    const zone = harness({ api: { zoneCandidates: () => pending.promise } });
    const operation = zone.click();
    zone.ctx.targets[1] = makeTarget(1, playing);
    pending.resolve(candidates);
    await operation;
    assert.deepEqual(zone.calls, []);
});

test('T13: double click and another action cannot write during preflight or dispatch', async () => {
    const pending = deferred();
    const zone = harness({ api: { zoneAdd: (...args) => {
        zone.calls.push(args);
        return pending.promise;
    } } });
    const key = zone.state().actions[0].key;
    const operation = zone.run(key);
    await zone.run(key);
    await flush();
    await zone.run(key);
    pending.resolve(ok());
    await operation;
    assert.equal(zone.calls.length, 1);
});

test('T14: rejection is reported and never retried', async () => {
    const zone = harness({ api: { zoneAdd: async () => {
        zone.calls.push('add');
        return { success: false };
    } } });
    await zone.click();
    assert.deepEqual(zone.calls, ['add']);
    assert.equal(zone.state().topology, null);
    assert.match(zone.state().message, /request failed/);
});

test('T15: write timeout holds the guard until settlement and checks late topology', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = deferred();
    const zone = harness({ timeout: 20, api: { zoneAdd: () => {
        zone.calls.push('add');
        return pending.promise;
    } } });
    const operation = zone.click();
    await flush();
    t.mock.timers.tick(20);
    await flush();
    assert.match(zone.state().message, /timed out/);
    assert.equal(zone.state().busy, true);
    await zone.click();
    zone.change(0);
    pending.resolve(ok());
    await operation;
    assert.equal(zone.state().busy, false);
    assert.equal(zone.state().topology, 0);
    assert.deepEqual(zone.calls, ['add']);
});

test('T16: missing confirmation is bounded and does not roll back', async () => {
    let reads = 0;
    const zone = harness({ api: {
        zone: async id => { reads++; return zone.reads(id); },
        zoneAdd: async () => { zone.calls.push('add'); return ok(); },
    } });
    await zone.click();
    assert.equal(reads, 8);
    assert.deepEqual(zone.calls, ['add']);
    assert.match(zone.state().message, /could not be confirmed/);
});

test('T17: a lost response or connection does not replay the write', async () => {
    for (const disconnected of [false, true]) {
        const zone = harness({ api: { zoneAdd: async () => {
            zone.calls.push('add');
            zone.change(0);
            if (disconnected) zone.ctx.generation++;
            throw new Error('network');
        } } });
        await zone.click();
        assert.deepEqual(zone.calls, ['add']);
        assert.equal(zone.state().message, disconnected ? 'Group change could not be confirmed.' : 'Devices grouped.');
    }
});

test('T18: dispose and reload during pending validation cannot replay it', async () => {
    const pending = deferred();
    const zone = harness({ api: { zoneCandidates: () => pending.promise } });
    const operation = zone.click();
    zone.stop();
    const reloaded = harness();
    pending.resolve(candidates);
    await operation;
    assert.deepEqual(zone.calls, []);
    assert.deepEqual(reloaded.calls, []);
});

test('T19: live integration refreshes group state and keeps leader transport plus individual targets', async t => {
    const config = { 'soundtouch-10': hardware[0], 'wireless-link': hardware[1] };
    const inventory = Object.fromEntries(ids.map((id, index) => [id, {
        info: { device_id: hardware[index] },
        status: { epoch: 1, revision: 1, connectivity: 'online', ...(index === 0 ? playing : {}) },
    }]));
    let ws;
    let latest;
    let controls;
    let leader = null;
    const calls = [];
    const document = new EventTarget();
    document.visibilityState = 'visible';
    const stop = startPrototypeLiveState({
        config, groupingEnabled: true,
        browser: {
            document, location: { protocol: 'https:', host: 'mock.invalid' }, clearTimeout, setTimeout,
            WebSocket: class { constructor() { ws = this; } close() {} },
        },
        mergeDevicesSnapshot: (_, next) => next,
        mergeStatusUpdate: (previous, id, status) => ({ ...previous, [id]: { ...previous[id], status } }),
        onChange(state, targets) { latest = state; controls = targets; },
        readAPI: {
            devices: async () => ok(inventory),
            zone: async id => ok(detail(leader, ids.indexOf(decodeURIComponent(id)))),
            zoneCandidates: async () => candidates,
            zoneAdd: async (...args) => { calls.push(args); leader = 0; return ok(); },
        },
    });
    t.after(stop);
    await flush();
    assert.deepEqual(latest.grouping.actions, []);
    ws.onmessage({ data: JSON.stringify({ type: 'devices', data: inventory }) });
    await flush();
    await stop.runGrouping(latest.grouping.actions[0].key);
    assert.deepEqual(calls, [['first%20%25', 'second']]);
    assert.equal(latest.grouping.topology, 0);
    assert.deepEqual(controls.map(({ transport }) => transport.cardId), ['soundtouch-10', 'soundtouch-10']);
    assert.deepEqual(controls.map(({ target }) => target.id), ['first%20%25', 'second']);
    ws.onclose();
    assert.equal(latest.grouping.topology, undefined);
    assert.deepEqual(latest.grouping.actions, []);
});

test('T20: grouping renders below the overview cards and remains opt-in', async () => {
    const app = await readFile(new URL('../static/js/prototypeApp.js', import.meta.url), 'utf8');
    const index = await readFile(new URL('../static/index.html', import.meta.url), 'utf8');
    const groupingPanel = app.slice(app.indexOf('function Grouping'), app.indexOf('function Overview'));
    const overview = app.slice(app.indexOf('function Overview'), app.indexOf('function Detail'));
    const detailRoute = app.slice(app.indexOf('function Detail'), app.indexOf('function Prototype'));
    assert.match(overview, /<\/article>[\s\S]*<\$\{Grouping\}/);
    assert.match(overview, /topology = grouping\.topology/);
    assert.match(overview, /data-group-role=\$\{groupRole\}/);
    assert.match(overview, /aria-hidden="true">\$\{groupRole === 'leader' \? '◆' : '◇'\}/);
    assert.match(overview, /class="at-group-role"> · \$\{groupRole === 'leader' \? 'Führt' : 'Gruppenmitglied'\}/);
    assert.doesNotMatch(overview, /pendingLeader/);
    assert.match(groupingPanel, /Führung wählen/);
    assert.match(groupingPanel, /aria-label=\$\{remove \? 'Gruppe auflösen' : `Gruppieren · \$\{cards\[leader\]\.name\} führt`\}/);
    assert.match(groupingPanel, /\$\{remove \? 'Auflösen' : cards\[leader\]\.name\}/);
    assert.doesNotMatch(detailRoute, /Grouping/);
    assert.match(detailRoute, /<\$\{Controls\}/);
    assert.match(index, /preview\s*\?[^\n]*prototypeApp\.js[^\n]*app\.js/);
});

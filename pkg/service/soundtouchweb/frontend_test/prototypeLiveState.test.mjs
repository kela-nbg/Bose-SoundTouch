import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { loadDevices, sources } from '../static/js/prototypeData.js';
import { devicePath, resolveRoute, sourcePath } from '../static/js/prototypeNavigation.mjs';

const list = '/api/control/devices';
const online = { connectivity: 'online', epoch: 1, nowPlayingRevision: 4 };
const speaker = status => ({ info: { name: 'Office' }, status });
const ok = data => ({ ok: true, json: async () => ({ success: true, data }) });

test('inventory and playback use GET and share the same device across routes', async () => {
    const calls = [];
    const snapshots = [];
    const fetchData = async (url, options) => {
        calls.push(url);
        assert.equal(options.method, 'GET');
        assert.equal(options.redirect, 'error');
        if (url === list) {
            return ok({
                'speaker #1': speaker(online),
                offline: speaker({ connectivity: 'offline', nowPlaying: { Track: 'Old track' } }),
                unknown: {},
            });
        }
        return ok(speaker({
            ...online, nowPlayingRevision: 5,
            nowPlaying: { Source: 'RADIO_BROWSER', StationName: 'Live radio', Artist: 'Host' },
        }));
    };
    await loadDevices(fetchData, devices => snapshots.push(devices));
    assert.deepEqual(calls, [list, list + '/speaker%20%231/now-playing']);
    assert.equal(snapshots[0][0].playback.title, 'Loading playback…');
    const devices = snapshots.at(-1);
    const [device, offline, unknown] = devices;
    assert.deepEqual(device.playback, { title: 'Live radio', subtitle: 'Host', source: 'RADIO_BROWSER' });
    assert.equal(offline.reach, 'Offline');
    assert.equal(offline.playback.title, 'Device is offline');
    assert.equal(unknown.reach, 'Status unavailable');
    assert.equal(unknown.name, 'unknown');
    assert.equal(resolveRoute(devicePath(device.id), devices, sources).device, device);
    assert.equal(resolveRoute(sourcePath(device.id, 'radio'), devices, sources).device, device);
});

test('missing, standby, stopped and failed reads suppress cached titles', async () => {
    const scenarios = [
        ['Standby', { Source: 'STANDBY', Track: 'Old track' }],
        ['No track', { PlayStatus: 'STOP_STATE', Track: 'Old track' }],
        ['No track information', undefined],
        ['Track information unavailable', { Source: 'AUX' }],
    ];
    for (const [title, nowPlaying] of scenarios) {
        let devices;
        await loadDevices(async url => url === list
            ? ok({ office: speaker(online) })
            : ok(speaker({ ...online, nowPlayingRevision: 5, nowPlaying })),
        result => { devices = result; });
        assert.equal(devices[0].playback.title, title);
    }

    for (const [title, response] of [
        ['Playback could not be refreshed', ok(speaker({ ...online, nowPlaying: { Track: 'Old track' } }))],
        ['Playback request failed', { ok: false }],
    ]) {
        let devices;
        await loadDevices(async url => url === list ? ok({ office: speaker(online) }) : response,
            result => { devices = result; });
        assert.deepEqual(devices[0].playback, { title });
    }
});

test('empty inventory is valid and malformed or failed inventory is rejected', async () => {
    await loadDevices(async () => ok({}), devices => assert.deepEqual(devices, []));
    for (const response of [{ ok: false }, ok([]), ok(null), { ok: true, json: async () => { throw new Error(); } }]) {
        await assert.rejects(loadDevices(async () => response, () => assert.fail('Unexpected state update')));
    }
});

test('the default HTML entry point loads only the default app', async () => {
    const html = await readFile(new URL('../static/index.html', import.meta.url), 'utf8');
    const bootstrap = html.match(/<script>\s*(var preview =[\s\S]*?)<\/script>/)[1];
    for (const [search, expected] of [
        ['', ['/app/static/js/app.js']],
        ['?ui=other', ['/app/static/js/app.js']],
        ['?ui=prototype', ['/app/static/css/prototype.css', '/app/static/js/prototypeApp.js']],
    ]) {
        const assets = [];
        const append = element => assets.push(element.href || element.src);
        runInNewContext(bootstrap, {
            URLSearchParams, location: { search },
            document: { createElement: () => ({}), head: { appendChild: append }, body: { appendChild: append } },
        });
        assert.deepEqual(assets, expected);
    }
});

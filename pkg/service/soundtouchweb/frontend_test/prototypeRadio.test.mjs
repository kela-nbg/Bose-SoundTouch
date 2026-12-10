import assert from 'node:assert/strict';
import test from 'node:test';
import { detailSources, presetSlots, verifyPresetIsolation } from '../static/js/prototypeContent.js';
import { createPrototypeRadio, internetRadioSource, radioActionReason, radioProviderLinks, radioProviders } from '../static/js/prototypeRadio.js';

const station = { name: 'Station', _links: { bmx_playback: { href: '/v1/playback/station/s1', type: 'stationurl' } } };
const category = { name: 'Local', _links: { bmx_navigate: { href: '/v1/navigate/sub/1/YQ' } } };
const bank = (items, next) => ({ success: true, data: { bmx_sections: [{
    items, _links: next && { bmx_next: { href: '/v1/search/next?cursor=' + encodeURIComponent(next) } },
}] } });

function fixture(overrides = {}, options = {}) {
    const calls = [];
    const context = {
        provider: 'tunein',
        device: {
            id: 'one',
            target: { id: 'control-one', hardwareId: 'hw-one', identity: 'one:1', status: {
                epoch: 1, revision: 3, nowPlayingRevision: 3, sources: { SourceItem: [
                    { Source: 'TUNEIN', Status: 'READY' }, { Source: 'RADIO_BROWSER', Status: 'READY' },
                ] },
            } },
            transport: { cardId: 'one', identity: 'one:1' },
        },
    };
    const status = () => ({
        connectivity: 'online', epoch: 1, revision: 4, nowPlayingRevision: 4,
        nowPlaying: { DeviceID: 'hw-one', Source: radioProviders[context.provider].source, PlayStatus: 'PLAY_STATE',
            ContentItem: { Location: station._links.bmx_playback.href } },
    });
    const api = {
        tuneInBrowse: async path => { calls.push(['browse', path]); return bank(path ? [station] : [category]); },
        tuneInSearch: async q => { calls.push(['search', q]); return bank([station], 'x+/='); },
        tuneInSearchNext: async cursor => { calls.push(['next', cursor]); return bank([{ name: 'More' }]); },
        radioBrowserSearch: async q => { calls.push(['rb', q]); return bank([station], 'ignored'); },
        tuneInPlayChecked: async (id, item) => calls.push(['play', id, item]),
        radioBrowserPlayChecked: async (id, item) => calls.push(['rb-play', id, item]),
        deviceNowPlaying: async id => { calls.push(['now', id]); return {
            success: true, data: { info: { device_id: 'hw-one' }, status: status() },
        }; },
        ...overrides,
    };
    const radio = createPrototypeRadio({
        api, ...options, getContext: () => context, readbackDelays: [0], onChange() {},
        verifyTransport: options.verifyTransport || (async (id, route) => {
            calls.push(['verify', id, route.identity]);
            return true;
        }),
        acceptReadback: (id, status, info) => {
            calls.push(['accept', id]);
            options.acceptReadback?.(id, status, info);
        },
    });
    radio.sync();
    return { radio, calls, context, api };
}

test('Internetradio combines provider rows and preserves device-specific links and activity', () => {
    const { context: { device }, calls } = fixture();
    const library = { Source: 'STORED_MUSIC', Status: 'READY', DisplayName: 'Music library' };
    const status = device.target.status;
    status.sources.SourceItem.push(library);
    status.nowPlaying = { Source: 'RADIO_BROWSER', PlayStatus: 'PLAY_STATE' };
    const items = detailSources(status, [{ type: 'STORED_MUSIC', id: 'library' }]);
    const links = radioProviderLinks(device, items);
    assert.deepEqual(links.map(({ provider, href, available, active }) => [provider.name, href, available, active]), [
        ['TuneIn', '#/devices/one/sources/radio', true, false],
        ['Radio Browser', '#/devices/one/sources/radio-browser', true, true],
    ]);
    assert.deepEqual(internetRadioSource(device, items), {
        name: 'Internetradio', href: links[1].href, active: true, otherItems: [items[2]],
    });

    const otherStatus = { sources: { SourceItem: [{ Source: 'TUNEIN', Status: 'READY' }] } };
    const other = { ...device, id: 'two', target: { ...device.target, status: otherStatus } };
    assert.deepEqual(radioProviderLinks(other).map(({ href, available }) => [href, available]), [
        ['#/devices/two/sources/radio', true],
        ['#/devices/two/sources/radio-browser', false],
    ]);
    assert.equal(internetRadioSource(other).href, '#/devices/two/sources/radio');
    assert.equal(internetRadioSource(other).active, false);

    status.sources.SourceItem[0].SourceAccount = 'different-account';
    assert.equal(radioProviderLinks(device, items)[0].available, false);
    assert.match(radioActionReason(device, radioProviders.tunein), /could not be verified/);
    status.sourcesStale = true;
    assert.ok(radioProviderLinks(device).every(link => !link.available));
    assert.deepEqual(calls, []);
});

test('T01 T02 T04: opening is passive, TuneIn supports categories and returned search cursors', async () => {
    const { radio, calls } = fixture();
    assert.deepEqual(calls, []);
    await radio.browse();
    await radio.open(category);
    assert.deepEqual(radio.state().stack.map(frame => frame.label), ['TuneIn', 'Local']);
    await radio.search(' jazz ');
    await radio.loadMore(radio.state().sections[0]);
    assert.deepEqual(calls, [['browse', undefined], ['browse', 'sub/1/YQ'], ['search', 'jazz'], ['next', 'x+/=']]);
    assert.deepEqual(radio.state().sections[0].items.map(item => item.name), ['Station', 'More']);
});

test('T02 T22: Radio Browser uses search only and ignores next links', async () => {
    const { radio, calls, context } = fixture();
    context.provider = 'radiobrowser';
    radio.sync();
    await radio.browse();
    await radio.search('jazz');
    await radio.loadMore(radio.state().sections[0]);
    assert.deepEqual(calls, [['rb', 'jazz']]);
});

test('T03 T22: old search results are ignored after another search or speaker switch', async () => {
    const old = Promise.withResolvers();
    const { radio, context } = fixture({ tuneInSearch: async q => q === 'old' ? old.promise : bank([station]) });
    const pending = radio.search('old');
    await radio.search('new');
    old.resolve(bank([category]));
    await pending;
    assert.deepEqual(radio.state().sections[0].items, [station]);
    const next = radio.search('old');
    context.device = { ...context.device, id: 'two' };
    radio.sync();
    await next;
    assert.deepEqual(radio.state().sections, []);
});

test('T05: explicit play verifies and reads back the selected target', async () => {
    for (const provider of ['tunein', 'radiobrowser']) {
        const { radio, calls, context } = fixture();
        context.provider = provider;
        radio.sync();
        await radio.search('jazz');
        await radio.play(station, () => false);
        assert.equal(radio.state().message, 'Playback confirmed.');
        assert.deepEqual(calls.slice(1).map(call => call.slice(0, 2)), [
            ['verify', 'one'], [provider === 'tunein' ? 'play' : 'rb-play', 'control-one'],
            ['now', 'control-one'], ['accept', 'control-one'],
        ]);
    }
});

test('T06 T17 T21: absent links, grouped or offline speakers are blocked', async () => {
    const { radio, calls, context } = fixture({ tuneInSearch: async () => bank([station, category]) });
    await radio.search('jazz');
    await radio.play(category, () => false);
    context.device.transport.group = true;
    await radio.play(station, () => false);
    context.device.target = null;
    await radio.play(station, () => false);
    assert.deepEqual(calls, []);
});

test('T06 T20: playback with wrong readback is unverified and provider failures clear results', async () => {
    const { radio, api } = fixture({ deviceNowPlaying: async () => ({ success: true }) });
    await radio.search('jazz');
    await radio.play(station, () => false);
    assert.equal(radio.state().message, 'Playback unverified.');
    api.tuneInSearch = async () => { throw new Error('offline'); };
    await radio.search('news');
    assert.match(radio.state().error, /could not load/);
    assert.deepEqual(radio.state().sections, []);
});

const oldPreset = { Source: 'TUNEIN', Location: '/old', Type: 'stationurl', ItemName: 'Old station' };
const info = { device_id: 'hw-one', marge_account_uuid: 'test-account', marge_url: 'https://test.invalid' };

async function presetFixture({ occupied, isolated = true, fail = false } = {}) {
    let confirmedBank = { Preset: occupied ? [{ ID: 2, ContentItem: oldPreset }] : [] };
    let speakerBank = confirmedBank;
    const writes = [];
    const otherBank = { Preset: [{ ID: 2, ContentItem: oldPreset }] };
    const f = fixture({
        async devicePresets(id, { headers }) {
            assert.equal(id, 'control-one');
            assert.equal(headers['X-AfterTouch-Preset-Target'], 'hw-one');
            assert.equal(headers['X-AfterTouch-Preset-Epoch'], '1');
            return { success: true, data: { info, status: {
                connectivity: 'online', epoch: 1, revision: 4, presets: speakerBank,
            } } };
        },
        async storePresetContent(id, slot, item, { headers }) {
            writes.push({ id, slot, item, headers });
            if (fail) throw Object.assign(new Error('Speaker rejected the save.'), { definitive: true });
            speakerBank = { Preset: [{ ID: slot, ContentItem: {
                Source: item.source, Location: item.location, ItemName: item.itemName, Type: item.type,
            } }] };
        },
    }, {
        getPresets: () => ({ bankReady: true, presetIdentity: info, slots: presetSlots(confirmedBank) }),
        verifyIsolation: async () => isolated,
        acceptReadback: (_, status) => { confirmedBank = status.presets; },
    });
    await f.radio.search('station');
    await f.radio.choosePreset(station);
    return { ...f, writes, otherBank, confirmed: () => confirmedBank,
        setSpeakerBank: value => { speakerBank = value; } };
}

test('T11 T15 T16: six slots, one addressed store, no play, and confirmed bank refresh', async () => {
    const { radio, calls, writes, otherBank, confirmed } = await presetFixture();
    for (const id of [1, 2, 3, 4, 5, 6]) {
        radio.chooseSlot(id);
        assert.equal(radio.state().assignment.slot.id, id);
        assert.equal(radio.state().assignment.slot.state, 'Empty');
    }
    assert.deepEqual(writes, []);
    await radio.confirmPreset(() => false);
    assert.deepEqual(writes.map(write => [write.id, write.slot]), [['control-one', 6]]);
    assert.equal(writes[0].headers['X-AfterTouch-Preset-Target'], 'hw-one');
    assert.equal(writes[0].item.location, station._links.bmx_playback.href);
    assert.equal(confirmed().Preset[0].ContentItem.ItemName, 'Station');
    assert.equal(radio.state().message, 'Preset confirmed.');
    assert.deepEqual(otherBank.Preset, [{ ID: 2, ContentItem: oldPreset }]);
    assert.ok(calls.every(([name]) => !['play', 'rb-play', 'now'].includes(name)));
});

test('T12 T13: occupied slot requires a separate confirmation and cancel clears it', async () => {
    const { radio, writes } = await presetFixture({ occupied: true });
    radio.chooseSlot(2);
    assert.equal(radio.state().assignment.slot.item, oldPreset);
    assert.deepEqual(writes, []);
    radio.cancelPreset();
    await radio.confirmPreset(() => false);
    assert.deepEqual(writes, []);
    await radio.choosePreset(station);
    radio.chooseSlot(2);
    await radio.confirmPreset(() => false);
    assert.equal(writes.length, 1);
});

test('T14: rejected save never publishes success, and a changed slot is never overwritten', async () => {
    const failed = await presetFixture({ fail: true });
    failed.radio.chooseSlot(2);
    await failed.radio.confirmPreset(() => false);
    assert.match(failed.radio.state().message, /Speaker rejected/);
    assert.deepEqual(failed.confirmed().Preset, []);

    const changed = await presetFixture();
    changed.radio.chooseSlot(2);
    changed.setSpeakerBank({ Preset: [{ ID: 2, ContentItem: oldPreset }] });
    await changed.radio.confirmPreset(() => false);
    assert.equal(changed.writes.length, 0);
    assert.match(changed.radio.state().message, /changed/);
});

test('T16 T18: unproved isolation and changed zone both prevent a store', async () => {
    const shared = await presetFixture({ isolated: false });
    shared.radio.chooseSlot(2);
    await shared.radio.confirmPreset(() => false);
    assert.equal(shared.writes.length, 0);

    const grouped = await presetFixture();
    grouped.radio.chooseSlot(2);
    grouped.context.device.transport.group = true;
    await grouped.radio.confirmPreset(() => false);
    assert.equal(grouped.writes.length, 0);
});

test('T16: registry proof is same-origin and requires exactly the selected speaker', async () => {
    const origin = 'https://test.invalid';
    const registry = speakers => async (path, options) => {
        assert.equal(path, '/api/mgmt/accounts/test-account/speakers');
        assert.equal(options.method, 'GET');
        return { ok: true, json: async () => ({ speakers }) };
    };
    const selected = { deviceId: 'hw-one' };
    assert.equal(await verifyPresetIsolation(info, origin, registry([selected])), true);
    assert.equal(await verifyPresetIsolation(info, origin, registry([selected, { deviceId: 'two' }])), false);
    assert.equal(await verifyPresetIsolation(info, origin, registry([])), false);
    let read = false;
    assert.equal(await verifyPresetIsolation(info, 'https://other.invalid', () => { read = true; }), false);
    assert.equal(read, false);
});

test('T22: switching device during target verification cancels a queued play', async () => {
    const verification = Promise.withResolvers();
    const f = fixture({}, { verifyTransport: () => verification.promise });
    await f.radio.search('station');
    const play = f.radio.play(station, () => false);
    // The verified route may finish after the user has left the original target.
    f.context.device = { ...f.context.device, id: 'two' };
    f.radio.sync();
    verification.resolve(true);
    await play;
    assert.ok(f.calls.every(([name]) => name !== 'play'));
});

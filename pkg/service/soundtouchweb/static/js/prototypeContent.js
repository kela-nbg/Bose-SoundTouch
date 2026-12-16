import { sameContentLocation } from './contentLocation.mjs';
import { verifyPresetEdit } from './presetMove.mjs';

const slotIds = [1, 2, 3, 4, 5, 6];
const activePlayback = new Set(['PLAY_STATE', 'PAUSE_STATE', 'BUFFERING_STATE']);
const readTimeout = 5000;

function sourceType(value) {
    return typeof value === 'string' && /^[A-Z][A-Z0-9_]*$/.test(value) &&
        value !== 'INVALID_SOURCE' && value !== 'STANDBY' && !value.endsWith('_ERROR');
}

function account(source, value) {
    return !value || value === source ? '' : value;
}

export function sourceItems(status) {
    const sources = status?.sources;
    if (status?.sourcesStale === true || !sources || !Object.hasOwn(sources, 'SourceItem') ||
        (sources.SourceItem !== null && !Array.isArray(sources.SourceItem))) return null;
    return (sources.SourceItem || []).filter(item => sourceType(item?.Source) &&
        (item.SourceAccount == null || typeof item.SourceAccount === 'string'));
}

function sourceMatches(item, source, sourceAccount) {
    return item.Source === source && account(source, item.SourceAccount) === account(source, sourceAccount);
}

export function detailSources(status, routes) {
    const items = sourceItems(status);
    if (!items) return null;
    const now = status.nowPlaying;
    const active = activePlayback.has(now?.PlayStatus) &&
        (!now.ContentItem?.Source || now.ContentItem.Source === now.Source)
        ? items.filter(item => item.Status === 'READY' &&
            sourceMatches(item, now.Source, now.ContentItem?.SourceAccount || now.SourceAccount)) : [];
    return items.map((item, index) => {
        const route = routes.find(route => route.type === item.Source);
        return {
            key: index, type: item.Source, name: typeof item.DisplayName === 'string' && item.DisplayName.trim() || route?.name, route,
            available: item.Status === 'READY', active: active.length === 1 && active[0] === item,
        };
    });
}

function readBank(bank) {
    if (!bank || typeof bank !== 'object' || Array.isArray(bank) ||
        !Object.hasOwn(bank, 'Preset') || (bank.Preset !== null && !Array.isArray(bank.Preset))) return null;
    const slots = new Map();
    for (const entry of bank.Preset || []) {
        const { ID: id, ContentItem: item } = entry || {};
        const empty = item == null ||
            ((item.Source === '' || item.Source === 'INVALID_SOURCE') && !item.Location && !item.ItemName);
        if (id === 0 && empty) continue;
        if (!slotIds.includes(id) || slots.has(id)) return null;
        slots.set(id, empty ? null : item);
    }
    return slots;
}

function identifiesPlayback(item, now) {
    const location = now?.ContentItem?.Location || now?.StationLocation;
    return Boolean(sourceType(item?.Source) && activePlayback.has(now?.PlayStatus) &&
        now.Source === item.Source && (!now.ContentItem?.Source || now.ContentItem.Source === now.Source) &&
        sourceMatches(item, now.Source, now.ContentItem?.SourceAccount || now.SourceAccount) &&
        typeof item.Location === 'string' && item.Location.trim() &&
        typeof location === 'string' && location.trim() && sameContentLocation(item.Source, item.Location, location));
}

function slotKey(item) {
    return JSON.stringify([item.Source, account(item.Source, item.SourceAccount), item.Location, item.ItemName, item.Type]);
}

const radioSources = new Set(['TUNEIN', 'RADIO_BROWSER', 'LOCAL_INTERNET_RADIO']);

export function radioStream(now) {
    const item = now?.ContentItem;
    const source = now?.Source;
    const location = item?.Location || now?.StationLocation;
    if (!radioSources.has(source) || (item?.Source && item.Source !== source) ||
        typeof location !== 'string' || !location.trim() ||
        [item?.SourceAccount, now.SourceAccount].some(value => value != null && typeof value !== 'string') ||
        (item?.SourceAccount && now.SourceAccount &&
            account(source, item.SourceAccount) !== account(source, now.SourceAccount))) return null;
    return { ...item, Source: source, Location: location,
        SourceAccount: account(source, item?.SourceAccount || now.SourceAccount) };
}

export function sameStream(left, right) {
    return Boolean(left && right && sourceMatches(left, right.Source, right.SourceAccount) &&
        typeof left.Location === 'string' && typeof right.Location === 'string' &&
        sameContentLocation(left.Source, left.Location, right.Location));
}

// Distinguish a verified non-preset station from a missing or ambiguous bank.
export async function radioSlot(api, target, stream, acceptReadback) {
    const headers = {
        'X-AfterTouch-Preset-Target': target.hardwareId,
        'X-AfterTouch-Preset-Epoch': String(target.status.epoch),
    };
    const response = await timedRead(signal => api.devicePresets(target.id, { headers, signal }));
    const status = checkedStatus(response, target);
    if (!status || status.revision < target.status.revision ||
        !Number.isSafeInteger(status.nowPlayingRevision) ||
        status.nowPlayingRevision < target.status.nowPlayingRevision) return null;
    acceptReadback(target.id, status, response.data.info);
    return resolveRadioSlot(status, stream);
}

export function resolveRadioSlot(status, stream) {
    const bank = readBank(status.presets);
    if (!bank) return null;
    const matches = [...bank].filter(([, item]) => sameStream(item, stream));
    if (matches.length > 1) return null;
    if (!matches.length) return { id: null, status };
    const [id, item] = matches[0];
    return { id, key: slotKey(item), status };
}

export function presetSlots(bank, status, absent = 'Unknown') {
    const slots = readBank(bank);
    const items = sourceItems(status);
    const matches = slots && [...slots].filter(([, item]) => identifiesPlayback(item, status?.nowPlaying));
    return slotIds.map(id => {
        if (!slots) return { id, state: absent };
        const item = slots.get(id);
        if (item == null) return { id, state: 'Empty' };
        const valid = sourceType(item.Source) &&
            (item.SourceAccount == null || typeof item.SourceAccount === 'string');
        const ready = valid && items?.filter(source => sourceMatches(source, item.Source, item.SourceAccount));
        const state = !valid ? 'Unavailable' : !items ? 'Unknown' :
            ready.length === 1 && ready[0].Status === 'READY' ? 'Ready' : 'Unavailable';
        return {
            id, item, state,
            active: valid && state !== 'Unknown' && matches.length === 1 && matches[0][0] === id,
        };
    });
}

export async function timedRead(read) {
    const abort = new AbortController();
    let timer;
    try {
        return await Promise.race([
            read(abort.signal),
            new Promise(resolve => {
                timer = setTimeout(() => { abort.abort(); resolve(null); }, readTimeout);
            }),
        ]);
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

export function checkedStatus(response, target) {
    const { info, status } = response?.data || {};
    return response?.success === true && info?.device_id === target.hardwareId &&
        status?.epoch === target.status.epoch && Number.isSafeInteger(status?.revision) &&
        (status.connectivity === 'online' || (!status.connectivity && status.isConnected === true)) &&
        (!status.nowPlaying?.DeviceID || status.nowPlaying.DeviceID === target.hardwareId)
        ? status : null;
}

const isolationMessage = 'Saving is unavailable. The service could not verify that this preset stays on the selected speaker.';

export async function verifyPresetIsolation(info, origin, fetchRegistry = fetch, signal) {
    try {
        const account = info?.marge_account_uuid;
        const marge = new URL(info?.marge_url);
        if (!/^[a-zA-Z0-9_-]+$/.test(account || '') || marge.origin !== origin ||
            marge.pathname !== '/' || marge.search || marge.hash || marge.username || marge.password) return false;
        // This endpoint lists the entire registry, even though its URL contains an account ID.
        const response = await fetchRegistry('/api/mgmt/accounts/' + encodeURIComponent(account) + '/speakers', {
            method: 'GET', cache: 'no-store', redirect: 'error', signal,
        });
        if (!response.ok) return false;
        const { speakers } = await response.json();
        return Array.isArray(speakers) && speakers.length === 1 && speakers[0]?.deviceId === info.device_id;
    } catch {
        return false;
    }
}

export async function saveRadioPreset({ api, target, cardId, transport, slot, content, expected,
    isCurrent, getSlot, verifyTransport, verifyIsolation, acceptReadback }) {
    let identity;
    const guardedAPI = {
        async devicePresets(id, options) {
            const response = await api.devicePresets(id, options);
            const status = checkedStatus(response, target);
            if (!status || !readBank(status.presets)) throw new Error('Could not verify the physical preset bank.');
            identity = response.data.info;
            return response;
        },
        async storePresetContent(id, number, item, options) {
            const verified = isCurrent() && await timedRead(() => verifyTransport(cardId, transport)) &&
                isCurrent() && await timedRead(signal => verifyIsolation(identity, signal));
            if (!verified || !isCurrent()) {
                const error = new Error(isolationMessage + ' Check registration and standalone status.');
                error.definitive = true;
                throw error;
            }
            const latest = getSlot(number);
            if (!latest || (latest.item ? slotKey(latest.item) : null) !== (expected ? slotKey(expected) : null)) {
                const error = new Error('The preset changed. Reopen the editor before editing it.');
                error.definitive = true;
                throw error;
            }
            return api.storePresetContent(id, number, item, options);
        },
    };
    return verifyPresetEdit({
        api: guardedAPI, deviceId: target.id, physicalId: target.hardwareId, epoch: target.status.epoch,
        slot, content, expected, isCurrent, onStatusReadback: acceptReadback,
    });
}

export function createPrototypeContent({ api, onChange, acceptReadback, verifyTransport, detailId }) {
    let owner;
    let context;
    let operation;

    async function readPresets(session, target, selected) {
        const headers = {
            'X-AfterTouch-Preset-Target': target.hardwareId,
            'X-AfterTouch-Preset-Epoch': String(target.status.epoch),
        };
        const response = await timedRead(signal => api.devicePresets(target.id, { headers, signal }));
        if (owner !== session || context.cardId !== detailId()) return false;
        const status = checkedStatus(response, target);
        const bank = readBank(status?.presets);
        if (!bank) return false;
        const { device_id, marge_account_uuid, marge_url } = response.data.info;
        session.presetIdentity = { device_id, marge_account_uuid, marge_url };
        acceptReadback(target.id, status, response.data.info);
        // The socket may already have published a newer bank while this read ran.
        if (owner !== session || !readBank(context.target?.status.presets)) return false;
        if (!selected) return true;
        const item = bank.get(selected.id);
        return Boolean(item && slotKey(item) === slotKey(selected.item));
    }

    function sync(next) {
        context = next;
        const target = next?.target;
        const key = target && Number.isSafeInteger(target.status.revision) && target.status.epoch > 0
            ? JSON.stringify([next.cardId, target.identity]) : null;
        if (owner?.key === key) return;
        const session = owner = { key };
        if (!key) return;
        session.loading = true;
        readPresets(session, target).then(ready => {
            if (owner !== session) return;
            Object.assign(session, { loading: false, ready });
            onChange();
        });
    }

    function state() {
        const target = context?.target;
        const route = context?.transport;
        const absent = owner?.loading || ['Unknown', 'Stale'].includes(context?.reach)
            ? 'Unknown' : 'Unavailable';
        const status = target?.status;
        const sourceIdentity = status?.sources?.DeviceID;
        const slotStatus = sourceIdentity && sourceIdentity !== target.hardwareId
            ? { ...status, sourcesStale: true } : status;
        const slots = presetSlots(owner?.ready ? status?.presets : null, slotStatus, absent);
        const reason = !target ? 'Preset controls require a live, identified speaker.' :
            route?.group ? 'Preset selection is disabled because preserving this zone is unverified.' :
            route?.identity !== target.identity ? 'Preset selection requires a verified standalone speaker.' :
            !Number.isSafeInteger(target.status.nowPlayingRevision) ? 'Playback verification is unavailable.' : '';
        return {
            slots, reason, presetIdentity: owner?.presetIdentity, bankReady: Boolean(owner?.ready && readBank(status?.presets)), busy: Boolean(operation), message: owner?.message ||
                (owner?.loading ? 'Reading physical presets…' : owner?.key && !owner.ready ? 'Could not read physical presets.' : ''),
        };
    }

    async function select(id, expected) {
        const view = state();
        const slot = view.slots.find(slot => slot.id === id);
        if (operation || context?.cardId !== detailId() || view.reason || slot?.state !== 'Ready' || !expected ||
            slotKey(slot.item) !== slotKey(expected)) return;
        const session = owner;
        const { cardId, target, transport } = context;
        const current = () => owner === session && detailId() === cardId && context.transport?.identity === transport.identity &&
            !context.transport.group;
        const chosen = () => {
            const latest = state().slots.find(slot => slot.id === id);
            return latest?.state === 'Ready' && slotKey(latest.item) === slotKey(expected);
        };
        const notify = message => {
            if (owner === session) session.message = message;
            onChange();
        };

        operation = session;
        try {
            notify('Checking preset and speaker…');
            if (!await readPresets(session, target, slot)) {
                if (owner === session && !readBank(context.target?.status.presets)) session.ready = false;
                notify('Could not verify the selected slot.');
                return;
            }
            if (!current() || !chosen() || !await verifyTransport(cardId, transport) || !current() || !chosen() ||
                !Number.isSafeInteger(context.target.status.nowPlayingRevision)) {
                notify('Preset selection cancelled. The slot, source or standalone status could not be verified.');
                return;
            }

            const revision = context.target.status.nowPlayingRevision;
            // Same physical key as the legacy preset action, using the checked AT-03 POST.
            notify('Starting preset…');
            const slowWrite = setTimeout(() => notify('Preset response timed out. Waiting for the request to finish.'), readTimeout);
            try {
                if (!current() || !chosen()) {
                    notify('Preset selection cancelled. The speaker or slot changed.');
                    return;
                }
                await api.keyChecked(target.id, 'PRESET_' + id);
            } catch (error) {
                if (error?.definitive) {
                    notify('Preset playback failed.');
                    return;
                }
            } finally {
                clearTimeout(slowWrite);
            }
            if (!current()) {
                notify('Preset playback unverified.');
                return;
            }

            const response = await timedRead(() => api.deviceNowPlaying(target.id));
            if (!current()) {
                notify('Preset playback unverified.');
                return;
            }
            const status = checkedStatus(response, target);
            if (status) acceptReadback(target.id, status, response.data.info);
            const latest = current() && context.target.status;
            const newer = Number.isSafeInteger(latest?.nowPlayingRevision) && latest.nowPlayingRevision > revision;
            notify(newer && identifiesPlayback(expected, latest.nowPlaying)
                ? 'Preset playback confirmed.' : 'Preset playback unverified.');
        } finally {
            operation = null;
            onChange();
        }
    }

    return { sync, state, select };
}

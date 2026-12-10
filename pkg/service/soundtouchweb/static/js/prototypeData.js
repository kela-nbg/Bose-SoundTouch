import { api } from './api.js';
import { connectDevices } from './deviceConnection.js';

export const sources = [
    { id: 'library', type: 'STORED_MUSIC', name: 'Music library' },
    { id: 'radio', type: 'RADIO_BROWSER', name: 'Internet radio' },
    { id: 'bluetooth', type: 'BLUETOOTH', name: 'Bluetooth' },
];

export const devices = [
    { id: 'soundtouch-10', name: 'SoundTouch 10' },
    { id: 'wireless-link', name: 'SoundTouch Wireless Link' },
];

const configurationKey = 'aftertouch.prototype.hardwareIds';

export function readPrototypeConfig(browser) {
    try {
        return JSON.parse(browser.sessionStorage.getItem(configurationKey));
    } catch {
        return null;
    }
}

function text(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function physicalDevices(inventory) {
    return Object.entries(inventory).flatMap(([controlId, view]) => {
        const hardwareId = text(view?.info?.device_id);
        const physical = { hardwareId, controlId, name: text(view?.info?.name),
            status: view?.status, identityPending: view?.volumeIdentityPending };
        // The inventory folds stereo peers into the logical speaker. The
        // physical target projection still carries each peer's own status.
        const peers = (view?.settingsTargets || []).filter(target =>
            target.controlId !== controlId).map(target => ({
            hardwareId: text(target.physicalId), controlId: target.controlId,
            name: text(target.name), status: target.status,
            identityPending: view.settingsIdentityPending,
        }));
        return [physical, ...peers].filter(device => device.hardwareId && device.controlId);
    });
}

function connectivity(status) {
    if (status?.connectivity) return status.connectivity;
    if (status?.isConnected === true) return 'online';
    if (status?.isConnected === false) return 'offline';
    return 'unknown';
}

function bindDevices(config, physical, hasInventory, stale) {
    const hardwareIds = devices.map(({ id }) => text(config?.[id]));
    return devices.map((card, index) => {
        const hardwareId = hardwareIds[index];
        const matches = physical.filter(device => device.hardwareId === hardwareId);
        const [device] = matches;
        if (!hardwareId) return { card, reach: 'Unconfigured' };
        if (hardwareIds[1 - index] === hardwareId || matches.length > 1) {
            return { card, reach: 'Unknown' };
        }
        if (!device) return { card, reach: hasInventory && !stale ? 'Missing' : 'Unknown' };
        if (stale || device.identityPending) return { card, reach: 'Stale' };
        const reach = { online: 'Online', offline: 'Offline', stale: 'Stale' }[connectivity(device.status)];
        return { card, device, reach: typeof reach === 'string' ? reach : 'Unknown' };
    });
}

function artworkURL(now) {
    for (const candidate of [now.Art?.URL, now.ContentItem?.ContainerArt]) {
        const url = text(candidate);
        if (/^(https?:\/\/|\/(?![\/\\]))/i.test(url)) return url;
    }
    return '';
}

function playback({ device, reach }) {
    if (reach !== 'Online') {
        return { title: reach === 'Offline' ? 'Device is offline' : 'Playback unavailable' };
    }
    const now = device.status?.nowPlaying;
    const level = device.status?.volume?.ActualVolume;
    const volume = Number.isInteger(level) && level >= 0 && level <= 100 ? level : null;
    const source = text(now?.Source) || text(now?.ContentItem?.Source);
    const playStatus = text(now?.PlayStatus);
    if (source === 'STANDBY' || playStatus === 'STANDBY') {
        return { title: 'Standby', source, playStatus, volume };
    }
    if (!now) return { title: 'No track information', volume };

    const station = text(now.StationName);
    const stopped = playStatus === 'STOP_STATE';
    return {
        title: stopped ? 'No track' : text(now.Track) || station || text(now.ContentItem?.ItemName) ||
            (source ? 'Track information unavailable' : 'No track information'),
        artist: stopped ? '' : text(now.Artist),
        album: stopped ? '' : text(now.Album),
        station: stopped ? '' : station,
        artwork: stopped ? '' : artworkURL(now),
        source, playStatus, volume,
    };
}

// The status stream caches only master-authoritative multiroom claims.
// An absent claim is ambiguous, so use the existing read-only zone endpoint
// when a bound speaker has no claim and we need to establish separation.
function zoneClaims(bound, physical) {
    const ids = bound.map(({ device }) => device?.hardwareId);
    return physical.flatMap(device => {
        const zone = device.status?.zone;
        if (device.identityPending || connectivity(device.status) !== 'online' ||
            text(zone?.Master) !== device.hardwareId) return [];
        const members = new Set((zone.Members || []).map(member => text(member?.DeviceID)));
        members.delete('');
        members.add(device.hardwareId);
        return members.size > 1 && ids.some(id => members.has(id))
            ? [{ leader: device.hardwareId, members: [...members].sort() }] : [];
    }).sort((a, b) => a.leader.localeCompare(b.leader));
}

function zoneRead(data, hardwareId) {
    if (!isRecord(data) || !Array.isArray(data.members)) return undefined;
    const leader = text(data.masterHwId);
    const members = new Set(data.members.flatMap(member => member?.deviceIds || []).map(text));
    members.delete('');
    if (data.isStandalone === true && !data.isMaster && !data.isSlave && members.size === 0 &&
        (!leader || leader === hardwareId)) return { leader: null };
    if (leader && ((data.isMaster === true && leader === hardwareId && members.size > 0) ||
        (data.isSlave === true && leader !== hardwareId && members.has(hardwareId)))) {
        members.add(leader);
        return { leader, members: [...members], name: text(data.masterName) };
    }
    return undefined;
}

function zoneState(bound, physical, claims, reads) {
    const unknown = { label: 'Multiroom · Unknown' };
    if (bound.some(({ reach }) => reach !== 'Online')) return unknown;
    const ids = bound.map(({ device }) => device.hardwareId);
    const memberships = ids.map((id, index) => {
        const matches = claims.filter(({ members }) => members.includes(id));
        if (matches.length > 1) return undefined;
        return matches[0] || reads[index];
    });
    if (memberships.some(membership => !membership)) return unknown;
    const [first, second] = memberships;
    if (first.leader && first.leader === second.leader) {
        const configured = bound.find(({ device }) => device.hardwareId === first.leader);
        const name = configured?.card.name || physical.find(device => device.hardwareId === first.leader)?.name ||
            first.name || second.name;
        const leader = name && !name.toLowerCase().includes(first.leader.toLowerCase()) ? name : undefined;
        return { label: 'Multiroom · Common zone', leader };
    }
    if (first.members?.includes(ids[1]) || second.members?.includes(ids[0])) return unknown;
    return { label: 'Multiroom · Separate' };
}

export function startPrototypeLiveState({
    config, onChange, mergeDevicesSnapshot, mergeStatusUpdate, browser = window, readAPI = api,
}) {
    let inventory = {};
    let hasInventory = false;
    let stale = false;
    let message = 'Loading devices…';
    let stopped = false;
    let snapshotGeneration = 0;
    let zoneKey;
    let zoneReads = [];

    function publish() {
        const physical = physicalDevices(inventory);
        const bound = bindDevices(config, physical, hasInventory, stale);
        const claims = zoneClaims(bound, physical);
        const key = bound.every(({ reach }) => reach === 'Online') ? JSON.stringify([
            bound.map(({ device }) => [device.hardwareId, device.controlId, device.status?.epoch]),
            claims,
        ]) : null;

        if (zoneKey !== key) {
            zoneKey = key;
            // Each context owns its reads, including when a previous key
            // recurs during a join/leave sequence.
            const reads = zoneReads = [];
            if (key) bound.forEach(async ({ device }, index) => {
                if (claims.some(({ members }) => members.includes(device.hardwareId))) return;
                try {
                    const response = await readAPI.zone(encodeURIComponent(device.controlId));
                    if (stopped || zoneReads !== reads || response?.success !== true) return;
                    reads[index] = zoneRead(response.data, device.hardwareId);
                    publish();
                } catch {
                    // Without zone evidence the relationship stays unknown.
                }
            });
        }

        onChange({
            devices: bound.map(binding => ({
                ...binding.card, reach: binding.reach, playback: playback(binding),
            })),
            zone: zoneState(bound, physical, claims, zoneReads),
            message,
        });
    }

    function acceptSnapshot(data) {
        ++snapshotGeneration;
        inventory = mergeDevicesSnapshot(inventory, data);
        hasInventory = true;
        stale = false;
        message = '';
        publish();
    }

    async function resync() {
        const generation = ++snapshotGeneration;
        try {
            const response = await readAPI.devices();
            if (stopped || generation !== snapshotGeneration) return;
            if (response?.success !== true || !isRecord(response.data)) throw new Error('Invalid inventory');
            acceptSnapshot(response.data);
        } catch {
            if (stopped || generation !== snapshotGeneration) return;
            stale = hasInventory;
            message = 'Device API unavailable.';
            publish();
        }
    }

    function onVisibilityChange() {
        if (browser.document.visibilityState !== 'visible') return;
        zoneKey = undefined;
        publish();
        resync();
    }

    publish();
    const disconnect = connectDevices({
        onMessage(msg) {
            if (msg.type === 'devices' && isRecord(msg.data)) {
                acceptSnapshot(msg.data);
            } else if (msg.type === 'status_update' && typeof msg.deviceId === 'string' && isRecord(msg.data)) {
                const next = mergeStatusUpdate(inventory, msg.deviceId, msg.data);
                if (next === inventory) return;
                // Do not let an overtaken HTTP response remove a device
                // for which we have since received live evidence.
                ++snapshotGeneration;
                inventory = next;
                stale = false;
                message = '';
                publish();
            }
        },
        onClose() {
            ++snapshotGeneration;
            stale = hasInventory;
            message = 'Live connection unavailable. Reconnecting…';
            publish();
        },
    }, browser);

    browser.document.addEventListener('visibilitychange', onVisibilityChange);
    resync();
    return () => {
        stopped = true;
        browser.document.removeEventListener('visibilitychange', onVisibilityChange);
        disconnect();
    };
}

import { api } from './api.js';
import { connectDevices } from './deviceConnection.js';
import { createPrototypeContent, detailSources } from './prototypeContent.js';
import { createPrototypeSources } from './prototypeSources.js';
import { createPrototypeZone, pairTopology, pairZoneRead } from './prototypeZone.js';

export const sources = [
    { id: 'library', type: 'STORED_MUSIC', name: 'Music library' },
    { id: 'radio', type: 'RADIO_BROWSER', name: 'Internet radio' },
    { id: 'bluetooth', type: 'BLUETOOTH', name: 'Bluetooth' },
];

export const devices = [
    { id: 'soundtouch-10', name: 'SoundTouch 10' },
    { id: 'wireless-link', name: 'SoundTouch Wireless Link' },
];

export function readPrototypeConfig(browser) {
    try {
        const element = browser.document.getElementById('aftertouch-device-config');
        return element ? JSON.parse(element.textContent) : null;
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
            status: view?.status, identityPending: view?.volumeIdentityPending,
            direct: !view?.stereoPair && !view?.status?.group?.ID &&
                !view?.status?.group?.MasterDeviceID && !view?.status?.group?.Roles?.Roles?.length && !view?.settingsIdentityPending &&
                !(view?.settingsTargets || []).some(target => target.controlId !== controlId) };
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

export function artworkURL(now) {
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
function zoneClaims(bound, physical, includeUnavailable = false) {
    const ids = bound.map(({ device }) => device?.hardwareId);
    return physical.flatMap(device => {
        const zone = device.status?.zone;
        if ((!includeUnavailable && (device.identityPending || connectivity(device.status) !== 'online')) ||
            text(zone?.Master) !== device.hardwareId) return [];
        if (!Array.isArray(zone.Members)) return [];
        const members = new Set(zone.Members.map(member => text(member?.DeviceID)));
        members.delete('');
        members.add(device.hardwareId);
        return members.size > 1 && ids.some(id => members.has(id))
            ? [{ leader: device.hardwareId, members: [...members].sort() }] : [];
    }).sort((a, b) => a.leader.localeCompare(b.leader));
}

function zoneRead(data, hardwareId) {
    if (!isRecord(data) || !Array.isArray(data.members)) return undefined;
    const leader = text(data.masterHwId);
    if (data.members.some(member => !Array.isArray(member?.deviceIds) ||
        member.deviceIds.some(id => !text(id)))) return undefined;
    const members = new Set(data.members.flatMap(member => member.deviceIds).map(text));
    members.delete('');
    if (data.isStandalone === true && !data.isMaster && !data.isSlave && members.size === 0 &&
        (!leader || leader === hardwareId)) return { leader: null };
    if (leader && ((data.isMaster === true && !data.isSlave && !data.isStandalone && leader === hardwareId && members.size > 0) ||
        (data.isSlave === true && !data.isMaster && !data.isStandalone && leader !== hardwareId && members.has(hardwareId)))) {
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

// A displayable zone can still be unsafe to control, for example when it
// names a leader outside the two configured cards or has contradictory reads.
export function controlTargets(bound, physical, claims, reads, fresh) {
    const targets = bound.map(({ device, reach }) => {
        if (!fresh || reach !== 'Online' || !device.direct ||
            !Number.isSafeInteger(device.status?.epoch) ||
            physical.filter(candidate => candidate.controlId === device.controlId ||
                candidate.hardwareId === device.hardwareId).length !== 1) return null;
        const { hardwareId, controlId, status } = device;
        if ([status.volume?.DeviceID, status.nowPlaying?.DeviceID]
            .some(id => id && id !== hardwareId)) return null;
        return {
            hardwareId, id: encodeURIComponent(controlId), status,
            identity: JSON.stringify([hardwareId, controlId, status.epoch]),
        };
    });
    const memberships = bound.map(({ device }, index) => {
        const matches = claims.filter(({ members }) => members.includes(device?.hardwareId));
        return matches.length === 1 ? matches[0] : matches.length === 0 ? reads[index] : null;
    });
    return targets.map((target, index) => {
        const membership = memberships[index];
        const other = memberships[1 - index];
        let transport = null;
        if (target && other && membership?.leader === null &&
            !other.members?.includes(target.hardwareId)) {
            transport = { cardId: bound[index].card.id, identity: target.identity };
        } else if (target && targets.every(Boolean) && membership?.leader &&
            other?.leader === membership.leader &&
            membership.members.length === other.members.length &&
            membership.members.every(id => other.members.includes(id))) {
            const leaderIndex = targets.findIndex(candidate => candidate.hardwareId === membership.leader);
            if (leaderIndex !== -1) {
                transport = {
                    cardId: bound[leaderIndex].card.id,
                    identity: JSON.stringify([targets.map(candidate => candidate.identity), [...membership.members].sort()]),
                    group: true,
                    members: [...membership.members].sort(),
                };
            }
        }
        if (target) {
            // Volume follows the physical card, even when transport follows the leader.
            target.volumeRoute = null;
            if (transport?.group) {
                const master = targets.find(candidate => candidate.hardwareId === membership.leader);
                target.volumeRoute = {
                    identity: JSON.stringify([transport.identity, master.identity]),
                    masterId: master === target ? null : master.id,
                };
            } else if (membership?.leader === null) {
                target.volumeRoute = { identity: target.identity, masterId: null };
            }
        }
        return { target, transport };
    });
}

export function startPrototypeLiveState({
    config, onChange, mergeDevicesSnapshot, mergeStatusUpdate, browser = window, readAPI = api,
    groupingEnabled = false, detailId = () => null, sourceRoute = () => null,
}) {
    let inventory = {};
    let hasInventory = false;
    let commandFresh = false;
    let liveReady = false;
    let stale = false;
    let message = 'Loading devices…';
    let stopped = false;
    let snapshotGeneration = 0;
    let inventoryRequest;
    let zoneKey;
    let zoneReads = [];
    let controls = [];
    let groupingGeneration = 0;
    let zoneGeneration = 0;
    let groupingContext = { targets: [] };
    const grouping = createPrototypeZone({
        api: readAPI,
        getContext: () => groupingContext,
        onChange: () => publish(),
        refresh() {
            zoneKey = undefined;
            publish();
        },
        acceptReads(replies) {
            const reads = zoneReads = [];
            replies?.forEach((response, index) => {
                if (response?.success === true) {
                    const target = groupingContext.targets[index];
                    reads[index] = {
                        membership: zoneRead(response.data, target.hardwareId),
                        data: response.data,
                    };
                }
            });
            publish();
        },
    });
    const blockedTransport = new Set();
    const content = createPrototypeContent({
        api: readAPI, acceptReadback, verifyTransport, detailId,
        onChange: () => { if (!stopped) publish(); },
    });

    const sourceActions = createPrototypeSources({
        api: readAPI, getRoute: sourceRoute, verifyTransport, acceptReadback, resync,
        onChange: () => { if (!stopped) publish(); },
    });

    function publish() {
        const physical = physicalDevices(inventory);
        const bound = bindDevices(config, physical, hasInventory, stale);
        const claims = zoneClaims(bound, physical);
        const groupingClaims = groupingEnabled ? zoneClaims(bound, physical, true) : claims;
        const key = bound.some(({ reach }) => reach === 'Online') ? JSON.stringify([
            bound.map(({ device, reach }) => reach === 'Online' ? [device.hardwareId, device.controlId, device.status?.epoch] : null),
            claims, groupingClaims,
        ]) : null;

        if (zoneKey !== key) {
            zoneKey = key;
            ++zoneGeneration;
            blockedTransport.clear();
            // Each context owns its reads, including when a previous key
            // recurs during a join/leave sequence.
            const reads = zoneReads = [];
            if (key) bound.forEach(async ({ device, reach }, index) => {
                if (reach !== 'Online') return;
                if (!groupingEnabled && claims.some(({ members }) => members.includes(device.hardwareId))) return;
                try {
                    const response = await readAPI.zone(encodeURIComponent(device.controlId));
                    if (stopped || zoneReads !== reads || response?.success !== true) return;
                    reads[index] = { membership: zoneRead(response.data, device.hardwareId), data: response.data };
                    publish();
                } catch {
                    // Without zone evidence the relationship stays unknown.
                }
            });
        }

        const memberships = zoneReads.map(read => read?.membership);
        controls = controlTargets(bound, physical, claims, memberships,
            commandFresh && !stale && browser.document.visibilityState !== 'hidden')
            .map(control => blockedTransport.has(control.transport?.identity)
                ? { ...control, transport: null } : control);
        const targets = controls.map(({ target }) =>
            liveReady && Number.isSafeInteger(target?.status.revision) ? target : null);
        const topology = groupingEnabled && targets.every(Boolean)
            ? pairTopology(targets, groupingClaims, targets.map((_, index) =>
                pairZoneRead(zoneReads[index]?.data, targets, index))) : undefined;
        if (targets.some((target, index) => target?.identity !== groupingContext.targets[index]?.identity)) {
            ++groupingGeneration;
        }
        groupingContext = { targets, topology, generation: groupingGeneration, zoneGeneration };
        const groupingState = grouping.state();
        if (groupingState.busy) {
            for (const { target } of controls) {
                if (target) target.volumeRoute = null;
            }
        } else if (groupingEnabled && topology === undefined) {
            for (const [index, { target }] of controls.entries()) {
                if (target && (memberships[index]?.leader !== null ||
                    groupingClaims.some(claim => claim.members.includes(target.hardwareId)))) target.volumeRoute = null;
            }
        }
        if (groupingState.busy) controls = controls.map(control => ({ ...control, transport: null }));
        const selected = detailId();
        const index = devices.findIndex(card => card.id === selected);
        const binding = bound[index];
        const control = controls[index];
        const target = liveReady && control?.target;
        const status = binding?.reach === 'Online' && liveReady && commandFresh && binding.device.status;
        const sourceIdentity = status?.sources?.DeviceID;
        const sourceStatus = sourceIdentity && sourceIdentity !== binding.device.hardwareId ? null : status;
        content.sync(binding && { ...control, target, cardId: binding.card.id, reach: binding.reach });
        const route = target && control.transport;
        const role = topology === 0 || topology === 1 ? (index === topology ? 'Leader' : 'Member')
            : route?.group ? (route.cardId === selected ? 'Leader' : 'Member')
                : route ? 'Standalone' : 'Unknown';
        const page = sourceRoute();
        const sourceIndex = devices.findIndex(card => card.id === page?.cardId);
        const sourceBinding = bound[sourceIndex];
        const sourceControl = controls[sourceIndex];
        const sourceStatusForPage = sourceBinding?.reach === 'Online' && liveReady && commandFresh
            ? sourceBinding.device.status : null;
        const hardwareId = sourceBinding?.device?.hardwareId;
        const inventoryId = sourceStatusForPage?.sources?.DeviceID;
        const playbackId = sourceStatusForPage?.nowPlaying?.DeviceID;
        sourceActions.sync(page && {
            ...page,
            status: sourceStatusForPage && {
                ...sourceStatusForPage,
                sourcesStale: sourceStatusForPage.sourcesStale || Boolean(inventoryId && inventoryId !== hardwareId),
                nowPlaying: playbackId && playbackId !== hardwareId ? null : sourceStatusForPage.nowPlaying,
            },
            target: liveReady ? sourceControl?.target : null,
            transport: sourceControl?.transport,
        });
        onChange({
            source: sourceActions.state(),
            detail: binding && {
                cardId: binding.card.id, role, presets: content.state(),
                sources: detailSources(sourceStatus, sources),
            },
            grouping: groupingState,
            devices: bound.map(binding => ({
                ...binding.card, reach: binding.reach, playback: playback(binding),
            })),
            zone: zoneState(bound, physical, claims, memberships),
            message,
        }, controls);
    }

    function acceptSnapshot(data) {
        ++snapshotGeneration;
        inventory = mergeDevicesSnapshot(inventory, data);
        hasInventory = true;
        stale = false;
        commandFresh = true;
        blockedTransport.clear();
        message = '';
        publish();
    }

    async function resync() {
        if (stopped) return;
        const request = inventoryRequest = {};
        const generation = ++snapshotGeneration;
        try {
            const response = await readAPI.devices();
            if (stopped || generation !== snapshotGeneration) return;
            if (response?.success !== true || !isRecord(response.data)) throw new Error('Invalid inventory');
            acceptSnapshot(response.data);
        } catch {
            if (stopped || generation !== snapshotGeneration) return;
            commandFresh = false;
            stale = hasInventory;
            message = 'Device API unavailable.';
            publish();
        } finally {
            // A device delta can invalidate a foreground inventory read but
            // cannot revalidate the other speaker. Read again after it settles.
            if (!stopped && inventoryRequest === request && generation !== snapshotGeneration &&
                !commandFresh && liveReady && browser.document.visibilityState === 'visible') {
                resync();
            }
        }
    }

    function onVisibilityChange() {
        commandFresh = false;
        if (browser.document.visibilityState === 'visible') {
            zoneKey = undefined;
            publish();
            resync();
        } else {
            publish();
        }
    }

    publish();
    const disconnect = connectDevices({
        onMessage(msg) {
            if (msg.type === 'devices' && isRecord(msg.data)) {
                if (!liveReady && groupingEnabled) zoneKey = undefined;
                liveReady = true;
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
            liveReady = false;
            ++snapshotGeneration;
            commandFresh = false;
            stale = hasInventory;
            message = 'Live connection unavailable. Reconnecting…';
            publish();
        },
    }, browser);

    browser.document.addEventListener('visibilitychange', onVisibilityChange);
    resync();
    function acceptReadback(id, status, info) {
        const device = Object.entries(inventory).find(([controlId]) => encodeURIComponent(controlId) === id);
        if (stopped || !commandFresh || stale || !device || !info?.device_id ||
            device[1].info?.device_id !== info.device_id || device[1].status?.epoch !== status?.epoch) return;
        const next = mergeStatusUpdate(inventory, device[0], status);
        if (next === inventory) return;
        ++snapshotGeneration;
        inventory = next;
        publish();
    }

    // Zone reads used for display can outlive a change on an unregistered
    // master. Recheck the affected speakers before an explicit transport click.
    async function verifyTransport(originId, expected) {
        const index = devices.findIndex(card => card.id === originId);
        if (stopped || controls[index]?.transport?.identity !== expected.identity) return false;
        const targets = expected.group ? controls.map(({ target }) => target) : [controls[index].target];
        const leader = controls[devices.findIndex(card => card.id === expected.cardId)].target;
        let timer;
        try {
            const replies = await Promise.race([
                Promise.all(targets.map(target => readAPI.zone(target.id))),
                new Promise(resolve => { timer = setTimeout(resolve, 5000); }),
            ]);
            if (stopped || controls[index]?.transport?.identity !== expected.identity) return false;
            const verified = Boolean(replies?.every((response, i) => {
                const read = response?.success === true && zoneRead(response.data, targets[i].hardwareId);
                if (!expected.group) return read?.leader === null;
                return read?.leader === leader.hardwareId &&
                    read.members.length === expected.members.length &&
                    expected.members.every(id => read.members.includes(id));
            }));
            if (!verified) {
                blockedTransport.add(expected.identity);
                publish();
            }
            return verified;
        } catch {
            if (!stopped && controls[index]?.transport?.identity === expected.identity) {
                blockedTransport.add(expected.identity);
                publish();
            }
            return false;
        } finally {
            clearTimeout(timer);
        }
    }

    return Object.assign(() => {
        stopped = true;
        content.sync(null);
        sourceActions.sync(null);
        grouping.stop();
        browser.document.removeEventListener('visibilitychange', onVisibilityChange);
        disconnect();
    }, {
        acceptReadback, verifyTransport, runGrouping: grouping.run,
        refreshDetail: publish, selectPreset: content.select,
        runSource(action, route) {
            if (!content.state().busy && !grouping.state().busy) return sourceActions.run(action, route);
        },
    });
}

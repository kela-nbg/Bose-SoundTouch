import { useEffect } from 'preact/hooks';
import { useContentPlaybackCommand } from './components/ContentPlaybackCommand.js';
import { verifyPresetEdit } from './presetMove.mjs';

// Native Library controller operations shared by both views.
export async function serverListing(api, id, refresh, target) {
    const response = await read(refresh ? 'refresh' : 'list', () => refresh
        ? api.libraryRefreshServers(id, target?.hardwareId, target?.status.epoch)
        : api.libraryServers(id));
    const servers = refresh ? response?.data?.servers : response?.data;
    const valid = response?.success && Array.isArray(servers) && servers.every(server =>
        typeof server?.udn === 'string' && server.udn.trim() &&
        typeof server.ready === 'boolean' && typeof server.registered === 'boolean');
    return { servers: valid ? servers : null, error: response?.error };
}

export const discoverServers = api => read('discover', () => api.libraryDiscover(6));
export const addServerAccount = (api, id, server, target) =>
    api.libraryAddServer(id, { udn: server.udn, name: server.name }, target);
export const removeServerAccount = (api, id, server, target) =>
    api.libraryRemoveServer(id, server.udn + '/0', target);
export const libraryFrame = entry => ({
    label: entry.name || entry.udn, location: entry.location ?? '', type: entry.type ?? '',
});
export const browsePage = (api, id, account, { location, type }, entries) =>
    read('browse', () => api.libraryBrowse(id, { account, location, type, ...(entries && { start: entries.length + 1 }) }));
export const pageTotal = (data, offset) => data.entries?.length ? data.totalItems || 0 : offset;
export const libraryItem = (account, entry) => ({
    account, location: entry.location, type: entry.type || 'track', name: entry.name,
});

export function saveLibraryPreset(api, target, account, entry, slot, presets) {
    return verifyPresetEdit({
        api, ...target, slot,
        content: { source: 'STORED_MUSIC', sourceAccount: account, location: entry.location,
            type: entry.isDir ? '' : (entry.type || 'track'), itemName: entry.name },
        expected: presets.find(p => p.ID === slot)?.ContentItem ?? null,
    });
}

// Discovery includes a six-second scan, refresh includes speaker settle
// time and navigation can wait for a cold NAS. Never retry a timed-out call.
const deadlines = { zone: 5000, list: 12000, discover: 15000, refresh: 20000, browse: 30000 };

async function read(operation, request) {
    let timer;
    try {
        return await Promise.race([
            request(),
            new Promise(resolve => { timer = setTimeout(resolve, deadlines[operation], null); }),
        ]);
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

export function libraryMetadata(entry) {
    return entry.isDir ? 'Folder' : entry.type || 'Media';
}

export function filterLibraryEntries(entries, query) {
    const term = query.trim().toLowerCase();
    return entries.filter(entry => [entry.name, libraryMetadata(entry), entry.artistName, entry.album]
        .some(value => value?.toLowerCase().includes(term)));
}

function hasLocation(entry) {
    return typeof entry?.location === 'string' && Boolean(entry.location.trim());
}

export function libraryPlaybackReason(device) {
    const { target, transport, id } = device || {};
    if (!target?.identity || !target.id || !target.hardwareId || !Number.isSafeInteger(target.status?.epoch) ||
        target.status.epoch < 1 || !validStatus(target.status, target)) return 'Playback requires an online, identified speaker.';
    if (transport?.group) return 'Library playback is unavailable while grouped.';
    if (!transport || transport.cardId !== id || transport.identity !== target.identity) {
        return 'Playback requires a verified standalone speaker.';
    }
    return '';
}

function matchesSelection(now, item, folder) {
    const content = now?.ContentItem;
    if (now?.PlayStatus !== 'PLAY_STATE' || now.Source !== 'STORED_MUSIC' ||
        !(content?.Location || now.StationLocation) || (content?.Source && content.Source !== now.Source) ||
        (now.SourceAccount && now.SourceAccount !== item.account) ||
        (content?.SourceAccount || now.SourceAccount) !== item.account) return false;

    const container = now.MediaItemContainer ?? content?.MediaItemContainer;
    const parent = container?.ContentItem;
    if (parent && ((parent.Source && parent.Source !== now.Source) ||
        (parent.SourceAccount && parent.SourceAccount !== item.account) ||
        (parent.Location && parent.Location !== folder.location) ||
        (parent.Type && folder.type && parent.Type !== folder.type))) return false;
    if (item.type === 'dir' && parent?.Location === item.location) return Boolean(content?.Location) && (!content.Type || content.Type === 'track');
    return (content?.Location || now.StationLocation) === item.location && (!content?.Type || content.Type === item.type);
}

function validStatus(status, target) {
    return status?.epoch === target.status.epoch && Number.isSafeInteger(status.revision) &&
        Number.isSafeInteger(status.nowPlayingRevision) &&
        (status.connectivity === 'online' || (!status.connectivity && status.isConnected === true)) &&
        (!status.nowPlaying?.DeviceID || status.nowPlaying.DeviceID === target.hardwareId) &&
        (!status.volume?.DeviceID || status.volume.DeviceID === target.hardwareId);
}

function freshStatus(status, target, previous) {
    return validStatus(status, target) && status.revision > previous.revision &&
        status.nowPlayingRevision > previous.nowPlayingRevision;
}

function playbackError(now) {
    return now?.Source === 'INVALID_SOURCE' || now?.Source?.endsWith('_ERROR') ||
        now?.PlayStatus === 'INVALID_PLAY_STATE';
}

// Keep the original command lifecycle mounted across route changes. Only expose
// native matches to the hook's more permissive generic content matcher.
export function LibraryPlayback({ request }) {
    const { command } = useContentPlaybackCommand(request, request.status(),
        request.current() ? request.targetIdentity : null, request.readback);
    useEffect(() => {
        if (command) queueMicrotask(() => request.report(command));
    }, [command, request]);
    return null;
}

const unavailable = 'Offline browsing is unavailable. The same ready server could not be verified on another speaker.';
const readyServer = server => server.ready && server.registered === true;

export function createPrototypeLibrary({ api, getDevice, getRelay = () => null,
    verifyTransport, acceptReadback, onChange, onNavigate }) {
    let session;
    let operation = false;
    let playback;
    let generation = 0;
    const registrations = new Map();

    function readTarget(device) {
        if (device?.target) return device.target;
        const known = registrations.get(device?.id);
        if (device?.reach !== 'Offline' || !known?.servers.some(readyServer)) return null;
        const peer = getRelay(device.id);
        return peer?.hardwareId && peer.hardwareId !== known.hardwareId ? peer : null;
    }

    const sameReadTarget = (owner, target) => owner.readIdentity === target?.identity &&
        owner.hardwareId === target?.hardwareId && owner.id === target?.id && owner.epoch === target?.status?.epoch;
    const current = owner => {
        const device = getDevice();
        return session === owner && device?.id === owner.cardId &&
            device.target?.identity === owner.identity && device.reach === owner.reach &&
            sameReadTarget(owner, readTarget(device));
    };
    const update = (owner, fields) => {
        Object.assign(owner, fields);
        onChange();
    };

    function sync(device, navigation) {
        if (!device) {
            session = undefined;
            return;
        }
        const target = readTarget(device);
        const identity = device.target?.identity;
        if (session?.cardId === device.id && session.identity === identity &&
            session.reach === device.reach && sameReadTarget(session, target)) {
            const feedback = session.feedback;
            if (feedback && libraryPlaybackReason(device)) session.feedback = undefined;
            else if (feedback && feedback.request === session.request && feedback.message === session.message &&
                target.hardwareId === session.hardwareId &&
                target.id === session.id && target.status.epoch === feedback.status.epoch &&
                freshStatus(target.status, target, feedback.status)) {
                const matches = matchesSelection(target.status.nowPlaying, feedback.item, feedback.folder);
                feedback.status = target.status;
                if (feedback.confirmed && playbackError(target.status.nowPlaying)) {
                    session.message = 'Library playback failed. ' + target.status.nowPlaying.Source;
                    session.feedback = { ...feedback, status: target.status, message: session.message, confirmed: false };
                } else if (matches !== feedback.confirmed) {
                    // A later native event can supersede a source failure, or
                    // invalidate an earlier success. Never erase a write refusal.
                    session.message = matches ? 'Playback confirmed.' : undefined;
                    session.feedback = matches ? { ...feedback, status: target.status,
                        message: session.message, confirmed: true } : undefined;
                }
            }
            return;
        }
        const previous = session?.cardId === device.id ? session : null;
        navigation ??= previous?.navigation;
        const changed = identity && previous?.identity && !sameReadTarget(previous, target);
        // Old browser history may contain raw CDS IDs from the retired player.
        if (navigation?.udn && (changed || !navigation.nativeIdentity || (identity && navigation.nativeIdentity !== identity))) {
            navigation = { udn: navigation.udn, stack: [] };
        }
        const key = JSON.stringify(navigation);
        const saved = [previous?.loaded, previous?.saved].find(snapshot => snapshot && snapshot.key === key);
        session = { cardId: device.id, identity, reach: device.reach, readIdentity: target?.identity,
            epoch: target?.status?.epoch, id: target?.id, hardwareId: target?.hardwareId, relay: Boolean(target && !identity), servers: [], stack: [], entries: [],
            total: 0, filter: '', navigation, autoOpen: !navigation, saved: identity ? null : saved };
        if (previous && (!target || saved)) session.servers = previous.servers;
        if (saved && identity) {
            Object.assign(session, { saved, cached: true, server: previous.server, stack: navigation.stack,
                entries: saved.entries, total: saved.entries.length });
        }
        if (target) refresh(false);
        else resetView(session);
    }

    async function refresh(explicit) {
        const owner = session;
        if (!owner?.readIdentity || !current(owner) || owner.refreshing ||
            (explicit && !owner.relay && (operation || libraryPlaybackReason(getDevice())))) return;
        const request = {};
        if (owner.loaded && owner.loaded.key === JSON.stringify(owner.navigation)) {
            owner.saved = owner.loaded;
            owner.cached = true;
        }
        update(owner, { request, listVerified: false, found: [], refreshing: true, loading: false, message: '', error: '',
            ...(!owner.cached && { entries: [], total: 0 }) });
        // Only an explicit action on the owning speaker may notify sourcesUpdated.
        const notify = explicit && !owner.relay;
        const { servers: listing } = await serverListing(api, owner.id, notify, getDevice().target);
        if (!current(owner) || owner.request !== request) return;

        if (!listing) {
            if (owner.cached && owner.identity) {
                update(owner, { refreshing: false, error: 'Could not load media servers. Try Refresh.' });
                return;
            }
            owner.servers = [];
            owner.refreshing = false;
            resetView(owner, owner.relay ? unavailable : 'Could not load media servers. Try Refresh.');
            return;
        }
        let servers = listing;
        if (owner.relay) {
            const known = registrations.get(owner.cardId).servers;
            servers = servers.filter(server => readyServer(server) &&
                known.some(previous => readyServer(previous) && previous.udn === server.udn));
        } else {
            registrations.set(owner.cardId, { hardwareId: getDevice().target.hardwareId, servers });
        }
        if (notify && JSON.stringify(servers) === JSON.stringify(owner.servers)) {
            owner.message = 'Serverliste unverändert.';
        }
        const selected = servers.find(server => readyServer(server) && server.udn === owner.navigation?.udn);
        if (!owner.relay && !selected) owner.saved = null;
        const auto = owner.autoOpen && servers.length === 1 && readyServer(servers[0]) ? servers[0] : null;
        Object.assign(owner, { servers, listVerified: true, refreshing: false, autoOpen: false, server: selected });
        if (selected && !owner.navigation.stack.length) await selectServer(selected, true);
        else if (selected) await browse(owner, owner.navigation.stack);
        else if (auto) await selectServer(auto, true);
        else if (!owner.navigation && !owner.relay) navigate(owner, [], true);
        else resetView(owner, owner.relay && (!servers.length || owner.navigation?.udn) ? unavailable : undefined);
    }

    function resetView(owner, error, server) {
        const navigation = owner.navigation;
        const saved = owner.saved?.key === JSON.stringify(navigation) ? owner.saved : null;
        const offline = !owner.identity;
        update(owner, { request: null,
            server: server ?? (offline && navigation?.udn ?
                owner.servers.find(s => s.udn === navigation.udn) || { udn: navigation.udn } : null),
            stack: offline ? navigation?.stack || [] : [],
            entries: saved?.entries || [], total: saved?.entries.length || 0,
            cached: Boolean(saved), loaded: null, filter: '', loading: false,
            error: error ?? (owner.reach === 'Offline' && (!owner.relay || navigation?.udn) ? unavailable
                : offline ? '' : navigation?.udn ? 'This media server is unavailable.' : '') });
    }

    function restore(navigation) {
        const owner = session;
        if (!owner || !current(owner) || (!owner.listVerified && !owner.refreshing)) return;
        if (navigation?.udn && navigation.nativeIdentity !== owner.readIdentity) navigation = undefined;
        owner.navigation = navigation;
        owner.message = undefined;
        owner.autoOpen = false;
        if (owner.refreshing) return;

        owner.server = owner.servers.find(server => readyServer(server) && server.udn === navigation?.udn);
        return owner.server ? browse(owner, navigation.stack) : resetView(owner);
    }

    function navigate(owner, stack, replace = false) {
        const navigation = owner.server ? { udn: owner.server.udn, nativeIdentity: owner.readIdentity, stack } : {};
        owner.navigation = navigation;
        owner.message = undefined;
        onNavigate?.(owner.cardId, navigation, replace);
        return owner.server?.ready ? browse(owner, stack) : resetView(owner);
    }

    async function browse(owner, stack, append = false) {
        const request = {};
        const frame = stack.at(-1);
        const entries = append ? owner.entries : [];
        const key = JSON.stringify(owner.navigation);
        const account = owner.server.udn + '/0';
        if (!append && owner.loaded?.key === key) owner.saved = owner.loaded;
        const retained = !append && owner.saved?.key === key;
        update(owner, { request, stack, entries: retained ? owner.saved.entries : entries, cached: Boolean(retained), loading: true, error: '',
            ...(!append && { total: retained ? owner.saved.entries.length : 0, filter: '' }) });
        const response = await browsePage(api, owner.id, account, frame, append ? entries : null);
        if (!current(owner) || owner.request !== request) return;
        if (!response?.success || !Array.isArray(response.data?.entries)) {
            if (owner.relay && !append) {
                if (owner.loaded?.key === key) owner.saved = owner.loaded;
                resetView(owner, 'Could not open this folder through the other speaker. Try Reload folder.', owner.server);
                return;
            }
            update(owner, { loading: false, error: append
                ? 'Could not load more items. Try again.' : 'Could not open this folder. Try Reload folder.' });
            return;
        }
        const page = response.data.entries;
        const combined = [...entries, ...page];
        update(owner, { loading: false, cached: false, saved: null, entries: combined, loaded: { key, entries: combined },
            total: Math.max(combined.length, pageTotal(response.data, entries.length)) });
    }

    function selectServer(server, replace) {
        if (!session?.readIdentity || !session.listVerified || !current(session) || session.refreshing ||
            !session.servers.includes(server) || !readyServer(server)) return;
        session.server = server;
        return navigate(session, [libraryFrame({ name: server.name || server.udn })], replace);
    }

    function showServers() {
        if (!session || !current(session) || session.refreshing) return;
        session.server = null;
        return navigate(session, []);
    }

    function navTo(index) {
        if (!session?.readIdentity || (!session.relay && !session.listVerified) || !session.server ||
            !current(session) || session.refreshing || !session.stack[index]) return;
        return index === session.stack.length - 1 && session.server.ready ? browse(session, session.stack)
            : navigate(session, session.stack.slice(0, index + 1));
    }

    function openFolder(entry) {
        if (!session?.readIdentity || !session.server?.ready || !current(session) || session.refreshing || session.cached || !session.entries.includes(entry) ||
            !entry.isDir || !hasLocation(entry) ||
            (entry.sourceAccount && entry.sourceAccount !== session.server.udn + '/0')) return;
        return navigate(session, [...session.stack, libraryFrame(entry)]);
    }

    function loadMore() {
        if (!session?.readIdentity || session.cached || !session.server?.ready || !current(session) || session.loading || session.refreshing ||
            session.entries.length >= session.total) return;
        return browse(session, session.stack, true);
    }

    async function discover() {
        const owner = session;
        if (!owner?.identity || !current(owner) || owner.server || operation || owner.refreshing) return;
        const navigation = owner.navigation;
        const request = owner.request;
        operation = true;
        update(owner, { found: [], message: 'Server werden gesucht…' });
        try {
            const result = await discoverServers(api);
            if (!current(owner) || owner.request !== request || owner.navigation !== navigation || owner.server) return;
            if (!result?.success || !Array.isArray(result.data)) throw new Error();
            const found = result.data.filter(s => s?.udn && !owner.servers.some(known => known.udn === s.udn));
            update(owner, { found, message: found.length ? '' : 'Keine neuen Server gefunden.' });
        } catch {
            if (current(owner) && owner.request === request && owner.navigation === navigation) update(owner, { message: 'Serversuche fehlgeschlagen.' });
        } finally {
            operation = false;
            onChange();
        }
    }

    async function changeRegistration(server, transportBusy, remove) {
        const owner = session;
        const device = getDevice();
        const navigation = owner?.navigation;
        const valid = () => owner?.identity && owner.listVerified && owner.navigation === navigation &&
            current(owner) && !owner.server && !owner.refreshing &&
            (remove ? owner.servers : owner.found)?.includes(server) && !libraryPlaybackReason(getDevice()) && !transportBusy();
        if (operation || !valid()) return;
        operation = true;
        onChange();
        try {
            if (!await read('zone', () => verifyTransport(device.id, device.transport)) || !valid()) {
                if (current(owner) && !owner.server) update(owner, { message: 'Lautsprecher nicht bestätigt.' });
                return;
            }
            const result = await (remove ? removeServerAccount : addServerAccount)(api, owner.id, server, device.target);
            if (!result?.success) throw new Error();
            if (current(owner) && !owner.server) await refresh(false);
        } catch {
            if (current(owner) && !owner.server) update(owner, { message: remove ? 'Entfernen nicht bestätigt.' : 'Server konnte nicht hinzugefügt werden.' });
        } finally {
            operation = false;
            onChange();
        }
    }

    async function savePreset(entry, slot, transportBusy) {
        const owner = session;
        const device = getDevice();
        const target = device?.target;
        const request = owner?.request;
        const account = owner?.server?.udn + '/0';
        const isCurrent = () => owner?.identity && current(owner) && owner.request === request &&
            owner.listVerified && owner.server?.ready && !owner.cached && !owner.loading && !owner.refreshing &&
            owner.entries.includes(entry) && hasLocation(entry) && (entry.isDir || entry.playable) &&
            (!entry.sourceAccount || entry.sourceAccount === account) &&
            !libraryPlaybackReason(getDevice()) && !transportBusy();
        if (operation || !isCurrent()) throw new Error('Reopen the media server.');
        const presets = target.status.presets?.Preset ?? [];
        operation = true;
        onChange();
        try {
            if (!await read('zone', () => verifyTransport(device.id, device.transport)) || !isCurrent()) {
                throw new Error('Preset target could not be verified.');
            }
            return await saveLibraryPreset(api, { deviceId: target.id, physicalId: target.hardwareId,
                epoch: owner.epoch, isCurrent, onStatusReadback: acceptReadback }, account, entry, slot, presets);
        } finally {
            operation = false;
            onChange();
        }
    }

    function playFolder(folder, transportBusy) {
        if (!folder || folder !== session?.stack.at(-1) || !folder.location || session.error ||
            session.navigation?.nativeIdentity !== session.identity) return;
        return select({ location: folder.location, name: folder.label, type: 'dir' }, transportBusy);
    }

    function play(entry, transportBusy) {
        if (!session?.entries.includes(entry) || entry.isDir || !entry.playable) return;
        return select(entry, transportBusy);
    }

    async function select(entry, transportBusy) {
        const owner = session;
        const device = getDevice();
        if (operation || !owner?.identity || owner.cached || !owner.listVerified || !owner.server?.ready ||
            !current(owner) || owner.refreshing || owner.loading || !hasLocation(entry) ||
            libraryPlaybackReason(device) || transportBusy()) return;

        const { target, transport } = device;
        const request = owner.request;
        const navigation = owner.navigation;
        const sameView = () => current(owner) && owner.navigation === navigation;
        const sameSpeaker = () => sameView() && !libraryPlaybackReason(getDevice());
        const canDispatch = () => sameSpeaker() && owner.request === request && !transportBusy();
        const item = libraryItem(owner.server.udn + '/0', entry);
        if (entry.sourceAccount && entry.sourceAccount !== item.account) return;

        operation = true;
        try {
            update(owner, { feedback: undefined, message: 'Checking speaker…' });
            if (!await read('zone', () => verifyTransport(device.id, transport)) || !canDispatch()) {
                if (sameView()) update(owner, { message: 'Playback cancelled. Target or folder could not be verified.' });
                return;
            }
            const start = getDevice().target.status;
            const folder = owner.stack.at(-1);
            const key = ++generation;
            const valid = () => playback?.key === key && sameSpeaker() && owner.request === request &&
                getDevice().target.id === target.id && getDevice().target.hardwareId === target.hardwareId &&
                getDevice().target.status.epoch === start.epoch;
            let dispatched = false;
            let latest = start;
            let confirmed = false;
            let rejectedSource = false;
            function observe(status) {
                if (!dispatched || !valid() || !freshStatus(status, target, latest)) return false;
                latest = status;
                confirmed = matchesSelection(status.nowPlaying, item, folder);
                return true;
            }
            await new Promise(resolve => {
                playback = {
                    key, action: 'library', deviceId: target.id, targetIdentity: target.hardwareId, current: valid,
                    expected: { source: 'STORED_MUSIC', sourceAccount: item.account,
                        location: item.type === 'dir' ? '' : item.location },
                    async invoke() {
                        if (dispatched || !valid() || !canDispatch()) {
                            throw Object.assign(new Error('Playback target changed'), { definitive: true });
                        }
                        // Events received before the effect ran cannot prove this write.
                        latest = getDevice().target.status;
                        dispatched = true;
                        return api.libraryPlayChecked(target.id, item, target);
                    },
                    status() {
                        if (valid()) observe(getDevice().target.status);
                        if (confirmed) return latest;
                        // Preserve real source and play-state errors, but never let
                        // a title, station URL or mismatched container confirm.
                        return { ...latest, nowPlaying: { Source: latest.nowPlaying?.Source,
                            PlayStatus: latest.nowPlaying?.PlayStatus } };
                    },
                    readback(id, status, info) {
                        if (valid()) observe(getDevice().target.status);
                        if (!valid() || id !== target.id || info?.device_id !== target.hardwareId) {
                            throw new Error('Playback target changed');
                        }
                        // An event may have delivered this exact revision first.
                        if (confirmed && validStatus(status, target) && status.revision === latest.revision &&
                            status.nowPlayingRevision === latest.nowPlayingRevision &&
                            matchesSelection(status.nowPlaying, item, folder)) return;
                        if (!observe(status)) throw new Error('Stale playback status');
                        rejectedSource = playbackError(status.nowPlaying);
                        if (confirmed || rejectedSource) acceptReadback(id, status, info);
                        // The generic hook checks the raw response after this callback.
                        if (!confirmed && !rejectedSource) throw new Error('Selected item not playing');
                    },
                    report(command) {
                        const outcome = command.outcome;
                        if (outcome === 'pending') return;
                        if (valid()) {
                            observe(getDevice().target.status);
                            const provisional = outcome === 'provisional-confirmed';
                            const failed = outcome === 'failed';
                            let message = failed ? 'Library playback failed.' :
                                provisional ? 'Confirming playback…' :
                                confirmed ? 'Playback confirmed.' : 'Playback unverified.';
                            if (command.error && (failed || !confirmed)) message += ' ' + command.error;
                            const sourceFailure = failed && (rejectedSource || !command.error) &&
                                playbackError(latest.nowPlaying);
                            const feedback = !provisional && (failed ? sourceFailure : confirmed || outcome === 'unverified')
                                ? { request, item, folder, status: latest, confirmed, message } : undefined;
                            update(owner, { message, feedback });
                        }
                        if (outcome !== 'provisional-confirmed') resolve();
                    },
                };
                update(owner, { message: 'Starting playback…' });
            });
        } finally {
            playback = undefined;
            operation = false;
            onChange();
        }
    }

    return { playback: () => playback, sync, restore, discover, savePreset,
        register: (server, busy) => changeRegistration(server, busy, false),
        remove: (server, busy) => changeRegistration(server, busy, true),
        playFolder, refresh: () => refresh(true), openServer: server => selectServer(server, false), showServers, navTo, openFolder, loadMore, play,
        setFilter: filter => { if (session) update(session, { filter }); },
        state: () => session, busy: () => operation };
}

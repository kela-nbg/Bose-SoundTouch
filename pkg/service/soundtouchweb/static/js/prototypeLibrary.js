const timeout = 5000;

async function read(request) {
    let timer;
    try {
        return await Promise.race([
            request(),
            new Promise(resolve => { timer = setTimeout(resolve, timeout, null); }),
        ]);
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

export function dlnaMetadata(entry) {
    const seconds = entry.duration;
    const duration = seconds > 0 ? Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0') : '';
    return [entry.artist || entry.albumArtist, entry.album, duration].filter(Boolean).join(' · ');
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
    if (!target) return 'Playback requires an online, identified speaker.';
    if (transport?.group) return 'Library playback is unavailable while grouped.';
    if (transport?.cardId !== id || transport.identity !== target.identity) {
        return 'Playback requires a verified standalone speaker.';
    }
    if (!Number.isSafeInteger(target.status.nowPlayingRevision)) return 'Playback verification is unavailable.';
    return '';
}

function confirmsPlayback(response, target, revision, item) {
    const { info, status } = response?.data || {};
    const now = status?.nowPlaying;
    const content = now?.ContentItem;
    if (item.container) {
        const context = now?.MediaItemContainer ?? content?.MediaItemContainer;
        const parent = context?.ContentItem;
        if (content?.Location !== item.location || context?.Offset !== item.container.offset ||
            parent?.Location !== item.container.location || parent.Source !== 'STORED_MUSIC' ||
            parent.SourceAccount !== item.account) return false;
    }
    return response?.success === true && info?.device_id === target.hardwareId &&
        status?.epoch === target.status.epoch && Number.isSafeInteger(status.revision) &&
        (status.connectivity === 'online' || (!status.connectivity && status.isConnected === true)) &&
        Number.isSafeInteger(status.nowPlayingRevision) && status.nowPlayingRevision > revision &&
        (!now?.DeviceID || now.DeviceID === target.hardwareId) && now?.PlayStatus === 'PLAY_STATE' &&
        now.Source === 'STORED_MUSIC' && (!content?.Source || content.Source === now.Source) &&
        (content?.SourceAccount || now.SourceAccount) === item.account &&
        (content?.Location || now.StationLocation) === item.location;
}

const unavailable = 'Offline browsing is unavailable. The same ready server could not be verified on another speaker.';
const readyServer = server => server.ready && server.registered === true;

export function createPrototypeLibrary({ api, dlna, getDevice, getRelay = () => null,
    verifyTransport, acceptReadback, onChange, onNavigate }) {
    let session;
    let operation = false;
    const registrations = new Map();

    function readTarget(device) {
        if (device?.target) return device.target;
        const known = registrations.get(device?.id);
        if (device?.reach !== 'Offline' || !known?.servers.some(readyServer)) return null;
        const peer = getRelay(device.id);
        return peer?.hardwareId && peer.hardwareId !== known.hardwareId ? peer : null;
    }

    const current = owner => {
        const device = getDevice();
        return session === owner && device?.id === owner.cardId &&
            device.target?.identity === owner.identity && device.reach === owner.reach &&
            readTarget(device)?.identity === owner.readIdentity;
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
            session.reach === device.reach && session.readIdentity === target?.identity) return;
        const previous = session?.cardId === device.id ? session : null;
        if (!identity || !previous?.identity) navigation ??= previous?.navigation;
        const key = JSON.stringify(navigation);
        const saved = [previous?.loaded, previous?.saved].find(snapshot => snapshot && snapshot.key === key);
        session = { cardId: device.id, identity, reach: device.reach, readIdentity: target?.identity,
            id: target?.id, hardwareId: target?.hardwareId, relay: Boolean(target && !identity), servers: [], stack: [], entries: [],
            total: 0, filter: '', navigation, autoOpen: !navigation, saved: identity ? null : saved };
        if (target) refresh(false);
        else resetView(session);
    }

    async function refresh(explicit) {
        const owner = session;
        if (!owner?.readIdentity || !current(owner) || owner.refreshing) return;
        const request = {};
        if (owner.relay && owner.loaded?.key === JSON.stringify(owner.navigation)) owner.saved = owner.loaded;
        update(owner, { request, refreshing: true, loading: false, message: '', error: '', entries: [], total: 0 });
        // Only an explicit action on the owning speaker may notify sourcesUpdated.
        const notify = explicit && !owner.relay;
        const response = await read(() => notify ? api.libraryRefreshServers(owner.id, owner.hardwareId) : api.libraryServers(owner.id));
        const listing = notify ? response?.data?.servers : response?.data;
        if (!current(owner) || owner.request !== request) return;

        if (!response?.success || !Array.isArray(listing)) {
            owner.servers = [];
            owner.refreshing = false;
            resetView(owner, owner.relay ? unavailable : 'Could not load media servers. Try Refresh.');
            return;
        }
        let servers = listing.filter(server => typeof server?.udn === 'string' && server.udn.trim());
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
        const selected = servers.find(server => server.ready && server.udn === owner.navigation?.udn);
        const auto = owner.autoOpen && servers.length === 1 && servers[0].ready ? servers[0] : null;
        Object.assign(owner, { servers, refreshing: false, autoOpen: false, server: selected });
        if (selected) await browse(owner, owner.navigation.stack);
        else if (auto) await selectServer(auto, true);
        else if (!owner.navigation && !owner.relay) navigate(owner, [], true);
        else resetView(owner, owner.relay && (!servers.length || owner.navigation?.udn) ? unavailable : undefined);
    }

    function resetView(owner, error, server) {
        const navigation = owner.navigation;
        const saved = owner.saved?.key === JSON.stringify(navigation) ? owner.saved : null;
        const offline = !owner.identity;
        update(owner, { request: null,
            server: server ?? (offline && navigation?.udn ? { udn: navigation.udn } : null),
            stack: offline ? navigation?.stack || [] : [],
            entries: saved?.entries || [], total: saved?.entries.length || 0,
            cached: Boolean(saved), loaded: null, filter: '', loading: false,
            error: error ?? (owner.reach === 'Offline' && (!owner.relay || navigation?.udn) ? unavailable
                : navigation?.udn ? 'This media server is unavailable.' : '') });
    }

    function restore(navigation) {
        const owner = session;
        if (!owner || !current(owner)) return;
        owner.navigation = navigation;
        owner.message = undefined;
        owner.autoOpen = false;
        if (owner.refreshing) return;

        owner.server = owner.servers.find(server => server.ready && server.udn === navigation?.udn);
        return owner.server ? browse(owner, navigation.stack) : resetView(owner);
    }

    function navigate(owner, stack, replace = false) {
        const navigation = owner.server ? { udn: owner.server.udn, stack } : {};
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
        update(owner, { request, stack, entries, cached: false, loading: true, error: '',
            ...(!append && { total: 0, filter: '' }) });
        const response = dlna ? await api.dlnaCommand(readTarget(getDevice()), {
            action: 'browse', server: owner.server.udn, parent: frame.location || '0',
        }).catch(() => null) : await read(() => api.libraryBrowse(owner.id, {
            account, location: frame.location, type: frame.type,
            ...(append && { start: entries.length + 1 }),
        }));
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
        const page = dlna ? response.data.entries.map(entry => ({ ...entry, artistName: dlnaMetadata(entry) }))
            : response.data.entries;
        const combined = [...entries, ...page];
        update(owner, { loading: false, entries: combined, loaded: { key, entries: combined },
            total: page.length ? Math.max(combined.length, response.data.totalItems || 0) : combined.length });
    }

    function selectServer(server, replace) {
        if (!session?.readIdentity || !current(session) || session.refreshing ||
            !session.servers.includes(server) || !server.ready) return;
        session.server = server;
        return navigate(session, [{ label: server.name || server.udn, location: '', type: '' }], replace);
    }

    function showServers() {
        if (!session || !current(session) || session.refreshing) return;
        session.server = null;
        return navigate(session, []);
    }

    function navTo(index) {
        if (!session?.server || !current(session) || session.refreshing || !session.stack[index]) return;
        return index === session.stack.length - 1 && session.server.ready ? browse(session, session.stack)
            : navigate(session, session.stack.slice(0, index + 1));
    }

    function openFolder(entry) {
        if (!session?.server?.ready || !current(session) || session.refreshing || session.cached || !session.entries.includes(entry) ||
            !entry.isDir || !hasLocation(entry)) return;
        return navigate(session, [...session.stack, { label: entry.name, location: entry.location, type: entry.type }]);
    }

    function loadMore() {
        if (!session?.server?.ready || !current(session) || session.loading || session.refreshing ||
            session.entries.length >= session.total) return;
        return browse(session, session.stack, true);
    }

    async function play(entry, transportBusy) {
        const owner = session;
        const device = getDevice();
        if (operation || !owner?.identity || !owner.server?.ready || !current(owner) || owner.refreshing || owner.loading ||
            !owner.entries.includes(entry) || entry.isDir || !entry.playable || !hasLocation(entry) ||
            libraryPlaybackReason(device) || transportBusy()) return;

        const { target, transport } = device;
        const generation = dlna?.state()?.generation;
        const request = owner.request;
        const navigation = owner.navigation;
        const sameView = () => current(owner) && owner.navigation === navigation;
        const sameSpeaker = () => sameView() && !libraryPlaybackReason(getDevice());
        const canDispatch = () => sameSpeaker() && owner.request === request && !transportBusy();
        const item = { account: owner.server.udn + '/0', location: entry.location,
            type: entry.type || 'track', name: entry.name };
        if (entry.container && item.type === 'track') item.container = entry.container;
        if (entry.sourceAccount && entry.sourceAccount !== item.account) return;

        operation = true;
        let timer;
        try {
            update(owner, { message: 'Checking speaker…' });
            if (!await read(() => verifyTransport(device.id, transport)) || !canDispatch()) {
                if (sameView()) update(owner, { message: 'Playback cancelled. Target or folder could not be verified.' });
                return;
            }
            if (dlna) {
                const ok = await dlna.run(target, { action: 'select', generation,
                    server: owner.server.udn, parent: owner.stack.at(-1).location || '0', item: entry.location });
                if (sameView()) update(owner, { message: ok ? '' : 'Wiedergabe nicht bestätigt. Bitte erneut versuchen.' });
                return;
            }
            const revision = getDevice().target.status.nowPlayingRevision;
            update(owner, { message: 'Starting playback…' });
            timer = setTimeout(() => {
                if (sameView()) update(owner, { message: 'Waiting for the playback request to finish…' });
            }, timeout);
            try {
                await api.libraryPlayChecked(target.id, item);
            } catch (error) {
                if (error?.definitive) {
                    if (sameView()) update(owner, { message: 'Playback request rejected.' });
                    return;
                }
            } finally {
                clearTimeout(timer);
            }
            if (!sameView()) return;
            const response = sameSpeaker() && await read(() => api.deviceNowPlaying(target.id));
            if (!sameView()) return;
            const confirmed = sameSpeaker() && confirmsPlayback(response, target, revision, item) &&
                response.data.status.nowPlayingRevision >= getDevice().target.status.nowPlayingRevision;
            if (confirmed) acceptReadback(target.id, response.data.status, response.data.info);
            if (sameView()) update(owner, { message: confirmed ? 'Playback confirmed.' : 'Playback unverified.' });
        } finally {
            operation = false;
            onChange();
        }
    }

    return { sync, restore, refresh: () => refresh(true), openServer: server => selectServer(server, false), showServers, navTo, openFolder, loadMore, play,
        setFilter: filter => { if (session) update(session, { filter }); },
        state: () => session, busy: () => operation };
}

// Keep only the server's current display snapshot. No local queue or end timer.
export function createDLNAController(api, onChange) {
    let snapshot, disposed = false, busy = false, message = '';
    function accept(response) {
        const next = response?.data;
        if (disposed || !response?.success || !Number.isSafeInteger(next?.generation) ||
            next.generation < (snapshot?.generation ?? 0)) return false;
        if (next.generation === snapshot?.generation) return true;
        snapshot = next;
        onChange();
        return true;
    }
    async function refresh() {
        try {
            return accept(await api.dlnaStatus());
        } catch {
            return false;
        }
    }
    async function run(target, command) {
        if (disposed || busy || !snapshot || command.generation !== snapshot.generation ||
            (command.action !== 'select' && (target.hardwareId !== snapshot.device ||
                (snapshot.epoch != null && target.status?.epoch !== snapshot.epoch) ||
                (snapshot.state === 'error' && command.action !== 'stop')))) return false;
        busy = true;
        message = '';
        onChange();
        try {
            return accept(await api.dlnaCommand(target, command));
        } catch {
            message = 'Wiedergabe nicht bestätigt.';
            await refresh();
            return false;
        } finally {
            busy = false;
            if (!disposed) onChange();
        }
    }
    return { refresh, run, state: () => snapshot, busy: () => busy, message: () => message || (snapshot?.state === 'error' ? 'Wiedergabe nicht bestätigt.' : ''),
        dispose: () => { disposed = true; } };
}

export function dlnaActions(view) {
    if (view.state === 'error') return { stop: { action: 'stop' } };
    return {
        previous: { action: 'previous' }, next: { action: 'next' }, stop: { action: 'stop' },
        toggle: { action: view.state === 'playing' ? 'pause' : 'play' },
        shuffle: { action: 'shuffle', label: view.shuffle ? 'ShuffleOn' : 'ShuffleOff' },
        repeat: { action: 'repeat', label: ['RepeatOff', 'RepeatAll', 'RepeatOne'][view.repeat] },
    };
}

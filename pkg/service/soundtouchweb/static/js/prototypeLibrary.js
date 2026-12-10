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

export function libraryMetadata(entry) {
    return [entry.isDir ? 'Folder' : entry.type || 'Media', entry.artist, entry.album]
        .filter(Boolean).join(' · ');
}

export function filterLibraryEntries(entries, query) {
    const term = query.trim().toLowerCase();
    return entries.filter(entry => [entry.name, libraryMetadata(entry)]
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
    return response?.success === true && info?.device_id === target.hardwareId &&
        status?.epoch === target.status.epoch && Number.isSafeInteger(status.revision) &&
        (status.connectivity === 'online' || (!status.connectivity && status.isConnected === true)) &&
        Number.isSafeInteger(status.nowPlayingRevision) && status.nowPlayingRevision > revision &&
        (!now?.DeviceID || now.DeviceID === target.hardwareId) && now?.PlayStatus === 'PLAY_STATE' &&
        now.Source === 'STORED_MUSIC' && (!content?.Source || content.Source === now.Source) &&
        (content?.SourceAccount || now.SourceAccount) === item.account &&
        (content?.Location || now.StationLocation) === item.location;
}

export function createPrototypeLibrary({ api, getDevice, verifyTransport, acceptReadback, onChange }) {
    let session;
    let operation = false;
    const current = owner => {
        const device = getDevice();
        return session === owner && device?.id === owner.cardId && device.target?.identity === owner.identity;
    };
    const update = (owner, fields) => {
        Object.assign(owner, fields);
        onChange();
    };

    function sync(device) {
        const identity = device?.target?.identity;
        if (session?.cardId === device?.id && session?.identity === identity) return;
        session = device && { cardId: device.id, identity, id: device.target?.id,
            servers: [], stack: [], entries: [], total: 0, filter: '', autoOpen: true };
        if (identity) refresh();
    }

    async function refresh() {
        const owner = session;
        if (!owner?.identity || !current(owner) || owner.refreshing) return;
        const request = {};
        update(owner, { request, refreshing: true, loading: false, error: '', entries: [], total: 0 });
        const response = await read(() => api.libraryServers(owner.id));
        if (!current(owner) || owner.request !== request) return;

        if (!response?.success || !Array.isArray(response.data)) {
            update(owner, { refreshing: false, servers: [], server: null, stack: [], filter: '',
                error: 'Could not load media servers. Try Refresh.' });
            return;
        }
        const servers = response.data.filter(server => typeof server?.udn === 'string' && server.udn.trim());
        const selected = servers.find(server => server.ready && server.udn === owner.server?.udn);
        const auto = owner.autoOpen && servers.length === 1 && servers[0].ready ? servers[0] : null;
        Object.assign(owner, { servers, refreshing: false, autoOpen: false, server: selected });
        if (selected) await browse(owner, owner.stack);
        else if (auto) await openServer(auto);
        else update(owner, { server: null, stack: [], filter: '' });
    }

    async function browse(owner, stack, append = false) {
        const request = {};
        const frame = stack.at(-1);
        const entries = append ? owner.entries : [];
        const account = owner.server.udn + '/0';
        update(owner, { request, stack, entries, loading: true, error: '',
            ...(!append && { total: 0, filter: '' }) });
        const response = await read(() => api.libraryBrowse(owner.id, {
            account, location: frame.location, type: frame.type,
            ...(append && { start: entries.length + 1 }),
        }));
        if (!current(owner) || owner.request !== request) return;
        if (!response?.success || !Array.isArray(response.data?.entries)) {
            update(owner, { loading: false, error: append
                ? 'Could not load more items. Try again.' : 'Could not open this folder. Try Reload folder.' });
            return;
        }
        const page = response.data.entries;
        const combined = [...entries, ...page];
        update(owner, { loading: false, entries: combined,
            total: page.length ? Math.max(combined.length, response.data.totalItems || 0) : combined.length });
    }

    function openServer(server) {
        if (!session?.identity || !current(session) || session.refreshing ||
            !session.servers.includes(server) || !server.ready) return;
        session.server = server;
        return browse(session, [{ label: server.name || server.udn, location: '', type: '' }]);
    }

    function showServers() {
        if (!session?.identity || !current(session) || session.refreshing) return;
        update(session, { request: null, server: null, stack: [], entries: [], total: 0,
            filter: '', error: '', loading: false });
    }

    function navTo(index) {
        if (!session?.server || !current(session) || session.refreshing || !session.stack[index]) return;
        return browse(session, session.stack.slice(0, index + 1));
    }

    function openFolder(entry) {
        if (!session?.server || !current(session) || session.refreshing || !session.entries.includes(entry) ||
            !entry.isDir || !hasLocation(entry)) return;
        return browse(session, [...session.stack, { label: entry.name, location: entry.location, type: entry.type }]);
    }

    function loadMore() {
        if (!session?.server || !current(session) || session.loading || session.refreshing ||
            session.entries.length >= session.total) return;
        return browse(session, session.stack, true);
    }

    async function play(entry, transportBusy) {
        const owner = session;
        const device = getDevice();
        if (operation || !owner?.server || !current(owner) || owner.refreshing || owner.loading ||
            !owner.entries.includes(entry) || entry.isDir || !entry.playable || !hasLocation(entry) ||
            libraryPlaybackReason(device) || transportBusy()) return;

        const { target, transport } = device;
        const request = owner.request;
        const sameSpeaker = () => current(owner) && !libraryPlaybackReason(getDevice());
        const canDispatch = () => sameSpeaker() && owner.request === request && !transportBusy();
        const item = { account: owner.server.udn + '/0', location: entry.location,
            type: entry.type || 'track', name: entry.name };
        if (entry.sourceAccount && entry.sourceAccount !== item.account) return;

        operation = true;
        let timer;
        try {
            update(owner, { message: 'Checking speaker…' });
            if (!await read(() => verifyTransport(device.id, transport)) || !canDispatch()) {
                if (current(owner)) update(owner, { message: 'Playback cancelled. Target or folder could not be verified.' });
                return;
            }
            const revision = getDevice().target.status.nowPlayingRevision;
            update(owner, { message: 'Starting playback…' });
            timer = setTimeout(() => {
                if (current(owner)) update(owner, { message: 'Waiting for the playback request to finish…' });
            }, timeout);
            try {
                await api.libraryPlayChecked(target.id, item);
            } catch (error) {
                if (error?.definitive) {
                    if (current(owner)) update(owner, { message: 'Playback request rejected.' });
                    return;
                }
            } finally {
                clearTimeout(timer);
            }
            if (!current(owner)) return;
            const response = sameSpeaker() && await read(() => api.deviceNowPlaying(target.id));
            if (!current(owner)) return;
            const confirmed = sameSpeaker() && confirmsPlayback(response, target, revision, item) &&
                response.data.status.nowPlayingRevision >= getDevice().target.status.nowPlayingRevision;
            if (confirmed) acceptReadback(target.id, response.data.status, response.data.info);
            if (current(owner)) update(owner, { message: confirmed ? 'Playback confirmed.' : 'Playback unverified.' });
        } finally {
            operation = false;
            onChange();
        }
    }

    return { sync, refresh, openServer, showServers, navTo, openFolder, loadMore, play,
        setFilter: filter => { if (session) update(session, { filter }); },
        state: () => session, busy: () => operation };
}

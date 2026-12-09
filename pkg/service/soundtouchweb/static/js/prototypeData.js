export const sources = [
    { id: 'library', type: 'STORED_MUSIC', name: 'Music library' },
    { id: 'radio', type: 'RADIO_BROWSER', name: 'Internet radio' },
    { id: 'bluetooth', type: 'BLUETOOTH', name: 'Bluetooth' },
];

const devicesURL = '/api/control/devices';

async function readData(fetchData, url) {
    const response = await fetchData(url, {
        method: 'GET',
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error('Request failed');
    const body = await response.json();
    if (body?.success !== true || !body.data ||
        typeof body.data !== 'object' || Array.isArray(body.data)) {
        throw new Error('Invalid device response');
    }
    return body.data;
}

function text(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function reachability(status) {
    switch (status?.connectivity) {
        case 'online': return 'Online';
        case 'offline': return 'Offline';
        case 'stale': return 'Status unconfirmed';
        default:
            if (status?.isConnected === true) return 'Online';
            if (status?.isConnected === false) return 'Offline';
            return 'Status unavailable';
    }
}

function playback(status) {
    const now = status?.nowPlaying;
    const source = text(now?.Source) || text(now?.ContentItem?.Source);
    if (source === 'STANDBY' || now?.PlayStatus === 'STANDBY') {
        return { title: 'Standby' };
    }
    if (now?.PlayStatus === 'STOP_STATE') return { title: 'No track' };
    const title = text(now?.Track) || text(now?.StationName) || text(now?.ContentItem?.ItemName);
    const subtitle = [text(now?.Artist), text(now?.Album)].filter(Boolean).join(' · ');
    return {
        title: title || (source ? 'Track information unavailable' : 'No track information'),
        subtitle,
        source,
    };
}

function withoutPlayback(reach) {
    return { title: reach === 'Offline' ? 'Device is offline' : 'Playback unavailable' };
}

async function refreshPlayback(fetchData, controlId, device, previous) {
    try {
        const { status } = await readData(fetchData, `${devicesURL}/${encodeURIComponent(controlId)}/now-playing`);
        const reach = reachability(status);
        // The endpoint may return a successful envelope with cached metadata
        // after a failed speaker poll. A current epoch must advance its revision.
        const unchanged = Number.isSafeInteger(previous.nowPlayingRevision) &&
            previous.epoch === status?.epoch &&
            !(status.nowPlayingRevision > previous.nowPlayingRevision);
        if (reach !== 'Online') return { ...device, reach, playback: withoutPlayback(reach) };
        if (unchanged || status.httpReachable === false) {
            return { ...device, reach, playback: { title: 'Playback could not be refreshed' } };
        }
        return { ...device, reach, playback: playback(status) };
    } catch {
        return { ...device, playback: { title: 'Playback request failed' } };
    }
}

export async function loadDevices(fetchData = fetch, showDevices = () => {}) {
    const inventory = await readData(fetchData, devicesURL);
    const entries = Object.entries(inventory).map(([controlId, view]) => {
        const status = view?.status;
        const reach = reachability(status);
        return {
            controlId,
            status,
            device: {
                id: encodeURIComponent(controlId),
                name: text(view?.info?.name) || controlId,
                reach,
                playback: reach === 'Online' ? { title: 'Loading playback…' } : withoutPlayback(reach),
            },
        };
    });
    showDevices(entries.map(({ device }) => device));
    await Promise.all(entries.map(async ({ controlId, status, device }, index) => {
        if (device.reach !== 'Online') return;
        entries[index].device = await refreshPlayback(fetchData, controlId, device, status);
        showDevices(entries.map(entry => entry.device));
    }));
}

// Navigation fixtures for the original, out-of-scope prototypeNavigation test.
export const devices = [
    { id: 'soundtouch-10', name: 'SoundTouch 10' },
    { id: 'wireless-link', name: 'SoundTouch Wireless Link' },
];

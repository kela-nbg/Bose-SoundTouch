export const overviewPath = '#/';

export function devicePath(deviceId) {
    return `#/devices/${deviceId}`;
}

export function sourcePath(deviceId, sourceId) {
    return `${devicePath(deviceId)}/sources/${sourceId}`;
}

export function resolveRoute(hash, devices, sources) {
    const match = /^#\/devices\/([^/]+)(?:\/sources\/([^/]+))?$/.exec(hash);
    const device = match && devices.find(({ id }) => id === match[1]);
    if (!device) return { level: 0 };

    const source = sources.find(({ id }) => id === match[2]);
    if (!source) return { level: 1, device, back: overviewPath };

    return { level: 2, device, source, back: devicePath(device.id) };
}

export function libraryDeviceId(hash, devices, sources) {
    const route = resolveRoute(hash, devices, sources);
    return route.source?.id === 'library' ? route.device.id : null;
}

export function libraryHistoryEntry(state, deviceId) {
    const entry = state?.atLibrary;
    if (!deviceId || entry?.deviceId !== deviceId || typeof entry.key !== 'string') return null;
    const navigation = entry.navigation;
    if (navigation?.udn && (!Array.isArray(navigation.stack) || !navigation.stack.length ||
        navigation.stack.some(frame => typeof frame?.location !== 'string'))) return null;
    return entry;
}

export function createLibraryHistory(history, pageKey) {
    let activeHash;
    let activeEntry;
    let nextEntry = 0;
    const positions = new Map();

    function write(deviceId, navigation, replace) {
        const key = replace && activeEntry ? activeEntry.key : pageKey + '-' + ++nextEntry;
        activeEntry = { key, deviceId, navigation };
        history[replace ? 'replaceState' : 'pushState']({ ...history.state, atLibrary: activeEntry }, '');
    }

    function enter(hash, deviceId, force) {
        const entry = libraryHistoryEntry(history.state, deviceId);
        const sameHash = activeHash === hash;
        if (!force && sameHash && entry?.key === activeEntry?.key) return null;
        activeHash = hash;
        activeEntry = entry;
        if (deviceId && !entry) write(deviceId, undefined, true);
        return { entry, sameHash, scroll: positions.get(entry?.key) ?? 0 };
    }

    function recordScroll(y) {
        if (activeEntry && history.state?.atLibrary?.key === activeEntry.key) {
            positions.set(activeEntry.key, y);
        }
    }

    return { enter, write, recordScroll };
}

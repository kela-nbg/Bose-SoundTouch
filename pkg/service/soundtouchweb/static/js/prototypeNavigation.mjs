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

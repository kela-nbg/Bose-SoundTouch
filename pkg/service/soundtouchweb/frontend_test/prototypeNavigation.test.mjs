import assert from 'node:assert/strict';
import test from 'node:test';
import { devices, sources } from '../static/js/prototypeData.js';
import { devicePath, overviewPath, resolveRoute, sourcePath } from '../static/js/prototypeNavigation.mjs';

const route = hash => resolveRoute(hash, devices, sources);

test('the overview contains exactly the two named test devices', () => {
    assert.deepEqual(devices.map(device => device.name), ['SoundTouch 10', 'SoundTouch Wireless Link']);
    assert.deepEqual(route(''), { level: 0 });
    assert.deepEqual(route(overviewPath), { level: 0 });
});

for (const device of devices) {
    test(`all source routes retain the detail context for ${device.name}`, () => {
        for (const source of sources) {
            const page = route(sourcePath(device.id, source.id));
            assert.deepEqual(page, { level: 2, device, source, back: devicePath(device.id) });

            const detail = route(page.back);
            assert.deepEqual(detail, { level: 1, device, back: overviewPath });
            assert.deepEqual(route(detail.back), { level: 0 });
        }
    });
}

test('invalid device and source routes fall back to the nearest valid page', () => {
    assert.deepEqual(route('#/devices/missing/sources/radio'), { level: 0 });
    assert.deepEqual(route('#/devices/%'), { level: 0 });
    assert.deepEqual(route(sourcePath(devices[0].id, 'missing')), route(devicePath(devices[0].id)));
});

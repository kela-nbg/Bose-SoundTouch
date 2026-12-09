export const devices = [
    {
        id: 'soundtouch-10',
        name: 'SoundTouch 10',
        reachable: true,
        title: 'Blue Hour',
        subtitle: 'North Pier Quartet',
        artwork: 'test-cover.svg',
        source: 'STORED_MUSIC',
    },
    {
        id: 'wireless-link',
        name: 'SoundTouch Wireless Link',
        reachable: false,
        title: 'Harbour FM',
        subtitle: 'Last played · Evening Sessions',
        artwork: 'test-station.svg',
        source: 'RADIO_BROWSER',
    },
];

export const sources = [
    { id: 'library', type: 'STORED_MUSIC', name: 'Music library' },
    { id: 'radio', type: 'RADIO_BROWSER', name: 'Internet radio' },
    { id: 'bluetooth', type: 'BLUETOOTH', name: 'Bluetooth' },
];

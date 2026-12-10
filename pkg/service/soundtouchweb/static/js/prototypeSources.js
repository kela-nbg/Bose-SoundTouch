import { checkedStatus, sourceItems, timedRead } from './prototypeContent.js';

export const dedicatedSources = [
    { id: 'bluetooth', type: 'BLUETOOTH', name: 'Bluetooth' },
    { id: 'spotify', type: 'SPOTIFY', name: 'Spotify' },
    { id: 'aux', type: 'AUX', name: 'AUX' },
];

const bluetoothConnections = new Map([
    ['CONNECTED', 'Connected'], ['DISCONNECTED', 'Disconnected'], ['DISCOVERABLE', 'Pairing mode'],
]);

function activeSource(now) {
    const source = now?.Source;
    return typeof source === 'string' && /^[A-Z][A-Z0-9_]*$/.test(source) &&
        source !== 'INVALID_SOURCE' && !source.endsWith('_ERROR') &&
        (!now.ContentItem?.Source || now.ContentItem.Source === source) ? source : undefined;
}

export function sourceView(status, type) {
    const items = sourceItems(status);
    const matches = items?.filter(item => item.Source === type);
    const item = matches?.length === 1 ? matches[0] : undefined;
    const availability = !items ? 'Unknown' : !matches.length || item?.Status === 'UNAVAILABLE' ? 'Unavailable'
        : item?.Status === 'READY' ? 'Ready' : 'Unknown';
    const now = status?.nowPlaying;
    const source = activeSource(now);
    const active = source ? source === type : null;
    const connection = type === 'BLUETOOTH' && active ? bluetoothConnections.get(now.ConnectionStatusInfo?.Status) : undefined;
    return { availability, active, connection: connection || 'Unknown', account: item?.SourceAccount ?? '' };
}

export function createPrototypeSources({ api, getRoute, verifyTransport, acceptReadback, resync, onChange }) {
    let context;
    let session;
    let operation;

    function sync(next) {
        context = next;
        const key = next && JSON.stringify([next.route, next.target?.identity, next.transport?.identity,
            next.transport?.group]);
        if (session?.key !== key) session = { key };
    }

    function state() {
        const { type, status, target, transport } = context || {};
        const view = sourceView(status, type);
        const reason = view.availability !== 'Ready' ? 'A ready source entry is required.' :
            !target || !Number.isSafeInteger(target.status.nowPlayingRevision) ? 'Live playback verification is unavailable.' :
            transport?.group || transport?.identity !== target.identity ||
                transport?.cardId !== context.cardId ? 'A verified standalone speaker is required.' : '';
        return { ...view, reason, busy: Boolean(operation), message: session?.message };
    }

    async function run(action, expectedRoute) {
        const { route, cardId, type, target, transport } = context || {};
        const view = state();
        const previousSource = activeSource(context?.status?.nowPlaying);
        const owner = session;
        const current = () => session === owner && getRoute()?.route === route;
        const notify = message => {
            if (current()) owner.message = message;
        };
        const eligible = () => {
            const latest = state();
            return current() && !latest.reason && latest.account === view.account &&
                activeSource(context.status?.nowPlaying) === previousSource &&
                (action === 'activate' ? latest.active === false : latest.connection !== 'Pairing mode');
        };
        const pairing = action === 'pair';
        const supported = pairing ? type === 'BLUETOOTH' :
            action === 'activate' && (type === 'BLUETOOTH' || type === 'AUX');
        if (route !== expectedRoute || operation || !supported || !eligible()) return;

        operation = owner;
        notify('Checking source and speaker…');
        onChange();
        try {
            if (pairing) {
                const settings = await timedRead(() => api.settings(target.id));
                if (!eligible()) return;
                if (settings?.success !== true || settings.data?.targetIdentity !== target.hardwareId ||
                    settings.data?.support?.bluetoothPair !== true) {
                    notify('Bluetooth pairing support could not be verified.');
                    return;
                }
            }
            if (!eligible() || !await verifyTransport(cardId, transport) || !eligible()) {
                notify('Source action cancelled. Standalone status or source availability changed.');
                return;
            }

            const revision = context.target.status.nowPlayingRevision;
            let rejected = false;
            try {
                const response = pairing ? await api.bluetoothPair(target.id, target.hardwareId)
                    : await api.selectSource(target.id, type, view.account);
                rejected = response?.success === false && response.outcome !== 'unverified';
            } catch (error) {
                rejected = error?.definitive === true;
            }

            if (!current()) return;
            const response = await timedRead(() => api.deviceNowPlaying(target.id));
            if (!current()) return;
            const status = checkedStatus(response, target);
            if (status && Number.isSafeInteger(status.nowPlayingRevision) &&
                status.nowPlayingRevision >= context.target.status.nowPlayingRevision &&
                status.revision >= context.target.status.revision &&
                activeSource(status.nowPlaying)) {
                acceptReadback(target.id, status, response.data.info);
            } else {
                resync();
            }
            if (!current()) return;
            const latest = context.target.status;
            const now = latest.nowPlaying;
            const reportedAccount = now?.ContentItem?.SourceAccount || now?.SourceAccount || '';
            const observed = activeSource(now) === type && (pairing
                ? now.ConnectionStatusInfo?.Status === 'DISCOVERABLE'
                : reportedAccount === view.account ||
                    [reportedAccount, view.account].every(value => !value || value === type));
            notify(rejected ? 'Source request rejected.' : observed && latest.nowPlayingRevision > revision
                ? pairing ? 'Bluetooth pairing mode confirmed.' : 'Source activation confirmed.'
                : 'Source change unverified.');
        } finally {
            operation = null;
            onChange();
        }
    }

    return { sync, state, run };
}

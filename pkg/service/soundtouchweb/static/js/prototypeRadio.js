import { sourcePath } from './prototypeNavigation.mjs';
import { saveRadioPreset } from './prototypeContent.js';

export const radioProviders = {
    tunein: { name: 'TuneIn', route: 'radio', source: 'TUNEIN', search: 'tuneInSearch', play: 'tuneInPlayChecked' },
    radiobrowser: { name: 'Radio Browser', route: 'radio-browser', source: 'RADIO_BROWSER', search: 'radioBrowserSearch', play: 'radioBrowserPlayChecked' },
};

export const internetRadioName = 'Internetradio';

export function radioProviderLinks(device, items) {
    return Object.values(radioProviders).map(provider => ({
        provider,
        href: sourcePath(device.id, provider.route),
        available: radioSourceReady(device.target, provider),
        active: items?.some(item => item.type === provider.source && item.active) ?? false,
    }));
}

export function internetRadioSource(device, items) {
    const providers = radioProviderLinks(device, items);
    const preferred = providers.find(link => link.active && link.available) ||
        providers.find(link => link.available) || providers[0];
    return {
        name: internetRadioName,
        href: preferred.href,
        active: providers.some(link => link.active),
        otherItems: items?.filter(item => providers.every(({ provider }) => provider.source !== item.type)),
    };
}

export function radioContent(provider, item) {
    const link = item?._links?.bmx_playback;
    if (typeof link?.href !== 'string' || !link.href.trim()) return null;
    const type = provider === radioProviders.radiobrowser ? 'stationurl' : link.type || 'stationurl';
    if (!['stationurl', 'tracklisturl'].includes(type)) return null;
    return { location: link.href, type, name: item.name, containerArt: item.imageUrl };
}

export function radioActionReason(device, provider) {
    const { target, transport } = device || {};
    if (!target) return 'This action requires an online, identified speaker.';
    if (transport?.group) return 'This action is unavailable while grouped.';
    if (!transport || transport.identity !== target.identity || transport.cardId !== device.id) {
        return 'Standalone status could not be verified.';
    }
    if (!radioSourceReady(target, provider)) {
        return provider.name + ' availability on this speaker could not be verified.';
    }
    return '';
}

function radioSourceReady(target, provider) {
    if (!target) return false;
    const { sources, sourcesStale } = target.status;
    if (sourcesStale || (sources?.DeviceID && sources.DeviceID !== target.hardwareId) ||
        !Array.isArray(sources?.SourceItem)) return false;
    const matching = sources.SourceItem.filter(item =>
        item?.Source === provider.source && (!item.SourceAccount || item.SourceAccount === provider.source));
    return matching.length === 1 && matching[0].Status === 'READY';
}

function pathFor(item) {
    const href = item?._links?.bmx_navigate?.href;
    return typeof href === 'string'
        ? /^\/v1\/navigate\/((?:(?:sub\/\d+|profiles)\/)?[\w-]+)$/.exec(href)?.[1] : undefined;
}

function sectionsFor(response, tuneIn) {
    const sections = response?.data?.bmx_sections;
    if (response?.success !== true || (sections !== null && !Array.isArray(sections))) return null;
    return (sections || []).map(section => {
        const next = section?._links?.bmx_next?.href;
        return {
            name: section?.name,
            items: Array.isArray(section?.items) ? section.items.filter(item => item && typeof item.name === 'string') : [],
            cursor: tuneIn && typeof next === 'string' && next.startsWith('/v1/search/next?')
                ? new URLSearchParams(next.split('?')[1]).get('cursor') : null,
        };
    });
}

async function timedRead(read) {
    const abort = new AbortController();
    let timer;
    try {
        return await Promise.race([read(abort.signal), new Promise(resolve => {
            timer = setTimeout(() => { abort.abort(); resolve(null); }, 5000);
        })]);
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

export function createPrototypeRadio({ api, getContext, verifyTransport, acceptReadback, onChange,
    verifyIsolation, getPresets, readbackDelays = [0, 1000, 3000] }) {
    let session;
    let operation = false;
    const keyOf = ({ device, provider } = {}) => device && JSON.stringify([device.id, provider, device.target?.identity]);
    const current = owner => owner && session === owner && owner.key === keyOf(getContext() || {});
    const update = (owner, values) => {
        if (!current(owner)) return;
        Object.assign(owner, values);
        onChange();
    };

    function sync() {
        const context = getContext();
        const key = keyOf(context || {});
        if (key === session?.key) return;
        session = key && { key, provider: radioProviders[context.provider], sections: [], stack: [], query: '' };
    }

    async function load(request, stack, section) {
        const owner = session;
        if (!current(owner)) return;
        const token = owner.request = {};
        update(owner, { loading: true, error: '', ...(section ? {} : { sections: [], stack, message: '', assignment: null }) });
        const response = await timedRead(request);
        if (!current(owner) || token !== owner.request) return;
        const sections = sectionsFor(response, owner.provider === radioProviders.tunein);
        update(owner, {
            loading: false,
            error: sections ? '' : owner.provider.name + ' could not load results. Try again.',
            sections: !sections ? owner.sections : section
                ? owner.sections.map(row => row === section
                    ? { ...row, items: [...row.items, ...sections.flatMap(next => next.items)], cursor: sections[0]?.cursor }
                    : row)
                : sections,
        });
    }

    function browse(stack = [{ label: 'TuneIn' }]) {
        if (session?.provider !== radioProviders.tunein) return;
        const frame = stack.at(-1);
        return load(() => frame.query ? api.tuneInSearch(frame.query) : api.tuneInBrowse(frame.path), stack);
    }

    function search(query) {
        const q = query.trim();
        if (!q || !session) return;
        const provider = session.provider;
        const frame = { query: q, label: q };
        return provider === radioProviders.tunein ? browse([{ label: provider.name }, frame])
            : load(() => api[provider.search](q), [frame]);
    }

    function contains(owner, item) {
        return current(owner) && !owner.loading && owner.sections.some(section => section.items.includes(item));
    }

    async function play(item, transportBusy) {
        const owner = session;
        if (!contains(owner, item) || operation || transportBusy()) return;
        const { device } = getContext();
        const { target, transport } = device;
        const provider = owner.provider;
        const content = radioContent(provider, item);
        const reason = () => radioActionReason(getContext()?.device, provider);
        const sameSpeaker = () => current(owner) && !reason();
        const canPlay = () => sameSpeaker() && contains(owner, item) && !transportBusy();
        if (!content || reason() || !Number.isSafeInteger(target.status.nowPlayingRevision)) return;

        operation = true;
        try {
            update(owner, { message: 'Checking speaker…' });
            if (!await timedRead(() => verifyTransport(device.id, transport)) || !canPlay()) {
                update(owner, { message: 'Playback cancelled. Speaker or result changed.' });
                return;
            }
            const revision = getContext().device.target.status.nowPlayingRevision;
            if (!Number.isSafeInteger(revision)) {
                update(owner, { message: 'Playback verification is unavailable.' });
                return;
            }
            update(owner, { message: 'Starting playback…' });
            const timer = setTimeout(() => update(owner, { message: 'Waiting for the playback request to finish…' }), 5000);
            try {
                await api[provider.play](target.id, content);
            } catch (error) {
                if (error?.definitive) {
                    update(owner, { message: 'Playback request rejected.' });
                    return;
                }
            } finally {
                clearTimeout(timer);
            }
            for (const delay of readbackDelays) {
                if (delay) await new Promise(resolve => setTimeout(resolve, delay));
                if (!sameSpeaker()) break;
                const response = await timedRead(() => api.deviceNowPlaying(target.id));
                if (!sameSpeaker()) break;
                const { info, status } = response?.data || {};
                if (response?.success === true && info?.device_id === target.hardwareId &&
                    status?.epoch === target.status.epoch && Number.isSafeInteger(status.revision) &&
                    (status.connectivity === 'online' || (!status.connectivity && status.isConnected === true)) &&
                    (!status.nowPlaying?.DeviceID || status.nowPlaying.DeviceID === target.hardwareId) &&
                    Number.isSafeInteger(status.nowPlayingRevision) && status.nowPlayingRevision > revision &&
                    status.nowPlayingRevision >= getContext().device.target.status.nowPlayingRevision &&
                    status.nowPlaying?.Source === provider.source && status.nowPlaying.PlayStatus === 'PLAY_STATE' &&
                    (!status.nowPlaying.ContentItem?.Source || status.nowPlaying.ContentItem.Source === provider.source) &&
                    (status.nowPlaying.ContentItem?.Location || status.nowPlaying.StationLocation) === content.location) {
                    acceptReadback(target.id, status, info);
                    update(owner, { message: 'Playback confirmed.' });
                    return;
                }
            }
            update(owner, { message: 'Playback unverified.' });
        } finally {
            operation = false;
            onChange();
        }
    }

    async function choosePreset(item) {
        const owner = session;
        if (!contains(owner, item) || operation || radioActionReason(getContext().device, owner.provider)) return;
        const content = radioContent(owner.provider, item);
        if (!content) return;
        const identity = getPresets?.()?.presetIdentity;
        const assignment = { item, content, checking: Boolean(identity) };
        update(owner, { assignment, message: '' });
        const isolated = identity && await timedRead(signal => verifyIsolation(identity, signal));
        if (owner.assignment === assignment) update(owner, { assignment: { ...assignment, checking: false, isolated } });
    }

    function chooseSlot(id) {
        const owner = session;
        const assignment = owner?.assignment;
        const presets = getPresets?.();
        if (!assignment?.isolated || operation || !presets?.bankReady || !current(owner) ||
            radioActionReason(getContext().device, owner.provider)) return;
        const slot = presets.slots.find(entry => entry.id === id);
        if (slot) update(owner, { assignment: { ...assignment, slot } });
    }

    async function confirmPreset(transportBusy) {
        const owner = session;
        const assignment = owner?.assignment;
        if (!assignment?.isolated || !assignment.slot || !contains(owner, assignment.item) || operation || transportBusy()) return;
        const { device } = getContext();
        const { transport, target } = device;
        const isCurrent = () => current(owner) && owner.assignment === assignment &&
            contains(owner, assignment.item) && !radioActionReason(getContext().device, owner.provider) &&
            getPresets?.()?.bankReady && !transportBusy();
        if (!isCurrent()) return;
        operation = true;
        update(owner, { message: 'Checking speaker and preset…' });
        try {
            const { name, ...content } = assignment.content;
            const result = await saveRadioPreset({
                api, target, transport, cardId: device.id, slot: assignment.slot.id,
                content: { ...content, itemName: name, source: owner.provider.source },
                expected: assignment.slot.item ?? null, isCurrent, verifyTransport, verifyIsolation, acceptReadback,
                getSlot: id => getPresets()?.slots.find(slot => slot.id === id),
            });
            update(owner, {
                assignment: null,
                message: 'Preset confirmed.' + (result.notice ? ' ' + result.notice : ''),
            });
        } catch (error) {
            update(owner, { assignment: null, message: error.message || 'Preset change unverified.' });
        } finally {
            operation = false;
            onChange();
        }
    }

    return {
        sync, dispose: () => { session = undefined; }, search, browse, play, pathFor, choosePreset, chooseSlot, confirmPreset,
        cancelPreset: () => { if (!operation) update(session, { assignment: null }); },
        navTo: index => browse(session.stack.slice(0, index + 1)),
        open: item => {
            const path = pathFor(item);
            if (path && contains(session, item)) return browse([...session.stack, { label: item.name, path }]);
        },
        loadMore: section => {
            if (session?.provider === radioProviders.tunein && !session.loading && section.cursor &&
                session.sections.includes(section)) return load(() => api.tuneInSearchNext(section.cursor), session.stack, section);
        },
        setQuery: query => update(session, { query }),
        state: () => session,
        busy: () => operation,
    };
}

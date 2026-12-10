import { h, render } from 'preact';
import htm from 'htm';
import { api } from './api.js';
import { PrototypeRadioBrowser } from './components/TuneInBrowser.js';
import { verifyPresetIsolation } from './prototypeContent.js';
import {
    createPrototypeRadio, internetRadioName, internetRadioSource, radioActionReason, radioContent,
    radioProviderLinks, radioProviders,
} from './prototypeRadio.js';
import { DeviceLibrary } from './components/Library.js';
import { createPrototypeLibrary, libraryPlaybackReason } from './prototypeLibrary.js';
import { SourceIcon } from './sourceIcons.js';
import { mergeDevicesSnapshot, mergeStatusUpdate } from './app.js';
import { artworkURL, devices as cards, readPrototypeConfig, sources as baseSources, startPrototypeLiveState } from './prototypeData.js';
import { dedicatedSources } from './prototypeSources.js';
import { sourceLabel } from './sourceLabels.js';
import {
    createLibraryHistory, devicePath, libraryDeviceId, libraryHistoryEntry, resolveRoute, sourcePath,
} from './prototypeNavigation.mjs';

import {
    confirmedVolume, createPrototypeVolume, muteAction, transportActions, usePrototypeTransport,
} from './prototypeControls.js';

const sources = [
    ...baseSources.filter(source => source.id !== 'bluetooth').map(source =>
        source.id === 'radio' ? { ...source, name: internetRadioName } : source),
    ...dedicatedSources,
    { id: 'radio-browser', name: internetRadioName },
];
const html = htm.bind(h);
const root = document.getElementById('app');
let devices = cards.map(card => ({
    ...card, reach: 'Unknown', playback: { title: 'Playback unavailable' },
}));
let inventoryMessage = 'Loading devices…';
let zone = { label: 'Multiroom · Unknown' };
let grouping = { actions: [] };
let detail;
let sourceState;

const playLabels = {
    PLAY_STATE: 'Playing', PAUSE_STATE: 'Paused', STOP_STATE: 'Stopped',
    BUFFERING_STATE: 'Buffering', STANDBY: 'Standby',
};

function Reachability({ device }) {
    return html`<span class="at-status" data-reachable=${device.reach === 'Online'}>
        <span aria-hidden="true">${device.reach === 'Online' ? '●' : '○'}</span>
        ${device.reach}
    </span>`;
}

function Playback({ device: { playback: { title, artist, album, station, artwork, source, playStatus } } }) {
    const sourceName = sources.find(({ type }) => type === source)?.name || sourceLabel(source);
    const status = playLabels[playStatus] || playStatus;

    return html`<div class="at-playing">
        ${artwork && html`<img class="at-artwork" src=${artwork} alt="" referrerpolicy="no-referrer" />`}
        <div>
            <strong>${title}</strong>
            ${artist && html`<div class="at-muted">${artist}</div>`}
            ${album && html`<div class="at-muted">${album}</div>`}
            ${station && station !== title && html`<div class="at-muted">${station}</div>`}
            ${source && source !== 'STANDBY' && html`<div class="at-source">
                <${SourceIcon} source=${source} className="at-icon" />${sourceName}
            </div>`}
            ${status && status !== title && html`<div class="at-muted">${status}</div>`}
        </div>
    </div>`;
}

function Multiroom() {
    return html`<p class="at-context">${zone.label}${zone.leader && ` · Leader ${zone.leader}`}</p>`;
}

function getDevice(id) {
    return devices.find(device => device.id === id);
}

const acceptReadback = (...args) => stopLiveState?.acceptReadback(...args);
const verifyTransport = (...args) => stopLiveState?.verifyTransport(...args);
let volumes;
let library;
let radio;

function radioContext() {
    const route = resolveRoute(location.hash, devices, sources);
    const provider = Object.keys(radioProviders).find(id => radioProviders[id].route === route.source?.id);
    return provider ? { device: route.device, provider } : null;
}

function currentLibraryDevice() {
    return getDevice(libraryDeviceId(location.hash, devices, sources));
}

const controlSymbols = {
    Previous: 'M6 5v14 M18 5l-10 7 10 7Z',
    Play: 'M8 5l11 7-11 7Z',
    Pause: 'M9 5v14 M15 5v14',
    Stop: 'M6 6h12v12H6Z',
    Next: 'M18 5v14 M6 5l10 7-10 7Z',
    Mute: 'M3 9h4l5-4v14l-5-4H3Z M16 9l5 6 M21 9l-5 6',
    Unmute: 'M3 9h4l5-4v14l-5-4H3Z M16 9a4 4 0 0 1 0 6 M19 6a8 8 0 0 1 0 12',
};

function Controls({ device, transports }) {
    const volume = volumes[device.id];
    const state = volume.state();
    const route = device.transport;
    const transport = transports[route?.cardId];
    const leader = getDevice(route?.cardId);
    const controllers = Object.values(transports);
    const busy = sourceState?.busy || library.busy() || radio.busy() || transport?.busy || controllers.some(controller =>
        controller.isGroupBusy() || (route?.group && controller.busy));
    const actions = transportActions(leader?.target);
    actions.mute = muteAction(device.target, route);
    const buttons = [
        ['previous', 'Previous'], ['toggle', actions.toggle?.action === 'pause' ? 'Pause' : 'Play'],
        ['stop', 'Stop'], ['next', 'Next'], ['mute', actions.mute?.action === 'mute-off' ? 'Unmute' : 'Mute'],
    ];
    const volumeId = 'at-volume-' + device.id;

    return html`<div class="at-controls">
        ${route?.group && html`<p class="at-muted">Playback affects all speakers in the zone via ${leader.name}.</p>`}
        <div class="at-transport" role="group" aria-label=${'Playback controls for ' + device.name}
            aria-busy=${Boolean(busy)}>
            ${buttons.map(([name, label]) => html`<button key=${name} type="button"
                aria-label=${label + ' · ' + device.name}
                disabled=${!actions[name] || !transport || busy}
                onClick=${() => {
                    const latest = getDevice(device.id)?.transport;
                    if (sourceState?.busy || library.busy() || radio.busy() || latest?.identity !== route?.identity ||
                        controllers.some(controller => controller.isGroupBusy() || (route?.group && controller.isBusy()))) return;
                    transport?.run(latest, name, actions[name], device.id);
                }}>
                <svg class="at-control-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                    <path d=${controlSymbols[label]} />
                </svg>
            </button>`)}
        </div>
        <p class="at-control-status" role="status">${transport?.text ||
            (!route ? 'Playback controls unavailable' :
                !buttons.some(([name]) => name !== 'mute' && actions[name])
                    ? 'Transport unavailable for current source or playback state' : '')}</p>
        <label class="at-volume" for=${volumeId}>Individual volume · ${device.name}</label>
        <span class="at-volume-value" aria-hidden="true">${state.value === null ? 'Unavailable' : `${state.value}%`}</span>
        <input key=${device.target?.identity || 'unavailable'} id=${volumeId}
            class="at-volume-range" type="range" min="0" max="100" step="1"
            disabled=${!state.enabled} value=${state.value ?? 0}
            aria-valuetext=${state.value === null ? 'Unavailable' : `${state.value}%`}
            onInput=${event => volume.input(event.currentTarget.valueAsNumber)}
            onChange=${event => volume.commit(event.currentTarget.valueAsNumber)}
            onPointerCancel=${() => { volume.cancel(); showRoute(); }} />
        <p class="at-control-status" role="status">${state.message}</p>
        ${state.value !== state.confirmed && html`<p class="at-muted at-volume">
            Confirmed volume · ${state.confirmed}%</p>`}
    </div>`;
}

function Grouping() {
    const { topology, actions, busy, message } = grouping;
    return html`<section class="at-panel at-grouping" aria-label="Multiroom grouping">
        <p role="status">${topology === undefined ? 'Multiroom · Unknown'
            : topology === null ? 'Multiroom · Separate' : 'Multiroom · Grouped'}</p>
        ${actions.length === 2 && html`<p id="at-choose-leader">Choose a leader</p>`}
        <div class="at-group-actions" role="group" aria-label="Grouping actions"
            aria-labelledby=${actions.length === 2 ? 'at-choose-leader' : undefined}
            aria-busy=${Boolean(busy)}>
            ${actions.map(({ leader, key, remove }) => html`<button key=${key} type="button"
                aria-label=${remove ? 'Ungroup devices' : `Group with ${cards[leader].name} as leader`}
                disabled=${radio.busy() || sourceState?.busy}
                onClick=${() => { if (!radio.busy() && !sourceState?.busy) stopLiveState?.runGrouping(key); }}>
                ${remove ? 'Ungroup' : cards[leader].name}
            </button>`)}
        </div>
        <p class="at-control-status" role="status">${message ||
            (topology === null && actions.length === 1
                ? 'Suggested leader is already playing.' : topology === null && !busy && actions.length === 0
                    ? 'Grouping requires a speaker playing a supported source.' : '')}
        </p>
    </section>`;
}

function PhysicalPresets({ presets, assignment, onSlot }) {
    const assigning = Boolean(assignment);
    const heading = assigning ? 'Assign ' + assignment.item.name : 'Physical presets';
    return html`<section class="at-panel">
        <h2>${heading}</h2>
        <div class="at-preset-grid" aria-busy=${Boolean(presets.busy)}>
            ${presets.slots.map(({ id, state, item, active }) => {
                const art = item && artworkURL({ ContentItem: item });
                const title = typeof item?.ItemName === 'string' ? item.ItemName : '';
                const source = typeof item?.Source === 'string' && item.Source ? sourceLabel(item.Source) : '';
                return html`<button key=${id} type="button" class="at-preset"
                    aria-current=${active ? 'true' : undefined}
                    aria-pressed=${assigning ? assignment.slot?.id === id : undefined}
                    disabled=${assigning ? !presets.bankReady || presets.busy :
                        state !== 'Ready' || Boolean(presets.reason) || presets.busy || sourceState?.busy}
                    onClick=${() => assigning ? onSlot(id) : !sourceState?.busy && stopLiveState?.selectPreset(id, item)}>
                    <span class="at-muted">Preset ${id}</span>
                    <span class="at-preset-media" aria-hidden="true">
                        ${art ? html`<img class="at-preset-art" src=${art} alt="" referrerpolicy="no-referrer" />`
                            : source && html`<${SourceIcon} source=${item.Source} className="at-icon" />`}
                    </span>
                    <strong class="at-preset-text" title=${title || undefined}>${title}</strong>
                    <span class="at-preset-text" title=${source || undefined}>${source}</span>
                    <span class="at-preset-text">${state !== 'Ready' && state}</span>
                    <span class="at-preset-active">${active && 'Active'}</span>
                </button>`;
            })}
        </div>
        ${!assigning && presets.reason && html`<p class="at-muted">${presets.reason}</p>`}
        <p class="at-control-status" role="status">${presets.message}</p>
    </section>`;
}

function MusicSources({ device, items }) {
    const { otherItems, ...radioSource } = internetRadioSource(device, items);
    return html`<section class="at-panel">
        <h2>Music sources</h2>
        ${!items ? html`<p class="at-muted">Source availability unknown.</p>` :
            items.length === 0 ? html`<p class="at-muted">No sources reported.</p>` :
                otherItems.filter(item => item.available && item.route?.id === 'library')
                    .map(({ key, type, name, route, active }) => html`
                        <a class="at-row at-source-row" key=${key} href=${sourcePath(device.id, route.id)}>
                            <${SourceIcon} source=${type} className="at-icon" />
                            <span>${name || sourceLabel(type)}</span>
                            ${active && html`<span>Active</span>`}
                            <span aria-hidden="true">→</span>
                        </a>`)}
        ${dedicatedSources.map(page => html`<a class="at-row at-source-row" key=${page.id}
            href=${sourcePath(device.id, page.id)}>
            <${SourceIcon} source=${page.type} className="at-icon" />
            <span>${page.name}</span><span aria-hidden="true">→</span>
        </a>`)}
        <a class="at-row at-source-row" href=${radioSource.href}>
            <${SourceIcon} source="RADIO_BROWSER" className="at-icon" />
            <span>${radioSource.name}</span>
            ${radioSource.active && html`<span>Active</span>`}
            <span aria-hidden="true">→</span>
        </a>
        ${!items?.some(item => item.available && item.route?.id === 'library') && html`
            <a class="at-row at-source-row" href=${sourcePath(device.id, 'library')}>
                <${SourceIcon} source="STORED_MUSIC" className="at-icon" />
                <span>Browse music library</span><span aria-hidden="true">→</span>
            </a>`}
    </section>`;
}

function Overview() {
    return html`<h1>Devices</h1>
        <div class="at-grid">
            ${devices.map((device, index) => {
                const level = confirmedVolume(device.target);
                const topology = grouping.topology;
                const groupRole = topology === 0 || topology === 1
                    ? (index === topology ? 'leader' : 'member') : undefined;
                return html`<article class="at-panel at-device-card" data-group-role=${groupRole} key=${device.id}>
                    <div class="at-card-header">
                        <h2>${device.name}${groupRole && html`
                            <span class="at-group-marker" aria-hidden="true">${groupRole === 'leader' ? '◆' : '◇'}</span>
                            <span class="at-group-role"> · Multiroom ${groupRole}</span>`}</h2>
                        <${Reachability} device=${device} />
                    </div>
                    <${Playback} device=${device} />
                    <p class="at-volume">Confirmed volume · ${level === null ? 'Unavailable' : `${level}%`}</p>
                    <a class="at-row" href=${devicePath(device.id)} aria-label=${'Device details for ' + device.name}>
                        Device details <span aria-hidden="true">→</span>
                    </a>
                </article>`;
            })}
        </div>
        <${Grouping} />`;
}

function Detail({ device, transports }) {
    const content = detail?.cardId === device.id ? detail : null;
    return html`<h1>${device.name}</h1>
        <p class="at-device-status"><${Reachability} device=${device} /></p>
        <${Multiroom} />
        <p class="at-context">Zone role · ${content?.role || 'Unknown'}</p>
        <div class="at-grid">
            <section class="at-panel">
                <h2>Playback</h2>
                <${Playback} device=${device} />
                <${Controls} device=${device} transports=${transports} />
            </section>
            ${content && html`<${PhysicalPresets} presets=${content.presets} />`}
            <${MusicSources} device=${device} items=${content?.sources} />
        </div>`;
}

function SourceControls({ device, transports }) {
    return html`<details class="at-panel at-library-controls">
        <summary>Speaker controls</summary>
        <${Playback} device=${device} />
        <${Controls} device=${device} transports=${transports} />
    </details>`;
}

function InputSourcePage({ device, source, transports, transportBusy }) {
    const { availability, active, connection, reason, busy, message } = sourceState || {};
    const blocked = () => transportBusy() || library.busy() || radio.busy() || grouping.busy;
    const run = action => {
        if (!blocked()) stopLiveState?.runSource(action, sourcePath(device.id, source.id));
    };
    return html`<section class="at-panel">
        <p>Source availability · ${availability || 'Unknown'}</p>
        <p>Active source · ${active == null ? 'Unknown' : active ? 'Yes' : 'No'}</p>
        ${source.type === 'SPOTIFY' ? html`
            <p>Spotify Connect and Spotify preset support are unverified.</p>` : html`
            ${source.type === 'BLUETOOTH' && html`<p>Bluetooth connection · ${connection || 'Unknown'}</p>`}
            <div class="at-group-actions at-source-actions">
                <button type="button" disabled=${Boolean(reason || busy || blocked() || active !== false)}
                    onClick=${() => run('activate')}>Activate ${source.name}</button>
                ${source.type === 'BLUETOOTH' && html`
                    <button type="button" disabled=${Boolean(reason || busy || blocked() || connection === 'Pairing mode')}
                        onClick=${() => run('pair')}>Enter pairing mode</button>`}
            </div>
            <p class="at-control-status" role="status">${message || reason}</p>`}
    </section>
    <section class="at-panel" aria-label="Speaker playback">
        <${Playback} device=${device} />
        <${Controls} device=${device} transports=${transports} />
    </section>`;
}

function RadioPage({ device, transports, transportBusy }) {
    const radioView = radio.state();
    const { assignment } = radioView;
    const deviceDetail = detail?.cardId === device.id ? detail : null;
    const presets = deviceDetail?.presets;
    const providers = radioProviderLinks(device, deviceDetail?.sources);
    const radioBusy = () => transportBusy() || library.busy();
    const actionReason = radioActionReason(device, radioView.provider);
    const playbackReason = Number.isSafeInteger(device.target?.status.nowPlayingRevision)
        ? '' : 'Playback verification is unavailable.';
    return html`<${SourceControls} device=${device} transports=${transports} />
        <nav class="at-radio-toolbar" aria-label="Radio providers">
            ${providers.map(({ provider, href, active, available }) => html`
                <a href=${href} aria-current=${provider === radioView.provider ? 'page' : undefined}>
                    ${provider.name}${active ? ' · Active' : !available ? ' · Browse only' : ''}
                </a>`)}
        </nav>
        ${!actionReason && !presets?.bankReady && html`
            <p class="at-muted">${presets?.reason || 'Preset assignment requires a verified physical preset bank.'}</p>`}
        ${assignment && presets && html`
            <div id="at-radio-assignment" tabindex="-1" aria-label="Assign physical preset">
                <${PhysicalPresets}
                    presets=${{ ...presets, busy: !assignment.isolated || radio.busy() || radioBusy() ||
                        Boolean(actionReason) }}
                    assignment=${assignment} onSlot=${radio.chooseSlot} />
                <section class="at-panel">
                    ${assignment.slot && html`<p>${assignment.slot.item
                        ? 'Replace ' + (assignment.slot.item.ItemName || 'the existing preset') +
                            ' in slot ' + assignment.slot.id + ' on ' + device.name + '?'
                        : 'Save to preset ' + assignment.slot.id + ' on ' + device.name + '?'}</p>`}
                    <p class="at-muted" role="status">${assignment.checking ? 'Checking preset isolation…' :
                        !assignment.isolated
                            ? 'Saving is unavailable. The service could not verify a registry containing only this speaker.'
                            : ''}</p>
                    <div class="at-radio-toolbar">
                        ${assignment.slot && html`<button type="button"
                            disabled=${radio.busy() || radioBusy() || !presets.bankReady ||
                                Boolean(actionReason)}
                            onClick=${() => radio.confirmPreset(radioBusy)}
                            >${assignment.slot.item ? 'Confirm overwrite' : 'Save preset'}</button>`}
                        <button type="button" disabled=${radio.busy() || sourceState?.busy} onClick=${radio.cancelPreset}>Cancel</button>
                    </div>
                </section>
            </div>`}
        <${PrototypeRadioBrowser} radio=${radio} device=${device}
            reason=${actionReason || playbackReason} transportBusy=${radioBusy} radioContent=${radioContent}
            stationActions=${item => html`<button type="button"
                disabled=${Boolean(actionReason) ||
                    radioView.loading || !presets?.bankReady || radio.busy() || radioBusy()}
                aria-label=${'Assign ' + item.name + ' to a preset on ' + device.name}
                onClick=${() => {
                    radio.choosePreset(item);
                    document.getElementById('at-radio-assignment')?.focus();
                }}>Assign preset</button>`} />`;
}

function Prototype() {
    // These controllers stay mounted as the hash route changes.
    const [first, second] = cards;
    const transports = {
        [first.id]: usePrototypeTransport(getDevice(first.id), () => getDevice(first.id), acceptReadback, verifyTransport),
        [second.id]: usePrototypeTransport(getDevice(second.id), () => getDevice(second.id), acceptReadback, verifyTransport),
    };
    const route = resolveRoute(location.hash, devices, sources);
    const transportBusy = () => sourceState?.busy || Object.values(transports).some(controller => controller.isBusy());
    const radioView = radio.state();
    const missingDevice = route.level === 0 &&
        location.hash.startsWith('#/devices/');

    return html`<div class="at-preview">
        <header class="at-header">
            <div class="at-shell at-topbar">
                <strong>AfterTouch</strong>
                <span class="at-badge">Prototype</span>
            </div>
        </header>
        <main class="at-shell" id="at-page" tabindex="-1">
            ${route.level > 0 && html`<a class="at-back" href=${route.back}>
                ← ${route.level === 1 ? 'Back to devices' : `Back to ${route.device.name}`}
            </a>`}
            <div class="at-muted" role="status">${missingDevice ? 'Device unavailable.' : inventoryMessage}</div>
            ${route.level === 0 && html`<${Overview} />`}
            ${route.level === 1 && html`<${Detail} device=${route.device} transports=${transports} />`}
            ${route.level === 2 && html`
                <p class="at-context">${route.device.name} · <${Reachability} device=${route.device} /></p>
                <h1>${route.source.name}</h1>
                ${route.source.id === 'library' ? html`
                    <${SourceControls} device=${route.device} transports=${transports} />
                    <section class="at-panel">
                        <${DeviceLibrary} library=${library} device=${route.device}
                            playbackReason=${libraryPlaybackReason(route.device)} transportBusy=${transportBusy} />
                    </section>` : radioView ? html`
                    <${RadioPage} device=${route.device} transports=${transports} transportBusy=${transportBusy} />` : html`
                    <${InputSourcePage} device=${route.device} source=${route.source}
                        transports=${transports} transportBusy=${transportBusy} />`}`}
        </main>
    </div>`;
}

function showRoute() {
    radio.sync();
    render(html`<${Prototype} />`, root);
    const state = library.state();
    if (restoreScroll && state && !state.loading && !state.refreshing) {
        const y = restoreScroll;
        restoreScroll = 0;
        window.scrollTo(0, y);
    }
}

document.body.classList.add('at-prototype');
function sourceRoute() {
    const route = resolveRoute(location.hash, cards, sources);
    if (!dedicatedSources.includes(route.source)) return null;
    return { route: location.hash, cardId: route.device.id, type: route.source.type };
}

function detailId() {
    const route = resolveRoute(location.hash, cards, sources);
    return route.level === 1 || ['radio', 'radio-browser'].includes(route.source?.id) ? route.device.id : null;
}

const libraryHistory = createLibraryHistory(history, Date.now().toString(36));
let restoreScroll = 0;

function recordScroll() {
    if (!restoreScroll) libraryHistory.recordScroll(window.scrollY);
}

function onLibraryNavigate(deviceId, navigation, replace) {
    recordScroll();
    libraryHistory.write(deviceId, navigation, replace);
    if (!replace) {
        restoreScroll = 0;
        window.scrollTo(0, 0);
    }
}

function onRouteChange(force = false) {
    const device = currentLibraryDevice();
    const route = libraryHistory.enter(location.hash, device?.id, force === true);
    if (!route) return;
    const { entry, sameHash, scroll } = route;
    restoreScroll = scroll;
    if (device && entry) library.restore(entry.navigation);
    library.sync(device, entry?.navigation);
    if (!sameHash && force !== true) {
        Object.values(volumes).forEach(volume => volume.cancel());
        stopLiveState?.refreshDetail();
    }
    showRoute();
    document.getElementById('at-page').focus({ preventScroll: true });
    if (!scroll) window.scrollTo(0, 0);
}

let previousScrollRestoration;
let stopLiveState;
function start() {
    if (stopLiveState) return;
    volumes = Object.fromEntries(cards.map(({ id }) => [id, createPrototypeVolume({
        getTarget: () => getDevice(id).target,
        onChange: showRoute,
        onReadback: acceptReadback,
    })]));
    library = createPrototypeLibrary({
        api, getDevice: currentLibraryDevice, verifyTransport, acceptReadback,
        getRelay: cardId => devices.find(device =>
            device.id !== cardId && device.reach === 'Online' && device.target)?.target,
        onChange: () => { if (stopLiveState) showRoute(); },
        onNavigate: onLibraryNavigate,
    });
    radio = createPrototypeRadio({
        api, getContext: radioContext, acceptReadback, verifyTransport, onChange: () => { if (stopLiveState) showRoute(); },
        getPresets: () => detail?.cardId === detailId() ? detail?.presets : null,
        verifyIsolation: (info, signal) => verifyPresetIsolation(info, location.origin, fetch, signal),
    });
    stopLiveState = startPrototypeLiveState({
        config: readPrototypeConfig(window),
        mergeDevicesSnapshot,
        mergeStatusUpdate,
        groupingEnabled: true,
        detailId, sourceRoute,
        onChange(next, controls) {
            devices = next.devices.map((card, index) => ({ ...card, ...controls[index] }));
            Object.values(volumes).forEach(volume => volume.sync());
            zone = next.zone;
            grouping = next.grouping;
            detail = next.detail;
            sourceState = next.source;
            inventoryMessage = next.message;
            const device = currentLibraryDevice();
            library.sync(device, libraryHistoryEntry(history.state, device?.id)?.navigation);
            showRoute();
        },
    });
    previousScrollRestoration = history.scrollRestoration;
    history.scrollRestoration = 'manual';
    window.addEventListener('hashchange', onRouteChange);
    window.addEventListener('popstate', onRouteChange);
    window.addEventListener('scroll', recordScroll, { passive: true });
    onRouteChange(true);
}

window.addEventListener('pagehide', () => {
    recordScroll();
    stopLiveState?.();
    stopLiveState = undefined;
    library.sync(null);
    radio.dispose();
    Object.values(volumes || {}).forEach(volume => volume.dispose());
    render(null, root);
    window.removeEventListener('hashchange', onRouteChange);
    window.removeEventListener('popstate', onRouteChange);
    window.removeEventListener('scroll', recordScroll);
    history.scrollRestoration = previousScrollRestoration;
});
window.addEventListener('pageshow', start);
start();

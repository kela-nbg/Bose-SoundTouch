import { h, render } from 'preact';
import htm from 'htm';
import { SourceIcon } from './sourceIcons.js';
import { mergeDevicesSnapshot, mergeStatusUpdate } from './app.js';
import { devices as cards, readPrototypeConfig, sources, startPrototypeLiveState } from './prototypeData.js';
import { sourceLabel } from './sourceLabels.js';
import { devicePath, resolveRoute, sourcePath } from './prototypeNavigation.mjs';

import {
    confirmedVolume, createPrototypeVolume, muteAction, transportActions, usePrototypeTransport,
} from './prototypeControls.js';

const html = htm.bind(h);
const root = document.getElementById('app');
let devices = cards.map(card => ({
    ...card, reach: 'Unknown', playback: { title: 'Playback unavailable' },
}));
let inventoryMessage = 'Loading devices…';
let zone = { label: 'Multiroom · Unknown' };
let grouping = { actions: [] };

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
    const busy = transport?.busy || controllers.some(controller =>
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
                    const latest = getDevice(device.id).transport;
                    if (latest?.identity !== route?.identity ||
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
                onClick=${() => stopLiveState?.runGrouping(key)}>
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
    return html`<h1>${device.name}</h1>
        <p class="at-device-status"><${Reachability} device=${device} /></p>
        <${Multiroom} />
        <div class="at-grid">
            <section class="at-panel">
                <h2>Playback</h2>
                <${Playback} device=${device} />
                <${Controls} device=${device} transports=${transports} />
            </section>
            <section class="at-panel">
                <h2>Presets</h2>
                <p class="at-muted">Presets placeholder</p>
            </section>
            <section class="at-panel">
                <h2>Music sources</h2>
                ${sources.map(source => html`<a class="at-row" key=${source.id} href=${sourcePath(device.id, source.id)}>
                    <${SourceIcon} source=${source.type} className="at-icon" />${source.name}<span aria-hidden="true">→</span>
                </a>`)}
            </section>
        </div>`;
}

function Prototype() {
    // These controllers stay mounted as the hash route changes.
    const [first, second] = cards;
    const transports = {
        [first.id]: usePrototypeTransport(getDevice(first.id), () => getDevice(first.id), acceptReadback, verifyTransport),
        [second.id]: usePrototypeTransport(getDevice(second.id), () => getDevice(second.id), acceptReadback, verifyTransport),
    };
    const route = resolveRoute(location.hash, devices, sources);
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
                <section class="at-panel">
                    <p class="at-muted">Source preview placeholder</p>
                </section>`}
        </main>
    </div>`;
}

function showRoute() {
    render(html`<${Prototype} />`, root);
}

document.body.classList.add('at-prototype');
function onRouteChange() {
    Object.values(volumes).forEach(volume => volume.cancel());
    showRoute();
    document.getElementById('at-page').focus();
    window.scrollTo(0, 0);
}

let stopLiveState;
function start() {
    if (stopLiveState) return;
    volumes = Object.fromEntries(cards.map(({ id }) => [id, createPrototypeVolume({
        getTarget: () => getDevice(id).target,
        onChange: showRoute,
        onReadback: acceptReadback,
    })]));
    stopLiveState = startPrototypeLiveState({
        config: readPrototypeConfig(window),
        mergeDevicesSnapshot,
        mergeStatusUpdate,
        groupingEnabled: true,
        onChange(next, controls) {
            devices = next.devices.map((card, index) => ({ ...card, ...controls[index] }));
            Object.values(volumes).forEach(volume => volume.sync());
            zone = next.zone;
            grouping = next.grouping;
            inventoryMessage = next.message;
            showRoute();
        },
    });
    window.addEventListener('hashchange', onRouteChange);
}

window.addEventListener('pagehide', () => {
    stopLiveState?.();
    stopLiveState = undefined;
    Object.values(volumes || {}).forEach(volume => volume.dispose());
    render(null, root);
    window.removeEventListener('hashchange', onRouteChange);
});
window.addEventListener('pageshow', start);
start();

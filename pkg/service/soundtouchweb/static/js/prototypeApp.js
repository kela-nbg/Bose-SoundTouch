import { h, render } from 'preact';
import htm from 'htm';
import { SourceIcon } from './sourceIcons.js';
import { mergeDevicesSnapshot, mergeStatusUpdate } from './app.js';
import { devices as cards, readPrototypeConfig, sources, startPrototypeLiveState } from './prototypeData.js';
import { sourceLabel } from './sourceLabels.js';
import { devicePath, resolveRoute, sourcePath } from './prototypeNavigation.mjs';

const html = htm.bind(h);
const root = document.getElementById('app');
let devices = cards.map(card => ({
    ...card, reach: 'Unknown', playback: { title: 'Playback unavailable' },
}));
let inventoryMessage = 'Loading devices…';
let zone = { label: 'Multiroom · Unknown' };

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

function Playback({ device: { playback: { title, artist, album, station, artwork, source, playStatus, volume } } }) {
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
    </div>
    <p class="at-volume">Volume · ${typeof volume === 'number' ? `${volume}%` : 'Unavailable'}</p>`;
}

function Multiroom() {
    return html`<p class="at-context">${zone.label}${zone.leader && ` · Leader ${zone.leader}`}</p>`;
}

function Overview() {
    return html`<h1>Devices</h1>
        <${Multiroom} />
        <div class="at-grid">
            ${devices.map(device => html`<article class="at-panel" key=${device.id}>
                <div class="at-card-header"><h2>${device.name}</h2><${Reachability} device=${device} /></div>
                <${Playback} device=${device} />
                <a class="at-row" href=${devicePath(device.id)} aria-label=${'Device details for ' + device.name}>
                    Device details <span aria-hidden="true">→</span>
                </a>
            </article>`)}
        </div>`;
}

function Detail({ device }) {
    return html`<h1>${device.name}</h1>
        <p class="at-device-status"><${Reachability} device=${device} /></p>
        <${Multiroom} />
        <div class="at-grid">
            <section class="at-panel">
                <h2>Playback</h2>
                <${Playback} device=${device} />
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

function showRoute() {
    const route = resolveRoute(location.hash, devices, sources);
    const missingDevice = route.level === 0 &&
        location.hash.startsWith('#/devices/');

    render(html`<div class="at-preview">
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
            ${route.level === 1 && html`<${Detail} device=${route.device} />`}
            ${route.level === 2 && html`
                <p class="at-context">${route.device.name} · <${Reachability} device=${route.device} /></p>
                <h1>${route.source.name}</h1>
                <section class="at-panel">
                    <p class="at-muted">Source preview placeholder</p>
                </section>`}
        </main>
    </div>`, root);
}

document.body.classList.add('at-prototype');
function onRouteChange() {
    showRoute();
    document.getElementById('at-page').focus();
    window.scrollTo(0, 0);
}

let stopLiveState;
function start() {
    if (stopLiveState) return;
    stopLiveState = startPrototypeLiveState({
        config: readPrototypeConfig(window),
        mergeDevicesSnapshot,
        mergeStatusUpdate,
        onChange(next) {
            devices = next.devices;
            zone = next.zone;
            inventoryMessage = next.message;
            showRoute();
        },
    });
    window.addEventListener('hashchange', onRouteChange);
}

window.addEventListener('pagehide', () => {
    stopLiveState?.();
    stopLiveState = undefined;
    window.removeEventListener('hashchange', onRouteChange);
});
window.addEventListener('pageshow', start);
start();

import { h, render } from 'preact';
import htm from 'htm';
import { SourceIcon } from './sourceIcons.js';
import { loadDevices, sources } from './prototypeData.js';
import { devicePath, resolveRoute, sourcePath } from './prototypeNavigation.mjs';

const html = htm.bind(h);
const root = document.getElementById('app');
let devices = [];
let inventoryMessage = 'Loading devices…';

function Reachability({ device }) {
    return html`<span class="at-status" data-reachable=${device.reach === 'Online'}>
        <span aria-hidden="true">${device.reach === 'Online' ? '●' : '○'}</span>
        ${device.reach}
    </span>`;
}

function TransportIcon({ type }) {
    if (type === 'previous') {
        return html`<svg class="at-transport-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M18 5v14L7 12z" /><path d="M5 5v14" />
        </svg>`;
    }
    if (type === 'next') {
        return html`<svg class="at-transport-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M6 5v14l11-7z" /><path d="M19 5v14" />
        </svg>`;
    }
    return html`<svg class="at-transport-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M8 5v14l11-7z" />
    </svg>`;
}

function Playback({ device: { playback: { title, subtitle, source } } }) {
    const sourceName = sources.find(({ type }) => type === source)?.name || source;

    return html`<div class="at-playing">
        <div>
            <strong>${title}</strong>
            ${subtitle && html`<div class="at-muted">${subtitle}</div>`}
            ${source && html`<div class="at-source"><${SourceIcon} source=${source} className="at-icon" />${sourceName}</div>`}
        </div>
    </div>
    <div class="at-controls">
        <button type="button" disabled aria-label="Previous track"><${TransportIcon} type="previous" /></button>
        <button type="button" disabled aria-label="Play or pause"><${TransportIcon} type="play" /></button>
        <button type="button" disabled aria-label="Next track"><${TransportIcon} type="next" /></button>
        <label>Volume <input type="range" min="0" max="100" value="35" disabled /></label>
    </div>`;
}

function Overview() {
    return html`<h1>Devices</h1>
        <p class="at-pairing"><span aria-hidden="true">◇</span> Pairing status · No devices paired</p>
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
    const missingDevice = !inventoryMessage && route.level === 0 &&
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
            <div class="at-muted" role="status">${inventoryMessage ||
                (missingDevice ? 'Device unavailable.' : '')}</div>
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
showRoute();
window.addEventListener('hashchange', () => {
    showRoute();
    document.getElementById('at-page').focus();
    window.scrollTo(0, 0);
});

async function refreshDevices() {
    try {
        await loadDevices(fetch, nextDevices => {
            devices = nextDevices;
            inventoryMessage = devices.length ? '' : 'No devices found.';
            showRoute();
        });
    } catch {
        devices = [];
        inventoryMessage = 'Device API unavailable. Retrying…';
        showRoute();
    } finally {
        window.setTimeout(refreshDevices, 15000);
    }
}

refreshDevices();

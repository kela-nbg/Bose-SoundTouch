import { h, render } from 'preact';
import htm from 'htm';
import { SourceIcon } from './sourceIcons.js';
import { devices, sources } from './prototypeData.js';
import { devicePath, resolveRoute, sourcePath } from './prototypeNavigation.mjs';

const html = htm.bind(h);
const root = document.getElementById('app');

function Reachability({ device }) {
    return html`<span class="at-status" data-reachable=${device.reachable}>
        <span aria-hidden="true">${device.reachable ? '●' : '○'}</span>
        ${device.reachable ? 'Reachable' : 'Offline'}
    </span>`;
}

function Playback({ device }) {
    const source = sources.find(({ type }) => type === device.source);

    return html`<div class="at-playing">
        <img class="at-art" src=${'/app/static/img/' + device.artwork} alt="" width="76" height="76" />
        <div>
            <strong>${device.title}</strong>
            <div class="at-muted">${device.subtitle}</div>
            <div class="at-source"><${SourceIcon} source=${source.type} className="at-icon" />${source.name}</div>
        </div>
    </div>
    <div class="at-controls">
        <button type="button" disabled aria-label="Previous track">⏮</button>
        <button type="button" disabled aria-label="Play or pause">▶</button>
        <button type="button" disabled aria-label="Next track">⏭</button>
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

    render(html`<div class="at-preview">
        <header class="at-header">
            <div class="at-shell at-topbar">
                <strong>AfterTouch</strong>
                <span class="at-badge">Prototype · Test data</span>
            </div>
        </header>
        <main class="at-shell" id="at-page" tabindex="-1">
            ${route.level > 0 && html`<a class="at-back" href=${route.back}>
                ← ${route.level === 1 ? 'Back to devices' : `Back to ${route.device.name}`}
            </a>`}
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

import { h } from 'preact';
import { useState, useEffect, useRef } from 'preact/hooks';
import htm from 'htm';
import { api } from '../api.js';
import { serverListing, addServerAccount, removeServerAccount, discoverServers, libraryFrame, browsePage, pageTotal, libraryItem, saveLibraryPreset,
    filterLibraryEntries, libraryMetadata } from '../prototypeLibrary.js';
import { PresetPicker } from './PresetPicker.js';
import { usePresetTarget } from '../usePresetTarget.js';

const html = htm.bind(h);

function EntryLabel({ name, description, tag = 'div' }) {
    return html`<${tag} class="tunein-item-info">
        <span class="tunein-item-name">${name}</span>
        ${description && html`<span class="tunein-item-desc">${description}</span>`}
    </${tag}>`;
}

export function DeviceLibrary({ library, device, playbackReason, transportBusy }) {
    const state = library.state();
    if (state?.cardId !== device.id) return null;
    const { server, servers, stack, loading, refreshing, error, entries, total, filter, message, relay, cached, readIdentity } = state;
    const visible = filterLibraryEntries(entries, filter);
    const busy = loading || refreshing;
    return html`<div class="tunein-browser at-library" aria-label="Musikbibliothek">
        <nav class="at-library-nav" aria-label="Bibliothek">
            ${server && html`
                <button type="button" class="btn-secondary" disabled=${refreshing}
                    onClick=${library.showServers}>Server</button>
                ${stack.length > 1 && html`
                    <button type="button" class="btn-secondary" disabled=${refreshing}
                        onClick=${() => library.navTo(stack.length - 2)}>Zurück</button>
                    <button type="button" class="btn-secondary" disabled=${refreshing}
                        onClick=${() => library.navTo(0)}>Startordner</button>`}`}
            <button type="button" class="btn-secondary" disabled=${refreshing || !readIdentity || (!relay && (library.busy() || transportBusy() || Boolean(playbackReason)))}
                onClick=${library.refresh}>${refreshing ? 'Lädt…' : 'Aktualisieren'}</button>
        </nav>
        ${!state.identity && html`<p class="at-muted">${device.reach === 'Offline'
            ? 'Lautsprecher offline.' : 'Warte auf den Lautsprecher.'}
            ${relay && servers.length > 0 && ' Lesen über den anderen Lautsprecher. Wiedergabe gesperrt.'}
            ${cached && ' Anzeige aus dem Zwischenspeicher.'}</p>`}
        ${message && html`<p role="status">${message}</p>`}
        ${busy && html`<p role="status">${refreshing ? 'Medienserver laden…' : 'Einträge laden…'}</p>`}
        ${error && html`<p role="alert">${error}</p>`}
        ${!server && !busy && (servers.length > 0 || readIdentity || error) && (servers.length ? html`
            <ul class="tunein-list at-library-results" tabindex="0" aria-label="Bibliothekseinträge">
                ${servers.map(srv => html`<li key=${srv.udn} class="tunein-item">
                    <button type="button" class="at-library-entry" disabled=${!readIdentity || !srv.ready || !srv.registered}
                        onClick=${() => library.openServer(srv)}>
                        <${EntryLabel} tag="span" name=${srv.name || srv.udn}
                            description=${srv.ready ? '' : 'Nicht verfügbar'} />
                    </button>
                    ${state.identity && html`<button type="button" class="btn-secondary"
                        disabled=${busy || library.busy() || transportBusy() || Boolean(playbackReason)}
                        onClick=${() => window.confirm((srv.name || srv.udn) + ' von ' + device.name + ' entfernen?') &&
                            library.remove(srv, transportBusy)}>Entfernen</button>`}
                </li>`)}
            </ul>` : !error && html`<p>${relay ? 'Keine passenden Medienserver verfügbar.' : 'Keine Medienserver registriert.'}</p>`)}
        ${server && html`
            <nav class="at-library-nav" aria-label="Aktueller Ordner">
                ${stack.map((frame, i) => i === stack.length - 1
                    ? html`<strong key=${i} aria-current="location">${frame.label}</strong>`
                    : html`<button key=${i} type="button" class="btn-secondary" disabled=${refreshing}
                        onClick=${() => library.navTo(i)}>${frame.label}</button>`)}
            </nav>
            ${error && readIdentity && (!cached || state.listVerified) && server.ready && (!entries.length || cached) && html`<button type="button" class="btn-secondary"
                onClick=${() => library.navTo(stack.length - 1)}>Ordner neu laden</button>`}
            ${entries.length > 0 && html`<label class="at-library-filter">
                Filtern
                <input type="search" value=${filter}
                    onInput=${event => library.setFilter(event.currentTarget.value)} />
            </label>`}
            ${playbackReason && html`<p class="at-muted">${playbackReason}</p>`}
            ${!busy && !error && entries.length === 0 && html`<p>Ordner leer.</p>`}
            ${entries.length > 0 && visible.length === 0 && html`<p>Keine passenden Einträge.</p>`}
            <ul class="tunein-list at-library-results" tabindex="0" aria-label="Bibliothekseinträge">
                ${visible.map((entry, index) => html`<li key=${index} class="tunein-item">
                    ${entry.isDir ? html`<button type="button" class="at-library-entry"
                        disabled=${refreshing || cached || !server.ready || !(typeof entry.location === 'string' && entry.location.trim())}
                        onClick=${() => library.openFolder(entry)}>
                        <${EntryLabel} tag="span" name=${entry.name} description=${libraryMetadata(entry)} />
                        <span aria-hidden="true">›</span>
                    </button>` : html`
                        <${EntryLabel} name=${entry.name}
                            description=${entry.type === 'track' ? entry.artistName?.trim() : libraryMetadata(entry)} />
                        ${entry.playable && typeof entry.location === 'string' && entry.location.trim() && html`
                            <button type="button" class="tunein-play-btn"
                                aria-label=${entry.name + ' abspielen · ' + device.name}
                                disabled=${busy || cached || !state.identity || library.busy() || transportBusy() || Boolean(playbackReason) ||
                                    Boolean(entry.sourceAccount && entry.sourceAccount !== server.udn + '/0')}
                                onClick=${() => library.play(entry, transportBusy)}>▶</button>`}
                    `}
                    ${state.identity && !cached && !busy && !playbackReason && entry.location &&
                        (entry.isDir || entry.playable) && html`<${PresetPicker}
                            key=${JSON.stringify([state.identity, server.udn, entry.location])}
                            wrapClass="library-preset-wrap" buttonClass="library-preset-btn"
                            mappedSlot=${device.target?.status.presets?.Preset?.find(p =>
                                p.ContentItem?.Source === 'STORED_MUSIC' &&
                                p.ContentItem.SourceAccount === server.udn + '/0' &&
                                p.ContentItem.Location === entry.location)?.ID}
                            label=${entry.name + ' als Preset speichern · ' + device.name}
                            onSave=${slot => library.savePreset(entry, slot, transportBusy)} />`}
                </li>`)}
            </ul>
            ${entries.length > 0 && html`<div class="library-more">
                ${entries.length < total && html`<button type="button" class="btn-secondary" disabled=${busy}
                    onClick=${library.loadMore}>Mehr laden</button>`}
                <span class="at-muted">${entries.length} von ${total} geladen</span>
            </div>`}
        `}
    </div>`;
}

export function Library({
    devices,
    onPlaybackRequest,
    onStatusReadback,
    playbackBusy = false,
    commandReadbackDelays,
}) {
    const deviceEntries = Object.entries(devices);
    const firstDeviceId = deviceEntries.length > 0 ? deviceEntries[0][0] : null;

    const [deviceId, setDeviceId] = useState(firstDeviceId);
    const device = devices[deviceId];
    const physicalId = device?.info?.device_id;
    const epoch = device?.status?.epoch;
    const target = usePresetTarget(deviceId, physicalId, epoch, onStatusReadback);
    const presetTargetKey = JSON.stringify([deviceId, physicalId, epoch]);
    const [servers, setServers] = useState([]);
    const [discovered, setDiscovered] = useState([]);
    const [server, setServer] = useState(null);
    const [navStack, setNavStack] = useState([]);     // [{ label, location, type }]
    const [entries, setEntries] = useState([]);
    // What the speaker says the open container holds, which is how we know a
    // page is partial. It answers /navigate with totalItems regardless of how
    // many items the page carries (measured: a 484-entry folder reports 484
    // whether 200, 400 or all 484 come back).
    const [totalItems, setTotalItems] = useState(0);
    const [loadingMore, setLoadingMore] = useState(false);
    // Fences a page against a browse that started after it: navigating away
    // while a page is in flight must not append that page to the new folder.
    const browseGeneration = useRef(0);
    const [loading, setLoading] = useState(false);
    const [finding, setFinding] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [refreshNote, setRefreshNote] = useState('');

    // Sync deviceId when devices prop first arrives or changes enough to
    // invalidate the current selection.
    useEffect(() => {
        const entries = Object.entries(devices);
        if (deviceId && devices[deviceId]) return;

        if (entries.length === 0) {
            if (deviceId) setDeviceId(null);
            return;
        }

        if (deviceId) {
            // The selected device vanished from the list -- if that's because
            // it just became a hidden stereo-pair member (see
            // device_projection.go), follow it to its pair's master instead
            // of silently jumping to an unrelated device.
            const master = entries.find(([, d]) => d.stereoPair?.members?.some(m => m.ipAddress === deviceId));
            if (master) {
                setDeviceId(master[0]);
                return;
            }
        }

        setDeviceId(entries[0][0]);
    }, [devices, deviceId]);

    // Reload registered servers if the selected speaker changes.
    useEffect(() => {
        browseGeneration.current++;
        setServer(null);
        setNavStack([]);
        setEntries([]);
        setLoadingMore(false);
        if (deviceId) loadServers(deviceId);
    }, [deviceId, physicalId, epoch]);

    async function loadServers(id) {
        setLoading(true);
        const { servers: listing } = await serverListing(api, id, false);
        setLoading(false);
        if (listing) setServers(listing);
    }

    // A registered media server sometimes disappears from one speaker's source
    // list while other speakers still see it, and a reboot brings it back
    // (issue 580). This asks the speaker to re-read its accounts and then
    // reports what it has, which is the same nudge that makes a newly added
    // server appear without a power cycle.
    async function refreshServers() {
        if (!deviceId || refreshing) return;

        setRefreshing(true);
        setRefreshNote('');

        const before = servers.length;
        const { servers: found, error } = await serverListing(api, deviceId, true);

        setRefreshing(false);

        if (!found) {
            setRefreshNote(error || 'Refresh failed');
            return;
        }

        setServers(found);

        // Say what happened either way: a refresh that changes nothing looks
        // identical to one that did not run.
        if (found.length > before) {
            setRefreshNote(`Found ${found.length} server${found.length === 1 ? '' : 's'}`);
        } else if (found.length === 0) {
            setRefreshNote('The speaker reports no media server. Use "Find servers" to add one again.');
        } else {
            setRefreshNote('No change');
        }
    }

    async function discover() {
        setLoading(true);
        const resp = await discoverServers(api);
        setLoading(false);
        if (resp?.success) setDiscovered(resp.data || []);
    }

    async function addServer(srv) {
        await addServerAccount(api, deviceId, srv);
        await loadServers(deviceId);
        setFinding(false);
    }

    async function removeServer(srv) {
        await removeServerAccount(api, deviceId, srv);
        if (server && server.udn === srv.udn) {
            setServer(null);
            setNavStack([]);
            setEntries([]);
        }
        await loadServers(deviceId);
    }

    async function openServer(srv) {
        const account = `${srv.udn}/0`;
        setServer({ udn: srv.udn, name: srv.name, account, deviceId, physicalId, epoch });
        const root = libraryFrame({ name: srv.name });
        setNavStack([root]);
        await browseLevel(account, '', '');
    }

    async function browseLevel(account, location, type) {
        const generation = ++browseGeneration.current;

        setLoading(true);
        setEntries([]);
        setTotalItems(0);

        const resp = await browsePage(api, deviceId, account, { location, type });

        if (generation !== browseGeneration.current) return;

        setLoading(false);
        if (!resp?.success) return;

        setEntries(resp.data?.entries || []);
        setTotalItems(resp.data?.totalItems || 0);
    }

    // The speaker pages: a large folder comes back in slices, and the rest is
    // only fetched when asked for. Before this, the first page was all anyone
    // ever saw, so a 393-entry folder looked like it held 200 (issue 583).
    async function loadMore() {
        const generation = browseGeneration.current;
        const frame = navStack[navStack.length - 1];

        if (!server || !frame || loadingMore) return;

        setLoadingMore(true);

        const resp = await browsePage(api, deviceId, server.account, frame, entries);

        if (generation !== browseGeneration.current) return;

        setLoadingMore(false);
        if (!resp?.success) return;

        const page = resp.data?.entries || [];

        // A page that comes back empty would otherwise leave the button
        // offering a next page forever, so trust the page over the count.
        setTotalItems(pageTotal(resp.data || {}, entries.length));
        setEntries(current => [...current, ...page]);
    }

    async function browseEntry(entry) {
        const newFrame = libraryFrame(entry);
        setNavStack(s => [...s, newFrame]);
        await browseLevel(server.account, entry.location, entry.type);
    }

    async function navTo(index) {
        const stack = navStack.slice(0, index + 1);
        setNavStack(stack);
        const frame = stack[stack.length - 1];
        await browseLevel(server.account, frame.location, frame.type);
    }

    function playEntry(entry) {
        // Pass the entry's own type so a folder selects as a container ("dir")
        // rather than a single track — that lets the speaker queue the folder so
        // next/previous and auto-advance work, instead of stopping after one item.
        const selectedDeviceId = deviceId;
        const selectedServer = server;
        if (!selectedDeviceId || !selectedServer || selectedServer.epoch !== epoch ||
            selectedServer.physicalId !== physicalId || selectedServer.deviceId !== deviceId) return;
        onPlaybackRequest?.({
            deviceId: selectedDeviceId,
            action: 'library',
            readbackDelays: commandReadbackDelays,
            invoke: () => api.libraryPlayChecked(selectedDeviceId, libraryItem(selectedServer.account, entry)),
            expected: {
                source: 'STORED_MUSIC',
                sourceAccount: selectedServer.account,
                location: entry.location,
                itemName: entry.name,
            },
        });
    }

    // Saving a row to a preset names the content rather than storing whatever
    // is playing, so nothing has to be interrupted first (issue 700). The
    // speaker accepts a folder ContentItem with no type attribute at all —
    // that is how it stores one itself — so the type is sent only for items
    // that are not containers.
    function savePresetFor(entry, slot) {
        const account = server?.account;

        if (!deviceId || server?.deviceId !== deviceId || server?.physicalId !== physicalId || server?.epoch !== epoch ||
            !account || !entry?.location) {
            return Promise.reject(new Error('Reopen the media server before saving this preset.'));
        }

        return saveLibraryPreset(api, target, account, entry, slot, presetList);
    }

    // The slot this row already occupies, if any, so the star can say so.
    const presetList = device?.status?.presets?.Preset ?? [];

    function mappedSlotFor(entry) {
        const match = entry?.location
            ? presetList.find(p =>
                p.ContentItem?.Source === 'STORED_MUSIC' &&
                p.ContentItem?.Location === entry.location)
            : undefined;

        return match ? match.ID : null;
    }

    function toggleFinding() {
        const next = !finding;
        setFinding(next);
        if (next && discovered.length === 0) discover();
    }

    const registeredUdns = new Set(servers.map(s => s.udn));

    return html`
        <div class="tunein-browser">

            ${deviceEntries.length === 0 ? html`
                <p class="tunein-item-desc" style="padding:.75rem 0">
                    No devices found. Discover devices first.
                </p>
            ` : html`
                <div class="tunein-toolbar" style="flex-wrap:wrap;gap:.5rem;align-items:center">
                    ${deviceEntries.length > 1 ? html`
                        <select
                            value=${deviceId}
                            onChange=${(e) => setDeviceId(e.target.value)}
                            style="padding:.4rem .6rem;border:1px solid var(--border);border-radius:var(--radius);background:var(--surface);color:var(--text);font:inherit;font-size:.875rem"
                        >
                            ${deviceEntries.map(([id, d]) => html`
                                <option key=${id} value=${id}>${d.info?.name || id}</option>
                            `)}
                        </select>
                    ` : html`
                        <span style="font-size:.875rem;color:var(--text-dim)">
                            ${devices[deviceId]?.info?.name || deviceId}
                        </span>
                    `}
                    <button
                        class=${finding ? 'btn-primary' : 'btn-secondary'}
                        onClick=${toggleFinding}
                    >
                        ${finding ? 'Hide' : 'Find servers'}
                    </button>
                    <button
                        class="btn-secondary"
                        onClick=${refreshServers}
                        disabled=${refreshing}
                        title="Ask the speaker to re-read its media servers"
                    >
                        ${refreshing ? 'Refreshing…' : 'Refresh'}
                    </button>
                    ${refreshNote ? html`
                        <span class="library-refresh-note tunein-item-desc">${refreshNote}</span>
                    ` : null}
                </div>
            `}

            ${loading ? html`<div class="loading-bar"></div>` : null}

            ${finding ? html`
                <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:1rem;margin-bottom:1rem">
                    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:.75rem">
                        <span style="font-size:.8rem;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--text-dim)">
                            LAN media servers
                        </span>
                        <button class="btn-secondary" style="font-size:.8rem;padding:.3rem .6rem" onClick=${discover}>
                            Rescan
                        </button>
                    </div>
                    ${discovered.length === 0 ? html`
                        <p style="font-size:.875rem;color:var(--text-dim)">No servers found yet. Click Rescan to search.</p>
                    ` : html`
                        <ul class="tunein-list">
                            ${discovered.map((srv, i) => {
                                const already = registeredUdns.has(srv.udn);
                                return html`
                                    <li key=${srv.udn || i} class="tunein-item">
                                        <div class="tunein-item-info">
                                            <span class="tunein-item-name">${srv.name}</span>
                                            ${srv.manufacturer ? html`<span class="tunein-item-desc">${srv.manufacturer}${srv.model ? ` — ${srv.model}` : ''}</span>` : null}
                                        </div>
                                        ${already
                                            ? html`<span style="font-size:.8rem;color:var(--text-dim)">Added</span>`
                                            : html`<button class="btn-primary" style="font-size:.8rem;padding:.3rem .7rem;white-space:nowrap" onClick=${() => addServer(srv)}>Add</button>`
                                        }
                                    </li>
                                `;
                            })}
                        </ul>
                    `}
                </div>
            ` : null}

            ${!server && servers.length === 0 && !loading ? html`
                <p style="font-size:.875rem;color:var(--text-dim);padding:.5rem 0">
                    No media servers registered on this device. Use "Find servers" to add one.
                </p>
            ` : null}

            ${servers.length > 0 && !server ? html`
                <div style="margin-bottom:1rem">
                    <p class="section-title" style="margin-bottom:.5rem">Media servers</p>
                    <ul class="tunein-list">
                        ${servers.map((srv, i) => html`
                            <li key=${srv.udn || i} class="tunein-item" onClick=${() => openServer(srv)}>
                                <div class="tunein-item-info">
                                    <span class="tunein-item-name">${srv.name}</span>
                                    ${!srv.ready ? html`<span class="tunein-item-desc">(connecting…)</span>` : null}
                                </div>
                                <button
                                    class="btn-icon"
                                    title="Remove"
                                    style="color:var(--text-dim);font-size:.85rem;width:28px;height:28px"
                                    onClick=${(e) => { e.stopPropagation(); removeServer(srv); }}
                                >✕</button>
                                <span class="tunein-item-arrow">›</span>
                            </li>
                        `)}
                    </ul>

                </div>
            ` : null}

            ${server ? html`
                <div>
                    ${navStack.length > 0 ? html`
                        <nav class="breadcrumb">
                            ${navStack.map((frame, i) => html`
                                ${i > 0 ? html`<span class="breadcrumb-sep">›</span>` : null}
                                ${i < navStack.length - 1
                                    ? html`<a class="breadcrumb-link" onClick=${() => navTo(i)}>${frame.label}</a>`
                                    : html`<span class="breadcrumb-current">${frame.label}</span>`
                                }
                            `)}
                        </nav>
                    ` : null}

                    ${entries.length === 0 && !loading ? html`
                        <p style="font-size:.875rem;color:var(--text-dim);padding:.5rem 0">No items found.</p>
                    ` : null}

                    <ul class="tunein-list">
                        ${entries.map((entry, i) => html`
                            <li
                                key=${entry.location || i}
                                class="tunein-item"
                                onClick=${() => entry.isDir ? browseEntry(entry) : null}
                                style=${!entry.isDir ? 'cursor:default' : ''}
                            >
                                <${EntryLabel} name=${entry.name} description=${entry.type} />
                                ${entry.playable || entry.isDir ? html`
                                    <button
                                        class="tunein-play-btn"
                                        title="${entry.isDir ? 'Play folder' : 'Play'} on ${devices[deviceId]?.info?.name || deviceId}"
                                        disabled=${playbackBusy}
                                        onClick=${(e) => { e.stopPropagation(); playEntry(entry); }}
                                    >▶</button>
                                    <${PresetPicker}
                                        key=${presetTargetKey}
                                        onSave=${slot => savePresetFor(entry, slot)}
                                        mappedSlot=${mappedSlotFor(entry)}
                                        label=${entry.isDir ? 'Save folder as preset' : 'Save as preset'}
                                        wrapClass="library-preset-wrap"
                                        buttonClass="library-preset-btn"
                                        overlayClass="preset-picker-overlay"
                                    />
                                ` : null}
                                ${entry.isDir ? html`<span class="tunein-item-arrow">›</span>` : null}
                            </li>
                        `)}
                    </ul>

                    ${entries.length > 0 && entries.length < totalItems ? html`
                        <div class="library-more">
                            <button
                                class="btn-secondary"
                                onClick=${loadMore}
                                disabled=${loadingMore}
                            >${loadingMore ? 'Loading…' : 'Load more'}</button>
                            <span class="tunein-item-desc">
                                ${entries.length} of ${totalItems}
                            </span>
                        </div>
                    ` : null}
                </div>
            ` : null}

        </div>
    `;
}

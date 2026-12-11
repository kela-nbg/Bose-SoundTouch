import { useEffect, useRef, useState } from 'preact/hooks';
import { api } from './api.js';
import { trackMetadataIdentity, trackSkipExpectation, useDiscreteCommand } from './discreteCommand.js';
import { createLatestWinsScheduler } from './latestWinsScheduler.mjs';

const mediaSources = new Set(['STORED_MUSIC', 'SPOTIFY']);
const activeStates = new Set(['PLAY_STATE', 'PAUSE_STATE', 'BUFFERING_STATE']);
const readbackTimeout = 5000;

export function transportActions(target) {
    const now = target?.status?.nowPlaying;
    const source = now?.Source;
    const state = now?.PlayStatus;
    const actions = {};
    if (!mediaSources.has(source) || (now.ContentItem?.Source && now.ContentItem.Source !== source) ||
        !activeStates.has(state) || !Number.isSafeInteger(target.status.nowPlayingRevision)) return actions;

    if (state === 'PAUSE_STATE' && (now.TrackID || now.ContentItem?.Location || now.Track)) {
        actions.toggle = { action: 'play', key: 'PLAY' };
    } else if (state === 'PLAY_STATE') {
        actions.toggle = { action: 'pause', key: 'PAUSE' };
    }
    actions.stop = { action: 'stop', key: 'STOP' };
    if (state !== 'BUFFERING_STATE') {
        if (now.SkipPreviousEnabled === true || marker(now.SkipPreviousEnabled)) {
            actions.previous = { action: 'previous-track', key: 'PREV_TRACK',
                expected: trackSkipExpectation(now, true) };
        }
        if (now.SkipEnabled === true || marker(now.SkipEnabled)) {
            actions.next = { action: 'next-track', key: 'NEXT_TRACK',
                expected: trackSkipExpectation(now, true) };
        }
    }
    return actions;
}

function marker(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function confirmedVolume(target) {
    const level = target?.status?.volume?.ActualVolume;
    return validLevel(level) && Number.isSafeInteger(target?.status?.revision) ? level : null;
}

function validLevel(level) {
    return Number.isInteger(level) && level >= 0 && level <= 100;
}

export function muteAction(target, transport) {
    const muted = target?.status?.volume?.MuteEnabled;
    if (!transport || transport.group || !Number.isSafeInteger(target?.status?.revision) ||
        confirmedVolume(target) === null || typeof muted !== 'boolean') return null;
    return { action: muted ? 'mute-off' : 'mute-on', key: 'MUTE' };
}

async function readVerified(target, read, revisionField, getTarget, onReadback) {
    let timer;
    try {
        const response = await Promise.race([
            read(target.id),
            new Promise(resolve => { timer = setTimeout(resolve, readbackTimeout); }),
        ]);
        const current = getTarget();
        const { info, status } = response?.data || {};
        if (current?.identity !== target.identity || response?.success !== true ||
            info?.device_id !== target.hardwareId || status?.epoch !== target.status.epoch) return null;
        onReadback(target.id, status, info);
        const live = getTarget();
        if (live?.identity !== target.identity) return null;
        const latest = (live.status[revisionField] ?? -1) >= (status[revisionField] ?? -1)
            ? live.status : status;
        return Number.isSafeInteger(latest[revisionField]) &&
            latest[revisionField] > (target.status[revisionField] ?? -1) &&
            (latest.connectivity === 'online' || (!latest.connectivity && latest.isConnected === true))
            ? latest : null;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

export function createPrototypeVolume({ getTarget, onChange, onReadback, client = api, interval }) {
    let generation = 0;
    let identity;
    let draft = null;
    let submitted = null;
    let message = '';
    let disposed = false;

    function sync() {
        const target = getTarget();
        const next = disposed || confirmedVolume(target) === null ? undefined : target.identity;
        if (identity === next) return;
        generation++;
        identity = next;
        draft = submitted = null;
        message = '';
    }

    const scheduler = createLatestWinsScheduler({
        interval,
        async send(level, request) {
            sync();
            if (request.generation !== generation || !identity || disposed) return '';
            const target = getTarget();
            if (level === confirmedVolume(target)) return 'Volume confirmed';
            const timer = setTimeout(() => {
                sync();
                if (request.generation === generation && scheduler.getState().latestSequence === request.sequence) {
                    message = 'Volume response timed out. Waiting for the request to finish.';
                    onChange();
                }
            }, readbackTimeout);
            let failure;
            try {
                const response = await client.volume(target.id, level);
                if (response?.success !== true) {
                    // The direct API returns the JSON envelope without its HTTP status.
                    const definitive = response?.success === false &&
                        ['Device not found', 'Invalid volume level (0-100)'].includes(response.error);
                    failure = { definitive };
                }
            } catch (error) {
                failure = error;
            } finally {
                clearTimeout(timer);
            }
            if (disposed || request.generation !== generation || getTarget()?.identity !== target.identity) return '';
            const status = await readVerified(target, client.device, 'revision',
                () => !disposed && request.generation === generation ? getTarget() : null, onReadback);
            if (failure?.definitive) return 'Volume change failed';
            if (confirmedVolume({ status }) === level) return 'Volume confirmed';
            return failure ? 'Volume change failed or unverified' : 'Volume change unverified';
        },
        onResult(result, request) {
            sync();
            if (!request.isLatest || request.generation !== generation) return;
            submitted = null;
            message = result;
        },
        onStateChange: onChange,
    });

    return {
        sync,
        state() {
            sync();
            const confirmed = confirmedVolume(getTarget());
            return { confirmed, value: draft ?? submitted ?? confirmed, message, enabled: Boolean(identity) };
        },
        input(level) {
            sync();
            if (!identity || !validLevel(level)) return;
            draft = level;
            onChange();
        },
        commit(level) {
            sync();
            if (!identity || draft === null || !validLevel(level)) return;
            draft = null;
            if (level === (submitted ?? confirmedVolume(getTarget()))) {
                onChange();
                return;
            }
            submitted = level;
            message = 'Setting volume…';
            scheduler.queue(level, { generation });
        },
        cancel() {
            draft = null;
        },
        dispose() {
            disposed = true;
            scheduler.dispose();
        },
    };
}

export function usePrototypeTransport(device, getDevice, onReadback, verify) {
    const target = device.target;
    const transport = device.transport?.cardId === device.id ? device.transport : null;
    const [explicit, setExplicit] = useState(null);
    const inFlight = useRef(false);
    const groupCommand = useRef(false);
    const dispatch = useRef(null);
    const discreteStart = useRef(null);
    const discrete = useDiscreteCommand({
        deviceId: target?.id,
        status: target?.status,
        targetIdentity: target?.hardwareId,
        currentTargetIdentity: transport &&
            (!discreteStart.current || discreteStart.current.identity === transport.identity)
            ? target?.hardwareId : null,
        onStatusReadback(id, status, info) {
            const current = getDevice();
            if (current.target?.identity === target?.identity &&
                current.transport?.identity === transport?.identity) onReadback(id, status, info);
        },
    });
    useEffect(() => {
        if (discreteStart.current && discrete.command !== discreteStart.current.previous && !discrete.busy) {
            discreteStart.current = null;
        }
    }, [discrete.command, discrete.busy]);
    const isBusy = () => inFlight.current || Boolean(discreteStart.current) || discrete.busy;
    const text = explicit?.identity === transport?.identity ? explicit?.text : null;

    dispatch.current = (origin, name, renderedAction, previousStatus) => {
        const current = getDevice();
        if (!transport || origin?.identity !== transport.identity ||
            current.transport?.identity !== transport.identity || current.target?.identity !== target.identity ||
            isBusy()) return false;
        const action = name === 'mute' ? muteAction(current.target, current.transport)
            : transportActions(current.target)[name];
        const currentMedia = current.target.status.nowPlaying;
        const previousMedia = previousStatus.nowPlaying;
        if (!action || action.action !== renderedAction?.action ||
            (name !== 'mute' && currentMedia?.Source !== previousMedia?.Source) ||
            (action.action === 'play' && (currentMedia.TrackID !== previousMedia.TrackID ||
                trackMetadataIdentity(currentMedia) !== trackMetadataIdentity(previousMedia)))) return false;
        setExplicit({ identity: transport.identity, text: null });
        const invoke = async () => {
            inFlight.current = true;
            try {
                setExplicit({ identity: transport.identity, text: null, sending: true });
                return await api.keyChecked(target.id, action.key);
            } finally {
                inFlight.current = false;
                setExplicit(previous => ({ ...previous, sending: false }));
            }
        };
        if (action.action !== 'stop') {
            discreteStart.current = { identity: transport.identity, previous: discrete.command };
            const started = discrete.run(action.action, invoke, action.expected);
            if (!started) discreteStart.current = null;
            return started;
        }

        inFlight.current = true;
        setExplicit({ identity: transport.identity, text: 'Stopping playback…', sending: true });
        (async () => {
            let result = 'Stop command unverified';
            try {
                await api.keyChecked(target.id, action.key);
            } catch (error) {
                if (error?.definitive) result = 'Stop command failed';
            }
            if (result !== 'Stop command failed') {
                const status = await readVerified(current.target, api.deviceNowPlaying, 'nowPlayingRevision',
                    () => getDevice().transport?.identity === transport.identity ? getDevice().target : null,
                    onReadback);
                if (status?.nowPlaying?.PlayStatus === 'STOP_STATE' &&
                    status.nowPlaying.Source === current.target.status.nowPlaying.Source) result = 'Playback stopped';
            }
            inFlight.current = false;
            setExplicit({ identity: transport.identity, text: result });
        })();
        return true;
    };

    function run(origin, name, renderedAction, originId) {
        if (!origin || !transport || origin.identity !== transport.identity || isBusy() || !renderedAction) return false;
        groupCommand.current = Boolean(origin.group);
        inFlight.current = true;
        setExplicit({ identity: origin.identity, text: 'Verifying playback target…', sending: true });
        (async () => {
            const confirmed = await verify(originId, origin);
            inFlight.current = false;
            if (!confirmed || !dispatch.current(origin, name, renderedAction, target.status)) {
                setExplicit({ identity: origin.identity, text: 'Playback target could not be verified' });
            }
        })();
        return true;
    }

    return {
        busy: Boolean(explicit?.sending || discrete.busy),
        isBusy,
        isGroupBusy: () => groupCommand.current && isBusy(),
        text: text ?? discrete.statusText,
        run,
    };
}

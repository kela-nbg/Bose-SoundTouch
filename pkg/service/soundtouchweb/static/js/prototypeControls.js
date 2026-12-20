import { useEffect, useRef, useState } from 'preact/hooks';
import { checkedStatus, radioSlot, radioStream, resolveRadioSlot, sameStream, timedRead } from './prototypeContent.js';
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
    const stream = radioStream(now);
    if (stream && Number.isSafeInteger(target.status.nowPlayingRevision)) {
        if (state === 'PLAY_STATE') actions.stop = { action: 'stop', key: 'STOP', stream };
        if (state === 'PAUSE_STATE') actions.toggle = { action: 'play', key: 'PLAY', stream };
        return actions;
    }
    if (!mediaSources.has(source) || (now.ContentItem?.Source && now.ContentItem.Source !== source) ||
        !activeStates.has(state) || !Number.isSafeInteger(target.status.nowPlayingRevision)) return actions;

    if (state === 'PAUSE_STATE' && (now.TrackID || now.ContentItem?.Location || now.Track)) {
        actions.toggle = { action: 'play', key: 'PLAY' };
    } else if (state === 'PLAY_STATE') {
        actions.toggle = { action: 'pause', key: 'PAUSE' };
    }
    actions.stop = { action: 'stop', key: 'STOP' };
    if (state !== 'BUFFERING_STATE') {
        if (source === 'STORED_MUSIC') {
            const shuffle = ['SHUFFLE_OFF', 'SHUFFLE_ON'].indexOf(now.ShuffleSetting);
            if (shuffle >= 0) actions.shuffle = shuffle
                ? { action: 'shuffle-off', key: 'SHUFFLE_OFF', label: 'ShuffleOn' }
                : { action: 'shuffle-on', key: 'SHUFFLE_ON', label: 'ShuffleOff' };
            const repeat = ['REPEAT_OFF', 'REPEAT_ONE', 'REPEAT_ALL'].indexOf(now.RepeatSetting);
            if (repeat >= 0) actions.repeat = [
                { action: 'repeat-one', key: 'REPEAT_ONE', label: 'RepeatOff' },
                { action: 'repeat-all', key: 'REPEAT_ALL', label: 'RepeatOne' },
                { action: 'repeat-off', key: 'REPEAT_OFF', label: 'RepeatAll' },
            ][repeat];
        }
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
        const next = disposed || !target?.identity || confirmedVolume(target) === null || target.volumeRoute === null
            ? undefined : JSON.stringify([target.identity, target.volumeRoute?.identity]);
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
                const master = target.volumeRoute?.masterId;
                const response = master
                    ? await client.zoneMemberVolume(master, encodeURIComponent(target.hardwareId), level)
                    : await client.volume(target.id, level);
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
            sync();
            if (disposed || request.generation !== generation) return '';
            const status = await readVerified(target, client.device, 'revision',
                () => {
                    sync();
                    return !disposed && request.generation === generation ? getTarget() : null;
                }, onReadback);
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
            if (!identity || draft === null) return;
            const requested = draft;
            draft = null;
            if (level !== requested) {
                onChange();
                return;
            }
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

function contextKey(device) {
    const { target, transport, id } = device || {};
    const status = target?.status;
    if (!status || !target?.identity || !target.hardwareId || !target.id || !transport?.identity ||
        transport.cardId !== id || (!transport.group && transport.identity !== target.identity) ||
        (transport.group && !transport.members?.includes(target.hardwareId)) ||
        !Number.isSafeInteger(status.epoch) || status.epoch <= 0 ||
        !Number.isSafeInteger(status.nowPlayingRevision) ||
        (status.connectivity !== 'online' && (status.connectivity || status.isConnected !== true)) ||
        (status.nowPlaying?.DeviceID && status.nowPlaying.DeviceID !== target.hardwareId)) return null;
    return JSON.stringify([target.identity, target.id, target.hardwareId, status.epoch,
        transport.identity, id, Boolean(transport.group), transport.members]);
}

function stopped(now, stream) {
    if (now == null) return true;
    if (typeof now !== 'object' || Array.isArray(now) ||
        (now.PlayStatus && !['STOP_STATE', 'STANDBY'].includes(now.PlayStatus))) return false;
    if (now.Source && now.Source !== 'STANDBY') {
        return now.PlayStatus === 'STOP_STATE' && sameStream(stream, radioStream(now));
    }
    return !now.SourceAccount && !now.ContentItem?.Source && !now.ContentItem?.Location &&
        !now.ContentItem?.SourceAccount && !now.StationLocation && !now.TrackID && !now.Track && !now.StationName;
}

function providerPlay(target, stream) {
    const play = { RADIO_BROWSER: api.radioBrowserPlayChecked, TUNEIN: api.tuneInPlayChecked }[stream.Source];
    if (!play || stream.SourceAccount || (stream.Type && stream.Type !== 'stationurl')) return null;
    return () => play(target.id, { location: stream.Location, type: 'stationurl',
        name: stream.ItemName, containerArt: stream.ContainerArt });
}

async function radioCommand({ action, target, current, canSend, verify, onReadback }) {
    const { stream, resume } = action;
    const stopping = action.key === 'STOP';
    const failure = stopping ? 'Stop command unverified' : 'Station playback unverified';
    const read = async baseline => {
        const response = await timedRead(() => api.deviceNowPlaying(target.id));
        const status = checkedStatus(response, target);
        const live = current()?.status;
        if (!status || !live || !Number.isSafeInteger(status.nowPlayingRevision) ||
            status.nowPlayingRevision <= baseline || status.nowPlayingRevision < live.nowPlayingRevision ||
            status.revision < live.revision) return null;
        onReadback(target.id, status, response.data.info);
        const latest = current()?.status;
        return latest && latest.nowPlayingRevision <= status.nowPlayingRevision ? status : null;
    };

    const before = await read(target.status.nowPlayingRevision);
    const now = before?.nowPlaying;
    const matches = media => resume ? stopped(media, stream) :
        sameStream(stream, radioStream(media)) && media.PlayStatus === (stopping ? 'PLAY_STATE' : 'PAUSE_STATE');
    const changed = { text: 'Playback changed or could not be verified' };
    if (!before || !canSend() || !matches(now)) return changed;

    const native = media => sameStream(stream, radioStream(media)) &&
        (media.PlayEnabled === true || marker(media.PlayEnabled));
    const reconnect = resume && !native(now);
    let slot;
    if (reconnect) {
        const bank = await radioSlot(api, current(), stream, onReadback);
        if (!bank || (bank.id && resume.slot && (bank.id !== resume.slot.id || bank.key !== resume.slot.key))) {
            return { text: 'Preset changed or could not be uniquely verified' };
        }
        if (!matches(bank.status.nowPlaying) || !canSend()) return changed;
        slot = { id: bank.id, key: bank.key };
    }
    if (!await verify() || !canSend()) return { text: 'Playback target could not be verified' };
    const latest = current().status;
    if (!matches(latest.nowPlaying) || (resume && !reconnect && !native(latest.nowPlaying))) return changed;

    if (slot) {
        const confirmed = resolveRadioSlot(latest, stream);
        if (!confirmed || confirmed.id !== slot.id || confirmed.key !== slot.key) {
            return { text: 'Preset changed during target verification' };
        }
    }
    let send = () => api.keyChecked(target.id, action.key);
    if (reconnect) {
        send = slot?.id ? () => api.keyChecked(target.id, 'PRESET_' + slot.id) : providerPlay(target, stream);
        if (!send) return { text: 'Station restart unavailable' };
    }
    try {
        await send();
    } catch (error) {
        if (error?.definitive) return { text: stopping ? 'Stop command failed' : 'Station restart failed' };
    }
    if (!current()) return { text: failure };
    const after = await read(Math.max(before.nowPlayingRevision, current().status.nowPlayingRevision));
    if (!after || !current()) return { text: failure };
    if (stopping && stopped(after.nowPlaying, stream)) {
        // An existing slot is only a constraint on a future restart. STOP needs no bank request.
        const known = resolveRadioSlot(before, stream);
        const slot = known?.id ? { id: known.id, key: known.key } : null;
        return { text: 'Playback stopped', resume: { stream, slot, revision: after.nowPlayingRevision } };
    }
    return { text: !stopping && after.nowPlaying?.PlayStatus === 'PLAY_STATE' &&
        sameStream(stream, radioStream(after.nowPlaying)) ? 'Station playback confirmed' : failure };
}

function storedSkipText(skip, status) {
    const now = status.nowPlaying;
    if (now?.Source !== 'STORED_MUSIC') return null;
    if (status.nowPlayingRevision > skip.revision) {
        const before = skip.before;
        if (before.TrackID && now.TrackID ? before.TrackID !== now.TrackID :
            before.ContentItem?.Location && now.ContentItem?.Location ?
                before.ContentItem.Location !== now.ContentItem.Location :
                before.Track && now.Track && before.Track !== now.Track) return 'Track changed.';
        const position = trackSkipExpectation(now, true).previousPosition;
        if (skip.previous && position !== null && position < skip.position) return 'Playback position reset.';
    }
    return skip.previous ? 'Previous accepted. A second press may go back.' : 'Next accepted.';
}

export function usePrototypeTransport(device, getDevice, onReadback, verify) {
    const target = device.target;
    const transport = device.transport?.cardId === device.id ? device.transport : null;
    const [explicit, setExplicit] = useState(null);
    // The card hooks live above the route switch. Losing a binding even briefly
    // invalidates both the saved station and pending commands for that binding.
    const binding = useRef(null);
    const key = contextKey(device);
    if (binding.current?.key !== key) binding.current = { key };
    const owner = binding.current;
    const saved = owner.resume;
    if (saved && (target.status.nowPlayingRevision < saved.revision ||
        !stopped(target.status.nowPlaying, saved.stream))) owner.resume = null;
    const actions = key ? transportActions(target) : {};
    if (transport?.group && target?.status.nowPlaying?.Source === 'STORED_MUSIC') {
        delete actions.previous;
        delete actions.next;
    }
    if (owner.resume) actions.toggle = { action: 'play', key: 'PLAY', stream: saved.stream, resume: saved };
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
    const text = explicit?.skip
        ? explicit.owner === owner && key ? storedSkipText(explicit.skip, target.status) : null
        : explicit?.identity === transport?.identity ? explicit?.text : null;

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
        let skip;
        if (currentMedia?.Source === 'STORED_MUSIC' && (name === 'previous' || name === 'next')) {
            if (!key || contextKey(current) !== key || origin.group || current.transport.group) return false;
            skip = { previous: name === 'previous', before: currentMedia,
                revision: current.target.status.nowPlayingRevision, position: action.expected.previousPosition };
        }
        if (action.action !== 'stop') {
            discreteStart.current = { identity: transport.identity, previous: discrete.command };
            // Use native settle-on-write for stored skips. Keep the prior
            // metadata for event feedback without scheduling a status poll.
            const started = discrete.run(action.action, skip ? async () => {
                try {
                    const response = await invoke();
                    if (binding.current === owner && response?.success !== false) {
                        setExplicit({ identity: origin.identity, owner, skip });
                    }
                    return response;
                } catch (error) {
                    if (binding.current === owner) setExplicit({ identity: origin.identity,
                        text: error?.definitive ? 'Skip failed.' : 'Skip unverified.' });
                    throw error;
                }
            } : invoke, skip ? null : action.expected);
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
        if (origin.cardId !== transport.cardId || Boolean(origin.group) !== Boolean(transport.group)) return false;
        const storedSkip = target?.status.nowPlaying?.Source === 'STORED_MUSIC' &&
            (name === 'previous' || name === 'next');
        if (storedSkip && (origin.group || originId !== device.id || !key || binding.current !== owner ||
            contextKey(getDevice()) !== key)) return false;
        groupCommand.current = Boolean(origin.group);
        if (renderedAction.stream) {
            const current = () => {
                const live = getDevice();
                return key && binding.current === owner && contextKey(live) === key ? live.target : null;
            };
            const canSend = () => current() && (!renderedAction.resume || owner.resume === renderedAction.resume);
            if (!canSend()) return false;
            inFlight.current = true;
            setExplicit({ identity: origin.identity, text: 'Verifying station…', sending: true });
            radioCommand({ action: renderedAction, target: current(), current, canSend, onReadback,
                verify: () => verify(originId, origin) })
                .catch(() => ({ text: 'Station command unverified' }))
                .then(result => {
                    inFlight.current = false;
                    if (current()) owner.resume = result.resume;
                    setExplicit({ identity: origin.identity, text: result.text });
                });
            return true;
        }
        inFlight.current = true;
        setExplicit({ identity: origin.identity, text: 'Verifying playback target…', sending: true });
        (async () => {
            const confirmed = await verify(originId, origin);
            inFlight.current = false;
            if (!confirmed || (storedSkip && (binding.current !== owner || contextKey(getDevice()) !== key)) ||
                !dispatch.current(origin, name, renderedAction, target.status)) {
                setExplicit({ identity: origin.identity, text: 'Playback target could not be verified' });
            }
        })();
        return true;
    }

    return {
        actions,
        busy: Boolean(explicit?.sending || discrete.busy),
        isBusy,
        isGroupBusy: () => groupCommand.current && isBusy(),
        text: explicit?.skip ? text : text ?? discrete.statusText,
        run,
    };
}

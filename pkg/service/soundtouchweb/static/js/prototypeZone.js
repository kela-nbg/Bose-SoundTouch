// The leader must already be playing the source/account advertised by the
// speaker. The service repeats the capability check with live device reads.
function playingSource(target) {
    const { nowPlaying: now, sources, sourcesStale } = target.status;
    if (now?.PlayStatus !== 'PLAY_STATE' || typeof now.Source !== 'string' || !now.Source.trim() ||
        ['STANDBY', 'INVALID_SOURCE'].includes(now.Source) || sourcesStale ||
        (now.ContentItem?.Source && now.ContentItem.Source !== now.Source) ||
        (now.ContentItem?.SourceAccount && now.ContentItem.SourceAccount !== now.SourceAccount) ||
        (sources?.DeviceID && sources.DeviceID !== target.hardwareId) ||
        !Array.isArray(sources?.SourceItem)) return null;
    const matches = sources.SourceItem.filter(item => item?.Source === now.Source &&
        (!now.SourceAccount || item.SourceAccount === now.SourceAccount));
    if (matches.length !== 1 || matches[0].MultiroomAllowed !== true) return null;
    return [now.Source, matches[0].SourceAccount || ''];
}

// The detail API excludes the master from members. Accept only the physical
// two-speaker shape, with the same roles reported independently by both.
export function pairZoneRead(data, targets, index) {
    if (!Array.isArray(data?.members)) return undefined;
    const current = targets[index];
    if (data.isStandalone === true && data.isMaster === false && data.isSlave === false &&
        data.members.length === 0 && !data.master &&
        (!data.masterHwId || data.masterHwId === current.hardwareId) &&
        (!data.masterIp || data.masterIp === decodeURIComponent(current.id))) return null;

    const leaderIndex = targets.findIndex(target => target.hardwareId === data.masterHwId);
    if (leaderIndex < 0 || data.isStandalone !== false || data.isMaster !== (index === leaderIndex) ||
        data.isSlave !== (index !== leaderIndex) || data.members.length !== 1) return undefined;
    const leader = targets[leaderIndex];
    const member = targets[1 - leaderIndex];
    const matches = (entry, target) => entry?.kind === 'speaker' &&
        entry.controlId === decodeURIComponent(target.id) &&
        entry.hardwareId === target.hardwareId && entry.deviceIds?.length === 1 &&
        Array.isArray(entry.deviceIds) && entry.deviceIds[0] === target.hardwareId &&
        entry.available === true && entry.connectivity === 'online';
    if (data.masterIp === decodeURIComponent(leader.id) && matches(data.master, leader) &&
        matches(data.members[0], member)) return leaderIndex;
    return undefined;
}

export function pairTopology(targets, claims, reads) {
    if (!targets.every(Boolean)) return undefined;
    if (claims.length === 0 && reads[0] === null && reads[1] === null) return null;
    if (claims.length > 1) return undefined;
    const [claim] = claims;
    const leader = claim ? targets.findIndex(target => target.hardwareId === claim.leader) : reads[0];
    if (leader !== 0 && leader !== 1) return undefined;
    if (claim && (claim.members.length !== 2 ||
        !targets.every(target => claim.members.includes(target.hardwareId)))) return undefined;
    return reads[0] === leader && reads[1] === leader ? leader : undefined;
}

function candidatesMatch(response, targets) {
    const data = response?.data;
    if (response?.success !== true || !data || typeof data !== 'object' || Array.isArray(data)) return false;
    return targets.every(({ id, hardwareId }) =>
        data[decodeURIComponent(id)]?.info?.device_id === hardwareId &&
        Object.values(data).filter(candidate => candidate?.info?.device_id === hardwareId).length === 1);
}

async function bounded(operation, timeout) {
    let timer;
    try {
        return await Promise.race([
            Promise.resolve().then(operation),
            new Promise(resolve => { timer = setTimeout(resolve, timeout); }),
        ]);
    } catch {
        return undefined;
    } finally {
        clearTimeout(timer);
    }
}

export function createPrototypeZone({
    api, getContext, onChange, acceptReads, refresh, timeout = 5000,
    pause = () => new Promise(resolve => setTimeout(resolve, 350)),
}) {
    let busy = false;
    let message = '';
    let pendingLeader;
    let confirmedTopology;
    let stopped = false;

    function state() {
        const { targets, topology: known } = getContext();
        const topology = targets.length === 2 && targets.every(Boolean) ? known : undefined;
        const eligible = topology === null ? targets.map(playingSource) : [];
        return {
            topology, busy,
            message: confirmedTopology === undefined || topology === confirmedTopology ? message : '',
            pendingLeader: busy ? pendingLeader : undefined,
            actions: busy ? [] : topology === null
                ? eligible.flatMap((source, leader) => source ? [{
                    leader, key: JSON.stringify([targets.map(target => target.identity), leader, eligible]),
                }] : [])
                : topology === undefined ? [] : [{
                    leader: topology, remove: true,
                    key: JSON.stringify([targets.map(target => target.identity), topology, 'remove']),
                }],
        };
    }

    async function run(key) {
        const action = state().actions.find(candidate => candidate.key === key);
        if (stopped || !action) return;
        const { targets: latestTargets, generation, zoneGeneration } = getContext();
        const targets = [...latestTargets];
        const { leader, remove } = action;
        const [master, member] = [targets[leader], targets[1 - leader]];
        const current = () => {
            const latest = getContext();
            return !stopped && latest.generation === generation &&
                latest.targets.every((target, index) => target?.identity === targets[index].identity);
        };
        const read = () => Promise.all(targets.map(target => api.zone(target.id)));
        const expected = remove ? leader : null;
        const wanted = remove ? null : leader;
        const matching = (replies, topology) => replies?.every((reply, index) =>
            reply?.success === true && pairZoneRead(reply.data, targets, index) === topology);
        pendingLeader = leader;
        confirmedTopology = undefined;
        busy = true;
        message = remove ? 'Checking before ungrouping…' : 'Checking before grouping…';
        onChange();
        try {
            const preflight = await bounded(() => Promise.all([
                read(), api.zoneCandidates(master.id),
            ]), timeout);
            const latest = getContext();
            if (!current() || latest.zoneGeneration !== zoneGeneration || latest.topology !== expected ||
                (!remove && JSON.stringify(latest.targets.map(playingSource)) !==
                    JSON.stringify(targets.map(playingSource))) ||
                !matching(preflight?.[0], expected) || !candidatesMatch(preflight?.[1], targets)) {
                if (current() && latest.zoneGeneration === zoneGeneration) {
                    if (preflight?.[0]) acceptReads(preflight[0]);
                    else refresh();
                }
                message = 'Grouping check failed. Verify both devices and try again.';
                return;
            }

            // Removing the named member avoids clearing an entire zone if a
            // different controller adds a third speaker after the checks.
            const write = Promise.resolve(remove
                ? api.zoneRemove(master.id, member.id) : api.zoneAdd(master.id, member.id))
                .then(reply => ({ reply }), () => ({}));
            acceptReads();
            message = remove ? 'Ungrouping…' : 'Grouping…';
            onChange();
            const result = await bounded(() => write, timeout);
            if (stopped) return;
            if (!result) {
                message = 'Group request timed out. Waiting for the request to finish.';
                onChange();
                await write;
                // Keep the command guard while the original request is open.
                if (current()) {
                    acceptReads();
                    const replies = await bounded(read, timeout);
                    if (current()) acceptReads(replies);
                }
                message = 'Group request timed out. Check the current relationship.';
                return;
            }

            let confirmed = false;
            for (let attempt = 0; attempt < 3 && current(); attempt++) {
                if (attempt) await pause();
                if (!current()) break;
                const replies = await bounded(read, timeout);
                if (!current()) break;
                acceptReads(replies);
                confirmed = matching(replies, wanted) && getContext().topology === wanted;
                if (confirmed) break;
            }
            if (result.reply?.success === false) {
                message = 'Group request failed. Check the current relationship.';
            } else if (confirmed) {
                confirmedTopology = wanted;
                message = wanted === null ? 'Devices ungrouped.' : 'Devices grouped.';
            } else {
                message = 'Group change could not be confirmed.';
            }
        } catch {
            if (current()) acceptReads();
            message = 'Group change could not be confirmed.';
        } finally {
            if (!stopped && !current()) refresh();
            busy = false;
            if (!stopped) onChange();
        }
    }

    return { state, run, stop() { stopped = true; } };
}

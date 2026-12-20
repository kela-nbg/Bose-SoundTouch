# DiskStation and STORED_MUSIC delta matrix

The comparison uses local Git objects for gesellix/Bose-SoundTouch v0.141.0 (`c06e77d3164a4b7ae46560fdb1c37f6315e7b2cd`, O) and PR24 base (`1357ce76766dea768513c60884ac67733785e50d`, B). The reviewed candidate (C) is `875a2f3290eacc828eaeff0a4f3c736c7b5cb36a`. Its Git tree for `pkg/service/soundtouchweb` is `4f11e8cbd21e8a1386a694473df90de5942cae7e`. This revision changes only the matrix. Paths below are relative to `pkg/service/soundtouchweb` and its `static/js` directory. P denotes `prototypeLibrary.js`, L denotes `components/Library.js` and H denotes `handler_library.go`.

| Topic | Reused native path from O | Change from B to C | Justified difference from O and reason |
|---|---|---|---|
| Server list | L loadServers → api.libraryServers → H storedMusicServers | Shared P serverListing waits up to 12 s and rejects malformed snapshots | Prototype opens a sole registered READY server. A timeout, transport error or malformed list leaves availability unknown. Only a valid list can establish absence or non-READY. |
| Refresh | L refreshServers → H HandleRefreshLibraryServers | Shared 20 s limit includes notification and 1.5 s settle | Physical target and epoch guard the prototype POST. Recovery and relay use list GET. |
| Discovery | L discover → api.libraryDiscover → H HandleDiscoverLibraryServers | Shared 15 s limit allows the six-second scan | Prototype hides registered UDNs and discards results after navigation. |
| Register | H registerStoredMusicAccount → AddStoredMusicAccount → NotifySourcesUpdated | Removed epoch-based suppression. One account write, including the native 1024 success case, then best-effort notification when ID is known. ID lookup uses H boseDeviceID. | H verifyLibraryWrite still precedes registration. Failed notification leaves registration successful with refreshed=false. Prototype re-lists without a second notification. |
| Remove | L removeServer → libraryRemoveServer | Unchanged | Explicit confirmation, current list membership, encoded account and guarded DELETE prevent stale edits. |
| Navigation and paging | L openServer, browseLevel, loadMore → libraryBrowse → H HandleLibraryBrowse | P browsePage waits up to 30 s. Both views handle missing responses. In L, browseLevel clears loading and loadMore clears loadingMore before their failure returns. | Opaque speaker tokens, one-based offsets and empty-page termination are shared. Prototype keeps per-card history and request ownership. |
| Snapshot and recovery | L loadServers and browseLevel | Preserve matching rows read-only during owner refresh and same-folder reload, including failures. A successful browse replaces them. | Prototype binds snapshots to navigation and speaker. Offline relay needs matching registered READY accounts. No relay playback or edits. |
| Single track, directory and auto-next | L playEntry → libraryPlayChecked → H HandlePlayLibrary | Same select payloads as B. Added synthetic second-child regression. | Explicit folder action uses dir. Speaker owns sequencing. No synthetic offset, timer-driven select or client queue. |
| Confirmation | components/ContentPlaybackCommand.js → useDiscreteCommand | Fixed legacy clear effect after hook extraction. Exact StationLocation can supply an absent item token. A conflicting item wins over station evidence. Late events can resolve an unverified command within the same session. | P LibraryPlayback checks account, source, parent, hardware, ownership, epoch and increasing revisions before generic matching. Definitive refusals stay failed. No title-only matches. |
| Previous and Next | discreteCommand.js run, settlesOnWrite → api.keyChecked | prototypeControls.js now runs stored skips through the unchanged native hook with no polling expectation. One checked key per verified press. | Prior track and position stay local for live feedback. Acceptance releases the lock. A first PREV can reset position on the same track. A second verified press sends its own key. Only newer track evidence establishes a track change. No automatic second PREV. |
| Library write binding | api.js libraryAddServer, libraryRefreshServers, libraryRemoveServer and libraryPlayChecked | Unchanged from B | libraryHeaders supplies hardware and epoch when available so the backend can reject a stale prototype target. |
| Target and group safety | Native key endpoint takes device ID and key | Zone verification remains bounded at 5 s. No additional skip status GET. | keyChecked has no epoch or standalone binding. Reusing an earlier Zone response would miss a newly joined group. Library writes retain live backend checks for the dispatch race. |
| Presets | L savePresetFor and PresetPicker | Unchanged | Shared named item and verifyPresetEdit preserve bank checks. Prototype also checks current session and blocks cached edits. |
| Artists and artwork | H HandleLibraryBrowse and speaker metadata | Unchanged | Keep B artistName mapping and per-entry filtering. Artwork enrichment supplies no playback identity. |

## Evidence for C

KEW2 task `KEW2-20261220-3e82c94d` identifies the task across revisions. The following records have different scopes.

| Evidence | Observed outcome | Limits |
|---|---|---|
| Runner | Local HEAD matches C. The B-to-C diff includes this document, four JavaScript files, the Go handler and two test files. | The supplied task omits the historical Runner run ID, profile, detailed outcomes and receipt hash. |
| KEW2 test Verifier | The review request explicitly records `go_outcome=passed` in the test receipt. | The Verifier run ID, exact check profile, remaining check results and receipt hash are absent from the supplied materials. Go is unavailable for a local rerun. |
| Independent source comparison | The review request records a separate independent comparison. The loading concern was false. In C, L lines 268–269 and 290–291 clear the respective flags before returning on failure. | This source review is separate from KEW2 receipts. The task supplies no itemized reviewer verdict for the other differences. The classifications above are the matrix author's assessment. |
| Local frontend regression on C | Node v24.24.0 passed 389 tests across 31 files individually, with zero failures, skips or cancellations. The aggregate run passed all 31 files. | Fixtures and simulated events cover library operations, recovery, command feedback, presets and topology. They cannot establish live speaker behavior or full legacy browser behavior. |

To reproduce the frontend checks from `pkg/service/soundtouchweb`, run `node --test frontend_test/*.test.mjs` and `for file in frontend_test/*.test.mjs; do node "$file" || exit 1; done`. The local `git diff --check` from B to C passed.

## Unresolved items

- **Evidence** — The historical run identifiers, exact profiles and receipt hashes require the original task records. The Git tree identifies code and tests only. A future documentation commit will have its own identity.
- **Timing and recovery** — UI deadlines discard late replies. Dispatched requests can finish after timeout. There is no automatic retry. NAS latency, physical double-press timing and skip outcomes without fresh feedback remain unmeasured.
- **Release** — Review requested this documentation correction. Final approval, merge, build, deployment and technical healthcheck have no evidence here. Jan’s ST10 UAT remains separate. No hardware effect is claimed.

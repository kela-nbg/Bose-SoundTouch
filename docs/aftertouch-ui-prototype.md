# AfterTouch device overview prototype

Open `/app/?ui=prototype` on an isolated AfterTouch service. The overview
always shows **SoundTouch 10** and **SoundTouch Wireless Link**. Device details
and source pages use those same cards and follow their live state. The card
links, back links and browser history use stable routes. Device details show
the physical presets and advertised sources for the selected speaker. Source
pages remain read-only previews.

## Isolated runtime configuration

Set the hardware IDs for the isolated service origin in the browser's
developer console, then reload the prototype in that tab. Replace the two
placeholder strings locally with the exact IDs reported by the inventory.

```js
sessionStorage.setItem('aftertouch.prototype.hardwareIds', JSON.stringify({
    'soundtouch-10': '<SoundTouch 10 hardware ID>',
    'wireless-link': '<SoundTouch Wireless Link hardware ID>',
}));
location.reload();
```

Keep these values in the isolated browser session. Clear the setting with
`sessionStorage.removeItem('aftertouch.prototype.hardwareIds')` and reload
when finished. Use `/app/` for the standard interface.

## Live data

The prototype uses the existing device inventory API and shared status
WebSocket. It accepts a fresh snapshot after reconnect and resyncs when the tab
returns to the foreground. Device epochs and revisions order updates, and live
messages supersede pending inventory reads. The card states include
Unconfigured, Missing, Unknown, Offline and Stale. Unknown includes ambiguous
hardware ID matches. Stale includes loss of the live connection after an
inventory has been loaded.

Playback metadata and volume come from the speaker's status. Standby and
missing playback have their own presentation. The multiroom line uses the
master's live zone membership and reads the existing zone endpoint when needed
to confirm a speaker's relationship. It shows Common zone, Separate or Unknown,
with the reported leader name when available.

## AT-03 controls

The overview shows reachability, playback, confirmed individual volume and
links to device details. Playback, mute and volume controls are available in
device detail. Playback and mute buttons use SVG symbols with accessible
action labels, visible keyboard focus and 44px touch targets. Command state
stays in memory across navigation. Controls require a fresh, unique,
online, directly addressable device. Stereo projections and pending identities
disable control. In a common zone, both device details share one pending
guard and send transport to the verified leader. Each detail indicates that
playback affects the whole zone. Transport requires confirmed standalone or common-zone
membership, rechecked through the existing zone endpoint before dispatch.
Unknown or conflicting topology and leaders outside the configured cards
disable transport. Muting requires a confirmed standalone speaker and a
boolean live mute field with a valid volume reading.

| Live source | Play / Pause | Stop | Previous / Next |
| --- | --- | --- | --- |
| `STORED_MUSIC`, `SPOTIFY` | Resume a paused, identified item or pause confirmed playback | Active, paused or buffering playback | Each direction needs its own live skip flag and a stable playback state |
| `RADIO_BROWSER`, `TUNEIN`, `LOCAL_INTERNET_RADIO` | Disabled | Disabled | Disabled |
| `BLUETOOTH`, `AUX`, `PRODUCT`, `AIRPLAY`, other or unknown input | Disabled | Disabled | Disabled |
| Standby, missing or conflicting source | Disabled | Disabled | Disabled |

The matrix uses the existing SoundTouch transport key contract and the
repository's measured media-library and Spotify capability fields. These
observations are from the SoundTouch 10. The prototype also requires the
corresponding live state from the selected target. A stopped item cannot be
resumed by this prototype because Play is limited to the currently paused
item. Play, Pause, Stop and skips use explicit transport keys.
[Key Controls](content/docs/reference/KEY-CONTROLS.md),
[Player Source Behaviour](content/docs/reference/PLAYER-SOURCE-BEHAVIOUR.md),
[Troubleshooting](content/docs/guides/TROUBLESHOOTING.md).

Individual volume uses the existing direct speaker endpoint and the confirmed
`ActualVolume` in the range 0–100. The number tracks the thumb immediately.
A native range change commits the gesture, and the per-device scheduler
serializes and coalesces commits. While an edit is pending, the interface
continues to show the last confirmed value separately. Readback goes through
the shared revision-ordered status. A slow write reports a timeout while
holding its place in the device's request order. The direct volume API can
return a failure without an HTTP classification, so the prototype checks
readback and reports uncertainty when it cannot verify the result. Commands
have no automatic write retries and live only in memory. Navigation discards
an unfinished drag. See AT-05 below for physical presets and source previews.

## Local verification and handoff

Run the full frontend suite with `make test-frontend`. For per-case output and
the default-entry regression, run:

```sh
node --test --test-isolation=none \
  pkg/service/soundtouchweb/frontend_test/prototypeControls.test.mjs \
  pkg/service/soundtouchweb/frontend_test/prototypeLiveState.test.mjs \
  pkg/service/soundtouchweb/frontend_test/prototypeNavigation.test.mjs
```

| AT-03 simulated case | Coverage |
| --- | --- |
| T01 | Fresh and unique target, unavailable states and stereo exclusion |
| T02 | Play resumes a known paused item and Pause uses its own key |
| T03 | Stop and independent directional skip capability by source |
| T04 | Boolean mute readback and standalone guard |
| T05 | Immediate draft, final change, upper bound and duplicate event |
| T06 | Live and write results during an active drag |
| T07 | Ordered, coalesced keyboard commits |
| T08 | Independent device writes and the lower bound |
| T09 | Definitive failure, resync and no retry |
| T10 | Timeout and late confirmation |
| T11 | Ambiguous write failure with matching readback |
| T12 | Older or wrong-device readback |
| T13 | Queued work and draft invalidated on target loss |
| T14 | Verified common-zone leader and distinct individual targets |
| T15 | Contradictory claims, membership and external leaders |
| T16 | Shared pending guard, click verification and one leader POST across renders |
| T17 | Live loss, foreground resync and contradictory zone readback |
| T18 | Cancellation and disposal without submitting an unfinished gesture |
| T19 | Read-only overview, detail SVG controls and labelled range, and the opt-in entry point |

The AT-02 live-state and navigation suites still cover inventory, routes,
reconnect, metadata, zone presentation, and default entry selection. AT-03
verification uses simulated responses. Physical device playback and volume,
iOS Safari touch and keyboard behaviour, mobile and desktop screenshots, and
an isolated preview are pending a separately authorized window. Verify
supported transport on both devices, standalone mute, common-zone leader
dispatch, individual volume in a zone, standby, offline recovery, navigation
and foreground resync in that window.

## AT-04 overview grouping

The panel below the two cards shows Separate, Grouped, or Unknown. A confirmed
leader has an accent border and a filled diamond. A confirmed member has a
subdued border and an outlined diamond. Screen readers get the role with the
device name. Grouping requires a live inventory and matching zone reads for
the two configured physical speakers. A single eligible playing speaker is
suggested as leader. If both are eligible, choose the leader by name. Ungroup
removes the confirmed member from the confirmed leader's zone. Detail retains
AT-03 leader-only transport and individual volume. Transport pauses during a
pending grouping request. Individual volume remains available under its
existing per-device guards.

Eligibility uses AT-02 now-playing and source inventory. The leader must
already be in `PLAY_STATE`, with one unambiguous source/account entry that
advertises `MultiroomAllowed` and an inventory that is fresh. The existing
add handler reads the leader's current now-playing and source inventory again
and checks its source type, optional account, and `MultiroomAllowed` before
writing. Standby and invalid sources are rejected by the handler. Paused,
buffering and stopped sources are excluded in the prototype. The observed
contract is capability-based, so a source label alone cannot establish
support. The prototype sends no source selection or playback command when
grouping.

The frontend uses the published role flags and physical speaker identities
from `GET …/zone` on both devices, plus the raw registry identities from
`GET …/zone/candidates`. Both reads must agree with the intended action and any
relevant live master claim. Candidates can include unrelated speakers, but
each configured hardware ID must have exactly one registry entry matching
its current control address. Groups involving other speakers, stereo
projections and contradictory or incomplete roles are unavailable.

Each click runs one preflight with a five-second deadline and sends at most
one add or targeted remove. Remove uses the existing targeted member
endpoint because dissolving the leader's zone could also remove another
speaker added concurrently. The existing API has no atomic comparison
against the topology observed by the browser. The service rechecks the
leader's role and, when removing, the named member. There is still a race
between independent reads and writes by another controller.

After a response, the browser checks both speakers up to three times, with
a five-second limit per check and a short delay between checks. A timeout is
shown while the original request is open, and the command guard stays in
place until that request settles. The browser then reads back with a bounded
check. A connection or target change invalidates pending evidence. Reload
starts with fresh reads and sends no queued commands. There are no automatic
mutation retries or compensating writes.

### Simulated verification

Run `make test-frontend` for the frontend suites or use this command for the
individual AT-04 cases.

```sh
node --test --test-isolation=none pkg/service/soundtouchweb/frontend_test/prototypeZone.test.mjs
```

| Case | Coverage |
| --- | --- |
| T01 | Confirmed standalone pair and unique eligible leader |
| T02 | Explicit choice between two eligible leaders |
| T03 | Standby, pause, stop and buffering block grouping |
| T04 | Unsupported, stale, conflicting and ambiguous source capability |
| T05 | One add and bilateral confirmation |
| T06 | Targeted removal via the displayed leader |
| T07 | Third parties, stereo and unavailable or incomplete members |
| T08 | Partial, contradictory and conflicting topology |
| T09 | Missing, swapped and duplicate candidate identities |
| T10 | External topology change before dispatch |
| T11 | Freshness and identity loss before dispatch |
| T12 | Playback eligibility changes before dispatch |
| T13 | Duplicate clicks during preflight and write |
| T14 | Rejection without retry |
| T15 | Timeout, guard and late readback |
| T16 | Bounded confirmation without rollback |
| T17 | Lost reply or connection |
| T18 | Disposal and reload without replay |
| T19 | Shared live state, leader transport and distinct volume targets |
| T20 | Overview placement, confirmed role markers, grouping labels, detail controls and default entry point |

No real-device commands were sent during AT-04 verification. Firmware-specific
source eligibility, member playback transitions, last-member removal,
propagation delay and the behavior of both physical models during an external
race still need a separately authorized two-device session. Browser checks
on physical mobile devices are also pending.

To back out the frontend change, revert the AT-04 commit. A code revert
does not change physical zone membership. Any later device recovery requires
a separately authorized observation of both roles and an explicit targeted
operation against the confirmed current topology.

## AT-01 screenshots

These captures document the earlier fixture-based prototype.

![AT-01 prototype overview at mobile viewport](screenshots/aftertouch-ui-mobile.png)

![AT-01 prototype overview at desktop viewport](screenshots/aftertouch-ui-desktop.png)

## AT-05 physical presets and music sources

The device detail shows the zone role and physical slots 1–6 in a three-column
grid of equal-size buttons. Each button reserves space for artwork or a source
icon, title, source, availability and the active label. Long titles and source
labels are visually truncated while their full text remains accessible.
A successful checked bank read can establish that a slot is empty.
Unavailable covers failed reads and occupied slots without a matching ready
source. Unknown covers loading, stale or uncertain device state, and
unverified source availability. An active marker requires a unique match
between the bank and live now-playing by source, account and content
location. Only that confirmed slot receives the persistent accent, visible
**Active** label and accessible current-state marker. Unknown slots and
duplicate matches have no marker. Source-only items may be selected when their source is verified,
but their playback can remain unverified.

An explicit slot click re-reads `GET /presets` with the physical hardware ID
and connection epoch headers, checks the slot and ready source again, and
re-reads zone membership before sending one checked `PRESET_n` key request
to that speaker. Selection requires evidence that the speaker is standalone.
Both the leader and member of a verified zone have disabled preset buttons
because preserving the group during preset playback has yet to be verified.
Confirmation uses newer now-playing evidence and at most one now-playing
readback. A slow write holds the selection guard until it settles. A refusal,
timeout, connection loss, or navigation never triggers automatic replay.

Sources come from the selected device's advertised inventory on the shared
live connection. Ready RadioBrowser and Bluetooth rows open their preview
with a back link to the same device. The library row opens the AT-06 browser. Other advertised
sources show their availability and have a **Not integrated** label. Opening a
preview sends no device command. The physical bank is read on detail entry or
fresh target acquisition and again on selection, with no background polling.
A failed bank read leaves the source list independent. Responses from a
previous route or device connection are discarded.

### Local simulation

Run the new AT-05 block, then the existing AT-02–04 and route regression block.

```sh
node --test --test-isolation=none pkg/service/soundtouchweb/frontend_test/prototypeContent.test.mjs
node --test --test-isolation=none pkg/service/soundtouchweb/frontend_test/prototype{Navigation,LiveState,Controls,Zone}.test.mjs
```

| Cases | Simulated evidence |
| --- | --- |
| T01–T04 | Six numbered slots, empty firmware placeholders, invalid or duplicate banks, and unique active content |
| T05–T07 | Per-device source inventory, source and account activity, and device-preserving preview navigation |
| T08–T10 | Checked identity and epoch headers, reversed response order, isolated error, and newer live bank precedence |
| T11–T12 | Explicit selection, duplicate click suppression, one physical key, and newer readback |
| T13–T15 | Invalid or changed slot, contradictory zone, and target loss before dispatch |
| T16–T17 | Stale source and group leader/member selection disabled |
| T18 | Refusal, timeout, lost response, wrong identity or epoch, and navigation during readback without replay |
| T19 | Detail-only role and panels, three-column layout, and source links with no mutation handler |
| Review | Fixed tile tracks, ellipsis with full title text, separate focus and disabled styles, and active-marker checks for unique, unknown, duplicate and pending states |

Local verification used synthetic inventory, socket events, zone and bank
replies, and mocked key requests. Actual hardware, browser rendering, firmware
source and preset payloads, and zone preservation during activation were outside
this verification. A separate authorization is required before issuing a
device command during a live check. Read-only verification can compare source
and slot data for both speakers and check what the detail shows while
switching routes and reconnecting.

To roll back AT-05, revert its single commit. The change has no persisted data
or migration to reverse. Removing `ui=prototype` from the URL opens the default
player.

## AT-06 DLNA music library

Open **Music library** from a device's source list. **Browse music library**
also provides access when the source list has no ready library row. Both
links retain the selected device. The browser auto-opens a sole ready server
on the first successful server listing for that route and connection. Use
**Servers** to choose a different server, **Back** for the parent, **Root**
for the server root, or a breadcrumb to jump to an ancestor. This folder
history stays in the library view. The page's back link returns to the
device. The AT-03 controls stay mounted as the user browses. They use the
same verified transport routes and individual volume behavior as device
detail.

| Operation | Existing API and payload |
| --- | --- |
| List and manually refresh | `libraryServers` reads `GET /api/control/devices/{id}/library/servers`. The speaker reports registered servers as UDN, name and readiness. |
| Browse and paginate | `libraryBrowse` reads `GET /api/control/devices/{id}/library/browse` with `account=<udn>/0`. Root uses an empty location. Folder navigation sends the returned `location` and `type`. Additional pages use the 1-based `start` after the last loaded entry. |
| Play an item | An explicit media-row Play button invokes `libraryPlayChecked`, a `POST /api/control/devices/{id}/library/play` with `account`, `location`, `type`, and `name`. |
| Verify playback | The AT-03 guard re-reads `GET /api/control/devices/{id}/zone` before dispatch. One `GET /api/control/devices/{id}/now-playing` supplies readback, which must show the same hardware ID and connection epoch, a newer now-playing revision, and the matching playing `STORED_MUSIC` account and location. |

The browser uses the speaker's opaque location tokens as returned. Browse
provides the display name, item type, folder/playable flags and account.
The current response has no separate artist, album, duration or artwork
fields. The API has no library search operation, so the filter applies to
loaded entries within the current folder. **Load more** advances by the
unfiltered number of loaded entries and stops on an empty page. Server
listing, empty folders, unavailable speakers and failed reads have distinct
states. **Refresh servers** repeats the GET and reloads the open folder if
its server is still ready. A failed folder read can be retried in place.
Registration, removal and the legacy speaker source-refresh POST remain
outside the prototype library.

Folders open for browsing. Playback requires a playable media item with a
location and a verified standalone target. Both zone leaders and members,
as well as speakers with uncertain membership, have disabled library Play
buttons. Group preservation through a library selection is unverified.
The library sends no ungroup command. A definitive rejection is displayed
as such. An ambiguous write outcome gets one readback and remains
unverified if the response lacks matching evidence. The operation stays busy
until the write settles and never retries automatically. Late reads from
previous folders, devices and connections cannot repopulate the current
view. The library uses the existing live state connection and does not
schedule polling.

### Verification and rollback

Local simulation passed in three blocks, with 143 tests total.

```sh
node --test --test-isolation=none pkg/service/soundtouchweb/frontend_test/prototypeLibrary.test.mjs
node --test --test-isolation=none pkg/service/soundtouchweb/frontend_test/prototype{Navigation,LiveState,Controls,Zone,Content}.test.mjs
node --test --test-isolation=none pkg/service/soundtouchweb/frontend_test/{api,presets,presetMove,sourceAvailability,nowPlaying,stationBrowsers,contentLocation}.test.mjs
```

| Cases | Simulated evidence |
| --- | --- |
| T01–T04 | Device context, sole-server auto-open, explicit selection and read-only refresh |
| T05–T11 | Nested opaque locations, back/root/server selection, paging and local metadata filter |
| T12–T14 | Empty/error/offline states, transient browse failure recovery and stale response disposal |
| T15–T19 | Explicit guarded playback, confirmed readback, duplicate suppression, grouped/unknown targets and preflight races |
| T20–T23 | Definitive and ambiguous failures, readback mismatch, late completion and shared Library and AT-03 integration |

The supplied device observations report that DiskStation was already
registered and its root browsed successfully on both SoundTouch devices.
One transient HTTP 500 recovered. FRITZ and AFTS were observed through
discovery only, with no configuration changes. This worktree verification
used local fixtures. It did not repeat the hardware observations or send
real playback, transport, volume, registration or grouping commands.
Firmware-specific playback readback and browser layout on hardware remain
untested.

Revert the AT-06 commit to roll back the prototype Library route. There is
no stored frontend state or migration to reverse. Removing
`ui=prototype` from the URL opens the default player.

# AfterTouch device overview prototype

Open `/app/?ui=prototype` on an isolated AfterTouch service. The overview
always shows **SoundTouch 10** and **SoundTouch Wireless Link**. Device details
and source pages use those same cards and follow their live state. The card
links, back links and browser history use stable routes. Device details show
the physical presets and advertised sources for the selected speaker. The music library and web radio pages use the selected device context.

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
with a back link to the same device. The library row opens the AT-06 browser. Internetradio is covered under AT-07 below. Other advertised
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
history also works with browser Back and Forward. Each entry keeps the
device, server UDN and opaque folder path in browser history state. Returning
to an entry re-reads the folder and restores its vertical scroll position
when the reloaded content is tall enough. The history does not restore
loaded pages beyond the first, the folder filter or scroll after a full
reload. The page's back link returns to the device.

The sticky **Speaker controls** summary stays reachable while browsing.
Expand it to use the existing AT-03 transport and individual volume
controls. The expanded panel scrolls within a capped height on short and
mobile viewports.

| Operation | Existing API and payload |
| --- | --- |
| List and manually refresh | `libraryServers` reads `GET /api/control/devices/{id}/library/servers`. The speaker reports registered servers as UDN, name and readiness. |
| Browse and paginate | `libraryBrowse` reads `GET /api/control/devices/{id}/library/browse` with `account=<udn>/0`. Root uses an empty location. Folder navigation sends the returned `location` and `type`. Additional pages use the 1-based `start` after the last loaded entry. |
| Play an item | An explicit media-row Play button invokes `libraryPlayChecked`, a `POST /api/control/devices/{id}/library/play` with `account`, `location`, `type`, and `name`. |
| Verify playback | The AT-03 guard re-reads `GET /api/control/devices/{id}/zone` before dispatch. One `GET /api/control/devices/{id}/now-playing` supplies readback, which must show the same hardware ID and connection epoch, a newer now-playing revision, and the matching playing `STORED_MUSIC` account and location. |

The browse handler calls the selected speaker's `Navigate` or
`NavigateContainer` for `STORED_MUSIC`. There is no independent
server-content endpoint. The browser uses the speaker's opaque location
tokens as returned. Browse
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

When the displayed speaker is confirmed offline, the library can read
through the other verified online prototype speaker. It matches the exact
UDN against the displayed speaker's last successful registered, ready server
list in this page session and checks that the other speaker reports that UDN
as registered and ready. The displayed speaker and history stay in place.
On a cold offline opening without that evidence, or when the other speaker
cannot serve the folder, the library shows an error and preserves the current
folder's previously loaded items where available. Parent, root, server list
and browser Back remain available where the history provides them. Folder
tokens may be speaker-specific. If the relay refuses a token, the user can
return to root and browse using tokens returned by the relay. Playback
requires a direct session and items loaded through the displayed speaker.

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

AT-06 remains open. All 151 local tests passed in three blocks (27 Library,
69 prototype regression and 55 shared player/API regression).

```sh
node --test --test-isolation=none pkg/service/soundtouchweb/frontend_test/prototypeLibrary.test.mjs
node --test --test-isolation=none pkg/service/soundtouchweb/frontend_test/prototype{Navigation,LiveState,Controls,Zone,Content}.test.mjs
node --test --test-isolation=none pkg/service/soundtouchweb/frontend_test/{api,presets,presetMove,sourceAvailability,nowPlaying,stationBrowsers,contentLocation}.test.mjs
```

| Case | Local evidence |
| --- | --- |
| T01 | Simulated opening on either device uses its own physical API ID and issues only server and browse reads. |
| T02 | One ready server opens once at root and replaces the initial history entry. |
| T03 | Multiple servers require selection. Unavailable servers cannot open. |
| T04 | An empty server list and an empty folder are distinguishable from read failures. |
| T05 | Nested folders use their returned opaque location and type. |
| T06 | In-view parent and root actions send the parent token and empty root location respectively. |
| T07 | Simulated browser Back and Forward restore device, server, folder and saved offset. Source inspection confirms event wiring. |
| T08 | Pagination advances by the unfiltered entry count, retains items on a page error and stops on an empty page. |
| T09 | A titled item with missing optional metadata remains visible with a generic media label. |
| T10 | The current API has no library search. Local filtering matches names and available type labels in loaded pages and clears on folder change. |
| T11 | Explicit title playback sends a single guarded request and requires matching newer readback. Invalid items and mismatched accounts cannot dispatch. |
| T12 | A fixture browses an album folder and forwards a playable playlist item's supplied type. Folder playback and non-playable playlist items are blocked. |
| T13 | Leader, member, unknown topology and failed preflight block library playback. |
| T14 | Readback with a different epoch, hardware ID, revision, account or location cannot confirm the request. The prototype uses the existing live state for external playback updates. External playback was not exercised on hardware. |
| T15 | Source inspection shows the shared AT-03 controls mounted beside persistent library navigation. AT-03 tests exercise volume behavior with fixtures. |
| T16 | A pending read or readback cannot update another device. Direct browsing resumes through the selected speaker on reconnection. |
| T17 | An old page cannot append to a new folder. Folder traversal during playback readback discards the old result. |
| T18 | Refresh is read-only. Missing servers are removed from the list. A simulated HTTP 500 in folder browse recovers on retry. |
| T19 | Fixtures cover shared registered/ready UDNs, read-only relay, cold offline state, mismatched and unready servers, cached items, Back and stale relay replies. |
| T20 | Definitive failure skips readback. Ambiguous failure gets one readback without replay and remains unverified without a match. |
| T21 | Source inspection covers sticky controls and the height cap. Mobile layout, touch and keyboard use were not exercised in a browser. |
| T22 | Local navigation, live state, controls, zone and content suites cover AT-01–05 behavior. |
| T23 | Source inspection confirms the default player retains its Library entry. Shared player and API regression suites ran locally. |

The supplied device observations report that DiskStation was already
registered and its root browsed successfully on both SoundTouch devices.
One transient HTTP 500 recovered. FRITZ and AFTS were observed through
discovery only, with no configuration changes.

The backend maps firmware items with `type == "dir"` to folders. Its
browse fixture represents Albums as a directory. The play handler sends
the supplied type and location to the speaker's `Select` endpoint.
Firmware support for playing a whole album or playlist is unverified.
The UI exposes Play only for entries the firmware supplies as playable
non-directories with a location. It does not construct an album queue or
treat the playlist fixture as firmware evidence.

Local tests use simulated responses and template inspection. Native browser
history dispatch, actual scroll restoration, mobile behavior, relay token
compatibility and external playback updates remain unverified on real
devices. The runner did not send real playback, transport, volume,
registration, removal or grouping commands.

Revert the AT-06 commit to roll back the prototype Library route. There is
no stored frontend state or migration to reverse. Removing
`ui=prototype` from the URL opens the default player.

## AT-07 Internetradio and physical preset assignment

Open **Internetradio** from either prototype device. The single source row
shows whether a radio provider is active and opens the active ready provider
or another ready provider when available. Both historical provider links
remain valid for the selected device. The provider chooser marks the active
provider and identifies providers available for browsing only. TuneIn supports explicit category
navigation, search and pagination through returned cursors. Radio Browser
supports explicit search. Entering either tab is passive. Changing provider,
device binding or connectivity discards the previous view and its pending
results. The source pages use the same speaker controls as AT-06 and volume
changes leave the current results and category path in place.

Play dispatches only from a named result with a supported playback link, to
the selected online speaker with a ready provider source and freshly verified
standalone status. Confirmation requires newer now-playing data from that
physical speaker and matching source, location and playing state. The prototype
reports a rejection or an unverified outcome if it cannot establish playback.
Zone playback is disabled because preserving the zone for provider selects has
not been established.

### Favorites

TuneIn stores favorite markers by station ID in service-wide storage. Its
POST and DELETE handlers can create and remove markers, but the service
has no supported list or status read, and the marker key has no speaker or
account scope. Radio Browser exposes no persisted favorites API here. The
prototype displays this limitation and provides no favorite controls.

### Physical presets

**Assign preset** opens the same six physical slots AT-05 uses for the
selected device. The editor loads the confirmed bank, shows the previous
content in an occupied slot and requires a separate **Confirm overwrite**
action. Cancel closes the editor. An empty slot also requires **Save preset**.
The checked preset editor compares the current slot with the selected value,
sends a named-content store to the selected physical identity and epoch, and
publishes the confirmed bank through the existing status merge so it appears
on return to AT-05. The assignment never selects or starts the station. A
speaker that retains a single copy of a station may clear a duplicate slot
on the same bank, which the editor reports.

Preset sharing can occur through Marge after a physical store. Even the
account's sharing-off mode allows an empty sibling to adopt a preset. The
prototype requires the speaker to report this service origin as its Marge
server and the existing management speaker registry to return exactly the
selected speaker. That endpoint lists the entire registry, despite its
account-shaped URL. Several registered speakers, unavailable management
access, a different Marge origin or unverified standalone status disable
saving. The radio editor rechecks isolation and standalone status before
the guarded store. These are point-in-time checks. The existing backend has
no atomic device-only store contract across a concurrent registration or
Marge reassignment. No management setting is changed.

### Original acceptance cases

| Case | Local evidence and remaining live check |
| --- | --- |
| T01 Open without writes | Mocked open issues no provider call or playback write. Confirm passive opening on the service if needed. |
| T02 Search | Mocked searches verify both provider APIs. Poe verified Radio Browser search live. TuneIn search remains pending live. |
| T03 Stale reply | Deferred search results are ignored when a newer search or device switch wins. Real latency race pending. |
| T04 Categories | Mocked TuneIn browse, category navigation and cursor paging pass. Poe verified TuneIn navigation live. Live paging pending. |
| T05 Confirmed play | Both provider commands require target verification and matching newer readback in mocks. Live playback pending separate approval. |
| T06 Unavailable station | Missing playback link is blocked and unmatched readback stays unverified locally. Live unavailable stream pending separate approval. |
| T07 Add favorite | Unavailable. The TuneIn marker write cannot be verified through a supported status read. |
| T08 Remove favorite | Unavailable. The TuneIn marker delete cannot be verified through a supported status read. |
| T09 Persistence after reload | Unavailable. There is no supported read after reload. |
| T10 Favorites list | Unavailable. There is no supported list endpoint. |
| T11 Free slot | Mocked store into an empty slot confirms the physical bank. Live write pending separate approval on an isolated registration. |
| T12 Confirm overwrite | Local tests require explicit confirmation for occupied slots. Live write pending separate approval. |
| T13 Cancel overwrite | Local cancel dispatches no store. Browser interaction pending. |
| T14 Failed save | Local rejected write stays unconfirmed. A stale selection dispatches no store. Live failure pending. |
| T15 Updated detail | Mocked confirmed bank enters the AT-05 status readback path. Live detail refresh pending separate approval. |
| T16 Other device unchanged | Mocked store targets one physical identity and fails closed on a multi-speaker registry. Real cross-device isolation remains pending. |
| T17 Zone play | Mocked grouped transport dispatches no provider play. Live grouped view pending. |
| T18 Zoned preset | Mocked grouping blocks preset store. Live grouped view pending. |
| T19 Mini-player volume preserves navigation | Source pages share AT-06 controls. Live volume change with navigation retained is pending separate approval. |
| T20 Provider down | Mocked provider failure clears stale results and reports an error. Live provider outage pending. |
| T21 Device offline | Mocked unavailable target blocks commands while provider browsing remains available. Live offline transition pending. |
| T22 Device switch | Mocked device switch discards results and late replies. Browser navigation check pending. |
| T23 Mobile | Shared physical slot grid and wrapping radio actions are implemented. Mobile browser rendering pending. |
| T24 Prior prototype | Local prototype regression tests cover device overview, navigation, controls, zones, presets and DLNA. Live smoke test pending. |
| T25 Default UI | Existing station browser regression tests cover the original provider playback payloads. Default UI browser smoke test pending. |

The runner used local mocked and regression checks only. Poe's earlier live
checks covered TuneIn navigation and Radio Browser search. No live playback,
preset writes, favorite changes or deployment actions were performed by the runner.

## AT-08 Bluetooth, Spotify and AUX

The prototype offers dedicated source pages on each speaker. Opening a page
only changes the view. Each page shares the speaker's playback summary and
controls, which follow the current speaker status across source changes.
Bluetooth connection is displayed separately from the active source. The
connection label comes from the current Bluetooth now-playing status and
stays unknown when the speaker supplies no recognized connection value.

Bluetooth activation, Bluetooth pairing and AUX activation require an
explicit button press. The prototype requires a unique ready inventory entry
and rechecks standalone status before sending the existing command. Pairing
also checks the selected speaker's settings support. Source actions are
disabled in a zone or when standalone status is uncertain. Each action sends
at most one write. Fresh, matching now-playing readback confirms activation
or discoverability. Missing or unusable readback triggers an inventory
refresh, while a changed route or target invalidates pending results. The
prototype exposes no pairing-clear action.

Poe's live inventory reported one ready Spotify entry on Wireless Link and
Spotify unavailable on SoundTouch 10. Bluetooth was unavailable on both and
AUX was ready on both. These are inventory observations. Spotify Connect
and Spotify preset behavior remain unverified. The Spotify page uses the
existing playback controls when the speaker reports supported playback.
It has no Spotify login or source-start action. Music library, Internetradio
and the existing physical preset flow remain available.

### AT-08 acceptance checks

| Case | Local evidence and live status |
| --- | --- |
| T01 Open Bluetooth | Mocked open sends no write. Live navigation pending. |
| T02 Activate Bluetooth | Mocked explicit selection sends one write and requires newer matching readback. Poe reported Bluetooth unavailable on both speakers. |
| T03 Explicit pairing | Mocked pairing checks speaker identity and settings support, then confirms discoverability. Live pairing pending approval on a supported speaker. |
| T04 Connected | Mocked `CONNECTED` readback displays Connected independently of active source. Live readback pending. |
| T05 Disconnected | Mocked `DISCONNECTED` displays Disconnected. Missing or unfamiliar values display Unknown. Live readback pending. |
| T06 Bluetooth failure | Mocked rejection refreshes playback and sends no repeat write. Live failure pending. |
| T07 Bluetooth transport | Local shared transport rules suppress media keys for Bluetooth. Live speaker controls pending approval. |
| T08 Open Spotify | Mocked navigation and direct attempts to activate or pair send no write. Live navigation pending. |
| T09 Connect | Poe's ready inventory entry leaves Connect unverified. Live Connect behavior pending. |
| T10 Spotify unavailable | Poe reported Spotify unavailable on SoundTouch 10. Mocked inventory reproduces the per-speaker difference. |
| T11 Spotify metadata and controls | Local rules expose supported transport for reported Spotify playback, and the shared playback component renders speaker metadata. Live playback pending. |
| T12 AUX activation | Poe reported ready inventory on both speakers. Mocked selection confirms the requested AUX input from newer readback. Live activation pending approval. |
| T13 No AUX | Missing, unavailable or ambiguous mock entries block activation. Live missing-AUX case pending. |
| T14 Navigate | Mocked route changes send no writes and invalidate pending preflight. Browser navigation pending. |
| T15 Zone | Mocked grouped context blocks source writes. Existing zone actions remain covered by regression tests. Live grouped case pending. |
| T16 Unsupported zone | Mocked unknown zone or failed zone recheck blocks selection. Live uncertain zone case pending. |
| T17 Offline | Mocked offline target blocks writes and projects unknown availability. Live offline transition pending. |
| T18 Failed switch | Mocked rejection or invalid readback leaves activation unconfirmed and refreshes state. Live failure pending. |
| T19 External switch | A mocked newer Spotify update wins over older AUX readback. Live external switch pending. |
| T20 Mini-player on another source | The AUX page uses shared speaker playback and the mock transport follows current Spotify playback. Browser interaction pending. |
| T21 Smartphone | Source buttons use wrapping layout with 44 px minimum targets. Smartphone rendering and interaction pending. |
| T22 Previous prototype | Local navigation, controls, zones, presets, Radio and DLNA regressions passed. Browser smoke test pending. |
| T23 Legacy UI | Local source availability, playback, presets and station browser regressions passed. Browser smoke test pending. |

The runner checked Bluetooth first, Bluetooth and Spotify together, then all
three blocks with the frontend regression suite. The runner performed no
live probes or speaker operations.

## AT-09 A · Architekturprüfung

- Der Einstieg `/app/` lädt die Standardoberfläche. Nur `?ui=prototype`
  aktiviert die Vorschau. Die Hardware-IDs kommen aus dem Session Storage
  und dienen der Zuordnung, nicht der Autorisierung. Der Browser verwendet
  die bestehende Service-API und den Socket derselben Origin. Die Prüfung
  von Zugriffsschutz und Provider-Weiterleitung auf dem Server bleibt Teil
  der Zielumgebungsabnahme.
- Der Socket hält einen Reconnect-Timer mit Backoff. Beim Verlassen der Seite
  werden Socket, Timer und Sichtbarkeits-, Verlauf- und Scroll-Listener der
  aktiven Instanz abgebaut. `pageshow` startet die Instanz erneut. Epoch,
  Revision und Sitzungskontext schützen vor verspäteten Antworten. Inventar-
  und manche Zonen-/Provider-Reads können im Browser weiterlaufen, wenn ihr
  Ergebnis bereits verworfen wird. Die Frist eines UI-Reads beendet die
  HTTP-Anfrage nur dort, wo die API ein Abbruchsignal übernimmt.
- Beim Vordergrund-Resync konnte ein Socket-Delta die HTTP-Antwort entwerten
  und die Steuerungen bis zum nächsten vollständigen Snapshot sperren. Nach
  einer überholten Antwort liest die noch aktive sichtbare Instanz erneut,
  solange ihr Socket ein Inventar geliefert hat und die Steuerungen noch auf
  das vollständige Inventar warten. Das aktuelle Delta bleibt erhalten.
- Schreibpfade prüfen Geräteidentität und je nach Aktion Quelle, Zone und
  Readback. Ungruppieren verwendet die gezielte Geräteentfernung. Das
  physische Preset-Speichern erfordert den Nachweis einer isolierten Registry.
  Vorprüfung und Schreiben sind getrennte Serviceoperationen. Zwischen
  ihnen kann ein anderer Controller den Zustand ändern. Bei offener
  Schreibanfrage bleiben Guards innerhalb ihrer laufenden Instanz bestehen.
  Ein Reload startet eine neue Instanz und kann einen serverseitig bereits
  angenommenen Auftrag weder abbrechen noch zuverlässig erkennen.
- Texte werden als Template-Werte gerendert. Artwork kann abhängig von den
  gelieferten URLs vom Browser extern geladen werden. Die lokale Prüfung hat
  weder Artwork noch Provider geladen. Authentifizierung, TLS, Firmware,
  Provider-Verfügbarkeit und die Wirkung physischer Befehle wurden nicht
  live geprüft.

## AT-09 B · Gesamtabnahme

Die Dateinamen in der Matrix bezeichnen die lokalen `*.test.mjs`-Suiten in
`pkg/service/soundtouchweb/frontend_test`. „Simuliert“ umfasst Controller,
Testdaten und Strukturprüfungen. Für AT-09 gab es keine Live-Ausführung. Die
früheren Live-Beobachtungen unter AT-07/08 bleiben auf die dort beschriebenen
Lesevorgänge beschränkt. `make test-frontend` lief vor Block C erfolgreich.

| Fall | Simuliert | Live offen oder technisch nicht unterstützt |
| --- | --- | --- |
| E01 Übersicht, Status, Lautstärke | `prototypeLiveState` T01–T03, T10–T11 und `prototypeControls` T19 prüfen Karten, Werte und Detailgrenze. | Beide Geräte im Browser. |
| E02 Preset und zurück | `prototypeContent` T11–T15 prüft Auswahl und Rückmeldung. `prototypeNavigation` prüft Rückwege. | Durchgängiger Ablauf mit physischem Preset und Browser-Zurück. |
| E03 Radio und Favorit | `prototypeRadio` T01–T05 prüft Suche, Browse und Start. | Radiowiedergabe live offen. Favoritenliste, verifizierbares Hinzufügen/Löschen und Persistenz nicht unterstützt. |
| E04 Radiopreset speichern, danach spielen | `prototypeRadio` T11–T16 prüft Speichern und Bank-Readback. `prototypeContent` T11–T12 prüft Presetauswahl separat. | Durchgängige Sequenz offen. Speichern setzt isolierte Ein-Geräte-Registry voraus. |
| E05 DLNA-Album, dann Wiedergabe | `prototypeLibrary` T11–T12 prüft Albumordner und separat abspielbaren Eintrag. | Gerät und Medienserver offen. Abspielen eines Ordners ohne abspielbaren Eintrag nicht unterstützt. |
| E06 Radio-Browse während DLNA | `prototypeLiveState` E06/E13 verbindet Route, Radio-Browse und gemeinsame Playback-Daten. | Browser-Ablauf mit laufendem DLNA. |
| E07 Quellnavigation | `prototypeNavigation` und `prototypeSources` prüfen gerätegebundene Routen und passives Öffnen. | Quellen im Browser und Geräteverfügbarkeit. |
| E08 Gruppieren, Play, Einzellautstärke | `prototypeZone` T05/T19 und `prototypeControls` T08/T14/T16 prüfen Add, Leader-Transport und direkte Volumenziele. | Durchgängiger Zwei-Geräte-Ablauf und passende Quelle. |
| E09 Auflösen, getrennt steuern | `prototypeZone` T06/T19 und `prototypeControls` T02/T08 prüfen gezieltes Remove und Einzelaktionen. | Beide Geräte nach Remove unabhängig bedienen. |
| E10 Details wechseln | `prototypeLiveState` T04, `prototypeNavigation` und `prototypeRadio` T22 prüfen Zuordnung und verspätete Ergebnisse. | Schneller Wechsel im Browser. |
| E11 Reload | `prototypeZone` T18 prüft alte Vorprüfung und frische Instanz ohne Replay. | Echter Reload und erneutes Lesen beider Geräte. |
| E12 iOS-Vordergrund | `prototypeLiveState` T08 simuliert Visibility und überholte Antwort. | Safari auf physischem iPhone inklusive Hintergrunddauer und Wiederaufnahme. |
| E13 Externe Lautstärke/Wiedergabe | `prototypeLiveState` E06/E13 speist ein Delta für Lautstärke und Pause ein. | Zweiter Controller und reale Events. |
| E14 Externe Quelle | `prototypeSources` prüft neueren externen Wechsel gegen älteren Readback. | Zweiter Controller und reale Quellen. |
| E15 Externe Gruppe | `prototypeLiveState` T12–T13 prüft Master-Updates und widersprüchliche Reads, `prototypeZone` T10 externe Änderung vor Versand. | Zweiter Controller und beide Geräte. |
| E16 Offline | `prototypeLiveState` T03/T11 und `prototypeLibrary` T19 prüfen Anzeige, Sperre und begrenztes Relay-Browsing. | Ausfall und Wiederkehr beider Modelle. |
| E17 Provider-Ausfall | `prototypeRadio` T20 prüft Fehler und geleerte Suchergebnisse. | Echter Provider-Ausfall. |
| E18 Socket-Reconnect | `prototypeLiveState` T07/T09 prüft Backoff, neuen Epoch und Cleanup. | Netzunterbrechung im Browser. |
| E19 Schnelle Navigation/Befehle | `prototypeControls` T07/T16/T18, `prototypeRadio` T03/T22 und `prototypeZone` T13 prüfen Koaleszierung, Doppelklick und Kontextwechsel. | Schnelle Eingaben auf iPhone und verzögerte echte Antworten. |
| E20 Originaloberfläche | `prototypeLiveState` T15 prüft den Standard-Einstieg. Die übrigen Frontend-Suiten decken Legacy-Module ab. | Browser-Smoke-Test im Zielsystem. |

## AT-09 C · Mobile Konsolidierung

Die Review-Nacharbeit gilt für Geräte- und Quellunterseiten unter
46 rem. Jans abgenommene Übersicht verwendet weiterhin ihre bestehenden
Karten, Abstände und Gruppenaktionen. Auf den Unterseiten teilen sich
Erreichbarkeit und Gruppenkontext eine Zeile, soweit der Platz reicht.
Die gleich großen Presets bleiben im Raster aus drei Spalten und zwei Zeilen.
Artwork und Slotnummer teilen sich eine Zeile mit der sichtbaren Markierung
„Aktiv“. Titel und Status können visuell gekürzt werden. Das bestätigte Preset
behält Akzent und `aria-current`.

Die Detail-Quellenliste sowie Radio- und Bibliotheksergebnisse haben auf
schmalen Ansichten eigene fokussierbare Scrollbereiche. Die Bibliothek
speichert die Position der Ergebnisliste zusammen mit der bisherigen
Seitenposition für Zurück und Vorwärts. Bei langen Meldungen oder tiefen
Ordnerpfaden kann die Seite zusätzlich scrollen. Player und Befehlslogik
bleiben gerätegebunden. Die mobilen CSS-Regeln setzen für die zentralen
Bedienelemente mindestens 44 CSS-Pixel Höhe und behalten den Fokusrahmen.

Vor und nach der Nacharbeit meldete `make test-frontend` 32 bestandene
Dateisuiten. Geprüft wurden unter anderem die Preset-Struktur und die
Speicherung beider Scrollpositionen im simulierten Bibliotheksverlauf.
Chromium konnte in der lokalen Sandbox wegen gesperrter Socket-Operationen
nicht starten. Es gibt deshalb keine gemessenen Viewport- oder Kachelhöhen.
Ob normale Gerätedetails auf einem kleinen iPhone ohne Seitenscrollen
passen, bleibt ebenso offen wie die gerenderte Größe der Touch-Ziele,
Touch-Verhalten, VoiceOver und Kontrast in iOS Safari.

Zwei Abweichungen vom AT-09-Ziel bleiben bis zu Jans Entscheidung offen.

- Transport bleibt im gerätegebundenen Detailkontext einschließlich der
  Quellunterseiten. Die Übersicht zeigt Status und bestätigte Lautstärke
  und bietet weiterhin die bestehenden Gruppenaktionen.
- Radio zeigt den Hinweis auf fehlende Favoriten. Die vorhandene API bietet
  keine unterstützte Favoritenliste oder verifizierbare Favoritenverwaltung.
  Die physische Preset-Bank ist ein eigener Ablauf. Für Favoriten gibt es
  weder neue Backend-Funktion noch lokalen Ersatzspeicher.

## AT-09 D · Release-Übergabe

Die Quelle ist der AT-09-Commit auf `kew2/kew2-20261211-c8b3294b`, direkt
auf Basis von `0b5aec6e5b0a5ba349efeb4016656e460b3e97ee`. Aus dem exakten
Kandidaten-Checkout reproduziert Node 24 die lokale Prüfung.

```sh
git rev-parse HEAD
node --version
make test-frontend
```

Der Service bettet die statischen Dateien aus
`pkg/service/soundtouchweb/static` ein. Der bestehende Build-Einstieg für
das Service-Artefakt ist `make build-service` mit der in `go.mod`
festgelegten Go-Version und verfügbaren Abhängigkeiten. Der Runner hat
den Service-Build und die Produktionsbereitstellung nicht ausgeführt.

Eine spätere Umschaltung setzt ein separates autorisiertes Schreibtestfenster,
die Live-Nachweise aus der Matrix, die Prüfung von iOS Safari und der
Standardoberfläche sowie Jans Entscheidung zu Transport und Favoriten
voraus. In der Zielumgebung müssen Zugriffsschutz, TLS/WebSocket, Provider-
Anbindung und die isolierte Registry für Preset-Schreibtests nachgewiesen
werden. Vor der Umschaltung sind der geprüfte Artefaktstand, ein
Rückfallstand und die fachliche Freigabe festzuhalten.

`/app/` bleibt der Standardeinstieg. `/app/?ui=prototype` bleibt ein
expliziter Vorschau-Einstieg. AT-09 erteilt keine fachliche oder technische
Produktionsfreigabe. Der Runner hat keine externen Aufrufe, Geräteschreibvorgänge
oder Umschaltung ausgeführt.

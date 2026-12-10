# AfterTouch device overview prototype

Open `/app/?ui=prototype` on an isolated AfterTouch service. The overview
always shows **SoundTouch 10** and **SoundTouch Wireless Link**. Device details
and source pages use those same cards and follow their live state. The card
links, back links and browser history use stable routes. Presets and source
pages remain previews.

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
with the reported leader name when available. Prototype routes expose no
playback, volume, pairing or multiroom actions.

## Local verification and handoff

The local frontend suite runs with `make test-frontend`. For individual
prototype scenario results, run:

```sh
node --test --test-isolation=none pkg/service/soundtouchweb/frontend_test/prototypeLiveState.test.mjs
```

| Simulated checks | Coverage |
| --- | --- |
| T01–T04 | Fixed cards, hardware matching, session configuration, availability and shared route state |
| T05–T09 | Initial snapshot, delayed responses, reconnect and epoch changes, foreground resync and cleanup |
| T10–T14 | Playback metadata and volume, standby, zone changes, missing evidence and read-only API calls |
| T15 | Default and prototype entry-point selection |

Poe verifies the normal build and the isolated preview on the existing PR #1.
The remaining checks use both physical speakers and iOS Safari. Verify real
playback and volume, standby, offline recovery, zone join and leave, navigation
and foreground recovery after backgrounding. Capture current mobile and
desktop screenshots from the isolated preview with private identifiers omitted.

## AT-01 screenshots

These captures document the earlier fixture-based prototype.

![AT-01 prototype overview at mobile viewport](screenshots/aftertouch-ui-mobile.png)

![AT-01 prototype overview at desktop viewport](screenshots/aftertouch-ui-desktop.png)

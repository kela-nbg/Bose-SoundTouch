# AfterTouch device overview prototype

Open `/app/?ui=prototype` on an isolated AfterTouch service to see its device
inventory. The prototype refreshes the inventory and now playing every 15
seconds after the preceding refresh finishes. Open `/app/` for the default
interface.

1. Open **Device details** to view the same device status and playback shown on
   the overview. Presets and music source pages are placeholders.
2. Select a music source to open its page in the same device context.
3. Use the labeled back links or browser Back and Forward to navigate. Direct
   links to a device or source resolve after the device inventory loads.

The prototype reads `GET /api/control/devices` and
`GET /api/control/devices/{id}/now-playing` for online devices. It suppresses
cached track metadata when the device is offline, its status is unconfirmed,
or a playback refresh fails. Standby, no track, and missing metadata appear
separately. Playback buttons are disabled.

## Local verification

Run `python3 -B -m unittest -v test_kew2_frontend` from the repository root.
It invokes `make test-frontend`. The prototype tests mock both GET endpoints
locally, verify loading, success and failure states, and exercise the
overview/detail route data. The entry-point regression test executes the
HTML bootstrap for the default and prototype query strings.

An isolated static preview without an AfterTouch API shows the device API
error and retries. The live-state checks use injected responses in Node. Browser
rendering and live-speaker behavior were unverified for this change.

## AT-01 screenshots

These captures document the earlier fixture-based prototype.

![AT-01 prototype overview at mobile viewport](screenshots/aftertouch-ui-mobile.png)

![AT-01 prototype overview at desktop viewport](screenshots/aftertouch-ui-desktop.png)

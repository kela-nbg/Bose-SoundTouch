# AfterTouch device overview prototype

Open `/app/?ui=prototype` on an AfterTouch v0.141.0 service running this branch.
The overview contains two test devices, SoundTouch 10 and SoundTouch Wireless
Link. Reachability, pairing status, playback details, and artwork are examples.
Playback buttons and volume sliders are disabled.

1. Open **Device details** on either card to see playback, presets, and music sources.
2. Select a music source to open its placeholder page in the same device context.
3. Use the labeled back links to return to the device and then to the overview.
   The URL fragment also supports browser Back and Forward and direct links within
   the prototype.

The preview loads bundled UI assets and has no live API integration. Navigation
changes only the URL fragment and sends no device commands. To return to the
existing UI, open `/app/` or remove `ui=prototype` from the URL.

## Captured preview screenshots

The screenshots were rendered with Google Chrome 159 against a temporary local
static server serving only this branch's embedded UI assets—no AfterTouch
backend, device discovery, or speakers. The viewports are 390×844 at DPR 2 and
1024×768 at DPR 1.

![Prototype overview at mobile viewport](screenshots/aftertouch-ui-mobile.png)

![Prototype overview at desktop viewport](screenshots/aftertouch-ui-desktop.png)

## Local verification

Run `python3 -B -m unittest -v test_kew2_frontend` from the repository root.
It invokes `make test-frontend`, including coverage for the two devices, each
source route, explicit back destinations, and invalid fragments.

A Chrome 159 browser check exercised the prototype at 390×844 (DPR 2) and
1024×768 (DPR 1). It verified one-column mobile/two-column desktop layout, both
device detail pages, playback/preset/source sections, source navigation with
retained device context, back navigation, exactly two test devices, and disabled
playback/volume controls. The captured page made zero `/api/`, `/streaming/`, or
`/bmx/` requests. This check served the static files locally without an
AfterTouch backend or speaker. The default UI remains the unmodified default
entry point; it was not started for this check.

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

## Local verification

Run `python3 -B -m unittest -v test_kew2_frontend` from the repository root.
It invokes `make test-frontend`, including coverage for the two devices, each
source route, explicit back destinations, and invalid fragments.

For browser review, open the preview at an iPhone-width viewport and at desktop
width. In the network inspector, verify that the preview requests only bundled
assets and that browsing between the three levels makes no API requests.
Open the default URL separately to check the existing application entry point.

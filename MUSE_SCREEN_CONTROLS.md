# Muse screen controls for the MIC website

Extend the existing admin-only Muse tools and `POST /api/screen/stream`. The PC already checks in every 15 seconds and immediately returns command results. Keep the same screen key, request queue, expiry, result format and schedule. No new timer, endpoint, service, relay change or speaker-remote change is needed.

## 1. Read the PC’s settings

The PC includes this optional object beside `live`, `message` and `results` in its existing POST.

```json
{
  "controls": {
    "version": 1,
    "allowed": true,
    "presentationEnabled": true,
    "presentationVisible": true,
    "presentationFullScreen": false,
    "presentationOnline": "monitor",
    "streamMode": "relay",
    "relayConfigured": true,
    "routeLocked": false
  }
}
```

Store the latest snapshot and timestamp on the website and include them in `stream_status`. Clear the capability on a key change or a new check-in without `controls`. Offer the new commands only for a recent v1 report (within two minutes) with `allowed: true`. If disabled, direct the admin to ManarahScreen → Live Stream → Website requests (Muse). Older PCs can continue using existing start, stop and schedule commands.

## 2. Add one tool and extend start_stream

Add `configure_screen` for admin-only changes without going live. Accept one or more of these optional fields. Use explicit values and reject unknown fields. Leave omitted fields unchanged.

| Setting | Values and meaning |
| --- | --- |
| `presentationEnabled` | Boolean. Turns the presentation service on or off, like Admin. Enabling only makes the PC available for talks. The speaker still presses Start. |
| `presentationVisible` | Boolean. Hide or reveal the active talk while keeping the speaker connected. A reported `null` means there is no active talk. Never send null. Hidden slide turns still work. |
| `presentationFullScreen` | Boolean. True uses the whole monitor. False restores the regular prayer panels. The camera inset and main view are unchanged. |
| `presentationOnline` | `"camera"`, `"slides"` or `"monitor"`. Monitor matches the presentation layout and corner preset. Prayer times and custom inset positions always stay local. Applies during visible presentations, including one already broadcasting. |
| `streamMode` | `"direct"` or `"relay"`. Only send when `routeLocked` is false. Relay must already be set up on the PC. |

**Important for Muse** — “Hide the presentation” means `presentationVisible: false`. Only use `presentationEnabled: false` when asked to disable the feature itself. Hiding, disabling or ending slides returns a live broadcast to **the camera**, even in slides-only mode. Tell the admin before doing that. None of these operations stops streaming. Preferences persist until changed. Visibility belongs to the current talk.

Add optional `settings` to `start_stream`. Keep the existing confirmation for starting a broadcast. If the user requests settings and a start together, send **one** `start_configured` command. The PC validates all requested values, saves them, then calls the normal start function. A failed validation changes nothing. If starting fails after validation, saved preferences remain and the result explains that. An explicit slides or monitor start needs a visible talk, or a hidden active talk with `presentationVisible: true` in the same command. For setup before the speaker starts, use `configure` only.

## 3. Return commands in the existing response

Each example is one separate item for the existing `commands` list. Generate real timestamps in ISO 8601 with timezone and use the existing ten-minute expiry. Always include `expiresAt` on new commands. Use unique integer IDs from the same sequence as start and stop.

**“Muse, show the prayer times beside the slides.”**

```json
{
  "id": 501, "action": "configure",
  "settings": { "presentationFullScreen": false },
  "requestedBy": "admin1", "requestedAt": "2026-12-28T17:00:00Z",
  "expiresAt": "2026-12-28T17:10:00Z"
}
```

**“Muse, start Friday’s talk through Relay and show viewers what’s on the monitor.”**

```json
{
  "id": 502, "action": "start_configured",
  "title": "Friday talk", "subtitle": "",
  "settings": { "streamMode": "relay", "presentationOnline": "monitor" },
  "requestedBy": "admin1", "requestedAt": "2026-12-28T17:01:00Z",
  "expiresAt": "2026-12-28T17:11:00Z"
}
```

Plain `start` and `stop` must omit `settings`. Never downgrade a configured start to a plain start. Keep the existing `schedule` response intact. Schedule slots use the PC’s saved preferences at start time.

## 4. Website implementation checklist

- In the database, allow `configure` and `start_configured` in `stream_requests.action` and store a nullable settings JSON object. Store the reported controls and their timestamp in `stream_screen`.
- In `v2/api/lib/stream-requests.php`, serialize the new fields in `streamCommandForScreen`. Change `streamAddCommand` so unrelated pending configuration requests do not replace one another or cancel a pending stop. Keep the current replacement rules for start, configured start and stop as one group. Return pending rows in ID order. Use the combined action whenever a start depends on new settings.
- In `v2/api/routes/screen-stream.php`, save the controls snapshot, extend the SQL result-update action filter to both new actions and keep the existing `saved` response. The PC reports `results: [{id,status,message}]` with status `done` or `failed`. Repeated delivery of the same ID must be safe.
- In `v2/api/routes/mcp.php`, register the tools, update status and command descriptions, and preserve admin authorization. Say “queued” until the PC acknowledges the command. Confirm actual publication separately using `stream_status`. Add the new actions to any request-history labels and update `STREAM_API.md`.

## First test without broadcasting

On an enabled PC, start a test presentation from the speaker remote. Through Muse, show prayer times, switch to full screen, hide the talk, advance one slide from the phone and show it again. Verify the same talk resumes on the new page and `live` stays false. Try a route change while stopped and verify the next controls snapshot. No command in this test needs to start a broadcast.

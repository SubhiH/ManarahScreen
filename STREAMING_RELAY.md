# MIC streaming relay · website developer handoff

The PC offers Direct and Relay. Relay requires protocol v2. The website team's `streaming-relay/PROTOCOL.md` and `tools/sender.mjs` define the wire protocol. See [the PC test steps](README.md#verify-relay-video-without-publishing) for rollout.

## Protocol v2 on the PC

- Probe using the v1 handshake to confirm v2 support before opening a session. If v2 is missing, report the problem and stop. Switching to Direct requires operator selection.
- Use the same authenticated endpoint for control and eight video connections. Send destinations only on control. Video tests always send an empty list. The public test ID and private broadcast session ID are separate.
- Split one encode into numbered pieces of at most 16 KiB. Only contiguous acknowledgments release stored media. Selective acknowledgments release connection capacity. Resume the same session after a connection loss. The relay still has 30 seconds of grace when all connections are gone.
- The PC keeps up to 60 seconds of unconfirmed data with safety limits of 48 MiB and 16,384 pieces. When a limit is reached, trim back to half the limits and signal `skip`. Use one second of measured acknowledgments per lane as the target window, within 32–512 KiB. Pause catch-up sends while the reported reserve is at least 28 seconds to avoid overrunning the relay. These are sender tuning changes to the original v2 recommendations. No wire format changes are needed.
- Fill the 20-second reserve before forwarding. Maintain the initial picture size (720p by default, optionally 1080p). Flush the encoder before incrementing the recording number for a bitrate or preset change. Allow up to 60 seconds for a substantial backlog before sending `stop`, then 45 seconds for confirmation. The relay only allows 10 seconds for missing pieces after `stop`. Immediate stop bypasses the wait.
- The display PC sets the bitrate automatically for live relay uploads. It uses queue age, confirmed payload rate, reserve, pace and pause reports. The relay still receives a single stream at the selected resolution. A change starts a fresh encoder generation in the same session. In Azure, compare `pc.level` before and after `upload.new_recording`. Automatic tests use this same encoder and controller for 5 or 30 minutes with a synthetic source and empty destinations. They leave the saved live bitrate unchanged. Fixed-rate diagnostics keep their selected rate.
- Send `pc` diagnostics every five seconds during uploads. Pause the Admin preview during tests and broadcasts.

## Reading Azure diagnostics

Run [STREAMING_DIAGNOSTICS.kql](STREAMING_DIAGNOSTICS.kql) in the MIC relay Log Analytics workspace. The default view covers 24 hours. Filter by setting `wanted` to a test ID or the short relay session ID. Stored events may take a few minutes to appear. A blank field means no measurement was available. For per-connection speeds and delays, check the relay's `metrics.upload` and `session.closed.upload` for that time period.

| `pc` fields | Interpretation |
| --- | --- |
| `level`, `height`, `encodedKbps`, `encodedBytes` | Video target, output height and actual encoder traffic including audio and packaging. |
| `wireBytes`, `wireKbps5`, `wireKbps30` | Latest relay status including message headers and duplicate pieces. Status arrives every second, independently of acknowledgments. Use `session.closed.averageKbps` for the relay’s final average. |
| `confirmedBytes`, `confirmedKbps5`, `confirmedKbps30` | Contiguous payload confirmed by the relay. The 30-second rate is omitted when camera width is reported to leave space for the stall counter. |
| `queueMs`, `queueBytes`, `peakAgeMs`, `peakBytes`, `queueLimitMs`, `queueLimitBytes` | Age of oldest piece, pending bytes, peaks and limits. These do not measure end-to-end viewer delay. |
| `unsentBytes`, `flightBytes`, `heldBytes` | Breakdown of queue bytes into waiting for a lane, sent without a receipt, and received out of order. A growing held count suggests a missing earlier piece. |
| `socketBytes`, `windowBytes`, `lanes`, `laneLosses`, `disconnects` | Bytes buffered locally by WebSockets, aggregate lane allowance, active lanes, lane losses and control disconnects. A small socket buffer alone cannot prove delivery. |
| `laneStalls` | Number of video connections terminated by the PC after six seconds with outstanding data and no acknowledgment progress on that lane. Compare with total `laneLosses`. This identifies who initiated recovery, but cannot locate the underlying slowdown. |
| `resent`, `dropped`, `droppedBytes`, `skipReason` | Retries, discarded pieces and bytes, and latest limit hit (0 none, 1 time, 2 bytes, 3 piece count). Compare with `upload.gap` and final abandoned pieces. |
| `cameraWidth`, `cameraHeight`, `cameraFps`, `encoderFps`, `encoderSpeed`, `droppedFrames`, `sourceGapMs` | Camera dimensions and incoming frames, FFmpeg throughput and drops, and peak browser chunk gap in the current sample. Camera readings apply only to live video. |
| `cpuPercent`, `loopMaxMs`, `fastPreset`, `previewOpen`, `finishing` | Host CPU, longest Node event-loop timer interval (20 ms sampling), fallback preset, preview state and stop phase. |

Reports use the existing numeric and boolean allowlist (40 fields maximum). They never include camera images, audio, titles, passwords or platform URLs. The PC sends an extra snapshot before `stop`. The relay currently rate-limits PC reports to one per 4.5 seconds. A final snapshot can be suppressed, especially on a short failure. Local logs and the relay's own final counts complement those samples.

**Optional relay improvement for the website developer**

Allow the first `pc` message with `finishing: true` through the diagnostics rate limit once per authenticated v2 session, retaining the numeric and boolean filters and the field cap. Continue throttling all other reports. This preserves the final PC queue and skip reason if the test ends between samples. No acknowledgment or video protocol changes are needed.

## Original v1 handoff

The following is historical background. For current deployment and testing use the v2 instructions above.

## Goal and boundaries

The mosque PC measured 4.39 Mbps upstream. Two direct uploads of 720p video at 3,000 kbps each require roughly 6.76 Mbps including audio and estimated overhead. One upload needs about 3.38 Mbps. The relay should absorb short gaps with an eight-second buffer. Sustained loss of bandwidth can still cause stalls or a quality change. The platforms add their own viewer delay.

```text
Display PC / ManarahScreen                       Azure / MIC relay
Camera + overlays → FFmpeg H.264/AAC ──1 WSS──▶ timed buffer ┬─▶ RTMPS → YouTube
                                                            └─▶ RTMPS → Facebook Page
                                 ◀── status on same socket
```

- **ManarahScreen** keeps all Google and Facebook account credentials. It creates, resumes, titles, checks and ends broadcasts using the existing local integrations. It supplies the final ingest URLs, including stream keys. No Google or Meta login, refresh tokens, Page tokens or app secrets are needed in Azure.
- **Website** keeps the existing Muse command and reporting API in `STREAM_API.md` unchanged. No media passes through PHP, the website database, a browser, or the website polling endpoint. Admin, website, schedule and restart all follow the display PC's saved upload route.
- **Relay** runs independently of website deployments. It authenticates the PC, forwards encoded media to one or both destinations, and reports output health. No recording, transcoding, title management, playback page or account linking is required. A successful relay output alone cannot confirm public visibility.

## Hosting and cost controls

Start with a separately deployable Linux Web App under the existing Azure App Service plan `mic-website-plan` in `mic-website-rg`, Canada East, subject to capacity checks. Suggested runtime is Node.js with a WebSocket server and an FFmpeg build supporting RTMPS. Use one instance and one relay process for v1. Bind the app's HTTP port, enable TLS at the frontend and verify WebSocket upgrades and the Authorization header survive the proxy. Verify outbound RTMPS connectivity and certificate checks. A small readiness endpoint may be useful for Azure monitoring.

The existing B1 plan has limited memory headroom. Apps on the [same plan share CPU and memory](https://learn.microsoft.com/en-us/azure/app-service/overview-hosting-plans). Compare website latency, errors, CPU, memory and restarts before and during a realistic load test. Stop the rollout if other apps degrade. Keep the website and relay deployment workflows independent. Avoid deploying during broadcasts.

Reusing the plan may avoid new compute charges. At the estimated 720p rate, two outbound copies use roughly 3 GB per hour combined. Check the subscription's other usage, [outbound data pricing](https://azure.microsoft.com/en-us/pricing/details/bandwidth/), monitoring costs and budget alerts. Get approval before scaling the plan or adding paid infrastructure.

## Protocol v1

**One connection** to `wss://<relay-host>/api/relay/video` handles authentication, control, media, health and stop. There are no separate session, status or stop HTTP calls. The PC uses the configured HTTPS origin and builds this path automatically. No redirects or WebSocket compression. Use UTF-8 JSON text for control messages and binary frames for media.

Authenticate **before** accepting the upgrade using `Authorization: Bearer <STREAM_RELAY_KEY>`. Provision a unique random key per PC, for example 32 random bytes encoded as 64 hex characters. Provision it on the relay and via the MIC website's admin-only copy action. ManarahScreen stores the verified pair on the display PC. The client accepts 32–512 printable ASCII characters without spaces. Never reuse the website's Muse key. Reject missing or invalid credentials with HTTP 401 or 403. Limit connection attempts and reject unauthenticated work before allocating buffers.

### 1. Probe or start

The first client message is exactly one of the following.

```json
{"type":"probe","version":1}
```
```json
{"type":"start","version":1,"sessionId":"4728c94d-3aad-406b-817c-12f7928ada0b","bufferSeconds":8}
```

Reply promptly when the relay can accept that request. The PC allows ten seconds from opening the connection, including the handshake.

```json
{"type":"ready","version":1}
```

A probe checks authorization, protocol and service readiness. Allocate no output, create no session and leave any running broadcast alone. The PC disconnects after the reply. For a start, reserve one active session for this credential. Reject an unsupported version or conflicting active session by closing the socket with a policy error. The PC waits for `ready` before asking the platforms to create broadcasts.

The optional **Test relay upload** action uses a temporary start with an empty destination list. It sends MPEG-TS null packets (PID 8191) for 12 seconds and uses the regular receive counters. No platform connections or decoding are needed. A real start can preempt the test with the same session ID.

**720p video upload test** uses the same v1 start, with a separate `testId` and no destinations throughout. It sends H.264/AAC MPEG-TS at 30 fps for 180 or 1800 seconds. Look for frames 0–5399 or 0–53999. The PC checks the final byte count and requires `stopped`. A disconnect ends the test. Manual, scheduled and website streams may cancel it at any point. Keep the test ID in diagnostics without logging any keys.

### 2. Destination snapshots

After `ready`, the PC sends the **entire desired list** whenever it changes. An empty list is normal while the PC contacts both platforms. Either one may be ready first. Examples use dummy keys.

```json
{"type":"destinations","destinations":[]}
```
```json
{"type":"destinations","destinations":[
  {"id":"youtube","url":"rtmps://a.rtmps.youtube.com/live2/EXAMPLE"},
  {"id":"facebook","url":"rtmps://live-api-s.facebook.com:443/rtmp/EXAMPLE?s_bl=1"}
]}
```

Reconcile by ID and URL. Leave unchanged outputs running. Stop removed outputs, restart changed ones and start new ones at a decodable boundary. Allow at most one of each ID. Preserve the full query string. Report a rejected target as `error` while valid destinations continue.

**Treat every URL as a credential.** YouTube keys can be reusable. Keep the URLs only in memory for the session. Never log authorization headers, URLs, keys, frames, raw FFmpeg errors or command lines. Disable payload capture in tracing and restrict access to process metadata. Pass arguments directly to a child process without a shell. Configure TLS peer verification. Require RTMPS and a strict per-platform allowlist of approved ingest hosts, ports and paths. Start with the endpoints above, confirm actual platform variants in staging and explicitly approve any others. Reject credentials in the authority, fragments, private or local network destinations, unexpected protocols and redirects. Enforce egress restrictions. Do not accept arbitrary proxy targets. See [OWASP WebSocket guidance](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html).

### 3. Media and buffering

Each binary message contains a chunk of the **same continuous MPEG-TS byte stream**. Concatenate in order. Chunk edges can split a 188-byte packet, PES or keyframe. The PC encodes H.264 at 30 fps with a two-second keyframe interval and AAC stereo at 48 kHz. Resolution and bitrate can change on a new recording. Accept binary messages up to at least 1 MiB. Keep control messages small. The PC caps incoming messages at 16 KiB.

- Assemble TS packets and synchronize at a decodable point with program tables and a keyframe. A reconnect can start mid-stream. Buffer about eight seconds of media time, then pace output against the media timestamps and a monotonic clock. During a brief input gap consume that reserve. Avoid bursting queued bytes when input resumes.
- Use a bounded shared memory buffer with independent output cursors and bounded per-output queues. A starting limit of 16 MiB for media and a 15-second maximum backlog should cover normal operation. Measure the total process footprint including FFmpeg. Drop stale data to a safe live keyframe if necessary.
- Run independent remuxers or equivalent isolated writers. A typical FFmpeg pipeline reads MPEG-TS from stdin and uses `-c copy -f flv` for the approved RTMPS destination. Avoid double pacing. Track output progress. Restart only the affected writer on stall or disconnect with capped backoff. Keep accepting input and serving the healthy destination.
- A text message `{"type":"reset"}` means a new encoder timeline. Discard old buffered media, reset demuxers and timestamps and reacquire a decodable start. Keep the targets and cumulative receive counter for that socket.

### 4. Status and reconnection

Send a full status **every second**, including while waiting for targets, buffering, idle or draining. Start immediately after the start acknowledgement. Example follows.

```json
{"type":"status","receivedBytes":1428160,"destinations":[
  {"id":"youtube","state":"live","sendKbps":3120,"behind":0},
  {"id":"facebook","state":"retrying","sendKbps":0,"behind":2}
]}
```

| Field | Meaning |
| --- | --- |
| `receivedBytes` | Required cumulative count of **binary payload bytes received** on this socket, starting at zero. Count upon receipt, before buffering or forwarding. Exclude JSON and framing. Never reset on encoder reset. |
| `destinations` | Required array. Include every current target, including failures. Use `[]` if empty. |
| `state` | `connecting` while waiting or buffering, `live` once output is advancing, `retrying` during recovery, `error` for a rejected or permanently failed target. |
| `sendKbps` | Optional numeric outgoing kilobits per second for this target. |
| `behind` | Optional extra seconds queued for this target **beyond** the intended buffer. |

The PC measures its own upload backlog from acknowledgements. Counting only forwarded data would make the buffer look like upload congestion. A silent socket, invalid report, stalled acknowledgements or excessive pending bytes can cause a reconnect. The PC retries an established session after 1, 2, 4, 8 and up to 15 seconds. It sends a new start with the same session ID and the current target list. The latest authenticated connection for that session supersedes the old one. Fence old close handlers, clear stale buffers, and reset the receive counter to zero on each new socket. The PC drops video during disconnection and never automatically switches to Direct.

The PC also accepts optional nonnegative integer `reserveMs`, `framesParsed` and `skippedFrames` in status. If unavailable, they stay unknown. The eight-second target is a configuration value. Only the relay can report its actual media reserve. Keep skip counts in frames separate from counts of skip events.

The local queue has a 128 KiB write window (plus the last write), an 8 MiB pending byte limit and a 30-second age limit. `queueAgeMs` measures the age of the oldest unconfirmed encoder chunk, including status reporting latency. `relay.unconfirmed` logs the affected chunk range at disconnection. `relay.skipped` counts bytes discarded while offline. Neither identifies viewer frames. The PC preserves media and reset order through a quality change. A v1 reset still clears the relay timeline.

Only v1 is enabled. The PC has local sequence tracking and a replay queue for testing, but reconnects discard old data until a resumable wire format, session lifetime, timestamp handling and drain contract are agreed and verified in staging. Never replay legacy payloads across v1 sockets.

### 5. Stop and cleanup

On `{"type":"stop"}`, finish queued video at playback speed, close the outputs and respond `{"type":"stopped"}` before closing. Keep reporting status while draining. ManarahScreen allows up to three seconds for local encoder output to finish, then waits up to 15 seconds for relay confirmation before ending platform broadcasts. An operator can explicitly end the current drain early. If the socket disappears unexpectedly, close its outputs, release credentials and buffers, and allow an immediate reconnect. Clean up child processes on every exit path. An interrupted connection can lose the buffered tail.

Count incoming media or control traffic as proof of life alongside pongs. A pong can wait behind queued video. Closing a busy socket for a late pong can repeatedly interrupt the initial buffer fill. A PC dropping a sustained backlog can also reconnect to start fresh at a lower bitrate. In that case the new socket starts with `start` and the current destinations, without a `reset` on the old socket.

## Deployment and acceptance

1. Deploy to a test host first. Return the bare HTTPS origin to the operator. Transfer the dedicated key through a secure channel. On the MIC website, open **Admin → Settings → Muse → Streaming relay → Show the relay settings → Copy both lines**. The clipboard contains `STREAM_RELAY_URL` and `STREAM_RELAY_KEY` assignments. Keep **Direct** selected initially.
2. On the display PC under **Admin → Live Stream → Setup → Upload route**, paste into either field and press **Check and save**. For an existing configuration use **Change settings** to replace it or **Check relay** to retest it. A failed check keeps the previous pair. Test a wrong key, unavailable service and unsupported version. Verify an unavailable relay prevents platform creation, and check that the probe never interrupts a stream.
   - Run **Test relay upload**, then **Start test in 5 seconds** and close the admin tab. Verify the second upload starts after five seconds with no platform targets. Reopen Admin after 30 seconds and check that both timestamped results appear. Repeat with a controlled stream starting during the delay. Verify the timer is cancelled and no test upload starts after the stream.
3. Select **Relay** while stopped. With two enabled targets and 4.39 Mbps saved, verify the estimate shows 720p at 3,000 kbps, about 3.38 Mbps total. Verify one inbound media stream and two independent outbound streams. Test each platform alone and both orders of arrival. Use controlled test destinations before any public broadcast.
4. Test a three-second uplink pause after the buffer fills, slow Facebook output, a socket drop, encoder reset, service restart and normal stop with a visible end marker. Measure viewer delay and verify the marker reaches both players. Check the Facebook Page from a non-admin account and check YouTube visibility separately. Verify title, schedule, website commands and a resumed start.
5. Soak test for at least one typical event. Record peak memory, CPU, website response time, bytes received and sent, queue times, reconnects, drain success and estimated monthly transfer. Keep only periodic measurements and sanitized events. Review logs for leaked credentials. Return results and the service deployment instructions.
6. To roll back, stop, wait for buffered video to finish, select **Direct** and restart the stream. No website API migration or account reconnection is required.

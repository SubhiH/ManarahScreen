# ManarahScreen

> **Manarah** (منارة) — "minaret / lighthouse." A guiding display for the masjid.

ManarahScreen is a kiosk web app for masjid monitors. It shows today's prayer times (Adhan + Iqama for the 5 prayers, Sunrise, and Jumu'ahs), a Hijri + Gregorian clock, and a carousel of event slides sourced from Masjidal or a custom public API plus a local folder.

## Features

- Three selectable display layouts: sidebar-right, sidebar-bottom, top-bar (size configurable).
- Full-screen Adhan countdown overlay when the next prayer is ≤1 min away, and the same overlay counting down to Iqama over its last 50s with a straighten-the-rows reminder (both configurable; Iqama one turns off at 0).
- Inline post-Sunrise (Ishraq) counter, default 15 min — non-intrusive, never full-screen.
- Dims the slides only (prayer sidebar stays visible) for 10 min after each Iqama (configurable).
- Optional adhkar after salah, shown full-screen in the slide area once the dim window ends. On/off, duration, and the adhkar themselves (add, edit, reorder, remove, and a colour per dhikr) are all editable in `/admin`.
- Every overlay can be previewed from `/admin` without waiting for the real time window: `/?test=countdown|iqamah|sunrise|dim|adhkar|dua`.
- Independently select Masjidal for prayer times and Masjidal, a custom public API, or neither for remote slides.
- Optional text-based Dua slide from UmmahAPI with Arabic, transliteration, translation, source, and a configurable multi-day cache. Text is measured and scaled to fill the screen, so short and long duas are both as large as they can be.
- Flyers are checked for changes every 5 minutes (adjustable under Sync); only new or changed ones are downloaded. Prayer times sync daily, and anything can sync on demand. Remote slides are cached locally for offline use.
- Drop image/video files into `slides/` — they appear automatically.
- PIN-protected `/admin` settings page.
- Live streaming to YouTube and/or a Facebook Page from the display PC itself — no Restream/StreamYard and no cloud server — with a title banner, logo and stream schedule, and start / stop / schedule requests from the masjid website (Muse). See [Live streaming](#live-streaming).

## Setup

```bash
npm install
npm run dev     # server on :4000, web dev on :5173
```

Open http://localhost:5173/admin, set a PIN, configure the prayer and slide data sources, then click **Sync now**.
Open http://localhost:5173/ for the display view.

## Production kiosk

```bash
npm run build
npm run start   # Express serves both API + built web on :4000
```

Then launch Chrome against the display URL:

```bash
chrome --kiosk http://localhost:4000/
```

## Live streaming

Admin → **Live Stream** sends the display's camera (the same input as the live feed, e.g. NDI) and its microphone to YouTube, a Facebook Page, or both, with the stream title in a banner, the masjid logo and, if you like, a QR code drawn on the video.

How it works: the display page (open in Chrome **on the display PC**, at `http://localhost:4000/`) records the camera and mic, draws the title banner, logo and QR code onto the video, and hands the recording to the local server. The server encodes it once with FFmpeg. Direct mode sends a copy to each platform over RTMPS. The optional relay forwards a single upload from the PC. If one platform drops, only that one reconnects. Only a display opened on the PC itself (localhost) is accepted as the source, and only one tab there sends at a time; `/?test=…` preview tabs never do.

### Setup, once

1. `npm install` on the display PC (downloads FFmpeg via `ffmpeg-static`). Run it again after an update that adds a package (the QR code needs `qrcode-generator`).
2. **Facebook Page** (optional): connect the Page so each stream goes live on it by itself (below). Or use a stream key: facebook.com/live/producer → your Page → Streaming software → Advanced settings → turn on *Persistent stream key*, and paste the server URL and stream key into Admin → Live Stream → Facebook Page. With a key, someone has to press Go live in Live Producer every time.
3. **YouTube** (optional): either paste the stream key from YouTube Studio (title and privacy then come from YouTube Studio), or connect the YouTube account so Admin chooses them (below).
4. Under *On the picture*, upload the logo and pick the banner style (Classic, or Rounded like a name tag) and colour. The local preview targets 12 frames per second. Use the platform links to check playback.

### Connect YouTube (title and public / unlisted / private from Admin)

With the account connected, every stream becomes its own YouTube video with the stream title and the privacy chosen in Admin. It starts by itself when the video arrives and ends when the stream stops. A stream that never received video is deleted rather than left as an empty "upcoming" video.

1. console.cloud.google.com, signed in with the Google account that manages the channel → create a project (any name).
2. APIs & Services → Library → **YouTube Data API v3** → Enable.
3. OAuth consent screen (Google Auth Platform): user type **External**, app name and your email. Under *Audience*, check the publishing status. [Google limits refresh tokens for this scope to seven days](https://developers.google.com/identity/protocols/oauth2#expiration) when an external app is in Testing. For longer access, select **Publish app** and reconnect YouTube in Admin.
4. *Clients* → Create client → type **Desktop app**. Paste the client ID and secret into Admin → Live Stream → YouTube and press Save.
5. Press **Connect YouTube account**, sign in, pick the masjid's channel, and allow access. Google will say the app isn't verified: choose Advanced → Go to *(app name)*.
   - Best done in Chrome on the display PC: the last page says "YouTube connected".
   - From another computer, that last page can't load ("This site can't be reached"). Copy its whole address from the address bar into the box Admin shows, then press Finish.
6. The channel must be allowed to live stream (youtube.com/features; the first time can take up to 24 hours).

Each stream uses about 150 of the 10,000 free daily API units. If creating the broadcast fails and a stream key is saved, YouTube falls back to the key and Admin says why.

### Connect Facebook (goes live on the Page by itself, with the title)

With the Page connected, ManarahScreen requests a live video with the stream title and second line. Admin checks the video status and looks for its ID in the Page’s [recent published posts](https://developers.facebook.com/docs/graph-api/reference/page/published_posts). Check the link with a viewer account to confirm the audience. Stop ends the live video.

You log in with your own Facebook account, the one that manages the Page. The display PC keeps only the Page's own access token, in `data/app.db`. It can act only as the Page, can't post to your profile, and doesn't expire. Remove it any time in Facebook → Settings → Business integrations, or with Disconnect in Admin.

1. developers.facebook.com, logged in with your Facebook account (the one that manages the Page). Register as a developer if asked.
2. My Apps → **Create app**. Name it (e.g. "Masjid Stream"; "Facebook" and "FB" aren't allowed in the name) → Next. Use cases: **Other** → Next. App type: **Business** → Next. Business portfolio: *I don't want to connect a business portfolio yet* → Create app.
3. App settings → **Basic**: paste the **App ID** and **App secret** into Admin → Live Stream → Facebook Page and press Save. On Meta's page, fill in a **Privacy policy URL** (any page of the masjid's website) and a **Category**, then Save changes.
4. Switch **App mode** from Development to **Live**. Also check the audience of the Page post. If Meta asks for more first (an icon, a data deletion URL), add them on the same Basic page.
5. **Graph API Explorer** (developers.facebook.com/tools/explorer): *Meta App* = your app, *User or Page* = **Get User Access Token**. Add `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, `business_management` (needed when a business portfolio owns the Page), and `publish_video` if it's offered. Press **Generate Access Token**, continue as yourself and tick the masjid's Page (and its business, if asked).
6. Copy the token (starts with `EAA`) into Admin and press **Connect Facebook Page**. That token lasts only an hour or two; the server swaps it straight away for the Page's own token. If you manage several Pages, Admin asks which one.
7. Facebook only lets apps go live on a Page with at least 100 followers, from an account at least 60 days old.

If creating the live video fails and a stream key is saved, Facebook falls back to the key (press Go live in Live Producer) and Admin says why. If Facebook stops accepting the connection (password changed, access removed), Admin says so; connect again with a new token.

### Going live

The top of the Live Stream tab has the preview on the left, and on the right the title, the second line, **Go live** / **Stop stream** and the checks.

- **By hand:** set the title (and an optional second line, e.g. the speaker) and press **Go live**. Saving a new title while live changes the banner within seconds, and also renames the YouTube video and the Facebook live video when they're connected. Press **Stop stream** when done.
- **On a schedule:** under *Stream schedule*, add slots that repeat every week (e.g. Friday 12:15–13:00) or happen on one date, each with its own title. At the start of a slot the stream goes live with that title; at the end it stops. Go live and Stop still work in between. Back-to-back or overlapping slots run as one stream, and the title follows the newest slot.

### On the picture

The title banner, the logo and a QR code each have a switch, a place and a size. Changes show in the preview at once and on a running stream within a few seconds.

- **Move:** drag it on the preview with the mouse, or use its position pad: the corner squares jump to a corner, the arrows nudge it, and the middle button puts it back where it starts (banner bottom left, logo top right, QR code bottom right). It always stays inside the picture.
- **Size:** − and + (50% to 200%).
- **QR code:** paste the link (https:// is added if it's missing) and an optional short text under it, e.g. *Scan to donate*. It's drawn as a white card, sharp enough to scan even when a slow upload lowers the stream to 360p.

### Upload route

**Admin → Live Stream → Setup → Upload route** defaults to **Direct**. The saved choice applies to manual, scheduled, website and resumed streams. Stop the stream before changing it.

- **Direct** sends one copy to each platform from the display PC.
- **Relay** sends one copy to the MIC relay for forwarding. The default v1 route uses one video connection and requests eight seconds of buffering. Optional v2 divides the same video across eight connections and builds a 20-second reserve before forwarding. Platform delay comes on top of that. A short network gap may use that reserve. A sustained shortage of bandwidth can still lower quality.
- Once the [relay service](STREAMING_RELAY.md) is available, open **Admin → Settings → Muse → Streaming relay** on the MIC website. Press **Show the relay settings** and **Copy both lines**.
- On the display PC, open ManarahScreen Admin on localhost. Under **Live Stream → Setup → Upload route**, paste into either field. If already configured, press **Change settings** first. Press **Check and save** to test without sending video. Once it succeeds choose **Relay** and verify playback during a controlled broadcast.
- Before an event, **Test relay upload** checks one v1 connection from the display PC to the relay while stopped. It sends up to 4.5 Mbps of empty transport packets for 12 seconds with no camera or platform destinations. A stream start takes priority. The result uses bytes acknowledged by the relay and does not change the saved upload speed. Full 720p needs about 3.4 Mbps sustained. A short check cannot guarantee the whole broadcast or verify publication.
- To compare with remote desktop disconnected, run **Test relay upload** while connected, then press **Start test in 5 seconds**. Disconnect remote desktop immediately, leaving ManarahScreen running on the PC. Reconnect after about 30 seconds. **Live Stream → Setup → Upload route** shows the latest **Instant** and **Delayed** results with their times. Starting a stream cancels a waiting or running test.
- While live, the Relay row shows recent receive speed and disconnects. A connected socket can still be waiting for output. On v1, if two recent connections each lasted at least 4.5 seconds and acknowledged less than half the video before disconnecting, ManarahScreen can lower quality for this broadcast. Check the log for `relay.disconnected`, `relay.upload_test` and `quality.reduced`.
- The PC stores the verified URL and key in its local SQLite database. Protect this file and its backups. Failed checks leave existing settings intact. Changes apply immediately without a restart. To use the optional `STREAM_RELAY_URL` and `STREAM_RELAY_KEY` environment defaults again, choose **Direct**, then **Remove settings**.
- The relay receives stream addresses and keys. Google and Facebook account tokens stay on the PC. Use only a trusted relay. If the initial connection fails, the stream cannot start. If it drops during a broadcast, the PC retries the relay. To switch back, stop the stream, wait for buffered video to finish, choose **Direct** and start again.

### Verify 720p without publishing

1. Stop streaming. Under **Upload route → 720p video upload test**, press **Check relay** and confirm v2 support. Choose **v2 · 1 connection**, **1400 kbps** and **3 minutes**. Press **Start video test in 5 seconds** and disconnect remote desktop. Leave ManarahScreen running. Return after about four minutes. Repeat with **v2 · 8 connections** at the same bitrate and duration, even if the first test failed. The test selector leaves the broadcast setting unchanged.
2. The display PC sends a moving FFmpeg test pattern with a frame number, source clock and tone. The test uses no camera, microphone, platform account or publishing destination. The server keeps the last six results for comparison. Any actual stream start takes priority.
3. **Pass** means the PC generated the expected source frames in real time, the relay acknowledged the bytes and confirmed the final drain. On v2 the relay also has to parse the expected frame count with the requested connections and no reported skips or pauses. This cannot establish spare bandwidth, decoded frame continuity or viewer delay. **Fail** means delivery fell behind, the relay reported losses or the test could not verify completion. **Incomplete** means the test was cancelled or could not run correctly. Check FFmpeg and its drawtext filter for source errors.
4. If eight connections pass, repeat with eight for **30 minutes** and compare the oldest pending upload and receive rate. Run higher profiles separately if needed. For an upload budget with 20% spare, allow at least **2.07, 2.88 or 4.23 Mbps** of sustained capacity to this relay for 1400, 2000 or 3000 kbps video respectively. The test sends at a fixed rate. A pass at 1400 alone cannot establish 2.07 Mbps of capacity.
5. Use **Download streaming logs** and the test ID to match the relay operator's records. The `relay.video_test_sample` events include source frame count, total encoded rate including audio and packaging, CPU, event-loop timing, queue age, recent receipt rates and optional relay measurements.

After successful tests, choose **Relay → Relay protocol for broadcasts → v2 · 8 connections** while stopped. Test viewer playback privately before a public event. A relay advertising only v1 uses the v1 profile for broadcasts. An explicit v2 test requires v2 support.

Normal **Stop stream** lets FFmpeg finish and waits up to 45 seconds for v2 or 15 seconds for v1 before ending the broadcasts. The countdown shows the time limit. **Stop immediately** requires confirmation and may cut off buffered material. Check the final result and `relay.drain` event. A completed drain covers the final buffer only. Earlier encoder resets and disconnects can still cause skips in v1.

### From the website (Muse)

Admins can ask Muse in WhatsApp to start the stream now, stop it now, or schedule it for a date and time, from anywhere. The masjid website keeps those requests. The display PC checks in with the website every 15 seconds, acts on them, and reports back how the stream is going, which Muse repeats to admins. The website's side is described in `STREAM_API.md` in the website repo.

1. On the website: Admin → Settings → Muse → **Screen computer** → create the key (it starts with `micscreen_` and is shown only once).
2. Here: Admin → Live Stream → **Website requests (Muse)** → paste the key and press Save. The status line should say *Connected* within a few seconds.

- **Start / stop** from the website work like Go live / Stop in Admin, and win over the schedule until its next start or end. A start while already live only changes the title. Each request is acted on once, even across a restart.
- **Scheduled streams** from the website appear under *Stream schedule* (read-only; change or cancel them on the website) and are followed like the Admin slots. The schedule switch applies to them too. The last list is kept, so they still start and stop on time if the website or the internet is down.
- **Allow starting, stopping and scheduling the stream from the website** (on by default) switches control off without removing the key. The PC then still reports how the stream is going, but refuses start and stop requests straight away (they never run later) and doesn't follow the website's slots.
- If the website refuses the key (it was replaced or removed there), the card says so; create a new one and paste it in.

### Checks

Under the Go live button:

- **Before going live:** whether the display page is open on the display PC, the saved YouTube connection can supply an access token (and which channel and privacy are selected), and the Facebook Page is linked (or has a stream key). FFmpeg shows up only if it can't run.
- **Check connections** tests both linked accounts, including any switched off for the next stream. It refreshes YouTube access, checks the channel and queries the live streams API. It also checks the Facebook Page identity and posting permissions. The test creates no broadcast or post. Verify stream keys, playback and audience visibility during a stream.
- **Preview** shows the camera, banner, logo, QR code and mic level while the Live Stream tab is visible. The preview targets 12 fps while idle. It pauses during streaming, upload tests and the final drain, then resumes automatically. Slow viewers skip to the newest picture. The preview rate counts pictures drawn in Admin, separate from the 30 fps broadcast target. Check actual viewer delay and smoothness using the platform links on another device.
- **While live:**
  - **Video:** camera feed frame rate when available and FFmpeg’s encoding rate. A low camera rate can produce choppy motion even with 30 fps output.
  - **Upload:** how far video is queued for each destination and the current encoding quality.
  - **Sound:** the mic's level, as a meter. The row turns amber after 20 seconds of quiet. That's normal between talks; if someone is speaking, check the mic and the mixer.
  - **Facebook:** with the Page connected, Admin checks Facebook every 20 seconds and shows whether a matching post appears among the Page’s 25 most recent published posts. A missing match or failed lookup leaves publication unconfirmed. With a stream key, follow the link to Live Producer and press **Go live**.
  - **YouTube:** with the account connected, Admin asks YouTube itself every 20 seconds whether the broadcast is on air and how good the signal is, and shows any problem YouTube reports. That includes a broadcast ended in YouTube Studio, or one that hasn't started after 90 seconds.

### Streaming logs

Open the display PC's **Admin → Live Stream → Download streaming logs** from any computer that can reach it. The download includes the last 30 UTC calendar days. If you report an issue, include the approximate local time, time zone, and which platform was affected.

Each line is a JSON record with a UTC timestamp. Use the session ID to follow one stream across events. Look for connection checks, account renewal failures, YouTube signal reports, Facebook Page post checks, quality changes, and reconnects. While streaming, a sample about every 10 seconds records the following measurements when available.

- **Source** includes the camera frame rate, incoming video and audio bitrate, longest gap between chunks, and peak wait in the display browser.
- **Encoder** includes FFmpeg speed, frame rate, output bitrate, and peak wait for the encoder. CPU use and free memory cover the whole server PC.
- **Node timing** appears in `sample` and relay upload test events. `eventLoopP99Ms` and `eventLoopMaxMs` record the 99th percentile and longest timer interval since the last sample. Around 20 ms is normal with this monitor. Large spikes indicate delays in the server process, which can also delay relay reports.
- **Relay** shows the recent acknowledged rate (`receiveKbps`) and unacknowledged bytes (`pendingBytes`). On compatible relays the PC sends numeric diagnostics every five seconds, including encoder rate, CPU use, queue size and preview state. On v2, check the reserve, connection count, recovered pieces, skipped frames and pauses. Unconfirmed pieces stay queued across reconnects.
- **Relay v1** clears its queue during a reconnect. Check `relay.disconnected` for the previous socket's final counts. When a backlog persists, the server uses sustained receipts to select a lower bitrate in one change, budgeting 80% of the measured rate. Short or stale readings allow only a single step for backlog. Below about 0.39 Mbps even the lowest setting can fall behind.
- **Destinations** shows each output separately. `muxKbps` comes from FFmpeg's output counter. `behindSeconds` estimates the video waiting to be sent. Platform API timings measure requests to YouTube and Facebook. Measuring actual viewer delay or buffering requires checking playback on another device.

While the preview runs, `preview.sample` records its local frame rate and bitrate separately so you can check for any impact on the broadcast.

The server writes asynchronously to `stream-logs` beside its database. It limits logs to 16 MiB per UTC day and removes older files automatically. If the disk falls behind, the server can skip records to keep streaming. Admin warns about write errors and the daily limit. The log omits video, audio, titles, credentials, and stream URLs.

### Notes

- **Quality → Measured upload speed (Mbps)** is optional. Test the display PC with streaming stopped and enter the upload result. Save it to plan the next start, including website and scheduled starts. The server budgets 80% of this speed across the required uploads, including audio and estimated overhead. Check **Next stream** for the resulting settings. With a blank or zero value, Relay at 720p starts at 1400 kbps video. Direct and v1 at 1080p retain the full selected starting quality. Passing video tests can increase the estimated packaging cost if the measured rate is higher. They never overwrite the saved speed.
- **Relay v2** keeps 720p, even if you previously selected 1080p. It adjusts video bitrate between 3000, 2000, 1400, 1000 and 700 kbps. After three stable minutes it can recover one step toward the starting rate. If 700 cannot fit, sustained congestion can still lose video. Check the log for `quality.floor` and `relay.skip`.
- At full quality allow about 3.5 Mbit/s per upload at 720p or 5 at 1080p. Relay uses one upload even with both platforms enabled. If video continues to queue, quality can drop for the rest of that stream, causing a short pause. At minimum quality a Direct output can reconnect at 15 seconds behind. The v1 relay allows a recovering backlog more time, with a last-resort reconnect at 25 seconds behind at minimum quality. Socket timeouts and memory limits can disconnect it earlier. This can interrupt that output briefly. A persistently slow connection may require streaming to fewer platforms.
- If the server restarts while streaming, it resumes on its own (on the same YouTube video and Facebook live video when they're connected).
- If the display has no microphone, the stream carries silence (platforms expect a sound track) and the Sound check says so.
- If the camera or recording freezes, the display restarts the recording by itself within about 10 seconds.
- With a stream key (Page not connected), Facebook doesn't publish by itself: every time, once the stream is running, press **Go live** in Facebook Live Producer (the preview appears there within a minute). The post's title is set there too.
- With a YouTube stream key (account not connected), YouTube reuses the title, description and thumbnail of the last stream; change them in YouTube Studio, or connect the account so each stream gets the title set in Admin.
- Troubleshooting on the display PC: in Chrome's DevTools console, `__manarahStream` shows recordings, frames and recent restarts.

## Notes

- Prayer times API: `GET /salah-timings/get-salah-by-date/1501/?time_zone=America/New_York` (authenticated).
- Slides library: `GET /libraries/getAll/1501?...&status=1`.
- Custom slide feeds use the format documented in [SLIDES_API.md](SLIDES_API.md). Only slides targeted to `Screen` are imported.
- All credentials are stored in `data/app.db` (sqlite) on the display device — no hard-coded secrets.
- Masjidal API details are in [masjidal.md](masjidal.md).

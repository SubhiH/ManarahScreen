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

Use Node.js 22.12 or later. Install dependencies on the display PC so npm selects the correct native image libraries.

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

## Speaker presentations

**Admin → Presentations** works with streaming off. A speaker can start, turn and end slides from the MIC website. These actions never start or stop a broadcast. Keep the regular display page open in Chrome on the PC, using the localhost address. Preview tabs are excluded.

1. Enable presentations on one display PC. The tab reuses the MIC screen computer key. If you add the key here for the first time, website control of streaming stays off. Check for **Speaker remote connected**.
2. Turn on **Show prayer times** to keep the regular prayer panels and use the slide area for the talk. Leave it off (the default) to use the whole monitor. Choose **Picture in picture**, **Side by side** or **Full screen** (called **Main view only** when prayer times are visible). Pick the presentation or the camera as the main view. Adjust the smaller view from 15% to 45% of the presentation area width. In **Picture in picture**, choose a corner or drag the smaller picture on the monitor or its Admin preview, including over the prayer panel. Use the arrow keys to fine-tune, Shift + arrows for larger steps and Home to restore the corner. The PC remembers the position. Use full-screen presentation to show slides without a camera on the monitor.
3. Choose what to send if a broadcast is also running. **Camera only** is the default and keeps the usual stream graphics. **Presentation only** fills the video with slides. **Match monitor** copies the presentation layout, main view, corner preset and size. The timetable and custom inset position stay on the monitor in every mode. Both slide modes omit the normal streaming graphics. These choices apply to both Direct and Relay and preserve microphone audio. The streaming pipeline still needs a working camera for video timing.
4. Create the talk in **Admin → Presentations** on the MIC website and share the speaker link and code. Use a PDF (up to 300 pages), JPEG, PNG or publicly accessible Google Slides link. Export PowerPoint as a PDF first. The PC prepares slides locally and returns small previews to the website.
5. Test with streaming off first. Start the talk on the phone, advance a slide, then end it. The regular monitor layout should return. During a broadcast, ending the presentation also returns online viewers to the normal camera feed.

The website and its speaker remote must be reachable to receive slide turns. The PC checks in every 15 seconds, reconnects automatically and removes local slides when a talk ends. During a presentation, slide-area countdowns, dimming and adhkar stay hidden so they do not cover the talk. The tab uses sample images for layout previews.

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
- **QR code:** paste the link (https:// is added if it's missing) and an optional short text under it, e.g. *Scan to donate*. It's drawn as a white card, sharp enough to scan even when a slow upload lowers the bitrate.

### Upload route

**Admin → Live Stream → Setup → Upload route** defaults to **Direct**. The saved choice applies to manual, scheduled, website and resumed streams. Stop the stream before changing it.

- **Direct** sends one copy to each platform from the display PC.
- **Relay** sends one upload to MIC for both platforms. It uses protocol v2 with eight connections and a 20-second reserve. Each platform adds its own playback delay. Short gaps can use the reserve. If upload stays below the encoded rate, a longer delay only postpones the shortage.
- Once the [relay service](STREAMING_RELAY.md) is available, open **Admin → Settings → Muse → Streaming relay** on the MIC website. Press **Show the relay settings** and **Copy both lines**.
- On the display PC, open ManarahScreen Admin on localhost. Under **Live Stream → Setup → Upload route**, paste into either field. If already configured, press **Change settings** first. Press **Check and save** to test without sending video. Once it succeeds choose **Relay** and verify playback during a controlled broadcast.
- **Check relay** verifies the saved connection and v2 support. **Test relay upload** sends a test pattern without publishing. A scheduled or manual start cancels the test. Neither check changes your settings.
- While live, the Relay row shows recent receive speed and disconnects. Check the platform rows for publication and verify playback separately.
- The PC stores the verified URL and key in its local SQLite database. Protect this file and its backups. Failed checks leave existing settings intact. Changes apply immediately without a restart. To use the optional `STREAM_RELAY_URL` and `STREAM_RELAY_KEY` environment defaults again, choose **Direct**, then **Remove settings**.
- The relay receives stream addresses and keys. Google and Facebook account tokens stay on the PC. Use only a trusted relay. If the initial connection fails, the stream cannot start. If it drops during a broadcast, the PC retries the relay. To switch back, stop the stream, wait for buffered video to finish, choose **Direct** and start again.

### Verify relay video without publishing

1. Stop streaming. Choose **Relay** and select the broadcast resolution under **Quality**. Expand **Upload route → Test relay upload**. Leave **Automatic** and **5 minutes** selected. Press **Start video test in 5 seconds**, disconnect remote desktop and leave ManarahScreen running. Return after about six minutes. If the result still says **Finishing**, let the queue drain.
2. The PC sends a moving picture and tone to the relay with no camera, microphone, platform account or publishing destination. Automatic uses the live encoder, starting bitrate and adjustment logic. Expand the result to see the bitrate changes. A single value means it held that rate. Tests leave the remembered broadcast rate unchanged. Any real stream start takes priority.
3. **Pass** requires eight connections at peak, all encoded frames and bytes confirmed, no reported skips or pauses and a clean stop. Automatic allows a one-second difference between the encoded count and the ideal 30 fps count over the whole test. **Fail** indicates a delivery or confirmation problem. **Incomplete** means the test was cancelled or could not run correctly. A pass cannot confirm camera quality, viewer playback or spare capacity.
4. Try **30 minutes** to check stability. For a fixed load, choose a specific bitrate for **3 minutes** or **30 minutes**. This sends a numbered pattern at the selected rate even if the queue grows. For 20% spare capacity allow **2.07, 2.88 or 4.23 Mbps** sustained upload for 720p at 1400, 2000 or 3000 kbps respectively. For 1080p at 1800, 3000 or 4500 kbps allow about **2.61, 4.23 or 6.25 Mbps**.
5. The PC keeps the last six results. Use **Download streaming logs** and the test ID to match the relay operator's records. Look for `sample` during an automatic rehearsal or `relay.video_test_sample` during a fixed-rate test.

Choose **Relay** while stopped and check **Quality → Starting rate**. Verify playback privately before a public event. If the relay lacks v2 support, update it or choose Direct explicitly.

Normal **Stop stream** lets FFmpeg finish. If there is a substantial backlog, the PC gives it up to 60 seconds to upload before requesting the final drain. It then allows 45 seconds for the relay to confirm completion before ending the broadcasts. **Stop immediately** requires confirmation and can cut off buffered video. Check the final result and the `relay.drain` event. A completed drain covers the ending only.

### From the website (Muse)

The same check-in supports [Muse screen controls](MUSE_SCREEN_CONTROLS.md) when the website implements them. Admins can hide and show an active talk without disconnecting the speaker, enable or disable presentations, change whether prayer times appear, select the online picture and choose Direct or Relay before streaming. Hiding a talk restores the usual display and returns a running broadcast to the camera. Use **Show presentation** in Admin → Presentations to restore the current slide locally.

Admins can ask Muse in WhatsApp to start the stream now, stop it now, or schedule it for a date and time, from anywhere. The masjid website keeps those requests. The display PC checks in with the website every 15 seconds, acts on them, and reports back how the stream is going, which Muse repeats to admins. The website's side is described in `STREAM_API.md` in the website repo.

1. On the website: Admin → Settings → Muse → **Screen computer** → create the key (it starts with `micscreen_` and is shown only once).
2. Here: Admin → Live Stream → **Website requests (Muse)** → paste the key and press Save. The status line should say *Connected* within a few seconds.

- **Start / stop** from the website work like Go live / Stop in Admin, and win over the schedule until its next start or end. A start while already live only changes the title. Each request is acted on once, even across a restart.
- **Scheduled streams** from the website appear under *Stream schedule* (read-only; change or cancel them on the website) and are followed like the Admin slots. The schedule switch applies to them too. The last list is kept, so they still start and stop on time if the website or the internet is down.
- **Allow Muse to control presentations and streaming from the website** (on by default) switches control off without removing the key. The PC then still reports how the stream is going, but refuses incoming commands straight away (they never run later) and doesn't follow the website's slots.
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

- **Source** includes the camera track frame rate, incoming video and audio bitrate, longest gap between chunks, and peak wait in the display browser. Check `source.camera` for the dimensions delivered to Chrome. Frame rate counts incoming frames and can include repeated images.
- **Encoder** includes FFmpeg speed, frame rate, output bitrate, and peak wait for the encoder. CPU use and free memory cover the whole server PC.
- **Node timing** appears in `sample` and relay upload test events. `eventLoopP99Ms` and `eventLoopMaxMs` record the 99th percentile and longest timer interval since the last sample. Around 20 ms is normal with this monitor. Large spikes indicate delays in the server process, which can also delay relay reports.
- **Relay input** shows the relay’s own 5- and 30-second rates including retries and headers. **Confirmed in order** counts only payload through the last contiguous acknowledgment. This can pause while newer pieces arrive ahead of a missing piece. The test average includes upload catch-up and excludes the relay playing its reserve. Compare the peak PC queue, recovered pieces, skipped frames and pauses.
- **Azure logs** combine the relay's measurements with numeric PC reports sent every five seconds. Use [the session query](STREAMING_DIAGNOSTICS.kql) in the relay's Log Analytics workspace. See [measurement definitions and limitations](STREAMING_RELAY.md#reading-azure-diagnostics). Direct mode and events while disconnected stay in local logs.
- **Destinations** shows each output separately. `muxKbps` comes from FFmpeg's output counter. `behindSeconds` estimates the video waiting to be sent. Platform API timings measure requests to YouTube and Facebook. Measuring actual viewer delay or buffering requires checking playback on another device.

While the preview runs, `preview.sample` records its local frame rate and bitrate separately so you can check for any impact on the broadcast.

The server writes asynchronously to `stream-logs` beside its database. It limits logs to 16 MiB per UTC day and removes older files automatically. If the disk falls behind, the server can skip records to keep streaming. Admin warns about write errors and the daily limit. The log omits video, audio, titles, credentials, and stream URLs.

### Notes

- **Relay → Quality** uses automatic bitrate on manual, scheduled and website starts. Select 720p or 1080p once. The PC keeps that resolution throughout the broadcast. No upload speed entry or test is required. The initial video limit is 1400 kbps for 720p or 1800 kbps for 1080p.
- The PC checks the queue and relay reserve every two seconds. A sustained backlog or relay warning lowers the limit. With a full buffer and three stable minutes of confirmed delivery it can try a higher step, up to 3000 kbps at 720p or 4500 kbps at 1080p. After lowering the limit it waits at least five minutes before trying to raise it. At the 700 kbps minimum, persistent congestion can still interrupt playback.
- After a clean stop, the PC remembers a rate supported by at least 90 seconds of stable delivery for seven days, separately for each relay address and resolution. Remembered starts are capped at 3000 kbps. Fixed-rate tests leave live settings alone. Look for `quality.saved`, `quality.reduced`, `quality.restored` and `quality.floor` in the PC log. The relay receives the current limit as `pc.level`.
- **Direct → Quality** keeps the selected picture size. With no saved measurement or history it starts at 1000 kbps per platform for two uploads, or 1400 kbps at 720p and 1800 kbps at 1080p for one. **Upload speed** is optional. A value here caps Direct at 80% of that speed divided across platforms, including an allowance for audio and packaging. Clear a stale measurement to remove the cap. The relay ignores this setting.
- Direct watches the age of queued video and each local FFmpeg publisher's progress. It can lower the bitrate without closing the publishers. After three steady minutes on all outputs it can try one higher step, with a five-minute cooldown after a reduction. A clean stop saves a rate sustained for at least 90 seconds for up to seven days, separately by resolution and number of platforms. A low bitrate can soften detail even at 1080p.
- Direct sends immediately. Each destination can queue up to 60 seconds or 32 MiB of video on the PC. A stalled connection or a growing backlog at the minimum rate can trigger an earlier reconnect for that destination. This local queue cannot keep viewers supplied during an internet outage. Stop allows up to 20 seconds for the local publishers to finish before closing the broadcasts. Check `direct.drain` in the PC log. Only a separate playback check can verify what viewers received. **Test relay upload** always goes to the relay. **Go live** in Direct mode starts actual broadcasts.
- The PC keeps up to 60 seconds of unconfirmed video, bounded by 48 MiB and 16,384 pieces. This is extra capacity for short dips. The relay still starts with a 20-second reserve. A long outage or sustained shortfall can still cause gaps or a failed test. A longer queue cannot extend the relay's 30-second reconnect grace or guarantee a maximum viewer delay.
- Both routes use x264 medium with two B-frames. Live video uses capped variable bitrate (CRF 18), so still scenes can consume less bandwidth. The selected bitrate is the video rate ceiling over the encoder buffer. Only fixed-rate diagnostics hold a constant target. Two consecutive ten-second samples of at least 85% host CPU trigger `encoder.cpu_fallback` to veryfast for the rest of the stream. For Direct allow about 3.5 Mbps per platform for full 720p or 5 Mbps for 1080p before reserving headroom.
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

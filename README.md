# Session Network Recorder

A Chrome extension that records every network call a tab makes between **Start** and **Stop**,
with request payloads, response bodies and the real cookie headers, and turns the recording into
something you can build an automation (RPA) from: a Python script, cURL commands or a HAR file.

Everything is recorded, stored and exported on your own computer.

## Install (from this folder)

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick this folder.
4. Pin the extension so its icon is visible.

Needs Chrome 125 or newer (also works in Edge and Brave).

## Record a session

1. Open the site you want to automate.
2. Click the extension icon, then **Start recording**. Chrome shows a bar saying the extension
   "started debugging this browser": that is how request and response bodies are read. Leave it;
   pressing **Cancel** on that bar stops the recording.
3. Do the steps by hand. Type a note and press **Mark** before each step ("after login",
   "download letter") so the recording is split into steps.
4. Click the icon again and press **Stop and open**.

Shortcuts: `Alt+Shift+R` starts or stops, `Alt+Shift+M` adds a marker.

Options (in the popup or under **Settings**):

- **Response bodies:** API calls and pages (default), everything, or none.
- **Reload the page when recording starts**, to capture the first page load too.
- **Also record tabs this page opens**, for login pop-ups and reports that open in a new tab.

## Use the recording

The recordings page lists the calls in order, with markers and page changes between them.

- **Filters:** API, Pages, WebSocket, Static, All, plus a search box that also looks inside
  payloads and responses.
- **Details:** headers, payload, response, and ready-to-copy Python, cURL and `fetch` code.
- **Dynamic values:** a call that uses a value from an earlier response (a token, an id, a view
  state) is flagged, with a link to the response it came from. Those are the values an automation
  must read at run time.
- **Export:** a Python `requests` script, a HAR file, a cURL script or JSON. It exports the rows
  shown, or only the rows you tick.
- **Mask secrets** (on by default) replaces cookies, tokens, passwords and OTPs with `***` in what
  you view, copy and export. Turn it off only when you need the real values.

The Python script is a starting point, not a finished bot: it replays the calls in order with a
`requests.Session()`, and marks each dynamic value with a `# DYNAMIC` comment.

## Two builds

`python3 scripts/build.py` makes both, each as a folder you can load unpacked and a zip.

| Build | Folder | What is different |
|---|---|---|
| Public | `dist/public/` | Records and exports locally. No network code and no host access; the build fails if either appears. This is what goes on the Chrome Web Store, and it is the same as loading this folder directly. |
| Internal | `dist/internal/` | The same, plus an optional summary to AI Monitor (off by default). |

### The internal build's AI Monitor summary

Under **Settings** you can enter an AI Monitor address and a reporting key; after each recording
one short summary is sent.

- **Sent:** that a recording happened, its duration, and counts of requests, API calls, failures,
  pages and markers. If you allow it, the host names called, each with a count, failures and
  average time.
- **Never sent:** URL paths, query strings, headers, cookies, tokens, payloads, response bodies,
  page titles or marker text.
- If AI Monitor is slow, down or rejects the key, recording and export work exactly the same; the
  recording page says the summary was not reported.

Use a personal ingest key created only for this extension. The code is in `internal/`, and the
Settings page shows an example of exactly what is sent.

## Limits

- One recording at a time.
- Chrome's own pages (`chrome://`, the Web Store) cannot be recorded.
- A tab opened by the recorded page is attached a moment after it opens, so its very first
  request can be missed.
- Bodies larger than the limit in Settings (1 MB by default) are cut; images, fonts, scripts and
  styles are skipped unless you choose "everything".
- If another debugger is attached to the tab, recording cannot start.
- Only record sites and accounts you are allowed to automate. A recording contains whatever the
  site sent and received, including personal data.

## Develop

```
npm install                 # only needed for the browser test
npm test                    # unit tests (exports, masking, what the internal summary contains)
CHROME_PATH=/path/to/chromium npm run test:e2e   # records a demo site in a real browser, both builds
npm run build               # builds dist/public and dist/internal, and a zip of each
```

| Path | What it is |
|---|---|
| `src/background.js` | The recorder (service worker, Chrome debugger API) |
| `src/db.js` | Local storage (IndexedDB) |
| `src/exporters.js` | HAR, cURL, Python, masking, dynamic values |
| `src/report-hook.js` | Runs after a recording stops; does nothing in the public build |
| `internal/` | The AI Monitor summary, laid over the public files by the internal build |
| `store/` | Screenshots for the store listing |
| `popup/`, `viewer/`, `options/` | Start/Stop, the recordings page, Settings |

## Publish to the Chrome Web Store

1. `npm run build` and upload `dist/session-network-recorder-<version>.zip` (the public build) in the developer dashboard.
2. Permission reasons to give the reviewer:
   - `debugger`: read request and response bodies of the tab the person chose to record.
   - `storage`, `unlimitedStorage`: keep recordings on the device.
   - `activeTab`: start on the tab the person clicked the icon in.
3. Link `PRIVACY.md` as the privacy policy, and declare that no data is sold or used for anything
   but the feature.

## Licence

MIT. See `LICENSE`.

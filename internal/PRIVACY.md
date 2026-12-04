# Privacy policy: Session Network Recorder (internal build)

## What the extension records

Only while you have pressed **Start**, and only for the tab you started it on (and tabs that tab
opens, if that option is on): the network calls the page makes, including addresses, headers,
cookies, request payloads and response bodies.

## Where it is kept

In your browser profile on your own computer (IndexedDB and extension storage). It is not
uploaded anywhere. Exports are files you save yourself. Deleting a recording, or removing the
extension, deletes the data.

## What leaves your computer

Nothing, unless you turn on **Report a summary to AI Monitor** in Settings and enter an address and
a key. In that case, after each recording, one summary is sent to that address only:

- that a recording happened, when, and how long it took;
- counts of requests, API calls, failures, pages and markers;
- if you leave "Include host names" on: the host names called, each with a count, failures and
  average response time.

It never contains URL paths, query strings, headers, cookies, tokens, request payloads, response
bodies, page titles or marker text. The key you enter is stored in your browser profile and sent
only to the address you entered.

## What is not done

No analytics, no advertising, no tracking, no sale or sharing of data, and no remote code: every
script the extension runs is inside the extension package.

## Permissions

- **debugger:** to read request and response bodies of the tab you record. This is why Chrome
  shows a "started debugging this browser" bar while recording.
- **storage, unlimitedStorage:** to keep recordings on your computer.
- **activeTab:** to start on the tab where you clicked the icon.
- **Optional host access:** requested only for the AI Monitor address you type in Settings.

## Your responsibility

A recording holds whatever the site sent and received, which can include personal data and
credentials. Record only sites and accounts you are allowed to, keep "Mask secrets" on when you
share an export, and delete recordings you no longer need.

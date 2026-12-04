# Privacy policy: Session Network Recorder

## What the extension records

Only while you have pressed **Start**, and only for the tab you started it on (and tabs that tab
opens, if that option is on): the network calls the page makes, including addresses, headers,
cookies, request payloads and response bodies.

## Where it is kept

In your browser profile on your own computer (IndexedDB and extension storage). It is not
uploaded anywhere. Exports are files you save yourself. Deleting a recording, or removing the
extension, deletes the data.

## What leaves your computer

Nothing. The extension contains no code that sends data anywhere, and it asks for no access to
any website beyond the tab you choose to record.

## What is not done

No analytics, no advertising, no tracking, no sale or sharing of data, and no remote code: every
script the extension runs is inside the extension package.

## Permissions

- **debugger:** to read request and response bodies of the tab you record. This is why Chrome
  shows a "started debugging this browser" bar while recording.
- **storage, unlimitedStorage:** to keep recordings on your computer.
- **activeTab:** to start on the tab where you clicked the icon.

## Your responsibility

A recording holds whatever the site sent and received, which can include personal data and
credentials. Record only sites and accounts you are allowed to, keep "Mask secrets" on when you
share an export, and delete recordings you no longer need.

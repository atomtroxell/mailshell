# MailShell

A free, open-source desktop app for Gmail and Exchange / Microsoft 365. It keeps your web mail in its own window, with the attachments and unread count you need at a glance.

**Website:** https://atomtroxell.github.io/mailshell/
**Download (Windows, Mac and Linux):** https://github.com/atomtroxell/mailshell/releases/latest

## Features

- Attachments listed at the top of each conversation (Gmail)
- Newest message first: an option to show the latest message at the top of a conversation, with Reply under it. Tab order and the order read to screen readers follow the new order (Gmail)
- Unread count on the Windows taskbar (Dock on Mac, launcher on Linux)
- New-mail notifications when MailShell is in the background
- System tray: closing the window keeps MailShell running; Exit quits
- Gmail's own themes, including dark; MailShell follows the one you pick in Gmail
- Two-line email list with a compact sidebar

## Status

Early beta, version 0.2.0-beta.5, so expect rough edges. The Windows installer is the most tested build. The Mac and Linux builds are new and may not be stable.

Report problems or see known issues at https://github.com/atomtroxell/mailshell/issues.

## Build from source

Requirements: a current Node.js LTS release, and Windows for the installer.

```sh
npm install
npm start            # run in development
npm run package      # build the app into out/
npm run installer    # build the Windows installer into out/installer/
```

## Privacy and terms

- [Privacy policy](https://atomtroxell.github.io/mailshell/privacy.html)
- [Terms of use](https://atomtroxell.github.io/mailshell/terms.html)
- Third-party notices: [Licenses](https://atomtroxell.github.io/mailshell/third-party.html)

## License

MIT. See [LICENSE](LICENSE).

MailShell is free. Donations are optional: https://buymeacoffee.com/atomtroxell

MailShell is not affiliated with Google LLC. Gmail is a trademark of Google LLC.

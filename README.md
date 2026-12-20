# Tailscale Manager for webOS

An app for **rooted** LG webOS TVs to see and control
[Tailscale](https://tailscale.com) from the couch: connection state,
this TV's addresses, and the devices in your tailnet.

> Unofficial project, not affiliated with Tailscale Inc. or LG.

**Status: early prototype.** It expects Tailscale to be already installed in
`/media/developer/bin` with `tailscaled` started at boot from
`/var/lib/webosbrew/init.d/`. Planned next: installing and updating
Tailscale from the app, QR-code login, update notifications.

## Requirements

- Rooted LG TV with [Homebrew Channel](https://github.com/webosbrew/webos-homebrew-channel)
- Tailscale running on the TV (see above)

## How it works

- `app/`: web UI (HTML/CSS/JS), navigable with the remote's arrow keys
- `service/`: Node.js Luna service `com.garmirfandel.tailscale.service`. It
  talks to `tailscaled` through its LocalAPI (unix socket
  `/var/run/tailscale/tailscaled.sock`). Homebrew Channel's `elevate-service`
  runs it as root, which is needed to change settings. Reading works without root.

## Development

```sh
npm install                              # webOS CLI (ares-package)
npm run icons                            # regenerate app icons
npm run package                          # build dist/*.ipk
TV_HOST=root@<tv-ip> npm run deploy      # build, install over SSH, elevate
```

`deploy` needs passwordless SSH (key) access to the TV as root.

To work on the layout in a desktop browser, serve the `app/` folder (for example
`python -m http.server` inside `app/`). Without the webOS bridge, `js/mock.js`
provides fake data.

The service runs on the TV's Node.js (v8.12 on webOS 6), so keep
`service/service.js` free of newer syntax.

# Tailscale Manager for webOS

An app for **rooted** LG webOS TVs to see and control
[Tailscale](https://tailscale.com) from the couch: connection state,
this TV's addresses, the devices in your tailnet with their details,
connect/disconnect, log in/out (with a QR code), choosing an **exit node**,
and installing or updating Tailscale itself.

> Unofficial project, not affiliated with Tailscale Inc. or LG.

**Status: early prototype.** Planned next: a background check for new
Tailscale versions with a TV notification.

Tailscale is installed in `/media/developer/bin`, and `tailscaled` starts at
boot from `/var/lib/webosbrew/init.d/tailscaled`: the same layout as the
older [install script](https://github.com/GarmirFandel/webos-tailscale), so
an existing installation is picked up as is. Installs and updates use the
official static builds from the stable track of `pkgs.tailscale.com`. Each
download is checked against its published SHA-256, the new binaries must run
before they replace the old ones, and if the new daemon does not start the
previous version is restored.

Exit nodes work even though the TV kernel (4.4) lacks policy routing:
`tailscaled` binds its own sockets to the physical interface. LAN access
is always kept on while an exit node is in use, so the TV stays reachable
from your home network.

## Requirements

- Rooted LG TV with [Homebrew Channel](https://github.com/webosbrew/webos-homebrew-channel)

## How it works

- `app/`: web UI (HTML/CSS/JS), navigable with the remote's arrow keys
- `service/`: Node.js Luna service `com.garmirfandel.tailscale.service`. It
  talks to `tailscaled` through its LocalAPI (unix socket
  `/var/run/tailscale/tailscaled.sock`). Homebrew Channel's `elevate-service`
  runs it as root, which is needed to change settings and to install
  Tailscale. Reading works without root.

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
provides fake data (add `?mock=missing` to the URL to simulate a TV without
Tailscale).

The service runs on the TV's Node.js (v8.12 on webOS 6), so keep
`service/` free of newer syntax and APIs.

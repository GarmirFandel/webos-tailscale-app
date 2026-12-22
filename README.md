# Tailscale Manager for WebOS

An app for **rooted** LG webOS TVs to install and control
[Tailscale](https://tailscale.com) from the couch.

![Tailscale Manager: connection, this TV's addresses and the devices in the tailnet](screenshots/main.png)

## Features

- 📺 **All on TV:** install and control Tailscale from the couch, no terminal needed.
- 📱 **QR code login:** scan it with your phone to add the TV to your tailnet.
- 👥 **Multiple accounts:** manage all your accounts and switch between them as you wish.
- 🔄 **Easy updates:** update Tailscale with one button, straight from the official Tailscale site. Downloads are verified, and the previous version is restored if the new one does not start.
- 🔔 **TV notifications:** know when a new version of Tailscale is out.
- ⏪ **Version rollback:** go back to an older Tailscale version if necessary.
- 🌍 **Exit nodes:** route the TV's internet traffic through another device, or through Mullvad with Tailscale's add-on.
- 🖥️ **Your devices at a glance:** see who is online, their addresses (also as a QR code), and whether the connection is direct or relayed. You can ping them too.
- 🏷️ **Device name:** choose how the TV appears in your tailnet.
- ⚡ **Start on boot:** Tailscale starts by itself when you turn on the TV.
- ⚠️ **Warnings on screen:** Tailscale problems and an expiring device key show up on the main screen.
- 🗣️ **8 languages:** system default, or pick your own.

> Unofficial project, not affiliated with or endorsed by Tailscale Inc. or LG.
> Tailscale is a registered trademark of Tailscale Inc.

**Status: working, tested on webOS 6 (LG, arm64).** Feedback from other
models and webOS versions is welcome.

## Screenshots

Taken on a real TV, with example data.

| | |
|---|---|
| ![Login with a QR code](screenshots/login.png) Login with a QR code | ![Device details](screenshots/peer.png) Device details, exit node, ping |
| ![Accounts](screenshots/accounts.png) Accounts | ![Settings](screenshots/settings.png) Settings |
| ![Tailscale version](screenshots/versions.png) Choosing a Tailscale version | |

## Requirements

- Rooted LG TV with [Homebrew Channel](https://github.com/webosbrew/webos-homebrew-channel), webOS 5 or later (tested on webOS 6)
- webOS 3.x and 4.x are not supported: their Node.js (0.12) and web engine
  (Chromium 38/53) are too old for this app. The
  [install script](https://github.com/GarmirFandel/webos-tailscale) works there.
- A TV without `/dev/net/tun` runs Tailscale in userspace networking mode: the
  TV joins the tailnet and can be reached from it, but its own apps do not
  reach other devices, and an exit node does not carry its traffic.
- With Tailscale's Mullvad add-on, its exit nodes are listed under their own
  "Mullvad" filter, by location.

## Install

The app is published as a Homebrew Channel repository, so Homebrew Channel
installs it and offers its updates:

1. In Homebrew Channel open **Settings → Add repository** and enter
   `https://raw.githubusercontent.com/GarmirFandel/webos-tailscale-manager/hbchannel-repo/apps.json`.
   Over SSH you can open that dialog with the address already filled in:

   ```sh
   luna-send -n 1 luna://com.webos.applicationManager/launch '{"id":"org.webosbrew.hbchannel","params":{"launchMode":"addRepository","url":"https://raw.githubusercontent.com/GarmirFandel/webos-tailscale-manager/hbchannel-repo/apps.json"}}'
   ```

2. Install **Tailscale Manager** from the list and open it.
3. The app asks Homebrew Channel for root access by itself (again after each
   update of the app). If that fails, choose **Grant root access**.
4. If Tailscale is not on the TV yet, choose **Install Tailscale**.

Versions before 1.0.0 had the id `com.garmirfandel.tailscale`: Homebrew
Channel sees 1.0.0 as a new app, so uninstall the old one. Tailscale, its
login and the app's settings are kept.

Each release is also on the [releases page](https://github.com/GarmirFandel/webos-tailscale-manager/releases)
as an `.ipk` file.

## How it works

- `app/`: web UI (HTML/CSS/JS), navigable with the remote's arrow keys; texts in
  `app/js/lang/`, one file per language, keyed by the English text
- `service/`: Node.js Luna service `com.github.garmirfandel.tailscale.service`. It
  talks to `tailscaled` through its LocalAPI (unix socket
  `/var/run/tailscale/tailscaled.sock`). Homebrew Channel's `elevate-service`
  runs it as root, which is needed to change settings and to install
  Tailscale. Reading works without root.

Tailscale is installed in `/media/developer/bin`, and `tailscaled` starts at
boot from `/var/lib/webosbrew/init.d/tailscaled`: the same layout as the
older [install script](https://github.com/GarmirFandel/webos-tailscale), so
an existing installation is picked up as is. The boot script ships with the
app (`service/tailscaled-boot.sh`) and `init.d/tailscaled` is a symlink to
it; a plain script left there by the install script is kept and used as is. Installs and updates use the
official static builds from the stable track of `pkgs.tailscale.com`. Each
download is checked against its published SHA-256, the new binaries must run
before they replace the old ones, and if the new daemon does not start the
previous version is restored.

The service also links `/var/lib/webosbrew/init.d/tailscale-manager` to
`service/update-check.sh`, a small boot script that asks the service every
hour to check for updates. The
service contacts `pkgs.tailscale.com` at most once a day and notifies each
new version once, with a button that opens the app. It also checks this
app's Homebrew Channel repository and notifies a new Tailscale Manager once,
with a button that opens Homebrew Channel. Turn both off in the app's
settings ("Update notifications"). "Start with the TV" in the settings
adds or removes the `init.d/tailscaled` link (for a plain script from the
install script, it switches its executable bit, since Homebrew Channel runs
only executable scripts); the choice survives app updates. After the app is
uninstalled the loop stops and both links point nowhere, so Homebrew Channel
skips them: the Tailscale binaries stay, but no longer start with the TV
(run the install script again to bring that back). To show the notification now
(for testing), run this on the TV:

```sh
luna-send -n 1 luna://com.github.garmirfandel.tailscale.service/backgroundCheck '{"test":true}'
```

(`'{"test":"app"}'` shows the one for Tailscale Manager.)

Subnet routes and Tailscale DNS are deliberately left out: webOS keeps
`/etc` read-only, so Tailscale cannot set the TV's DNS, and accepting a
subnet route that covers the TV's own home network cuts the TV off from it
until a reboot (the route cannot be removed without policy routing).

Exit nodes work even though the TV kernel (4.4) lacks policy routing:
`tailscaled` binds its own sockets to the physical interface. LAN access
is always kept on while an exit node is in use, so the TV stays reachable
from your home network.

## Languages

English, Italian, Spanish, French, German, Portuguese, Dutch
and Polish. The app follows the TV's menu language; Settings > Language
picks another one, and the TV notifications use it too. The translations
have not been reviewed by native speakers yet: corrections are welcome (`app/js/lang/<code>.js`, and `service/i18n.js` for the
notifications). Error messages that come from Tailscale itself stay in
English.

## Development

```sh
npm install                              # webOS CLI (ares-package)
npm run icons                            # regenerate app icons
npm run package                          # build dist/*.ipk
TV_HOST=root@<tv-ip> npm run deploy      # build, install over SSH, elevate
```

`deploy` needs passwordless SSH (key) access to the TV as root.

To release: set the same version in `app/appinfo.json`, `service/package.json`
and `package.json`, commit, then push a tag `v<version>`. The Release workflow
builds the IPK, publishes the GitHub release, and updates the Homebrew Channel
index on the `hbchannel-repo` branch (`tools/gen-repo.js`).

To work on the layout in a desktop browser, serve the `app/` folder (for example
`python -m http.server` inside `app/`). Without the webOS bridge, `js/mock.js`
provides fake data (add `?mock=missing` to the URL to simulate a TV without
Tailscale, `?mock=noroot` for a service without root access, `?mock=warn`
for warnings on the TV's card, or `?mock=appupdate` for a newer app).

To test the rollback of a failed Tailscale update on the TV, create
`/var/lib/tailscale-manager/simulate-start-failure` before starting an install
or update: the new `tailscaled` is replaced by a program that exits at once,
so the start fails and the previous version is restored.

The service runs on the TV's Node.js (v8.12 on webOS 6), so keep
`service/` free of newer syntax and APIs.

## License

MIT, see [LICENSE](LICENSE). The bundled QR code generator
(`app/js/vendor/qrcode.js`) is by Kazuhiko Arase, also under the MIT license.

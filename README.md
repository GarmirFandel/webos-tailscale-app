# Tailscale Manager for webOS

An app for **rooted** LG webOS TVs to see and control
[Tailscale](https://tailscale.com) from the couch: connection state,
this TV's addresses, the devices in your tailnet with their details,
connect/disconnect, log in/out (with a QR code), the TV's name in the
tailnet (asked at login, with a suggestion from the TV's model), several accounts with
switching between them, choosing an **exit node**,
pinging a device, installing or updating Tailscale itself (or, for
troubleshooting, going back to one of the last stable versions), and a TV
notification when a new version of Tailscale or of this app is out. Warnings
from Tailscale and an expiring device key show up on the TV's card.

**Languages:** English, Italian, Spanish, French, German, Portuguese, Dutch
and Polish. The app follows the TV's menu language; Settings > Language
picks another one, and the TV notifications use it too. Only the Italian
texts were checked by a native speaker: corrections to the others are
welcome (`app/js/lang/<code>.js`, and `service/i18n.js` for the
notifications). Error messages that come from Tailscale itself stay in
English.

> Unofficial project, not affiliated with or endorsed by Tailscale Inc. or LG.
> Tailscale is a registered trademark of Tailscale Inc.

**Status: working, tested on webOS 6 (LG, arm64).** Feedback from other
models and webOS versions is welcome.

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
   `https://raw.githubusercontent.com/GarmirFandel/webos-tailscale-app/hbchannel-repo/apps.json`.
   Over SSH you can open that dialog with the address already filled in:

   ```sh
   luna-send -n 1 luna://com.webos.applicationManager/launch '{"id":"org.webosbrew.hbchannel","params":{"launchMode":"addRepository","url":"https://raw.githubusercontent.com/GarmirFandel/webos-tailscale-app/hbchannel-repo/apps.json"}}'
   ```

2. Install **Tailscale Manager** from the list and open it.
3. The app asks Homebrew Channel for root access by itself (again after each
   update of the app). If that fails, choose **Grant root access**.
4. If Tailscale is not on the TV yet, choose **Install Tailscale**.

Versions before 1.0.0 had the id `com.garmirfandel.tailscale`: Homebrew
Channel sees 1.0.0 as a new app, so uninstall the old one. Tailscale, its
login and the app's settings are kept.

Each release is also on the [releases page](https://github.com/GarmirFandel/webos-tailscale-app/releases)
as an `.ipk` file.

## How it works

- `app/`: web UI (HTML/CSS/JS), navigable with the remote's arrow keys; texts in
  `app/js/lang/`, one file per language, keyed by the English text
- `service/`: Node.js Luna service `com.github.garmirfandel.tailscale.service`. It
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

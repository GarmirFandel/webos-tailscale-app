#!/bin/sh
# Tailscale Manager: starts tailscaled at boot (linked from
# /var/lib/webosbrew/init.d/tailscaled). Returns at once.
export PATH=/media/developer/bin:/usr/sbin:/usr/bin:/sbin:/bin
cp /etc/resolv.conf /tmp/resolv.conf
mount -o bind /tmp/resolv.conf /etc/resolv.conf
# No TUN device: userspace networking still joins the tailnet.
TUN=
[ -e /dev/net/tun ] || TUN=--tun=userspace-networking
/media/developer/bin/tailscaled $TUN > /tmp/tailscaled.log 2>&1 &

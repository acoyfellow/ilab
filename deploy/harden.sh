#!/usr/bin/env bash
set -euo pipefail

LAN_CIDR="${1:?usage: harden.sh <LAN_CIDR> (e.g. 192.168.1.0/24)}"
export DEBIAN_FRONTEND=noninteractive

apt-get install -y --no-install-recommends ufw >/dev/null 2>&1
ufw --force reset >/dev/null
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow from "$LAN_CIDR" to any port 22 proto tcp >/dev/null
ufw limit 22/tcp >/dev/null
ufw --force enable >/dev/null
ufw status | head -8

mkdir -p /etc/systemd/journald.conf.d
printf '[Journal]\nStorage=persistent\nSystemMaxUse=500M\n' > /etc/systemd/journald.conf.d/ilab.conf
systemctl restart systemd-journald

printf 'Unattended-Upgrade::Package-Blacklist { "linux-"; };\nUnattended-Upgrade::Automatic-Reboot "false";\n' > /etc/apt/apt.conf.d/52ilab-no-kernel
systemctl mask --now sleep.target suspend.target hibernate.target hybrid-sleep.target >/dev/null 2>&1
sed -i 's/^#\?HandleLidSwitch=.*/HandleLidSwitch=ignore/' /etc/systemd/logind.conf

mkdir -p /etc/systemd/system.conf.d
printf '[Manager]\nRuntimeWatchdogSec=30s\nRebootWatchdogSec=2min\n' > /etc/systemd/system.conf.d/watchdog.conf
printf 'kernel.panic=10\nkernel.panic_on_oops=1\nvm.swappiness=10\n' > /etc/sysctl.d/90-ilab.conf
sysctl -p /etc/sysctl.d/90-ilab.conf >/dev/null
systemctl daemon-reload
echo "ilab host hardening complete"

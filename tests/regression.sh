#!/usr/bin/env bash
# Milestone regression, and the gate for every later change: the image boots
# and runs two Linux guests on routed point-to-point links. Each reaches the
# outside, they reach each other through the public address and in no other way,
# and a pf rule and a dummynet limit for one guest act on that guest alone.
#   tests/regression.sh [--no-build]     --no-build reuses what is staged
# "Outside" is a server on this host, so the check needs no internet. It tests
# IPv4; for IPv6 it only tests that no local path is open.
# shellcheck source=tests/lib.sh
. "$(dirname "$0")/lib.sh"
need_bhyve
need qemu-system-x86_64 genisoimage python3 ssh
disk="$(guest_image)"
fw="$(guest_firmware)"
key="$(ssh_key)"

[ "${1:-}" = --no-build ] || build_kernel_and_world
SECONDS=0

public=10.0.2.15      # what QEMU's DHCP server gives the box
outside=10.0.2.2      # this host's loopback, as the box sees it
box_mac=52:54:00:12:34:56
port1=$((VM_PORT + 10)) # the outside server's two ports
port2=$((VM_PORT + 11))
# A guest's SSH is on the first port of its range, its test server on the next two.
declare -A inside=([a]=100.64.0.1 [b]=100.64.0.3)
declare -A gateway=([a]=100.64.0.0 [b]=100.64.0.2)
declare -A base=([a]=20000 [b]=20100)
declare -A forward=([a]=$((VM_PORT + 12)) [b]=$((VM_PORT + 13))) # to its SSH port
declare -A other=([a]=b [b]=a)

# --- The image, plus the test's own files
extra="$(mktemp -d "$RUN/regression-extra.XXXXXX")"
mkdir -p "$extra/etc" "$extra/var/tmp"
cp "$REPO/tests/guest/regression-box.sh" "$REPO/tests/guest/regression.pf.conf" "$fw" "$extra/var/tmp/"
echo 'sh /var/tmp/regression-box.sh &' > "$extra/etc/rc.local"
for g in a b; do
  seed="$(mktemp -d "$RUN/seed.XXXXXX")"
  printf 'instance-id: guest-%s\nlocal-hostname: guest-%s\n' "$g" "$g" > "$seed/meta-data"
  cat > "$seed/network-config" <<CONF
version: 2
ethernets:
  link0:
    match: {macaddress: "58:9c:fc:00:00:0$g"}
    addresses: [${inside[$g]}/31]
    routes: [{to: 0.0.0.0/0, via: ${gateway[$g]}}]
CONF
  cat > "$seed/user-data" <<CONF
#cloud-config
disable_root: false
ssh_authorized_keys: ["$(cat "$key.pub")"]
write_files:
  - path: /etc/ssh/sshd_config.d/port.conf
    content: "Port ${base[$g]}\nMaxSessions 30\n"
runcmd:
  - systemctl restart ssh
CONF
  genisoimage -quiet -output "$extra/var/tmp/seed-$g.iso" -volid cidata -joliet -rock "$seed"
  rm -rf "$seed"
done
image="$RUN/regression.img"
run_logged image-regression "$REPO/build/build.sh" image "$image" "$extra"
rm -rf "$extra"

# --- Boot
control="$RUN/regression.control"
rm -f "$control.in" "$control.out" "$RUN"/regression.ssh-*
mkfifo "$control.in" "$control.out"
exec 8<> "$control.in" 9<> "$control.out"
export TMPDIR="$RUN" # QEMU puts what a VM writes to a snapshot=on disk there
dump="$RUN/regression.pcap"
VM_MEM=4096 # each guest takes 1024
VM_CPUS=4
VM_DISK="if=virtio,format=raw,snapshot=on"
VM_DRIVES=("file=$disk,if=virtio,format=raw,snapshot=on" "file=$disk,if=virtio,format=raw,snapshot=on")
for g in a b; do VM_FORWARDS+=",hostfwd=tcp:127.0.0.1:${forward[$g]}-:${base[$g]}"; done
VM_ARGS=(
  -chardev "pipe,id=control,path=$control" -serial chardev:control
  -object "filter-dump,id=dump,netdev=n0,file=$dump,maxlen=128"
)
outside_log="$RUN/regression.outside.log"
python3 "$REPO/tests/guest/probe.py" serve outside 127.0.0.1 "$port1" "$port2" > "$outside_log" 2>&1 &
server=$!
note "booting the image with two guests after ${SECONDS}s (console: $RUN/regression.serial.log)"
vm_start regression "$image"
trap 'vm_stop; kill "$server" 2> /dev/null || true' EXIT

# control_until <pattern> <seconds>: print the box's lines up to a matching one,
# which goes in $line instead.
control_until() {
  while IFS= read -r -t "$2" line <&9; do
    line="${line%$'\r'}"
    # shellcheck disable=SC2053 # a pattern on purpose
    if [[ "$line" == $1 ]]; then return 0; fi
    printf '%s\n' "$line"
  done
  return 1
}
# box <command>: run a command, one line, on the box; its output and exit status.
box() {
  printf '%s\n' "$*" >&8
  control_until 'EVN-RC *' 30 || { echo "the box stopped answering"; return 1; }
  return "${line#EVN-RC }"
}
# guest <a|b> <command>: run a command in a guest as root. It comes in from
# outside on the guest's first public port. Calls share one connection.
guest() {
  local g="$1"
  shift
  ssh -i "$key" -p "${forward[$g]}" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o ControlMaster=auto -o ControlPersist=60 -o "ControlPath=$RUN/regression.ssh-$g" \
    -o LogLevel=ERROR -o ConnectTimeout=5 -o ServerAliveInterval=15 -o BatchMode=yes root@127.0.0.1 "$@"
}
probe() { guest "$1" "python3 /root/probe.py ${*:2}" < /dev/null 2>&1; }

kill -0 "$server" 2> /dev/null || fail "the outside server did not start: $(cat "$outside_log")"
control_until 'EVN-[RB]*' 120 || { tail -n 40 "$VM_SERIAL" >&2; fail "the box did not come up"; }
[ "$line" = EVN-READY ] || fail "the box could not set up links, pf and guests (see above)"
for g in a b; do
  until guest "$g" true < /dev/null 2> /dev/null; do
    if [ "$SECONDS" -ge "${limit:=$((SECONDS + 240))}" ]; then
      box "tail -n 40 /var/tmp/guest-$g.console; pfctl -s info; pfctl -s state; ifconfig" >&2 || true
      fail "guest $g does not answer on its public port"
    fi
    sleep 1
  done
  guest "$g" "cloud-init status --wait > /dev/null; cat > /root/probe.py" < "$REPO/tests/guest/probe.py" || true
  guest "$g" "systemd-run -q --unit=probe -p StandardOutput=file:/root/probe.log \
    python3 /root/probe.py serve guest-$g 0.0.0.0 $((base[$g] + 1)) $((base[$g] + 2))" < /dev/null
  until guest "$g" "grep -qs serving /root/probe.log" < /dev/null; do
    [ "$SECONDS" -lt "$limit" ] || fail "the test server in guest $g did not start"
    sleep 1
  done
done

note "both guests are up after ${SECONDS}s"

# --- Checks. Each prints a line; the run fails at the end if any did. Failures
# are counted in a file because checks also run in the background.
failures="$RUN/regression.failures"
: > "$failures"
ok() { echo "ok: $1"; }
bad() { echo "FAILED: $1${2:+: $2}"; echo "$1" >> "$failures"; }
# answers <what> <pattern> <guest> <probe arguments...>
answers() {
  local what="$1" want="$2" out
  shift 2
  out="$(probe "$@")" || true
  # shellcheck disable=SC2053
  if [[ "$out" == $want ]]; then ok "$what"; else bad "$what" "wanted '$want', got '$out'"; fi
}
silent() {
  local what="$1" out
  shift
  if out="$(probe "$@")"; then bad "$what" "it got '$out'"
  elif [[ "$out" == "no answer:"* ]]; then ok "$what"
  else bad "$what" "the probe itself broke: $out"; fi
}
# from_range <guest>: what a server sees when that guest calls through the
# public address: the public address and one of the guest's own ports.
from_range() { echo "$public ${base[$1]%00}[0-9][0-9]"; }
got_token() { guest "$1" "grep -q -- '$2' /root/probe.log" < /dev/null; }

# both <function>: run it for each guest at the same time, print in order.
both() {
  local out job
  out="$(mktemp "$RUN/regression-b.XXXXXX")"
  "$1" b > "$out" 2>&1 &
  job=$!
  "$1" a
  wait "$job" || bad "$1 for guest b ran to its end"
  cat "$out"
  rm -f "$out"
}
declare -A dev=()
for g in a b; do
  dev[$g]="$(guest "$g" "ip -o route show default | sed 's/.* dev \([^ ]*\).*/\1/'" < /dev/null)"
done

open_paths() {
  local g="$1" o="${other[$1]}" p
  local to=$((base[$o] + 1))
  answers "guest $g reaches the outside over TCP" "outside sees *" "$g" tcp "out-$g" "$outside" "$port1"
  answers "guest $g reaches the outside over UDP" "outside sees *" "$g" udp "out-$g" "$outside" "$port1"
  if guest "$g" "ping -q -c 1 -W 3 $outside" < /dev/null > /dev/null; then
    ok "guest $g pings the outside"
  else bad "guest $g pings the outside"; fi
  for p in tcp udp; do
    answers "guest $g reaches guest $o at its public address over $p, and comes from its own ports" \
      "guest-$o sees $(from_range "$g")" "$g" "$p" "public-$p-$g" "$public" "$to"
  done
}

# Every other way to the same port, which has just answered. They only wait for
# an answer that must not come, so they wait together.
closed_paths() {
  local g="$1" o="${other[$1]}" p ll out
  local to=$((base[$o] + 1)) jobs=()
  for p in tcp udp; do
    silent "guest $g cannot reach guest $o at its inside address over $p" "$g" "$p" "local-$g" "${inside[$o]}" "$to" & jobs+=($!)
    silent "guest $g cannot use the box's end of guest $o's link over $p" "$g" "$p" "local-$g" "${gateway[$o]}" "$to" & jobs+=($!)
    silent "guest $g cannot use the box's end of its own link over $p" "$g" "$p" "local-$g" "${gateway[$g]}" "$to" & jobs+=($!)
  done
  silent "guest $g cannot reach guest $o by broadcast" "$g" udp "local-$g" 255.255.255.255 "$to" & jobs+=($!)
  # A ping that could not run must not pass for one that got no answer.
  out="$(guest "$g" "ping -c 2 -W 2 ${inside[$o]}" < /dev/null 2>&1)" || true
  if grep -q ' 0 received' <<< "$out"; then ok "guest $g cannot ping guest $o"
  else bad "guest $g cannot ping guest $o" "$out"; fi
  ll="$(guest "$o" "ip -6 -o addr show dev ${dev[$o]} scope link" < /dev/null | grep -oE 'fe80:[0-9a-f:]+')" || true
  out="$(guest "$g" "ping -6 -c 2 -W 2 $ll%${dev[$g]}; ping -6 -c 2 -W 2 ff02::1%${dev[$g]}" < /dev/null 2>&1)" || true
  if [ -z "$ll" ] || [ "$(grep -c 'packets transmitted' <<< "$out")" -ne 2 ]; then
    bad "guest $g tries guest $o's IPv6 link-local address '$ll'" "$out"
  elif grep -q "bytes from $ll" <<< "$out"; then bad "guest $g cannot reach guest $o over IPv6 link-local" "$out"
  else ok "guest $g cannot reach guest $o over IPv6 link-local"; fi
  for p in "${jobs[@]}"; do wait "$p" || bad "a probe in guest $g ran to its end"; done
}

# With a direct route, a shared segment or proxy ARP would let this through.
as_neighbour() {
  local g="$1" o="${other[$1]}"
  guest "$g" "ip route add ${inside[$o]}/32 dev ${dev[$g]}" < /dev/null
  silent "guest $g cannot reach guest $o as a neighbour on its own link" "$g" udp "local-$g" "${inside[$o]}" $((base[$o] + 1))
  guest "$g" "ip route del ${inside[$o]}/32 dev ${dev[$g]}" < /dev/null
}

# A forged source address: the answer would go elsewhere, so look at what the
# outside server received.
forged() {
  local g="$1" o="${other[$1]}" out
  guest "$g" "ip addr add ${inside[$o]}/32 dev ${dev[$g]}" < /dev/null
  out="$(probe "$g" udp "forged-$g" "$outside" "$port1" "${inside[$o]}")" || true
  guest "$g" "ip addr del ${inside[$o]}/32 dev ${dev[$g]}" < /dev/null
  if [[ "$out" != "no answer: timed out" ]] || grep -q "udp forged-$g" "$outside_log"; then
    bad "guest $g cannot send from guest $o's address" "$out"
  elif ! grep -q "udp out-$g" "$outside_log"; then bad "the outside server logs what it receives"
  else ok "guest $g cannot send from guest $o's address"; fi
}

# One-way delivery counts as reaching too.
nothing_arrived() {
  local g="$1" o="${other[$1]}"
  if got_token "$o" "local-$g"; then bad "nothing sent on a local path arrived in guest $o"
  elif ! got_token "$o" "public-udp-$g"; then bad "guest $o logs what it receives"
  else ok "nothing sent on a local path arrived in guest $o"; fi
}

# One after the other: a guest that has taken the other's address or route
# would spoil the rest.
both open_paths
both closed_paths
both as_neighbour
both forged
both nothing_arrived

# Open one local path on purpose. The probes above must be able to notice.
# (Not "from guest a": on guest b's link the source is already translated.)
box "echo 'pass quick inet to ${inside[b]}' | pfctl -q -a tenant/a -f -" ||
  bad "pf takes a rule that opens a local path"
probe a udp opened "${inside[b]}" $((base[b] + 1)) > /dev/null || true
if got_token b "udp opened"; then ok "with the firewall opened on purpose, the local path is noticed"
else bad "with the firewall opened on purpose, the local path is noticed"; fi
box "pfctl -q -a tenant/a -F rules" || bad "the rule can be dropped"
silent "with the firewall back, the local path is closed" a udp closed "${inside[b]}" $((base[b] + 1))

# --- A pf rule for guest a
b2=$((base[b] + 2))
answers "before the rule, guest a reaches the outside port" "outside sees *" a tcp rule "$outside" "$port2"
answers "before the rule, guest a reaches guest b's public port" "guest-b sees *" a tcp rule "$public" "$b2"
box "echo 'block drop in quick on tap0 inet proto tcp to port { $port2 $b2 }' | pfctl -q -a tenant/a -f -" ||
  bad "pf takes a rule for guest a while guests run"
silent "guest a's rule blocks the outside port" a tcp rule "$outside" "$port2" & jobs=($!)
silent "guest a's rule blocks guest b's public port the same way" a tcp rule "$public" "$b2" & jobs+=($!)
for j in "${jobs[@]}"; do wait "$j" || bad "a probe in guest a ran to its end"; done
answers "guest a's other traffic still flows" "outside sees *" a tcp rule "$outside" "$port1"
answers "guest b is not touched by guest a's rule" "outside sees *" b tcp rule "$outside" "$port2"
box "pfctl -q -a tenant/a -F rules" || bad "guest a's rules can be dropped"
answers "with the rule dropped, guest a reaches the port again" "outside sees *" a tcp rule "$outside" "$port2"

# --- A dummynet limit for guest a, 8 Mbit/s each way
# speed <what> <guest> <host> <port> <bytes> <least> <most>, in kbit/s
speed() {
  local out
  out="$(probe "$2" rate "$3" "$4" "$5")" || true
  if [[ "$out" =~ ^[0-9]+$ ]] && [ "$out" -ge "$6" ] && [ "$out" -le "$7" ]; then ok "$1 ($out kbit/s)"
  else bad "$1" "wanted $6 to $7 kbit/s, got '$out'"; fi
}
any=1000000000
fast=30000 # well above the limit, well below what a slow host manages
speed "without a limit, guest a is fast" a "$outside" "$port1" 20000000 "$fast" "$any"
box "dnctl pipe 1 config bw 8Mbit/s && dnctl pipe 2 config bw 8Mbit/s && \
printf 'match in on tap0 dnpipe (1, 2)\nmatch out on tap0 dnpipe (2, 1)\n' | pfctl -q -a tenant/a -f -" ||
  bad "the box takes a limit for guest a while guests run"
speed "the limit holds guest a's downloads to 8 Mbit/s" a "$outside" "$port1" 3000000 4000 8400
speed "the limit holds for traffic from guest b too" a "$public" $((base[b] + 1)) 3000000 4000 8400
speed "the limit holds what guest a sends" b "$public" $((base[a] + 1)) 3000000 4000 8400
speed "guest b is not slowed by guest a's limit" b "$outside" "$port1" 20000000 "$fast" "$any"
box "pfctl -q -a tenant/a -F rules && dnctl pipe delete 1 && dnctl pipe delete 2" || bad "the limit can be dropped"
speed "with the limit dropped, guest a is fast again" a "$outside" "$port1" 20000000 "$fast" "$any"

# --- What was on the public wire
if out="$(python3 "$REPO/tests/wire-check.py" "$dump" "$box_mac" "$public" 20000-20099 20100-20199 2>&1)"; then
  ok "on the public wire each guest used only its own ports and no inside address showed ($out)"
else bad "the public wire is clean" "$out"; fi

failed="$(wc -l < "$failures")"
note "finished after ${SECONDS}s"
if [ "$failed" -gt 0 ]; then
  box "pfctl -v -s nat; pfctl -v -s rules; pfctl -s info; dnctl pipe show" > "$RUN/regression.box.log" 2>&1 || true
  fail "$failed checks failed (the box's pf state: $RUN/regression.box.log)"
fi
echo "PASS: two guests on the image reach the outside and each other's public ports, and nothing else; pf and dummynet act per guest"

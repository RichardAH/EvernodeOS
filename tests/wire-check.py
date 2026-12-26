#!/usr/bin/env python3
"""Check what the box put on its public wire, from a QEMU packet dump.

  wire-check.py DUMP BOX_MAC PUBLIC_ADDRESS LOW-HIGH...

Every IPv4 packet the box sent must come from its public address, and every
TCP and UDP one from a port in one of the guests' ranges (DHCP aside). Each
range must have been used. Prints the packets seen per range.
"""
import ipaddress
import struct
import sys

dump, mac, public = sys.argv[1], bytes.fromhex(sys.argv[2].replace(":", "")), sys.argv[3]
ranges = {r: tuple(map(int, r.split("-"))) for r in sys.argv[4:]}
seen = dict.fromkeys(ranges, 0)
bad = []

with open(dump, "rb") as f:
    if struct.unpack("<I", f.read(24)[:4])[0] != 0xA1B2C3D4:
        sys.exit(f"{dump} is not a packet dump")
    while len(head := f.read(16)) == 16:
        frame = f.read(struct.unpack("<IIII", head)[2])
        if frame[6:12] != mac or frame[12:14] != b"\x08\x00" or len(frame) < 38:
            continue
        ip = frame[14:]
        proto = ip[9]
        src, dst = (str(ipaddress.ip_address(ip[i:i + 4])) for i in (12, 16))
        at = (ip[0] & 15) * 4
        sport = struct.unpack("!H", ip[at:at + 2])[0]
        if proto == 17 and sport == 68:
            continue
        hit = None
        if proto in (6, 17):
            if struct.unpack("!H", ip[6:8])[0] & 0x1FFF:
                continue  # a later fragment has no ports
            hit = next((r for r, (lo, hi) in ranges.items() if lo <= sport <= hi), None)
        if src != public or dst == public or (proto in (6, 17) and hit is None):
            bad.append(f"protocol {proto} from {src} port {sport} to {dst}")
        elif hit:
            seen[hit] += 1

print("packets sent per port range:", seen)
if bad:
    sys.exit(f"{len(bad)} packets left with the wrong source, the first: {bad[0]}")
if not all(seen.values()):
    sys.exit("a port range was never used")

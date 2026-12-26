#!/usr/bin/env python3
"""Both ends of the traffic in tests/regression.sh, in the guests and outside.

  probe.py serve NAME ADDRESS PORT...        answer TCP and UDP on these ports
  probe.py tcp TOKEN HOST PORT               one question over TCP
  probe.py udp TOKEN HOST PORT [SOURCE]      one question over UDP
  probe.py rate HOST PORT BYTES              download; print whole kbit/s

A server logs the token of every question, answered or not, and replies
"NAME sees ADDRESS PORT": who it is and where the question came from.
"""
import socket
import sys
import threading
import time

WAIT = 3  # seconds before a question counts as unanswered


def serve(name, address, ports):
    lock = threading.Lock()

    def log(kind, token, peer):
        with lock:
            print(kind, token, peer[0], peer[1], flush=True)

    def answer(conn, peer):
        try:
            with conn, conn.makefile("rb") as lines:
                token, size = lines.readline().decode().split()
                log("tcp", token, peer)
                conn.sendall(f"{name} sees {peer[0]} {peer[1]}\n".encode())
                left, block = int(size), bytes(65536)
                while left > 0:
                    left -= conn.send(block[:left])
        except (OSError, ValueError) as e:
            log("tcp", f"error:{type(e).__name__}", peer)

    def tcp(sock):
        while True:
            conn, peer = sock.accept()
            threading.Thread(target=answer, args=(conn, peer), daemon=True).start()

    def udp(sock):
        while True:
            token, peer = sock.recvfrom(2048)
            log("udp", token.decode(errors="replace"), peer)
            try:
                sock.sendto(f"{name} sees {peer[0]} {peer[1]}\n".encode(), peer)
            except OSError:
                pass  # no way back to that address; the log has it

    for port in ports:
        t = socket.create_server((address, port))
        u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        u.bind((address, port))
        threading.Thread(target=tcp, args=(t,), daemon=True).start()
        threading.Thread(target=udp, args=(u,), daemon=True).start()
    print("serving", flush=True)
    threading.Event().wait()


def ask_tcp(token, host, port):
    with socket.create_connection((host, port), WAIT) as s:
        s.sendall(f"{token} 0\n".encode())
        return s.makefile().readline().strip()


def ask_udp(token, host, port, source=""):
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.settimeout(WAIT)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        s.bind((source, 0))
        s.sendto(token.encode(), (host, port))
        return s.recv(2048).decode().strip()


def rate(host, port, size):
    with socket.create_connection((host, port), WAIT) as s:
        s.settimeout(30)
        s.sendall(f"rate {size}\n".encode())
        with s.makefile("rb") as f:
            f.readline()
            start, got = time.monotonic(), 0
            while block := f.read1(65536):
                got += len(block)
            took = time.monotonic() - start
    if got != size:
        raise OSError(f"got {got} of {size} bytes")
    return int(got * 8 / took / 1000)


def main(mode, *args):
    if mode == "serve":
        serve(args[0], args[1], [int(p) for p in args[2:]])
    elif mode == "tcp":
        print(ask_tcp(args[0], args[1], int(args[2])))
    elif mode == "udp":
        print(ask_udp(args[0], args[1], int(args[2]), *args[3:]))
    elif mode == "rate":
        print(rate(args[0], int(args[1]), int(args[2])))
    else:
        sys.exit(__doc__)


try:
    main(*sys.argv[1:])
except OSError as e:
    sys.exit(f"no answer: {e}")

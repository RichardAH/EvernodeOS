#!/usr/bin/env python3
"""Check that leaving out rc scripts did not change the order of the kept ones.

  rc-order.py FULL/etc/rc.d KEPT/etc/rc.d

rcorder(8) ignores a REQUIRE that no script provides, so dropping a script in
the middle of a chain can silently start jails before pf. Prints every kept
script that lost a "runs after" and exits 1 if there is one.
"""
import os
import re
import sys


def runs_after(directory, names):
    """For each script, the set of scripts that must run before it."""
    provides, requires, before = {}, {}, {}
    for name in names:
        words = {"PROVIDE": set(), "REQUIRE": set(), "BEFORE": set()}
        with open(os.path.join(directory, name), errors="replace") as script:
            for line in script:
                m = re.match(r"#\s*(PROVIDE|REQUIRE|BEFORE):(.*)", line)
                if m:
                    words[m[1]].update(m[2].split())
        for word in words["PROVIDE"]:
            provides.setdefault(word, set()).add(name)
        requires[name], before[name] = words["REQUIRE"], words["BEFORE"]
    direct = {name: set() for name in names}
    for name in names:
        for word in requires[name]:
            direct[name] |= provides.get(word, set())
        for word in before[name]:
            for later in provides.get(word, set()):
                direct[later].add(name)
    result = {}
    for name in names:
        seen, todo = set(), [name]
        while todo:
            new = direct[todo.pop()] - seen
            seen |= new
            todo.extend(new)
        result[name] = seen
    return result


full_dir, kept_dir = sys.argv[1:3]
kept_names = set(os.listdir(kept_dir))
full = runs_after(full_dir, set(os.listdir(full_dir)))
kept = runs_after(kept_dir, kept_names)
bad = False
for name in sorted(kept_names):
    lost = (full[name] & kept_names) - kept[name]
    if lost:
        bad = True
        print(f"{name} no longer runs after: {' '.join(sorted(lost))}")
sys.exit(bad)

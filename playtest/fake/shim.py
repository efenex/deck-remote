"""Fake agent-deck / tmux CLI: forwards argv and stdin to the playtest fakedeck.

Usage (generated wrapper): python3 -I shim.py <cli|tmux> <fakedeck-url> ARGS...
Prints the fake's stdout and exits with its code. See playtest_fakedeck_test.go.
"""
import json
import sys
import urllib.request

mode, base, args = sys.argv[1], sys.argv[2], sys.argv[3:]
stdin = ""
if mode == "cli" and "--message-file" in args:
    stdin = sys.stdin.read()
req = urllib.request.Request(base + "/" + mode, data=json.dumps({"args": args, "stdin": stdin}).encode(),
                             headers={"Content-Type": "application/json"}, method="POST")
try:
    with urllib.request.urlopen(req, timeout=10) as r:
        res = json.load(r)
except Exception as e:  # fakedeck down: look like a failing CLI
    sys.stderr.write("fakedeck unreachable: %s\n" % e)
    sys.exit(1)
sys.stdout.write(res["stdout"])
if res["code"]:
    sys.stderr.write(res["stdout"][:200] + "\n")
sys.exit(res["code"])

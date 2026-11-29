#!/usr/bin/env python3
"""Re-arm one dead alarm chain on a dynamic app shard (signed, idempotent).

usage: rearm-dispatcher-alarm.py <script> <class> <objectId> [host]
  objectId is the canonical id, e.g. name:global (the do_alias value), not the hex id.
Needs the secret at ~/.config/chiridion/migration-hmac-secret. Never prints it.
Requires the dispatcher with POST /__chiridion_migrate/rearm-alarm deployed.
"""
import hashlib, hmac, os, sys, time, urllib.parse, urllib.request

script, cls, oid = sys.argv[1:4]
host = sys.argv[4] if len(sys.argv) > 4 else script.replace("--", "-") + ".camelai.app"
secret = open(os.path.expanduser("~/.config/chiridion/migration-hmac-secret")).read().strip()
ts = str(int(time.time() * 1000))
sig = hmac.new(secret.encode(), f"{ts}:rearm-alarm:{script}:{cls}:{oid}".encode(), hashlib.sha256).hexdigest()
qs = urllib.parse.urlencode({"dispatchScriptName": script, "className": cls, "objectId": oid})
req = urllib.request.Request(
    f"https://{host}/__chiridion_migrate/rearm-alarm?{qs}", method="POST",
    headers={"x-chiridion-migration-sig": sig, "x-chiridion-migration-ts": ts, "User-Agent": "curl/8.5.0"},
)
print(urllib.request.urlopen(req, timeout=60).read().decode())

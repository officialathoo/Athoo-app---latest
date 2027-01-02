"""Verify the actual production OTA identity and its byte-level launch asset."""
import base64
import hashlib
import json
import os
import sys
import time
from email import policy
from email.parser import BytesParser
from urllib.request import Request, urlopen

[update] = json.load(open(sys.argv[1], encoding="utf-8"))
if update["runtimeVersion"] != "2.2.0" or update["platform"] != "android":
    raise SystemExit("Unexpected Android runtime")
manifest_url = "https://u.expo.dev/" + os.environ["EAS_PROJECT_ID"]
headers = {
    "Accept": "multipart/mixed, application/expo+json, application/json",
    "expo-protocol-version": "1",
    "expo-platform": "android",
    "expo-runtime-version": "2.2.0",
    "expo-channel-name": "production",
}
for attempt in range(5):
    try:
        with urlopen(Request(manifest_url, headers=headers), timeout=30) as response:
            raw = response.read(2 * 1024 * 1024 + 1)
            if len(raw) > 2 * 1024 * 1024:
                raise ValueError("Manifest too large")
            mime = ("Content-Type: " + response.headers["Content-Type"] + "\r\nMIME-Version: 1.0\r\n\r\n").encode()
        parts = BytesParser(policy=policy.default).parsebytes(mime + raw)
        payloads = {part.get_param("name", header="content-disposition"): json.loads(part.get_payload(decode=True)) for part in parts.iter_parts()}
        manifest = payloads["manifest"]
        if manifest["id"].replace("-", "") != update["id"].replace("-", "") or manifest["runtimeVersion"] != "2.2.0":
            raise ValueError("Production channel has not activated reviewed rollback")
        launch = manifest["launchAsset"]
        if not launch["url"].startswith("https://"):
            raise ValueError("Invalid bundle scheme")
        asset_headers = payloads["extensions"]["assetRequestHeaders"][launch["key"]]
        digest = hashlib.sha256()
        downloaded = 0
        with urlopen(Request(launch["url"], headers=asset_headers), timeout=35) as response:
            while block := response.read(1024 * 1024):
                downloaded += len(block)
                if downloaded > 100 * 1024 * 1024:
                    raise ValueError("Bundle exceeds verification limit")
                digest.update(block)
        if base64.urlsafe_b64encode(digest.digest()).decode().rstrip("=") != launch["hash"].rstrip("="):
            raise ValueError("Bundle hash mismatch")
        print("Production rollback manifest and launch bundle verified:", update["id"])
        break
    except Exception:
        # Never print response bodies, signed asset URLs or headers.
        print("Production manifest verification attempt", attempt + 1, "did not pass")
        time.sleep(4)
else:
    raise SystemExit("Production rollback verification failed; review channel before any retry")

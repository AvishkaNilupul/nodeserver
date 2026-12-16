#!/usr/bin/env python3
"""Build a private, version-pinned Nord bridge from a signed public CRX3."""
import argparse
import base64
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import struct
import subprocess
import zipfile

NORD_ID = "fjoaledfpmneenckfbpdfhkmimnjocfa"
WORKER_SHA = "d1220b90efd4cb0333931aa0eca016bd90537ec99d944d513f09cf532896121d"
ANCHOR = "tz&&(rV.BUILT_AT=t1)"


def fields(data):
    offset = 0

    def integer():
        nonlocal offset
        result = 0
        for shift in range(0, 70, 7):
            if offset >= len(data):
                raise ValueError("Truncated protobuf")
            byte = data[offset]
            offset += 1
            result |= (byte & 127) << shift
            if byte < 128:
                return result
        raise ValueError("Oversized protobuf integer")

    while offset < len(data):
        tag = integer()
        wire = tag & 7
        if wire == 2:
            length = integer()
            end = offset + length
            if end > len(data):
                raise ValueError("Truncated protobuf field")
            value = data[offset:end]
            offset = end
        elif wire == 0:
            value = integer()
        else:
            raise ValueError("Unsupported protobuf wire type")
        yield tag >> 3, value


def extension_id(key):
    return "".join(chr(97 + int(c, 16)) for c in hashlib.sha256(key).hexdigest()[:32])


def verified_archive(data):
    if len(data) < 12 or data[:4] != b"Cr24" or struct.unpack_from("<I", data, 4)[0] != 3:
        raise ValueError("Expected CRX3")
    length = struct.unpack_from("<I", data, 8)[0]
    if not 0 < length <= 1024 * 1024 or length + 12 >= len(data):
        raise ValueError("Invalid CRX header size")
    header = list(fields(data[12:12 + length]))
    archive = data[12 + length:]
    signed = [value for tag, value in header if tag == 10000]
    if len(signed) != 1:
        raise ValueError("Missing signed header")
    crx_id = dict(fields(signed[0])).get(1)
    signed_bytes = b"CRX3 SignedData\x00" + struct.pack("<I", len(signed[0])) + signed[0] + archive
    for tag, value in header:
        if tag not in (2, 3):
            continue
        proof = dict(fields(value))
        key, signature = proof.get(1), proof.get(2)
        if not key or not signature or extension_id(key) != NORD_ID:
            continue
        if hashlib.sha256(key).digest()[:16] != crx_id:
            raise ValueError("Signed extension ID mismatch")
        # Node's standard crypto avoids a separate Python crypto dependency.
        verifier = """
const c=require('node:crypto'),fs=require('node:fs');
const x=JSON.parse(fs.readFileSync(0,'utf8'));
const k=c.createPublicKey({key:Buffer.from(x.key,'base64'),format:'der',type:'spki'});
const d=Buffer.from(x.data,'base64'),s=Buffer.from(x.signature,'base64');
const options=k.asymmetricKeyType==='rsa'?[c.constants.RSA_PKCS1_PADDING,c.constants.RSA_PKCS1_PSS_PADDING]:[null];
process.exit(options.some(p=>{try{return c.verify('sha256',d,p?{key:k,padding:p}:k,s)}catch{return false}})?0:1);
"""
        subprocess.run(["node", "-e", verifier], input=json.dumps({
            "key": base64.b64encode(key).decode(),
            "data": base64.b64encode(signed_bytes).decode(),
            "signature": base64.b64encode(signature).decode(),
        }), text=True, check=True, capture_output=True)
        return archive, key
    raise ValueError("No valid developer proof for the official Nord extension ID")


def build(crx, output, companion_id):
    if len(companion_id) != 32 or any(c not in "abcdefghijklmnop" for c in companion_id):
        raise ValueError("Invalid companion extension ID")
    if output.exists():
        raise ValueError("Output already exists; choose a new directory")
    archive, key = verified_archive(crx.read_bytes())
    with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
        manifest = json.loads(bundle.read("manifest.json"))
        worker = bundle.read("background.bundle.js")
        if manifest.get("version") != "6.6.0" or hashlib.sha256(worker).hexdigest() != WORKER_SHA:
            raise ValueError("Unsupported Nord version or worker fingerprint")
        source = worker.decode()
        if source.count(ANCHOR) != 1:
            raise ValueError("Nord worker anchor changed")
        core = Path(__file__).with_name("bridge-core.js").read_text()
        core = core.replace('"use strict";', "", 1).replace("module.exports = { installTwitchNordBridge };", "")
        adapter = """
installTwitchNordBridge({
 runtime: chrome.runtime, storage: chrome.storage.session,
 companionId: COMPANION,
 getStatus: async () => {
  await uG.waitUntilRehydrated();
  const state = Q5.store.getState(), server = eB.getServer(state);
  return {connected: eB.isConnected(state), connecting: by(state), countryCode: server?.locations?.[0]?.country?.code};
 },
 connect: async countryId => {
  await uG.waitUntilRehydrated();
  await Q5.store.dispatch(U_({
   connectData: {target: {type: 'country', id: countryId}},
   connectMethod: 'location', connectTrigger: 'app', connectInitiatorHint: 'autoConnect',
   connectMeta: {locationType: 'country', resetBrowserProxy: true}
  }));
 }
});
""".replace("COMPANION", json.dumps(companion_id))
        # The anchor is the right operand of a comma expression at the worker tail.
        source = source.replace(ANCHOR, "(()=>{" + core + adapter + "})()," + ANCHOR)
        manifest["key"] = base64.b64encode(key).decode()
        manifest["name"] = "NordVPN — Twitch Capture Bridge"
        manifest["version_name"] = "6.6.0 + local capture bridge 1"
        manifest["externally_connectable"] = {"ids": [companion_id]}
        # Validate every archive member before creating the output.
        for item in bundle.infolist():
            name = PurePosixPath(item.filename)
            if name.is_absolute() or ".." in name.parts or (item.external_attr >> 16) & 0o170000 == 0o120000:
                raise ValueError("Unsafe archive member")
        output.mkdir(parents=True, mode=0o700)
        for item in bundle.infolist():
            if item.filename.startswith("_metadata/") or item.is_dir():
                continue
            target = output / item.filename
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(bundle.read(item))
        (output / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
        (output / "background.bundle.js").write_text(source)
        subprocess.run(["node", "--check", str(output / "background.bundle.js")], check=True, capture_output=True)
    return {"nordVersion": "6.6.0", "extensionId": extension_id(key), "companionId": companion_id,
            "sourceWorkerSha256": WORKER_SHA, "output": str(output)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--crx", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--companion-id", required=True)
    args = parser.parse_args()
    print(json.dumps(build(args.crx, args.output, args.companion_id), indent=2))

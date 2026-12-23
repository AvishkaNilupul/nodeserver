#!/usr/bin/env python3
"""Bounded live-video playback with the normal, already-authorized ARP widget."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
from urllib.request import Request, urlopen
from urllib.error import HTTPError

EXTENSION = "ehc5ey5g9hoehi8ys54lr6eknomqgr"
NO_CREDIT_SECONDS = 15 * 60


class PlaybackError(Exception):
    pass


class QuietLogger:
    def debug(self, message):
        pass

    info = warning = error = debug


def extension_context(config, channel):
    request = Request("https://id.twitch.tv/oauth2/validate", headers={"Authorization": "OAuth " + config["token"]})
    try:
        with urlopen(request, timeout=20) as response:
            identity = json.load(response)
    except HTTPError as error:
        if error.code in (401, 403):
            raise PlaybackError("twitch_session_expired_or_rejected") from None
        raise
    if identity.get("login") != config["login"]:
        raise PlaybackError("wrong_twitch_identity")
    query = "query($channel:String!) { channel(name:$channel) { id selfInstalledExtensions { token { jwt } helixToken { extensionID } } } }"
    request = Request("https://gql.twitch.tv/gql",
                      data=json.dumps({"query": query, "variables": {"channel": channel}}).encode(),
                      headers={"Client-Id": identity["client_id"], "Authorization": "OAuth " + config["token"],
                               "Content-Type": "application/json"})
    with urlopen(request, timeout=20) as response:
        result = json.load(response)
    installed = result.get("data", {}).get("channel")
    if not installed:
        raise PlaybackError("channel_context_unavailable")
    for item in installed.get("selfInstalledExtensions", []):
        if item.get("helixToken", {}).get("extensionID") == EXTENSION:
            jwt = item.get("token", {}).get("jwt")
            if jwt:
                return installed["id"], jwt
    raise PlaybackError("authorized_rewards_widget_unavailable")


def stream_url(channel):
    import yt_dlp
    options = {"quiet": True, "no_warnings": True, "logger": QuietLogger(),
               "skip_download": True, "noplaylist": True, "socket_timeout": 20}
    with yt_dlp.YoutubeDL(options) as downloader:
        info = downloader.extract_info("https://www.twitch.tv/" + channel, download=False)
    if info.get("live_status") != "is_live":
        raise PlaybackError("channel_not_live")
    formats = [f for f in info.get("formats", []) if f.get("height") and f.get("url")]
    if not formats:
        raise PlaybackError("video_stream_unavailable")
    chosen = min(formats, key=lambda f: f["height"])
    return chosen["url"], chosen["height"]


def read_progress(path):
    content = path.read_text(errors="replace")
    frames = re.findall(r"^frame=(\d+)$", content, re.M)
    times = re.findall(r"^out_time_us=(\d+)$", content, re.M)
    return (int(frames[-1]) if frames else 0, int(times[-1]) / 1_000_000 if times else 0)


def tracker_poll(channel_id, jwt):
    request = Request("https://www.alienwarearena.com/twitch/extensions/track",
                      headers={"x-extension-jwt": jwt, "x-extension-channel": channel_id})
    with urlopen(request, timeout=20) as response:
        return json.loads(response.read(20000))


def watch(directory, channel, seconds, read_status, progress=lambda value: None):
    if not re.fullmatch(r"[a-zA-Z0-9_]{1,50}", channel):
        raise PlaybackError("invalid_channel")
    initial = read_status()
    if initial.get("twitchUnderCap") is False:
        return {"status": "already_capped", "before": initial, "after": initial}
    config = json.loads((directory / "twitch.json").read_text())
    channel_id, jwt = extension_context(config, channel)
    media_url, height = stream_url(channel)
    fd, name = tempfile.mkstemp(prefix="playback-", suffix=".progress", dir=directory)
    path = Path(name)
    process = None
    last_frames = 0
    pulses = 0
    started = time.monotonic()
    after = initial
    best_arp = initial.get("twitchArp", 0)
    last_credit_at = started
    stopped_reason = None
    refresh_at = started + 14 * 60
    try:
        with os.fdopen(fd, "wb") as output:
            process = subprocess.Popen(["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-re",
                                        "-i", media_url, "-t", str(seconds), "-an", "-f", "null", "-",
                                        "-progress", "pipe:1", "-nostats"],
                                       stdout=output, stderr=subprocess.DEVNULL)
            while time.monotonic() - started < seconds:
                # A heartbeat is only sent after actual video frames advance,
                # at the same real one-minute cadence as the official widget.
                time.sleep(min(60, max(0, seconds - (time.monotonic() - started))))
                frames, decoded = read_progress(path)
                if frames <= last_frames:
                    raise PlaybackError("video_stalled")
                last_frames = frames
                if time.monotonic() >= refresh_at:
                    channel_id, jwt = extension_context(config, channel)
                    refresh_at = time.monotonic() + 14 * 60
                result = tracker_poll(channel_id, jwt)
                pulses += 1
                after = read_status()
                current_arp = after.get("twitchArp")
                if type(current_arp) is not int:
                    raise PlaybackError("twitch_counter_unavailable")
                # A daily reset lowers the counter; begin a fresh grace period.
                if current_arp != best_arp:
                    best_arp = current_arp
                    last_credit_at = time.monotonic()
                no_credit_age = int(time.monotonic() - last_credit_at)
                if after.get("twitchUnderCap") is not False:
                    if result.get("state") == "grant_permission":
                        stopped_reason = "tracker_permission_required"
                    elif no_credit_age >= NO_CREDIT_SECONDS:
                        stopped_reason = "twitch_no_credit"
                progress({"elapsedSeconds": int(time.monotonic() - started), "frames": frames,
                          "decodedSeconds": round(decoded, 1), "trackerState": result.get("state"),
                          "trackerKeys": sorted(result.keys()), "twitchArp": after.get("twitchArp"),
                          "twitchMinutes": after.get("twitchMinutes"), "channel": channel,
                          "lastCreditAgeSeconds": no_credit_age,
                          "healthCode": stopped_reason})
                if after.get("twitchUnderCap") is False or stopped_reason:
                    break
                if process.poll() is not None:
                    break
        gained = after.get("twitchArp", 0) - initial.get("twitchArp", 0)
        return {"status": "earning_stalled" if stopped_reason else (
                    "credit_verified" if gained > 0 else "playback_verified_credit_unverified"),
                "error": stopped_reason,
                "channel": channel, "height": height, "pulses": pulses, "frames": last_frames,
                "creditedDuringRun": gained, "before": initial, "after": after}
    finally:
        if process is not None and process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
        path.unlink(missing_ok=True)


def main():
    import worker
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel", required=True)
    parser.add_argument("--seconds", type=int, default=480)
    parser.add_argument("--account", required=True)
    parser.add_argument("--directory", type=Path, default=Path.home() / "alienware-daily")
    args = parser.parse_args()
    if not 60 <= args.seconds <= 7200:
        parser.error("seconds must be 60..7200")
    os.umask(0o077)
    jar = worker.http.cookiejar.MozillaCookieJar(str(args.directory / "cookies.txt"))
    jar.load(ignore_discard=True)
    opener = worker.build_opener(worker.SameOriginRedirect(), worker.HTTPCookieProcessor(jar))
    def read_status():
        return worker.parse_account(worker.request_html(opener, "/control-center"), args.account)
    print(json.dumps({"baseline": read_status()}), flush=True)
    try:
        result = watch(args.directory, args.channel, args.seconds, read_status,
                       lambda value: print(json.dumps(value), flush=True))
    except Exception as error:
        result = {"status": "failed", "error": str(error) if isinstance(error, PlaybackError) else "playback_transport_failed"}
    worker.private_json(args.directory / "twitch-test.json", result)
    print(json.dumps(result), flush=True)


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Phone-local, zero-ARP giveaway claims with persistent solver/assignment journals."""
import argparse
from datetime import datetime, timezone
import fcntl
from html.parser import HTMLParser
import http.cookiejar
import json
import os
from pathlib import Path
import re
import time
from urllib.error import HTTPError
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit
from urllib.request import build_opener, HTTPCookieProcessor, HTTPRedirectHandler, Request

import worker

AGENT = "AlienwarePhoneGiveaways/1.0"
ACCOUNTS = {"AvishkaREX1": "", "AvishkaStudio": "accounts/AvishkaStudio"}
MAX_BODY = 2_000_000


class ClaimError(Exception):
    """Only static codes may be exposed outside this module."""


def utc():
    return datetime.now(timezone.utc).isoformat()


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ClaimError("provider_redirect_refused")


def provider_call(url, data=None):
    headers = {"User-Agent": AGENT}
    if isinstance(data, dict):
        data = json.dumps(data).encode()
        headers["Content-Type"] = "application/json"
    with build_opener(NoRedirect()).open(Request(url, data=data, headers=headers), timeout=25) as response:
        if response.status != 200:
            raise ClaimError("provider_http_error")
        body = response.read(100_001)
        if len(body) > 100_000:
            raise ClaimError("provider_response_too_large")
        value = json.loads(body)
        if not isinstance(value, dict):
            raise ClaimError("provider_response_changed")
        return value


class Solver:
    def __init__(self, config, call=provider_call, pause=time.sleep, clock=time.monotonic):
        if config.get("provider") not in ("2captcha", "yescaptcha") or not config.get("apiKey"):
            raise ClaimError("solver_configuration_invalid")
        self.config, self.call, self.pause, self.clock = config, call, pause, clock

    def create(self, offer):
        if self.config["provider"] == "2captcha":
            value = self.call("https://2captcha.com/in.php", urlencode({
                "key": self.config["apiKey"], "method": "hcaptcha", "sitekey": offer["sitekey"],
                "pageurl": offer["url"], "invisible": 1, "json": 1,
            }).encode())
            if value.get("status") != 1 or not re.fullmatch(r"\d{1,30}", str(value.get("request", ""))):
                raise ClaimError("solver_task_rejected")
            return str(value["request"])
        value = self.call("https://api.yescaptcha.com/createTask", {
            "clientKey": self.config["apiKey"], "task": {
                "type": "HCaptchaTaskProxyless", "websiteURL": offer["url"],
                "websiteKey": offer["sitekey"], "isInvisible": True,
            },
        })
        if value.get("errorId") != 0 or not value.get("taskId"):
            raise ClaimError("solver_task_rejected")
        return str(value["taskId"])

    def result(self, task_id, budget=180):
        started = self.clock()
        while self.clock() - started < budget:
            self.pause(5)
            if self.config["provider"] == "2captcha":
                value = self.call("https://2captcha.com/res.php?" + urlencode({
                    "key": self.config["apiKey"], "action": "get", "id": task_id, "json": 1,
                }))
                if value.get("status") == 1:
                    token = value.get("request")
                    if not isinstance(token, str) or len(token) < 20:
                        raise ClaimError("solver_response_changed")
                    return {"token": token, "userAgent": AGENT}
                if value.get("request") != "CAPCHA_NOT_READY":
                    raise ClaimError("solver_task_failed")
            else:
                value = self.call("https://api.yescaptcha.com/getTaskResult", {
                    "clientKey": self.config["apiKey"], "taskId": task_id,
                })
                if value.get("errorId") != 0:
                    raise ClaimError("solver_task_failed")
                if value.get("status") == "ready":
                    solution = value.get("solution", {})
                    token, agent = solution.get("gRecaptchaResponse"), solution.get("userAgent", AGENT)
                    if not isinstance(token, str) or len(token) < 20 or not isinstance(agent, str) or re.search(r"[\r\n]", agent):
                        raise ClaimError("solver_response_changed")
                    return {"token": token, "userAgent": agent}
        raise ClaimError("solver_pending")


class OfferHTML(HTMLParser):
    def __init__(self, html):
        super().__init__()
        self.href, self.title, self.text = None, [], []
        self.in_title = False
        self.hidden = 0
        self.arp_modal = False
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag in ("script", "style"):
            self.hidden += 1
        if tag == "title":
            self.in_title = True
        if a.get("id") == "giveaway-get-key":
            if self.href is not None:
                raise ClaimError("duplicate_claim_button")
            self.href = a.get("data-href")
        if "arp-confirm" in a.get("id", "").lower():
            self.arp_modal = True

    def handle_endtag(self, tag):
        if tag in ("script", "style"):
            self.hidden = max(0, self.hidden - 1)
        if tag == "title":
            self.in_title = False

    def handle_data(self, data):
        if self.in_title:
            self.title.append(data)
        if not self.hidden:
            self.text.append(data)


def offer_from_html(html, account, ident):
    worker.parse_account(html, account)
    parsed = OfferHTML(html)
    title = "".join(parsed.title).removesuffix(" | Alienware Arena").strip()
    basic = {"id": ident, "title": title[:200], "url": worker.ORIGIN + "/ucf/show/" + ident}
    if parsed.arp_modal or re.search(r"\b(?:Requires|Spend)\s+[\d,]+\s*ARP\b|ARP Confirmation", " ".join(parsed.text), re.I):
        return {**basic, "status": "arp_purchase_skipped"}
    if not parsed.href or 'window.isGiveawayOpen' not in html or not re.search(r"window\.isGiveawayOpen\s*=\s*true\s*;", html):
        return {**basic, "status": "claim_flow_unrecognized"}
    target = urlsplit(urljoin(worker.ORIGIN, parsed.href))
    if target[:2] != urlsplit(worker.ORIGIN)[:2] or target.path != f"/giveaways/{ident}/precheck" or target.fragment:
        raise ClaimError("claim_destination_invalid")
    items = parse_qsl(target.query, keep_blank_values=True)
    query = dict(items)
    if len(items) != len(query) or set(query) != {"giveaway_uuid", "api_key", "user_uuid"}:
        raise ClaimError("claim_parameters_changed")
    if not query["giveaway_uuid"] or not query["api_key"]:
        raise ClaimError("claim_parameters_changed")
    country, tier = worker.js_value(html, "user_country"), worker.js_value(html, "arp_tier")
    stock = worker.js_value(html, "countryKeys")
    if type(tier) is not int or not isinstance(country, str) or not isinstance(stock, dict):
        raise ClaimError("eligibility_changed")
    country_stock = stock.get(country, {})
    if not isinstance(country_stock, dict):
        raise ClaimError("eligibility_changed")
    eligible = [v for k, v in country_stock.items() if re.fullmatch(r"\d+", k) and int(k) <= tier and type(v) is int and v > 0]
    if not eligible:
        return {**basic, "status": "no_eligible_stock"}
    uid = worker.js_value(html, "user_uuid")
    if not isinstance(uid, str) or not uid or query["user_uuid"] not in ("", uid):
        raise ClaimError("claim_identity_mismatch")
    query["user_uuid"] = uid
    extra = worker.js_value(html, "extraInfo")
    if not isinstance(extra, dict) or set(extra) != {"siteId", "siteGroupId"}:
        raise ClaimError("claim_parameters_changed")
    extra.update(loginId=worker.js_value(html, "login_id"), countryCode=country, userId=worker.js_value(html, "user_id"))
    query["extra_info"] = json.dumps(extra, separators=(",", ":"))
    token = worker.js_value(html, "token")
    if not isinstance(token, dict) or not isinstance(token.get("token"), str) or not token["token"] or re.search(r"[\r\n]", token["token"]):
        raise ClaimError("claim_authorization_missing")
    match = re.search(r"window\.hcaptchaSiteKey\s*=\s*['\"]([a-zA-Z0-9-]{20,60})['\"]", html)
    if not match or "startGiveawayCaptcha(href)" not in html:
        raise ClaimError("captcha_flow_changed")
    return {**basic, "status": "eligible", "sitekey": match[1], "path": target.path, "query": query,
            "authorization": token["token"], "eligibleStock": max(eligible)}


def discover(html):
    return list(dict.fromkeys(re.findall(r'/ucf/show/(\d{1,20})/boards/[^\s\"\x27<>]+/Giveaway/', html)))[:20]


def inventory(opener, account):
    worker.parse_account(worker.request_html(opener, "/control-center"), account)
    value = json.loads(worker.request_html(opener, "/giveaways/keys"))
    if not isinstance(value, list) or any(not isinstance(k, dict) for k in value):
        raise ClaimError("inventory_changed")
    return {str(k["giveaway_id"]): k for k in value if k.get("giveaway_id") and isinstance(k.get("value"), str) and k["value"]}


def submit(opener, offer, solution):
    query = {**offer["query"], "recaptcha_token": solution["token"]}
    request = Request(worker.ORIGIN + offer["path"] + "?" + urlencode(query), headers={
        "User-Agent": solution["userAgent"], "Authorization": offer["authorization"],
        "Referer": offer["url"], "X-Requested-With": "XMLHttpRequest",
    })
    try:
        with opener.open(request, timeout=25) as response:
            data = response.read(100_001)
    except HTTPError as error:
        try:
            value = json.loads(error.read(100_001))
        except Exception:
            value = None
        if isinstance(value, dict) and value.get("errorMessage") == "RecaptchaNotValidError":
            raise ClaimError("captcha_rejected") from None
        raise ClaimError("claim_rejected") from None
    if len(data) > 100_000:
        raise ClaimError("claim_response_changed")
    value = json.loads(data)
    if isinstance(value, dict) and value.get("errorMessage") == "RecaptchaNotValidError":
        raise ClaimError("captcha_rejected")
    if not isinstance(value, dict) or "successMessage" not in value:
        raise ClaimError("claim_requires_attention")


class Claims:
    def __init__(self, directory, config, solver=None, pause=time.sleep, now=utc):
        self.root, self.config, self.pause, self.now = directory, config, pause, now
        self.path = directory / "giveaway-journal.json"
        self.state = json.loads(self.path.read_text()) if self.path.exists() else {"version": 1, "claims": {}, "dailyTasks": {}}
        self.solver = solver or Solver(config)
        if (set(config.get("accounts", [])) - set(ACCOUNTS) or not config.get("accounts")
                or type(config.get("maxTasksPerDay")) is not int or not 1 <= config["maxTasksPerDay"] <= 8
                or type(config.get("maxTasksPerRun")) is not int or not 1 <= config["maxTasksPerRun"] <= 2):
            raise ClaimError("claim_configuration_invalid")
        self.created = 0
        self.polled = 0

    def save(self):
        worker.private_json(self.path, self.state)

    def sync(self, directory, opener, account):
        import server_sync
        server_sync.refresh_inventory(directory, opener, account)
        return server_sync.publish(directory, account).get("status")

    def finish(self, directory, opener, account, ident, record):
        record.update(status="verified", verifiedAt=record.get("verifiedAt", self.now()))
        self.state["claims"][account + ":" + ident] = record
        self.save()
        # Persist the assignment before sync, then retry an interrupted sync later.
        sync = self.sync(directory, opener, account)
        record["synced"] = True
        self.save()
        return {"id": ident, "title": record.get("title", ""), "status": "verified", "dashboardSync": sync}

    def claim(self, directory, opener, account, ident):
        key = account + ":" + ident
        record = self.state["claims"].get(key, {})
        owned = inventory(opener, account)
        if ident in owned:
            if record and not record.get("synced"):
                return self.finish(directory, opener, account, ident, record)
            return {"id": ident, "status": "verified" if record else "already_assigned", "title": record.get("title", "")}
        if record.get("needsReview"):
            return {"id": ident, "status": "needs_review", "title": record.get("title", "")}
        if record.get("startedAt") and record.get("status") in ("submitting", "queued", "solving"):
            age = (datetime.fromisoformat(self.now()) - datetime.fromisoformat(record["startedAt"])).total_seconds()
            if age > (1800 if record["status"] in ("submitting", "queued") else 900):
                record["needsReview"] = True
                self.save()
                return {"id": ident, "status": "needs_review", "title": record.get("title", "")}
        if record.get("status") in ("verified", "already_assigned", "submitting", "queued", "claim_requires_attention", "claim_rejected", "solver_create_uncertain", "solver_task_failed", "solver_task_rejected"):
            return {"id": ident, "status": "awaiting_assignment" if record.get("status") in ("submitting", "queued") else "needs_review", "title": record.get("title", "")}
        if self.state.get("halted", {}).get(account):
            raise ClaimError("account_claims_halted")
        offer = offer_from_html(worker.request_html(opener, "/ucf/show/" + ident), account, ident)
        if offer["status"] != "eligible":
            return {k: offer[k] for k in ("id", "title", "status")}
        day = self.now()[:10]
        if record.get("rejectedOn") == day and record.get("provider", self.config["provider"]) == self.config["provider"]:
            return {"id": ident, "title": offer["title"], "status": "captcha_rejected"}
        if self.polled >= self.config["maxTasksPerRun"]:
            return {"id": ident, "title": offer["title"], "status": "solver_budget_reached"}
        if not record.get("taskId"):
            if self.created >= self.config["maxTasksPerRun"] or self.state["dailyTasks"].get(day, 0) >= self.config["maxTasksPerDay"]:
                return {"id": ident, "title": offer["title"], "status": "solver_budget_reached"}
            # Reserve before the paid external call; uncertain creation is never repeated.
            history = list(record.get("attemptHistory", []))
            if record:
                history.append({k: record[k] for k in ("provider", "startedAt", "status", "lastError") if k in record})
            record = {"title": offer["title"], "status": "solver_create_uncertain", "startedAt": self.now(),
                      "provider": self.config["provider"], "attemptHistory": history[-10:]}
            self.state["claims"][key] = record
            self.state["dailyTasks"][day] = self.state["dailyTasks"].get(day, 0) + 1
            self.created += 1
            self.save()
            record["taskId"] = self.solver.create(offer)
            record["status"] = "solving"
            self.save()
        if record.get("provider", self.config["provider"]) != self.config["provider"]:
            raise ClaimError("solver_provider_changed")
        self.polled += 1
        solution = self.solver.result(record["taskId"])
        # Refresh short-lived native authorization and recheck eligibility after solving.
        offer = offer_from_html(worker.request_html(opener, "/ucf/show/" + ident), account, ident)
        if offer["status"] != "eligible":
            record["status"] = "claim_requires_attention"
            self.save()
            return {"id": ident, "title": offer["title"], "status": offer["status"]}
        if ident in inventory(opener, account):
            return self.finish(directory, opener, account, ident, record)
        before = worker.parse_account(worker.request_html(opener, "/control-center"), account)["redeemableArp"]
        record["status"] = "submitting"
        self.save()
        try:
            submit(opener, offer, solution)
        except ClaimError as error:
            # A native CAPTCHA rejection proves this request was not queued.
            # Permit at most one fresh solution per giveaway per UTC day.
            if str(error) == "captcha_rejected":
                record.update(status="captcha_rejected", rejectedOn=day)
                record.pop("taskId", None)
                self.save()
            raise
        record["status"] = "queued"
        self.save()
        for _ in range(12):
            self.pause(5)
            if ident in inventory(opener, account):
                after = worker.parse_account(worker.request_html(opener, "/control-center"), account)["redeemableArp"]
                if after < before:
                    self.state.setdefault("halted", {})[account] = "unexpected_arp_debit"
                    self.save()
                result = {**self.finish(directory, opener, account, ident, record), "arpSpent": max(0, before - after)}
                if after < before:
                    result["status"] = "verified_arp_debit_halted"
                return result
        return {"id": ident, "title": offer["title"], "status": "awaiting_assignment"}

    def run(self):
        results = []
        for account in self.config["accounts"]:
            directory = self.root / ACCOUNTS[account]
            try:
                current = json.loads((directory / "state.json").read_text())
                if current.get("account") != account:
                    raise ClaimError("account_state_mismatch")
                if current.get("status") == "running":
                    results.append({"account": account, "status": "daily_worker_running"})
                    continue
                jar = http.cookiejar.MozillaCookieJar(str(directory / "cookies.txt"))
                jar.load(ignore_discard=True)
                opener = build_opener(worker.SameOriginRedirect(), HTTPCookieProcessor(jar))
                ids = [k.split(":")[1] for k, v in self.state["claims"].items()
                       if k.startswith(account + ":") and not v.get("synced")]
                ids += list(self.config.get("giveawayIds", []))
                if self.config.get("discover") is True:
                    ids += discover(worker.request_html(opener, "/"))
                # Pending journal entries lead, even after leaving the homepage.
                for ident in list(dict.fromkeys(ids))[:25]:
                    if not isinstance(ident, str) or not re.fullmatch(r"\d{1,20}", ident):
                        raise ClaimError("giveaway_id_invalid")
                    try:
                        result = self.claim(directory, opener, account, ident)
                    except Exception as error:
                        code = str(error) if isinstance(error, ClaimError) else "claim_check_failed"
                        record = self.state["claims"].get(account + ":" + ident)
                        if record:
                            record["lastError"] = code
                            # Preserve the write-ahead submitting marker after lost replies.
                            if record.get("status") == "solving" and code not in ("solver_pending", "claim_check_failed"):
                                record["status"] = code
                            self.save()
                        result = {"id": ident, "status": code, "title": record.get("title", "") if record else ""}
                    results.append({"account": account, **result})
            except Exception as error:
                results.append({"account": account, "status": str(error) if isinstance(error, ClaimError) else "account_check_failed"})
        report = {"checkedAt": self.now(), "results": results, "tasksCreated": self.created}
        worker.private_json(self.root / "giveaway-status.json", report)
        return report


def notify(directory, journal, report):
    from phone_reporter import send_telegram
    interesting = [r for r in report["results"] if r["status"] not in ("already_assigned", "no_eligible_stock", "arp_purchase_skipped", "claim_flow_unrecognized", "daily_worker_running", "solver_budget_reached")]
    if not interesting:
        return
    summary = [{k: r.get(k) for k in ("account", "id", "title", "status")} for r in interesting]
    fingerprint = json.dumps(summary, sort_keys=True)
    if journal.state.get("lastNotice") == fingerprint:
        return
    text = "Alienware phone giveaways\n" + "\n".join(f"{r['account']}: {r.get('title') or r.get('id', '')} — {r['status']}" for r in interesting)
    try:
        config = json.loads((directory / "telegram.json").read_text())
        if send_telegram(config, text[:3900]):
            journal.state["lastNotice"] = fingerprint
            journal.save()
    except Exception:
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path.home() / "alienware-daily")
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    with (args.directory / "giveaway.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        while True:
            config = json.loads((args.directory / "giveaway-config.json").read_text())
            if config.get("enabled") is not True:
                if args.once:
                    return
            else:
                claims = Claims(args.directory, config)
                report = claims.run()
                notify(args.directory, claims, report)
                print(json.dumps(report), flush=True)
            if args.once:
                return
            pending = config.get("enabled") is True and any(r["status"] in ("solver_pending", "awaiting_assignment") for r in report["results"])
            time.sleep(60 if pending else 3600)


if __name__ == "__main__":
    main()

import re
import time
from collections import defaultdict, deque
from typing import Any, Deque, Dict, List


class SecurityMonitor:
    """Tracks real server anomalies (failed logins, request bursts, probe paths) and analyzes suspicious links/SMS."""

    def __init__(self):
        self.events: Deque[Dict[str, Any]] = deque(maxlen=60)
        self.ip_hits: Dict[str, Deque[float]] = defaultdict(lambda: deque(maxlen=80))
        self.failed_logins = 0
        self.blocked_probes = 0
        self.started_at = int(time.time())

    def record_request(self, ip: str, path: str):
        now = time.time()
        hits = self.ip_hits[ip]
        hits.append(now)
        # Check for burst (>45 requests in 10 seconds from same IP)
        recent = [t for t in hits if now - t < 10.0]
        if len(recent) == 45:
            self._add_event("warning", "TRAFFIC_BURST", f"Unusual request burst detected from {ip} ({len(recent)} req/10s).")
        # Common automated vulnerability scanner probes
        probe_tokens = (".php", "wp-admin", "wp-login", ".env", "phpmyadmin", "etc/passwd", "../", "xmlrpc")
        if any(tok in path.lower() for tok in probe_tokens):
            self.blocked_probes += 1
            self._add_event("alert", "SCANNER_PROBE", f"Blocked suspicious probe '{path[:60]}' from {ip}.")

    def record_failed_login(self, ip: str, username: str):
        self.failed_logins += 1
        self._add_event("alert", "FAILED_LOGIN", f"Failed login attempt for '{username[:24]}' from {ip}.")

    def _add_event(self, severity: str, code: str, message: str):
        self.events.appendleft({
            "time": int(time.time()),
            "severity": severity,
            "code": code,
            "message": message,
        })

    def get_status(self) -> Dict[str, Any]:
        alerts = [e for e in self.events if e["severity"] == "alert"]
        threat_level = "ELEVATED" if len(alerts) >= 3 else ("WATCH" if alerts else "SECURE")
        return {
            "threat_level": threat_level,
            "failed_logins": self.failed_logins,
            "blocked_probes": self.blocked_probes,
            "uptime_sec": int(time.time()) - self.started_at,
            "recent_events": list(self.events)[:12],
        }

    def scan_text_or_url(self, content: str) -> Dict[str, Any]:
        text = (content or "").strip()
        low = text.lower()
        flags: List[str] = []
        score = 0

        if re.search(r"http://", low):
            flags.append("Uses unencrypted HTTP instead of HTTPS.")
            score += 20
        if re.search(r"https?://\d{1,3}(?:\.\d{1,3}){3}", low):
            flags.append("Links directly to a raw IP address (common in phishing).")
            score += 35
        if any(tld in low for tld in (".xyz", ".top", ".buzz", ".click", ".gq", ".tk", ".ml", ".cf")):
            flags.append("Uses a high-risk disposable domain extension.")
            score += 25
        if any(w in low for w in ("digital arrest", "kyc blocked", "account suspended", "urgent verify", "customs parcel", "lottery won", "click to claim", "otp share", "refund link")):
            flags.append("Contains classic social-engineering / scam urgency wording.")
            score += 40
        if any(short in low for short in ("bit.ly/", "tinyurl.com/", "t.co/", "cutt.ly/", "rb.gy/")):
            flags.append("Uses a URL shortener that hides the real destination.")
            score += 15
        if "@" in text and "http" in low:
            flags.append("Contains '@' inside a URL (URL spoofing trick).")
            score += 35

        verdict = "HIGH RISK" if score >= 50 else ("SUSPICIOUS" if score >= 20 else "LIKELY SAFE")
        summary = (
            f"Threat scan verdict is {verdict}. " + (" ".join(flags) if flags else "No obvious phishing or scam markers detected, though always verify unknown senders.")
        )
        return {"verdict": verdict, "risk_score": min(100, score), "flags": flags, "summary": summary}


security_monitor = SecurityMonitor()

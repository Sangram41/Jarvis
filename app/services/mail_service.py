import email
from email.header import decode_header
import imaplib
import logging
from typing import Any, Dict, List, Optional

logger = logging.getLogger("J.A.R.V.I.S")


def _decode_mime(raw: Optional[str]) -> str:
    if not raw:
        return ""
    parts = decode_header(raw)
    out = []
    for text, enc in parts:
        if isinstance(text, bytes):
            try:
                out.append(text.decode(enc or "utf-8", errors="replace"))
            except LookupError:
                out.append(text.decode("utf-8", errors="replace"))
        else:
            out.append(str(text))
    return "".join(out).strip()


def _extract_body(msg: email.message.Message, max_chars: int = 320) -> str:
    body = ""
    if msg.is_multipart():
        for part in msg.walk():
            ctype = part.get_content_type()
            disp = str(part.get("Content-Disposition") or "")
            if ctype == "text/plain" and "attachment" not in disp.lower():
                payload = part.get_payload(decode=True)
                if payload:
                    charset = part.get_content_charset() or "utf-8"
                    try:
                        body = payload.decode(charset, errors="replace")
                    except LookupError:
                        body = payload.decode("utf-8", errors="replace")
                    break
    else:
        payload = msg.get_payload(decode=True)
        if payload:
            charset = msg.get_content_charset() or "utf-8"
            try:
                body = payload.decode(charset, errors="replace")
            except LookupError:
                body = payload.decode("utf-8", errors="replace")
    clean = " ".join(body.split())
    return clean[:max_chars] + ("..." if len(clean) > max_chars else "")


def _classify_email(sender: str, subject: str, snippet: str) -> str:
    blob = f"{sender} {subject} {snippet}".lower()
    if any(k in blob for k in ("security alert", "sign-in", "password", "otp", "verification code", "suspicious", "login")):
        return "Security"
    if any(k in blob for k in ("invoice", "payment", "receipt", "bank", "upi", "order", "refund", "transaction")):
        return "Finance"
    if any(k in blob for k in ("urgent", "deadline", "interview", "exam", "college", "meeting", "assignment", "github")):
        return "Important"
    if any(k in blob for k in ("unsubscribe", "sale", "offer", "discount", "newsletter", "promo")):
        return "Promotions"
    return "General"


def _friendly_imap_error(exc: Exception, host: str) -> str:
    msg = str(exc)
    low = msg.lower()
    if "authenticationfailed" in low or "invalid credentials" in low or "application-specific password" in low:
        return (
            f"Login rejected by {host}. Gmail requires 2-Step Verification ON and a 16-character Google App Password "
            "(not your normal Gmail password). Create one at myaccount.google.com/apppasswords."
        )
    if "timed out" in low or "gaierror" in low:
        return f"Could not reach IMAP server '{host}'. Check the host name (e.g. imap.gmail.com)."
    return f"Mail connection failed: {msg}"


def test_imap_connection(imap_host: str, email_addr: str, app_password: str) -> Dict[str, Any]:
    host = (imap_host or "imap.gmail.com").strip()
    user = (email_addr or "").strip()
    pwd = (app_password or "").strip().replace(" ", "")
    if not user or not pwd:
        raise ValueError("Please enter both your Email Address and 16-character App Password.")
    try:
        mail = imaplib.IMAP4_SSL(host, 993, timeout=15)
        mail.login(user, pwd)
        mail.select("INBOX", readonly=True)
        _, all_data = mail.search(None, "ALL")
        _, unseen_data = mail.search(None, "UNSEEN")
        total = len(all_data[0].split()) if all_data and all_data[0] else 0
        unread = len(unseen_data[0].split()) if unseen_data and unseen_data[0] else 0
        mail.logout()
        return {"ok": True, "total_count": total, "unread_count": unread, "host": host}
    except Exception as e:
        raise ValueError(_friendly_imap_error(e, host))


def fetch_inbox_overview(
    imap_host: str,
    email_addr: str,
    app_password: str,
    limit: int = 10,
    unread_only: bool = False,
) -> Dict[str, Any]:
    """Stateless IMAP fetch returning total count, unread count, categories, and recent email details."""
    host = (imap_host or "imap.gmail.com").strip()
    user = (email_addr or "").strip()
    pwd = (app_password or "").strip().replace(" ", "")
    if not user or not pwd:
        raise ValueError("Add your Email and 16-char App Password in VAULT > Mail Link first.")

    try:
        mail = imaplib.IMAP4_SSL(host, 993, timeout=15)
        mail.login(user, pwd)
    except Exception as e:
        raise ValueError(_friendly_imap_error(e, host))

    try:
        mail.select("INBOX", readonly=True)
        _, all_data = mail.search(None, "ALL")
        _, unseen_data = mail.search(None, "UNSEEN")
        all_ids = all_data[0].split() if all_data and all_data[0] else []
        unseen_ids = unseen_data[0].split() if unseen_data and unseen_data[0] else []
        unseen_set = set(unseen_ids)

        target_ids = unseen_ids if unread_only else all_ids
        recent_ids = list(reversed(target_ids[-max(1, min(limit, 20)):]))
        emails: List[Dict[str, Any]] = []
        categories: Dict[str, int] = {}

        for mid in recent_ids:
            st, msg_data = mail.fetch(mid, "(RFC822)")
            if st != "OK" or not msg_data or not isinstance(msg_data[0], tuple):
                continue
            msg = email.message_from_bytes(msg_data[0][1])
            sender = _decode_mime(msg.get("From"))
            subject = _decode_mime(msg.get("Subject")) or "No Subject"
            snippet = _extract_body(msg)
            cat = _classify_email(sender, subject, snippet)
            categories[cat] = categories.get(cat, 0) + 1
            emails.append({
                "id": mid.decode("ascii", errors="ignore"),
                "from": sender,
                "subject": subject,
                "date": _decode_mime(msg.get("Date")),
                "snippet": snippet,
                "category": cat,
                "unread": mid in unseen_set,
            })

        return {
            "total_count": len(all_ids),
            "unread_count": len(unseen_ids),
            "categories": categories,
            "emails": emails,
        }
    finally:
        try:
            mail.logout()
        except Exception:
            pass

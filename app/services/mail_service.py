import email
from email.header import decode_header
import imaplib
import logging
from typing import Dict, List, Optional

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


def _extract_body(msg: email.message.Message, max_chars: int = 360) -> str:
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


def fetch_recent_emails(
    imap_host: str,
    email_addr: str,
    app_password: str,
    limit: int = 8,
    unread_only: bool = False,
) -> List[Dict[str, str]]:
    """Connects over IMAP-SSL using user-supplied credentials (never stored on server)."""
    host = (imap_host or "imap.gmail.com").strip()
    user = (email_addr or "").strip()
    pwd = (app_password or "").strip().replace(" ", "")
    if not user or not pwd:
        raise ValueError("Email address and App Password are required.")

    mail = imaplib.IMAP4_SSL(host, 993, timeout=15)
    try:
        mail.login(user, pwd)
        mail.select("INBOX", readonly=True)
        criteria = "UNSEEN" if unread_only else "ALL"
        status, data = mail.search(None, criteria)
        if status != "OK" or not data or not data[0]:
            return []
        ids = data[0].split()
        recent_ids = list(reversed(ids[-max(1, min(limit, 15)):]))
        results: List[Dict[str, str]] = []
        for mid in recent_ids:
            st, msg_data = mail.fetch(mid, "(RFC822)")
            if st != "OK" or not msg_data or not isinstance(msg_data[0], tuple):
                continue
            msg = email.message_from_bytes(msg_data[0][1])
            results.append({
                "id": mid.decode("ascii", errors="ignore"),
                "from": _decode_mime(msg.get("From")),
                "subject": _decode_mime(msg.get("Subject")) or "(No Subject)",
                "date": _decode_mime(msg.get("Date")),
                "snippet": _extract_body(msg),
            })
        return results
    finally:
        try:
            mail.logout()
        except Exception:
            pass

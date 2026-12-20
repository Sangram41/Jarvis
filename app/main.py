import asyncio
import base64
import io
import json
import logging
import os
import re
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional
from urllib.parse import quote

import edge_tts
import httpx
import uvicorn
from fastapi import FastAPI, File, Header, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

from app.models import (
    AuthRequest,
    CallerLookupRequest,
    ChatRequest,
    ChatResponse,
    IntelCardRequest,
    MailDraftRequest,
    MailSummaryRequest,
    SecurityScanRequest,
    SyncPushRequest,
    TTSSpeakRequest,
    TTSTestRequest,
)
from app.services.auth_sync_service import (
    load_user_vault,
    login_user,
    register_user,
    save_user_vault,
    verify_token,
)
from app.services.brain_service import BrainService
from app.services.chat_service import ChatService
from app.services.groq_service import GroqService
from app.services.mail_service import fetch_inbox_overview, test_imap_connection
from app.services.realtime_service import RealtimeGroqService
from app.services.security_service import security_monitor
from app.services.task_executor import TaskExecutor
from app.services.task_manager import TaskManager
from app.services.vector_store import VectorStoreService
from app.services.vision_service import VisionService
from config import (
    GROQ_API_KEYS,
    GROQ_MODEL,
    GROQ_STT_MODEL,
    GROQ_VISION_MODEL,
    INTENT_CLASSIFY_MODEL,
    TTS_PITCH,
    TTS_RATE,
    TTS_VOICE,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)-8s | %(name)-16s | %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("J.A.R.V.I.S")

RATE_LIMIT_MESSAGE = (
    "Rate limit reached on this API key. Add your own free Groq key in Vault > Keys or wait a moment."
)

CURATED_VOICES = [
    {"id": "en-GB-RyanNeural", "label": "J.A.R.V.I.S Classic (Ryan — British Male)", "default_rate": "+5%", "default_pitch": "-2Hz"},
    {"id": "en-GB-OllieMultilingualNeural", "label": "J.A.R.V.I.S Human (Ollie — Natural British)", "default_rate": "+4%", "default_pitch": "-2Hz"},
    {"id": "en-GB-ThomasNeural", "label": "J.A.R.V.I.S Calm (Thomas — Deep British)", "default_rate": "+4%", "default_pitch": "-4Hz"},
    {"id": "en-GB-AlfieNeural", "label": "Stark Lab (Alfie — Warm British)", "default_rate": "+5%", "default_pitch": "-2Hz"},
    {"id": "en-GB-ElliotNeural", "label": "Tactical Core (Elliot — Crisp British)", "default_rate": "+5%", "default_pitch": "-2Hz"},
    {"id": "en-GB-NoahNeural", "label": "Companion (Noah — Relaxed British)", "default_rate": "+4%", "default_pitch": "-1Hz"},
    {"id": "en-US-AndrewMultilingualNeural", "label": "Human Friend (Andrew — Warm Natural US)", "default_rate": "+5%", "default_pitch": "-2Hz"},
    {"id": "en-US-BrianMultilingualNeural", "label": "Smooth Companion (Brian — Natural US)", "default_rate": "+5%", "default_pitch": "-2Hz"},
    {"id": "en-US-ChristopherNeural", "label": "Command Voice (Christopher — Deep US)", "default_rate": "+5%", "default_pitch": "-3Hz"},
    {"id": "en-AU-WilliamNeural", "label": "Australian Core (William — Smooth Male)", "default_rate": "+6%", "default_pitch": "-2Hz"},
    {"id": "en-IN-PrabhatNeural", "label": "India Command (Prabhat — Indian Male)", "default_rate": "+6%", "default_pitch": "-2Hz"},
    {"id": "en-GB-SoniaNeural", "label": "F.R.I.D.A.Y (Sonia — British Female)", "default_rate": "+5%", "default_pitch": "+0Hz"},
    {"id": "en-GB-LibbyNeural", "label": "F.R.I.D.A.Y Soft (Libby — Warm British Female)", "default_rate": "+5%", "default_pitch": "+0Hz"},
    {"id": "en-US-AvaMultilingualNeural", "label": "Human Companion (Ava — Natural Female)", "default_rate": "+4%", "default_pitch": "+0Hz"},
]

vector_store_service: Optional[VectorStoreService] = None
groq_service: Optional[GroqService] = None
realtime_service: Optional[RealtimeGroqService] = None
brain_service: Optional[BrainService] = None
task_executor: Optional[TaskExecutor] = None
task_manager: Optional[TaskManager] = None
vision_service: Optional[VisionService] = None
chat_service: Optional[ChatService] = None


def _is_rate_limit_error(exc: Exception) -> bool:
    msg = str(exc).lower()
    return "429" in str(exc) or "rate limit" in msg or "tokens per day" in msg


def _clean_for_speech(text: str) -> str:
    """Aggressively remove ALL markdown, URLs, emojis, and raw symbols so J.A.R.V.I.S never speaks symbols aloud."""
    s = str(text or "")
    s = re.sub(r"```[\s\S]*?```", " I have displayed the code on your screen. ", s)
    s = re.sub(r"`([^`]+)`", r"\1", s)
    s = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", s)
    s = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", s)
    s = re.sub(r"https?://\S+", "", s)
    # Remove emojis & pictographs
    s = re.sub(r"[\U00010000-\U0010ffff]", "", s)
    # Convert dashes/bullets/slashes into natural pauses
    s = re.sub(r"(?m)^\s*[-*+•▪▸►]+\s+", "", s)
    s = re.sub(r"[—–|/_\\~^<>#*\[\]{}@+=]+", " ", s)
    # Keep only letters, digits, basic spoken punctuation (. , ? ! ' : ;) and spaces
    s = re.sub(r"[^A-Za-z0-9\s.,?!':;\-]", " ", s)
    s = re.sub(r"\s*-\s+", ", ", s)
    s = re.sub(r"([.,?!])\1+", r"\1", s)
    return re.sub(r"\s+", " ", s).strip()


async def _tts_base64(
    text: str,
    voice: Optional[str] = None,
    rate: Optional[str] = None,
    pitch: Optional[str] = None,
) -> str:
    clean = _clean_for_speech(text)
    if not clean:
        return ""
    v = (voice or TTS_VOICE).strip()
    r = (rate or TTS_RATE).strip()
    p = (pitch or TTS_PITCH).strip()
    audio_bytes = bytearray()
    communicate = edge_tts.Communicate(clean, v, rate=r, pitch=p)
    async for chunk in communicate.stream():
        if chunk["type"] == "audio" and chunk["data"]:
            audio_bytes.extend(chunk["data"])
    return base64.b64encode(audio_bytes).decode("ascii") if audio_bytes else ""


def _pop_complete_sentence(buffer: str) -> tuple[Optional[str], str]:
    match = re.search(r"([.!?]+(?:\s+|$)|\n+)", buffer)
    if not match:
        return None, buffer
    end_idx = match.end()
    sentence = buffer[:end_idx].strip()
    rest = buffer[end_idx:]
    if len(sentence) < 18 and rest:
        return None, buffer
    return sentence, rest


@asynccontextmanager
async def lifespan(app: FastAPI):
    global vector_store_service, groq_service, realtime_service
    global brain_service, task_executor, task_manager, vision_service, chat_service

    logger.info("J.A.R.V.I.S v4.0 Stark Edition starting up...")
    vector_store_service = VectorStoreService()
    vector_store_service.create_vector_store()

    groq_service = GroqService(vector_store_service)
    realtime_service = RealtimeGroqService(vector_store_service)
    brain_service = BrainService(groq_service)
    task_executor = TaskExecutor(groq_service)
    task_manager = TaskManager(task_executor)
    vision_service = VisionService()
    chat_service = ChatService(
        groq_service=groq_service,
        realtime_service=realtime_service,
        brain_service=brain_service,
        task_executor=task_executor,
        vision_service=vision_service,
        task_manager=task_manager,
    )
    logger.info("J.A.R.V.I.S v4.0 is ONLINE.")
    yield
    if task_manager:
        task_manager.shutdown()


app = FastAPI(title="J.A.R.V.I.S Stark HUD API", version="4.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def security_middleware(request: Request, call_next):
    ip = request.client.host if request.client else "unknown"
    security_monitor.record_request(ip, request.url.path)
    return await call_next(request)


@app.get("/health")
async def health():
    return {
        "status": "healthy",
        "version": "4.0",
        "chat_model": GROQ_MODEL,
        "brain_model": INTENT_CLASSIFY_MODEL,
        "vision_model": GROQ_VISION_MODEL,
        "server_has_groq_key": bool(GROQ_API_KEYS),
        "server_has_tavily_key": bool(realtime_service and realtime_service.tavily_client),
        "security": security_monitor.get_status()["threat_level"],
    }


@app.get("/voices")
async def list_voices():
    return {"voices": CURATED_VOICES, "default": {"voice": TTS_VOICE, "rate": TTS_RATE, "pitch": TTS_PITCH}}


@app.post("/tts/speak")
async def tts_speak(request: TTSSpeakRequest):
    """Unified TTS endpoint so EVERY module (Lens, Mail, Schedule, Greeting, Alerts) uses the exact locked voice."""
    clean = _clean_for_speech(request.text)
    if not clean:
        return {"audio": "", "fallback": False, "text": ""}
    if (request.tts_engine or "auto").lower() == "browser":
        return {"audio": "", "fallback": True, "text": clean}
    try:
        audio_b64 = await _tts_base64(clean, request.voice, request.rate, request.pitch)
        if not audio_b64:
            return {"audio": "", "fallback": True, "text": clean}
        return {"audio": audio_b64, "fallback": False, "text": clean}
    except Exception as e:
        logger.warning("[TTS-SPEAK] edge-tts fallback: %s", e)
        return {"audio": "", "fallback": True, "text": clean}


@app.post("/tts/test")
async def tts_test(request: TTSTestRequest):
    return await tts_speak(
        TTSSpeakRequest(
            text=request.text,
            voice=request.voice,
            rate=request.rate,
            pitch=request.pitch,
            tts_engine=request.tts_engine,
        )
    )


@app.post("/stt")
async def speech_to_text(
    file: UploadFile = File(...),
    x_groq_key: Optional[str] = Header(default=None),
):
    api_key = (x_groq_key or "").strip() or (GROQ_API_KEYS[0] if GROQ_API_KEYS else "")
    if not api_key:
        raise HTTPException(status_code=400, detail="Groq API key required for Whisper voice input.")
    audio_bytes = await file.read()
    if not audio_bytes or len(audio_bytes) < 400:
        return {"text": ""}

    def _transcribe():
        from groq import Groq
        client = Groq(api_key=api_key)
        buf = io.BytesIO(audio_bytes)
        buf.name = file.filename or "voice.webm"
        result = client.audio.transcriptions.create(
            file=buf,
            model=GROQ_STT_MODEL,
            response_format="json",
            language="en",
        )
        return (getattr(result, "text", "") or "").strip()

    try:
        text = await asyncio.to_thread(_transcribe)
        return {"text": text}
    except Exception as e:
        logger.warning("[STT] Whisper failed: %s", e)
        raise HTTPException(status_code=500, detail=f"Transcription failed: {e}")


@app.post("/intel/cards")
async def intel_cards(request: IntelCardRequest):
    """Fetch Iron Man holographic intel popup: Wikipedia photo + summary + YouTube video link."""
    q = re.sub(r"^(?:tell me about|who is|what is|show me|explain|info on|search)\s+", "", request.query.strip(), flags=re.I).strip(" ?.!")
    if len(q) < 2:
        return {"found": False}

    wiki_data = None
    try:
        async with httpx.AsyncClient(timeout=6.0, follow_redirects=True, headers={"User-Agent": "JarvisHUD/4.0"}) as client:
            sr = await client.get(
                "https://en.wikipedia.org/w/api.php",
                params={"action": "opensearch", "search": q, "limit": 1, "namespace": 0, "format": "json"},
            )
            if sr.status_code == 200:
                arr = sr.json()
                if len(arr) >= 2 and arr[1]:
                    title = arr[1][0]
                    sum_r = await client.get(f"https://en.wikipedia.org/api/rest_v1/page/summary/{quote(title)}")
                    if sum_r.status_code == 200:
                        j = sum_r.json()
                        if j.get("type") != "disambiguation" and j.get("extract"):
                            wiki_data = {
                                "title": j.get("title", title),
                                "description": j.get("description", ""),
                                "extract": j.get("extract", "")[:420],
                                "image": (j.get("thumbnail") or {}).get("source", ""),
                                "url": (j.get("content_urls") or {}).get("desktop", {}).get("page", ""),
                            }
    except Exception as e:
        logger.debug("[INTEL] Wiki lookup skipped: %s", e)

    return {
        "found": bool(wiki_data),
        "query": q,
        "wiki": wiki_data,
        "youtube_url": f"https://www.youtube.com/results?search_query={quote(q)}",
        "google_images_url": f"https://www.google.com/search?tbm=isch&q={quote(q)}",
    }


@app.get("/tasks/{task_id}")
async def get_task_status(task_id: str):
    if not task_manager:
        raise HTTPException(status_code=503, detail="Task manager not initialized")
    data = task_manager.get_serializable(task_id)
    if not data:
        raise HTTPException(status_code=404, detail="Task not found")
    return data


@app.get("/tasks/{task_id}/image")
async def get_task_image(task_id: str):
    if not task_manager:
        raise HTTPException(status_code=503, detail="Task manager not initialized")
    entry = task_manager.get(task_id)
    if not entry or not entry.image_bytes:
        raise HTTPException(status_code=404, detail="Image not ready or expired")
    return Response(content=entry.image_bytes, media_type="image/png")


# ---------- MAIL ROUTES ----------
@app.post("/mail/test")
async def mail_test(
    x_mail_host: Optional[str] = Header(default="imap.gmail.com"),
    x_mail_user: Optional[str] = Header(default=None),
    x_mail_pass: Optional[str] = Header(default=None),
):
    try:
        return await asyncio.to_thread(test_imap_connection, x_mail_host or "imap.gmail.com", x_mail_user or "", x_mail_pass or "")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/mail/summary")
async def mail_summary(
    request: MailSummaryRequest,
    x_mail_host: Optional[str] = Header(default="imap.gmail.com"),
    x_mail_user: Optional[str] = Header(default=None),
    x_mail_pass: Optional[str] = Header(default=None),
    x_groq_key: Optional[str] = Header(default=None),
):
    try:
        overview = await asyncio.to_thread(
            fetch_inbox_overview, x_mail_host or "imap.gmail.com", x_mail_user or "", x_mail_pass or "", request.limit, request.unread_only
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    emails = overview["emails"]
    total = overview["total_count"]
    unread = overview["unread_count"]
    cats = overview["categories"]

    if not emails:
        summary = f"You have {total} emails in total and {unread} unread. Everything looks quiet right now."
    else:
        digest = "\n".join([
            f"[{m['category']}] {'UNREAD ' if m['unread'] else ''}From: {m['from']} | Subject: {m['subject']} | Preview: {m['snippet']}"
            for m in emails
        ])
        cat_str = ", ".join([f"{v} {k}" for k, v in cats.items()])
        prompt = (
            f"Give a natural, human spoken briefing like J.A.R.V.I.S with NO symbols or bullet points. "
            f"Mention that there are {total} total emails and {unread} unread ({cat_str} in recent mail), "
            f"then highlight the most important or security-related emails in 3 to 4 crisp sentences:\n\n{digest}"
        )
        try:
            summary = await asyncio.to_thread(groq_service.get_response, prompt, [], None, x_groq_key) if groq_service else digest
        except Exception:
            summary = f"You have {total} total emails and {unread} unread. Latest is from {emails[0]['from']} about {emails[0]['subject']}."

    clean_summary = _clean_for_speech(summary)
    audio_b64, fallback = "", False
    if request.tts and clean_summary:
        if (request.tts_engine or "auto").lower() == "browser":
            fallback = True
        else:
            try:
                audio_b64 = await _tts_base64(clean_summary, request.voice, request.rate, request.pitch)
                if not audio_b64:
                    fallback = True
            except Exception:
                fallback = True

    return {
        "total_count": total,
        "unread_count": unread,
        "categories": cats,
        "emails": emails,
        "summary": clean_summary,
        "audio": audio_b64,
        "fallback": fallback,
    }


@app.post("/mail/draft")
async def mail_draft(request: MailDraftRequest, x_groq_key: Optional[str] = Header(default=None)):
    if not groq_service:
        raise HTTPException(status_code=503, detail="Groq service not initialized")
    prompt = (
        f"Draft a clear, natural email to '{request.to or 'recipient'}' based on this request: {request.instruction}\n"
        "Respond strictly in this format:\nSUBJECT: <concise subject>\nBODY:\n<email body>"
    )
    try:
        raw = await asyncio.to_thread(groq_service.get_response, prompt, [], None, x_groq_key)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Draft failed: {e}")

    subject, body = "Quick Note", raw.strip()
    if "SUBJECT:" in raw and "BODY:" in raw:
        parts = raw.split("BODY:", 1)
        subject = parts[0].replace("SUBJECT:", "").strip().splitlines()[0].strip()
        body = parts[1].strip()
    return {"to": request.to, "subject": subject, "body": body}


@app.post("/caller/lookup")
async def caller_lookup(
    request: CallerLookupRequest,
    x_groq_key: Optional[str] = Header(default=None),
    x_tavily_key: Optional[str] = Header(default=None),
):
    if not realtime_service:
        raise HTTPException(status_code=503, detail="Realtime service not initialized")
    q = f"who is calling phone number OR caller identity {request.query}"
    search_text, payload = await asyncio.to_thread(realtime_service.search_tavily_structured, q, 5, x_tavily_key)
    prompt = (
        f"The user wants caller intelligence for '{request.query}'. Using the public web results below, "
        "explain in 2 natural spoken sentences with no symbols who this caller or business might be and whether spam reports exist, "
        "or honestly say no public listing was found:\n\n" + (search_text or "No public web results found.")
    )
    try:
        brief = await asyncio.to_thread(groq_service.get_response, prompt, [], None, x_groq_key)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Caller lookup failed: {e}")

    clean_brief = _clean_for_speech(brief)
    audio_b64, fallback = "", False
    if request.tts and clean_brief:
        if (request.tts_engine or "auto").lower() == "browser":
            fallback = True
        else:
            try:
                audio_b64 = await _tts_base64(clean_brief, request.voice, request.rate, request.pitch)
                if not audio_b64:
                    fallback = True
            except Exception:
                fallback = True

    return {"query": request.query, "brief": clean_brief, "sources": (payload or {}).get("results", []), "audio": audio_b64, "fallback": fallback}


# ---------- CROSS-DEVICE AUTH & VAULT SYNC ----------
@app.post("/auth/register")
async def auth_register(req: AuthRequest):
    try:
        return register_user(req.username, req.password)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/auth/login")
async def auth_login(req: AuthRequest, request: Request):
    ip = request.client.host if request.client else "unknown"
    try:
        return login_user(req.username, req.password)
    except ValueError as e:
        security_monitor.record_failed_login(ip, req.username)
        raise HTTPException(status_code=401, detail=str(e))


@app.post("/sync/push")
async def sync_push(req: SyncPushRequest, authorization: Optional[str] = Header(default=None)):
    user = verify_token(authorization)
    if not user:
        raise HTTPException(status_code=401, detail="Sign in first to sync your vault across devices.")
    return save_user_vault(user, req.vault)


@app.get("/sync/pull")
async def sync_pull(authorization: Optional[str] = Header(default=None)):
    user = verify_token(authorization)
    if not user:
        raise HTTPException(status_code=401, detail="Sign in first to pull your synced vault.")
    return load_user_vault(user)


# ---------- CYBER SECURITY SHIELD ----------
@app.get("/security/status")
async def security_status():
    return security_monitor.get_status()


@app.post("/security/scan")
async def security_scan(req: SecurityScanRequest):
    return security_monitor.scan_text_or_url(req.content)


# ---------- UNIFIED STREAMING CHAT ----------
async def _run_sse_stream(
    mode: str,
    request: ChatRequest,
    groq_key: Optional[str],
    tavily_key: Optional[str],
    local_only: bool,
):
    if not chat_service:
        raise HTTPException(status_code=503, detail="Chat service not initialized")

    session_id = chat_service.get_or_create_session(request.session_id, local_only=local_only)

    effective_msg = request.message
    extra_notes = []
    if request.memory_context and request.memory_context.strip():
        extra_notes.append(f"[User's Second Brain & Schedule Memory]\n{request.memory_context.strip()[:1600]}")
    if request.debate_mode:
        extra_notes.append("[Companion Debate Mode ON: After answering, playfully challenge the user's point or ask a thought-provoking follow-up question to keep the conversation alive.]")
    if extra_notes and not request.imgbase64:
        effective_msg = "\n\n".join(extra_notes) + "\n\nUser says: " + request.message

    def _make_gen():
        if mode == "jarvis":
            return chat_service.process_jarvis_message_stream(
                session_id=session_id,
                user_message=effective_msg,
                imgbase64=request.imgbase64,
                client_history=request.history,
                local_only=local_only,
                groq_key=groq_key,
                tavily_key=tavily_key,
            )
        if mode == "realtime":
            return chat_service.process_realtime_message_stream(
                session_id=session_id,
                user_message=effective_msg,
                client_history=request.history,
                local_only=local_only,
                groq_key=groq_key,
                tavily_key=tavily_key,
            )
        return chat_service.process_message_stream(
            session_id=session_id,
            user_message=effective_msg,
            client_history=request.history,
            local_only=local_only,
            groq_key=groq_key,
        )

    async def event_stream():
        yield f"data: {json.dumps({'session_id': session_id})}\n\n"
        queue: asyncio.Queue = asyncio.Queue()
        loop = asyncio.get_running_loop()

        def _worker():
            try:
                for item in _make_gen():
                    loop.call_soon_threadsafe(queue.put_nowait, ("item", item))
                loop.call_soon_threadsafe(queue.put_nowait, ("done", None))
            except Exception as exc:
                loop.call_soon_threadsafe(queue.put_nowait, ("error", exc))

        worker_task = asyncio.create_task(asyncio.to_thread(_worker))
        tts_buffer = ""
        tts_tasks = []
        tts_engine = (request.tts_engine or "auto").lower()

        async def _flush_tts(sentence: str):
            clean = _clean_for_speech(sentence)
            if not clean:
                return ("skip", "")
            if tts_engine == "browser":
                return ("fallback", clean)
            try:
                b64 = await _tts_base64(clean, request.voice, request.rate, request.pitch)
                if b64:
                    return ("audio", b64)
                return ("fallback", clean)
            except Exception as tts_err:
                logger.warning("TTS sentence error: %s", tts_err)
                return ("fallback", clean)

        try:
            while True:
                kind, payload = await queue.get()
                if kind == "error":
                    msg = RATE_LIMIT_MESSAGE if _is_rate_limit_error(payload) else str(payload)
                    yield f"data: {json.dumps({'error': msg})}\n\n"
                    break
                if kind == "done":
                    break

                if isinstance(payload, dict):
                    if "_activity" in payload:
                        yield f"data: {json.dumps({'activity': payload['_activity']})}\n\n"
                    elif "_search_results" in payload:
                        yield f"data: {json.dumps({'search_results': payload['_search_results']})}\n\n"
                    elif "_actions" in payload:
                        yield f"data: {json.dumps({'actions': payload['_actions']})}\n\n"
                    elif "_background_tasks" in payload:
                        yield f"data: {json.dumps({'background_tasks': payload['_background_tasks']})}\n\n"
                elif isinstance(payload, str) and payload:
                    yield f"data: {json.dumps({'chunk': payload})}\n\n"
                    if request.tts:
                        tts_buffer += payload
                        sentence, tts_buffer = _pop_complete_sentence(tts_buffer)
                        if sentence:
                            tts_tasks.append(asyncio.create_task(_flush_tts(sentence)))

                while tts_tasks and tts_tasks[0].done():
                    tts_kind, tts_data = await tts_tasks.pop(0)
                    if tts_kind == "audio" and tts_data:
                        yield f"data: {json.dumps({'audio': tts_data})}\n\n"
                    elif tts_kind == "fallback" and tts_data and tts_engine != "edge":
                        yield f"data: {json.dumps({'tts_fallback': True, 'text': tts_data})}\n\n"

            if request.tts and tts_buffer.strip():
                tts_tasks.append(asyncio.create_task(_flush_tts(tts_buffer.strip())))

            for t in tts_tasks:
                tts_kind, tts_data = await t
                if tts_kind == "audio" and tts_data:
                    yield f"data: {json.dumps({'audio': tts_data})}\n\n"
                elif tts_kind == "fallback" and tts_data and tts_engine != "edge":
                    yield f"data: {json.dumps({'tts_fallback': True, 'text': tts_data})}\n\n"

            yield f"data: {json.dumps({'done': True})}\n\n"
        finally:
            await worker_task

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.post("/chat/jarvis/stream")
async def chat_jarvis_stream(
    request: ChatRequest,
    x_groq_key: Optional[str] = Header(default=None),
    x_tavily_key: Optional[str] = Header(default=None),
    x_local_only: Optional[str] = Header(default=None),
):
    local_only = request.local_only if x_local_only is None else (x_local_only != "0")
    return await _run_sse_stream("jarvis", request, x_groq_key, x_tavily_key, local_only)


@app.post("/chat/stream")
async def chat_stream(
    request: ChatRequest,
    x_groq_key: Optional[str] = Header(default=None),
    x_local_only: Optional[str] = Header(default=None),
):
    local_only = request.local_only if x_local_only is None else (x_local_only != "0")
    return await _run_sse_stream("general", request, x_groq_key, None, local_only)


@app.post("/chat/realtime/stream")
async def chat_realtime_stream(
    request: ChatRequest,
    x_groq_key: Optional[str] = Header(default=None),
    x_tavily_key: Optional[str] = Header(default=None),
    x_local_only: Optional[str] = Header(default=None),
):
    local_only = request.local_only if x_local_only is None else (x_local_only != "0")
    return await _run_sse_stream("realtime", request, x_groq_key, x_tavily_key, local_only)


# Mount frontend static files LAST so all API POST/GET routes match first!
FRONTEND_DIR = Path(__file__).resolve().parent.parent / "frontend"
app.mount("/", StaticFiles(directory=FRONTEND_DIR, html=True), name="frontend")


def run():
    port = int(os.getenv("PORT", "8000"))
    uvicorn.run("app.main:app", host="0.0.0.0", port=port, reload=True, log_level="info")


if __name__ == "__main__":
    run()

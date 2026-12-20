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

import edge_tts
import uvicorn
from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

from app.models import ChatRequest, ChatResponse, TTSTestRequest, MailSummaryRequest, MailDraftRequest, CallerLookupRequest
from app.services.mail_service import fetch_recent_emails
from app.services.brain_service import BrainService
from app.services.chat_service import ChatService
from app.services.groq_service import GroqService
from app.services.realtime_service import RealtimeGroqService
from app.services.task_executor import TaskExecutor
from app.services.task_manager import TaskManager
from app.services.vector_store import VectorStoreService
from app.services.vision_service import VisionService
from config import GROQ_API_KEYS, GROQ_MODEL, GROQ_VISION_MODEL, INTENT_CLASSIFY_MODEL, GROQ_STT_MODEL, TTS_PITCH, TTS_RATE, TTS_VOICE

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)-8s | %(name)-16s | %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("J.A.R.V.I.S")

RATE_LIMIT_MESSAGE = (
    "Rate limit reached on this API key. Add your own free Groq key in Vault > BYOK Keys or wait a moment."
)

CURATED_VOICES = [
    {"id": "en-GB-RyanNeural", "label": "J.A.R.V.I.S (Ryan — Composed British Male)", "default_rate": "+8%", "default_pitch": "-3Hz"},
    {"id": "en-GB-ThomasNeural", "label": "J.A.R.V.I.S Deep (Thomas — Calm British Male)", "default_rate": "+6%", "default_pitch": "-4Hz"},
    {"id": "en-GB-OllieMultilingualNeural", "label": "J.A.R.V.I.S Natural (Ollie — Human British Male)", "default_rate": "+5%", "default_pitch": "-2Hz"},
    {"id": "en-US-AndrewMultilingualNeural", "label": "Human Core (Andrew — Warm Natural Male)", "default_rate": "+6%", "default_pitch": "-2Hz"},
    {"id": "en-AU-WilliamNeural", "label": "Smooth Neural (William — Australian Male)", "default_rate": "+8%", "default_pitch": "-2Hz"},
    {"id": "en-IN-PrabhatNeural", "label": "India Command (Prabhat — Indian Male)", "default_rate": "+8%", "default_pitch": "-2Hz"},
    {"id": "en-GB-SoniaNeural", "label": "F.R.I.D.A.Y (Sonia — British Female)", "default_rate": "+8%", "default_pitch": "+0Hz"},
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
    # Strip markdown code blocks & formatting so Jarvis never reads raw symbols aloud
    text = re.sub(r"```[\s\S]*?```", " Code block displayed on screen. ", text)
    text = re.sub(r"`([^`]+)`", r"\1", text)
    text = re.sub(r"[*_#>~\[\]]+", "", text)
    text = re.sub(r"https?://\S+", "", text)
    return re.sub(r"\s+", " ", text).strip()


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
    """Split off the first complete sentence once long enough for snappy low-latency TTS."""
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

    logger.info("J.A.R.V.I.S v2 HUD Core starting up...")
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
    logger.info("J.A.R.V.I.S v2 is ONLINE.")
    yield
    if task_manager:
        task_manager.shutdown()
    logger.info("J.A.R.V.I.S shutdown complete.")


app = FastAPI(title="J.A.R.V.I.S HUD API", version="2.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/api")
async def api_info():
    return {
        "name": "J.A.R.V.I.S v2 HUD",
        "endpoints": [
            "/health", "/voices", "/tts/test", "/stt",
            "/chat/jarvis/stream", "/chat/stream", "/chat/realtime/stream",
            "/tasks/{task_id}", "/tasks/{task_id}/image",
        ],
    }


@app.get("/health")
async def health():
    return {
        "status": "healthy",
        "version": "3.0",
        "chat_model": GROQ_MODEL,
        "brain_model": INTENT_CLASSIFY_MODEL,
        "vision_model": GROQ_VISION_MODEL,
        "server_has_groq_key": bool(GROQ_API_KEYS),
        "server_has_tavily_key": bool(realtime_service and realtime_service.tavily_client),
        "brain": brain_service is not None,
        "vision": vision_service is not None,
        "tasks": task_manager is not None,
    }


@app.get("/voices")
async def list_voices():
    return {"voices": CURATED_VOICES, "default": {"voice": TTS_VOICE, "rate": TTS_RATE, "pitch": TTS_PITCH}}


@app.post("/tts/test")
async def tts_test(request: TTSTestRequest):
    clean = _clean_for_speech(request.text)
    if (request.tts_engine or "auto").lower() == "browser":
        return {"audio": "", "fallback": True, "text": clean, "engine": "browser"}
    try:
        audio_b64 = await _tts_base64(request.text, request.voice, request.rate, request.pitch)
        if not audio_b64:
            return {"audio": "", "fallback": True, "text": clean, "reason": "Empty audio from edge-tts"}
        return {"audio": audio_b64, "fallback": False, "engine": "edge"}
    except Exception as e:
        logger.warning("[TTS-TEST] edge-tts unavailable, signaling browser fallback: %s", e)
        return {"audio": "", "fallback": True, "text": clean, "reason": str(e)}


@app.post("/stt")
async def speech_to_text(
    file: UploadFile = File(...),
    x_groq_key: Optional[str] = Header(default=None),
):
    """Universal Speech-to-Text via Groq Whisper (fixes Brave/Firefox/mobile mic issues)."""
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

    def _make_gen():
        if mode == "jarvis":
            return chat_service.process_jarvis_message_stream(
                session_id=session_id,
                user_message=request.message,
                imgbase64=request.imgbase64,
                client_history=request.history,
                local_only=local_only,
                groq_key=groq_key,
                tavily_key=tavily_key,
            )
        if mode == "realtime":
            return chat_service.process_realtime_message_stream(
                session_id=session_id,
                user_message=request.message,
                client_history=request.history,
                local_only=local_only,
                groq_key=groq_key,
                tavily_key=tavily_key,
            )
        return chat_service.process_message_stream(
            session_id=session_id,
            user_message=request.message,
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
                b64 = await _tts_base64(sentence, request.voice, request.rate, request.pitch)
                if b64:
                    return ("audio", b64)
                return ("fallback", clean)
            except Exception as tts_err:
                logger.warning("TTS sentence error (using browser fallback): %s", tts_err)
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

                # Emit completed audio or browser-speech fallback immediately while still streaming text!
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


@app.post("/chat", response_model=ChatResponse)
async def chat(request: ChatRequest, x_groq_key: Optional[str] = Header(default=None)):
    if not chat_service:
        raise HTTPException(status_code=503, detail="Chat service not initialized")
    session_id = chat_service.get_or_create_session(request.session_id, local_only=request.local_only)
    text = await asyncio.to_thread(
        chat_service.process_message, session_id, request.message, request.history, request.local_only, x_groq_key
    )
    return ChatResponse(response=text, session_id=session_id)


@app.post("/chat/realtime", response_model=ChatResponse)
async def chat_realtime(
    request: ChatRequest,
    x_groq_key: Optional[str] = Header(default=None),
    x_tavily_key: Optional[str] = Header(default=None),
):
    if not chat_service:
        raise HTTPException(status_code=503, detail="Chat service not initialized")
    session_id = chat_service.get_or_create_session(request.session_id, local_only=request.local_only)
    text = await asyncio.to_thread(
        chat_service.process_realtime_message,
        session_id, request.message, request.history, request.local_only, x_groq_key, x_tavily_key,
    )
    return ChatResponse(response=text, session_id=session_id)



@app.post("/mail/summary")
async def mail_summary(
    request: MailSummaryRequest,
    x_mail_host: Optional[str] = Header(default="imap.gmail.com"),
    x_mail_user: Optional[str] = Header(default=None),
    x_mail_pass: Optional[str] = Header(default=None),
    x_groq_key: Optional[str] = Header(default=None),
):
    """Fetch and summarize recent emails using user-supplied IMAP credentials (stateless, never stored)."""
    if not x_mail_user or not x_mail_pass:
        raise HTTPException(status_code=400, detail="Enter your Email + App Password in VAULT / SYS > Mail Link (stored only on your device).")
    try:
        emails = await asyncio.to_thread(
            fetch_recent_emails, x_mail_host or "imap.gmail.com", x_mail_user, x_mail_pass, request.limit, request.unread_only
        )
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Mail login/fetch failed: {e}")

    if not emails:
        summary = "Your inbox has no matching messages right now, sir."
    else:
        digest = "\n".join([f"- From: {m['from']} | Subject: {m['subject']} | Preview: {m['snippet']}" for m in emails])
        prompt = (
            "Summarize these recent emails concisely in 2-4 spoken sentences like J.A.R.V.I.S. "
            "Highlight any urgent alerts, OTPs, deadlines, or important senders first:\n\n" + digest
        )
        try:
            summary = await asyncio.to_thread(
                groq_service.get_response, prompt, [], None, x_groq_key
            ) if groq_service else digest
        except Exception:
            summary = f"You have {len(emails)} recent emails. Latest from {emails[0]['from']} about {emails[0]['subject']}."

    audio_b64 = ""
    fallback = False
    if request.tts and summary:
        if (request.tts_engine or "auto").lower() == "browser":
            fallback = True
        else:
            try:
                audio_b64 = await _tts_base64(summary, request.voice, request.rate, request.pitch)
                if not audio_b64:
                    fallback = True
            except Exception:
                fallback = True

    return {"emails": emails, "summary": summary, "audio": audio_b64, "fallback": fallback}


@app.post("/mail/draft")
async def mail_draft(
    request: MailDraftRequest,
    x_groq_key: Optional[str] = Header(default=None),
):
    """Draft a clean, ready-to-send email (subject + body) for 1-tap mailto launch."""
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
    """Search public web intel for a phone number, business, or caller name."""
    if not realtime_service:
        raise HTTPException(status_code=503, detail="Realtime service not initialized")
    q = f"who is calling phone number OR caller identity {request.query}"
    search_text, payload = await asyncio.to_thread(
        realtime_service.search_tavily_structured, q, 5, x_tavily_key
    )
    prompt = (
        f"The user wants caller intelligence for: '{request.query}'. "
        "Using the public web results below, state clearly in 2-3 spoken sentences who this caller/business might be, "
        "whether there are spam/scam reports, or honestly state if no public info was found.\n\n"
        + (search_text or "No public web results found.")
    )
    try:
        brief = await asyncio.to_thread(groq_service.get_response, prompt, [], None, x_groq_key)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Caller lookup failed: {e}")

    audio_b64 = ""
    fallback = False
    if request.tts and brief:
        if (request.tts_engine or "auto").lower() == "browser":
            fallback = True
        else:
            try:
                audio_b64 = await _tts_base64(brief, request.voice, request.rate, request.pitch)
                if not audio_b64:
                    fallback = True
            except Exception:
                fallback = True

    return {
        "query": request.query,
        "brief": brief,
        "sources": (payload or {}).get("results", []),
        "audio": audio_b64,
        "fallback": fallback,
    }

# Mount frontend static files LAST so all API POST/GET routes match first!
FRONTEND_DIR = Path(__file__).resolve().parent.parent / "frontend"
app.mount("/", StaticFiles(directory=FRONTEND_DIR, html=True), name="frontend")


def run():
    port = int(os.getenv("PORT", "8000"))
    uvicorn.run("app.main:app", host="0.0.0.0", port=port, reload=True, log_level="info")


if __name__ == "__main__":
    run()

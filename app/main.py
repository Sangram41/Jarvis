import asyncio
import base64
import json
import logging
import os
import re
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

import edge_tts
import uvicorn
from dotenv import load_dotenv
from fastapi import FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

from app.models import ChatRequest, ChatResponse

load_dotenv()

TTS_VOICE = os.getenv("TTS_VOICE", "en-GB-RyanNeural").strip()
TTS_RATE = os.getenv("TTS_RATE", "+22%").strip()


async def _tts_base64(text: str) -> str:
    clean = re.sub(r"[*_`#]+", "", text).strip()
    if not clean:
        return ""
    audio_bytes = bytearray()
    communicate = edge_tts.Communicate(clean, TTS_VOICE, rate=TTS_RATE)
    async for chunk in communicate.stream():
        if chunk["type"] == "audio" and chunk["data"]:
            audio_bytes.extend(chunk["data"])
    return base64.b64encode(audio_bytes).decode("ascii") if audio_bytes else ""
# User-friendly message when Groq rate limit (daily token quota) is exceeded.
RATE_LIMIT_MESSAGE = (
    "You've reached your daily API limit for this assistant. "
    "Your credits will reset in a few hours, or you can upgrade your plan for more. "
    "Please try again later."
)

def _is_rate_limit_error(exc: Exception) -> bool:
    """True if the exception is a Groq rate limit (429 / tokens per day)."""
    msg = str(exc).lower()
    return "429" in str(exc) or "rate limit" in msg or "tokens per day" in msg


from app.services.vector_store import VectorStoreService
from app.services.groq_service import GroqService
from app.services.realtime_service import RealtimeGroqService
from app.services.chat_service import ChatService
from app.services.brain_service import BrainService
from app.services.task_executor import TaskExecutor
from app.services.task_manager import TaskManager
from app.services.vision_service import VisionService
from app.services.decision_types import HEAVY_INTENTS, INTENT_CHAT

# ------------------------------------------------------------------------------
# LOGGING
# ------------------------------------------------------------------------------
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s | %(levelname)-8s | %(name)-20s | %(message)s',
    datefmt='%Y-%m-%d %H:%M:%S'
)
logger = logging.getLogger("J.A.R.V.I.S")

# ------------------------------------------------------------------------------
# GLOBAL SERVICE REFERENCES
# ------------------------------------------------------------------------------
# Set during startup (lifespan) and used by all route handlers.
# Stored as globals so async endpoints can access the same service instances.
vector_store_service: VectorStoreService = None
groq_service: GroqService = None
realtime_service: RealtimeGroqService = None
chat_service: ChatService = None
brain_service: BrainService = None
task_executor: TaskExecutor = None
task_manager: TaskManager = None
vision_service: VisionService = None


def print_title():
    """Print the J.A.R.V.I.S ASCII art banner to the console when the server starts."""
    cyan = "\033[96m"
    dim = "\033[2m"
    reset = "\033[0m"
    title = f"""
{dim}╔═════════════════════════════════════════════════════════╗
║                                                         ║{reset}
{dim}║{reset}{cyan}         ██╗  █████╗  ██████╗  ██╗   ██╗ ██╗ ███████╗    {reset}{dim}║
║{reset}{cyan}         ██║ ██╔══██╗ ██╔══██╗ ██║   ██║ ██║ ██╔════╝    {reset}{dim}║
║{reset}{cyan}         ██║ ███████║ ██████╔╝ ██║   ██║ ██║ ███████╗    {reset}{dim}║
║{reset}{cyan}    ██   ██║ ██╔══██║ ██╔══██╗ ╚██╗ ██╔╝ ██║ ╚════██║    {reset}{dim}║
║{reset}{cyan}    ╚█████╔╝ ██║  ██║ ██║  ██║  ╚████╔╝  ██║ ███████║    {reset}{dim}║
║{reset}{cyan}     ╚════╝  ╚═╝  ╚═╝ ╚═╝  ╚═╝   ╚═══╝   ╚═╝ ╚══════╝    {reset}{dim}║
║                                                         ║
║    ─────────────────────────────────────────────────    ║{reset}
{dim}║          {reset}Just A Rather Very Intelligent System{dim}          ║
║                                                         ║
╚═════════════════════════════════════════════════════════╝{reset}
"""
    print(title)


# ------------------------------------------------------------------------------
# LIFESPAN (STARTUP / SHUTDOWN)
# ------------------------------------------------------------------------------

@asynccontextmanager
async def lifespan(app: FastAPI):
    """
    Application lifespan manager - handles startup and shutdown.

    This function manages the application's lifecycle:
    - STARTUP: Initializes all services in the correct order
      1. VectorStoreService: Creates FAISS index from learning data and chat history
      2. GroqService: Sets up general chat AI service
      3. RealtimeGroqService: Sets up realtime chat with Tavily search
      4. ChatService: Manages chat sessions and conversations
    - RUNTIME: Application runs normally
    - SHUTDOWN: Saves all active chat sessions to disk
    
    The services are initialized in this specific order because:
    - VectorStoreService must be created first (used by GroqService)
    - GroqService must be created before RealtimeGroqService (it inherits from it)
    - ChatService needs both GroqService and RealtimeGroqService

    All services are stored as global variables so they can be accessed by API endpoints.
    """
    global vector_store_service, groq_service, realtime_service, chat_service
    global brain_service, task_executor, task_manager, vision_service

    print_title()
    logger.info("=" * 60)
    logger.info("J.A.R.V.I.S - Starting Up...")
    logger.info("=" * 60)

    try:
        # Initialize vector store service
        logger.info("Initializing vector store service...")
        vector_store_service = VectorStoreService()
        vector_store_service.create_vector_store()
        logger.info("Vector store initialized successfully")

        # Initialize Groq service (general chat)
        logger.info("Initializing Groq service (general queries)...")
        groq_service = GroqService(vector_store_service)
        logger.info("Groq service initialized successfully")

        # Initialize Realtime Groq service (with Tavily search)
        logger.info("Initializing Realtime Groq service (with Tavily search)...")
        realtime_service = RealtimeGroqService(vector_store_service)
        logger.info("Realtime Groq service initialized successfully")

        # Initialize chat service
        logger.info("Initializing chat service...")
        chat_service = ChatService(groq_service, realtime_service)
        logger.info("Chat service initialized successfully")

        brain_service = BrainService(groq_service)
        task_executor = TaskExecutor(groq_service)
        task_manager = TaskManager(task_executor)
        vision_service = VisionService()
        logger.info("Brain, task and vision services initialized successfully")

        # Startup complete
        logger.info("=" * 60)
        logger.info("Service Status:")
        logger.info("  - Vector Store: Ready")
        logger.info("  - Groq AI (General): Ready")
        logger.info("  - Groq AI (Realtime): Ready")
        logger.info("  - Chat Service: Ready")
        logger.info("=" * 60)
        logger.info("J.A.R.V.I.S is online and ready!")
        logger.info("API: http://localhost:8000")
        logger.info("Docs: http://localhost:8000/docs")
        logger.info("=" * 60)

        yield

        # Shutdown: Save active sessions
        logger.info("\nShutting down J.A.R.V.I.S...")
        if chat_service:
            for session_id in list(chat_service.sessions.keys()):
                chat_service.save_chat_session(session_id)
        if task_manager:
            task_manager.shutdown()
        logger.info("All sessions saved. Goodbye!")

    except Exception as e:
        logger.error(f"Fatal error during startup: {e}", exc_info=True)
        raise

# ------------------------------------------------------------------------------
# FASTAPI APP AND CORS
# ------------------------------------------------------------------------------
app = FastAPI(
    title="J.A.R.V.I.S API",
    description="Just A Rather Very Intelligent System",
    lifespan=lifespan
)

# Allow any origin so a frontend on another port or device can call this API without CORS errors.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ------------------------------------------------------------------------------
# API ENDPOINTS
# ------------------------------------------------------------------------------

@app.get("/api")
async def root():
    """Return the API name and a short description of each endpoint (for discovery)."""
    return {
        "message": "J.A.R.V.I.S API",
        "endpoints": {
            "/chat": "General chat (pure LLM, no web search)",
            "/chat/realtime": "Realtime chat (with Tavily search)",
            "/chat/history/{session_id}": "Get chat history",
            "/health": "System health check"
        }
    }

@app.get("/health")
async def health():
    """Return 'healthy' and whether each service (vector_store, groq, realtime, chat) is initialized."""
    return {
        "status": "healthy",
        "vector_store": vector_store_service is not None,
        "groq_service": groq_service is not None,
        "realtime_service": realtime_service is not None,
        "chat_service": chat_service is not None
    }

@app.post("/chat", response_model=ChatResponse)
async def chat(request: ChatRequest):
    """
    General chat endpoint - send a message to J.A.R.V.I.S.

    This endpoint uses the general chatbot mode which does NOT perform web searches.
    It's perfect for:
    - Conversational questions
    - Historical information
    - General knowledge queries
    - Questions that don't require current/realtime information
    """
    if not chat_service:
        raise HTTPException(status_code=503, detail="Chat service not initialized")
    
    try:
        session_id = chat_service.get_or_create_session(request.session_id)
        response_text = chat_service.process_message(session_id, request.message)
        chat_service.save_chat_session(session_id)
        return ChatResponse(response=response_text, session_id=session_id)
    except ValueError as e:
        logger.warning(f"Invalid session_id: {e}")
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        if _is_rate_limit_error(e):
            logger.warning(f"Rate limit hit: {e}")
            raise HTTPException(status_code=429, detail=RATE_LIMIT_MESSAGE)
        logger.error(f"Error processing chat: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail=f"Error processing chat: {str(e)}")


@app.post("/chat/realtime", response_model=ChatResponse)
async def chat_realtime(request: ChatRequest):
    """
    This endpoint uses the realtime chatbot mode which performs web searches via Tavily
    before generating a response. It's perfect for:
    - Current events and news
    - Recent information
    - Questions requiring up-to-date data
    - Anything that needs internet access
    """
    if not chat_service:
        raise HTTPException(status_code=503, detail="Chat service not initialized")

    if not realtime_service:
        raise HTTPException(status_code=503, detail="Realtime service not initialized")

    try:
        session_id = chat_service.get_or_create_session(request.session_id)
        response_text = chat_service.process_realtime_message(session_id, request.message)
        chat_service.save_chat_session(session_id)
        return ChatResponse(response=response_text, session_id=session_id)
    except ValueError as e:
        logger.warning(f"Invalid session_id: {e}")
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        if _is_rate_limit_error(e):
            logger.warning(f"Rate limit hit: {e}")
            raise HTTPException(status_code=429, detail=RATE_LIMIT_MESSAGE)
        logger.error(f"Error processing realtime chat: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail=f"Error processing chat: {str(e)}")


@app.get("/chat/history/{session_id}")
async def get_chat_history(session_id: str):
    """
    Get chat history for a specific session.
    """
    if not chat_service:
        raise HTTPException(status_code=503, detail="Chat service not initialized")

    try:
        messages = chat_service.get_chat_history(session_id)
        return {
            "session_id": session_id,
            "messages": [{"role": msg.role, "content": msg.content} for msg in messages]
        }
    except Exception as e:
        logger.error(f"Error retrieving history: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail=f"Error retrieving history: {str(e)}")

# ------------------------------------------------------------------------------
# STREAMING HELPERS
# ------------------------------------------------------------------------------

def _sse(payload: dict) -> str:
    return f"data: {json.dumps(payload)}\n\n"


def _error_text(exc: Exception) -> str:
    return RATE_LIMIT_MESSAGE if _is_rate_limit_error(exc) else f"Error processing chat: {exc}"


def _require_chat():
    if not chat_service:
        raise HTTPException(status_code=503, detail="Chat service not initialized")


def _open_session(session_id):
    try:
        return chat_service.get_or_create_session(session_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


async def _stream(session_id: str, work, tts: bool, persist: bool = True):
    """
    Run `work()` (a blocking function returning {"text", "actions", "background_tasks"})
    in a worker thread and yield the result as server-sent events in the format
    the frontend expects: session_id, actions, background_tasks, chunk, audio, done.
    """
    try:
        result = await asyncio.to_thread(work)
    except Exception as e:
        logger.error("Streaming error: %s", e, exc_info=True)
        yield _sse({"session_id": session_id, "error": _error_text(e)})
        yield _sse({"done": True})
        return

    text = result.get("text", "")
    yield _sse({"session_id": session_id})
    if result.get("actions"):
        yield _sse({"actions": result["actions"]})
    if result.get("background_tasks"):
        yield _sse({"background_tasks": result["background_tasks"]})
    yield _sse({"chunk": text})

    if persist:
        chat_service.save_chat_session(session_id)

    if tts and text:
        try:
            audio_b64 = await _tts_base64(text)
            if audio_b64:
                yield _sse({"audio": audio_b64})
        except Exception as tts_err:
            logger.warning("TTS failed: %s", tts_err)
    yield _sse({"done": True})


def _jarvis_work(session_id: str, message: str, img_b64):
    """Brain-routed handling of one message (runs in a worker thread)."""
    chat_service.add_message(session_id, "user", message)
    history = chat_service.format_history_for_llm(session_id, exclude_last=True)

    # Camera image supplied: describe it directly.
    if img_b64:
        text = vision_service.describe_image(img_b64, message)
        chat_service.add_message(session_id, "assistant", text)
        return {"text": text}

    category, _, _ = brain_service.classify_primary(message, history)
    actions, background, text = {}, [], ""

    if category in ("task", "mixed"):
        task_types, _, _ = brain_service.classify_task(message, history)
        intents = brain_service.extract_task_payloads(message, task_types, history)

        instant = []
        for intent_type, payload in intents:
            if intent_type in HEAVY_INTENTS:
                task_id = task_manager.submit(intent_type, payload, history)
                background.append({
                    "task_id": task_id,
                    "type": intent_type,
                    "label": (payload.get("prompt") or payload.get("message") or "")[:100],
                })
            elif intent_type != INTENT_CHAT:
                instant.append((intent_type, payload))

        if instant:
            resp = task_executor.execute(instant, history)
            actions = {
                "wopens": resp.wopens, "plays": resp.plays, "images": resp.images,
                "contents": resp.contents, "googlesearches": resp.googlesearches,
                "youtubesearches": resp.youtubesearches,
            }
            text = resp.text
        elif background:
            text = "On it. I'll let you know when it's ready."

        if category == "mixed":
            answer = groq_service.get_response(question=message, chat_history=history)
            text = f"{answer} {text}".strip()

    elif category == "camera":
        text = "Open your webcam first, then ask me again and I'll tell you what I see."
    elif category == "realtime" and realtime_service:
        text = realtime_service.get_response(question=message, chat_history=history)
    else:
        text = groq_service.get_response(question=message, chat_history=history)

    chat_service.add_message(session_id, "assistant", text)
    return {"text": text, "actions": actions, "background_tasks": background}


# ------------------------------------------------------------------------------
# STREAMING ENDPOINTS
# ------------------------------------------------------------------------------

@app.post("/chat/stream")
async def chat_stream(
    request: ChatRequest,
    x_ephemeral_session: Optional[str] = Header(default=None),
):
    """General chat (no web search). Header X-Ephemeral-Session: 1 skips saving to disk."""
    _require_chat()
    session_id = _open_session(request.session_id)
    ephemeral = x_ephemeral_session == "1"

    def work():
        return {"text": chat_service.process_message(session_id, request.message)}

    return StreamingResponse(
        _stream(session_id, work, request.tts, persist=not ephemeral),
        media_type="text/event-stream",
    )


@app.post("/chat/realtime/stream")
async def chat_realtime_stream(request: ChatRequest):
    _require_chat()
    if not realtime_service:
        raise HTTPException(status_code=503, detail="Realtime service not initialized")
    session_id = _open_session(request.session_id)

    def work():
        return {"text": chat_service.process_realtime_message(session_id, request.message)}

    return StreamingResponse(_stream(session_id, work, request.tts), media_type="text/event-stream")


@app.post("/chat/jarvis/stream")
async def chat_jarvis_stream(request: ChatRequest):
    """Brain-routed chat: classifies the message, runs tasks, vision, realtime or general chat."""
    _require_chat()
    if not (brain_service and task_executor and task_manager and vision_service):
        raise HTTPException(status_code=503, detail="Jarvis services not initialized")
    session_id = _open_session(request.session_id)

    def work():
        return _jarvis_work(session_id, request.message, request.imgbase64)

    return StreamingResponse(_stream(session_id, work, request.tts), media_type="text/event-stream")


# ------------------------------------------------------------------------------
# BACKGROUND TASK ENDPOINTS (image generation, content writing)
# ------------------------------------------------------------------------------

@app.get("/tasks/{task_id}")
async def get_task(task_id: str):
    if not task_manager:
        raise HTTPException(status_code=503, detail="Task manager not initialized")
    task_manager.cleanup_old()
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
        raise HTTPException(status_code=404, detail="Image not found")
    media = "image/png" if entry.image_bytes[:8] == b"\x89PNG\r\n\x1a\n" else "image/jpeg"
    return Response(content=entry.image_bytes, media_type=media)


# ------------------------------------------------------------------------------
# FRONTEND (static files). Mounts must stay LAST so they never shadow API routes.
# The frontend requests /app/audio/... and /app/viewer.html, so serve it at /app too.
# ------------------------------------------------------------------------------
FRONTEND_DIR = Path(__file__).resolve().parent.parent / "frontend"
app.mount("/app", StaticFiles(directory=FRONTEND_DIR, html=True), name="frontend-app")
app.mount("/", StaticFiles(directory=FRONTEND_DIR, html=True), name="frontend")


def run():
    """Start the uvicorn server (same as run.py; used for python -m app.main)."""
    uvicorn.run(
        "app.main:app",
        host=os.getenv("JARVIS_HOST", "127.0.0.1"),
        port=8000,
        reload=True,
        log_level="info",
    )


if __name__ == "__main__":
    run()

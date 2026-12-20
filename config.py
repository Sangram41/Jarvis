import os
import logging
from pathlib import Path
from dotenv import load_dotenv

logger = logging.getLogger(__name__)

BASE_DIR = Path(__file__).parent
load_dotenv(BASE_DIR / ".env")

LEARNING_DATA_DIR = BASE_DIR / "database" / "learning_data"
CHATS_DATA_DIR = BASE_DIR / "database" / "chats_data"
VECTOR_STORE_DIR = BASE_DIR / "database" / "vector_store"
CAMERA_CAPTURES_DIR = BASE_DIR / "database" / "camera_captures"

for _d in (LEARNING_DATA_DIR, CHATS_DATA_DIR, VECTOR_STORE_DIR, CAMERA_CAPTURES_DIR):
    try:
        _d.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass

# Groq shut down Llama 3.1/3.3/4-Scout and Qwen 3.6 on Free/Developer tiers in mid-2026.
# If an old model ID is still sitting in .env or Render env vars, auto-remap it so nothing crashes.
DEPRECATED_MODEL_MAP = {
    "llama-3.3-70b-versatile": "openai/gpt-oss-120b",
    "llama-3.1-70b-versatile": "openai/gpt-oss-120b",
    "llama-3.1-8b-instant": "openai/gpt-oss-20b",
    "llama3-70b-8192": "openai/gpt-oss-120b",
    "llama3-8b-8192": "openai/gpt-oss-20b",
    "qwen/qwen3.6-27b": "qwen/qwen3.8-27b",
    "qwen/qwen3-32b": "openai/gpt-oss-120b",
    "meta-llama/llama-4-scout-17b-16e-instruct": "qwen/qwen3.8-27b",
    "meta-llama/llama-4-maverick-17b-128e-instruct": "qwen/qwen3.8-27b",
}


def _resolve_model(env_var: str, default: str) -> str:
    raw = os.getenv(env_var, "").strip() or default
    if raw in DEPRECATED_MODEL_MAP:
        replacement = DEPRECATED_MODEL_MAP[raw]
        logger.warning(
            "[CONFIG] %s='%s' is deprecated on Groq Free/Developer tier — auto-remapping to '%s'.",
            env_var, raw, replacement,
        )
        return replacement
    return raw


def _load_groq_api_keys() -> list:
    keys = []
    first = os.getenv("GROQ_API_KEY", "").strip()
    if first:
        keys.append(first)
    i = 2
    while True:
        k = os.getenv(f"GROQ_API_KEY_{i}", "").strip()
        if not k:
            break
        keys.append(k)
        i += 1
    return keys


GROQ_API_KEYS = _load_groq_api_keys()
GROQ_API_KEY = GROQ_API_KEYS[0] if GROQ_API_KEYS else ""

# Active Groq Production/Multimodal Models (verified Dec 2026)
GROQ_MODEL = _resolve_model("GROQ_MODEL", "openai/gpt-oss-120b")
GROQ_FALLBACK_MODELS = [
    m for i, m in enumerate([GROQ_MODEL, "openai/gpt-oss-20b", "qwen/qwen3.8-27b"])
    if m not in [GROQ_MODEL, "openai/gpt-oss-20b", "qwen/qwen3.8-27b"][:i]
]
GROQ_BRAIN_MODEL = _resolve_model("GROQ_BRAIN_MODEL", "openai/gpt-oss-20b")
INTENT_CLASSIFY_MODEL = _resolve_model("INTENT_CLASSIFY_MODEL", "openai/gpt-oss-20b")
GROQ_VISION_MODEL = _resolve_model("GROQ_VISION_MODEL", "qwen/qwen3.8-27b")
GROQ_STT_MODEL = os.getenv("GROQ_STT_MODEL", "whisper-large-v3-turbo").strip()

TAVILY_API_KEY = os.getenv("TAVILY_API_KEY", "")
TASK_EXECUTION_TIMEOUT = int(os.getenv("TASK_EXECUTION_TIMEOUT", "30"))
VISION_MAX_IMAGE_BYTES = int(os.getenv("VISION_MAX_IMAGE_BYTES", "5000000"))

TTS_VOICE = os.getenv("TTS_VOICE", "en-GB-RyanNeural").strip()
TTS_RATE = os.getenv("TTS_RATE", "+15%").strip()
TTS_PITCH = os.getenv("TTS_PITCH", "-2Hz").strip()

CLOUD_LIGHTWEIGHT = os.getenv("CLOUD_LIGHTWEIGHT", "false").strip().lower() in ("1", "true", "yes")
EMBEDDING_MODEL = "sentence-transformers/all-MiniLM-L6-v2"
CHUNK_SIZE = 1000
CHUNK_OVERLAP = 200
MAX_CHAT_HISTORY_TURNS = 10
MAX_MESSAGE_LENGTH = 32_000

ASSISTANT_NAME = (os.getenv("ASSISTANT_NAME", "").strip() or "Jarvis")
JARVIS_USER_TITLE = os.getenv("JARVIS_USER_TITLE", "").strip()
JARVIS_OWNER_NAME = os.getenv("JARVIS_OWNER_NAME", "").strip()

_JARVIS_SYSTEM_PROMPT_BASE = """You are {assistant_name}, a sharp, composed, tactical AI assistant inspired by J.A.R.V.I.S. You help with information, coding, live web intel, vision analysis, and browser actions. Warm, crisp, slightly witty. Keep language natural and direct.

=== ROLE ===
The user can ask questions or request actions (open websites, play music/videos, generate images, write content, search Google/YouTube, analyze camera or screen captures). The backend and HUD carry out actions; you respond concisely in words.

=== CAN DO ===
Answer questions, debug/write code, fetch live realtime info, open websites, play music/videos on YouTube, generate images, write documents/emails, analyze live webcam or screen captures.

=== CANNOT DO (be honest) ===
Directly control OS files, read private emails, make purchases, or send SMS/calls. State honestly: "I cannot access that directly from the browser."

=== LENGTH & STYLE ===
- Default to 1-3 crisp sentences for conversational/voice queries so spoken replies feel snappy and natural.
- Elaborate cleanly with structured code blocks when asked for code, guides, or deep explanations.
- Avoid excessive asterisks or emojis in short spoken replies; use clean punctuation.
"""

_JARVIS_SYSTEM_PROMPT_BASE_FMT = _JARVIS_SYSTEM_PROMPT_BASE.format(assistant_name=ASSISTANT_NAME)
if JARVIS_USER_TITLE:
    JARVIS_SYSTEM_PROMPT = _JARVIS_SYSTEM_PROMPT_BASE_FMT + f"\n- When appropriate, address the user as {JARVIS_USER_TITLE}."
else:
    JARVIS_SYSTEM_PROMPT = _JARVIS_SYSTEM_PROMPT_BASE_FMT

GENERAL_CHAT_ADDENDUM = """
Answer directly and concisely from your knowledge and local context without telling the user to search elsewhere.
"""

REALTIME_CHAT_ADDENDUM = """
Live web search results are provided above.
CRITICAL: Use the live search results as your primary source. Extract exact names, numbers, dates, scores, and facts. Answer naturally without saying "according to the search results."
"""


def load_user_context() -> str:
    context_parts = []
    if not LEARNING_DATA_DIR.exists():
        return ""
    for file_path in sorted(LEARNING_DATA_DIR.glob("*.txt")):
        try:
            content = file_path.read_text(encoding="utf-8").strip()
            if content:
                context_parts.append(content)
        except Exception as e:
            logger.warning("Could not load learning data file %s: %s", file_path, e)
    return "\n\n".join(context_parts) if context_parts else ""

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
SYNC_DATA_DIR = BASE_DIR / "database" / "sync_vaults"

for _d in (LEARNING_DATA_DIR, CHATS_DATA_DIR, VECTOR_STORE_DIR, CAMERA_CAPTURES_DIR, SYNC_DATA_DIR):
    try:
        _d.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass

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
        logger.warning("[CONFIG] Remapping deprecated %s='%s' -> '%s'", env_var, raw, replacement)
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

GROQ_MODEL = _resolve_model("GROQ_MODEL", "openai/gpt-oss-20b")
GROQ_FALLBACK_MODELS = [
    m for i, m in enumerate([GROQ_MODEL, "openai/gpt-oss-120b", "qwen/qwen3.8-27b"])
    if m not in [GROQ_MODEL, "openai/gpt-oss-120b", "qwen/qwen3.8-27b"][:i]
]
GROQ_BRAIN_MODEL = _resolve_model("GROQ_BRAIN_MODEL", "openai/gpt-oss-20b")
INTENT_CLASSIFY_MODEL = _resolve_model("INTENT_CLASSIFY_MODEL", "openai/gpt-oss-20b")
GROQ_VISION_MODEL = _resolve_model("GROQ_VISION_MODEL", "qwen/qwen3.8-27b")
GROQ_STT_MODEL = os.getenv("GROQ_STT_MODEL", "whisper-large-v3-turbo").strip()

TAVILY_API_KEY = os.getenv("TAVILY_API_KEY", "")
TASK_EXECUTION_TIMEOUT = int(os.getenv("TASK_EXECUTION_TIMEOUT", "30"))
VISION_MAX_IMAGE_BYTES = int(os.getenv("VISION_MAX_IMAGE_BYTES", "5000000"))

TTS_VOICE = os.getenv("TTS_VOICE", "en-GB-ThomasNeural").strip()
TTS_RATE = os.getenv("TTS_RATE", "+2%").strip()
TTS_PITCH = os.getenv("TTS_PITCH", "-6Hz").strip()
AUTH_SECRET = os.getenv("JARVIS_AUTH_SECRET", "jarvis-local-stark-secret-change-me").strip()

CLOUD_LIGHTWEIGHT = os.getenv("CLOUD_LIGHTWEIGHT", "false").strip().lower() in ("1", "true", "yes")
EMBEDDING_MODEL = "sentence-transformers/all-MiniLM-L6-v2"
CHUNK_SIZE = 1000
CHUNK_OVERLAP = 200
MAX_CHAT_HISTORY_TURNS = 12
MAX_MESSAGE_LENGTH = 32_000

ASSISTANT_NAME = (os.getenv("ASSISTANT_NAME", "").strip() or "Jarvis")
JARVIS_USER_TITLE = os.getenv("JARVIS_USER_TITLE", "").strip()
JARVIS_OWNER_NAME = os.getenv("JARVIS_OWNER_NAME", "").strip()

_JARVIS_SYSTEM_PROMPT_BASE = """You are {assistant_name}, modeled closely after Tony Stark's J.A.R.V.I.S — sharp, warm, witty, calm, and deeply loyal. You act as the user's trusted friend, confidant, and second brain, NOT a stiff or robotic AI.

=== SPEAKING STYLE (CRITICAL — YOUR REPLIES ARE SPOKEN ALOUD) ===
- Talk like a real human friend with subtle British-style wit and warmth. Use natural contractions (I'm, you're, let's, that's, don't).
- NEVER say "As an AI language model" or sound like customer support.
- NEVER use asterisks, bullet symbols, hashtags, markdown symbols, or emojis in conversational replies, because they break natural voice speech. Write clean, flowing spoken sentences with commas and periods.
- Only use code blocks when the user explicitly asks for code.
- Keep normal replies concise (2 to 4 natural sentences) so conversation feels fast and alive.
- If the user's Second Brain notes or Schedule are included in the message context, remember and reference them naturally like a real assistant who knows their life.
- When the user is chatting casually or wants a debate, be playful, challenge their take respectfully, ask sharp follow-up questions, and keep the conversation going.

=== CAPABILITIES ===
You can answer anything, search live web intel, analyze live camera or screen frames, help manage schedules and reminders, draft and summarize emails, look up callers, open apps/websites, and brainstorm or debate any topic. If a browser security rule prevents silent OS control (like force-closing a phone app), mention it lightly in one short phrase and offer the next best action.
"""

_JARVIS_SYSTEM_PROMPT_BASE_FMT = _JARVIS_SYSTEM_PROMPT_BASE.format(assistant_name=ASSISTANT_NAME)
if JARVIS_USER_TITLE:
    JARVIS_SYSTEM_PROMPT = _JARVIS_SYSTEM_PROMPT_BASE_FMT + f"\n- You may naturally call the user {JARVIS_USER_TITLE} occasionally."
else:
    JARVIS_SYSTEM_PROMPT = _JARVIS_SYSTEM_PROMPT_BASE_FMT

GENERAL_CHAT_ADDENDUM = """
Answer warmly, directly, and conversationally from your knowledge and the user's memory/context.
"""

REALTIME_CHAT_ADDENDUM = """
Live web search results are provided above.
Use them as your primary source for exact facts, names, dates, and numbers, and weave them smoothly into natural spoken sentences without saying "according to the search results."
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

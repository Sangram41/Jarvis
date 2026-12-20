from pydantic import BaseModel, Field
from typing import Any, Dict, List, Optional


class ChatMessage(BaseModel):
    role: str
    content: str


class ChatRequest(BaseModel):
    message: str = Field(..., min_length=1, max_length=32_000)
    session_id: Optional[str] = None
    tts: bool = False
    tts_engine: str = "auto"  # "auto" | "edge" | "browser"
    imgbase64: Optional[str] = None
    history: Optional[List[ChatMessage]] = None
    memory_context: Optional[str] = None
    voice: Optional[str] = None
    rate: Optional[str] = None
    pitch: Optional[str] = None
    local_only: bool = True
    debate_mode: bool = False


class ChatResponse(BaseModel):
    response: str
    session_id: str


class ChatHistory(BaseModel):
    session_id: str
    messages: List[ChatMessage]


class TTSSpeakRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=2500)
    voice: Optional[str] = None
    rate: Optional[str] = None
    pitch: Optional[str] = None
    tts_engine: str = "auto"


class TTSTestRequest(BaseModel):
    text: str = Field(default="All systems online, sir. J.A.R.V.I.S is ready whenever you are.", max_length=500)
    voice: Optional[str] = None
    rate: Optional[str] = None
    pitch: Optional[str] = None
    tts_engine: str = "auto"


class MailSummaryRequest(BaseModel):
    limit: int = Field(default=10, ge=1, le=20)
    unread_only: bool = False
    tts: bool = True
    tts_engine: str = "auto"
    voice: Optional[str] = None
    rate: Optional[str] = None
    pitch: Optional[str] = None


class MailDraftRequest(BaseModel):
    to: str = ""
    instruction: str = Field(..., min_length=2, max_length=2000)


class CallerLookupRequest(BaseModel):
    query: str = Field(..., min_length=2, max_length=200)
    tts: bool = True
    tts_engine: str = "auto"
    voice: Optional[str] = None
    rate: Optional[str] = None
    pitch: Optional[str] = None


class IntelCardRequest(BaseModel):
    query: str = Field(..., min_length=2, max_length=300)


class AuthRequest(BaseModel):
    username: str = Field(..., min_length=3, max_length=40)
    password: str = Field(..., min_length=6, max_length=128)


class SyncPushRequest(BaseModel):
    vault: Dict[str, Any]


class SecurityScanRequest(BaseModel):
    content: str = Field(..., min_length=3, max_length=2000)

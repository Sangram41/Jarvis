from pydantic import BaseModel, Field
from typing import List, Optional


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
    voice: Optional[str] = None
    rate: Optional[str] = None
    pitch: Optional[str] = None
    local_only: bool = True


class ChatResponse(BaseModel):
    response: str
    session_id: str


class ChatHistory(BaseModel):
    session_id: str
    messages: List[ChatMessage]


class TTSTestRequest(BaseModel):
    text: str = Field(default="All systems online. J.A.R.V.I.S tactical interface ready.", max_length=500)
    voice: Optional[str] = None
    rate: Optional[str] = None
    pitch: Optional[str] = None
    tts_engine: str = "auto"

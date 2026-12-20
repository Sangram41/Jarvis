import base64
import json
import logging
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Union

from config import CHATS_DATA_DIR, CAMERA_CAPTURES_DIR, MAX_CHAT_HISTORY_TURNS, GROQ_API_KEYS
from app.models import ChatMessage
from app.services.groq_service import GroqService
from app.services.realtime_service import RealtimeGroqService
from app.services.decision_types import (
    CATEGORY_GENERAL,
    CATEGORY_REALTIME,
    CATEGORY_CAMERA,
    CATEGORY_TASK,
    CATEGORY_MIXED,
    HEAVY_INTENTS,
)
from app.services.task_executor import TaskExecutor, TaskResponse
from app.services.task_manager import TaskManager
from app.services.vision_service import VisionService
from app.utils.key_rotation import get_next_key_pair

CAMERA_BYPASS_TOKEN = "TTCAMTOKENTT"
logger = logging.getLogger("J.A.R.V.I.S")
SAVE_EVERY_N_CHUNKS = 8


def _save_camera_image(img_base64: str, session_id: str, local_only: bool = True) -> Optional[Path]:
    if local_only or not img_base64 or not CAMERA_CAPTURES_DIR:
        return None
    raw = img_base64.split(",", 1)[-1] if "," in img_base64 else img_base64
    try:
        data = base64.b64decode(raw)
        ts = time.strftime("%Y%m%d_%H%M%S", time.localtime())
        safe_id = (session_id or "").replace("/", "_")[:16] or "unknown"
        path = CAMERA_CAPTURES_DIR / f"cam_{safe_id}_{ts}.jpg"
        path.write_bytes(data)
        return path
    except Exception as e:
        logger.warning("[VISION] Failed to save camera image: %s", e)
        return None


class ChatService:

    def __init__(
        self,
        groq_service: GroqService,
        realtime_service: Optional[RealtimeGroqService] = None,
        brain_service=None,
        task_executor: Optional[TaskExecutor] = None,
        vision_service: Optional[VisionService] = None,
        task_manager: Optional[TaskManager] = None,
    ):
        self.groq_service = groq_service
        self.realtime_service = realtime_service
        self.brain_service = brain_service
        self.task_executor = task_executor
        self.vision_service = vision_service
        self.task_manager = task_manager
        self.sessions: Dict[str, List[ChatMessage]] = {}
        self._save_lock = threading.Lock()

    def load_session_from_disk(self, session_id: str) -> bool:
        safe_session_id = session_id.replace("-", "").replace(" ", "_")
        filepath = CHATS_DATA_DIR / f"chat_{safe_session_id}.json"
        if not filepath.exists():
            return False
        try:
            chat_dict = json.loads(filepath.read_text(encoding="utf-8"))
            messages = []
            for msg in chat_dict.get("messages", []):
                if not isinstance(msg, dict):
                    continue
                role = msg.get("role") if msg.get("role") in ("user", "assistant") else "user"
                content = msg.get("content")
                content = content if isinstance(content, str) else str(content or "")
                messages.append(ChatMessage(role=role, content=content))
            self.sessions[session_id] = messages
            return True
        except Exception as e:
            logger.warning("Failed to load session %s: %s", session_id, e)
            return False

    def validate_session_id(self, session_id: str) -> bool:
        if not session_id or not session_id.strip():
            return False
        if "\0" in session_id or ".." in session_id or "/" in session_id or "\\" in session_id:
            return False
        return len(session_id) <= 255

    def get_or_create_session(self, session_id: Optional[str] = None, local_only: bool = True) -> str:
        if not session_id:
            new_id = str(uuid.uuid4())
            self.sessions[new_id] = []
            return new_id
        if not self.validate_session_id(session_id):
            raise ValueError(f"Invalid session_id format: {session_id}")
        if session_id in self.sessions:
            return session_id
        if not local_only and self.load_session_from_disk(session_id):
            return session_id
        self.sessions[session_id] = []
        return session_id

    def add_message(self, session_id: str, role: str, content: str):
        if session_id not in self.sessions:
            self.sessions[session_id] = []
        self.sessions[session_id].append(ChatMessage(role=role, content=content))

    def get_chat_history(self, session_id: str) -> List[ChatMessage]:
        return self.sessions.get(session_id, [])

    def _pairs_from_messages(self, messages: List[ChatMessage], exclude_last: bool = False) -> List[tuple]:
        history = []
        msgs = messages[:-1] if exclude_last and messages else messages
        i = 0
        while i < len(msgs) - 1:
            u, a = msgs[i], msgs[i + 1]
            if u.role == "user" and a.role == "assistant":
                history.append((str(u.content or ""), str(a.content or "")))
                i += 2
            else:
                i += 1
        return history[-MAX_CHAT_HISTORY_TURNS:]

    def format_history_for_llm(
        self,
        session_id: str,
        exclude_last: bool = False,
        client_history: Optional[List[ChatMessage]] = None,
    ) -> List[tuple]:
        if client_history:
            return self._pairs_from_messages(client_history, exclude_last=False)
        return self._pairs_from_messages(self.get_chat_history(session_id), exclude_last=exclude_last)

    def _maybe_save(self, session_id: str, local_only: bool):
        if local_only:
            # Keep server memory lean in device-only privacy mode
            if session_id in self.sessions and len(self.sessions[session_id]) > MAX_CHAT_HISTORY_TURNS * 2:
                self.sessions[session_id] = self.sessions[session_id][-MAX_CHAT_HISTORY_TURNS * 2:]
            return
        self.save_chat_session(session_id)

    def process_message(
        self,
        session_id: str,
        user_message: str,
        client_history: Optional[List[ChatMessage]] = None,
        local_only: bool = True,
        groq_key: Optional[str] = None,
    ) -> str:
        self.add_message(session_id, "user", user_message)
        chat_history = self.format_history_for_llm(session_id, exclude_last=True, client_history=client_history)
        _, chat_idx = get_next_key_pair(len(GROQ_API_KEYS), need_brain=False)
        response = self.groq_service.get_response(
            question=user_message,
            chat_history=chat_history,
            key_start_index=chat_idx,
            api_key_override=groq_key,
        )
        self.add_message(session_id, "assistant", response)
        self._maybe_save(session_id, local_only)
        return response

    def process_realtime_message(
        self,
        session_id: str,
        user_message: str,
        client_history: Optional[List[ChatMessage]] = None,
        local_only: bool = True,
        groq_key: Optional[str] = None,
        tavily_key: Optional[str] = None,
    ) -> str:
        if not self.realtime_service:
            raise ValueError("Realtime service is not initialized.")
        self.add_message(session_id, "user", user_message)
        chat_history = self.format_history_for_llm(session_id, exclude_last=True, client_history=client_history)
        _, chat_idx = get_next_key_pair(len(GROQ_API_KEYS), need_brain=False)
        response = self.realtime_service.get_response(
            question=user_message,
            chat_history=chat_history,
            key_start_index=chat_idx,
            api_key_override=groq_key,
            tavily_key_override=tavily_key,
        )
        self.add_message(session_id, "assistant", response)
        self._maybe_save(session_id, local_only)
        return response

    def process_message_stream(
        self,
        session_id: str,
        user_message: str,
        client_history: Optional[List[ChatMessage]] = None,
        local_only: bool = True,
        groq_key: Optional[str] = None,
    ) -> Iterator[Union[str, Dict[str, Any]]]:
        self.add_message(session_id, "user", user_message)
        self.add_message(session_id, "assistant", "")
        chat_history = self.format_history_for_llm(session_id, exclude_last=True, client_history=client_history)
        yield {"_activity": {"event": "query_detected", "message": user_message}}
        yield {"_activity": {"event": "routing", "route": "general"}}
        yield {"_activity": {"event": "streaming_started", "route": "general"}}
        _, chat_idx = get_next_key_pair(len(GROQ_API_KEYS), need_brain=False)
        chunk_count = 0
        t0 = time.perf_counter()
        try:
            for chunk in self.groq_service.stream_response(
                question=user_message,
                chat_history=chat_history,
                key_start_index=chat_idx,
                api_key_override=groq_key,
            ):
                if isinstance(chunk, dict):
                    yield chunk
                    continue
                if chunk_count == 0:
                    yield {"_activity": {"event": "first_chunk", "route": "general", "elapsed_ms": int((time.perf_counter() - t0) * 1000)}}
                self.sessions[session_id][-1].content += chunk
                chunk_count += 1
                yield chunk
        finally:
            self._maybe_save(session_id, local_only)

    def process_realtime_message_stream(
        self,
        session_id: str,
        user_message: str,
        client_history: Optional[List[ChatMessage]] = None,
        local_only: bool = True,
        groq_key: Optional[str] = None,
        tavily_key: Optional[str] = None,
    ) -> Iterator[Union[str, Dict[str, Any]]]:
        if not self.realtime_service:
            raise ValueError("Realtime service is not initialized.")
        self.add_message(session_id, "user", user_message)
        self.add_message(session_id, "assistant", "")
        chat_history = self.format_history_for_llm(session_id, exclude_last=True, client_history=client_history)
        yield {"_activity": {"event": "query_detected", "message": user_message}}
        yield {"_activity": {"event": "routing", "route": "realtime"}}
        yield {"_activity": {"event": "streaming_started", "route": "realtime"}}
        _, chat_idx = get_next_key_pair(len(GROQ_API_KEYS), need_brain=False)
        chunk_count = 0
        t0 = time.perf_counter()
        try:
            for chunk in self.realtime_service.stream_response(
                question=user_message,
                chat_history=chat_history,
                key_start_index=chat_idx,
                api_key_override=groq_key,
                tavily_key_override=tavily_key,
            ):
                if isinstance(chunk, dict):
                    yield chunk
                    continue
                if chunk_count == 0:
                    yield {"_activity": {"event": "first_chunk", "route": "realtime", "elapsed_ms": int((time.perf_counter() - t0) * 1000)}}
                self.sessions[session_id][-1].content += chunk
                chunk_count += 1
                yield chunk
        finally:
            self._maybe_save(session_id, local_only)

    def process_jarvis_message_stream(
        self,
        session_id: str,
        user_message: str,
        imgbase64: Optional[str] = None,
        client_history: Optional[List[ChatMessage]] = None,
        local_only: bool = True,
        groq_key: Optional[str] = None,
        tavily_key: Optional[str] = None,
    ) -> Iterator[Union[str, Dict[str, Any]]]:
        self.add_message(session_id, "user", user_message)
        self.add_message(session_id, "assistant", "")
        chat_history = self.format_history_for_llm(session_id, exclude_last=True, client_history=client_history)
        yield {"_activity": {"event": "query_detected", "message": user_message.replace(CAMERA_BYPASS_TOKEN, "").strip()}}

        # 1. Direct attached image (Camera / Screen Capture)
        if imgbase64 and CAMERA_BYPASS_TOKEN in (user_message or ""):
            yield {"_activity": {"event": "decision", "query_type": "camera", "reasoning": "Visual frame attached", "elapsed_ms": 0}}
            yield {"_activity": {"event": "routing", "route": "vision"}}
            yield {"_activity": {"event": "vision_analyzing", "message": "Analyzing visual feed..."}}
            prompt = (user_message or "").replace(CAMERA_BYPASS_TOKEN, "").strip() or "What do you see in this image?"
            self.sessions[session_id][-2].content = prompt
            _save_camera_image(imgbase64, session_id, local_only=local_only)
            text = (
                self.vision_service.describe_image(imgbase64, prompt, api_key_override=groq_key)
                if self.vision_service
                else "Vision service unavailable."
            )
            self.sessions[session_id][-1].content = text
            yield text
            self._maybe_save(session_id, local_only)
            return

        # 2. Primary Brain Classification
        brain_idx, chat_idx = get_next_key_pair(len(GROQ_API_KEYS), need_brain=bool(self.brain_service))
        category, primary_method, primary_ms = CATEGORY_GENERAL, "default", 0
        if self.brain_service:
            category, primary_method, primary_ms = self.brain_service.classify_primary(
                user_message, chat_history, key_index=brain_idx if brain_idx is not None else 0
            )
        yield {"_activity": {"event": "decision", "query_type": category, "reasoning": primary_method.capitalize(), "elapsed_ms": primary_ms}}

        # 3. Camera Route
        if category == CATEGORY_CAMERA:
            yield {"_activity": {"event": "routing", "route": "camera"}}
            if imgbase64:
                yield {"_activity": {"event": "vision_analyzing", "message": "Analyzing visual feed..."}}
                _save_camera_image(imgbase64, session_id, local_only=local_only)
                text = (
                    self.vision_service.describe_image(imgbase64, user_message, api_key_override=groq_key)
                    if self.vision_service
                    else "Vision service unavailable."
                )
            else:
                text = "Opening optical sensors. Capturing frame now."
                yield {
                    "_actions": {
                        "wopens": [], "plays": [], "images": [], "contents": [],
                        "googlesearches": [], "youtubesearches": [],
                        "cam": {"action": "open_and_capture", "resend_message": user_message},
                    }
                }
                yield {"_activity": {"event": "actions_emitted", "message": "camera (auto-capture)"}}
            self.sessions[session_id][-1].content = text
            yield text
            self._maybe_save(session_id, local_only)
            return

        # 4. Task & Mixed Routes
        if category in (CATEGORY_TASK, CATEGORY_MIXED):
            yield {"_activity": {"event": "routing", "route": "task" if category == CATEGORY_TASK else "mixed"}}
            task_types = []
            if self.brain_service:
                task_types, _, _ = self.brain_service.classify_task(
                    user_message, chat_history, key_index=brain_idx if brain_idx is not None else 0
                )
            task_name = ", ".join(task_types[:3]) if task_types else "task"
            yield {"_activity": {"event": "intent_classified", "intent": task_name}}

            intents = self.brain_service.extract_task_payloads(user_message, task_types, chat_history) if self.brain_service else []
            instant_intents = [(t, p) for t, p in intents if t not in HEAVY_INTENTS]
            heavy_intents = [(t, p) for t, p in intents if t in HEAVY_INTENTS]

            instant_response = TaskResponse()
            if self.task_executor and instant_intents:
                yield {"_activity": {"event": "tasks_executing", "message": "Running instant tasks..."}}
                instant_response = self.task_executor.execute(instant_intents, chat_history)
                yield {"_activity": {"event": "tasks_completed", "message": "Instant tasks completed"}}

            if (
                instant_response.wopens or instant_response.plays
                or instant_response.googlesearches or instant_response.youtubesearches
                or instant_response.cam
            ):
                yield {
                    "_actions": {
                        "wopens": instant_response.wopens,
                        "plays": instant_response.plays,
                        "images": [],
                        "contents": [],
                        "googlesearches": instant_response.googlesearches,
                        "youtubesearches": instant_response.youtubesearches,
                        "cam": instant_response.cam,
                    }
                }
                yield {"_activity": {"event": "actions_emitted", "message": task_name}}

            bg_task_ids = []
            if self.task_manager and heavy_intents:
                for intent_type, payload in heavy_intents:
                    tid = self.task_manager.submit(intent_type, payload, chat_history)
                    bg_task_ids.append({
                        "task_id": tid,
                        "type": intent_type,
                        "label": payload.get("prompt", payload.get("message", ""))[:100],
                    })
                yield {"_activity": {"event": "background_dispatched", "message": f"{len(bg_task_ids)} background task(s) queued"}}

            if category == CATEGORY_MIXED:
                yield {"_activity": {"event": "streaming_started", "route": "mixed"}}
                stream_svc = self.realtime_service if self.realtime_service else self.groq_service
                chunk_count = 0
                t0 = time.perf_counter()
                try:
                    kwargs = {"question": user_message, "chat_history": chat_history, "key_start_index": chat_idx, "api_key_override": groq_key}
                    if stream_svc is self.realtime_service:
                        kwargs["tavily_key_override"] = tavily_key
                    for chunk in stream_svc.stream_response(**kwargs):
                        if isinstance(chunk, dict):
                            yield chunk
                            continue
                        if chunk_count == 0:
                            yield {"_activity": {"event": "first_chunk", "route": "mixed", "elapsed_ms": int((time.perf_counter() - t0) * 1000)}}
                        self.sessions[session_id][-1].content += chunk
                        chunk_count += 1
                        yield chunk
                finally:
                    self._maybe_save(session_id, local_only)
                if bg_task_ids:
                    yield {"_background_tasks": bg_task_ids}
                return

            text_parts = []
            if instant_response.text:
                text_parts.append(instant_response.text)
            if bg_task_ids:
                labels = ["image generation" if b["type"] == "generate image" else "content writing" if b["type"] == "content" else b["type"] for b in bg_task_ids]
                text_parts.append(f"Dispatched {', '.join(labels)} in the background. I'll notify you as soon as it's ready.")
            text = " ".join(text_parts) if text_parts else "Done."
            self.sessions[session_id][-1].content = text
            yield text
            if bg_task_ids:
                yield {"_background_tasks": bg_task_ids}
            self._maybe_save(session_id, local_only)
            return

        # 5. Realtime or General Stream
        use_realtime = category == CATEGORY_REALTIME and self.realtime_service is not None
        route_name = "realtime" if use_realtime else "general"
        yield {"_activity": {"event": "routing", "route": route_name}}
        yield {"_activity": {"event": "streaming_started", "route": route_name}}
        stream_svc = self.realtime_service if use_realtime else self.groq_service
        chunk_count = 0
        t0 = time.perf_counter()
        try:
            kwargs = {"question": user_message, "chat_history": chat_history, "key_start_index": chat_idx, "api_key_override": groq_key}
            if use_realtime:
                kwargs["tavily_key_override"] = tavily_key
            for chunk in stream_svc.stream_response(**kwargs):
                if isinstance(chunk, dict):
                    yield chunk
                    continue
                if chunk_count == 0:
                    yield {"_activity": {"event": "first_chunk", "route": route_name, "elapsed_ms": int((time.perf_counter() - t0) * 1000)}}
                self.sessions[session_id][-1].content += chunk
                chunk_count += 1
                yield chunk
        finally:
            self._maybe_save(session_id, local_only)

    def save_chat_session(self, session_id: str, log_timing: bool = False):
        if session_id not in self.sessions or not self.sessions[session_id]:
            return
        safe_session_id = session_id.replace("-", "").replace(" ", "_")
        filepath = CHATS_DATA_DIR / f"chat_{safe_session_id}.json"
        chat_dict = {
            "session_id": session_id,
            "messages": [{"role": m.role, "content": m.content} for m in self.sessions[session_id]],
        }
        try:
            with self._save_lock:
                filepath.write_text(json.dumps(chat_dict, indent=2, ensure_ascii=False), encoding="utf-8")
        except Exception as e:
            logger.error("Failed to save session %s: %s", session_id, e)

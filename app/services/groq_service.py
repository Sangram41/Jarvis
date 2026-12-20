from typing import Iterator, List, Optional, Dict, Any, Union
from langchain_groq import ChatGroq
from langchain_core.prompts import ChatPromptTemplate, MessagesPlaceholder
from langchain_core.messages import HumanMessage, AIMessage
import logging

from config import GROQ_API_KEYS, GROQ_MODEL, JARVIS_SYSTEM_PROMPT, GENERAL_CHAT_ADDENDUM
from app.services.vector_store import VectorStoreService
from app.utils.time_info import get_time_information

logger = logging.getLogger("J.A.R.V.I.S")


def escape_curly_braces(text: str) -> str:
    if not text:
        return text
    return text.replace("{", "{{").replace("}", "}}")


def _is_rate_limit_error(exc: BaseException) -> bool:
    msg = str(exc).lower()
    return "429" in str(exc) or "rate limit" in msg or "tokens per day" in msg


def _mask_api_key(key: str) -> str:
    if not key or len(key) <= 12:
        return "***masked***"
    return f"{key[:8]}...{key[-4:]}"


class GroqService:
    _shared_key_index = 0

    def __init__(self, vector_store_service: VectorStoreService):
        self.vector_store_service = vector_store_service
        self.llms = [
            ChatGroq(groq_api_key=key, model_name=GROQ_MODEL, temperature=0.7)
            for key in GROQ_API_KEYS
        ]
        if self.llms:
            logger.info("Initialized GroqService with %d API key(s)", len(self.llms))
        else:
            logger.warning("GroqService started without server keys (waiting for BYOK header X-Groq-Key).")

    def _get_candidate_llms(
        self,
        key_start_index: Optional[int] = None,
        api_key_override: Optional[str] = None,
    ) -> List[ChatGroq]:
        if api_key_override and api_key_override.strip():
            return [ChatGroq(groq_api_key=api_key_override.strip(), model_name=GROQ_MODEL, temperature=0.7)]
        if not self.llms:
            raise ValueError(
                "No Groq API key found. Add GROQ_API_KEY in server .env OR open Vault > BYOK Keys in the HUD and paste your free Groq key."
            )
        n = len(self.llms)
        if key_start_index is None:
            start_i = GroqService._shared_key_index % n
            GroqService._shared_key_index += 1
        else:
            start_i = key_start_index % n
        return [self.llms[(start_i + j) % n] for j in range(n)]

    def _build_prompt_and_messages(
        self,
        question: str,
        chat_history: Optional[List[tuple]] = None,
        extra_system: str = "",
    ):
        context = ""
        try:
            retriever = self.vector_store_service.get_retriever(k=6)
            docs = retriever.invoke(question)
            context = "\n".join([d.page_content for d in docs]) if docs else ""
        except Exception as e:
            logger.warning("Vector retrieval skipped: %s", e)

        time_info = get_time_information()
        system_message = (
            JARVIS_SYSTEM_PROMPT
            + "\n" + GENERAL_CHAT_ADDENDUM
            + f"\n\nCurrent time and date:\n{time_info}"
        )
        if extra_system:
            system_message += f"\n\n{escape_curly_braces(extra_system)}"
        if context:
            system_message += f"\n\nRelevant local context:\n{escape_curly_braces(context)}"

        prompt = ChatPromptTemplate.from_messages([
            ("system", system_message),
            MessagesPlaceholder(variable_name="history"),
            ("human", "{question}"),
        ])
        messages = []
        if chat_history:
            for human_msg, ai_msg in chat_history:
                messages.append(HumanMessage(content=human_msg))
                messages.append(AIMessage(content=ai_msg))
        return prompt, messages

    def _invoke_llm(
        self,
        prompt: ChatPromptTemplate,
        messages: list,
        question: str,
        key_start_index: Optional[int] = None,
        api_key_override: Optional[str] = None,
    ) -> str:
        candidates = self._get_candidate_llms(key_start_index, api_key_override)
        last_exc = None
        for llm in candidates:
            try:
                chain = prompt | llm
                response = chain.invoke({"history": messages, "question": question})
                return response.content
            except Exception as e:
                last_exc = e
                logger.warning("Groq call failed (%s): %s", "rate-limit" if _is_rate_limit_error(e) else "error", str(e)[:120])
        raise Exception(f"Error getting response from Groq: {last_exc}") from last_exc

    def get_response(
        self,
        question: str,
        chat_history: Optional[List[tuple]] = None,
        key_start_index: Optional[int] = None,
        api_key_override: Optional[str] = None,
    ) -> str:
        prompt, messages = self._build_prompt_and_messages(question, chat_history)
        return self._invoke_llm(prompt, messages, question, key_start_index, api_key_override)

    def stream_response(
        self,
        question: str,
        chat_history: Optional[List[tuple]] = None,
        key_start_index: Optional[int] = None,
        api_key_override: Optional[str] = None,
    ) -> Iterator[Union[str, Dict[str, Any]]]:
        prompt, messages = self._build_prompt_and_messages(question, chat_history)
        candidates = self._get_candidate_llms(key_start_index, api_key_override)
        last_exc = None
        for llm in candidates:
            yielded_any = False
            try:
                chain = prompt | llm
                for chunk in chain.stream({"history": messages, "question": question}):
                    content = getattr(chunk, "content", "") or ""
                    if content:
                        yielded_any = True
                        yield content
                return
            except Exception as e:
                last_exc = e
                logger.warning("Groq stream failed: %s", str(e)[:120])
                if yielded_any:
                    raise
        raise Exception(f"Error streaming from Groq: {last_exc}") from last_exc

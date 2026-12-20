from typing import Iterator, List, Optional, Dict, Any, Union
from langchain_groq import ChatGroq
from langchain_core.prompts import ChatPromptTemplate, MessagesPlaceholder
from langchain_core.messages import HumanMessage, AIMessage
import logging

from config import (
    GROQ_API_KEYS,
    GROQ_MODEL,
    GROQ_FALLBACK_MODELS,
    JARVIS_SYSTEM_PROMPT,
    GENERAL_CHAT_ADDENDUM,
)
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


def _is_model_unavailable_error(exc: BaseException) -> bool:
    msg = str(exc).lower()
    return (
        "model_not_found" in msg
        or "does not exist" in msg
        or "decommissioned" in msg
        or "404" in msg
    )


def make_chat_groq(
    api_key: str,
    model_name: str,
    temperature: float = 0.7,
    max_tokens: Optional[int] = None,
    request_timeout: Optional[int] = 30,
) -> ChatGroq:
    """Create ChatGroq tuned for Groq's GPT-OSS & Qwen 3.8 reasoning models, with safe fallback for older SDKs."""
    kwargs: Dict[str, Any] = {
        "groq_api_key": api_key,
        "model_name": model_name,
        "temperature": temperature,
    }
    if max_tokens is not None:
        kwargs["max_tokens"] = max_tokens
    if request_timeout is not None:
        kwargs["request_timeout"] = request_timeout

    if model_name.startswith("openai/gpt-oss"):
        extras = {"reasoning_effort": "low", "reasoning_format": "hidden"}
    elif model_name.startswith("qwen/qwen3.8"):
        extras = {"reasoning_effort": "none", "reasoning_format": "hidden"}
    else:
        extras = {}

    if extras:
        try:
            return ChatGroq(**kwargs, **extras)
        except Exception:
            try:
                return ChatGroq(**kwargs, model_kwargs=extras)
            except Exception:
                pass
    return ChatGroq(**kwargs)


class GroqService:
    _shared_key_index = 0

    def __init__(self, vector_store_service: VectorStoreService):
        self.vector_store_service = vector_store_service
        self.api_keys = list(GROQ_API_KEYS)
        self.models = list(GROQ_FALLBACK_MODELS) if GROQ_FALLBACK_MODELS else [GROQ_MODEL]
        self.llms = [make_chat_groq(key, self.models[0], temperature=0.7) for key in self.api_keys]
        if self.llms:
            logger.info("Initialized GroqService with %d key(s) | primary model: %s | fallbacks: %s",
                        len(self.llms), self.models[0], self.models[1:])
        else:
            logger.warning("GroqService started without server keys (waiting for BYOK header X-Groq-Key).")

    def _get_candidate_specs(
        self,
        key_start_index: Optional[int] = None,
        api_key_override: Optional[str] = None,
    ) -> List[tuple]:
        """Return ordered (model_name, ChatGroq) pairs: tries keys for primary model, then fallback models."""
        if api_key_override and api_key_override.strip():
            key = api_key_override.strip()
            return [(m, make_chat_groq(key, m, temperature=0.7)) for m in self.models]
        if not self.api_keys:
            raise ValueError(
                "No Groq API key found. Add GROQ_API_KEY in server env OR open VAULT / SYS > BYOK Keys and paste your free Groq key."
            )
        n = len(self.api_keys)
        if key_start_index is None:
            start_i = GroqService._shared_key_index % n
            GroqService._shared_key_index += 1
        else:
            start_i = key_start_index % n

        specs = []
        for m_idx, model in enumerate(self.models):
            for j in range(n):
                k_idx = (start_i + j) % n
                if m_idx == 0:
                    specs.append((model, self.llms[k_idx]))
                else:
                    specs.append((model, make_chat_groq(self.api_keys[k_idx], model, temperature=0.7)))
        return specs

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
        candidates = self._get_candidate_specs(key_start_index, api_key_override)
        last_exc = None
        for model_name, llm in candidates:
            try:
                chain = prompt | llm
                response = chain.invoke({"history": messages, "question": question})
                return response.content
            except Exception as e:
                last_exc = e
                kind = "model-unavailable" if _is_model_unavailable_error(e) else ("rate-limit" if _is_rate_limit_error(e) else "error")
                logger.warning("Groq invoke failed [%s | %s]: %s", model_name, kind, str(e)[:140])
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
        candidates = self._get_candidate_specs(key_start_index, api_key_override)
        last_exc = None
        for model_name, llm in candidates:
            yielded_any = False
            try:
                chain = prompt | llm
                for chunk in chain.stream({"history": messages, "question": question}):
                    content = getattr(chunk, "content", "") or ""
                    if content:
                        yielded_any = True
                        yield content
                if yielded_any:
                    return
                logger.warning("Groq stream [%s] returned empty content — trying next fallback.", model_name)
            except Exception as e:
                last_exc = e
                kind = "model-unavailable" if _is_model_unavailable_error(e) else ("rate-limit" if _is_rate_limit_error(e) else "error")
                logger.warning("Groq stream failed [%s | %s]: %s", model_name, kind, str(e)[:140])
                if yielded_any:
                    raise
        raise Exception(f"Error streaming from Groq: {last_exc}") from last_exc

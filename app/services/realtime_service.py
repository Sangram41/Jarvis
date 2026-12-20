from typing import Iterator, List, Optional, Dict, Any, Union, Tuple
from tavily import TavilyClient
import logging
import os

from app.services.groq_service import GroqService, escape_curly_braces
from app.services.vector_store import VectorStoreService
from app.utils.time_info import get_time_information
from app.utils.retry import with_retry
from config import JARVIS_SYSTEM_PROMPT, REALTIME_CHAT_ADDENDUM
from langchain_core.prompts import ChatPromptTemplate, MessagesPlaceholder
from langchain_core.messages import HumanMessage, AIMessage

logger = logging.getLogger("J.A.R.V.I.S")


class RealtimeGroqService(GroqService):

    def __init__(self, vector_store_service: VectorStoreService):
        super().__init__(vector_store_service)
        tavily_api_key = os.getenv("TAVILY_API_KEY", "").strip()
        if tavily_api_key:
            self.tavily_client = TavilyClient(api_key=tavily_api_key)
            logger.info("Tavily search client initialized successfully")
        else:
            self.tavily_client = None
            logger.warning("TAVILY_API_KEY not set (can be provided per-device via BYOK X-Tavily-Key).")

    def _get_tavily_client(self, tavily_key_override: Optional[str] = None) -> Optional[TavilyClient]:
        if tavily_key_override and tavily_key_override.strip():
            return TavilyClient(api_key=tavily_key_override.strip())
        return self.tavily_client

    def search_tavily_structured(
        self,
        query: str,
        num_results: int = 5,
        tavily_key_override: Optional[str] = None,
    ) -> Tuple[str, Optional[Dict[str, Any]]]:
        client = self._get_tavily_client(tavily_key_override)
        if not client:
            return "", None

        try:
            response = with_retry(
                lambda: client.search(
                    query=query,
                    search_depth="basic",
                    max_results=num_results,
                    include_answer=True,
                    include_raw_content=False,
                ),
                max_retries=2,
                initial_delay=0.6,
            )
            results = response.get("results", []) or []
            answer = response.get("answer", "") or ""
            payload = {
                "query": query,
                "answer": answer,
                "results": [
                    {
                        "title": r.get("title", "Source"),
                        "content": r.get("content", ""),
                        "url": r.get("url", ""),
                        "score": r.get("score"),
                    }
                    for r in results[:num_results]
                ],
            }
            if not results and not answer:
                return "", payload

            formatted = f"Live search results for '{query}':\n[start]\n"
            if answer:
                formatted += f"Summary: {answer}\n\n"
            for r in results[:num_results]:
                formatted += f"Title: {r.get('title', 'No title')}\n"
                formatted += f"Snippet: {r.get('content', '')}\n"
                if r.get("url"):
                    formatted += f"URL: {r['url']}\n"
                formatted += "\n"
            formatted += "[end]"
            return formatted, payload
        except Exception as e:
            logger.error("Tavily search error: %s", e)
            return "", None

    def _build_realtime_prompt(
        self,
        question: str,
        search_text: str,
        chat_history: Optional[List[tuple]] = None,
    ):
        context = ""
        try:
            retriever = self.vector_store_service.get_retriever(k=6)
            docs = retriever.invoke(question)
            context = "\n".join([d.page_content for d in docs]) if docs else ""
        except Exception as e:
            logger.warning("Vector store retrieval failed: %s", e)

        time_info = get_time_information()
        system_message = JARVIS_SYSTEM_PROMPT + f"\n\nCurrent time and date:\n{time_info}"
        if search_text:
            system_message += f"\n\nRecent live search results:\n{escape_curly_braces(search_text)}"
        system_message += "\n" + REALTIME_CHAT_ADDENDUM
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

    def get_response(
        self,
        question: str,
        chat_history: Optional[List[tuple]] = None,
        key_start_index: Optional[int] = None,
        api_key_override: Optional[str] = None,
        tavily_key_override: Optional[str] = None,
    ) -> str:
        search_text, _ = self.search_tavily_structured(question, num_results=5, tavily_key_override=tavily_key_override)
        prompt, messages = self._build_realtime_prompt(question, search_text, chat_history)
        return self._invoke_llm(prompt, messages, question, key_start_index, api_key_override)

    def stream_response(
        self,
        question: str,
        chat_history: Optional[List[tuple]] = None,
        key_start_index: Optional[int] = None,
        api_key_override: Optional[str] = None,
        tavily_key_override: Optional[str] = None,
    ) -> Iterator[Union[str, Dict[str, Any]]]:
        yield {"_activity": {"event": "searching_web", "query": question}}
        search_text, payload = self.search_tavily_structured(question, num_results=5, tavily_key_override=tavily_key_override)
        if payload and (payload.get("results") or payload.get("answer")):
            yield {"_activity": {"event": "search_completed", "message": f"Found {len(payload.get('results', []))} live sources"}}
            yield {"_search_results": payload}
        else:
            yield {"_activity": {"event": "search_completed", "message": "No Tavily key or zero live results — answering from core"}}

        prompt, messages = self._build_realtime_prompt(question, search_text, chat_history)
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
                logger.warning("Realtime stream [%s] returned empty content — trying fallback.", model_name)
            except Exception as e:
                last_exc = e
                logger.warning("Realtime Groq stream failed [%s]: %s", model_name, str(e)[:140])
                if yielded_any:
                    raise
        raise Exception(f"Error streaming realtime response: {last_exc}") from last_exc

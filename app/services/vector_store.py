import json
import logging
import re
from pathlib import Path
from typing import List, Optional
from langchain_core.documents import Document

from config import (
    LEARNING_DATA_DIR,
    CHATS_DATA_DIR,
    VECTOR_STORE_DIR,
    EMBEDDING_MODEL,
    CHUNK_SIZE,
    CHUNK_OVERLAP,
    CLOUD_LIGHTWEIGHT,
)

logger = logging.getLogger("J.A.R.V.I.S")


class _LightweightRetriever:
    """Zero-RAM keyword retriever used when CLOUD_LIGHTWEIGHT=true or FAISS/torch are not installed."""

    def __init__(self, docs: List[Document], k: int = 8):
        self.docs = docs
        self.k = k

    def invoke(self, query: str) -> List[Document]:
        if not self.docs or not query:
            return []
        tokens = set(re.findall(r"[a-z0-9]{2,}", query.lower()))
        if not tokens:
            return self.docs[: self.k]
        scored = []
        for doc in self.docs:
            text_l = doc.page_content.lower()
            hits = sum(1 for t in tokens if t in text_l)
            if hits > 0:
                scored.append((hits, doc))
        scored.sort(key=lambda x: x[0], reverse=True)
        return [d for _, d in scored[: self.k]]


class VectorStoreService:
    """Uses FAISS + HuggingFace locally when available; seamlessly falls back to lightweight mode on free cloud tiers."""

    def __init__(self):
        self.vector_store = None
        self._light_docs: List[Document] = []
        self._use_faiss = False
        self.embeddings = None
        self.text_splitter = None

        if not CLOUD_LIGHTWEIGHT:
            try:
                from langchain_text_splitters import RecursiveCharacterTextSplitter
                from langchain_huggingface import HuggingFaceEmbeddings
                self.embeddings = HuggingFaceEmbeddings(
                    model_name=EMBEDDING_MODEL,
                    model_kwargs={"device": "cpu"},
                )
                self.text_splitter = RecursiveCharacterTextSplitter(
                    chunk_size=CHUNK_SIZE,
                    chunk_overlap=CHUNK_OVERLAP,
                )
                self._use_faiss = True
            except Exception as e:
                logger.info("[VECTOR] Using lightweight memory retriever (FAISS/Torch skipped: %s)", e)
        else:
            logger.info("[VECTOR] CLOUD_LIGHTWEIGHT=true — using low-RAM local retriever")

    def load_learning_data(self) -> List[Document]:
        documents = []
        if not LEARNING_DATA_DIR.exists():
            return documents
        for file_path in sorted(LEARNING_DATA_DIR.glob("*.txt")):
            try:
                content = file_path.read_text(encoding="utf-8").strip()
                if content:
                    documents.append(Document(page_content=content, metadata={"source": file_path.name}))
            except Exception as e:
                logger.warning("Could not load learning data file %s: %s", file_path, e)
        return documents

    def load_chat_history(self) -> List[Document]:
        documents = []
        if not CHATS_DATA_DIR.exists():
            return documents
        for file_path in sorted(CHATS_DATA_DIR.glob("*.json")):
            try:
                chat_data = json.loads(file_path.read_text(encoding="utf-8"))
                messages = chat_data.get("messages", [])
                chat_content = "\n".join([
                    f"User: {m.get('content', '')}" if m.get("role") == "user"
                    else f"Assistant: {m.get('content', '')}"
                    for m in messages
                ])
                if chat_content.strip():
                    documents.append(Document(page_content=chat_content, metadata={"source": f"chat_{file_path.stem}"}))
            except Exception as e:
                logger.warning("Could not load chat history file %s: %s", file_path, e)
        return documents

    def create_vector_store(self):
        all_documents = self.load_learning_data() + self.load_chat_history()
        self._light_docs = all_documents

        if self._use_faiss and self.embeddings and self.text_splitter:
            try:
                from langchain_community.vectorstores import FAISS
                if not all_documents:
                    self.vector_store = FAISS.from_texts(["No data available yet."], self.embeddings)
                else:
                    chunks = self.text_splitter.split_documents(all_documents)
                    self.vector_store = FAISS.from_documents(chunks, self.embeddings)
                self.save_vector_store()
                return self.vector_store
            except Exception as e:
                logger.warning("[VECTOR] FAISS init failed, falling back to lightweight: %s", e)
                self._use_faiss = False
        return None

    def save_vector_store(self):
        if self.vector_store:
            try:
                self.vector_store.save_local(str(VECTOR_STORE_DIR))
            except Exception as e:
                logger.error("Failed to save vector store to disk: %s", e)

    def get_retriever(self, k: int = 8):
        if self._use_faiss and self.vector_store:
            return self.vector_store.as_retriever(search_kwargs={"k": k})
        return _LightweightRetriever(self._light_docs, k=k)

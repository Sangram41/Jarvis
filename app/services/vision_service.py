import base64
import logging
from typing import Optional
from config import VISION_MAX_IMAGE_BYTES, GROQ_API_KEYS, GROQ_VISION_MODEL

logger = logging.getLogger("J.A.R.V.I.S")

VISION_SYSTEM_PROMPT = """You are J.A.R.V.I.S looking through the user's live camera lens. Your answer will be spoken aloud immediately.
RULES:
- Speak naturally like a sharp, helpful friend in 1 to 2 crisp sentences unless asked for more detail.
- Answer the user's exact question directly first.
- If text or code is shown, read or explain it cleanly.
- NEVER use asterisks, bullet points, hashtags, emojis, or markdown symbols. Only plain spoken words with commas and periods."""


class VisionService:

    def __init__(self):
        self._groq_client = None
        if GROQ_API_KEYS:
            try:
                from groq import Groq
                self._groq_client = Groq(api_key=GROQ_API_KEYS[0])
                logger.info("[VISION] Groq vision initialized (%s)", GROQ_VISION_MODEL)
            except Exception as e:
                logger.warning("[VISION] Groq client init failed: %s", e)

    def _get_client(self, api_key_override: Optional[str] = None):
        if api_key_override and api_key_override.strip():
            from groq import Groq
            return Groq(api_key=api_key_override.strip())
        return self._groq_client

    def describe_image(
        self,
        img_base64: str,
        prompt: Optional[str] = None,
        api_key_override: Optional[str] = None,
    ) -> str:
        client = self._get_client(api_key_override)
        if not client:
            return "Vision requires a Groq API key. Add GROQ_API_KEY in .env or in Vault > BYOK Keys."

        if "," in img_base64:
            img_base64 = img_base64.split(",", 1)[-1]
        if not img_base64:
            return "No image data received."

        try:
            raw_len = len(base64.b64decode(img_base64, validate=True))
            if raw_len > VISION_MAX_IMAGE_BYTES:
                return "Image is too large. Please capture a smaller frame."
        except Exception as e:
            logger.warning("[VISION] Invalid base64: %s", e)
            return "Invalid image data. Please try again."

        mime = "image/jpeg"
        try:
            raw = base64.b64decode(img_base64[:64], validate=False)
            if raw[:8] == b"\x89PNG\r\n\x1a\n":
                mime = "image/png"
            elif raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
                mime = "image/webp"
        except Exception:
            pass

        user_question = (prompt or "What do you see in this image? Describe it clearly.").strip()
        data_url = f"data:{mime};base64,{img_base64}"
        messages = [
            {"role": "system", "content": VISION_SYSTEM_PROMPT},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": user_question},
                    {"type": "image_url", "image_url": {"url": data_url}},
                ],
            },
        ]

        try:
            try:
                response = client.chat.completions.create(
                    model=GROQ_VISION_MODEL,
                    messages=messages,
                    max_tokens=600,
                    reasoning_effort="none",
                    reasoning_format="hidden",
                )
            except TypeError:
                response = client.chat.completions.create(
                    model=GROQ_VISION_MODEL,
                    messages=messages,
                    max_tokens=600,
                )
            if response.choices:
                text = (response.choices[0].message.content or "").strip()
                if text:
                    return text
        except Exception as e:
            err_str = str(e).lower()
            if "content_policy" in err_str or "safety" in err_str:
                return "The image couldn't be analyzed due to content guidelines."
            logger.warning("[VISION] Groq vision error: %s", e)
        return "I couldn't analyze that image. Please try again."

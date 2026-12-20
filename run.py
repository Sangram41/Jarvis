import os
import subprocess
import sys
from pathlib import Path
import uvicorn


def _ensure_thinking_audio():
    audio_dir = Path(__file__).parent / "frontend" / "audio"
    if (audio_dir / "starter_1.mp3").exists():
        return
    try:
        result = subprocess.run(
            [sys.executable, "-m", "app.generate_thinking_audio"],
            capture_output=True,
            text=True,
            timeout=30,
            cwd=str(Path(__file__).parent),
        )
        if result.returncode != 0 and result.stderr:
            print(f"[startup] Thinking audio: {result.stderr.strip()}")
    except Exception as e:
        print(f"[startup] Thinking audio skipped: {e}")


def _validate_startup():
    from config import GROQ_API_KEY
    if not GROQ_API_KEY or len(GROQ_API_KEY.strip()) < 10:
        print("[INFO] No server GROQ_API_KEY in .env — BYOK (Bring Your Own Key) mode active from HUD Vault.")


if __name__ == "__main__":
    _validate_startup()
    _ensure_thinking_audio()
    port = int(os.getenv("PORT", "8000"))
    reload_flag = os.getenv("RENDER", "") == "" and os.getenv("CLOUD_LIGHTWEIGHT", "false").lower() != "true"

    try:
        uvicorn.run("app.main:app", host="0.0.0.0", port=port, reload=reload_flag)
    except OSError as e:
        if "address already in use" in str(e).lower() or "10048" in str(e):
            print(f"[ERROR] Port {port} is already in use. Stop the other process or set PORT=8001.")
        else:
            print(f"[ERROR] Server failed to start: {e}")
        sys.exit(1)
    except KeyboardInterrupt:
        print("\n[INFO] Server stopped by user.")

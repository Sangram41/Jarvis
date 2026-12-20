# JARVIS

A voice/text AI assistant (FastAPI + Groq + Tavily).

## Setup
1. Python 3.10 or newer.
2. `pip install -r requirements.txt` (the first start also downloads the embedding model, which can take a few minutes).
3. Create a `.env` file next to `run.py`:
   ```
   GROQ_API_KEY=your_groq_key
   TAVILY_API_KEY=your_tavily_key
   ```
   Optional: `GROQ_API_KEY_2`, `GROQ_MODEL`, `JARVIS_HOST`.
4. `python run.py`, then open http://localhost:8000

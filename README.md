# UstadDiary — Voice-First Pocket Diary for Appliance Technicians

A responsive, voice-first web prototype built for independent appliance repair technicians in India (handling **Refrigerators, Washing Machines, and ACs**). Replaces physical paper pocket diaries with hands-free Hinglish/Hindi/English voice logging, pre-save verification, and natural-language diary queries.

---

## Key Features

- **3 Speech-to-Text (STT) Options**:
  - **Browser Free (Web Speech API)** with `en-IN` (Hinglish) and `hi-IN` (Hindi) support.
  - **Sarvam AI (`saaras:v4`, `codemix` mode)** via `/api/stt/sarvam` for regional accents and code-switching.
  - **Wispr Flow / External STT Mode** for OS-level voice dictation directly into the parsing pipeline.
- **Gemini AI NLP & Voice Query Assistant**:
  - Parses unstructured Hinglish/English notes into structured fields (Customer, Appliance, Issue, Work Done, Parts ₹, Labor ₹, Total ₹, Advance Paid ₹, Outstanding Balance ₹, Follow-up Date).
  - Automatically classifies `NEW_RECORD` vs `QUERY_DATABASE` intent.
  - **Ambiguity Resolution**: Flags multiple customers or conflicting amounts before saving.
  - **Anti-Hallucination Guardrails**: Low-confidence or noisy audio triggers clear re-record prompts; missing query entries reply *"The entry is not present in your diary."*
- **Mandatory Pre-Save Verification Card**: Never auto-saves voice entries without technician review and quick-edit confirmation.
- **Real-Time Audio Meter & 4 Mic States**: `Idle`, `Listening` (pulsing rings + live Web Audio `AnalyserNode` meter), `Processing`, and `Error`.
- **Zero-Crash Missing Key Handling**: Starts cleanly even **without** a `.env` file or API keys. Missing/exhausted keys display a friendly banner with an in-app **API Keys** configuration modal (stored in browser `localStorage`).
- **Dual Storage Layer**: Instant offline-first `localStorage` + zero-config **SQLite** backend persistence (`/api/jobs`) via Docker volume.

---

## Quickstart with Docker (Recommended — 1 Command)

Prerequisites: [Docker Desktop](https://www.docker.com/products/docker-desktop/) (or Docker Engine + Compose).

```bash
# 1. Clone the repository
git clone https://github.com/<your-username>/ustaddiary-voice-prototype.git
cd ustaddiary-voice-prototype

# 2. (Optional) Copy .env.example to .env and add your keys
cp .env.example .env

# 3. Start the full application
docker compose up --build
```

Open **http://localhost:3000** in Chrome or Edge.

> **No `.env` file?** No problem! The app starts immediately without `.env`. Click **API Keys** in the top-right header to paste your Gemini and/or Sarvam API keys directly in the browser.

---

## Environment Variables (`.env.example`)

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `PORT` | No | `3000` | Server port |
| `GEMINI_API_KEY` | For AI NLP | `""` | Google Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey) |
| `GEMINI_MODEL` | No | `gemini-3.8-flash` | Gemini model (auto-falls back if unavailable) |
| `SARVAM_API_KEY` | Optional | `""` | Sarvam AI key from [Sarvam Dashboard](https://dashboard.sarvam.ai/) |
| `SARVAM_MODEL` | No | `saaras:v4` | Sarvam STT model |
| `SQLITE_DB_PATH` | No | `./data/ustaddiary.db` | Local SQLite database path |
| `SUPABASE_URL` | Optional | `""` | Optional Supabase URL for cloud sync |
| `SUPABASE_ANON_KEY` | Optional | `""` | Optional Supabase anon key |

**Security Note:** `.gitignore` excludes `.env` and `data/*.db`. Never commit real API keys to GitHub.

---

## Local Development (Without Docker)

```bash
npm install
cp .env.example .env   # Optional
npm start
```

Open **http://localhost:3000**.

---

## Repository Structure

```text
ustaddiary/
├── .env.example          # Placeholder environment variables
├── .gitignore            # Protects .env, node_modules, and local DB
├── Dockerfile            # Node 20 Alpine container
├── docker-compose.yml    # Single-command orchestration + persistent volume
├── package.json          # Express, Multer, better-sqlite3, dotenv, cors
├── server.js             # API server: /api/jobs, /api/stt/sarvam, /api/nlp/process
├── public/
│   ├── index.html        # Responsive Tailwind UI + Mic + Verification Card + Dashboard
│   └── app.js            # Web Audio meter, Web Speech API, Sarvam, Wispr Flow, state sync
├── README.md             # Developer documentation
└── JUDGES_README.md      # Quick evaluation guide for judges
```

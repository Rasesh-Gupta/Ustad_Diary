# Judge's Evaluation Guide — UstadDiary Voice Prototype

Welcome! This guide lets you launch and test the **UstadDiary** prototype in under 2 minutes using Docker — **even without creating a `.env` file**.

---

## 1. Launch with One Command

```bash
docker compose up --build
```

Once you see `UstadDiary running at http://localhost:3000`, open:
👉 **http://localhost:3000** (best experienced in Chrome or Edge for native Web Speech API).

---

## 2. Testing Without & With API Keys

- **Zero-Key Startup**: The app boots cleanly with 4 pre-loaded sample repair jobs (Ramesh Verma, Sunita Devi, Gupta ji, Patel Kirana Store), summary cards, filters, manual add/edit/settle/delete, and the live microphone audio meter.
- **Adding Keys in the UI**: Click **API Keys** in the top-right header to paste a **Google Gemini API key** (for Hinglish/English NLP parsing & queries) and optionally a **Sarvam AI key** (for Sarvam `saaras:v4` Hindi/Hinglish STT). Keys are stored only in your browser's `localStorage`.
- **Missing / Exhausted Key Behavior**: If you trigger AI parsing without a key, the app will **not** crash — it displays a clear prompt (*"This feature needs a Gemini API key..."*) with a 1-click button to configure keys.

---

## 3. What to Test (5-Minute Walkthrough)

### A. Voice Job Logging & Pre-Save Verification
1. Tap the central **Orange Mic Button** (or click the **"Log: Sharma ji Fridge"** quick-test chip under the mic).
2. Speak in Hinglish/English, e.g.:
   > *"Sharma ji ka refrigerator repair kiya. Parts ke 650 rupees lage, labor charge 400 hai. Customer ne 500 diya aur 550 baaki hai. Friday ko follow-up visit hai."*
3. Watch the **Pre-Save Confirmation Card** appear with extracted fields (`Parts: ₹650`, `Labor: ₹400`, `Total: ₹1050`, `Paid: ₹500`, `Balance: ₹550`, `Follow-up: Next Friday`).
4. Edit any field if needed, then click **Confirm & Save to Diary**.

### B. Ambiguity Resolution
- Click **"Ambiguity Test (2 Customers)"** or speak: *"Sharma ji and Gupta ji both had AC gas refill today, 1200 rupees"*.
- The Verification Card flags the ambiguity and lets you pick which customer entry to log first.

### C. Voice Query Assistant & Anti-Hallucination
1. Switch to **Ask Diary (Query)** mode (or click the query chips):
   - *"Aaj kiske yahan visit hai?"* → Returns today's follow-up (`Ramesh Verma`).
   - *"Who still has an outstanding payment?"* → Lists customers with pending balances.
   - *"Kapoor sahab ka balance kitna bacha hai?"* → Replies **"The entry is not present in your diary."** without hallucinating.
2. Click **Listen** on the answer card to hear spoken TTS feedback.

### D. Wispr Flow / External STT & Sarvam AI
- Switch the **Speech Engine** dropdown to **Wispr Flow / External STT** to test OS-level voice dictation, or **Sarvam AI** to test audio recording upload.

### E. Persistence Check
- Refresh the page (`Ctrl+R` / `Cmd+R`) — all saved/edited records persist across `localStorage` and the Docker SQLite volume.

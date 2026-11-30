const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Multer in-memory storage for audio uploads (no temp files left behind)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 } // 15MB max
});

// ============================================================================
// SQLite Zero-Config Storage Initialization
// ============================================================================
let db = null;
let inMemoryJobs = [];

function initDatabase() {
  try {
    const dbPath = process.env.SQLITE_DB_PATH || path.join(__dirname, 'data', 'ustaddiary.db');
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        customerName TEXT NOT NULL,
        customerGroupId TEXT DEFAULT '',
        phone TEXT DEFAULT '',
        appliance TEXT NOT NULL DEFAULT 'Refrigerator',
        reportedIssue TEXT DEFAULT '',
        workPerformed TEXT DEFAULT '',
        partsCost REAL DEFAULT 0,
        laborCharge REAL DEFAULT 0,
        totalAmount REAL DEFAULT 0,
        advancePaid REAL DEFAULT 0,
        outstandingBalance REAL DEFAULT 0,
        followUpDate TEXT DEFAULT '',
        followUpLabel TEXT DEFAULT '',
        followUps TEXT DEFAULT '[]',
        notes TEXT DEFAULT '',
        status TEXT DEFAULT 'active',
        sourceStt TEXT DEFAULT 'manual',
        isDemo INTEGER DEFAULT 0,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      )
    `);
    // Safe migrations for existing DBs
    const cols = db.prepare('PRAGMA table_info(jobs)').all().map(c => c.name);
    if (!cols.includes('customerGroupId')) db.exec("ALTER TABLE jobs ADD COLUMN customerGroupId TEXT DEFAULT ''");
    if (!cols.includes('followUps')) db.exec("ALTER TABLE jobs ADD COLUMN followUps TEXT DEFAULT '[]'");
    if (!cols.includes('isDemo')) db.exec('ALTER TABLE jobs ADD COLUMN isDemo INTEGER DEFAULT 0');
    console.log(`[DB] SQLite initialized at ${dbPath}`);
  } catch (err) {
    console.warn('[DB] SQLite unavailable, falling back to in-memory store:', err.message);
    db = null;
  }
}

initDatabase();

// ============================================================================
// Helper Functions
// ============================================================================
function getKey(headerVal, envVal) {
  const h = (headerVal || '').trim();
  if (h && !h.includes('your_') && !h.includes('placeholder')) return h;
  const e = (envVal || '').trim();
  if (e && !e.includes('your_') && !e.includes('placeholder')) return e;
  return '';
}

function parseFollowUpsField(rawFollowUps, legacyDate, legacyLabel) {
  let arr = [];
  if (Array.isArray(rawFollowUps)) {
    arr = rawFollowUps;
  } else if (typeof rawFollowUps === 'string' && rawFollowUps.trim().startsWith('[')) {
    try { arr = JSON.parse(rawFollowUps); } catch { arr = []; }
  }
  const clean = arr
    .filter(f => f && (f.date || f.reason))
    .map(f => ({
      date: String(f.date || '').trim(),
      reason: String(f.reason || 'Follow-up').trim()
    }));
  if (clean.length === 0 && legacyDate) {
    clean.push({ date: String(legacyDate).trim(), reason: String(legacyLabel || 'Follow-up').trim() });
  }
  return clean;
}

function normalizeJob(raw) {
  const now = new Date().toISOString();
  const partsCost = Number(raw.partsCost) || 0;
  const laborCharge = Number(raw.laborCharge) || 0;
  const computedTotal = partsCost + laborCharge;
  const totalAmount = raw.totalAmount !== undefined && raw.totalAmount !== '' && Number(raw.totalAmount) > 0
    ? Number(raw.totalAmount)
    : computedTotal;
  const advancePaid = Number(raw.advancePaid) || 0;
  const outstandingBalance = raw.outstandingBalance !== undefined && raw.outstandingBalance !== ''
    ? Math.max(0, Number(raw.outstandingBalance))
    : Math.max(0, totalAmount - advancePaid);

  const followUps = parseFollowUpsField(raw.followUps, raw.followUpDate, raw.followUpLabel);
  const datedFollowUps = followUps.filter(f => f.date).map(f => f.date).sort();
  const primaryFollowUpDate = datedFollowUps[0] || String(raw.followUpDate || '').trim();

  return {
    id: raw.id || `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    customerName: String(raw.customerName || 'Unknown Customer').trim(),
    customerGroupId: String(raw.customerGroupId || '').trim(),
    phone: String(raw.phone || '').trim(),
    appliance: String(raw.appliance || 'Refrigerator').trim(),
    reportedIssue: String(raw.reportedIssue || '').trim(),
    workPerformed: String(raw.workPerformed || '').trim(),
    partsCost,
    laborCharge,
    totalAmount,
    advancePaid,
    outstandingBalance,
    followUpDate: primaryFollowUpDate,
    followUpLabel: String(raw.followUpLabel || (followUps[0]?.reason || '')).trim(),
    followUps: JSON.stringify(followUps),
    notes: String(raw.notes || '').trim(),
    status: outstandingBalance <= 0 && followUps.length === 0 ? 'completed' : (raw.status || 'active'),
    sourceStt: String(raw.sourceStt || 'voice').trim(),
    isDemo: raw.isDemo ? 1 : 0,
    createdAt: raw.createdAt || now,
    updatedAt: now
  };
}

function hydrateJobRow(row) {
  if (!row) return row;
  return {
    ...row,
    followUps: parseFollowUpsField(row.followUps, row.followUpDate, row.followUpLabel),
    isDemo: Boolean(row.isDemo)
  };
}

// ============================================================================
// Health & Configuration Status Endpoints
// ============================================================================
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'UstadDiary Voice Prototype',
    storage: db ? 'sqlite' : 'memory',
    timestamp: new Date().toISOString()
  });
});

app.get('/api/config/status', (req, res) => {
  const hasServerGeminiKey = Boolean(getKey('', process.env.GEMINI_API_KEY));
  const hasServerSarvamKey = Boolean(getKey('', process.env.SARVAM_API_KEY));
  res.json({
    hasServerGeminiKey,
    hasServerSarvamKey,
    geminiModel: process.env.GEMINI_MODEL || 'gemini-3.8-flash',
    sarvamModel: process.env.SARVAM_MODEL || 'saaras:v4',
    supabaseConfigured: Boolean(getKey('', process.env.SUPABASE_URL) && getKey('', process.env.SUPABASE_ANON_KEY))
  });
});

// ============================================================================
// Jobs CRUD & Sync Endpoints
// ============================================================================
app.get('/api/jobs', (req, res) => {
  try {
    if (db) {
      const rows = db.prepare('SELECT * FROM jobs ORDER BY createdAt DESC').all().map(hydrateJobRow);
      return res.json({ jobs: rows });
    }
    return res.json({ jobs: inMemoryJobs.map(hydrateJobRow) });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load jobs', detail: err.message });
  }
});

app.post('/api/jobs', (req, res) => {
  try {
    const job = normalizeJob(req.body || {});
    if (db) {
      const stmt = db.prepare(`
        INSERT OR REPLACE INTO jobs (
          id, customerName, customerGroupId, phone, appliance, reportedIssue, workPerformed,
          partsCost, laborCharge, totalAmount, advancePaid, outstandingBalance,
          followUpDate, followUpLabel, followUps, notes, status, sourceStt, isDemo, createdAt, updatedAt
        ) VALUES (
          @id, @customerName, @customerGroupId, @phone, @appliance, @reportedIssue, @workPerformed,
          @partsCost, @laborCharge, @totalAmount, @advancePaid, @outstandingBalance,
          @followUpDate, @followUpLabel, @followUps, @notes, @status, @sourceStt, @isDemo, @createdAt, @updatedAt
        )
      `);
      stmt.run(job);
    } else {
      inMemoryJobs = [job, ...inMemoryJobs.filter(j => j.id !== job.id)];
    }
    return res.status(201).json({ job: hydrateJobRow(job) });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to save job', detail: err.message });
  }
});

app.put('/api/jobs/:id', (req, res) => {
  try {
    const job = normalizeJob({ ...req.body, id: req.params.id });
    if (db) {
      const stmt = db.prepare(`
        INSERT OR REPLACE INTO jobs (
          id, customerName, customerGroupId, phone, appliance, reportedIssue, workPerformed,
          partsCost, laborCharge, totalAmount, advancePaid, outstandingBalance,
          followUpDate, followUpLabel, followUps, notes, status, sourceStt, isDemo, createdAt, updatedAt
        ) VALUES (
          @id, @customerName, @customerGroupId, @phone, @appliance, @reportedIssue, @workPerformed,
          @partsCost, @laborCharge, @totalAmount, @advancePaid, @outstandingBalance,
          @followUpDate, @followUpLabel, @followUps, @notes, @status, @sourceStt, @isDemo, @createdAt, @updatedAt
        )
      `);
      stmt.run(job);
    } else {
      inMemoryJobs = inMemoryJobs.map(j => (j.id === job.id ? job : j));
    }
    return res.json({ job: hydrateJobRow(job) });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to update job', detail: err.message });
  }
});

app.delete('/api/jobs/:id', (req, res) => {
  try {
    if (db) {
      db.prepare('DELETE FROM jobs WHERE id = ?').run(req.params.id);
    } else {
      inMemoryJobs = inMemoryJobs.filter(j => j.id !== req.params.id);
    }
    return res.json({ deleted: true, id: req.params.id });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to delete job', detail: err.message });
  }
});

app.post('/api/jobs/sync', (req, res) => {
  try {
    const incoming = Array.isArray(req.body?.jobs) ? req.body.jobs : [];
    if (db) {
      const insert = db.prepare(`
        INSERT OR IGNORE INTO jobs (
          id, customerName, customerGroupId, phone, appliance, reportedIssue, workPerformed,
          partsCost, laborCharge, totalAmount, advancePaid, outstandingBalance,
          followUpDate, followUpLabel, followUps, notes, status, sourceStt, isDemo, createdAt, updatedAt
        ) VALUES (
          @id, @customerName, @customerGroupId, @phone, @appliance, @reportedIssue, @workPerformed,
          @partsCost, @laborCharge, @totalAmount, @advancePaid, @outstandingBalance,
          @followUpDate, @followUpLabel, @followUps, @notes, @status, @sourceStt, @isDemo, @createdAt, @updatedAt
        )
      `);
      const tx = db.transaction((items) => {
        for (const item of items) insert.run(normalizeJob(item));
      });
      tx(incoming);
      const rows = db.prepare('SELECT * FROM jobs ORDER BY createdAt DESC').all().map(hydrateJobRow);
      return res.json({ jobs: rows });
    }
    return res.json({ jobs: incoming });
  } catch (err) {
    return res.status(500).json({ error: 'Sync failed', detail: err.message });
  }
});

// ============================================================================
// Sarvam AI Speech-to-Text Proxy (/api/stt/sarvam)
// ============================================================================
app.post('/api/stt/sarvam', upload.single('audio'), async (req, res) => {
  const sarvamKey = getKey(req.headers['x-sarvam-key'], process.env.SARVAM_API_KEY);
  if (!sarvamKey) {
    return res.status(200).json({
      ok: false,
      errorCode: 'KEY_NOT_SET',
      message: 'Sarvam API key is not set. This feature needs an API key — please configure it in API Keys settings, or use Browser Free STT.'
    });
  }

  if (!req.file || !req.file.buffer || req.file.buffer.length < 600) {
    return res.status(200).json({
      ok: false,
      errorCode: 'UNCLEAR_AUDIO',
      message: 'Could not understand audio. Please re-record.'
    });
  }

  try {
    const form = new FormData();
    const mimeType = req.file.mimetype || 'audio/webm';
    const ext = mimeType.includes('wav') ? 'wav' : mimeType.includes('mp4') ? 'm4a' : 'webm';
    const blob = new Blob([req.file.buffer], { type: mimeType });
    form.append('file', blob, `recording.${ext}`);
    form.append('model', process.env.SARVAM_MODEL || 'saaras:v4');
    form.append('mode', req.body?.mode || 'codemix');
    if (req.body?.language_code && req.body.language_code !== 'auto') {
      form.append('language_code', req.body.language_code);
    }

    const response = await fetch('https://api.sarvam.ai/speech-to-text', {
      method: 'POST',
      headers: {
        'api-subscription-key': sarvamKey
      },
      body: form
    });

    if (response.status === 401 || response.status === 402 || response.status === 403 || response.status === 429) {
      return res.status(200).json({
        ok: false,
        errorCode: 'KEY_OR_CREDITS_EXHAUSTED',
        message: 'Sarvam API key is invalid or tokens/credits have ended. Please update your key or switch to Browser Free STT.'
      });
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      return res.status(200).json({
        ok: false,
        errorCode: 'STT_PROVIDER_ERROR',
        message: `Sarvam STT returned status ${response.status}. You can switch to Browser Free STT anytime.`,
        detail: errText.slice(0, 200)
      });
    }

    const data = await response.json();
    const transcript = (data.transcript || '').trim();
    if (!transcript || transcript.length < 2) {
      return res.status(200).json({
        ok: false,
        errorCode: 'UNCLEAR_AUDIO',
        message: 'Could not understand audio. Please re-record.'
      });
    }

    return res.json({
      ok: true,
      transcript,
      language_code: data.language_code || 'unknown',
      request_id: data.request_id || null
    });
  } catch (err) {
    return res.status(200).json({
      ok: false,
      errorCode: 'NETWORK_ERROR',
      message: 'Could not reach Sarvam AI right now. Try Browser Free STT or check your connection.'
    });
  }
});

// ============================================================================
// Sarvam AI Text-to-Speech Proxy (/api/tts/sarvam)
// ============================================================================
app.post('/api/tts/sarvam', async (req, res) => {
  const sarvamKey = getKey(req.headers['x-sarvam-key'], process.env.SARVAM_API_KEY);
  if (!sarvamKey) {
    return res.status(200).json({
      ok: false,
      errorCode: 'KEY_NOT_SET',
      message: 'Sarvam API key is not set.'
    });
  }

  const text = String(req.body?.text || '').trim().slice(0, 2400);
  if (!text) {
    return res.status(200).json({ ok: false, errorCode: 'EMPTY_TEXT', message: 'Nothing to speak.' });
  }

  const rawLang = String(req.body?.language_code || 'hi-IN').trim();
  const targetLang = rawLang === 'auto' ? 'hi-IN' : rawLang;

  const attempts = [
    { model: 'bulbul:v4-flash', speaker: 'shubh_enhi_ads' },
    { model: 'bulbul:v3', speaker: 'meera' }
  ];

  for (const cfg of attempts) {
    try {
      const response = await fetch('https://api.sarvam.ai/text-to-speech', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'api-subscription-key': sarvamKey
        },
        body: JSON.stringify({
          text,
          target_language_code: targetLang,
          model: cfg.model,
          speaker: cfg.speaker,
          output_audio_codec: 'mp3',
          pace: 1.05
        })
      });

      if (response.status === 401 || response.status === 402 || response.status === 403 || response.status === 429) {
        return res.status(200).json({
          ok: false,
          errorCode: 'KEY_OR_CREDITS_EXHAUSTED',
          message: 'Sarvam API key is invalid or credits have ended.'
        });
      }

      if (!response.ok) continue;

      const data = await response.json();
      const audioBase64 = data?.audios?.[0];
      if (audioBase64) {
        return res.json({ ok: true, audioBase64, mimeType: 'audio/mpeg', modelUsed: cfg.model });
      }
    } catch {}
  }

  return res.status(200).json({
    ok: false,
    errorCode: 'TTS_ERROR',
    message: 'Sarvam TTS could not synthesize audio.'
  });
});

// ============================================================================
// Gemini NLP Parsing & Voice Query Endpoint (/api/nlp/process)
// ============================================================================
app.post('/api/nlp/process', async (req, res) => {
  const geminiKey = getKey(req.headers['x-gemini-key'], process.env.GEMINI_API_KEY);
  if (!geminiKey) {
    return res.status(200).json({
      ok: false,
      errorCode: 'KEY_NOT_SET',
      message: 'Gemini API key is not set. This feature needs an API key — please configure it in API Keys settings.'
    });
  }

  const { transcript, todayIso, jobs = [], forceMode = 'auto', geminiModel, languageCode = 'auto' } = req.body || {};
  const cleanText = String(transcript || '').trim();

  if (!cleanText || cleanText.length < 3) {
    return res.status(200).json({
      ok: false,
      errorCode: 'UNCLEAR_AUDIO',
      message: 'Could not understand audio. Please re-record.'
    });
  }

  const today = todayIso || new Date().toISOString().slice(0, 10);
  const compactJobs = (Array.isArray(jobs) ? jobs : []).slice(0, 80).map(j => ({
    id: j.id,
    customerName: j.customerName,
    customerGroupId: j.customerGroupId || '',
    appliance: j.appliance,
    reportedIssue: j.reportedIssue,
    workPerformed: j.workPerformed,
    partsCost: j.partsCost,
    laborCharge: j.laborCharge,
    totalAmount: j.totalAmount,
    advancePaid: j.advancePaid,
    outstandingBalance: j.outstandingBalance,
    followUpDate: j.followUpDate,
    followUps: j.followUps || [],
    notes: j.notes
  }));

  const systemPrompt = `You are UstadDiary AI, an assistant for independent Indian appliance repair technicians (Refrigerators, Washing Machines, ACs, and other home appliances).
Today's date is ${today}. Preferred language context: ${languageCode}.
Analyze the technician's spoken transcript (which may be in Hinglish, Hindi, Marathi, Tamil, Telugu, Kannada, Malayalam, Bengali, Gujarati, Punjabi, Odia, or English) and return ONLY valid JSON matching this exact schema:

{
  "intent": "NEW_RECORD" | "QUERY_DATABASE" | "BACKGROUND_NOISE" | "UNCLEAR_AUDIO",
  "confidence": number (0.0 to 1.0),
  "record": {
    "customerName": string,
    "phone": string,
    "appliance": "Refrigerator" | "Washing Machine" | "AC" | "Other",
    "customAppliance": string (if appliance is "Other", e.g. "Microwave", "Geyser", "RO Water Purifier", else ""),
    "reportedIssue": string,
    "workPerformed": string,
    "partsCost": number,
    "laborCharge": number,
    "totalAmount": number,
    "advancePaid": number,
    "outstandingBalance": number,
    "followUpDate": string (primary YYYY-MM-DD resolved relative to ${today}, or ""),
    "followUpLabel": string,
    "followUps": [
      {
        "date": string (YYYY-MM-DD resolved relative to ${today}),
        "reason": string (e.g. "Servicing", "Payment Collection", "Parts Replacement")
      }
    ],
    "notes": string
  },
  "ambiguous": boolean,
  "ambiguityReason": string,
  "candidates": [
    {
      "customerName": string,
      "appliance": string,
      "summary": string
    }
  ],
  "queryResult": {
    "answer": string,
    "matchedJobIds": string[],
    "notFound": boolean
  }
}

STRICT RULES:
1. If the transcript is unintelligible gibberish, cut-off fragments, or overlapping unrelated chatter, set intent to "BACKGROUND_NOISE" or "UNCLEAR_AUDIO". Never invent or hallucinate customer names or numbers!
2. Intent classification:
   - Use "NEW_RECORD" whenever the technician is logging a job, a customer issue, an advance/payment, OR scheduling/mentioning a future visit or follow-up (e.g., "I have to go to someone's house tomorrow because his AC is not working", "Kal Sharma ji ke ghar jana hai", "Add follow-up for Verma ji").
   - Use "QUERY_DATABASE" ONLY if forceMode is "query" OR the technician is explicitly asking a question to retrieve existing info (e.g., "Where do I need to visit today?", "Aaj kiske yahan visit hai?", "Who has pending balance?").
3. For QUERY_DATABASE: search ONLY the provided database records below (including all followUps dates/reasons). If no matching record exists or the asked customer/date has no entries, set notFound=true and answer="The entry is not present in your diary." Do NOT hallucinate any record!
4. For NEW_RECORD:
   - Normalize appliance to "Refrigerator", "Washing Machine", "AC", or "Other". If it is another appliance (e.g. Microwave, Geyser, RO, Mixer), set appliance="Other" and customAppliance to that appliance name.
   - Extract ALL mentioned follow-up dates and reasons into followUps (e.g., one for servicing and another for payment collection). Set followUpDate to the earliest dated follow-up.
   - If partsCost and laborCharge are given, totalAmount = partsCost + laborCharge (unless explicitly stated otherwise). If only total and advance are given, outstandingBalance = max(0, totalAmount - advancePaid).
   - If multiple customers or conflicting amounts are mentioned in one recording, set ambiguous=true, explain clearly in ambiguityReason, list each in candidates, and populate record with the primary/first customer.
5. Keep queryResult.answer concise, warm, and natural in the user's language with ₹ amounts.

DATABASE RECORDS:
${JSON.stringify(compactJobs)}`;

  const requestedModel = (req.headers['x-gemini-model'] || geminiModel || process.env.GEMINI_MODEL || 'gemini-3.8-flash').trim();
  const modelCandidates = Array.from(new Set([
    requestedModel,
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.6-flash',
    'gemini-3.1-flash-lite',
    'gemini-2.5-flash-lite'
  ]));

  let lastStatus = 0;
  let lastErrorText = '';

  for (const model of modelCandidates) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': geminiKey
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{
            role: 'user',
            parts: [{ text: `forceMode: ${forceMode}\nTranscript: "${cleanText}"` }]
          }],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: 'application/json'
          }
        })
      });

      lastStatus = response.status;

      if (response.status === 401 || response.status === 403 || response.status === 429) {
        return res.status(200).json({
          ok: false,
          errorCode: 'KEY_OR_CREDITS_EXHAUSTED',
          message: 'Gemini API key is invalid, rate-limited, or tokens/credits have ended. You can switch Gemini models or update your key in API Keys settings.'
        });
      }

      if (response.status === 404 || response.status === 503) {
        lastErrorText = await response.text().catch(() => '');
        continue; // Try next fallback model
      }

      if (!response.ok) {
        lastErrorText = await response.text().catch(() => '');
        return res.status(200).json({
          ok: false,
          errorCode: 'GEMINI_ERROR',
          message: `Gemini API returned status ${response.status}.`,
          detail: lastErrorText.slice(0, 200)
        });
      }

      const data = await response.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const parsed = JSON.parse(rawText);
      return res.json({ ok: true, modelUsed: model, result: parsed });
    } catch (err) {
      lastErrorText = err.message;
    }
  }

  return res.status(200).json({
    ok: false,
    errorCode: 'GEMINI_ERROR',
    message: `Could not complete Gemini request (status ${lastStatus}). Try selecting another Gemini model in API Keys settings.`,
    detail: lastErrorText.slice(0, 200)
  });
});

// Fallback to index.html for SPA
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`UstadDiary running at http://localhost:${PORT}`);
});

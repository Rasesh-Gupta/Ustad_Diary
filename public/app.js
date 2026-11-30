/* UstadDiary — Voice-First Pocket Diary Frontend */
(function () {
  'use strict';

  const STORAGE_KEYS = {
    JOBS: 'ustaddiary_jobs_v1',
    GEMINI_KEY: 'ustaddiary_gemini_key',
    GEMINI_MODEL: 'ustaddiary_gemini_model',
    SARVAM_KEY: 'ustaddiary_sarvam_key',

  };

  const STANDARD_APPLIANCES = ['Refrigerator', 'Washing Machine', 'AC'];
  const SARVAM_CHUNK_MS = 25000;   // 25s chunks (safely under Sarvam's 30s REST limit)
  const SARVAM_MAX_MS = 120000;    // 2 minutes continuous recording

  // State
  let jobs = [];

  let serverConfig = { hasServerGeminiKey: false, hasServerSarvamKey: false, geminiModel: 'gemini-3.8-flash' };
  let intentMode = 'auto'; // 'auto' | 'query'
  let micState = 'idle';   // 'idle' | 'listening' | 'processing' | 'error'
  let editingJobId = null;
  let pendingGroupMatch = null;
  let pendingMarkPaidId = null;
  let pendingDeleteId = null;
  let lastTranscript = '';
  let currentTtsAudio = null;
  let cachedTtsKey = '';
  let cachedTtsUrl = '';

  // Audio & Recording handles
  let recognition = null;
  let mediaRecorder = null;
  let audioStream = null;
  let audioContext = null;
  let analyser = null;
  let meterRaf = null;
  let maxVolumeSeen = 0;

  // Sarvam chunked recording state
  let sarvamRecordingActive = false;
  let sarvamChunkTimer = null;
  let sarvamTickTimer = null;
  let sarvamRecordStart = 0;
  let sarvamTranscriptParts = [];
  let sarvamPendingUploads = [];

  const $ = (id) => document.getElementById(id);

  function todayIso() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function addDaysIso(days) {
    const d = new Date();
    d.setDate(d.getDate() + days);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function formatINR(val) {
    return '₹' + (Number(val) || 0).toLocaleString('en-IN');
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.add('hidden'), 3400);
  }

  function getBrowserSettings() {
    try {
      return {
        geminiKey: localStorage.getItem(STORAGE_KEYS.GEMINI_KEY) || '',
        geminiModel: localStorage.getItem(STORAGE_KEYS.GEMINI_MODEL) || serverConfig.geminiModel || 'gemini-3.8-flash',
        sarvamKey: localStorage.getItem(STORAGE_KEYS.SARVAM_KEY) || ''
      };
    } catch {
      return { geminiKey: '', geminiModel: 'gemini-3.8-flash', sarvamKey: '' };
    }
  }

  function updateKeysStatusUI() {
    const { geminiKey, geminiModel, sarvamKey } = getBrowserSettings();
    const hasGemini = Boolean(geminiKey || serverConfig.hasServerGeminiKey);
    const hasSarvam = Boolean(sarvamKey || serverConfig.hasServerSarvamKey);
    $('keysStatusDot').className = hasGemini
      ? 'w-2 h-2 rounded-full bg-emerald-400'
      : 'w-2 h-2 rounded-full bg-amber-400';

    const box = $('serverKeyStatusBox');
    if (box) {
      box.innerHTML = `
        <div class="flex items-center justify-between">
          <span>Gemini API Key:</span>
          <span class="font-semibold ${hasGemini ? 'text-emerald-700' : 'text-amber-700'}">
            ${serverConfig.hasServerGeminiKey ? 'Configured (.env)' : (geminiKey ? 'Configured (Browser)' : 'Not Set')}
          </span>
        </div>
        <div class="flex items-center justify-between">
          <span>Active Gemini Model:</span>
          <span class="font-mono font-semibold text-slate-800">${escapeHtml(geminiModel)}</span>
        </div>
        <div class="flex items-center justify-between">
          <span>Sarvam AI Key:</span>
          <span class="font-semibold ${hasSarvam ? 'text-emerald-700' : 'text-slate-500'}">
            ${serverConfig.hasServerSarvamKey ? 'Configured (.env)' : (sarvamKey ? 'Configured (Browser)' : 'Not Set (Optional)')}
          </span>
        </div>
      `;
    }
  }

  function getJobFollowUps(job) {
    if (Array.isArray(job.followUps) && job.followUps.length > 0) {
      return job.followUps.filter(f => f && (f.date || f.reason));
    }
    if (job.followUpDate) {
      return [{ date: job.followUpDate, reason: job.followUpLabel || 'Follow-up' }];
    }
    return [];
  }

  function isDemoJob(job) {
    return Boolean(job.isDemo || job.sourceStt === 'demo' || String(job.id || '').startsWith('job_demo_'));
  }

  function getVisibleJobs() {
    return jobs;
  }

  // ==========================================================================
  // Dual Storage Layer (localStorage primary + SQLite API sync)
  // ==========================================================================
  function saveLocalJobs() {
    try {
      localStorage.setItem(STORAGE_KEYS.JOBS, JSON.stringify(jobs));
    } catch (e) {
      console.warn('localStorage write error', e);
    }
  }

  async function loadInitialData() {


    try {
      const cfgRes = await fetch('/api/config/status');
      if (cfgRes.ok) serverConfig = await cfgRes.json();
    } catch {
      $('storageBadgeText').textContent = 'Offline Local';
    }
    updateKeysStatusUI();

    let localJobs = [];
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.JOBS);
      if (raw) localJobs = JSON.parse(raw).filter(j => !isDemoJob(j));
    } catch {
      localJobs = [];
    }

    if (localJobs.length > 0) {
      jobs = localJobs;
      renderAll();
    }

    try {
      const res = await fetch('/api/jobs');
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.jobs) && data.jobs.length > 0) {
          const byId = new Map();
          data.jobs.filter(j => !isDemoJob(j)).forEach(j => byId.set(j.id, j));
          localJobs.forEach(j => { if (!byId.has(j.id)) byId.set(j.id, j); });
          jobs = Array.from(byId.values()).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
          saveLocalJobs();
          await fetch('/api/jobs/sync', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jobs })
          }).catch(() => {});
        }
      }
    } catch {}

    renderAll();
  }

  async function persistJob(job, isEdit) {
    if (isEdit) {
      jobs = jobs.map(j => (j.id === job.id ? job : j));
    } else {
      jobs = [job, ...jobs];
    }
    saveLocalJobs();
    renderAll();

    try {
      const url = isEdit ? `/api/jobs/${encodeURIComponent(job.id)}` : '/api/jobs';
      const method = isEdit ? 'PUT' : 'POST';
      await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(job)
      });
    } catch {}
  }

  async function deleteJob(id) {
    jobs = jobs.filter(j => j.id !== id);
    saveLocalJobs();
    renderAll();
    showToast('Entry deleted');
    try {
      await fetch(`/api/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' });
    } catch {}
  }

  // ==========================================================================
  // Mic UI States & Real-time Audio Level Meter
  // ==========================================================================
  function setMicState(state, title, sub) {
    micState = state;
    const btn = $('micButton');
    const ring1 = $('pulseRing1');
    const ring2 = $('pulseRing2');
    const icon = $('micIcon');

    ring1.classList.add('hidden');
    ring2.classList.add('hidden');

    if (state === 'idle') {
      btn.className = 'relative z-10 w-24 h-24 rounded-full bg-orange-600 hover:bg-orange-700 active:scale-95 text-white shadow-lg flex items-center justify-center transition-all focus:outline-none focus:ring-4 focus:ring-orange-300';
      icon.setAttribute('data-lucide', 'mic');
      $('audioDbLabel').textContent = 'IDLE';
      resetAudioBars();
    } else if (state === 'listening') {
      btn.className = 'relative z-10 w-24 h-24 rounded-full bg-red-600 hover:bg-red-700 active:scale-95 text-white shadow-xl flex items-center justify-center transition-all focus:outline-none focus:ring-4 focus:ring-red-300';
      ring1.classList.remove('hidden');
      ring2.classList.remove('hidden');
      icon.setAttribute('data-lucide', 'square');
      $('audioDbLabel').textContent = 'LIVE';
    } else if (state === 'processing') {
      btn.className = 'relative z-10 w-24 h-24 rounded-full bg-slate-800 text-white shadow-lg flex items-center justify-center transition-all cursor-wait';
      icon.setAttribute('data-lucide', 'loader-2');
      $('audioDbLabel').textContent = 'AI...';
      resetAudioBars();
    } else if (state === 'error') {
      btn.className = 'relative z-10 w-24 h-24 rounded-full bg-red-700 hover:bg-red-800 text-white shadow-lg flex items-center justify-center transition-all focus:outline-none focus:ring-4 focus:ring-red-300';
      icon.setAttribute('data-lucide', 'alert-circle');
      $('audioDbLabel').textContent = 'ERR';
      resetAudioBars();
    }

    if (title) $('micStatusTitle').textContent = title;
    if (sub !== undefined) $('micStatusSub').textContent = sub;

    if (window.lucide) {
      lucide.createIcons();
      if (state === 'processing') {
        const svg = btn.querySelector('svg');
        if (svg) svg.classList.add('animate-spin');
      }
    }
  }

  function resetAudioBars() {
    document.querySelectorAll('#audioMeterWrap .level-bar').forEach(b => {
      b.style.height = '8px';
      b.className = 'level-bar w-1.5 rounded-full bg-slate-300';
    });
  }

  async function startAudioLevelMeter() {
    maxVolumeSeen = 0;
    try {
      audioStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      audioContext = new AudioCtx();
      const source = audioContext.createMediaStreamSource(audioStream);
      analyser = audioContext.createAnalyser();
      analyser.fftSize = 64;
      source.connect(analyser);

      const dataArray = new Uint8Array(analyser.frequencyBinCount);
      const bars = document.querySelectorAll('#audioMeterWrap .level-bar');

      const tick = () => {
        if (micState !== 'listening' || !analyser) return;
        analyser.getByteFrequencyData(dataArray);
        let sum = 0;
        for (let i = 0; i < dataArray.length; i++) sum += dataArray[i];
        const avg = sum / dataArray.length;
        if (avg > maxVolumeSeen) maxVolumeSeen = avg;

        bars.forEach((bar, idx) => {
          const val = dataArray[idx % dataArray.length] || 0;
          const h = Math.max(6, Math.min(26, Math.round((val / 255) * 26)));
          bar.style.height = `${h}px`;
          bar.className = val > 140
            ? 'level-bar w-1.5 rounded-full bg-red-500'
            : val > 55
              ? 'level-bar w-1.5 rounded-full bg-orange-500'
              : 'level-bar w-1.5 rounded-full bg-emerald-500';
        });

        $('audioDbLabel').textContent = `${Math.round(avg)}dB`;
        meterRaf = requestAnimationFrame(tick);
      };
      meterRaf = requestAnimationFrame(tick);
      return audioStream;
    } catch {
      return null;
    }
  }

  function stopAudioLevelMeter() {
    if (meterRaf) cancelAnimationFrame(meterRaf);
    meterRaf = null;
    if (audioContext) {
      audioContext.close().catch(() => {});
      audioContext = null;
    }
    if (audioStream) {
      audioStream.getTracks().forEach(t => t.stop());
      audioStream = null;
    }
    analyser = null;
  }

  // ==========================================================================
  // Alert / Error Banner Helpers
  // ==========================================================================
  function hideAlert() {
    $('alertBanner').classList.add('hidden');
  }

  function showAlert(type, title, msg, showKeyButton = false) {
    const banner = $('alertBanner');
    const icon = $('alertIcon');
    const actions = $('alertActions');
    banner.classList.remove('hidden', 'bg-red-50', 'border-red-300', 'text-red-900', 'bg-amber-50', 'border-amber-300', 'text-amber-900');
    actions.innerHTML = '';

    if (type === 'error') {
      banner.classList.add('bg-red-50', 'border-red-300', 'text-red-900');
      icon.setAttribute('data-lucide', 'alert-triangle');
    } else {
      banner.classList.add('bg-amber-50', 'border-amber-300', 'text-amber-900');
      icon.setAttribute('data-lucide', 'key-round');
    }

    $('alertTitle').textContent = title;
    $('alertMsg').textContent = msg;

    if (showKeyButton) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold transition';
      btn.textContent = 'Configure API Keys';
      btn.onclick = openKeysModal;
      actions.appendChild(btn);
    }

    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700 text-xs font-medium hover:bg-slate-50';
    dismiss.textContent = 'Dismiss';
    dismiss.onclick = hideAlert;
    actions.appendChild(dismiss);

    if (window.lucide) lucide.createIcons();
  }

  // ==========================================================================
  // Speech-to-Text Workflows (Web Speech API, Sarvam 2m Chunked, Wispr Flow)
  // ==========================================================================
  async function handleMicClick() {
    hideAlert();
    const engine = $('sttEngineSelect').value;

    if (engine === 'wispr') {
      $('wisprBox').classList.remove('hidden');
      $('wisprTextarea').focus();
      showToast('Activate Wispr Flow and speak into the dictation box');
      return;
    }

    if (micState === 'listening') {
      stopRecording();
      return;
    }

    if (engine === 'webspeech') {
      startWebSpeech();
    } else if (engine === 'sarvam') {
      startSarvamChunkedRecording();
    }
  }

  function stopRecording() {
    if (recognition) {
      try { recognition.stop(); } catch {}
    }
    if (sarvamRecordingActive) {
      sarvamRecordingActive = false;
      clearTimeout(sarvamChunkTimer);
      clearInterval(sarvamTickTimer);
      if (mediaRecorder && mediaRecorder.state === 'recording') {
        try { mediaRecorder.stop(); } catch {}
      }
      stopAudioLevelMeter();
    }
  }

  async function startWebSpeech() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      setMicState('error', 'Browser Speech API Not Supported', 'Use Chrome/Edge, switch to Sarvam AI, or use Wispr Flow / Text input.');
      showAlert('warning', 'Web Speech API Unavailable', 'Your browser does not support native speech recognition. Switch to Sarvam AI or Wispr Flow / External STT.');
      return;
    }

    await startAudioLevelMeter();
    recognition = new SpeechRec();
    const chosenLang = $('sttLangSelect').value;
    recognition.lang = chosenLang === 'auto' ? 'en-IN' : chosenLang;
    recognition.interimResults = true;
    recognition.continuous = false;
    recognition.maxAlternatives = 1;

    let finalTranscript = '';
    let finalConfidence = 0.9;

    setMicState('listening', 'Listening... Speak Now', 'Tap the red square button when finished');

    recognition.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        if (res.isFinal) {
          finalTranscript += res[0].transcript + ' ';
          if (typeof res[0].confidence === 'number' && res[0].confidence > 0) {
            finalConfidence = res[0].confidence;
          }
        } else {
          interim += res[0].transcript;
        }
      }
      const preview = (finalTranscript + interim).trim();
      if (preview) {
        $('transcriptBanner').classList.remove('hidden');
        $('transcriptText').textContent = preview;
      }
    };

    recognition.onerror = (event) => {
      stopAudioLevelMeter();
      if (event.error === 'no-speech') {
        setMicState('error', 'Could not understand audio. Please re-record.', 'No speech was detected. Hold mic closer and speak clearly.');
        showAlert('error', 'Inaudible / Unclear Audio', 'Could not understand audio. Please re-record.');
      } else if (event.error === 'not-allowed') {
        setMicState('error', 'Microphone Permission Denied', 'Allow mic access in your browser or use Quick Samples / Wispr Flow box.');
        showAlert('error', 'Microphone Blocked', 'Please allow microphone access in browser settings.');
      } else {
        setMicState('error', 'Could not understand audio. Please re-record.', `Speech error: ${event.error}`);
      }
    };

    recognition.onend = () => {
      stopAudioLevelMeter();
      const text = finalTranscript.trim();
      if (!text) {
        if (micState === 'listening') {
          setMicState('error', 'Could not understand audio. Please re-record.', 'Audio was too quiet or unclear.');
          showAlert('error', 'Could not understand audio. Please re-record.', 'No clear words were captured.');
        }
        return;
      }

      if (finalConfidence < 0.45) {
        setMicState('error', 'Could not understand audio. Please re-record.', 'Speech confidence was too low.');
        showAlert('error', 'Inaudible / Unclear Audio', 'Could not understand audio. Please re-record.');
        return;
      }
      if (finalConfidence < 0.60) {
        setMicState('error', 'Background noise detected. Please re-record in a quieter environment.', 'Overlapping voices or ambient noise lowered accuracy.');
        showAlert('error', 'Background Noise Detected', 'Background noise detected. Please re-record in a quieter environment.');
        return;
      }

      processTranscriptWithGemini(text, 'webspeech');
    };

    try {
      recognition.start();
    } catch (err) {
      stopAudioLevelMeter();
      setMicState('error', 'Could not start microphone', err.message);
    }
  }

  // Upload a single <25s valid WebM segment to Sarvam AI
  async function uploadSarvamChunk(blob, chunkIdx) {
    if (!blob || blob.size < 800) return { ok: true, transcript: '' };
    const form = new FormData();
    form.append('audio', blob, `recording_part_${chunkIdx}.webm`);
    form.append('mode', 'codemix');
    form.append('language_code', $('sttLangSelect').value || 'auto');

    const { sarvamKey: bKey } = getBrowserSettings();
    const headers = {};
    if (bKey) headers['x-sarvam-key'] = bKey;

    try {
      const res = await fetch('/api/stt/sarvam', { method: 'POST', headers, body: form });
      return await res.json();
    } catch {
      return { ok: false, errorCode: 'NETWORK_ERROR', message: 'Could not reach Sarvam STT.' };
    }
  }

  async function startSarvamChunkedRecording() {
    const { sarvamKey } = getBrowserSettings();
    if (!sarvamKey && !serverConfig.hasServerSarvamKey) {
      setMicState('error', 'Sarvam API key is not set', 'Configure your Sarvam key in API Keys or switch to Browser Free STT.');
      showAlert('warning', 'Sarvam API Key Not Set', 'This feature needs a Sarvam AI API key. Please configure it in API Keys before using Sarvam STT, or switch to Browser Free.', true);
      return;
    }

    const stream = await startAudioLevelMeter();
    if (!stream) {
      setMicState('error', 'Microphone Access Needed', 'Please allow microphone permission to record for Sarvam AI.');
      showAlert('error', 'Microphone Unavailable', 'Please grant microphone permission in your browser.');
      return;
    }

    sarvamRecordingActive = true;
    sarvamRecordStart = Date.now();
    sarvamTranscriptParts = [];
    sarvamPendingUploads = [];
    let chunkIndex = 0;

    const formatElapsed = (ms) => {
      const s = Math.floor(ms / 1000);
      return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    };

    const startNextSegment = () => {
      if (!sarvamRecordingActive || !audioStream) return;
      const chunks = [];
      const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : '';
      mediaRecorder = mimeType ? new MediaRecorder(audioStream, { mimeType }) : new MediaRecorder(audioStream);

      mediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunks.push(e.data);
      };

      mediaRecorder.onstop = () => {
        const idx = chunkIndex++;
        const blob = new Blob(chunks, { type: mediaRecorder.mimeType || 'audio/webm' });
        if (blob.size >= 800) {
          const uploadPromise = uploadSarvamChunk(blob, idx).then(data => {
            if (data.ok && data.transcript) {
              sarvamTranscriptParts[idx] = data.transcript;
              const liveCombined = sarvamTranscriptParts.filter(Boolean).join(' ').trim();
              if (liveCombined) {
                $('transcriptBanner').classList.remove('hidden');
                $('transcriptText').textContent = liveCombined;
              }
            }
            return data;
          });
          sarvamPendingUploads.push(uploadPromise);
        }

        if (sarvamRecordingActive) {
          startNextSegment();
        } else {
          finalizeSarvamSession();
        }
      };

      mediaRecorder.start();
      sarvamChunkTimer = setTimeout(() => {
        if (mediaRecorder && mediaRecorder.state === 'recording') {
          mediaRecorder.stop();
        }
      }, SARVAM_CHUNK_MS);
    };

    const finalizeSarvamSession = async () => {
      stopAudioLevelMeter();
      clearTimeout(sarvamChunkTimer);
      clearInterval(sarvamTickTimer);

      if (maxVolumeSeen < 3 && sarvamPendingUploads.length === 0) {
        setMicState('error', 'Could not understand audio. Please re-record.', 'Recording was too short or silent.');
        showAlert('error', 'Unclear Audio', 'Could not understand audio. Please re-record.');
        return;
      }

      setMicState('processing', 'Transcribing with Sarvam AI...', 'Combining audio segments');
      try {
        const results = await Promise.all(sarvamPendingUploads);
        const keyErr = results.find(r => !r.ok && (r.errorCode === 'KEY_NOT_SET' || r.errorCode === 'KEY_OR_CREDITS_EXHAUSTED'));
        if (keyErr) {
          setMicState('error', 'Sarvam API Key / Credits Issue', keyErr.message);
          showAlert('warning', 'Sarvam AI Key Required', keyErr.message, true);
          return;
        }

        const combined = sarvamTranscriptParts.filter(Boolean).join(' ').trim();
        if (!combined) {
          setMicState('error', 'Could not understand audio. Please re-record.', 'No clear speech was detected.');
          showAlert('error', 'Unclear Audio', 'Could not understand audio. Please re-record.');
          return;
        }

        $('transcriptBanner').classList.remove('hidden');
        $('transcriptText').textContent = combined;
        await processTranscriptWithGemini(combined, 'sarvam');
      } catch {
        setMicState('error', 'Sarvam STT Failed', 'Could not reach server. Try Browser Free STT.');
        showAlert('error', 'Connection Error', 'Failed to process Sarvam audio segments.');
      }
    };

    setMicState('listening', 'Recording (Sarvam AI • 00:00 / 02:00)', 'Speak continuously up to 2 minutes — tap square to stop');
    sarvamTickTimer = setInterval(() => {
      if (!sarvamRecordingActive) return;
      const elapsed = Date.now() - sarvamRecordStart;
      if (elapsed >= SARVAM_MAX_MS) {
        stopRecording();
        return;
      }
      $('micStatusTitle').textContent = `Recording (Sarvam AI • ${formatElapsed(elapsed)} / 02:00)`;
    }, 500);

    startNextSegment();
  }

  // ==========================================================================
  // Gemini NLP Processing (Log Parsing & Voice Query)
  // ==========================================================================
  async function processTranscriptWithGemini(transcript, sourceStt) {
    lastTranscript = transcript;
    $('transcriptBanner').classList.remove('hidden');
    $('transcriptText').textContent = transcript;
    hideAlert();

    const { geminiKey, geminiModel } = getBrowserSettings();
    if (!geminiKey && !serverConfig.hasServerGeminiKey) {
      setMicState('error', 'Gemini API key is not set', 'Configure your Gemini key in API Keys to enable AI parsing & queries.');
      showAlert(
        'warning',
        'Gemini API Key Not Set',
        'This feature needs a Gemini API key. Please configure it in API Keys before parsing voice notes or querying.',
        true
      );
      return;
    }

    setMicState('processing', `Understanding with ${geminiModel}...`, 'Extracting customer, amounts, follow-ups & intent');

    try {
      const headers = { 'Content-Type': 'application/json' };
      if (geminiKey) headers['x-gemini-key'] = geminiKey;
      if (geminiModel) headers['x-gemini-model'] = geminiModel;

      const res = await fetch('/api/nlp/process', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          transcript,
          todayIso: todayIso(),
          jobs: getVisibleJobs(),
          forceMode: intentMode,
          geminiModel,
          languageCode: $('sttLangSelect').value
        })
      });

      const data = await res.json();
      if (!data.ok) {
        const isKeyErr = data.errorCode === 'KEY_NOT_SET' || data.errorCode === 'KEY_OR_CREDITS_EXHAUSTED';
        setMicState('error', isKeyErr ? 'Gemini Key / Model Issue' : 'Could not process speech', data.message);
        showAlert(isKeyErr ? 'warning' : 'error', isKeyErr ? 'Gemini API Key / Quota' : 'Processing Error', data.message, isKeyErr);
        return;
      }

      const parsed = data.result || {};
      if (parsed.intent === 'BACKGROUND_NOISE') {
        setMicState('error', 'Background noise detected. Please re-record in a quieter environment.', 'Ambient chatter or noise made the audio unreliable.');
        showAlert('error', 'Background Noise Detected', 'Background noise detected. Please re-record in a quieter environment.');
        return;
      }

      if (parsed.intent === 'UNCLEAR_AUDIO' || (typeof parsed.confidence === 'number' && parsed.confidence < 0.4)) {
        setMicState('error', 'Could not understand audio. Please re-record.', 'Could not extract clear job details without guessing.');
        showAlert('error', 'Unclear Audio', 'Could not understand audio. Please re-record.');
        return;
      }

      setMicState('idle', 'Tap Mic & Speak in Hindi, Marathi, Tamil, Hinglish, or English', 'Ready for next voice log or query');

      if (parsed.intent === 'QUERY_DATABASE') {
        renderQueryAnswer(parsed.queryResult || {});
      } else {
        openVerificationCard(parsed, sourceStt);
      }
    } catch {
      setMicState('error', 'Processing Failed', 'Could not reach Gemini NLP endpoint.');
      showAlert('error', 'Network Error', 'Failed to connect to the backend API.');
    }
  }

  // ==========================================================================
  // Customer Grouping Detection + Multiple Follow-ups Editor
  // ==========================================================================
  function findMatchingCustomer(name) {
    const clean = String(name || '').trim().toLowerCase().replace(/\s+ji$/i, '').trim();
    if (!clean || clean.length < 2) return null;
    const matches = jobs.filter(j => {
      const jClean = String(j.customerName || '').trim().toLowerCase().replace(/\s+ji$/i, '').trim();
      return jClean === clean || jClean.includes(clean) || clean.includes(jClean);
    });
    if (matches.length === 0) return null;
    const existingGroupId = matches.find(m => m.customerGroupId)?.customerGroupId || `grp_${matches[0].id}`;
    return {
      customerName: matches[0].customerName,
      groupId: existingGroupId,
      visitCount: matches.length
    };
  }

  function updateCustomerGroupPromptUI(name, existingJob) {
    const promptBox = $('customerGroupPrompt');
    const checkbox = $('confirmGroupCheckbox');
    if (existingJob && existingJob.customerGroupId) {
      pendingGroupMatch = { groupId: existingJob.customerGroupId, customerName: existingJob.customerName };
      promptBox.classList.add('hidden');
      checkbox.checked = true;
      return;
    }

    const match = findMatchingCustomer(name);
    if (match && (!existingJob || !existingJob.id)) {
      pendingGroupMatch = match;
      $('customerGroupPromptTitle').textContent = `Existing customer found: ${match.customerName}`;
      $('customerGroupPromptSub').textContent = `${match.visitCount} record(s) already in your diary. Confirm identity to group visits together.`;
      checkbox.checked = false;
      promptBox.classList.remove('hidden');
    } else {
      pendingGroupMatch = null;
      checkbox.checked = false;
      promptBox.classList.add('hidden');
    }
  }

  function renderFollowUpsEditor(list) {
    const editor = $('followUpsEditor');
    editor.innerHTML = '';
    const items = Array.isArray(list) && list.length > 0 ? list : [{ date: '', reason: '' }];

    items.forEach((fu, idx) => {
      const row = document.createElement('div');
      row.className = 'flex flex-col sm:flex-row items-stretch sm:items-center gap-2 follow-up-row';
      row.innerHTML = `
        <input type="date" value="${escapeHtml(fu.date || '')}" class="fu-date rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm sm:w-44" />
        <input type="text" value="${escapeHtml(fu.reason || '')}" placeholder="Reason (e.g. Servicing, Payment collection)" class="fu-reason flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm" />
        <button type="button" class="remove-fu-btn px-2.5 py-1.5 rounded-lg text-xs font-semibold text-red-600 hover:bg-red-50 border border-slate-200 ${items.length === 1 && idx === 0 ? 'opacity-50' : ''}">Remove</button>
      `;
      row.querySelector('.remove-fu-btn').onclick = () => {
        if (editor.querySelectorAll('.follow-up-row').length > 1) {
          row.remove();
        } else {
          row.querySelector('.fu-date').value = '';
          row.querySelector('.fu-reason').value = '';
        }
      };
      editor.appendChild(row);
    });
  }

  function collectFollowUpsFromEditor() {
    const rows = document.querySelectorAll('#followUpsEditor .follow-up-row');
    const out = [];
    rows.forEach(r => {
      const date = r.querySelector('.fu-date').value.trim();
      const reason = r.querySelector('.fu-reason').value.trim();
      if (date || reason) {
        out.push({ date, reason: reason || 'Follow-up' });
      }
    });
    return out;
  }

  function toggleCustomApplianceInput() {
    const isOther = $('vAppliance').value === 'Other';
    $('vCustomApplianceWrap').classList.toggle('hidden', !isOther);
    if (isOther) $('vCustomAppliance').focus();
  }

  // ==========================================================================
  // Pre-Save Confirmation Card
  // ==========================================================================
  function openVerificationCard(parsed, sourceStt, existingJob = null) {
    $('queryAnswerCard').classList.add('hidden');
    const card = $('verificationCard');
    card.classList.remove('hidden');

    const r = existingJob || parsed.record || {};
    editingJobId = existingJob && existingJob.id ? existingJob.id : null;

    $('vCustomerName').value = r.customerName || '';
    $('vPhone').value = r.phone || '';

    const rawApp = r.appliance || 'Refrigerator';
    if (STANDARD_APPLIANCES.includes(rawApp)) {
      $('vAppliance').value = rawApp;
      $('vCustomAppliance').value = '';
    } else {
      $('vAppliance').value = 'Other';
      $('vCustomAppliance').value = r.customAppliance || (rawApp !== 'Other' ? rawApp : '');
    }
    toggleCustomApplianceInput();

    $('vIssue').value = r.reportedIssue || '';
    $('vWork').value = r.workPerformed || '';
    $('vParts').value = Number(r.partsCost) || 0;
    $('vLabor').value = Number(r.laborCharge) || 0;

    const total = Number(r.totalAmount) || (Number(r.partsCost || 0) + Number(r.laborCharge || 0));
    $('vTotal').value = total;
    $('vPaid').value = Number(r.advancePaid) || 0;
    const bal = r.outstandingBalance !== undefined ? Number(r.outstandingBalance) : Math.max(0, total - Number(r.advancePaid || 0));
    $('vBalance').value = Math.max(0, bal);
    recalcVerificationTotals('init');
    $('vNotes').value = r.notes || '';
    card.dataset.sourceStt = sourceStt || r.sourceStt || 'voice';

    const followUps = getJobFollowUps(r);
    renderFollowUpsEditor(followUps);
    updateCustomerGroupPromptUI(r.customerName, existingJob);

    // Ambiguity banner
    const ambBanner = $('ambiguityBanner');
    const ambCands = $('ambiguityCandidates');
    ambCands.innerHTML = '';

    if (parsed && parsed.ambiguous) {
      ambBanner.classList.remove('hidden');
      $('ambiguityReason').textContent = parsed.ambiguityReason || 'Multiple customers or conflicting amounts were mentioned. Choose which entry to log first:';
      (parsed.candidates || []).forEach((c) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'px-3 py-1.5 rounded-lg bg-white border border-orange-400 text-xs font-bold text-orange-900 hover:bg-orange-50 shadow-sm';
        btn.textContent = `Log: ${c.customerName} (${c.appliance || 'Appliance'})`;
        btn.onclick = () => {
          $('vCustomerName').value = c.customerName || '';
          updateCustomerGroupPromptUI(c.customerName, null);
          if (c.appliance && STANDARD_APPLIANCES.includes(c.appliance)) {
            $('vAppliance').value = c.appliance;
          } else if (c.appliance) {
            $('vAppliance').value = 'Other';
            $('vCustomAppliance').value = c.appliance;
          }
          toggleCustomApplianceInput();
          if (c.summary) $('vNotes').value = c.summary;
          ambBanner.classList.add('hidden');
          showToast(`Selected ${c.customerName} — review fields and Confirm & Save`);
        };
        ambCands.appendChild(btn);
      });
    } else {
      ambBanner.classList.add('hidden');
    }

    if (window.lucide) lucide.createIcons();
    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function recalcVerificationTotals(sourceField) {
    const parts = Number($('vParts').value) || 0;
    const labor = Number($('vLabor').value) || 0;
    let total = Number($('vTotal').value) || 0;
    const paid = Number($('vPaid').value) || 0;

    if (sourceField === 'parts' || sourceField === 'labor') {
      total = parts + labor;
      $('vTotal').value = total;
    }
    const diff = total - paid;
    $('vBalance').value = Math.max(0, diff);
    const creditNote = $('vAdvanceCreditNote');
    if (creditNote) {
      if (diff < 0) {
        creditNote.textContent = `Advance credit: ${formatINR(Math.abs(diff))} (no pending balance)`;
        creditNote.classList.remove('hidden');
      } else {
        creditNote.classList.add('hidden');
      }
    }
  }

  // ==========================================================================
  // Query Answer Rendering + Sarvam AI TTS (with browser fallback)
  // ==========================================================================
  function renderQueryAnswer(qr) {
    $('verificationCard').classList.add('hidden');
    const card = $('queryAnswerCard');
    card.classList.remove('hidden');

    const answer = qr.notFound
      ? (qr.answer || 'The entry is not present in your diary.')
      : (qr.answer || 'Here is what I found in your diary.');

    if (currentTtsAudio) { currentTtsAudio.pause(); currentTtsAudio = null; }
    cachedTtsKey = '';
    cachedTtsUrl = '';
    $('queryAnswerText').textContent = answer;
    const list = $('queryMatchedList');
    list.innerHTML = '';

    const matchedIds = Array.isArray(qr.matchedJobIds) ? qr.matchedJobIds : [];
    const matched = getVisibleJobs().filter(j => matchedIds.includes(j.id));

    matched.forEach(j => {
      const fus = getJobFollowUps(j);
      const fuText = fus.map(f => `${f.date || 'TBD'}${f.reason ? ' (' + f.reason + ')' : ''}`).join(', ');
      const div = document.createElement('div');
      div.className = 'bg-white rounded-xl p-3 border border-blue-200 text-xs space-y-1 shadow-sm';
      div.innerHTML = `
        <div class="flex items-center justify-between font-bold text-slate-900">
          <span>${escapeHtml(j.customerName)} (${escapeHtml(j.appliance)})</span>
          <span class="${j.outstandingBalance > 0 ? 'text-red-600' : 'text-emerald-600'}">
            ${j.outstandingBalance > 0 ? 'Bal: ' + formatINR(j.outstandingBalance) : 'Paid'}
          </span>
        </div>
        <p class="text-slate-600">${escapeHtml(j.reportedIssue || j.workPerformed || 'Service record')}</p>
        ${fuText ? `<p class="text-blue-700 font-semibold">Follow-ups: ${escapeHtml(fuText)}</p>` : ''}
      `;
      list.appendChild(div);
    });

    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function setSpeakLoading(isLoading) {
    const btn = $('speakAnswerBtn');
    const icon = $('speakAnswerIcon');
    const label = $('speakAnswerLabel');
    if (!btn) return;
    btn.disabled = isLoading;
    if (isLoading) {
      icon.setAttribute('data-lucide', 'loader-2');
      label.textContent = 'Generating...';
      if (window.lucide) lucide.createIcons();
      const svg = btn.querySelector('svg');
      if (svg) svg.classList.add('animate-spin');
    } else {
      icon.setAttribute('data-lucide', 'volume-2');
      label.textContent = 'Listen (Sarvam)';
      if (window.lucide) lucide.createIcons();
    }
  }

  async function speakAnswer() {
    const text = $('queryAnswerText').textContent;
    if (!text) return;

    if (currentTtsAudio) {
      currentTtsAudio.pause();
      currentTtsAudio = null;
    }

    const { sarvamKey } = getBrowserSettings();
    const lang = $('sttLangSelect').value || 'hi-IN';
    const cacheKey = `${lang}|${text}`;

    // Instant replay from local cache while query card stays open
    if (cachedTtsKey === cacheKey && cachedTtsUrl) {
      currentTtsAudio = new Audio(cachedTtsUrl);
      await currentTtsAudio.play().catch(() => {});
      return;
    }

    if (sarvamKey || serverConfig.hasServerSarvamKey) {
      setSpeakLoading(true);
      try {
        const headers = { 'Content-Type': 'application/json' };
        if (sarvamKey) headers['x-sarvam-key'] = sarvamKey;

        const res = await fetch('/api/tts/sarvam', {
          method: 'POST',
          headers,
          body: JSON.stringify({ text, language_code: lang })
        });
        const data = await res.json();
        if (data.ok && data.audioBase64) {
          cachedTtsKey = cacheKey;
          cachedTtsUrl = `data:${data.mimeType || 'audio/mpeg'};base64,${data.audioBase64}`;
          currentTtsAudio = new Audio(cachedTtsUrl);
          await currentTtsAudio.play();
          return;
        }
      } catch {} finally {
        setSpeakLoading(false);
      }
    }

    // Fallback to browser speechSynthesis if Sarvam key is not set
    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = lang === 'auto' ? 'en-IN' : lang;
      window.speechSynthesis.speak(utter);
      if (!sarvamKey && !serverConfig.hasServerSarvamKey) {
        showToast('Add a Sarvam AI key in API Keys for natural Indian voice TTS (using browser fallback)');
      }
    } else {
      showToast('Text-to-speech unavailable');
    }
  }

  // ==========================================================================
  // Dashboard & Grouped Customer Rendering
  // ==========================================================================
  function renderSingleVisitHTML(j, today, isNested = false) {
    const isPending = j.outstandingBalance > 0;
    const fus = getJobFollowUps(j);
    const hasTodayFu = fus.some(f => f.date === today);

    const fuBadges = fus.length > 0
      ? fus.map(f => `<span class="inline-block text-[11px] font-semibold px-2 py-0.5 rounded-md ${f.date === today ? 'bg-emerald-100 text-emerald-800' : 'bg-blue-50 text-blue-700'} border border-blue-100">${escapeHtml(f.date || 'TBD')}${f.reason ? ' • ' + escapeHtml(f.reason) : ''}</span>`).join(' ')
      : '<span class="text-slate-400">None</span>';

    return `
      <div class="${isNested ? 'rounded-xl border border-slate-200 bg-white p-3.5' : ''}">
        <div class="flex flex-col sm:flex-row sm:items-start justify-between gap-2 pb-2.5 border-b border-slate-200/80">
          <div>
            <div class="flex flex-wrap items-center gap-2">
              ${isNested ? '' : `<h3 class="text-base font-bold text-slate-900">${escapeHtml(j.customerName)}</h3>`}
              <span class="text-xs font-semibold px-2 py-0.5 rounded-full bg-slate-200 text-slate-800">${escapeHtml(j.appliance)}</span>
              
              ${hasTodayFu ? '<span class="text-xs font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">Follow-up Today</span>' : ''}
            </div>
            ${!isNested && j.phone ? `<p class="text-xs text-slate-500 mt-0.5">Ph: ${escapeHtml(j.phone)}</p>` : ''}
          </div>
          <span class="text-sm font-extrabold px-2.5 py-1 rounded-lg self-start ${isPending ? 'bg-red-100 text-red-700' : 'bg-emerald-100 text-emerald-700'}">
            ${isPending ? `Balance: ${formatINR(j.outstandingBalance)}` : 'Settled (₹0)'}
          </span>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 py-2.5 text-xs sm:text-sm">
          <div><span class="font-semibold text-slate-500">Issue:</span> <span class="text-slate-800">${escapeHtml(j.reportedIssue || '—')}</span></div>
          <div><span class="font-semibold text-slate-500">Work Done:</span> <span class="text-slate-800">${escapeHtml(j.workPerformed || '—')}</span></div>
        </div>

        <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 p-2.5 rounded-lg bg-slate-50 border border-slate-200 text-xs">
          <div><span class="block text-slate-400">Parts</span><span class="font-bold text-slate-800">${formatINR(j.partsCost)}</span></div>
          <div><span class="block text-slate-400">Labor</span><span class="font-bold text-slate-800">${formatINR(j.laborCharge)}</span></div>
          <div><span class="block text-slate-400">Total</span><span class="font-bold text-slate-900">${formatINR(j.totalAmount)}</span></div>
          <div><span class="block text-slate-400">Paid</span><span class="font-bold text-emerald-700">${formatINR(j.advancePaid)}</span></div>
        </div>

        <div class="mt-2.5 flex flex-wrap items-center gap-1.5 text-xs">
          <span class="font-semibold text-slate-500">Follow-ups:</span>
          ${fuBadges}
        </div>

        ${j.notes ? `<p class="text-xs text-slate-500 mt-2 italic">Note: ${escapeHtml(j.notes)}</p>` : ''}

        <div class="flex flex-wrap items-center justify-end gap-2 mt-3">
          ${isPending ? `<button type="button" data-action="settle" data-id="${escapeHtml(j.id)}" class="px-3 py-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 text-xs font-semibold border border-emerald-200 transition">Mark Paid</button>` : ''}
          <button type="button" data-action="edit" data-id="${escapeHtml(j.id)}" class="px-3 py-1.5 rounded-lg bg-white hover:bg-slate-100 text-slate-700 text-xs font-semibold border border-slate-300 transition">Edit</button>
          <button type="button" data-action="delete" data-id="${escapeHtml(j.id)}" class="px-3 py-1.5 rounded-lg bg-white hover:bg-red-50 text-red-600 text-xs font-semibold border border-slate-200 transition">Delete</button>
        </div>
      </div>
    `;
  }

  function renderAll() {
    const today = todayIso();
    const visible = getVisibleJobs();

    // Summary stats (reflecting demo toggle!)
    const activeCount = visible.filter(j => {
      const fus = getJobFollowUps(j);
      return j.outstandingBalance > 0 || fus.some(f => f.date && f.date >= today);
    }).length;
    const totalOutstanding = visible.reduce((acc, j) => acc + (Number(j.outstandingBalance) || 0), 0);
    const followUpsToday = visible.filter(j => getJobFollowUps(j).some(f => f.date === today)).length;

    $('statActiveJobs').textContent = activeCount;
    $('statOutstanding').textContent = formatINR(totalOutstanding);
    $('statFollowUpsToday').textContent = followUpsToday;

    // Filters
    const search = ($('filterSearch').value || '').trim().toLowerCase();
    const balFilter = $('filterBalance').value;
    const fuFilter = $('filterFollowUp').value;
    const appFilter = $('filterAppliance').value;

    const filtered = visible.filter(j => {
      const fus = getJobFollowUps(j);
      if (search) {
        const fuText = fus.map(f => f.reason).join(' ');
        const hay = `${j.customerName} ${j.appliance} ${j.reportedIssue} ${j.workPerformed} ${j.notes} ${j.phone} ${fuText}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      if (balFilter === 'pending' && !(j.outstandingBalance > 0)) return false;
      if (balFilter === 'settled' && j.outstandingBalance > 0) return false;
      if (appFilter !== 'all') {
        if (appFilter === 'Other') {
          if (STANDARD_APPLIANCES.includes(j.appliance)) return false;
        } else if (j.appliance !== appFilter) {
          return false;
        }
      }
      if (fuFilter === 'today' && !fus.some(f => f.date === today)) return false;
      if (fuFilter === 'upcoming' && !fus.some(f => f.date && f.date >= today)) return false;
      if (fuFilter === 'overdue' && (!fus.some(f => f.date && f.date < today) || j.outstandingBalance <= 0)) return false;
      return true;
    });

    const container = $('jobsList');
    container.innerHTML = '';

    if (filtered.length === 0) {
      container.innerHTML = `
        <div class="text-center py-8 px-4 rounded-xl bg-slate-50 border border-dashed border-slate-300 text-slate-500 text-sm">
          No matching job records found. Tap the microphone above to log a new job or adjust your filters.
        </div>
      `;
      return;
    }

    // Group records that share a confirmed customerGroupId (>1 entry) into a unified customer card
    const groupedBuckets = new Map();
    const displayUnits = [];

    filtered.forEach(j => {
      if (j.customerGroupId) {
        if (!groupedBuckets.has(j.customerGroupId)) {
          const bucket = { type: 'group', groupId: j.customerGroupId, items: [] };
          groupedBuckets.set(j.customerGroupId, bucket);
          displayUnits.push(bucket);
        }
        groupedBuckets.get(j.customerGroupId).items.push(j);
      } else {
        displayUnits.push({ type: 'single', item: j });
      }
    });

    displayUnits.forEach(unit => {
      if (unit.type === 'group' && unit.items.length > 1) {
        const primary = unit.items[0];
        const totalBal = unit.items.reduce((s, x) => s + (Number(x.outstandingBalance) || 0), 0);
        const card = document.createElement('article');
        card.className = 'rounded-2xl border-2 border-slate-300 bg-slate-100/70 p-4 space-y-3 shadow-xs';
        card.innerHTML = `
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-slate-200">
            <div>
              <div class="flex flex-wrap items-center gap-2">
                <h3 class="text-base font-extrabold text-slate-900">${escapeHtml(primary.customerName)}</h3>
                <span class="text-xs font-bold px-2.5 py-0.5 rounded-full bg-blue-100 text-blue-800">${unit.items.length} Grouped Visits</span>
              </div>
              ${primary.phone ? `<p class="text-xs text-slate-500 mt-0.5">Ph: ${escapeHtml(primary.phone)}</p>` : ''}
            </div>
            <span class="text-sm font-extrabold px-3 py-1 rounded-lg self-start ${totalBal > 0 ? 'bg-red-100 text-red-700' : 'bg-emerald-100 text-emerald-700'}">
              ${totalBal > 0 ? `Combined Balance: ${formatINR(totalBal)}` : 'All Settled (₹0)'}
            </span>
          </div>
          <div class="space-y-2.5">
            ${unit.items.map(item => renderSingleVisitHTML(item, today, true)).join('')}
          </div>
        `;
        container.appendChild(card);
      } else {
        const j = unit.type === 'group' ? unit.items[0] : unit.item;
        const card = document.createElement('article');
        card.className = 'rounded-xl border border-slate-200 bg-slate-50/50 hover:bg-white p-4 transition shadow-xs';
        card.innerHTML = renderSingleVisitHTML(j, today, false);
        container.appendChild(card);
      }
    });
  }

  // ==========================================================================
  // API Keys & Mark Paid Modals
  // ==========================================================================
  function openKeysModal() {
    const { geminiKey, geminiModel, sarvamKey } = getBrowserSettings();
    $('inputGeminiKey').value = geminiKey;
    $('inputGeminiModel').value = geminiModel;
    $('inputSarvamKey').value = sarvamKey;
    updateKeysStatusUI();
    $('keysModal').classList.remove('hidden');
  }

  function closeKeysModal() {
    $('keysModal').classList.add('hidden');
  }

  function openConfirmPaidModal(job) {
    pendingMarkPaidId = job.id;
    $('confirmPaidMsg').textContent = `Are you sure you want to mark ${formatINR(job.outstandingBalance)} from ${job.customerName} as paid?`;
    $('confirmPaidModal').classList.remove('hidden');
  }

  function closeConfirmPaidModal() {
    pendingMarkPaidId = null;
    $('confirmPaidModal').classList.add('hidden');
  }

  function openConfirmDeleteModal(job) {
    pendingDeleteId = job.id;
    $('confirmDeleteMsg').textContent = `Are you sure you want to delete ${job.customerName}'s ${job.appliance} entry? This cannot be undone.`;
    $('confirmDeleteModal').classList.remove('hidden');
  }

  function closeConfirmDeleteModal() {
    pendingDeleteId = null;
    $('confirmDeleteModal').classList.add('hidden');
  }

  // ==========================================================================
  // Event Listeners
  // ==========================================================================
  function bindEvents() {
    $('micButton').addEventListener('click', handleMicClick);

    $('modeLogBtn').addEventListener('click', () => {
      intentMode = 'auto';
      $('modeLogBtn').className = 'px-3.5 py-1.5 rounded-lg text-xs sm:text-sm font-semibold bg-white text-slate-900 shadow-sm transition';
      $('modeQueryBtn').className = 'px-3.5 py-1.5 rounded-lg text-xs sm:text-sm font-semibold text-slate-600 hover:text-slate-900 transition';
    });

    $('modeQueryBtn').addEventListener('click', () => {
      intentMode = 'query';
      $('modeQueryBtn').className = 'px-3.5 py-1.5 rounded-lg text-xs sm:text-sm font-semibold bg-white text-slate-900 shadow-sm transition';
      $('modeLogBtn').className = 'px-3.5 py-1.5 rounded-lg text-xs sm:text-sm font-semibold text-slate-600 hover:text-slate-900 transition';
    });

    $('sttEngineSelect').addEventListener('change', (e) => {
      const val = e.target.value;
      $('wisprBox').classList.toggle('hidden', val !== 'wispr');
      $('sttLangSelect').classList.toggle('hidden', val === 'wispr');
    });

    $('wisprParseBtn').addEventListener('click', () => {
      const txt = $('wisprTextarea').value.trim();
      if (!txt) {
        showAlert('error', 'Empty Dictation', 'Please dictate with Wispr Flow or type a note first.');
        return;
      }
      processTranscriptWithGemini(txt, 'wispr_flow');
    });

    $('editTranscriptBtn').addEventListener('click', () => {
      $('wisprBox').classList.remove('hidden');
      $('wisprTextarea').value = lastTranscript;
      $('wisprTextarea').focus();
    });

    document.querySelectorAll('.sample-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        const sample = btn.getAttribute('data-sample');
        $('wisprTextarea').value = sample;
        processTranscriptWithGemini(sample, 'sample');
      });
    });

    // Verification form interactions
    $('vAppliance').addEventListener('change', toggleCustomApplianceInput);
    $('vCustomerName').addEventListener('blur', () => {
      if (!editingJobId) updateCustomerGroupPromptUI($('vCustomerName').value, null);
    });

    $('addFollowUpBtn').addEventListener('click', () => {
      const current = collectFollowUpsFromEditor();
      current.push({ date: '', reason: '' });
      renderFollowUpsEditor(current);
    });

    ['vParts', 'vLabor', 'vTotal', 'vPaid'].forEach(id => {
      $(id).addEventListener('input', () => {
        const src = id === 'vParts' ? 'parts' : id === 'vLabor' ? 'labor' : 'other';
        recalcVerificationTotals(src);
      });
    });

    $('verifyForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const partsCost = Number($('vParts').value) || 0;
      const laborCharge = Number($('vLabor').value) || 0;
      const totalAmount = Number($('vTotal').value) || 0;
      const advancePaid = Number($('vPaid').value) || 0;
      const outstandingBalance = Math.max(0, Number($('vBalance').value) || 0);

      const selectedApp = $('vAppliance').value;
      const customApp = $('vCustomAppliance').value.trim();
      const finalAppliance = selectedApp === 'Other' ? (customApp || 'Other') : selectedApp;

      const followUps = collectFollowUpsFromEditor();
      const dated = followUps.filter(f => f.date).map(f => f.date).sort();
      const primaryFollowUpDate = dated[0] || '';

      const existing = editingJobId ? jobs.find(j => j.id === editingJobId) : null;
      let customerGroupId = existing ? (existing.customerGroupId || '') : '';
      if (!existing && pendingGroupMatch && $('confirmGroupCheckbox').checked) {
        customerGroupId = pendingGroupMatch.groupId;
        // Ensure existing matching records also share the groupId so they unify cleanly
        const matchClean = pendingGroupMatch.customerName.toLowerCase().replace(/\s+ji$/i, '').trim();
        jobs = jobs.map(j => {
          const jc = (j.customerName || '').toLowerCase().replace(/\s+ji$/i, '').trim();
          if (jc === matchClean && !j.customerGroupId) {
            return { ...j, customerGroupId };
          }
          return j;
        });
      }

      const job = {
        id: editingJobId || `job_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        customerName: $('vCustomerName').value.trim() || 'Unknown Customer',
        customerGroupId,
        phone: $('vPhone').value.trim(),
        appliance: finalAppliance,
        reportedIssue: $('vIssue').value.trim(),
        workPerformed: $('vWork').value.trim(),
        partsCost,
        laborCharge,
        totalAmount,
        advancePaid,
        outstandingBalance,
        followUpDate: primaryFollowUpDate,
        followUpLabel: followUps[0]?.reason || '',
        followUps,
        notes: $('vNotes').value.trim(),
        status: outstandingBalance <= 0 && followUps.length === 0 ? 'completed' : 'active',
        sourceStt: $('verificationCard').dataset.sourceStt || 'voice',
        isDemo: existing ? isDemoJob(existing) : false,
        createdAt: existing ? existing.createdAt : new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };

      await persistJob(job, Boolean(editingJobId));
      $('verificationCard').classList.add('hidden');
      editingJobId = null;
      pendingGroupMatch = null;
      showToast('Job saved to diary!');
    });

    $('discardVerifyBtn').addEventListener('click', () => {
      $('verificationCard').classList.add('hidden');
      editingJobId = null;
    });
    $('cancelVerifyBtn').addEventListener('click', () => {
      $('verificationCard').classList.add('hidden');
      editingJobId = null;
    });

    $('closeQueryBtn').addEventListener('click', () => { $('queryAnswerCard').classList.add('hidden'); if (currentTtsAudio) { currentTtsAudio.pause(); currentTtsAudio = null; } cachedTtsKey = ''; cachedTtsUrl = ''; });
    $('speakAnswerBtn').addEventListener('click', speakAnswer);



    // Dashboard actions & filters
    $('addManualBtn').addEventListener('click', () => {
      openVerificationCard({ ambiguous: false }, 'manual', {
        id: null,
        customerName: '',
        appliance: 'Refrigerator',
        partsCost: 0,
        laborCharge: 0,
        totalAmount: 0,
        advancePaid: 0,
        outstandingBalance: 0,
        followUps: []
      });
      editingJobId = null;
    });

    ['filterSearch', 'filterBalance', 'filterFollowUp', 'filterAppliance'].forEach(id => {
      $(id).addEventListener('input', renderAll);
      $(id).addEventListener('change', renderAll);
    });

    $('jobsList').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const id = btn.getAttribute('data-id');
      const action = btn.getAttribute('data-action');
      const job = jobs.find(j => j.id === id);
      if (!job) return;

      if (action === 'delete') {
        openConfirmDeleteModal(job);
      } else if (action === 'edit') {
        openVerificationCard({ ambiguous: false }, job.sourceStt, job);
      } else if (action === 'settle') {
        openConfirmPaidModal(job);
      }
    });

    // Delete Confirmation Modal
    $('cancelDeleteBtn').addEventListener('click', closeConfirmDeleteModal);
    $('confirmDeleteBtn').addEventListener('click', async () => {
      if (!pendingDeleteId) return;
      const idToDelete = pendingDeleteId;
      closeConfirmDeleteModal();
      await deleteJob(idToDelete);
    });

    // Mark Paid Confirmation Modal
    $('cancelMarkPaidBtn').addEventListener('click', closeConfirmPaidModal);
    $('confirmMarkPaidBtn').addEventListener('click', async () => {
      if (!pendingMarkPaidId) return;
      const job = jobs.find(j => j.id === pendingMarkPaidId);
      closeConfirmPaidModal();
      if (!job) return;
      const updated = {
        ...job,
        advancePaid: job.totalAmount,
        outstandingBalance: 0,
        status: getJobFollowUps(job).length > 0 ? 'active' : 'completed',
        updatedAt: new Date().toISOString()
      };
      await persistJob(updated, true);
      showToast(`Marked ${job.customerName}'s balance as paid`);
    });

    // API Keys & Model Modal
    $('openKeysBtn').addEventListener('click', openKeysModal);
    $('closeKeysModalBtn').addEventListener('click', closeKeysModal);
    $('cancelKeysBtn').addEventListener('click', closeKeysModal);
    $('saveKeysBtn').addEventListener('click', () => {
      try {
        localStorage.setItem(STORAGE_KEYS.GEMINI_KEY, $('inputGeminiKey').value.trim());
        localStorage.setItem(STORAGE_KEYS.GEMINI_MODEL, $('inputGeminiModel').value);
        localStorage.setItem(STORAGE_KEYS.SARVAM_KEY, $('inputSarvamKey').value.trim());
      } catch {}
      updateKeysStatusUI();
      closeKeysModal();
      hideAlert();
      setMicState('idle', 'Tap Mic & Speak in Hindi, Marathi, Tamil, Hinglish, or English', 'Settings updated');
      showToast('API keys & model saved');
    });
    $('clearKeysBtn').addEventListener('click', () => {
      try {
        localStorage.removeItem(STORAGE_KEYS.GEMINI_KEY);
        localStorage.removeItem(STORAGE_KEYS.SARVAM_KEY);
      } catch {}
      $('inputGeminiKey').value = '';
      $('inputSarvamKey').value = '';
      updateKeysStatusUI();
      showToast('Browser API keys cleared');
    });
  }

  // Boot
  window.addEventListener('DOMContentLoaded', () => {
    if (window.lucide) lucide.createIcons();
    bindEvents();
    loadInitialData();
  });
})();

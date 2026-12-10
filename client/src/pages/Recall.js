import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { motion, AnimatePresence } from 'motion/react';
import { userAPI, aiAPI } from '../services/api';
import { GuajiMascot } from '../components/GuajiMascot';
import { createRecallManualRecording } from '../utils/recallManualRecording';
import { getLocalDateKey, toRecallSentences } from '../utils/dailyTaskMaterial';

// Per-sentence flow on /recall:
//   1. READ aloud while cue is visible        → produces a "read" score
//   2. RECITE from memory while cue is hidden → produces a "recite" score
//   3. Both scores ≥ threshold → 下一句 unlocks
//
// Each step owns one explicit recording; only a manual stop submits it for ASR.

const SIMILARITY_THRESHOLD = 0.6;
const MATERIAL_TIMEOUT_MS = 18000;

const LANG_TABLE = {
  english:    { bcp47: 'en-US', code: 'en' },
  chinese:    { bcp47: 'zh-CN', code: 'zh' },
  japanese:   { bcp47: 'ja-JP', code: 'ja' },
  korean:     { bcp47: 'ko-KR', code: 'ko' },
  french:     { bcp47: 'fr-FR', code: 'fr' },
  spanish:    { bcp47: 'es-ES', code: 'es' },
  german:     { bcp47: 'de-DE', code: 'de' },
  portuguese: { bcp47: 'pt-PT', code: 'pt' },
  russian:    { bcp47: 'ru-RU', code: 'ru' },
  italian:    { bcp47: 'it-IT', code: 'it' },
  arabic:     { bcp47: 'ar-SA', code: 'ar' },
};

export function resolveLang(raw) {
  if (!raw) return { bcp47: 'en-US', code: 'en' };
  const k = String(raw).trim().toLowerCase();
  if (['ja', 'ja-jp', 'jp'].includes(k)) return LANG_TABLE.japanese;
  return LANG_TABLE[k] || { bcp47: 'en-US', code: 'en' };
}

function normalize(s) {
  return (s || '')
    .toLowerCase()
    .replace(/[\p{P}\p{S}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function similarity(a, b) {
  a = normalize(a);
  b = normalize(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const m = a.length, n = b.length;
  const dp = Array(n + 1);
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1]
        ? prev
        : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return 1 - dp[n] / Math.max(m, n);
}

// Per-sentence record: which steps passed, last score, last transcript, peek count.
// Indexed by sentence idx. Default-shaped when missing.
const emptyRow = () => ({ read: null, recite: null, lastText: '', peek: 0 });

function Recall() {
  const navigate = useNavigate();
  const { t } = useTranslation();

  const [loading, setLoading] = useState(true);
  const [scenario, setScenario] = useState(null);
  const [sentences, setSentences] = useState([]);
  const [targetLang, setTargetLang] = useState({ bcp47: 'en-US', code: 'en' });
  const [idx, setIdx] = useState(0);
  const [rows, setRows] = useState({}); // { [idx]: { read, recite, lastText, peek } }
  const [recordingFor, setRecordingFor] = useState(null); // 'read' | 'recite' | null
  const [isPeeking, setIsPeeking] = useState(false);
  const [recognitionUnavailable, setRecognitionUnavailable] = useState(false);
  const [recordingError, setRecordingError] = useState('');
  const [recognizing, setRecognizing] = useState(false);
  const [materialError, setMaterialError] = useState('');
  const [synthesizing, setSynthesizing] = useState(false); // 试听 TTS 合成中
  const [previewError, setPreviewError] = useState('');
  const previewAudioRef = useRef(null);
  const previewUrlRef = useRef(null);
  const previewSequenceRef = useRef(0);
  const previewAbortRef = useRef(null);
  const stopPreview = useCallback(() => {
    ++previewSequenceRef.current;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    const audio = previewAudioRef.current;
    if (audio) {
      audio.onended = audio.onerror = null;
      try { audio.pause(); } catch {}
    }
    previewAudioRef.current = null;
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
    previewUrlRef.current = null;
  }, []);
  const [alreadyCompleted, setAlreadyCompleted] = useState(false);
  const [switchCount, setSwitchCount] = useState(0);
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState('');
  const FREE_SWITCH_LIMIT = 3;

  // Freeze the step until explicit stop has drained the last ASR result.
  const activeStepRef = useRef(null);

  const recognitionRef = useRef(null);
  const cancelRecording = useCallback(() => {
    recognitionRef.current?.cancel();
    recognitionRef.current = null;
    activeStepRef.current = null;
    setRecordingFor(null);
    setRecognizing(false);
    setRecordingError('');
  }, []);
  useEffect(() => () => recognitionRef.current?.cancel(), []);
  const recallAbortRef = useRef(null);
  const [retryVariant, setRetryVariant] = useState(null);
  const [failedSwitch, setFailedSwitch] = useState(false);

  const loadScenario = useCallback(async (knownVariant = null, previousCount = null) => {
    const switchSet = previousCount !== null || (knownVariant !== null && alreadyCompleted);
    recallAbortRef.current?.abort();
    const controller = new AbortController();
    recallAbortRef.current = controller;
    const { signal } = controller;
    let variant = knownVariant;
    const deadline = setTimeout(() => {
      if (signal.aborted) return;
      controller.abort();
      if (switchSet) {
        setFailedSwitch(true);
        setRetryVariant(variant);
        setSwitchError('recall.load_timeout');
      } else {
        setRetryVariant(variant);
        setMaterialError('recall.load_timeout');
      }
      setLoading(false);
      setSwitching(false);
    }, MATERIAL_TIMEOUT_MS);
    setMaterialError('');
    setSwitchError('');
    setFailedSwitch(false);
    if (switchSet) setSwitching(true);
    else setLoading(true);

    try {
      if (variant === null) {
        let data;
        try {
          const response = previousCount !== null
            ? await userAPI.incrementRecallSwitch({ expectedCount: previousCount, signal })
            : await userAPI.getRecallDailyState({ signal });
          data = response?.data || response;
          if (!Number.isInteger(data?.switch_count) || data.switch_count < 0) {
            throw new Error('Invalid daily switch count');
          }
        } catch (error) {
          if (!signal.aborted && !switchSet && localStorage.getItem(`recall_completed_${getLocalDateKey()}`) === 'true') {
            setAlreadyCompleted(true);
            return;
          }
          throw error;
        }
        if (signal.aborted) return;
        variant = data.switch_count;
        setSwitchCount(variant);
        if (!switchSet && data.completed) {
          setAlreadyCompleted(true);
          return;
        }
      }

      const response = await aiAPI.getDailyRecall(variant, { signal });
      if (signal.aborted) return;
      const material = response?.data || response;
      const next = toRecallSentences(material?.sentences);
      if (!next.length) throw new Error('No daily recall material');

      let language = material.target_language;
      if (!language) {
        // Compatibility for older generated payloads during rollout.
        const goal = await userAPI.getActiveGoal({ signal });
        if (signal.aborted) return;
        language = (goal?.goal || goal)?.target_language;
      }
      cancelRecording();
      stopPreview();
      setSynthesizing(false);
      setPreviewError('');
      setTargetLang(resolveLang(language));
      setScenario({ title: material.scenario || material.topic });
      setSentences(next);
      setIdx(0);
      setRows({});
      setIsPeeking(false);
      setAlreadyCompleted(false);
      setRetryVariant(null);
    } catch {
      if (signal.aborted) return;
      setRetryVariant(variant);
      if (switchSet) {
        setFailedSwitch(true);
        setSwitchError('recall.load_failed');
      } else {
        setMaterialError('recall.load_failed');
      }
    } finally {
      clearTimeout(deadline);
      if (!signal.aborted) {
        setLoading(false);
        setSwitching(false);
      }
      controller.abort();
    }
  }, [alreadyCompleted, cancelRecording, stopPreview]);

  // Completion changes during practice must not trigger another initial load.
  const initialLoad = useRef(loadScenario).current;
  useEffect(() => {
    initialLoad();
    return () => recallAbortRef.current?.abort();
  }, [initialLoad]);

  const handleSwitchScenario = () => {
    if (switching || (recallAbortRef.current && !recallAbortRef.current.signal.aborted)) return;
    if (failedSwitch && retryVariant !== null) loadScenario(retryVariant);
    else loadScenario(null, switchCount);
  };

  const currentSentence = sentences[idx] || '';
  const totalSentences = sentences.length;
  const isLast = idx >= totalSentences - 1;
  const row = rows[idx] || emptyRow();
  const readPassed = (row.read ?? 0) >= SIMILARITY_THRESHOLD;
  const recitePassed = (row.recite ?? 0) >= SIMILARITY_THRESHOLD;
  const canAdvance = readPassed && recitePassed;
  const canGoNext = canAdvance;

  // Freeze sentence and step for the entire explicit recording, including
  // browser recognition restarts and the final result delivered after stop.
  const startRecord = (step) => {
    if (activeStepRef.current) return;
    stopPreview();
    setSynthesizing(false);
    setPreviewError('');
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      setRecognitionUnavailable(true);
      return;
    }
    const i = idx;
    const target = currentSentence;
    setRecordingError('');
    // A failed retry must not display the previous attempt's score/transcript.
    setRows(prev => ({
      ...prev, [i]: { ...(prev[i] || emptyRow()), [step]: null, lastText: '' },
    }));
    setRecognizing(false);
    activeStepRef.current = step;
    setRecordingFor(step);
    recognitionRef.current = createRecallManualRecording({
      language: targetLang.code, transcribe: aiAPI.transcribeRecall,
      onComplete: transcript => setRows(prev => ({
        ...prev, [i]: { ...(prev[i] || emptyRow()), [step]: similarity(transcript, target), lastText: transcript },
      })),
      onStopping: () => setRecognizing(true),
      // Only event metadata, never transcripts or recorded audio.
      onDiagnostic: metadata => console.info('[Recall ASR]', metadata),
      onError: error => setRecordingError(error || 'unknown'),
      onEnd: () => { activeStepRef.current = null; setRecordingFor(null); setRecognizing(false); },
    });
  };

  const stopRecord = () => {
    recognitionRef.current?.stop();
  };

  const goPrev = () => {
    if (idx <= 0) return;
    cancelRecording();
    stopPreview();
    setSynthesizing(false);
    setPreviewError('');
    setIdx(idx - 1);
    setIsPeeking(false);
    setRecordingFor(null);
  };

  const goNext = () => {
    if (!canGoNext) return;
    cancelRecording();
    stopPreview();
    setSynthesizing(false);
    setPreviewError('');
    if (isLast) {
      setAlreadyCompleted(true);
      // Persist completion to backend; localStorage stays as offline fallback.
      (async () => {
        try {
          await userAPI.markRecallComplete();
        } catch (e) {
          console.warn('[Recall] markRecallComplete failed, fallback to localStorage:', e);
          const today = getLocalDateKey();
          try { localStorage.setItem(`recall_completed_${today}`, 'true'); } catch {}
        }
      })();
      return;
    }
    setIdx(idx + 1);
    setIsPeeking(false);
    setRecordingFor(null);
  };

  // Peek during recitation only. Increments a per-sentence counter, but does
  // NOT alter scores — it's a read-only override of the masking layer.
  const startPeek = () => {
    if (!readPassed) return;
    if (isPeeking) return;
    setRows(rs => {
      const cur = rs[idx] || emptyRow();
      return { ...rs, [idx]: { ...cur, peek: cur.peek + 1 } };
    });
    setIsPeeking(true);
  };
  const endPeek = () => setIsPeeking(false);

  // 试听：合成并播放当前句的目标语言发音（复用 /tts 端点）。
  // 仅在跟读阶段（台词可见）提供，避免背诵遮挡阶段变相泄露答案。
  const playPreview = async () => {
    if (synthesizing || !currentSentence || activeStepRef.current) return;
    stopPreview();
    const sequence = previewSequenceRef.current;
    const controller = new AbortController();
    previewAbortRef.current = controller;
    setPreviewError('');
    setSynthesizing(true);
    try {
      const blob = await aiAPI.tts(currentSentence, 'Serena', { signal: controller.signal });
      if (sequence !== previewSequenceRef.current) return;
      const url = URL.createObjectURL(blob);
      previewUrlRef.current = url;
      const audio = new Audio(url);
      previewAudioRef.current = audio;
      const release = () => {
        if (previewUrlRef.current === url) {
          URL.revokeObjectURL(url);
          previewUrlRef.current = null;
        }
        if (previewAudioRef.current === audio) previewAudioRef.current = null;
      };
      audio.onended = release;
      audio.onerror = () => {
        release();
        if (sequence === previewSequenceRef.current) setPreviewError('recall.play_failed');
      };
      await audio.play();
    } catch (e) {
      if (sequence === previewSequenceRef.current) {
        stopPreview();
        setSynthesizing(false);
        setPreviewError('recall.preview_failed');
      }
    } finally {
      if (sequence === previewSequenceRef.current) setSynthesizing(false);
    }
  };

  // 切换句子或卸载时停掉试听并释放 Blob URL。
  useEffect(() => () => stopPreview(), [idx, stopPreview]);

  // Manual fallback when Web Speech is unavailable. Still requires two
  // independent "manual pass" presses — one per step — so the user cannot
  // collapse the flow into a single click.
  const manualPass = (step) => {
    setRows(prev => {
      const cur = prev[idx] || emptyRow();
      return { ...prev, [idx]: { ...cur, [step]: 1 } };
    });
  };

  const progressLabel = useMemo(() => {
    if (totalSentences === 0) return '';
    return `${idx + 1} / ${totalSentences}`;
  }, [idx, totalSentences]);

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center h-screen bg-background-light">
        <GuajiMascot state="idle" size={140} />
        <p role="status" className="mt-4 text-sm text-slate-500">{t('recall.loading')}</p>
      </div>
    );
  }

  if (materialError && totalSentences === 0) {
    return (
      <div className="flex flex-col items-center justify-center h-screen px-6 bg-background-light">
        <p role="alert" className="text-sm text-red-600">{t(materialError)}</p>
        <button onClick={() => loadScenario(retryVariant)} className="mt-4 px-5 py-2 rounded-xl bg-primary text-white">{t('recall.retry_load')}</button>
        <button onClick={() => navigate('/discovery')} className="mt-4">{t('recall.back_home')}</button>
      </div>
    );
  }

  if (alreadyCompleted) {
    const canSwitch = failedSwitch || switchCount < FREE_SWITCH_LIMIT;
    return (
      <div className="flex flex-col items-center justify-center h-screen px-6 text-center bg-background-light">
        <div style={{ fontSize: 56 }}>🎉</div>
        <h2 className="mt-3 text-lg font-semibold text-slate-800">{t('recall.completed')}</h2>
        <p className="mt-2 text-sm text-slate-500">
          {scenario?.title ? t('recall.completed_scenario', { title: scenario.title }) : t('recall.completed_set')}
        </p>
        {canSwitch ? (
          <button
            onClick={handleSwitchScenario}
            disabled={switching}
            className="mt-5 px-5 py-2.5 rounded-xl text-white text-sm font-semibold"
            style={{ background: 'linear-gradient(135deg, #637FF1, #a47af6)' }}
          >
            {switching ? t('recall.switch_loading') : failedSwitch ? t('recall.retry_load') : t('recall.switch_set', { remaining: FREE_SWITCH_LIMIT - switchCount })}
          </button>
        ) : (
          <p className="mt-4 text-xs text-slate-400">{t('recall.switch_limit', { limit: FREE_SWITCH_LIMIT })}</p>
        )}
        {switchError && <p role="alert" className="mt-3 text-xs text-red-600">{t(switchError)}</p>}
        <button onClick={() => navigate('/discovery')} className="mt-3 px-5 py-2 rounded-xl bg-slate-100 text-slate-700 text-sm font-semibold">
          {t('recall.back_home')}
        </button>
      </div>
    );
  }

  if (totalSentences === 0) {
    return (
      <div className="flex flex-col items-center justify-center h-screen px-6 text-center bg-background-light">
        <div style={{ fontSize: 56 }}>🌿</div>
        <h2 className="mt-3 text-lg font-semibold text-slate-800">{t('recall.empty_title')}</h2>
        <p className="mt-2 text-sm text-slate-500">{t('recall.empty_hint')}</p>
        <button onClick={() => navigate('/discovery')} className="mt-6 px-5 py-2 rounded-xl bg-primary text-white text-sm font-semibold">
          {t('recall.back_home')}
        </button>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-screen max-w-lg mx-auto bg-background-light relative">
      {/* Header */}
      <header className="shrink-0 flex items-center gap-3 px-4 py-3 bg-white border-b border-slate-200">
        <button
          onClick={() => navigate('/discovery')}
          aria-label={t('recall.exit')}
          className="w-9 h-9 rounded-full bg-slate-100 hover:bg-slate-200 flex items-center justify-center"
        >
          <span className="text-lg text-slate-600">×</span>
        </button>
        <div className="flex-1 min-w-0">
          <h1 className="text-sm font-semibold text-slate-800 truncate">
            {scenario?.title ? t('recall.title_with_scenario', { title: scenario.title }) : t('recall.title')}
          </h1>
        </div>
        <span className="text-xs font-semibold text-slate-500 tabular-nums">{progressLabel}</span>
      </header>

      <section className="flex-1 px-5 pt-6 pb-6 overflow-y-auto">
        <AnimatePresence mode="wait">
          <motion.div
            key={idx}
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -12 }}
            transition={{ duration: 0.22 }}
            className="bg-white rounded-3xl shadow-md border border-slate-100 p-5 space-y-5"
          >
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium"
                    style={{ background: '#637FF115', color: '#637FF1' }}>
                <span>📝</span>{t('recall.cue_card')}
              </span>
            </div>

            {/* Step 1: READ aloud (cue visible). Once passed, collapse to a
                tiny summary so the original sentence isn't sitting above the
                masked Step 2 acting as a free peek for the user. */}
            <StepBlock
              stepNumber={1}
              title={t('recall.read_title')}
              hint={t('recall.read_hint')}
              passed={readPassed}
              collapsed={readPassed}
              score={row.read}
            >
              <div className="flex items-start gap-2">
                <p className="flex-1 text-[17px] leading-relaxed text-slate-800 font-medium">
                  {currentSentence}
                </p>
                {/* 试听：不认识的词可先听一遍目标语言发音 */}
                <button
                  type="button"
                  onClick={playPreview}
                  disabled={synthesizing || !!recordingFor}
                  title={t('recall.listen')}
                  className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full text-xs font-semibold border transition disabled:opacity-50 select-none"
                  style={{ borderColor: '#637FF1', color: '#637FF1', background: '#637FF108' }}
                >
                  {synthesizing ? t('recall.preview_loading') : <>🔊 {t('recall.listen')}</>}
                </button>
              </div>
              {previewError && (
                <button type="button" onClick={playPreview} className="text-xs text-red-600 underline">
                  {t(previewError)}
                </button>
              )}
            </StepBlock>

            {/* Step 2: RECITE from memory (cue hidden unless peeking) */}
            <StepBlock
              stepNumber={2}
              title={t('recall.recite_title')}
              hint={t(readPassed ? 'recall.recite_hint' : 'recall.recite_locked')}
              passed={recitePassed}
              score={row.recite}
              disabled={!readPassed}
              peekControls={readPassed && !recitePassed && (
                <PeekButton
                  isPeeking={isPeeking}
                  count={row.peek}
                  onStart={startPeek}
                  onEnd={endPeek}
                />
              )}
            >
              {isPeeking && readPassed ? (
                <div>
                  <div className="flex items-center gap-2 text-xs font-semibold mb-2" style={{ color: '#6366F1' }}>
                    <span>👀</span><span>{t('recall.peeking')}</span>
                  </div>
                  <p className="text-[17px] leading-relaxed text-slate-800 font-medium">
                    {currentSentence}
                  </p>
                  <p className="mt-2 text-xs text-slate-500">{t('recall.release_peek')}</p>
                </div>
              ) : (
                <div>
                  <div className="space-y-3 py-3">
                    <div className="h-3 rounded-full bg-slate-200 w-full animate-pulse" />
                    <div className="h-3 rounded-full bg-slate-200 w-5/6 animate-pulse" />
                    <div className="h-3 rounded-full bg-slate-200 w-3/4 animate-pulse" />
                  </div>
                </div>
              )}
            </StepBlock>

            {/* Recognized transcript is shown ONLY while Step 2 (recite) hasn't
                started yet. Once the user is in the memorization phase, any
                lingering transcript from Step 1 acts as an extra hint and
                must be hidden. After both steps pass it's safe to show again. */}
            {row.lastText && (!readPassed || recitePassed) && (
              <p className="text-xs text-slate-500">
                <span className="font-medium text-slate-600">{t('recall.transcript')}</span> {row.lastText}
              </p>
            )}
          </motion.div>
        </AnimatePresence>
      </section>

      {/* ── 底部固定操作区：单个录音按钮（按当前步骤决定录 跟读/背诵）+ 导航 ── */}
      <footer className="shrink-0 px-5 pb-6 pt-3 bg-white border-t border-slate-200 space-y-3">
        {(() => {
          // 当前活动步骤：跟读未过 → 录跟读；跟读已过 → 录背诵
          const activeStep = !readPassed ? 'read' : 'recite';
          const isRecording = recordingFor === activeStep;
          return (
            <>
              {/* 微型步骤指示，告诉用户单按钮当前在录哪一步 */}
              <div className="flex items-center justify-center gap-2 text-xs">
                <span className={`px-2 py-0.5 rounded-full font-medium ${readPassed ? 'bg-emerald-50 text-emerald-600' : 'bg-indigo-50 text-indigo-600'}`}>
                  {t('recall.read')} {readPassed ? '✓' : '…'}
                </span>
                <span className={`px-2 py-0.5 rounded-full font-medium ${recitePassed ? 'bg-emerald-50 text-emerald-600' : readPassed ? 'bg-indigo-50 text-indigo-600' : 'bg-slate-100 text-slate-400'}`}>
                  {t('recall.recite')} {recitePassed ? '✓' : readPassed ? '…' : ''}
                </span>
              </div>

              <button
                onClick={() => isRecording ? stopRecord() : startRecord(activeStep)}
                aria-pressed={isRecording}
                disabled={canAdvance || recognizing}
                className="w-full px-4 py-3 rounded-full text-base font-bold text-white shadow active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed select-none"
                style={{
                  background: isRecording
                    ? 'linear-gradient(135deg, #EF4444, #DC2626)'
                    : 'linear-gradient(135deg, #637FF1, #a47af6)',
                }}
              >
                🎙️ {t(recognizing ? 'recall.recognizing' : isRecording ? 'recall.stop_recording' : canAdvance ? 'recall.sentence_completed' : `recall.record_${activeStep}`)}
              </button>
              {!canAdvance && (
                <p className="text-center text-xs text-slate-500">{t('recall.record_hint')}</p>
              )}
              {recordingError && <p role="alert" className="text-center text-sm text-red-600">
                {t([`recall.errors.${recordingError}`, 'recall.errors.unknown'])}
              </p>}

              {recognitionUnavailable && !canAdvance && (
                <button
                  onClick={() => manualPass(activeStep)}
                  className="block mx-auto text-xs text-slate-500 underline underline-offset-2"
                >
                  {t('recall.manual_pass')}
                </button>
              )}
            </>
          );
        })()}

        {/* Navigation */}
        <div className="flex items-center gap-3">
          <button
            onClick={goPrev}
            disabled={idx === 0}
            className="flex-1 px-4 py-2.5 rounded-xl font-semibold text-sm border border-slate-200 bg-white text-slate-700 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            ← {t('recall.previous')}
          </button>
          <button
            onClick={goNext}
            disabled={!canGoNext}
            className="flex-1 px-4 py-2.5 rounded-xl font-semibold text-sm text-white disabled:opacity-40 disabled:cursor-not-allowed"
            style={{ background: canGoNext ? 'linear-gradient(135deg, #637FF1, #a47af6)' : '#94A3B8' }}
            title={canAdvance ? '' : t('recall.next_locked')}
          >
            {isLast ? t('recall.finish') : <>{t('recall.next')} →</>}
          </button>
        </div>
      </footer>
    </div>
  );
}

function StepBlock({
  stepNumber, title, hint, passed, collapsed, score, disabled,
  peekControls, children,
}) {
  const { t } = useTranslation();
  const pct = score == null ? null : Math.round(score * 100);

  // Collapsed mode: when a step has been passed AND we want to hide the
  // sentence body (e.g. Step 1 once Step 2 starts), render only the header.
  // This prevents the unmasked cue card from sitting above the masked one.
  if (collapsed && passed) {
    return (
      <div
        className="rounded-2xl border p-3 transition"
        style={{ background: '#F0FDF4', borderColor: '#10B981' }}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span
              className="w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold text-white"
              style={{ background: '#10B981' }}
            >
              ✓
            </span>
            <span className="text-sm font-semibold text-slate-700">{t('recall.step_completed', { title })}</span>
          </div>
          {pct != null && (
            <span className="text-xs font-semibold px-2 py-0.5 rounded-full"
                  style={{ background: '#D1FAE5', color: '#065F46' }}>
              {t('recall.match_score', { score: pct })}
            </span>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className="rounded-2xl border p-4 transition"
      style={{
        background: disabled ? '#F8FAFC' : '#fff',
        borderColor: passed ? '#10B981' : '#E2E8F0',
        opacity: disabled ? 0.65 : 1,
      }}
    >
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-2">
          <span
            className="w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold text-white"
            style={{ background: passed ? '#10B981' : '#94A3B8' }}
          >
            {passed ? '✓' : stepNumber}
          </span>
          <span className="text-sm font-semibold text-slate-800">{title}</span>
        </div>
        {pct != null && (
          <span
            className="text-xs font-semibold px-2 py-0.5 rounded-full"
            style={{
              background: passed ? '#D1FAE5' : '#FEF3C7',
              color: passed ? '#065F46' : '#92400E',
            }}
          >
            {t('recall.match_score', { score: pct })}
          </span>
        )}
      </div>
      <p className="text-xs text-slate-500 mb-3">{hint}</p>
      <div className="min-h-[70px]">{children}</div>
      {peekControls && (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          {peekControls}
        </div>
      )}
    </div>
  );
}

function PeekButton({ isPeeking, count, onStart, onEnd }) {
  const { t } = useTranslation();
  // Press-and-hold reliably: use Pointer Events with `setPointerCapture`, so
  // the pointer stream stays bound to this element even when the user's
  // finger/mouse drifts off the button (e.g. when `active:scale-95` shrinks
  // it under the cursor and triggers a spurious pointerleave). Also listen
  // on `window` as a backstop in case pointerup is delivered outside the
  // element — this is the source of the "flash and disappear" bug.
  React.useEffect(() => {
    if (!isPeeking) return;
    const release = () => onEnd();
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    return () => {
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
    };
  }, [isPeeking, onEnd]);

  const handlePointerDown = (e) => {
    // Capture so we keep getting pointer events from the same pointer id
    // regardless of where it moves on screen.
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
    onStart();
  };

  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        onPointerDown={handlePointerDown}
        // Note: no onPointerUp here — the global listener handles release so
        // it works even if the pointer leaves the button bounds first.
        // No `active:scale-95` — its transform was triggering pointerleave
        // mid-press by shrinking the button under the cursor.
        className="px-3 py-1.5 rounded-full text-xs font-semibold border transition select-none touch-none"
        style={{
          background: isPeeking ? '#EEF2FF' : '#fff',
          borderColor: isPeeking ? '#6366F1' : '#E2E8F0',
          color: isPeeking ? '#4338CA' : '#475569',
        }}
        aria-pressed={isPeeking}
      >
        👀 {t('recall.hold_to_peek')}
      </button>
      {count > 0 && <span className="text-xs text-slate-400">{t('recall.peek_count', { uses: count })}</span>}
    </div>
  );
}

export default Recall;

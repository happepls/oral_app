import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { motion, AnimatePresence } from 'motion/react';
import { userAPI, aiAPI } from '../services/api';
import { GuajiMascot } from '../components/GuajiMascot';
import { createRecallManualRecording } from '../utils/recallManualRecording';
import {
  getLocalDateKey,
  pickProgressAwareRecallScenario,
  rotateSentencesForVariant,
  toRecallSentences,
} from '../utils/dailyTaskMaterial';

// Per-sentence flow on /recall:
//   1. READ aloud while cue is visible        → produces a "read" score
//   2. RECITE from memory while cue is hidden → produces a "recite" score
//   3. Both scores ≥ threshold → 下一句 unlocks
//
// Each step owns one explicit recording; only a manual stop submits it for ASR.

const SIMILARITY_THRESHOLD = 0.6;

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

function extractSentences(tasks) {
  if (!Array.isArray(tasks)) return [];
  const values = tasks
    .map(t => (typeof t === 'string' ? t : (t?.text || t?.description || t?.title || '')))
    .map(s => String(s || '').trim())
    .filter(Boolean);
  return toRecallSentences(values);
}

// Per-sentence record: which steps passed, last score, last transcript, peek count.
// Indexed by sentence idx. Default-shaped when missing.
const emptyRow = () => ({ read: null, recite: null, lastText: '', peek: 0 });

function Recall() {
  const navigate = useNavigate();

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
  const [loadingMore, setLoadingMore] = useState(false);
  const [retryVariant, setRetryVariant] = useState(null);
  const pendingTranslationRef = useRef(null);

  const translateRemaining = useCallback(async ({ signal }) => {
    const pending = pendingTranslationRef.current;
    setMaterialError('');
    setLoadingMore(true);
    try {
      while (pending.next < pending.indices.length) {
        const i = pending.indices[pending.next];
        const res = await aiAPI.translate(pending.raw[i], pending.language, { signal });
        if (signal.aborted) return;
        if (!toRecallSentences([res?.translation]).length) throw new Error('Empty translation');
        pending.results[i] = res.translation.trim();
        pending.next++;
        const prefix = pending.indices.slice(0, pending.next).map(i => pending.results[i]);
        setSentences(toRecallSentences(prefix));
        setLoading(false);
      }
      try { localStorage.setItem(pending.cacheKey, JSON.stringify(pending.results)); } catch {}
      pendingTranslationRef.current = null;
    } catch {
      if (!signal.aborted) setMaterialError('台词翻译暂时不可用，请重试。');
    } finally {
      if (!signal.aborted) setLoadingMore(false);
    }
  }, []);

  const loadScenario = useCallback(async (knownVariant = null, previousCount = null) => {
    const switchSet = previousCount !== null;
    recallAbortRef.current?.abort();
    const controller = new AbortController();
    recallAbortRef.current = controller;
    pendingTranslationRef.current = null;
    const { signal } = controller;
    cancelRecording();
    stopPreview();
    setSynthesizing(false);
    setPreviewError('');
    setMaterialError('');
    setSwitchError('');
    setLoadingMore(false);
    setRetryVariant(knownVariant);
    if (switchSet) setSwitching(true);
    else setLoading(true);

    // Observe a rejection immediately, even if today's completed state lets us
    // return without consuming the goal. A slow goal never delays that screen.
    const goalRequest = userAPI.getActiveGoal({ signal }).then(
      value => ({ value }), error => ({ error })
    );
    try {
      let variant = knownVariant;
      if (variant === null) {
        const today = getLocalDateKey();
        let data;
        try {
          const res = switchSet ? await userAPI.incrementRecallSwitch({ expectedCount: previousCount, signal })
            : await userAPI.getRecallDailyState({ signal });
          data = res?.data || res;
          if (!Number.isInteger(data?.switch_count) || data.switch_count < 0) {
            throw new Error('Invalid daily switch count');
          }
        } catch {
          if (signal.aborted) return;
          if (switchSet) {
            setSwitchError('暂时无法确认换题次数，请稍后重试。');
            return;
          }
          if (localStorage.getItem(`recall_completed_${today}`) === 'true') {
            setAlreadyCompleted(true);
            return;
          }
          throw new Error('Daily state unavailable');
        }
        if (signal.aborted) return;
        variant = data.switch_count;
        setSwitchCount(variant);
        if (!switchSet && data.completed) {
          setAlreadyCompleted(true);
          return;
        }
        setRetryVariant(variant);
      }

      setLoading(true);
      setSentences([]);
      setIdx(0);
      setRows({});
      setIsPeeking(false);
      const generated = await aiAPI.getDailyRecall(variant, { signal }).catch(() => null);
      if (signal.aborted) return;
      const material = generated?.data || generated;
      const compact = toRecallSentences(material?.sentences);
      let goal;
      // Older servers omit the material language. New material is immediately
      // usable even if the separate active-goal request is still in flight.
      if (!compact.length || !material.target_language) {
        const goalResult = await goalRequest;
        if (signal.aborted) return;
        if (goalResult.error) throw goalResult.error;
        goal = goalResult.value?.goal || goalResult.value;
      }
      const picked = pickProgressAwareRecallScenario(goal?.scenarios, {
        goalId: goal?.id, dateKey: getLocalDateKey(), variant,
      });
      const lang = resolveLang((compact.length && material.target_language) || goal?.target_language);
      setTargetLang(lang);
      setAlreadyCompleted(false);
      if (compact.length) {
        setScenario({ ...picked, title: material.topic || picked?.title || 'Daily Recall' });
        setSentences(compact);
        return;
      }

      setScenario(picked);
      const raw = extractSentences(picked?.tasks || []);
      if (!raw.length) return;
      const titleSlug = (picked?.title || '').replace(/[^a-zA-Z0-9一-鿿-]/g, '_').slice(0, 40);
      const cacheKey = `recall_translated_v3_${goal?.id || 'x'}_${titleSlug}_${lang.code}_${JSON.stringify(raw)}`;
      const indices = rotateSentencesForVariant(raw.map((_, i) => i), variant);
      try {
        const cached = JSON.parse(localStorage.getItem(cacheKey));
        if (Array.isArray(cached) && cached.length === raw.length &&
            cached.every(text => toRecallSentences([text]).length > 0)) {
          setSentences(toRecallSentences(indices.map(i => cached[i])));
          return;
        }
      } catch {}

      // At most three source sentences. Translate in display order and expose
      // each complete prefix immediately, without resetting the active row.
      pendingTranslationRef.current = {
        raw, indices, cacheKey, language: lang.code, results: new Array(raw.length), next: 0,
      };
      await translateRemaining(controller);
    } catch {
      if (!signal.aborted) setMaterialError('台词加载失败，请重试。');
    } finally {
      if (!signal.aborted) {
        setLoading(false);
        setLoadingMore(false);
        setSwitching(false);
      }
      controller.abort();
    }
  }, [cancelRecording, stopPreview, translateRemaining]);

  useEffect(() => {
    loadScenario();
    return () => recallAbortRef.current?.abort();
  }, [loadScenario]);

  const handleSwitchScenario = () => {
    if (switching || (recallAbortRef.current && !recallAbortRef.current.signal.aborted)) return;
    loadScenario(null, switchCount);
  };

  const retryTranslation = async () => {
    if (!pendingTranslationRef.current || !recallAbortRef.current.signal.aborted) return;
    const controller = new AbortController();
    recallAbortRef.current = controller;
    try {
      await translateRemaining(controller);
    } finally {
      controller.abort();
    }
  };

  const currentSentence = sentences[idx] || '';
  const totalSentences = sentences.length;
  const isLast = idx >= totalSentences - 1;
  const row = rows[idx] || emptyRow();
  const readPassed = (row.read ?? 0) >= SIMILARITY_THRESHOLD;
  const recitePassed = (row.recite ?? 0) >= SIMILARITY_THRESHOLD;
  const canAdvance = readPassed && recitePassed;
  const canGoNext = canAdvance && !(isLast && (loadingMore || materialError));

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
      onError: error => setRecordingError(({
        'not-allowed': '无法使用麦克风，请允许麦克风权限后重试。',
        'service-not-allowed': '浏览器不允许使用语音识别服务，请检查浏览器设置。',
        'audio-capture': '无法读取麦克风，请检查设备是否可用或被其他应用占用。',
        network: '浏览器语音识别服务连接失败，请检查网络后重试。（network）',
        'no-speech': '没有收到最终识别文本，请确认麦克风有输入后重试。（no-speech）',
        'incomplete-result': '识别服务已结束，但只返回了未确认文本，请重试。（incomplete-result）',
        'final-result-timeout': '等待最终识别结果超时，请重试。（final-result-timeout）',
        'incompatible-results': '浏览器返回了异常识别结果，请重试。（incompatible-results）',
        'recording-interrupted': '录音意外中断，请保持页面在前台并重试。',
        'recording-too-long': '录音超过两分钟或大小限制，本次未提交，请重新录音。',
        'transcription-timeout': '转写等待超时，请重新录音重试。',
        'transcription-unavailable': '转写服务暂时不可用，请重新录音重试。',
      })[error] || '未获得完整的最终识别结果，请点击说话重试。'),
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
        if (sequence === previewSequenceRef.current) setPreviewError('播放失败，请重试');
      };
      await audio.play();
    } catch (e) {
      if (sequence === previewSequenceRef.current) {
        stopPreview();
        setSynthesizing(false);
        setPreviewError('语音合成或播放失败，请重试');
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
    return `${idx + 1} / ${loadingMore ? '…' : totalSentences}`;
  }, [idx, totalSentences, loadingMore]);

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center h-screen bg-background-light">
        <GuajiMascot state="idle" size={140} />
        <p className="mt-4 text-sm text-slate-500">加载今日复述...</p>
      </div>
    );
  }

  if (materialError && totalSentences === 0) {
    return (
      <div className="flex flex-col items-center justify-center h-screen px-6 bg-background-light">
        <p role="alert" className="text-sm text-red-600">{materialError}</p>
        <button onClick={() => loadScenario(retryVariant)} className="mt-4 px-5 py-2 rounded-xl bg-primary text-white">重试加载台词</button>
        <button onClick={() => navigate('/discovery')} className="mt-4">返回首页</button>
      </div>
    );
  }

  if (alreadyCompleted) {
    const canSwitch = switchCount < FREE_SWITCH_LIMIT;
    return (
      <div className="flex flex-col items-center justify-center h-screen px-6 text-center bg-background-light">
        <div style={{ fontSize: 56 }}>🎉</div>
        <h2 className="mt-3 text-lg font-semibold text-slate-800">今日复述已完成！</h2>
        <p className="mt-2 text-sm text-slate-500">
          {scenario?.title ? `「${scenario.title}」` : '本组'}台词已全部通过。
        </p>
        {canSwitch ? (
          <button
            onClick={handleSwitchScenario}
            disabled={switching}
            className="mt-5 px-5 py-2.5 rounded-xl text-white text-sm font-semibold"
            style={{ background: 'linear-gradient(135deg, #637FF1, #a47af6)' }}
          >
            {switching ? '正在生成新句子…' : `切换下一组句子练习（剩余 ${FREE_SWITCH_LIMIT - switchCount} 次）`}
          </button>
        ) : (
          <p className="mt-4 text-xs text-slate-400">今日免费切换次数已用完（{FREE_SWITCH_LIMIT}/{FREE_SWITCH_LIMIT}）</p>
        )}
        {switchError && <p className="mt-3 text-xs text-red-600">{switchError}</p>}
        <button onClick={() => navigate('/discovery')} className="mt-3 px-5 py-2 rounded-xl bg-slate-100 text-slate-700 text-sm font-semibold">
          返回首页
        </button>
      </div>
    );
  }

  if (totalSentences === 0) {
    return (
      <div className="flex flex-col items-center justify-center h-screen px-6 text-center bg-background-light">
        <div style={{ fontSize: 56 }}>🌿</div>
        <h2 className="mt-3 text-lg font-semibold text-slate-800">今日没有可复述的句子</h2>
        <p className="mt-2 text-sm text-slate-500">先去练习几个场景任务，再回来复述效果更好。</p>
        <button onClick={() => navigate('/discovery')} className="mt-6 px-5 py-2 rounded-xl bg-primary text-white text-sm font-semibold">
          返回 Discovery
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
          aria-label="退出"
          className="w-9 h-9 rounded-full bg-slate-100 hover:bg-slate-200 flex items-center justify-center"
        >
          <span className="text-lg text-slate-600">×</span>
        </button>
        <div className="flex-1 min-w-0">
          <h1 className="text-sm font-semibold text-slate-800 truncate">今日复述 · {scenario?.title || ''}</h1>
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
                <span>📝</span>台词卡
              </span>
            </div>

            {/* Step 1: READ aloud (cue visible). Once passed, collapse to a
                tiny summary so the original sentence isn't sitting above the
                masked Step 2 acting as a free peek for the user. */}
            <StepBlock
              stepNumber={1}
              title="跟读练习"
              hint="看着台词大声念一遍，识别通过后进入背诵阶段。"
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
                  title="试听"
                  className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full text-xs font-semibold border transition disabled:opacity-50 select-none"
                  style={{ borderColor: '#637FF1', color: '#637FF1', background: '#637FF108' }}
                >
                  {synthesizing ? '合成中…' : '🔊 试听'}
                </button>
              </div>
              {previewError && (
                <button type="button" onClick={playPreview} className="text-xs text-red-600 underline">
                  {previewError}
                </button>
              )}
            </StepBlock>

            {/* Step 2: RECITE from memory (cue hidden unless peeking) */}
            <StepBlock
              stepNumber={2}
              title="背诵练习"
              hint={readPassed
                ? '台词已遮挡，凭记忆完整背诵。需要时按住 👀 偷看。'
                : '请先完成跟读练习。'}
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
                    <span>👀</span><span>偷看模式</span>
                  </div>
                  <p className="text-[17px] leading-relaxed text-slate-800 font-medium">
                    {currentSentence}
                  </p>
                  <p className="mt-2 text-xs text-slate-500">松开按钮恢复遮挡。</p>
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
                <span className="font-medium text-slate-600">识别到：</span> {row.lastText}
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
          const stepLabel = activeStep === 'read' ? '跟读' : '背诵';
          return (
            <>
              {/* 微型步骤指示，告诉用户单按钮当前在录哪一步 */}
              <div className="flex items-center justify-center gap-2 text-xs">
                <span className={`px-2 py-0.5 rounded-full font-medium ${readPassed ? 'bg-emerald-50 text-emerald-600' : 'bg-indigo-50 text-indigo-600'}`}>
                  跟读 {readPassed ? '✓' : '…'}
                </span>
                <span className={`px-2 py-0.5 rounded-full font-medium ${recitePassed ? 'bg-emerald-50 text-emerald-600' : readPassed ? 'bg-indigo-50 text-indigo-600' : 'bg-slate-100 text-slate-400'}`}>
                  背诵 {recitePassed ? '✓' : readPassed ? '…' : ''}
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
                🎙️ {recognizing ? '识别中…' : isRecording ? '点击结束' : canAdvance ? '本句已完成' : `点击说话（${stepLabel}）`}
              </button>
              {!canAdvance && (
                <p className="text-center text-xs text-slate-500">停顿不会结束录音，读完后请点击结束。每次最长两分钟。</p>
              )}
              {recordingError && <p role="alert" className="text-center text-sm text-red-600">{recordingError}</p>}

              {recognitionUnavailable && !canAdvance && (
                <button
                  onClick={() => manualPass(activeStep)}
                  className="block mx-auto text-xs text-slate-500 underline underline-offset-2"
                >
                  手动标记通过
                </button>
              )}
            </>
          );
        })()}

        {/* Navigation */}
        {materialError && (
          <div role="alert" className="text-sm text-red-600">
            后续台词加载失败。 <button onClick={retryTranslation}>重试加载台词</button>
          </div>
        )}
        <div className="flex items-center gap-3">
          <button
            onClick={goPrev}
            disabled={idx === 0}
            className="flex-1 px-4 py-2.5 rounded-xl font-semibold text-sm border border-slate-200 bg-white text-slate-700 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            ← 上一句
          </button>
          <button
            onClick={goNext}
            disabled={!canGoNext}
            className="flex-1 px-4 py-2.5 rounded-xl font-semibold text-sm text-white disabled:opacity-40 disabled:cursor-not-allowed"
            style={{ background: canGoNext ? 'linear-gradient(135deg, #637FF1, #a47af6)' : '#94A3B8' }}
            title={canAdvance ? '' : '需先完成跟读和背诵两步'}
          >
            {isLast && loadingMore ? '加载下一句…' : isLast ? '完成' : '下一句 →'}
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
            <span className="text-sm font-semibold text-slate-700">{title} · 已完成</span>
          </div>
          {pct != null && (
            <span className="text-xs font-semibold px-2 py-0.5 rounded-full"
                  style={{ background: '#D1FAE5', color: '#065F46' }}>
              识别 {pct}%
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
            识别 {pct}%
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
        👀 按住偷看
      </button>
      {count > 0 && <span className="text-xs text-slate-400">{count} 次</span>}
    </div>
  );
}

export default Recall;

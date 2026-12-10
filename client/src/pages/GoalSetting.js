import React, { useState, useRef, useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { userAPI, aiAPI } from '../services/api';
import { motion, AnimatePresence } from 'motion/react';
import TutorVoicePicker from '../components/TutorVoicePicker';
import { VOICE_OPTIONS } from '../config/personaConfig';
import { GuajiMascot } from '../components/GuajiMascot';
import { LANGUAGES, getLanguageLabel } from '../constants/languages';
import { useTranslation } from 'react-i18next';

const TOTAL_STEPS = 5;  // Welcome + Language + Quiz + Goal/Voice + Scenarios

const LEVELS = [
  { value: 'Beginner', emoji: '🌱' },
  { value: 'Intermediate', emoji: '🗣️' },
  { value: 'Advanced', emoji: '🌟' },
];

// ── 口语水平调查问卷 ──
const QUIZ_QUESTIONS = [
  {
    id: 'q1', icon: '🌍',
    type: 'single',
    options: [
      { id: 'q1_1', score: 0, emoji: '📚' },
      { id: 'q1_2', score: 2, emoji: '🎵' },
      { id: 'q1_3', score: 4, emoji: '💻' },
      { id: 'q1_4', score: 7, emoji: '👥' },
      { id: 'q1_5', score: 10, emoji: '✈️' },
    ],
  },
  {
    id: 'q2', icon: '⏰',
    type: 'single',
    options: [
      { id: 'q2_1', score: 0, emoji: '🙈' },
      { id: 'q2_2', score: 2, emoji: '😅' },
      { id: 'q2_3', score: 4, emoji: '😊' },
      { id: 'q2_4', score: 6, emoji: '💬' },
    ],
  },
  {
    id: 'q3', icon: '☕',
    type: 'single',
    options: [
      { id: 'q3_1', score: 0, emoji: '😶' },
      { id: 'q3_2', score: 2, emoji: '😬' },
      { id: 'q3_3', score: 5, emoji: '🙂' },
      { id: 'q3_4', score: 7, emoji: '😄' },
      { id: 'q3_5', score: 9, emoji: '🤝' },
    ],
  },
  {
    id: 'q4', icon: '✅',
    type: 'multi',
    options: [
      { id: 'q4_1', emoji: '🚌' },
      { id: 'q4_2', emoji: '🍽️' },
      { id: 'q4_3', emoji: '💼' },
      { id: 'q4_4', emoji: '📱' },
      { id: 'q4_5', emoji: '🎬' },
    ],
  },
];

const LEVEL_MAP = [
  { min: 0,  max: 4,  cefr: 'A1', tag: 'Beginner',          color: '#10B981', emoji: '🌱' },
  { min: 5,  max: 9,  cefr: 'A2', tag: 'Elementary',        color: '#3B82F6', emoji: '📖' },
  { min: 10, max: 15, cefr: 'B1',   tag: 'Intermediate',      color: '#637FF1', emoji: '🗣️' },
  { min: 16, max: 21, cefr: 'B2', tag: 'Upper-Intermediate', color: '#8B5CF6', emoji: '💼' },
  { min: 22, max: 24, cefr: 'C1',   tag: 'Advanced',          color: '#F59E0B', emoji: '🌟' },
  { min: 25, max: 99, cefr: 'C2', tag: 'Fluent',          color: '#EF4444', emoji: '🏆' },
];

function getLevel(score) {
  return LEVEL_MAP.find(l => score >= l.min && score <= l.max) || LEVEL_MAP[0];
}

function calcQuizScore(answers) {
  let total = 0;
  QUIZ_QUESTIONS.forEach(q => {
    const ans = answers[q.id];
    if (!ans) return;
    if (q.type === 'single') {
      const opt = q.options.find(o => o.id === ans);
      if (opt) total += opt.score;
    } else {
      total += (ans || []).length;
    }
  });
  return total;
}

function scoreToProficiency(score) {
  const max = 10 + 6 + 9 + 5; // 30
  return Math.round(Math.min(100, (score / max) * 100));
}

// ── 目标类型 ──
const GOAL_TYPES = [
  { value: 'daily_conversation', emoji: '💬' },
  { value: 'business_meeting', emoji: '💼' },
  { value: 'travel_survival', emoji: '✈️' },
  { value: 'exam_prep', emoji: '📝' },
  { value: 'presentation', emoji: '🎤' },
  { value: 'custom',   emoji: '✏️' },
];

// VOICE_OPTIONS imported from personaConfig.js

const FEATURES = [
  { icon: '🎯', titleKey: 'qa_ui.goal_personalized', descKey: 'qa_ui.goal_personalized_desc' },
  { icon: '💬', titleKey: 'qa_ui.goal_scenarios', descKey: 'qa_ui.goal_scenarios_desc' },
  { icon: '🎤', titleKey: 'qa_ui.goal_feedback', descKey: 'qa_ui.goal_feedback_desc' },
];

const slideVariants = {
  enter: (dir) => ({ x: dir > 0 ? 60 : -60, opacity: 0 }),
  center: { x: 0, opacity: 1 },
  exit:  (dir) => ({ x: dir > 0 ? -60 : 60, opacity: 0 }),
};

export default function GoalSetting() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const { user, updateProfile } = useAuth();

  const navState = location.state || {};

  const [step, setStep] = useState(1);
  const [dir, setDir]   = useState(1);

  // Step 2: Language + Level
  const [targetLanguage, setTargetLanguage] = useState(user?.target_language || 'English');
  const [targetLevel, setTargetLevel]       = useState('Intermediate');

  // Step 3: Proficiency quiz
  const [quizAnswers, setQuizAnswers] = useState(navState.quizAnswers || {});
  const [currentQ, setCurrentQ]       = useState(0);

  // Step 4: Goal + Voice
  const [goalType, setGoalType]           = useState('daily_conversation');
  const [customGoalType, setCustomGoalType] = useState('');
  const [interests, setInterests]         = useState(user?.interests || '');
  const [selectedVoice, setSelectedVoice] = useState(() => {
    const stored = localStorage.getItem('ai_voice');
    return VOICE_OPTIONS.some(v => v.id === stored) ? stored : 'Tina';
  });

  // Step 5: Scenarios
  const [scenarios, setScenarios]       = useState([]);
  const [editingScenario, setEditingScenario] = useState(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [error, setError]   = useState('');
  const [success, setSuccess] = useState('');

  // Abort the in-flight generate-scenarios request when the component unmounts
  // or a new request supersedes it — prevents setState-after-unmount warnings
  // and concurrent duplicate requests from rapid re-clicks.
  const generateAbortRef = useRef(null);
  useEffect(() => () => { generateAbortRef.current?.abort(); }, []);

  const nativeLanguage = user?.native_language || 'Chinese';
  const quizScore      = calcQuizScore(quizAnswers);
  const proficiency    = scoreToProficiency(quizScore);
  const detectedLevel  = getLevel(quizScore);

  const goTo = (next) => { setDir(next > step ? 1 : -1); setError(''); setStep(next); };

  const handleSingleAnswer = (qId, label) => setQuizAnswers(p => ({ ...p, [qId]: label }));
  const handleMultiAnswer  = (qId, label) => setQuizAnswers(p => {
    const cur = p[qId] || [];
    return { ...p, [qId]: cur.includes(label) ? cur.filter(l => l !== label) : [...cur, label] };
  });
  const isQuizAnswered = (q) => q.type === 'single' ? !!quizAnswers[q.id] : (quizAnswers[q.id] || []).length > 0;

  const handleGenerateScenarios = async () => {
    if (goalType === 'custom' && !customGoalType.trim()) {
      setError('goal_setup.custom_required');
      return;
    }
    // Abort any prior in-flight request before starting a new one so rapid
    // re-clicks never fire concurrent generate requests.
    generateAbortRef.current?.abort();
    const controller = new AbortController();
    generateAbortRef.current = controller;
    const { signal } = controller;

    setIsGenerating(true);
    setError('');
    try {
      await updateProfile({ target_language: targetLanguage, interests, points: proficiency });
    } catch {}
    if (signal.aborted) return;
    try {
      const result = await aiAPI.generateScenarios({
        type: goalType === 'custom' ? customGoalType.trim() : goalType,
        target_language: targetLanguage,
        target_level: targetLevel,
        interests,
        native_language: nativeLanguage,
      });
      if (signal.aborted) return;
      if (result.scenarios?.length > 0) {
        setScenarios(result.scenarios.map((s, i) => ({ ...s, id: i })));
        localStorage.setItem('ai_voice', selectedVoice);
        goTo(5);
      } else {
        setError('goal_setup.empty_response');
      }
    } catch {
      if (signal.aborted) return;
      setError('goal_setup.generate_failed');
    }
    if (signal.aborted) return;
    setIsGenerating(false);
    if (generateAbortRef.current === controller) generateAbortRef.current = null;
  };

  const handleSubmit = async () => {
    if (scenarios.length === 0) { setError('goal_setup.keep_scenario'); return; }
    setError(''); setSuccess('');
    try {
      const finalGoalType = goalType === 'custom' ? customGoalType.trim() : goalType;
      await userAPI.createGoal({
        type: finalGoalType,
        description: goalType === 'custom'
          ? `${targetLanguage} ${customGoalType.trim()} 练习`
          : `${targetLanguage} ${goalType.replace(/_/g, ' ')} 练习`,
        target_language: targetLanguage,
        target_level: targetLevel,
        current_proficiency: proficiency,
        completion_time_days: 30,
        interests,
        // 保留全部业务字段（含 image_url 等持久化封面图），但剥离前端临时 id
        // （仅用于 React key，不该进 JSONB）。`...rest` 已含 title/tasks，无需重复覆盖。
        scenarios: scenarios.map(({ id, ...rest }) => rest),
      });
      setSuccess('goal_setup.saved');
      // Signal first-login Onboarding Tour to auto-start on Discovery landing.
      setTimeout(() => navigate('/discovery', { state: { startTour: true } }), 1200);
    } catch (err) {
      setError('goal_setup.save_failed');
    }
  };

  const handleRemoveScenario = (id) => setScenarios(scenarios.filter(s => s.id !== id));
  const handleSaveEdit = () => {
    if (!editingScenario?.title?.trim()) { setError('goal_setup.title_required'); return; }
    setScenarios(scenarios.map(s => s.id === editingScenario.id ? editingScenario : s));
    setEditingScenario(null); setError('');
  };

  // ── Next handler ──
  const handleNext = () => {
    if (step === 3) {
      // Quiz: advance question or complete
      const q = QUIZ_QUESTIONS[currentQ];
      if (!isQuizAnswered(q)) return; // must answer
      if (currentQ < QUIZ_QUESTIONS.length - 1) {
        setCurrentQ(c => c + 1);
        return;
      }
      // Last question done → go to step 4
      goTo(4);
      setCurrentQ(0);
      return;
    }
    if (step === 4) { handleGenerateScenarios(); return; }
    if (step === 5) { handleSubmit(); return; }
    goTo(step + 1);
  };

  // ── Back handler ──
  const handleBack = () => {
    if (step === 1)  { navigate(-1); return; }
    if (step === 3 && currentQ > 0) { setCurrentQ(c => c - 1); return; }
    goTo(step - 1);
  };

  const nextLabel = step === 1 ? t('qa_ui.get_started')
    : step === 3 && currentQ < QUIZ_QUESTIONS.length - 1 ? t('goal_setup.next_question')
    : step === 3 ? t('goal_setup.view_results')
    : step === 4 ? (isGenerating ? t('goal_setup.generating') : t('goal_setup.generate'))
    : step === 5 ? t('goal_setup.confirm')
    : t('goal_setup.next');

  const canNext = step === 2 ? !!targetLanguage
    : step === 3 ? isQuizAnswered(QUIZ_QUESTIONS[currentQ])
    : true;

  // Display step number (skip welcome from count)
  const displayStep = step - 1;
  const displayTotal = TOTAL_STEPS - 1;

  return (
    <div className="flex h-[100dvh] flex-col overflow-hidden" style={{ background: 'var(--background)' }}>

      {/* ── Top Bar ── */}
      <div className="px-5 pt-5 pb-0 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2">
          <img src="/guaji-logo.svg" alt="Guaji" className="w-7 h-7" />
          <span className="font-bold text-slate-900 text-base">Guaji</span>
        </div>
        {step > 1 && (
          <span className="text-sm text-slate-400">{t('goal_setup.step', { current: displayStep, total: displayTotal })}</span>
        )}
      </div>

      {/* ── Progress Bar ── */}
      <div className="h-1 mt-3 bg-slate-200 overflow-hidden shrink-0">
        <div
          className="h-full transition-all duration-500 ease-out"
          style={{
            width: `${(step / TOTAL_STEPS) * 100}%`,
            background: 'linear-gradient(90deg, #637FF1, #a47af6)',
          }}
        />
      </div>

      {/* ── Content ── */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-4">
        <AnimatePresence mode="wait" custom={dir}>
          <motion.div
            key={step === 3 ? `3-${currentQ}` : step}
            custom={dir}
            variants={slideVariants}
            initial="enter"
            animate="center"
            exit="exit"
            transition={{ duration: 0.25, ease: [0.4, 0, 0.2, 1] }}
            className={`w-full max-w-lg self-center ${step === 1 ? 'my-auto' : ''}`}
          >

            {/* ─── STEP 1: Welcome ─── */}
            {step === 1 && (
              <div className="flex flex-col items-center gap-3 rounded-3xl bg-white p-4 shadow-sm">
                <GuajiMascot mood="happy" size={76} />
                <div className="text-center">
                  <h1 className="mb-2 text-2xl font-bold text-slate-900 sm:text-3xl">{t('qa_ui.goal_welcome')}</h1>
                  <p className="text-slate-500 text-sm mb-1">{t('qa_ui.goal_partner')}</p>
                  <p className="text-slate-500 text-sm">{t('qa_ui.goal_anywhere')}</p>
                </div>
                <div className="grid w-full grid-cols-3 gap-2">
                  {FEATURES.map(f => (
                    <div key={f.titleKey}
                      className="flex min-w-0 flex-col items-center gap-1 rounded-2xl p-2 text-center"
                      style={{ background: 'rgba(99,127,241,0.07)' }}>
                      <span className="text-2xl">{f.icon}</span>
                      <span className="break-words text-xs font-bold leading-tight text-slate-800">{t(f.titleKey)}</span>
                      <span className="text-[10px] text-slate-500 leading-tight">{t(f.descKey)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* ─── STEP 2: Language + Target Level ─── */}
            {step === 2 && (
              <div className="bg-white rounded-3xl shadow-sm p-6 space-y-6">
                <div>
                  <h2 className="text-lg font-bold text-slate-900 mb-1">{t('goal_setup.language')}</h2>
                  <p className="text-xs text-slate-400 mb-4">{t('goal_setup.language_hint')}</p>
                  <div className="grid grid-cols-3 gap-2" style={{ maxHeight: '280px', overflowY: 'auto' }}>
                    {LANGUAGES.map(l => (
                      <button key={l.value} onClick={() => setTargetLanguage(l.value)}
                        className="flex flex-col items-center gap-1 p-3 rounded-2xl border-2 transition-all"
                        style={{
                          borderColor: targetLanguage === l.value ? '#637FF1' : '#E5E7EB',
                          background:  targetLanguage === l.value ? 'rgba(99,127,241,0.07)' : '#fff',
                        }}>
                        <span className="text-2xl">{l.flag}</span>
                        <span className="text-xs font-medium text-slate-700">{getLanguageLabel(l, i18n.resolvedLanguage)}</span>
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <h2 className="text-sm font-bold text-slate-900 mb-3">{t('goal_setup.target_level')}</h2>
                  <div className="space-y-2">
                    {LEVELS.map(lv => (
                      <button key={lv.value} onClick={() => setTargetLevel(lv.value)}
                        className="w-full flex items-center gap-3 p-3 rounded-2xl border-2 transition-all text-left"
                        style={{
                          borderColor: targetLevel === lv.value ? '#637FF1' : '#E5E7EB',
                          background:  targetLevel === lv.value ? 'rgba(99,127,241,0.07)' : '#fff',
                        }}>
                        <span className="text-xl">{lv.emoji}</span>
                        <div className="flex-1">
                          <p className="font-bold text-sm text-slate-900">{t(`goal_setup.level_${lv.value}`)}</p>
                          <p className="text-xs text-slate-400">{t(`goal_setup.level_${lv.value}_detail`)}</p>
                        </div>
                        {targetLevel === lv.value && <span className="text-primary font-bold">✓</span>}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* ─── STEP 3: Proficiency Quiz ─── */}
            {step === 3 && (
              <div className="bg-white rounded-3xl shadow-sm p-6">
                {/* Question header */}
                <div className="flex items-center gap-2 mb-1">
                  <span className="text-2xl">{QUIZ_QUESTIONS[currentQ].icon}</span>
                  <span className="text-xs text-slate-400">{t('goal_setup.question_number', { current: currentQ + 1, total: QUIZ_QUESTIONS.length })}</span>
                </div>
                {/* Question dots */}
                <div className="flex gap-1.5 mb-4">
                  {QUIZ_QUESTIONS.map((_, i) => (
                    <div key={i} className="h-1 flex-1 rounded-full transition-all duration-300"
                      style={{ background: i <= currentQ ? '#637FF1' : '#E5E7EB' }} />
                  ))}
                </div>
                <h2 className="text-base font-bold text-slate-900 mb-5 leading-snug">
                  {t(`goal_setup.${QUIZ_QUESTIONS[currentQ].id}`)}
                </h2>
                <div className="space-y-2">
                  {QUIZ_QUESTIONS[currentQ].type === 'single'
                    ? QUIZ_QUESTIONS[currentQ].options.map(opt => {
                        const selected = quizAnswers[QUIZ_QUESTIONS[currentQ].id] === opt.id;
                        return (
                          <button key={opt.id}
                            onClick={() => handleSingleAnswer(QUIZ_QUESTIONS[currentQ].id, opt.id)}
                            className="w-full flex items-center gap-3 p-3.5 rounded-2xl border-2 transition-all text-left"
                            style={{
                              borderColor: selected ? '#637FF1' : '#E5E7EB',
                              background:  selected ? 'rgba(99,127,241,0.07)' : '#fff',
                            }}>
                            <span className="text-xl shrink-0">{opt.emoji}</span>
                            <span className="text-sm text-slate-800 flex-1">{t(`goal_setup.${opt.id}`)}</span>
                            {selected && <span className="text-primary font-bold shrink-0">✓</span>}
                          </button>
                        );
                      })
                    : QUIZ_QUESTIONS[currentQ].options.map(opt => {
                        const arr = quizAnswers[QUIZ_QUESTIONS[currentQ].id] || [];
                        const selected = arr.includes(opt.id);
                        return (
                          <button key={opt.id}
                            onClick={() => handleMultiAnswer(QUIZ_QUESTIONS[currentQ].id, opt.id)}
                            className="w-full flex items-center gap-3 p-3.5 rounded-2xl border-2 transition-all text-left"
                            style={{
                              borderColor: selected ? '#637FF1' : '#E5E7EB',
                              background:  selected ? 'rgba(99,127,241,0.07)' : '#fff',
                            }}>
                            <span className="text-xl shrink-0">{opt.emoji}</span>
                            <span className="text-sm text-slate-800 flex-1">{t(`goal_setup.${opt.id}`)}</span>
                            {selected && <span className="text-primary font-bold shrink-0">✓</span>}
                          </button>
                        );
                      })
                  }
                </div>
              </div>
            )}

            {/* ─── STEP 4: Goal + Voice ─── */}
            {step === 4 && (
              <div className="bg-white rounded-3xl shadow-sm p-6 space-y-5">
                {/* Quiz result summary */}
                <div className="rounded-2xl p-3 flex items-center gap-3"
                  style={{ background: `${detectedLevel.color}15`, border: `1.5px solid ${detectedLevel.color}40` }}>
                  <span className="text-2xl">{detectedLevel.emoji}</span>
                  <div>
                    <p className="text-xs font-bold" style={{ color: detectedLevel.color }}>
                      {t('goal_setup.results', { cefr: detectedLevel.cefr, level: t(`goal_setup.cefr_${detectedLevel.cefr}`) })}
                    </p>
                    <p className="text-xs text-slate-500">{t('goal_setup.result_detail', { score: proficiency })}</p>
                  </div>
                </div>

                <div>
                  <h2 className="text-sm font-bold text-slate-900 mb-3">{t('goal_setup.direction')}</h2>
                  <div className="grid grid-cols-2 gap-2">
                    {GOAL_TYPES.map(g => (
                      <button key={g.value} onClick={() => setGoalType(g.value)}
                        className="flex items-center gap-2 p-3 rounded-2xl border-2 transition-all"
                        style={{
                          borderColor: goalType === g.value ? '#637FF1' : '#E5E7EB',
                          background:  goalType === g.value ? 'rgba(99,127,241,0.07)' : '#fff',
                        }}>
                        <span className="text-xl">{g.emoji}</span>
                        <span className="text-sm font-medium text-slate-800">{t(`goal_setup.type_${g.value}`)}</span>
                      </button>
                    ))}
                  </div>
                  {goalType === 'custom' && (
                    <div className="mt-3">
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-xs text-slate-500">{t('goal_setup.custom_hint')}</span>
                        <span className={`text-xs ${customGoalType.length > 40 ? 'text-red-400' : 'text-slate-400'}`}>
                          {customGoalType.length}/50
                        </span>
                      </div>
                      <input
                        type="text"
                        value={customGoalType}
                        onChange={e => setCustomGoalType(e.target.value)}
                        maxLength={50}
                        placeholder={t('goal_setup.custom_placeholder')}
                        className="w-full px-4 py-2.5 rounded-xl border border-slate-200 bg-slate-50 text-slate-800 text-sm focus:border-primary focus:ring-2 focus:ring-primary/20 outline-none"
                        autoFocus
                      />
                    </div>
                  )}
                </div>

                <div>
                  <label className="block text-sm font-bold text-slate-900 mb-2">
                    {t('goal_setup.interests')} <span className="text-slate-400 font-normal text-xs">{t('goal_setup.optional')}</span>
                    <span className={`ml-1 text-xs float-right ${interests.length > 80 ? 'text-red-400' : 'text-slate-400'}`}>
                      {interests.length}/100
                    </span>
                  </label>
                  <textarea
                    value={interests}
                    onChange={e => setInterests(e.target.value)}
                    maxLength={100}
                    rows={2}
                    className="w-full px-4 py-3 rounded-xl border border-slate-200 bg-slate-50 text-slate-800 text-sm focus:border-primary focus:ring-2 focus:ring-primary/20 outline-none resize-none"
                    placeholder={t('goal_setup.interests_placeholder')}
                  />
                </div>

                <div>
                  <label className="block text-sm font-bold text-slate-900 mb-2">{t('goal_setup.voice')}</label>
                  <TutorVoicePicker key={user?.id} user={user} omniVoice={selectedVoice} onOmniChange={setSelectedVoice} />
                </div>
                {error && <p className="text-red-500 text-sm text-center">{t(error)}</p>}
              </div>
            )}

            {/* ─── STEP 5: Scenarios Review ─── */}
            {step === 5 && (
              <div className="bg-white rounded-3xl shadow-sm p-5 space-y-4">
                <div>
                  <h2 className="text-lg font-bold text-slate-900">{t('goal_setup.scenarios')}</h2>
                  <p className="text-xs text-slate-400 mt-0.5">{t('goal_setup.generated_summary', { total: scenarios.length })}</p>
                </div>
                {error && <p className="text-red-500 text-sm">{t(error)}</p>}
                {success && <p className="text-green-600 text-sm font-medium">{t(success)}</p>}

                {editingScenario ? (
                  <div className="space-y-3">
                    <input value={editingScenario.title}
                      onChange={e => setEditingScenario({ ...editingScenario, title: e.target.value })}
                      className="w-full px-4 py-2.5 rounded-xl border border-slate-200 text-sm focus:border-primary outline-none"
                      placeholder={t('qa_ui.scenario_title_label')} />
                    {editingScenario.tasks.map((task, i) => (
                      <div key={i} className="flex gap-2">
                        <span className="text-slate-400 text-sm w-5 pt-2.5">{i+1}.</span>
                        <input
                          value={typeof task === 'object' ? (task.text || '') : task}
                          onChange={e => {
                            const t = [...editingScenario.tasks];
                            t[i] = e.target.value;
                            setEditingScenario({ ...editingScenario, tasks: t });
                          }}
                          className="flex-1 px-3 py-2 rounded-xl border border-slate-200 text-sm focus:border-primary outline-none"
                          placeholder={t('goal_setup.task_number', { number: i + 1 })} />
                      </div>
                    ))}
                    <div className="flex gap-2 pt-1">
                      <button onClick={() => { setEditingScenario(null); setError(''); }}
                        className="flex-1 py-2 rounded-xl border border-slate-200 text-sm text-slate-500">{t('qa_ui.cancel')}</button>
                      <button onClick={handleSaveEdit}
                        className="flex-1 py-2 rounded-xl text-sm font-bold text-white"
                        style={{ background: '#637FF1' }}>{t('qa_ui.save')}</button>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {scenarios.map(s => (
                      <div key={s.id} className="rounded-2xl p-4"
                        style={{ background: 'rgba(99,127,241,0.05)', border: '1px solid rgba(99,127,241,0.15)' }}>
                        <div className="flex items-start justify-between gap-2 mb-2">
                          <h3 className="font-bold text-sm text-slate-900">{s.title}</h3>
                          <div className="flex gap-2 shrink-0">
                            <button onClick={() => setEditingScenario({ ...s, tasks: [...s.tasks] })}
                              className="text-xs text-slate-400 hover:text-primary">{t('qa_ui.edit')}</button>
                            <button onClick={() => handleRemoveScenario(s.id)}
                              className="text-xs text-slate-400 hover:text-red-400">{t('goal_setup.delete')}</button>
                          </div>
                        </div>
                        <ul className="space-y-0.5">
                          {s.tasks.map((t, i) => (
                            <li key={i} className="text-xs text-slate-500 flex gap-1.5">
                              <span className="text-primary">{i+1}.</span>
                              {typeof t === 'object' ? (t.text || t.description || '') : t}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

          </motion.div>
        </AnimatePresence>
      </div>

      {/* ── Bottom Buttons ── */}
      <div
        className="z-10 flex shrink-0 items-center gap-3 border-t border-slate-200 px-4 pt-3 dark:border-slate-700"
        style={{ background: 'var(--background)', paddingBottom: 'max(1rem, env(safe-area-inset-bottom, 0px))' }}
      >
        <button onClick={handleBack}
          className="flex items-center gap-1 px-5 py-3.5 rounded-2xl border border-slate-200 bg-white text-slate-600 text-sm font-medium shadow-sm shrink-0">
          {t('qa_ui.previous')}
        </button>
        <button onClick={handleNext} disabled={!canNext || isGenerating}
          className="flex-1 flex items-center justify-center gap-1.5 py-3.5 rounded-2xl text-white font-bold text-sm shadow-md disabled:opacity-50 transition-all active:scale-95"
          style={{ background: 'linear-gradient(135deg, #637FF1, #a47af6)' }}>
          {nextLabel} {(!isGenerating && step < 5 && (currentQ < QUIZ_QUESTIONS.length - 1) !== (step === 3)) && '›'}
        </button>
      </div>

    </div>
  );
}

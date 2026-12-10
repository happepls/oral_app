import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { motion } from 'motion/react';
import {
  ArrowLeft, RotateCcw, ChevronRight, BookOpen,
  CheckCircle2, Lightbulb, Star, Clock, Flame, CheckCircle
} from 'lucide-react';
import designTokens from '../imports/design-tokens.json';
import { AccessibleDialog } from './AccessibleDialog';

const tokens = designTokens.global;
const isValidScore = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;

/* ── Score Ring ── */
function ScoreRing({ score, size = 140 }) {
  const { t } = useTranslation();
  const [animated, setAnimated] = useState(false);
  const normalizedScore = score;
  const radius = 52;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (normalizedScore / 100) * circumference;

  useEffect(() => {
    const t = setTimeout(() => setAnimated(true), 200);
    return () => clearTimeout(t);
  }, []);

  return (
    <div
      className="relative"
      role="img"
      aria-label={t('report_ui.overall_score', { score: Math.round(normalizedScore) })}
      style={{ width: size, height: size }}
    >
      <svg
        className="w-full h-full"
        viewBox="0 0 120 120"
        style={{ transform: 'rotate(-90deg)' }}
      >
        {/* Track */}
        <circle cx="60" cy="60" r={radius} fill="none" stroke="#E5E7EB" strokeWidth="8" />
        {/* Fill */}
        <circle
          cx="60" cy="60" r={radius}
          fill="none"
          stroke="url(#scoreGrad)"
          strokeWidth="8"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={animated ? offset : circumference}
          style={{ transition: 'stroke-dashoffset 1.2s cubic-bezier(0.34,1.56,0.64,1)' }}
        />
        <defs>
          <linearGradient id="scoreGrad" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor={tokens.color.primary.value} />
            <stop offset="100%" stopColor={tokens.color.secondary.value} />
          </linearGradient>
        </defs>
      </svg>
      {/* Center content */}
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <motion.span
          initial={{ opacity: 0, scale: 0.5 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ delay: 0.3, type: 'spring', stiffness: 200 }}
          className="text-4xl font-bold"
          style={{ color: tokens.color.primary.value }}
        >
          {Math.round(normalizedScore)}
        </motion.span>
        <span className="text-xs text-slate-400 mt-0.5">{t('report_ui.score')}</span>
      </div>
    </div>
  );
}

/* ── Animated Skill Bar ── */
function SkillBar({ icon, name, score, delay = 0 }) {
  const { t } = useTranslation();
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const t = setTimeout(() => setWidth(score), 400 + delay);
    return () => clearTimeout(t);
  }, [score, delay]);

  const color = score >= 85 ? tokens.color.success.value
    : score >= 65 ? tokens.color.primary.value
    : tokens.color.warning.value;

  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: delay / 1000 + 0.2, duration: 0.4 }}
      className="bg-white dark:bg-slate-800 rounded-2xl p-4 border border-slate-100 dark:border-slate-700 shadow-sm"
    >
      <div className="flex items-center gap-3 mb-3">
        <span className="text-2xl">{icon}</span>
        <div className="flex-1">
          <div className="flex justify-between items-center mb-1.5">
            <span className="text-sm text-slate-600 dark:text-slate-400">{name}</span>
            <span className="text-sm font-bold" style={{ color }}>{score}</span>
          </div>
          <div className="h-2 bg-slate-100 dark:bg-slate-700 rounded-full overflow-hidden">
            <div
              role="progressbar"
              aria-label={t('report_ui.skill_score', { name })}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(score)}
              className="h-full rounded-full"
              style={{
                width: `${width}%`,
                background: `linear-gradient(90deg, ${tokens.color.primary.value}, ${tokens.color.secondary.value})`,
                transition: 'width 1s cubic-bezier(0.34,1.56,0.64,1)',
              }}
            />
          </div>
        </div>
      </div>
    </motion.div>
  );
}

/* ── Feedback Card ── */
function FeedbackCard({ type, items }) {
  const { t } = useTranslation();
  const config = {
    good: {
      icon: <CheckCircle2 className="w-5 h-5" />,
      borderColor: tokens.color.success.value,
      iconBg: '#DCFCE7',
      iconColor: tokens.color.success.value,
    },
    improve: {
      icon: <Lightbulb className="w-5 h-5" />,
      borderColor: tokens.color.warning.value,
      iconBg: '#FEF9C3',
      iconColor: tokens.color.warning.value,
    },
    vocab: {
      icon: <BookOpen className="w-5 h-5" />,
      borderColor: tokens.color.primary.value,
      iconBg: `${tokens.color.primary.value}15`,
      iconColor: tokens.color.primary.value,
    },
  };

  const c = config[type];
  if (!c || !items || items.length === 0) return null;

  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true }}
      transition={{ duration: 0.4 }}
      className="bg-white dark:bg-slate-800 rounded-2xl p-5 border-l-4 border border-slate-100 dark:border-slate-700 shadow-sm"
      style={{ borderLeftColor: c.borderColor }}
    >
      <div className="flex items-center gap-3 mb-4">
        <div
          className="w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0"
          style={{ backgroundColor: c.iconBg, color: c.iconColor }}
        >
          {c.icon}
        </div>
        <h3 className="font-semibold text-slate-800 dark:text-white text-sm">{t(`report_ui.feedback_${type}`)}</h3>
      </div>

      {type === 'vocab' ? (
        <div className="flex flex-wrap gap-2">
          {items.map((item, i) => (
            <div
              key={i}
              className="px-3 py-2 rounded-xl text-sm"
              style={{ backgroundColor: `${tokens.color.primary.value}10` }}
            >
              {typeof item === 'object' ? (
                <>
                  <span className="font-semibold text-slate-800 dark:text-white block">{item.word}</span>
                  <span className="text-xs text-slate-500">{item.meaning}</span>
                </>
              ) : (
                <span className="font-medium" style={{ color: tokens.color.primary.value }}>{item}</span>
              )}
            </div>
          ))}
        </div>
      ) : (
        <ul className="space-y-2.5">
          {items.map((item, i) => (
            <li key={i} className="flex items-start gap-2 text-sm text-slate-600 dark:text-slate-400">
              <span
                className="w-1.5 h-1.5 rounded-full mt-1.5 flex-shrink-0"
                style={{ backgroundColor: c.borderColor }}
              />
              {item}
            </li>
          ))}
        </ul>
      )}
    </motion.div>
  );
}

/* ── Conversation Timeline ── */
function ConversationTimeline({ messages }) {
  const { i18n } = useTranslation();
  const filtered = messages.filter(m => m.text || m.content);

  if (filtered.length === 0) return null;

  return (
    <div className="space-y-3">
      {filtered.map((msg, i) => {
        const isUser = msg.sender === 'user' || msg.role === 'user';
        const text = msg.text || msg.content || '';
        const time = msg.timestamp
          ? new Date(msg.timestamp).toLocaleTimeString(i18n.resolvedLanguage, { hour: '2-digit', minute: '2-digit' })
          : '';
        const taskScore = msg.taskScore || msg.score;

        return (
          <motion.div
            key={i}
            initial={{ opacity: 0, y: 8 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ delay: i * 0.04, duration: 0.3 }}
            className={`flex gap-3 items-start ${isUser ? 'flex-row-reverse' : 'flex-row'}`}
          >
            {/* Avatar */}
            <div
              className="w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0 text-base"
              style={{ backgroundColor: '#F1F5F9' }}
            >
              {isUser ? '👤' : <svg viewBox="-50 -50 100 100" width="28" height="28"><ellipse cx="0" cy="2" rx="42" ry="40" fill="#8B87C0" stroke="#3D3B6E" strokeWidth="3"/><ellipse cx="0" cy="16" rx="20" ry="16" fill="#AAA7D0"/><circle cx="-14" cy="-8" r="14" fill="#E8B892"/><circle cx="14" cy="-8" r="14" fill="#E8B892"/><circle cx="-14" cy="-8" r="10" fill="#fff"/><circle cx="14" cy="-8" r="10" fill="#fff"/><circle cx="-12" cy="-6" r="5.5" fill="#3A2510"/><circle cx="16" cy="-6" r="5.5" fill="#3A2510"/><circle cx="-9" cy="-9" r="2" fill="#fff"/><circle cx="19" cy="-9" r="2" fill="#fff"/><path d="M -2.5 5 L 2.5 5 L 0 10 Z" fill="#D4944A"/></svg>}
            </div>

            {/* Bubble */}
            <div className={`flex flex-col gap-1 max-w-[78%] ${isUser ? 'items-end' : 'items-start'}`}>
              <div
                className="px-4 py-2.5 rounded-2xl text-sm leading-relaxed"
                style={isUser
                  ? { background: `linear-gradient(135deg, ${tokens.color.primary.value}, ${tokens.color.secondary.value})`, color: '#fff', borderRadius: '16px 16px 4px 16px' }
                  : { backgroundColor: '#F8FAFC', color: '#374151', borderRadius: '4px 16px 16px 16px', border: '1px solid #E5E7EB' }
                }
              >
                {text}
              </div>
              <div className="flex items-center gap-2 px-1">
                {time && <span className="text-xs text-slate-400">{time}</span>}
                {isUser && taskScore != null && (
                  <span
                    className="text-xs font-semibold px-1.5 py-0.5 rounded-full"
                    style={{ backgroundColor: `${tokens.color.success.value}15`, color: tokens.color.success.value }}
                  >
                    🎯 {taskScore}
                  </span>
                )}
              </div>
            </div>
          </motion.div>
        );
      })}
    </div>
  );
}

/* ── Main PracticeReport ── */
export function PracticeReport({
  scenarioTitle,
  reviewData,
  messages = [],
  durationSeconds,
  onClose,
  onRestart,
  onNextScenario,
  onSelectOther,
  hasNextScenario = false,
  onCheckin,
}) {
  const { t, i18n } = useTranslation();
  const [checkinDone, setCheckinDone] = useState(false);
  const [checkinLoading, setCheckinLoading] = useState(false);
  const [checkinError, setCheckinError] = useState('');

  const handleCheckin = async () => {
    if (!onCheckin || checkinDone) return;
    setCheckinError('');
    setCheckinLoading(true);
    try {
      await onCheckin();
      setCheckinDone(true);
    } catch (e) {
      setCheckinError(true);
    } finally {
      setCheckinLoading(false);
    }
  };

  // Task completion progress is not an assessment. Only display scores that
  // the backend actually supplied; null, numeric strings and pending are unknown.
  const analysis = reviewData?.analysis || {};
  const assessmentPending = analysis.evaluation_status === 'pending' || reviewData?.evaluation_status === 'pending';
  const hasOverallScore = !assessmentPending && isValidScore(analysis.overall_score);

  // Prefer backend detail_scores from the configured deep-evaluation model
  const backendScores = analysis?.detail_scores;
  const hasDetailedScores = !assessmentPending && backendScores && ['pronunciation', 'fluency', 'intonation', 'vocabulary']
    .every(key => isValidScore(backendScores[key]));

  const skills = [
    { icon: '🎯', id: 'pronunciation', score: backendScores?.pronunciation, delay: 0 },
    { icon: '💬', id: 'fluency', score: backendScores?.fluency, delay: 100 },
    { icon: '🗣️', id: 'intonation', score: backendScores?.intonation, delay: 200 },
    { icon: '📝', id: 'vocabulary', score: backendScores?.vocabulary, delay: 300 },
  ];

  const strengths = Array.isArray(analysis.strengths) ? analysis.strengths : [];
  const weaknesses = Array.isArray(analysis.weaknesses) ? analysis.weaknesses : [];
  // recommendations may arrive as an array (production workflow), an object with
  // `specific`/`overall` keys (debug magic-passcode path), or be missing entirely.
  // Normalize to a flat string[] before filtering so the render never crashes.
  const rawRecs = reviewData?.recommendations;
  const recommendations = Array.isArray(rawRecs)
    ? rawRecs
    : rawRecs && typeof rawRecs === 'object'
      ? [
          ...(Array.isArray(rawRecs.specific) ? rawRecs.specific : []),
          ...(typeof rawRecs.overall === 'string' ? [rawRecs.overall] : []),
        ]
      : [];

  // Merge weaknesses + recommendations for improve card
  const improveItems = [
    ...weaknesses,
    ...recommendations.filter(r => typeof r === 'string' && !weaknesses.includes(r)),
  ].slice(0, 4);

  // Extract vocab from messages (words in AI corrections)
  const vocabItems = extractVocabFromMessages(messages);

  // Derive specific feedback only from validated backend dimensions. Otherwise
  // retain general practice guidance without inventing acoustic measurements.
  const derivedStrengths = hasDetailedScores
    ? skills.filter(s => s.score >= 75).map(s => t(`report_ui.strength_${s.id}`))
    : [];
  const derivedImprove = hasDetailedScores
    ? skills.filter(s => s.score < 65).map(s => t(`report_ui.improve_${s.id}`))
    : [];

  const finalStrengths = strengths.length > 0
    ? strengths
    : (derivedStrengths.length > 0 ? derivedStrengths : [t('report_ui.strength_default')]);
  const finalImproveItems = improveItems.length > 0
    ? improveItems
    : (derivedImprove.length > 0 ? derivedImprove : [t('report_ui.improve_default')]);

  // Format duration
  const durationStr = durationSeconds
    ? t('report_ui.duration', { minutes: Math.floor(durationSeconds / 60), seconds: durationSeconds % 60 })
    : null;

  const stars = hasOverallScore && typeof analysis.stars === 'number'
    && Number.isFinite(analysis.stars) && analysis.stars >= 0 && analysis.stars <= 5
    ? analysis.stars : null;

  return (
    <AccessibleDialog
      title={t('report_ui.title')}
      description={t('report_ui.description', { scenario: scenarioTitle || t('qa_ui.scenario_practice') })}
      onClose={onClose}
      closeLabel={t('report_ui.close')}
      showCloseButton={false}
      overlayClassName="!items-stretch !bg-background-light !p-0 dark:!bg-background-dark"
      panelClassName="!h-[100dvh] !max-w-lg !overflow-y-auto !rounded-none !bg-background-light dark:!bg-background-dark"
      zIndex={280}
    >
      <div className="max-w-lg mx-auto px-4 pb-10">

        {/* ── Header ── */}
        <div className="flex items-center justify-between py-5 sticky top-0 bg-background-light/95 dark:bg-background-dark/95 backdrop-blur-sm z-10 border-b border-slate-100 dark:border-slate-800 mb-6">
          <button
            onClick={onClose}
            className="flex items-center gap-1.5 text-slate-500 hover:text-primary transition-colors"
          >
            <ArrowLeft className="w-5 h-5" />
            <span className="text-sm font-medium">{t('back')}</span>
          </button>
          <h1 className="text-base font-bold text-slate-900 dark:text-white">{t('report_ui.title')}</h1>
          <div className="w-16" />
        </div>

        {/* Practice insufficient warning */}
        {analysis.sufficient === false && (
          <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-2xl p-4 mb-5">
            <div className="flex items-start gap-3">
              <span className="text-xl flex-shrink-0">⚠️</span>
              <div className="flex-1">
                <h3 className="font-semibold text-amber-900 dark:text-amber-100 text-sm">{t('report_ui.insufficient')}</h3>
                <p className="text-xs text-amber-800 dark:text-amber-200 mt-1">{t('report_ui.insufficient_hint')}</p>
              </div>
            </div>
          </div>
        )}

        {/* ── Score Card ── */}
        <motion.div
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4 }}
          className="bg-white dark:bg-slate-800 rounded-3xl p-6 shadow-brand border border-slate-100 dark:border-slate-700 mb-5 flex flex-col items-center gap-4"
        >
          {hasOverallScore ? (
            <ScoreRing score={analysis.overall_score} />
          ) : (
            <p role="status" className="text-sm text-slate-600 dark:text-slate-300 text-center">
              {t('practiceReport.assessmentPending')}
            </p>
          )}

          {/* Stars */}
          {stars !== null && <div className="flex items-center gap-1">
            {[1,2,3,4,5].map(i => (
              <Star
                key={i}
                className="w-5 h-5"
                fill={i <= stars ? '#FBBF24' : 'none'}
                stroke={i <= stars ? '#FBBF24' : '#D1D5DB'}
              />
            ))}
          </div>}

          {/* Meta */}
          <div className="flex flex-col items-center gap-1">
            <span className="text-lg font-bold text-slate-900 dark:text-white">
              {scenarioTitle || t('qa_ui.scenario_practice')}
            </span>
            <div className="flex items-center gap-3 text-sm text-slate-400">
              {durationStr && (
                <span className="flex items-center gap-1">
                  <Clock className="w-3.5 h-3.5" />
                  {durationStr}
                </span>
              )}
              <span>{new Date().toLocaleDateString(i18n.resolvedLanguage)}</span>
            </div>
          </div>

          {/* AI Comprehensive Feedback */}
          <div className="w-full border-t border-slate-100 dark:border-slate-700 pt-4 space-y-2">
            {analysis.eval_reason && (
              <p className="text-xs text-indigo-600 dark:text-indigo-400 text-center font-medium">
                {analysis.eval_reason}
              </p>
            )}
            {analysis.summary && (
              <p className="text-sm text-slate-600 dark:text-slate-300 text-center leading-relaxed">
                {analysis.summary}
              </p>
            )}
          </div>
        </motion.div>

        {/* ── Skill Analysis ── */}
        <h2 className="text-base font-bold text-slate-900 dark:text-white mb-3">{t('report_ui.skills')}</h2>
        {hasDetailedScores ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-5">
            {skills.map((s) => (
              <SkillBar key={s.id} name={t(`report_ui.skill_${s.id}`)} {...s} />
            ))}
          </div>
        ) : (
          <div role="status" className="mb-5 rounded-2xl border border-indigo-100 bg-indigo-50 p-4 text-sm leading-relaxed text-indigo-900 dark:border-indigo-800 dark:bg-indigo-950/40 dark:text-indigo-100">
            {t('report_ui.detail_pending')}
          </div>
        )}

        {/* ── Feedback Cards ── finalStrengths/finalImproveItems 总有兜底内容，
            「详细反馈」恒显；vocabItems 来自对话纠错，可能为空，单独判断。 */}
        <h2 className="text-base font-bold text-slate-900 dark:text-white mb-3">{t('report_ui.detail')}</h2>
        <div className="space-y-3 mb-5">
          {finalStrengths.length > 0 && <FeedbackCard type="good" items={finalStrengths} />}
          {finalImproveItems.length > 0 && <FeedbackCard type="improve" items={finalImproveItems} />}
          {vocabItems.length > 0 && <FeedbackCard type="vocab" items={vocabItems} />}
        </div>

        {/* ── Conversation Timeline ── */}
        {messages.length > 0 && (
          <>
            <h2 className="text-base font-bold text-slate-900 dark:text-white mb-3">{t('report_ui.timeline')}</h2>
            <div className="bg-white dark:bg-slate-800 rounded-2xl p-4 border border-slate-100 dark:border-slate-700 shadow-sm mb-5">
              <ConversationTimeline messages={messages} />
            </div>
          </>
        )}

        {/* ── Checkin CTA ── */}
        {onCheckin && (
          <motion.button
            whileHover={!checkinDone ? { scale: 1.01 } : {}}
            whileTap={!checkinDone ? { scale: 0.98 } : {}}
            onClick={handleCheckin}
            disabled={checkinLoading || checkinDone}
            className={`w-full py-4 rounded-2xl font-bold text-base flex items-center justify-center gap-2 mb-4 shadow-brand ${
              checkinDone
                ? 'bg-success/10 text-success cursor-default border border-success/20'
                : 'text-white'
            }`}
            style={checkinDone ? {} : { background: 'linear-gradient(135deg, #10B981, #059669)' }}
          >
            {checkinLoading ? (
              <div className="w-5 h-5 rounded-full border-2 border-white/40 border-t-white animate-spin" />
            ) : checkinDone ? (
              <>
                <CheckCircle className="w-5 h-5" />
                {t('report_ui.checked_in')}
              </>
            ) : (
              <>
                <Flame className="w-5 h-5" />
                {t('report_ui.checkin')}
              </>
            )}
          </motion.button>
        )}
        {checkinError && (
          <p role="alert" className="-mt-2 mb-4 text-center text-sm text-red-600 dark:text-red-300">
            {t('report_ui.checkin_failed')}
          </p>
        )}

        {/* ── Action Buttons ── */}
        <div className="space-y-3">
          {hasNextScenario && (
            <motion.button
              whileHover={{ scale: 1.01 }}
              whileTap={{ scale: 0.98 }}
              onClick={onNextScenario}
              className="w-full py-4 rounded-2xl text-white font-bold flex items-center justify-center gap-2 shadow-brand"
              style={{ background: 'linear-gradient(135deg, #637FF1, #a47af6)' }}
            >
              {t('report_ui.next_scenario')}
              <ChevronRight className="w-5 h-5" />
            </motion.button>
          )}

          <motion.button
            whileHover={{ scale: 1.01 }}
            whileTap={{ scale: 0.98 }}
            onClick={onRestart}
            className="w-full py-3.5 rounded-2xl font-semibold flex items-center justify-center gap-2 border-2 border-primary text-primary bg-primary/5 hover:bg-primary/10 transition"
          >
            <RotateCcw className="w-4 h-4" />
            {t('report_ui.restart')}
          </motion.button>

          <button
            onClick={onSelectOther}
            className="w-full py-3 text-slate-400 text-sm hover:text-primary transition"
          >
            {t('report_ui.other_scenario')}
          </button>
        </div>
      </div>
    </AccessibleDialog>
  );
}

/* ── Helpers ── */
function extractVocabFromMessages(messages) {
  const vocab = [];
  messages.forEach(msg => {
    if (msg.sender === 'ai' || msg.role === 'ai' || msg.role === 'assistant') {
      const text = msg.text || msg.content || '';
      // Extract quoted words/phrases from AI corrections
      const matches = text.match(/"([^"]{2,30})"/g);
      if (matches) {
        matches.slice(0, 3).forEach(m => {
          const word = m.replace(/"/g, '').trim();
          if (word.length > 1 && !vocab.find(v => v.word === word)) {
            vocab.push({ word, meaning: '' });
          }
        });
      }
    }
  });
  return vocab.slice(0, 6);
}

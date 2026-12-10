import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { userAPI } from '../services/api';
import { motion, AnimatePresence } from 'motion/react';
import { ArrowLeft, Flame, Check, CheckCircle, PlusCircle, Info } from 'lucide-react';
import BottomNav from '../components/BottomNav';
import { useTranslation } from 'react-i18next';

function Checkin() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { user, loading } = useAuth();

  const [stats, setStats] = useState(null);
  const [history, setHistory] = useState([]);
  const [isCheckinLoading, setIsCheckinLoading] = useState(false);
  const [showSuccess, setShowSuccess] = useState(false);
  const [checkinResult, setCheckinResult] = useState(null);

  useEffect(() => {
    if (!loading && !user) {
      navigate('/login');
      return;
    }
    if (user) {
      loadData();
    }
  }, [user, loading, navigate]);

  const loadData = async () => {
    try {
      const [statsRes, historyRes] = await Promise.all([
        userAPI.getCheckinStats(),
        userAPI.getCheckinHistory(30)
      ]);
      setStats(statsRes);
      setHistory(historyRes);
    } catch (error) {
      console.error('Failed to load checkin data:', error);
    }
  };

  const handleCheckin = async () => {
    if (stats?.checkedInToday) return;
    setIsCheckinLoading(true);
    try {
      const result = await userAPI.checkin();
      setCheckinResult(result);
      setShowSuccess(true);
      await loadData();
    } catch (error) {
      console.error('Checkin failed:', error);
    } finally {
      setIsCheckinLoading(false);
    }
  };

  const getLast7Days = () => {
    const days = [];
    for (let i = 6; i >= 0; i--) {
      const date = new Date();
      date.setDate(date.getDate() - i);
      days.push(date.toISOString().split('T')[0]);
    }
    return days;
  };

  const isDateCheckedIn = (dateStr) => {
    return history.some(h => {
      const checkinDate = new Date(h.checkin_date).toISOString().split('T')[0];
      return checkinDate === dateStr;
    });
  };

  const getDayLabel = (dateStr) => {
    const date = new Date(dateStr);
    const today = new Date().toISOString().split('T')[0];
    if (dateStr === today) return t('qa_ui.today_short');
    return new Intl.DateTimeFormat(i18n.language, { weekday: 'narrow' }).format(date);
  };

  const getDateNum = (dateStr) => new Date(dateStr).getDate();

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-900">
        <div className="w-10 h-10 rounded-full border-2 border-primary/30 border-t-primary animate-spin" />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background-light dark:bg-background-dark">
      {/* Header */}
      <header className="bg-white dark:bg-slate-800 border-b border-slate-100 dark:border-slate-700 px-4 py-3">
        <div className="max-w-lg mx-auto flex items-center justify-between">
        <button
          aria-label={t('qa_ui.back_profile')}
            onClick={() => navigate('/profile')}
            className="p-2 -ml-2 text-slate-600 dark:text-slate-400 hover:text-primary transition-colors"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <h1 className="font-bold text-lg text-slate-900 dark:text-white">{t('qa_ui.daily_checkin').replace(/^🔥\s*/, '')}</h1>
          <div className="w-9" />
        </div>
      </header>

      <main className="max-w-lg mx-auto p-4 space-y-4">
        {/* Streak Card */}
        <motion.div
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          className="rounded-2xl p-6 text-white shadow-brand-lg"
          style={{ background: 'linear-gradient(135deg, #637FF1, #a47af6)' }}
        >
          <div className="flex items-center justify-between mb-4">
            <div>
              <p className="text-white/70 text-sm">{t('qa_ui.current_streak')}</p>
              <p className="text-4xl font-bold">{t('qa_ui.day_count', { count: stats?.currentStreak || 0 })}</p>
            </div>
            <div className="w-16 h-16 bg-white/20 rounded-full flex items-center justify-center">
              <Flame className="w-8 h-8 text-white" />
            </div>
          </div>
          <div className="flex justify-between text-sm">
            <div>
              <p className="text-white/70">{t('qa_ui.total_checkins')}</p>
              <p className="font-semibold">{t('qa_ui.day_count', { count: stats?.totalCheckins || 0 })}</p>
            </div>
            <div>
              <p className="text-white/70">{t('qa_ui.points_earned')}</p>
              <p className="font-semibold">{stats?.totalPointsFromCheckins || 0}</p>
            </div>
          </div>
        </motion.div>

        {/* Week Calendar */}
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.1 }}
          className="bg-white dark:bg-slate-800 rounded-2xl p-4 shadow-brand border border-slate-100 dark:border-slate-700"
        >
          <h3 className="font-medium text-slate-900 dark:text-white mb-4">{t('qa_ui.this_week')}</h3>
          <div className="grid grid-cols-7 gap-2">
            {getLast7Days().map(date => {
              const checked = isDateCheckedIn(date);
              const isToday = date === new Date().toISOString().split('T')[0];
              return (
                <div key={date} className="flex flex-col items-center">
                  <span className="text-xs text-slate-500 mb-1">{getDayLabel(date)}</span>
                  <div
                    className={`w-9 h-9 rounded-full flex items-center justify-center text-sm font-medium transition-all ${
                      checked
                        ? 'text-white'
                        : isToday
                          ? 'bg-primary/10 text-primary border-2 border-primary border-dashed'
                          : 'bg-slate-100 dark:bg-slate-700 text-slate-400'
                    }`}
                    style={checked ? { background: 'linear-gradient(135deg, #637FF1, #a47af6)' } : {}}
                  >
                    {checked ? <Check className="w-4 h-4" /> : getDateNum(date)}
                  </div>
                </div>
              );
            })}
          </div>
        </motion.div>

        {/* Checkin Button */}
        <motion.button
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.15 }}
          whileHover={!stats?.checkedInToday ? { scale: 1.01 } : {}}
          whileTap={!stats?.checkedInToday ? { scale: 0.98 } : {}}
          onClick={handleCheckin}
          disabled={isCheckinLoading || stats?.checkedInToday}
          className={`w-full py-4 rounded-2xl font-bold text-base flex items-center justify-center gap-2 transition-all shadow-brand ${
            stats?.checkedInToday
              ? 'bg-slate-200 dark:bg-slate-700 text-slate-500 cursor-not-allowed'
              : 'text-white'
          }`}
          style={stats?.checkedInToday ? {} : { background: 'linear-gradient(135deg, #10B981, #059669)' }}
        >
          {isCheckinLoading ? (
            <div className="w-5 h-5 rounded-full border-2 border-white/40 border-t-white animate-spin" />
          ) : stats?.checkedInToday ? (
            <>
              <CheckCircle className="w-5 h-5" />
              {t('qa_ui.checked_in_today')}
            </>
          ) : (
            <>
              <PlusCircle className="w-5 h-5" />
              {t('qa_ui.checkin_now')}
            </>
          )}
        </motion.button>

        {/* Rules */}
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.2 }}
          className="bg-white dark:bg-slate-800 rounded-2xl p-4 shadow-brand border border-slate-100 dark:border-slate-700"
        >
          <h3 className="font-medium text-slate-900 dark:text-white mb-3">{t('qa_ui.checkin_rules')}</h3>
          <ul className="space-y-2 text-sm text-slate-600 dark:text-slate-400">
            <li className="flex items-start gap-2">
              <Check className="w-4 h-4 text-success mt-0.5 flex-shrink-0" />
              {t('qa_ui.checkin_rule_base')}
            </li>
            <li className="flex items-start gap-2">
              <Check className="w-4 h-4 text-success mt-0.5 flex-shrink-0" />
              {t('qa_ui.checkin_rule_streak')}
            </li>
            <li className="flex items-start gap-2">
              <Info className="w-4 h-4 text-warning mt-0.5 flex-shrink-0" />
              {t('qa_ui.checkin_rule_reset')}
            </li>
          </ul>
        </motion.div>

        {/* History */}
        {history.length > 0 && (
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.25 }}
            className="bg-white dark:bg-slate-800 rounded-2xl p-4 shadow-brand border border-slate-100 dark:border-slate-700"
          >
            <h3 className="font-medium text-slate-900 dark:text-white mb-3">{t('qa_ui.checkin_history')}</h3>
            <div className="space-y-2 max-h-80 overflow-y-auto">
              {history.slice(0, 10).map((record, idx) => (
                <div key={idx} className="flex items-center justify-between py-2 border-b border-slate-100 dark:border-slate-700 last:border-0">
                  <div className="flex items-center gap-3">
                    <div className="w-8 h-8 bg-success/10 rounded-full flex items-center justify-center">
                      <Check className="w-4 h-4 text-success" />
                    </div>
                    <div>
                      <p className="text-sm font-medium text-slate-900 dark:text-white">
                        {new Date(record.checkin_date).toLocaleDateString(i18n.resolvedLanguage, { month: 'short', day: 'numeric' })}
                      </p>
                      <p className="text-xs text-slate-500">{t('qa_ui.checkin_streak_days', { days: record.streak_count })}</p>
                    </div>
                  </div>
                  <span className="text-sm font-medium text-success">+{record.points_earned}</span>
                </div>
              ))}
            </div>
          </motion.div>
        )}
      </main>

      {/* Success Modal */}
      <AnimatePresence>
        {showSuccess && checkinResult && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
          >
            <motion.div
              initial={{ scale: 0.85, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.85, opacity: 0 }}
              className="bg-white dark:bg-slate-800 rounded-3xl p-6 mx-4 max-w-sm w-full text-center shadow-brand-lg"
            >
              <div className="text-5xl mb-4">🎉</div>
              <h2 className="text-xl font-bold text-slate-900 dark:text-white mb-2">{t('qa_ui.checkin_success')}</h2>
              <p className="text-slate-600 dark:text-slate-400 mb-1">
                {t('qa_ui.checkin_points_earned', { points: checkinResult.pointsEarned ?? checkinResult.checkin?.points_earned })}
              </p>
              <p className="text-sm text-slate-500 mb-6">
                {t('qa_ui.checkin_streak_days', { days: checkinResult.streak ?? checkinResult.checkin?.streak_count })}
              </p>
              <motion.button
                whileHover={{ scale: 1.01 }}
                whileTap={{ scale: 0.98 }}
                onClick={() => setShowSuccess(false)}
                className="w-full py-3 text-white rounded-xl font-bold"
                style={{ background: 'linear-gradient(135deg, #637FF1, #a47af6)' }}
              >
                {t('qa_ui.checkin_done')}
              </motion.button>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
      <BottomNav currentPage="profile" />
    </div>
  );
}

export default Checkin;

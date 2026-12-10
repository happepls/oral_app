import React, { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import GoogleSignInButton from '../components/GoogleSignInButton';
import { useAuth } from '../contexts/AuthContext';
import LanguageSwitcher from '../components/LanguageSwitcher';
import PhoneAuthForm from '../components/PhoneAuthForm';
import { validateAuthForm } from '../utils/authFormValidation';
import { motion } from 'motion/react';
import { ArrowLeft, Eye, EyeOff } from 'lucide-react';

function Login() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const requestedReturn = searchParams.get('return_to') || '';
  const loginDestination = requestedReturn.startsWith('/') && !requestedReturn.startsWith('//')
    ? requestedReturn
    : '/discovery';
  const { login, loginWithGoogle, loading } = useAuth();
  const { t, i18n } = useTranslation();
  const [mode, setMode] = useState('email'); // 'email' | 'phone'
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState(searchParams.get('reason') === 'session_revoked'
    ? 'session_revoked_notice' : '');

  const googleContainerRef = useRef(null);
  const emailSubmitRef = useRef(null);
  const [googleButtonWidth, setGoogleButtonWidth] = useState(360);

  useEffect(() => {
    const container = googleContainerRef.current;
    if (!container) return undefined;

    const updateWidth = () => {
      // Google adds roughly 20px around the configured button width.
      setGoogleButtonWidth(Math.max(200, Math.min(360, Math.floor(container.clientWidth - 20))));
    };
    updateWidth();

    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', updateWidth);
      return () => window.removeEventListener('resize', updateWidth);
    }

    const observer = new ResizeObserver(updateWidth);
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  const googleLocale = {
    de: 'de',
    en: 'en',
    es: 'es',
    fr: 'fr',
    ja: 'ja',
    ko: 'ko',
    pt: 'pt_BR',
    ru: 'ru',
    zh: 'zh_CN',
  }[(i18n.resolvedLanguage || i18n.language)?.split('-')[0]] || 'zh_CN';

  const handleGoogleSuccess = async (credential) => {
    const result = await loginWithGoogle(credential);
    if (result.success) {
      navigate(loginDestination);
    } else {
      setError('login_google_fail');
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    const validation = validateAuthForm(e.currentTarget);
    setError(validation);
    if (validation) return;
    const result = await login({ email, password });
    if (result.success) {
      navigate(loginDestination);
    } else if (result.code === 'invalid_credentials') {
      setError('login_invalid_credentials');
    } else {
      setError('login_fail');
    }
  };

  return (
    <div className="relative flex min-h-[100dvh] w-full flex-col items-center bg-background-light dark:bg-background-dark p-4">
      {/* Logo top */}
      <div className="w-full max-w-md flex justify-center pt-4 pb-3 sm:pt-10 sm:pb-6">
        <img src="/guaji-logo.svg" alt="Guaji" className="h-16 w-16" />
      </div>

      <motion.div
        initial={{ opacity: 0, y: 16 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.3 }}
        className="w-full max-w-md"
      >
        <div className="bg-white dark:bg-slate-800 rounded-3xl p-5 sm:p-8 shadow-brand border border-slate-100 dark:border-slate-700">
          {/* Header row */}
          <div className="flex items-center justify-between mb-4 sm:mb-6">
            <button
              type="button"
              onClick={() => navigate('/welcome')}
              className="flex min-h-11 items-center gap-1.5 text-slate-500 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded-lg transition-colors"
            >
              <ArrowLeft className="w-4 h-4" />
              <span className="text-sm">{t('back')}</span>
            </button>
            <LanguageSwitcher />
          </div>

          <h1 className="text-slate-900 dark:text-white text-2xl font-bold mb-1">{t('login_title')}</h1>
          <p className="text-slate-500 dark:text-slate-400 text-sm mb-4 sm:mb-6">{t('login_subtitle')}</p>

          {/* 登录方式切换：邮箱 / 手机号 */}
          <div className="flex gap-2 mb-4 p-1 bg-slate-100 dark:bg-slate-700 rounded-xl" role="tablist" aria-label={t('login_method_label')}>
            <button
              id="login-tab-email"
              type="button"
              disabled={loading}
              role="tab"
              aria-selected={mode === 'email'}
              aria-controls="login-panel-email"
              onClick={() => { setMode('email'); setError(''); }}
              className={`flex-1 min-h-11 py-2 rounded-lg text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 transition ${mode === 'email' ? 'bg-white dark:bg-slate-800 text-primary-dark dark:text-primary-light shadow-sm' : 'text-slate-600 dark:text-slate-300'}`}
            >
              {t('login_tab_email')}
            </button>
            <button
              id="login-tab-phone"
              type="button"
              disabled={loading}
              role="tab"
              aria-selected={mode === 'phone'}
              aria-controls="login-panel-phone"
              onClick={() => { setMode('phone'); setError(''); }}
              className={`flex-1 min-h-11 py-2 rounded-lg text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 transition ${mode === 'phone' ? 'bg-white dark:bg-slate-800 text-primary-dark dark:text-primary-light shadow-sm' : 'text-slate-600 dark:text-slate-300'}`}
            >
              {t('login_tab_phone')}
            </button>
          </div>

          {error && (
            <div id="login-error" role="alert" aria-live="assertive" className="mb-4 bg-red-50 border border-red-200 text-red-600 px-4 py-3 rounded-xl text-sm">
              {t(error)}
            </div>
          )}

          {mode === 'email' ? (
            <form id="login-panel-email" role="tabpanel" aria-labelledby="login-tab-email" noValidate onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label htmlFor="login-email" className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  {t('email_label')}
                </label>
                <input
                  id="login-email"
                  name="email"
                  type="email"
                  autoComplete="email"
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? 'login-error' : undefined}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                  disabled={loading}
                  className="w-full px-4 py-3 rounded-xl border border-slate-200 dark:border-slate-600 bg-slate-50 dark:bg-slate-700 text-slate-900 dark:text-white focus:border-primary focus:ring-2 focus:ring-primary/20 outline-none disabled:opacity-50 transition"
                  placeholder="your@email.com"
                />
              </div>

              <div>
                <label htmlFor="login-password" className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  {t('password_label')}
                </label>
                <div className="relative">
                  <input
                    id="login-password"
                    name="password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    aria-invalid={error ? true : undefined}
                    aria-describedby={error ? 'login-error' : undefined}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    disabled={loading}
                    onFocus={() => {
                      // With a software keyboard open, keep the primary action in
                      // the visual viewport instead of leaving it below the fold.
                      window.requestAnimationFrame(() => emailSubmitRef.current?.scrollIntoView({ block: 'nearest' }));
                    }}
                    className="w-full px-4 py-3 pr-11 rounded-xl border border-slate-200 dark:border-slate-600 bg-slate-50 dark:bg-slate-700 text-slate-900 dark:text-white focus:border-primary focus:ring-2 focus:ring-primary/20 outline-none disabled:opacity-50 transition"
                    placeholder="••••••••"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? t('password_hide') : t('password_show')}
                    className="absolute right-2 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-lg text-slate-400 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 transition-colors"
                  >
                    {showPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                  </button>
                </div>
                <div className="mt-1.5 text-right">
                  <button
                    type="button"
                    onClick={() => navigate('/forgot-password')}
                    className="min-h-11 px-1 text-xs text-primary-dark dark:text-primary-light hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded"
                  >
                    {t('login_forgot_password')}
                  </button>
                </div>
              </div>

              <motion.button
                ref={emailSubmitRef}
                whileHover={{ scale: 1.01 }}
                whileTap={{ scale: 0.98 }}
                type="submit"
                disabled={loading}
                className="w-full mt-2 flex items-center justify-center rounded-xl h-12 px-5 text-white text-base font-bold transition disabled:opacity-50 disabled:cursor-not-allowed shadow-brand"
                style={{ background: loading ? '#94A3B8' : 'linear-gradient(135deg, #637FF1, #a47af6)' }}
              >
                {loading ? t('login_loading') : t('login_submit')}
              </motion.button>
            </form>
          ) : (
            <PhoneAuthForm idPrefix="login" onSuccess={() => navigate(loginDestination)} />
          )}

          <div className="mt-6">
            <div className="flex items-center gap-3 mb-4">
              <hr className="flex-1 border-slate-200 dark:border-slate-700" />
              <span className="text-xs text-slate-600 dark:text-slate-300">{t('or_divider')}</span>
              <hr className="flex-1 border-slate-200 dark:border-slate-700" />
            </div>
            <div ref={googleContainerRef} className="flex w-full justify-center overflow-hidden">
              <GoogleSignInButton
                onSuccess={handleGoogleSuccess}
                onError={() => setError('login_google_fail')}
                label={t('login_google_label')}
                locale={googleLocale}
                width={String(googleButtonWidth)}
              />
            </div>
          </div>

          <p className="text-center text-slate-500 dark:text-slate-400 text-sm mt-6">
            {t('login_no_account')}{' '}
            <button
              type="button"
              onClick={() => navigate('/register')}
              className="min-h-11 px-1 text-primary-dark dark:text-primary-light font-semibold hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded"
            >
              {t('login_register_link')}
            </button>
          </p>
        </div>
      </motion.div>
    </div>
  );
}

export default Login;

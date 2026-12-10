import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { validateAuthForm } from '../utils/authFormValidation';
import { useAuth } from '../contexts/AuthContext';
import LanguageSwitcher from '../components/LanguageSwitcher';
import PhoneAuthForm from '../components/PhoneAuthForm';
import { motion } from 'motion/react';
import { ArrowLeft, Eye, EyeOff } from 'lucide-react';

function Register() {
  const navigate = useNavigate();
  const { register, loading } = useAuth();
  const { t } = useTranslation();
  const [formData, setFormData] = useState({
    name: '',
    email: '',
    password: '',
    confirmPassword: ''
  });
  const [error, setError] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [mode, setMode] = useState('email');

  const handleChange = (e) => {
    setFormData({ ...formData, [e.target.name]: e.target.value });
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    const validation = validateAuthForm(e.currentTarget);
    setError(validation);
    if (validation) return;

    if (formData.password !== formData.confirmPassword) {
      setError('err_password_mismatch');
      return;
    }
    if (formData.password.length < 8) {
      setError('err_password_min');
      return;
    }
    if (!/[a-z]/.test(formData.password)) {
      setError('err_password_lower');
      return;
    }
    if (!/[A-Z]/.test(formData.password)) {
      setError('err_password_upper');
      return;
    }
    if (!/[0-9]/.test(formData.password)) {
      setError('err_password_digit');
      return;
    }

    const result = await register({
      username: formData.name,
      email: formData.email,
      password: formData.password
    });

    if (result.success) {
      navigate('/quick-experience');
    } else {
      setError(/already exists/i.test(result.message || '') ? 'err_register_email_exists' : 'err_register_default');
    }
  };

  const inputClass = "w-full px-4 py-3 rounded-xl border border-slate-200 dark:border-slate-600 bg-slate-50 dark:bg-slate-700 text-slate-900 dark:text-white focus:border-primary focus:ring-2 focus:ring-primary/20 outline-none disabled:opacity-50 transition";

  return (
    <div className="relative flex min-h-[100dvh] w-full flex-col items-center bg-background-light dark:bg-background-dark p-4">
      {/* Logo */}
      <div className="w-full max-w-md flex justify-center pt-10 pb-6">
        <img src="/guaji-logo.svg" alt="Guaji" className="h-16 w-16" />
      </div>

      <motion.div
        initial={{ opacity: 0, y: 16 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.3 }}
        className="w-full max-w-md"
      >
        <div className="bg-white dark:bg-slate-800 rounded-3xl p-5 sm:p-8 shadow-brand border border-slate-100 dark:border-slate-700">
          {/* Header */}
          <div className="flex items-center justify-between mb-6">
            <button
              onClick={() => navigate('/welcome')}
              className="flex items-center gap-1.5 text-slate-500 hover:text-primary transition-colors"
            >
              <ArrowLeft className="w-4 h-4" />
              <span className="text-sm">{t('back')}</span>
            </button>
            <LanguageSwitcher />
          </div>

          <h1 className="text-slate-900 dark:text-white text-2xl font-bold mb-1">{t('register_title')}</h1>
          <p className="text-slate-500 dark:text-slate-400 text-sm mb-6">{t('register_subtitle')}</p>
          <div role="tablist" aria-label={t('register_method_label')} className="flex gap-2 mb-4 p-1 bg-slate-100 dark:bg-slate-700 rounded-xl">
            {['email', 'phone'].map(method => (
              <button key={method} id={`register-tab-${method}`} type="button" role="tab"
                aria-selected={mode === method} aria-controls={`register-panel-${method}`} tabIndex={mode === method ? 0 : -1}
                disabled={loading} onClick={() => { setMode(method); setError(''); }}
                onKeyDown={event => {
                  if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
                    event.preventDefault();
                    const next = event.key === 'Home' ? 'email' : event.key === 'End' ? 'phone' : method === 'email' ? 'phone' : 'email';
                    setMode(next); setError('');
                    document.getElementById(`register-tab-${next}`)?.focus();
                  }
                }}
                className={`flex-1 min-h-11 px-2 py-2 rounded-lg text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 transition ${mode === method ? 'bg-white dark:bg-slate-800 text-primary-dark dark:text-primary-light shadow-sm' : 'text-slate-600 dark:text-slate-300'}`}>
                {t(`register_tab_${method}`)}
              </button>
            ))}
          </div>

          {mode === 'phone' ? <PhoneAuthForm idPrefix="register" registration onSuccess={() => navigate('/quick-experience')} /> : (
          <form id="register-panel-email" role="tabpanel" aria-labelledby="register-tab-email" onSubmit={handleSubmit} noValidate className="space-y-4">
            {error && (
              <div role="alert" className="bg-red-50 border border-red-200 text-red-600 px-4 py-3 rounded-xl text-sm">
                {t(error)}
              </div>
            )}

            <div>
              <label htmlFor="register-name" className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                {t('username_label')}
              </label>
              <input
                type="text"
                name="name"
                id="register-name"
                autoComplete="username"
                value={formData.name}
                onChange={handleChange}
                required
                disabled={loading}
                className={inputClass}
                placeholder={t('username_placeholder')}
              />
            </div>

            <div>
              <label htmlFor="register-email" className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                {t('email_label')}
              </label>
              <input
                type="email"
                name="email"
                id="register-email"
                autoComplete="email"
                value={formData.email}
                onChange={handleChange}
                required
                disabled={loading}
                className={inputClass}
                placeholder="your@email.com"
              />
            </div>

            <div>
              <label htmlFor="register-password" className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                {t('password_label')}
              </label>
              <div className="relative">
                <input
                  type={showPassword ? 'text' : 'password'}
                  name="password"
                  id="register-password"
                  autoComplete="new-password"
                  value={formData.password}
                  onChange={handleChange}
                  required
                  disabled={loading}
                  minLength={8}
                  className={`${inputClass} pr-11`}
                  placeholder={t('password_label')}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  tabIndex={-1}
                  aria-label={showPassword ? t('password_hide') : t('password_show')}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-primary transition-colors"
                >
                  {showPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                </button>
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-300 mt-1">{t('password_hint')}</p>
            </div>

            <div>
              <label htmlFor="register-confirm" className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                {t('confirm_password_label')}
              </label>
              <div className="relative">
                <input
                  type={showConfirm ? 'text' : 'password'}
                  name="confirmPassword"
                  id="register-confirm"
                  autoComplete="new-password"
                  value={formData.confirmPassword}
                  onChange={handleChange}
                  required
                  disabled={loading}
                  minLength={8}
                  className={`${inputClass} pr-11`}
                  placeholder={t('confirm_password_label')}
                />
                <button
                  type="button"
                  onClick={() => setShowConfirm((v) => !v)}
                  tabIndex={-1}
                  aria-label={showConfirm ? t('password_hide') : t('password_show')}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-primary transition-colors"
                >
                  {showConfirm ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                </button>
              </div>
            </div>

            <motion.button
              whileHover={{ scale: 1.01 }}
              whileTap={{ scale: 0.98 }}
              type="submit"
              disabled={loading}
              className="w-full mt-2 flex items-center justify-center rounded-xl h-12 px-5 text-white text-base font-bold transition disabled:opacity-50 disabled:cursor-not-allowed shadow-brand"
              style={{ background: loading ? '#94A3B8' : 'linear-gradient(135deg, #637FF1, #a47af6)' }}
            >
              {loading ? t('register_loading') : t('register_submit')}
            </motion.button>
          </form>)}

          <p className="text-center text-slate-500 text-sm mt-6">
            {t('register_has_account')}{' '}
            <button
              onClick={() => navigate('/login')}
              className="text-primary-dark dark:text-primary-light font-semibold hover:underline"
            >
              {t('register_login_link')}
            </button>
          </p>
        </div>
      </motion.div>
    </div>
  );
}

export default Register;

import React, { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';

const SplashScreen = ({ onComplete }) => {
  const { t } = useTranslation();
  const [quoteIndex] = useState(() => Math.floor(Math.random() * 5));
  const [fade, setFade] = useState(false);

  useEffect(() => {
    // Auto-dismiss after 3 seconds
    const timer = setTimeout(() => {
        setFade(true);
        setTimeout(onComplete, 500); // Wait for fade out
    }, 3000);

    return () => clearTimeout(timer);
  }, [onComplete]);

  return (
    <div className={`fixed inset-0 z-50 flex flex-col items-center justify-center bg-background-light dark:bg-slate-900 transition-opacity duration-500 ${fade ? 'opacity-0' : 'opacity-100'}`}>
        <div className="p-8 text-center max-w-lg animate-in fade-in zoom-in duration-700">
             <img src="/guaji-logo.svg" alt="Guaji" className="mx-auto mb-6 h-24 w-24" />
             <blockquote className="text-xl font-medium text-slate-700 dark:text-slate-200 italic leading-relaxed font-serif">
                {t(`splash_quote_${quoteIndex}`)}
             </blockquote>
             <p className="mt-8 text-sm text-slate-400 font-sans tracking-widest">Guaji</p>
             <div role="progressbar" aria-label={t('qa_ui.loading')} className="mx-auto mt-4 h-1 w-24 overflow-hidden rounded-full bg-slate-200"><div className="h-full w-1/2 animate-pulse rounded-full bg-primary" /></div>
        </div>
    </div>
  );
};

export default SplashScreen;

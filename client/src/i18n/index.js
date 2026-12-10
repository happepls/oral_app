import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { SUPPORTED_LANGS } from './languages';

// Import translation files
import zh from './locales/zh.json';
import en from './locales/en.json';
import ja from './locales/ja.json';
import es from './locales/es.json';
import fr from './locales/fr.json';
import ko from './locales/ko.json';
import de from './locales/de.json';
import pt from './locales/pt.json';
import ru from './locales/ru.json';

// Synchronous: pick best language before first render
export function getInitialLanguage(saved, browserLanguages) {
  for (const candidate of [saved, ...browserLanguages]) {
    const language = candidate?.split(/[-_]/)[0].toLowerCase();
    if (SUPPORTED_LANGS.includes(language)) return language;
  }
  return 'zh';
}

const savedLanguage = localStorage.getItem('ui_language');
const initialLanguage = getInitialLanguage(savedLanguage, [navigator.language, ...(navigator.languages || [])]);

// ──────────────────────────────────────────────
// Translations - Load from separate JSON files
// ──────────────────────────────────────────────
const resources = {
  zh: { translation: zh },
  en: { translation: en },
  ja: { translation: ja },
  es: { translation: es },
  fr: { translation: fr },
  ko: { translation: ko },
  de: { translation: de },
  pt: { translation: pt },
  ru: { translation: ru },
};

// ──────────────────────────────────────────────
// Initialize i18next
// ──────────────────────────────────────────────
i18n.use(initReactI18next).init({
  resources,
  lng: initialLanguage,
  supportedLngs: SUPPORTED_LANGS,
  fallbackLng: 'en',
  interpolation: { escapeValue: false },
});

// ──────────────────────────────────────────────
// Cache the detected language on first visit
// Uses navigator.language (browser/OS locale) which already reflects
// the user's region preference — privacy-safe, no external requests.
// ──────────────────────────────────────────────
if (savedLanguage !== initialLanguage) {
  localStorage.setItem('ui_language', initialLanguage);
}

window.addEventListener('storage', event => {
  if (event.key === 'ui_language' && SUPPORTED_LANGS.includes(event.newValue) && event.newValue !== i18n.language) {
    void i18n.changeLanguage(event.newValue);
  }
});

export { SUPPORTED_LANGS };
export default i18n;

import React, { useState } from 'react';
import { Lock } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { AUDIO_VOICES, VOICE_OPTIONS, savedAudioVoice } from '../config/personaConfig';

export default function TutorVoicePicker({ user, omniVoice, onOmniChange }) {
  const { t, i18n } = useTranslation();
  const [model, setModel] = useState('Audio');
  const [audioVoice, setAudioVoice] = useState(() => savedAudioVoice(user));
  const audio = model === 'Audio';
  const isPro = user?.subscription_status === 'active';
  const selected = audio ? (isPro ? audioVoice : AUDIO_VOICES[0].id) : omniVoice;

  function select(id) {
    if (audio) {
      if (user?.id) localStorage.setItem(`ai_audio_voice:${user.id}`, id);
      setAudioVoice(id);
    } else {
      onOmniChange(id);
    }
  }

  return (
    <>
      <div className="inline-flex rounded-xl bg-slate-100 dark:bg-slate-700 p-1 mb-3 gap-1">
        {['Audio', 'Omni'].map(name => (
          <button key={name} type="button" aria-pressed={model === name} onClick={() => setModel(name)}
            className={`px-4 py-1.5 text-sm rounded-lg font-semibold ${model === name ? 'bg-white dark:bg-slate-800 text-primary shadow-sm' : 'text-slate-500 dark:text-slate-300'}`}>
            {name}
          </button>
        ))}
      </div>
      <div className="grid grid-cols-2 gap-2" role="group" aria-label={model}>
        {(audio ? AUDIO_VOICES : VOICE_OPTIONS).map(v => {
          const locked = !v.isFree && !isPro;
          const name = audio && i18n.language?.startsWith('zh') ? v.zh : v.name;
          return (
            <button key={v.id} type="button" aria-pressed={selected === v.id} disabled={locked}
              onClick={() => select(v.id)}
              className={`relative flex flex-col items-start min-[420px]:flex-row min-[420px]:items-center gap-2.5 p-3 rounded-xl border text-left disabled:opacity-60 ${selected === v.id ? 'border-primary bg-primary/5 text-primary' : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-700/50 text-slate-800 dark:text-slate-200'}`}>
              <span aria-hidden="true" className="w-9 h-9 rounded-full flex items-center justify-center shrink-0 text-white font-bold text-sm" style={{ background: v.bgGradient }}>{v.name[0]}</span>
              <span className="min-w-0 max-w-full break-words">
                <span className="block text-sm font-semibold">{name}</span>
                <span className="block text-xs text-slate-500 dark:text-slate-400">{audio ? t(`voice_${v.gender}`) : t(`qa_ui.voice_${v.id.toLowerCase()}`)}</span>
              </span>
              {locked && <Lock aria-label="Pro" className="absolute top-2 right-2 w-3.5 h-3.5 text-slate-400" />}
            </button>
          );
        })}
      </div>
    </>
  );
}

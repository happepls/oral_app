import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n';
import { savedAudioVoice } from '../config/personaConfig';
import TutorVoicePicker from './TutorVoicePicker';

test('Audio selection persists for its account and leaves the Omni fallback independent', async () => {
  Storage.prototype.getItem.mockRestore();
  Storage.prototype.setItem.mockRestore();
  await i18n.changeLanguage('zh');
  const user = { id: 'voice-test', subscription_status: 'active' };
  const onOmniChange = jest.fn();
  const picker = () => render(
    <I18nextProvider i18n={i18n}>
      <TutorVoicePicker user={user} omniVoice="Arda" onOmniChange={onOmniChange} />
    </I18nextProvider>
  );
  const first = picker();
  const audio = within(screen.getByRole('group', { name: 'Audio' }));
  expect(audio.getAllByRole('button')).toHaveLength(4);
  fireEvent.click(audio.getByRole('button', { name: /许南川/ }));
  expect(savedAudioVoice(user)).toBe('xunanchuan_v3.1');
  expect(savedAudioVoice({ ...user, id: 'another-account' })).toBe('longanlingxin_v3.1');
  expect(savedAudioVoice({ ...user, subscription_status: 'free' })).toBe('longanlingxin_v3.1');
  expect(onOmniChange).not.toHaveBeenCalled();
  first.unmount();
  picker();
  expect(screen.getByRole('button', { name: /许南川/ })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByRole('button', { name: 'Omni' }));
  expect(screen.getByRole('button', { name: /Arda/ })).toHaveAttribute('aria-pressed', 'true');
});

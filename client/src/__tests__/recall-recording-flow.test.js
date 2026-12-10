import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import Recall, { resolveLang } from '../pages/Recall';
import { aiAPI, userAPI } from '../services/api';
import { createRecallManualRecording } from '../utils/recallManualRecording';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n';

jest.mock('../utils/recallManualRecording', () => ({ createRecallManualRecording: jest.fn() }));

jest.mock('react-router-dom', () => ({ useNavigate: () => jest.fn() }), { virtual: true });
jest.mock('../services/api', () => ({
  aiAPI: { getDailyRecall: jest.fn(), translate: jest.fn(), tts: jest.fn(), transcribeRecall: jest.fn() },
  userAPI: { getActiveGoal: jest.fn(), getRecallDailyState: jest.fn(), markRecallComplete: jest.fn(), incrementRecallSwitch: jest.fn() },
}));
jest.mock('../components/GuajiMascot', () => ({ GuajiMascot: () => null }));
jest.mock('motion/react', () => ({
  AnimatePresence: ({ children }) => children,
  motion: { div: ({ children }) => <div>{children}</div> },
}));
const target = 'この結果は、主にスケジュール調整の遅れによるものです。';
let engines;
let audio;
const send = text => act(() => { engines.at(-1).onComplete(text); engines.at(-1).onEnd(); });
const start = () => fireEvent.click(screen.getByRole('button', { name: /クリック|点击说话/ }));
const renderRecall = () => render(<I18nextProvider i18n={i18n}><Recall /></I18nextProvider>);
beforeEach(async () => {
  await i18n.changeLanguage('zh');
  jest.clearAllMocks();
  localStorage.clear();
  engines = [];
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: jest.fn() } });
  window.MediaRecorder = jest.fn();
  createRecallManualRecording.mockImplementation(callbacks => {
    const engine = { ...callbacks, stop: jest.fn(callbacks.onStopping), cancel: jest.fn() };
    engines.push(engine);
    return engine;
  });
  audio = { play: jest.fn().mockResolvedValue(), pause: jest.fn() };
  window.Audio = jest.fn(() => audio);
  URL.createObjectURL = jest.fn(() => 'blob:preview');
  URL.revokeObjectURL = jest.fn();
  userAPI.getRecallDailyState.mockResolvedValue({ completed: false, switch_count: 0 });
  userAPI.getActiveGoal.mockResolvedValue({ goal: { id: 1, target_language: 'jp', scenarios: [{ title: 'Synthetic', tasks: ['Hello.'] }] } });
  aiAPI.getDailyRecall.mockResolvedValue({ sentences: [target, '次の文です。'] });
  aiAPI.tts.mockResolvedValue(new Blob(['audio']));
});
afterEach(() => { delete window.MediaRecorder; jest.useRealTimers(); });

test('a completed recall switches interface language in place and keeps the daily switch count', async () => {
  userAPI.getRecallDailyState.mockResolvedValue({ completed: true, switch_count: 2 });
  renderRecall();
  await screen.findByRole('heading', { name: '今日复述已完成！' });

  await act(() => i18n.changeLanguage('en'));

  expect(screen.getByRole('heading', { name: "Today's recall is complete!" })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Practice the next set (1 left)' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Back to Home' })).toBeVisible();
  expect(userAPI.getRecallDailyState).toHaveBeenCalledTimes(1);
});

test('uses the English interface with Japanese practice material and retranslates a recording error', async () => {
  await i18n.changeLanguage('en');
  renderRecall();
  expect(await screen.findByText(target)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: /tap to read aloud/i }));
  expect(engines[0].language).toBe('ja');
  act(() => { engines[0].onError('transcription-timeout'); engines[0].onEnd(); });
  expect(screen.getByRole('alert')).toHaveTextContent('Transcription timed out.');

  await act(() => i18n.changeLanguage('zh'));
  expect(screen.getByRole('alert')).toHaveTextContent('转写等待超时');
  expect(screen.getByText(target)).toBeVisible();
  expect(aiAPI.getDailyRecall).toHaveBeenCalledTimes(1);
});

test('manual recording waits through pauses and both steps require stop', async () => {
  renderRecall();
  await screen.findByText(target);
  expect(screen.getByText(/停顿不会结束录音/)).toBeVisible();
  start();
  expect(engines[0].language).toBe('ja');
  expect(engines[0].transcribe).toBe(aiAPI.transcribeRecall);
  jest.useFakeTimers();
  act(() => jest.advanceTimersByTime(10000));
  expect(screen.getByRole('button', { name: /点击结束/ })).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: /点击结束/ }));
  send(target);
  expect(screen.getByRole('button', { name: /点击说话（背诵）/ })).toBeEnabled();
  expect(engines).toHaveLength(1);
  start();
  fireEvent.click(screen.getByRole('button', { name: /点击结束/ }));
  send(target);
  expect(screen.getByRole('button', { name: /本句已完成/ })).toBeDisabled();
  expect(screen.getAllByText('识别 100%')).toHaveLength(2);
});

test('failed retry clears previous score and transcript without passing the step', async () => {
  renderRecall();
  await screen.findByText(target);
  start();
  fireEvent.click(screen.getByRole('button', { name: /点击结束/ }));
  send('unrelated synthetic response');
  expect(screen.getByText(/unrelated synthetic response/)).toBeVisible();
  start();
  act(() => { engines[1].onError('transcription-unavailable'); engines[1].onEnd(); });
  expect(screen.queryByText(/unrelated synthetic response/)).not.toBeInTheDocument();
  expect(screen.queryByText(/识别 \d+%/)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: /点击说话（跟读）/ })).toBeEnabled();
});

test.each(['japanese', 'ja', 'ja-JP', 'jp'])('%s resolves recognition and translation consistently', language => {
  expect(resolveLang(language)).toEqual({ bcp47: 'ja-JP', code: 'ja' });
});

test('final server transcript scores after stop then moves reading to memory', async () => {
  renderRecall();
  await screen.findByText(target);
  start();
  expect(engines[0].language).toBe('ja');
  fireEvent.click(screen.getByRole('button', { name: /点击结束/ }));
  expect(screen.getByRole('button', { name: /识别中/ })).toBeDisabled();
  expect(screen.queryByText(/识别 100%/)).not.toBeInTheDocument();
  send(target);
  expect(screen.getByRole('button', { name: /点击说话（背诵）/ })).toBeVisible();
  expect(screen.getByText('识别 100%')).toBeVisible();
  expect(screen.queryByText(target)).not.toBeInTheDocument();
  start();
  fireEvent.click(screen.getByRole('button', { name: /点击结束/ }));
  send(target);
  expect(screen.getByRole('button', { name: /本句已完成/ })).toBeDisabled();
  expect(screen.getAllByText('识别 100%')).toHaveLength(2);
});

test('genuine repeated final speech lowers score instead of being deduplicated', async () => {
  renderRecall();
  await screen.findByText(target);
  start();
  fireEvent.click(screen.getByRole('button', { name: /点击结束/ }));
  send(`${target} ${target}`);
  expect(screen.getByRole('button', { name: /点击说话（跟读）/ })).toBeVisible();
  expect(screen.getByText(/识别 4[89]%|识别 50%/)).toBeVisible();
});

test('missing final event exits recognizing with retry and no score', async () => {
  renderRecall();
  await screen.findByText(target);
  start();
  fireEvent.click(screen.getByRole('button', { name: /点击结束/ }));
  act(() => { engines[0].onError('transcription-timeout'); engines[0].onEnd(); });
  expect(screen.getByRole('alert')).toHaveTextContent('转写等待超时');
  expect(screen.queryByText(/识别 \d+%/)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: /点击说话（跟读）/ })).toBeEnabled();
});

test('generation failure retries the same variant without translating task instructions', async () => {
  aiAPI.getDailyRecall.mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValueOnce({ target_language: 'Japanese', sentences: [target] });
  renderRecall();
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: '重试加载台词' }));
  await screen.findByText(target);
  expect(aiAPI.getDailyRecall.mock.calls.map(([variant]) => variant)).toEqual([0, 0]);
  expect(aiAPI.translate).not.toHaveBeenCalled();
});

test('TTS failure is retryable; recording stops playing audio and disables preview', async () => {
  aiAPI.tts.mockRejectedValueOnce(new Error('503')).mockResolvedValueOnce(new Blob(['audio']));
  renderRecall();
  await screen.findByText(target);
  fireEvent.click(screen.getByTitle('试听'));
  fireEvent.click(await screen.findByText('语音合成或播放失败，请重试'));
  await act(async () => {});
  expect(audio.play).toHaveBeenCalledTimes(1);
  start();
  expect(audio.pause).toHaveBeenCalledTimes(1);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview');
  expect(screen.getByTitle('试听')).toBeDisabled();
});

test('confirmed variant loads generated Japanese material without a goal round trip', async () => {
  let resolveState;
  userAPI.getRecallDailyState.mockReturnValueOnce(new Promise(resolve => { resolveState = resolve; }));
  aiAPI.getDailyRecall.mockResolvedValueOnce({ target_language: 'Japanese', sentences: [`【—《<${target}>》】`] });
  renderRecall();
  expect(aiAPI.getDailyRecall).not.toHaveBeenCalled();
  await act(async () => resolveState({ completed: false, switch_count: 2 }));
  expect(aiAPI.getDailyRecall).toHaveBeenCalledWith(2, expect.any(Object));
  expect(screen.getByText(target)).toBeVisible();
  fireEvent.click(screen.getByTitle('试听'));
  expect(aiAPI.tts).toHaveBeenCalledWith(target, 'Serena', expect.any(Object));
  await act(async () => {});
  start();
  expect(engines[0].language).toBe('ja');
  expect(userAPI.getActiveGoal).not.toHaveBeenCalled();
});

test('rapid switch is charged once and leaving before confirmation discards the result', async () => {
  let confirm;
  userAPI.getRecallDailyState.mockResolvedValueOnce({ completed: true, switch_count: 1 });
  userAPI.incrementRecallSwitch.mockReturnValueOnce(new Promise(resolve => { confirm = resolve; }));
  const view = renderRecall();
  const button = await screen.findByRole('button', { name: /切换下一组/ });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(userAPI.incrementRecallSwitch).toHaveBeenCalledTimes(1);
  expect(userAPI.incrementRecallSwitch).toHaveBeenCalledWith({ expectedCount: 1, signal: expect.anything() });
  view.unmount();
  await act(async () => confirm({ switch_count: 2 }));
  expect(aiAPI.getDailyRecall).not.toHaveBeenCalled();
});

test('pending material reaches the deadline and the late result is discarded', async () => {
  jest.useFakeTimers();
  try {
    let finish;
    aiAPI.getDailyRecall.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    renderRecall();
    await act(async () => {});
    const signal = aiAPI.getDailyRecall.mock.calls[0][1].signal;
    act(() => jest.advanceTimersByTime(18000));
    expect(screen.getByRole('alert')).toHaveTextContent('台词加载超时');
    expect(signal.aborted).toBe(true);
    await act(async () => finish({ target_language: 'Japanese', sentences: [target] }));
    expect(screen.queryByText(target)).not.toBeInTheDocument();
  } finally {
    jest.useRealTimers();
  }
});

test('completed practice renders without requesting material or goal', async () => {
  userAPI.getRecallDailyState.mockResolvedValueOnce({ completed: true, switch_count: 2 });
  renderRecall();
  await screen.findByText('今日复述已完成！');
  expect(userAPI.getActiveGoal).not.toHaveBeenCalled();
  expect(aiAPI.getDailyRecall).not.toHaveBeenCalled();
});

test('retry after a completed-set switch failure opens new material without charging another switch', async () => {
  userAPI.getRecallDailyState.mockResolvedValue({ completed: true, switch_count: 0 });
  userAPI.incrementRecallSwitch.mockResolvedValue({ switch_count: 1 });
  aiAPI.getDailyRecall.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce({ sentences: [target] });
  aiAPI.translate.mockRejectedValueOnce(new Error('500'));
  renderRecall();
  fireEvent.click(await screen.findByRole('button', { name: /切换下一组/ }));
  fireEvent.click(await screen.findByRole('button', { name: '重试加载台词' }));
  await screen.findByText(target);
  expect(screen.getByRole('button', { name: /点击说话（跟读）/ })).toBeVisible();
  expect(userAPI.incrementRecallSwitch).toHaveBeenCalledTimes(1);
  expect(aiAPI.getDailyRecall).toHaveBeenLastCalledWith(1, expect.any(Object));
});

test('a completed-set switch accepts fresh material after the old eight-second deadline', async () => {
  jest.useFakeTimers();
  try {
    let resolveMaterial;
    userAPI.getRecallDailyState.mockResolvedValue({ completed: true, switch_count: 0 });
    userAPI.incrementRecallSwitch.mockResolvedValue({ switch_count: 1 });
    aiAPI.getDailyRecall.mockReturnValueOnce(new Promise(resolve => { resolveMaterial = resolve; }));
    renderRecall();
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: /切换下一组/ }));
    await act(async () => {});
    act(() => jest.advanceTimersByTime(10000));
    expect(screen.getByRole('button', { name: '正在生成新句子…' })).toBeDisabled();
    await act(async () => resolveMaterial({ target_language: 'Japanese', sentences: [target] }));
    expect(screen.getByText(target)).toBeVisible();
    expect(userAPI.incrementRecallSwitch).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});

test.each(['server', 'offline'])('initial %s completion does not request material or lose completion on model failure', async source => {
  if (source === 'server') userAPI.getRecallDailyState.mockResolvedValue({ completed: true, switch_count: 0 });
  else {
    userAPI.getRecallDailyState.mockRejectedValue(new Error('offline'));
    localStorage.getItem.mockImplementation(key => key.startsWith('recall_completed_') ? 'true' : null);
  }
  aiAPI.getDailyRecall.mockRejectedValue(new Error('unavailable'));
  renderRecall();
  await screen.findByText('今日复述已完成！');
  expect(aiAPI.getDailyRecall).not.toHaveBeenCalled();
  expect(aiAPI.translate).not.toHaveBeenCalled();
});

test.each(['record', 'unmount'])('late TTS cannot play after %s', async action => {
  let resolve;
  aiAPI.tts.mockReturnValue(new Promise(r => { resolve = r; }));
  const view = renderRecall();
  await screen.findByText(target);
  fireEvent.click(screen.getByTitle('试听'));
  if (action === 'record') start();
  else view.unmount();
  expect(aiAPI.tts.mock.calls[0][2].signal.aborted).toBe(true);
  await act(async () => resolve(new Blob(['late audio'])));
  expect(audio.play).not.toHaveBeenCalled();
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

test('unmount cancels pending recording', async () => {
  const view = renderRecall();
  await screen.findByText(target);
  start();
  view.unmount();
  expect(engines[0].cancel).toHaveBeenCalled();
  expect(engines).toHaveLength(1);
});

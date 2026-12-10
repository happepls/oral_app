const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;

test('tutor replies show guidance without cards and preserve task progress @critical', async ({ page }, testInfo) => {
  const language = testInfo.project.use.locale === 'en-US' ? 'en' : 'zh';
  const labels = require(`../src/i18n/locales/${language}.json`);
  const conversation = labels.conversation_ui;
  const animated = testInfo.project.name === 'chromium-desktop';
  await page.emulateMedia({ reducedMotion: animated ? 'no-preference' : 'reduce' });
  const user = { id: 'expression-test', username: 'Practice', native_language: 'zh', target_language: 'en' };
  const task = { id: 42, text: 'Order steak', status: 'pending', score: 3, interaction_count: 3, scoring_generation: 3 };
  const historySaves = [];
  await page.addInitScript(({ user, language }) => {
    localStorage.setItem('user', JSON.stringify(user));
    localStorage.setItem('ui_language', language);
    window.testSockets = [];
    window.sentMessages = [];
    window.pcmStarts = 0;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true, value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) },
    });
    window.AudioContext = class {
      constructor() { this.currentTime = 0; this.state = 'running'; this.destination = {}; this.audioWorklet = { addModule: async () => {} }; }
      createAnalyser() { return { frequencyBinCount: 128, connect() {}, disconnect() {}, getByteFrequencyData(data) { data.fill(0); } }; }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createBuffer(_channels, length, rate) {
        return { duration: length / rate, getChannelData: () => new Float32Array(length) };
      }
      createBufferSource() {
        return { connect() {}, disconnect() {}, stop() {}, start() { window.pcmStarts++; } };
      }
      close() { return Promise.resolve(); }
      resume() { return Promise.resolve(); }
    };
    window.AudioWorkletNode = class {
      constructor() {
        this.port = {
          onmessage: null,
          postMessage: ({ type }) => {
            if (type === 'flush') queueMicrotask(() => this.port.onmessage?.({ data: { type: 'flushed' } }));
          },
        };
        window.testWorklet = this;
      }
      connect() {}
      disconnect() {}
    };
    class Socket {
      static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
      constructor(url) {
        this.url = url; this.readyState = 0; this.bufferedAmount = 0;
        window.testSockets.push(this);
        setTimeout(() => { this.readyState = 1; this.onopen?.({}); }, 20);
      }
      send(data) {
        if (typeof data !== 'string') return;
        const message = JSON.parse(data);
        window.sentMessages.push(message);
        if (message.type === 'user_audio_ended') {
          queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({
            type: 'user_audio_received', payload: { input_id: message.payload.input_id },
          }) }));
        }
      }
      close() { this.readyState = 3; }
    }
    window.WebSocket = Socket;
  }, { user, language });
  await page.route(/tawk\.to|stripe\.com|dashscope|myqcloud|google/i, route => route.abort());
  await page.route('**/api/**', async route => {
    const url = route.request().url();
    const goal = { id: 7, target_language: 'en', status: 'active', scenarios: [{ title: 'Restaurant', tasks: [task] }] };
    let data = {};
    if (url.endsWith('/reset-task')) {
      task.scoring_generation = 4;
      task.score = 0;
      task.interaction_count = 0;
      data = { tasks: [{ task_id: 42, scoring_generation: 4 }], scenario_title: 'Restaurant' };
    } else if (url.includes('/users/profile')) data = { user };
    else if (url.includes('/v1/profile')) data = user;
    else if (url.includes('/goals/active')) data = { goal };
    else if (url.includes('/v1/goals')) data = [goal];
    else if (url.includes('/users/goals')) data = { goals: [goal] };
    else if (url.includes('/v1/tasks')) data = [{ ...task, goal_id: 7, scenario_title: 'Restaurant', task_description: task.text }];
    else if (url.includes('/v1/conversations') && route.request().method() === 'POST') data = { sessionId: 'expression-session', id: 'expression-session' };
    else if (url.includes('/history/') && route.request().method() === 'POST') {
      const snapshot = route.request().postDataJSON().messages;
      historySaves.push(snapshot);
      if (snapshot.some(message => !message.role || (!message.content && !message.audioUrl))) {
        await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ message: 'Each message requires role and content or audioUrl.' }) });
        return;
      }
      data = [];
    } else if (url.includes('/history/') || url.includes('/v1/conversations')) data = [];
    else if (url.includes('/v1/realtime/tickets')) data = { ticket: 'test-ticket' };
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ success: true, data }) });
  });
  await page.goto('/conversation?scenario=Restaurant');
  await page.evaluate(dark => document.documentElement.classList.toggle('dark', dark), testInfo.project.use.colorScheme === 'dark');
  await expect(page.getByRole('list', { name: conversation.subtasks })).toContainText('Order steak');
  const progress = page.getByRole('progressbar', { name: conversation.subtask_progress, exact: true });
  await expect.poll(() => page.evaluate(() => window.testSockets.some(s => s.readyState === 1 && s.url.includes('/realtime')))).toBe(true);
  const emit = (type, payload) => page.evaluate(({ type, payload }) => {
    window.testSockets.filter(s => s.readyState === 1 && s.url.includes('/realtime')).forEach(s => s.onmessage?.({ data: JSON.stringify({ type, payload }) }));
  }, { type, payload });
  await emit('session_restored', { task_id: 42, score: 3, interaction_count: 3, scoring_generation: 3 });
  await emit('user_transcript', { text: 'I want eat steak.', messageId: 'u1', turn_id: 'u1' });
  // Let autosave fire while only the AI loading bubble exists. The backend
  // rejects the entire snapshot if that empty bubble is sent alongside u1.
  await emit('ai_turn_started', { responseId: 'a1' });
  await expect.poll(() => historySaves.length).toBeGreaterThan(0);
  expect(historySaves.flat()).toEqual(expect.arrayContaining([
    expect.objectContaining({ role: 'user', content: 'I want eat steak.' }),
  ]));
  expect(historySaves.flat().every(message => message.content || message.audioUrl)).toBe(true);
  await emit('ai_message', { content: 'Use want to eat. Say: I want to eat steak. Try that again.', responseId: 'a1', turn_id: 'u1' });
  const feedback = { task_id: 42, goal_id: 7, scoring_generation: 3, turn_id: 'u1', scenario: 'Restaurant',
    teaching_mode: 'correct', off_topic: false,
    errors: [{ original: 'I want eat steak', corrected: 'I want to eat steak', explanation_l1: 'want 后接 to 加动词原形。' }],
    alternatives: ["I'd like the steak, please.", 'Could I have the steak?'], next_question_locked: '' };
  const card = page.getByRole('complementary', { name: labels.expression_feedback_title });
  await expect(card).toHaveCount(0); // old backend / absent event remains usable
  await emit('expression_feedback', feedback);
  await emit('expression_feedback', feedback);
  await expect(card).toHaveCount(0);
  await expect(page.getByRole('textbox')).toHaveCount(0);
  await expect(page.getByText('Use want to eat. Say: I want to eat steak. Try that again.')).toBeVisible();
  await expect(progress).toHaveAttribute('aria-valuenow', '33');
  await emit('expression_feedback', { ...feedback, turn_id: 'old', scoring_generation: 2 });
  await expect(card).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize().width + 1);
  await page.screenshot({ path: testInfo.outputPath('expression-feedback.png') });
  const pendingReply = page.getByRole('status').filter({ hasText: labels.ai_reply_pending });
  await expect(pendingReply).toHaveCount(0);
  const record = async () => {
    const previousSubmissions = await page.evaluate(() => window.sentMessages.filter(m => m.type === 'user_audio_ended').length);
    await page.getByRole('button', { name: labels.qa_ui.tap_to_speak, exact: true }).click();
    await expect(page.getByTestId('recording-controls')).toBeVisible();
    await expect(pendingReply).toHaveCount(0);
    await page.evaluate(() => window.testWorklet.port.onmessage({ data: { type: 'audio_data', buffer: new Int16Array(800) } }));
    await page.getByTitle(conversation.send_recording, { exact: true }).click();
    // Stop drains the worklet asynchronously. Wait for this recording's commit,
    // including on later turns, before reading its audio or injecting a reply.
    await expect.poll(() => page.evaluate(() => window.sentMessages.filter(m => m.type === 'user_audio_ended').length)).toBe(previousSubmissions + 1);
    return page.evaluate(() => window.sentMessages.filter(m => m.type === 'audio_stream').at(-1).payload.input_id);
  };
  const inputId = await record();
  // Feedback must be visible before ANY transcript, teaching event or reply.
  await expect(pendingReply).toBeVisible();
  await expect(pendingReply).toHaveCount(1);
  const dots = pendingReply.locator('[aria-hidden="true"] > span');
  await expect.poll(() => dots.evaluateAll(nodes => nodes.some(node => getComputedStyle(node).transform !== 'none'))).toBe(animated);
  const accessibility = await new AxeBuilder({ page }).include('[role="status"][aria-atomic="true"]').analyze();
  expect(accessibility.violations.filter(item => ['serious', 'critical'].includes(item.impact))).toEqual([]);
  await pendingReply.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize().width + 1);
  await page.screenshot({ path: testInfo.outputPath('ai-reply-pending.png') });
  await page.getByRole('button', { name: conversation.cc_enter, exact: true }).click();
  await expect(pendingReply).toBeVisible();
  await expect(pendingReply).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath('ai-reply-pending-cc.png') });
  await page.getByRole('button', { name: conversation.cc_exit, exact: true }).first().click();
  await expect(pendingReply).toBeVisible();
  const pcm = responseId => page.evaluate(responseId => {
    const id = new TextEncoder().encode(responseId);
    const packet = new Uint8Array(4 + id.length + 8192);
    packet.set([0x47, 0x4a, 0x01, id.length]);
    packet.set(id, 4);
    window.testSockets.filter(s => s.readyState === 1 && s.url.includes('/realtime')).forEach(s => s.onmessage?.({ data: packet.buffer }));
  }, responseId);
  // Old text/PCM cannot reopen the interrupted turn; the new stream plays
  // before an audio_url/COS message exists, using the real PCM scheduler.
  await emit('ai_message', { content: 'STALE RESPONSE', responseId: 'a1', turn_id: 'u1' });
  await pcm('a1');
  await expect(page.getByText('STALE RESPONSE')).toHaveCount(0);
  await expect(pendingReply).toBeVisible();
  expect(await page.evaluate(() => window.pcmStarts)).toBe(0);
  const current = { ...feedback, protocol_version: 2, turn_id: 'u2', input_id: inputId };
  await emit('user_transcript', { ...current, text: 'A steak, medium or medium rare.', messageId: 'u2' });
  await emit('ai_turn_started', { responseId: 'a2' });
  await expect(pendingReply).toBeVisible(); // empty AI placeholder is not a reply
  await emit('teaching_state', { ...current, status: 'analyzing' });
  await expect(page.getByRole('status').filter({ hasText: labels.teaching_analyzing })).toBeVisible();
  await emit('teaching_state', { ...current, input_id: 'old-recording', status: 'retry' });
  await expect(page.getByRole('status').filter({ hasText: labels.teaching_analyzing })).toBeVisible();
  await emit('expression_feedback', { ...current, teaching_mode: 'clarify', errors: [], alternatives: [],
    user_text: 'A steak, medium or medium rare.', clarification_question: 'Did you mean medium or medium rare?' });
  await emit('ai_message', { ...current, content: 'Did you mean medium or medium rare?', responseId: 'a2' });
  await expect(pendingReply).toHaveCount(0); // text ends waiting before audio
  await pcm('a2');
  await emit('response.audio.done', { responseId: 'a2' });
  await expect.poll(() => page.evaluate(() => window.pcmStarts)).toBe(1);
  await emit('teaching_state', { ...current, status: 'ready' });
  await expect(page.getByText('Did you mean medium or medium rare?')).toBeVisible();
  await expect(card).toHaveCount(0);
  await expect(page.getByRole('textbox')).toHaveCount(0);
  await expect(page.getByRole('button', { name: labels.expression_feedback_send })).toHaveCount(0);
  await expect(progress).toHaveAttribute('aria-valuenow', '33');
  await page.screenshot({ path: testInfo.outputPath('clarification-in-tutor-reply.png') });
  const confirmedInputId = await record();
  await expect(pendingReply).toBeVisible();
  expect(confirmedInputId).not.toBe(inputId);
  await emit('user_transcript', { ...current, input_id: confirmedInputId, turn_id: 'u3', messageId: 'u3', text: "I'd like the steak medium rare, please." });
  await expect(page.getByText("I'd like the steak medium rare, please.")).toBeVisible();
  expect(await page.evaluate(() => window.sentMessages.filter(m => m.type === 'text_message'))).toEqual([]);
  await emit('teaching_state', { ...current, status: 'retry' });
  await expect(page.getByText(labels.teaching_retry)).toHaveCount(0);
  await expect(pendingReply).toBeVisible(); // a stale retry cannot hide it
  await emit('teaching_state', { ...current, input_id: confirmedInputId, turn_id: 'u3', status: 'retry' });
  await expect(pendingReply).toHaveCount(0);
  await record();
  await expect(pendingReply).toBeVisible();
  await emit('error', { message: 'Temporary test error', retryable: true });
  await expect(pendingReply).toHaveCount(0);
  await page.evaluate(() => { window.confirm = () => true; });
  await Promise.all([
    page.waitForEvent('framenavigated', { predicate: frame => frame === page.mainFrame() }),
    page.getByRole('button', { name: conversation.restart_scenario, exact: true }).click(),
  ]);
  await expect.poll(() => page.evaluate(() => window.testSockets?.some(s => s.readyState === 1 && s.url.includes('/realtime')))).toBe(true);
  await expect.poll(() => task.scoring_generation).toBe(4);
  await expect(progress).toHaveAttribute('aria-valuenow', '0');
  await emit('expression_feedback', feedback);
  await expect(card).toHaveCount(0);
});

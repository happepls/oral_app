const test = require('node:test');
const assert = require('node:assert/strict');
const { selectAudioTrial, FIRST_PARTY_CLIENT_ID } = require('../src/audioTrial');

const env = { JWT_SECRET: 'local-fixture', AUDIO_FLASH_WS_URL: 'ws://local-audio:8082/stream' };
const opts = { claims: { type: 'realtime_ticket', client_id: FIRST_PARTY_CLIENT_ID, id: 'learner' }, scenario: 'Cafe' };

test('automatic assignment is stable by verified account with approximately 10 percent Audio', () => {
  let audio = 0;
  for (let i = 0; i < 2000; i++) {
    const user = { ...opts, claims: { ...opts.claims, id: String(i) } };
    const first = selectAudioTrial(user, env);
    const other = selectAudioTrial({ ...user, scenario: 'Hotel', requested: 'audio' }, env);
    assert.equal(first.variant, other.variant);
    assert.equal(first.participantKey, other.participantKey);
    assert.notEqual(first.sessionKey, other.sessionKey);
    assert.equal(other.assignment, 'auto');
    if (first.variant === 'audio') audio++;
  }
  assert.ok(audio > 160 && audio < 240);
});

test('only configured normal first-party scenes accept server-enabled overrides', () => {
  const manual = { ...env, AUDIO_FLASH_ALLOW_OVERRIDE: 'true' };
  for (const requested of ['audio', 'omni']) {
    const result = selectAudioTrial({ ...opts, requested }, manual);
    assert.equal(result.assignment, 'manual');
    assert.equal(result.variant, requested);
  }
  for (const mode of ['recall', 'tour', 'daily_qa', 'magic_repetition', 'quick_experience']) {
    assert.equal(selectAudioTrial({ ...opts, mode, requested: 'audio' }, manual), null);
  }
  assert.equal(selectAudioTrial(opts, {}), null);
  assert.equal(selectAudioTrial({ ...opts, scenario: '' }, manual), null);
  assert.equal(selectAudioTrial({ ...opts, claims: { ...opts.claims, client_id: 'partner' } }, manual), null);
});

test('production rollout supports promotion and immediate rollback for new scenes', () => {
  for (const [percent, variant] of [['0', 'omni'], ['100', 'audio'], ['101', 'omni'], ['bad', 'omni']]) {
    const result = selectAudioTrial({ ...opts, requested: 'audio' }, { ...env, AUDIO_FLASH_PERCENT: percent });
    assert.equal(result.variant, variant);
    assert.equal(result.assignment, 'auto');
  }
});

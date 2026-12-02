const { createHmac, randomUUID } = require('node:crypto');
const { appendFileSync } = require('node:fs');

// Signed first-party client ID used when developer-api issues browser tickets.
const FIRST_PARTY_CLIENT_ID = '00000000-0000-4000-8000-000000000010';

function selectAudioTrial({ claims, scenario, mode, requested }, env = process.env) {
  if (!env.AUDIO_FLASH_WS_URL || !claims.id || !scenario || mode) return null;
  if (claims.type === 'realtime_ticket' && claims.client_id !== FIRST_PARTY_CLIENT_ID) return null;
  if (claims.delegated_client_id || claims.delegated_grant_id) return null;
  const endpoint = new URL(env.AUDIO_FLASH_WS_URL);
  if (!['ws:', 'wss:'].includes(endpoint.protocol) || endpoint.pathname !== '/stream' ||
      endpoint.search || endpoint.hash || endpoint.username || endpoint.password) {
    throw new Error('Invalid local audio trial endpoint');
  }
  const digest = createHmac('sha256', env.JWT_SECRET).update('audio-flash-trial:v1:').update(String(claims.id)).digest();
  const allowOverride = env.AUDIO_FLASH_ALLOW_OVERRIDE === 'true';
  const manual = allowOverride && ['audio', 'omni'].includes(requested);
  const percent = env.AUDIO_FLASH_PERCENT ?? '10';
  // A malformed rollout setting must keep new sessions on the known provider.
  const threshold = /^(?:100|[1-9]?[0-9])$/.test(percent) ? Number(percent) : 0;
  const variant = manual ? requested : (digest.readUInt32BE() % 100 < threshold ? 'audio' : 'omni');
  return { variant, assignment: manual ? 'manual' : 'auto', allowOverride, participantKey: digest.toString('hex'), sessionKey: randomUUID() };
}

function recordTrialEvent(trial, event, fields = {}) {
  if (!trial) return;
  const row = JSON.stringify({
    timestamp: new Date().toISOString(), event_id: randomUUID(), event, variant: trial.variant,
    assignment: trial.assignment, participant_key: trial.participantKey, session_key: trial.sessionKey, ...fields,
  });
  console.info('[AUDIO_TRIAL]', row);
  if (process.env.AUDIO_TRIAL_EVENTS_PATH) {
    try { appendFileSync(process.env.AUDIO_TRIAL_EVENTS_PATH, row + '\n', { mode: 0o600 }); }
    catch { console.warn('[AUDIO_TRIAL_WRITE_FAILED]'); }
  }
}

module.exports = { selectAudioTrial, recordTrialEvent, FIRST_PARTY_CLIENT_ID };

const { WebSocketServer, WebSocket } = require('ws');
const jwt = require('jsonwebtoken');
const url = require('url');
const http = require('http');
const { checkAccess } = require('./sceneAccess');
const { checkLoginSession } = require('./loginSession');
const { accessCookie, sessionCredential } = require('./sessionCredential');
const { selectAudioTrial, recordTrialEvent } = require('./audioTrial');

const sessions = new Map();
const activeConnections = new Map();

const server = http.createServer((req, res) => {
  const parsedUrl = url.parse(req.url, true);
  if (parsedUrl.pathname === '/health' || parsedUrl.pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'OK', service: 'comms-service', timestamp: new Date().toISOString() }));
  } else {
    res.writeHead(404);
    res.end();
  }
});

const wss = new WebSocketServer({ server });

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) throw new Error('JWT_SECRET is required');

const AI_SERVICE_URL = process.env.AI_SERVICE_WS_URL || 'ws://ai-omni-service:8082/stream';

console.log('WebSocket server initializing...');
console.log('AI service bridge configured.');

wss.on('connection', async function connection(clientWs, req) {
  const connectionTime = new Date().toISOString();
  console.log(`[CONN] New attempt at ${connectionTime} from ${req.socket.remoteAddress}`);
  // The browser may send session_start immediately after WebSocket open, while
  // the authority request below is still pending. Buffer only a bounded amount
  // until authorization succeeds; never forward it before that decision.
  const earlyMessages = [];
  let earlyBytes = 0;
  const queueEarly = (message, isBinary) => {
    earlyBytes += message.length;
    if (earlyMessages.length >= 100 || earlyBytes > 2 * 1024 * 1024) {
      clientWs.close(1009, 'Initial message buffer exceeded');
      return;
    }
    earlyMessages.push({ message, isBinary });
  };
  clientWs.on('message', queueEarly);

  try {
    const queryObject = url.parse(req.url, true).query;
    // Browser partner clients cannot attach custom headers during WebSocket
    // upgrade. Developer API therefore issues a 60-second `ticket`; first-party
    // clients continue to use the existing token/cookie paths.
    const usesRealtimeTicket = Boolean(queryObject.ticket);
    let token = queryObject.token || queryObject.ticket;

    if (!token && req.headers.authorization) {
      const parts = req.headers.authorization.split(' ');
      if (parts.length === 2 && parts[0] === 'Bearer') {
        token = parts[1];
      }
    }

    // Fallback: read from httpOnly cookie
    if (!token && req.headers.cookie) {
      token = accessCookie(req.headers.cookie);
    }

    if (!token) {
      console.log('Connection rejected: No token provided.');
      clientWs.send(JSON.stringify({ type: 'error', payload: { status: 401, code: 'authentication_required', message: 'authentication_required' } }));
      clientWs.close(1008, 'Authorization token is required.');
      return;
    }

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch (err) {
      console.log(`Connection rejected: Invalid token. ${err.message}`);
      clientWs.send(JSON.stringify({ type: 'error', payload: { status: 401, code: 'authentication_required', message: 'authentication_required' } }));
      clientWs.close(1008, 'Invalid or expired authorization token.');
      return;
    }

    if ((usesRealtimeTicket && decoded.type !== 'realtime_ticket') || (!usesRealtimeTicket && decoded.type !== 'access')) {
      console.log('Connection rejected: token is not a realtime ticket.');
      clientWs.send(JSON.stringify({ type: 'error', payload: { status: 401, code: 'authentication_required', message: 'authentication_required' } }));
      clientWs.close(1008, 'Invalid realtime ticket.');
      return;
    }

    const credential = sessionCredential(token, decoded, req.headers.cookie, JWT_SECRET);
    console.log(`[SESSION_AUTH] ${credential.browserCookie ? 'bound_browser_cookie' : usesRealtimeTicket ? 'ticket' : 'access'}`);
    // Tickets govern admission, not a browser conversation's lifetime. Reuse
    // the identity-bound browser credential, with its original expiry, for
    // ongoing checks and AI callbacks. Ticket-only partners retain their
    // existing short-lived internal bridge token.
    if (!usesRealtimeTicket || decoded.sid) await checkLoginSession(credential.token, credential.claims);
    const aiToken = usesRealtimeTicket && !credential.browserCookie
      ? jwt.sign({ id: decoded.id, type: 'access', ...(decoded.sid ? { sid: decoded.sid } : { delegated_grant_id: decoded.grant_id, delegated_client_id: decoded.client_id }) }, JWT_SECRET, {
          algorithm: 'HS256',
          issuer: 'oral-app',
          audience: 'oral-app-users',
          expiresIn: '2m',
        })
      : credential.token;

    const userId = decoded.id;
    if ((decoded.sid || (!usesRealtimeTicket && process.env.DEVICE_SESSION_LIMIT_ENABLED === 'true'))) {
      let checking = false;
      const verifySession = async () => {
        if (checking || clientWs.readyState !== WebSocket.OPEN) return;
        checking = true;
        try { await checkLoginSession(credential.token, credential.claims); }
        catch (error) {
          if (clientWs.readyState === WebSocket.OPEN) {
            console.warn(`[SESSION_AUTH_FAILED] stage=heartbeat status=${error.status || 503} code=${error.code || 'authorization_unavailable'}`);
            clientWs.send(JSON.stringify({ type: 'error', payload: { status: error.status || 503, code: error.message, message: error.message } }));
            clientWs.close(error.status === 401 ? 4003 : 1011, error.message);
          }
        } finally { checking = false; }
      };
      const timer = setInterval(verifySession, 10000);
      clientWs.once('close', () => clearInterval(timer));
    }
    if (!userId) {
      clientWs.send(JSON.stringify({ type: 'error', payload: { status: 401, code: 'authentication_required', message: 'authentication_required' } }));
      clientWs.close(1008, 'authentication_required');
      return;
    }
    const sessionId = queryObject.sessionId;
    const scenario = queryObject.scenario;
    const voice = queryObject.voice;
    const ALLOWED_MODES = new Set(['recall', 'daily_qa', 'quick_experience']);
    const rawMode = queryObject.mode;
    const mode = (rawMode && ALLOWED_MODES.has(rawMode)) ? rawMode : null;
    if (rawMode && !mode) {
      clientWs.send(JSON.stringify({ type: 'error', payload: { status: 403, code: 'mode_invalid', message: 'mode_invalid' } }));
      clientWs.close(1008, 'mode_invalid');
      return;
    }

    const authorization = await checkAccess(userId, scenario, mode);
    if (clientWs.readyState !== WebSocket.OPEN) return;
    if (!authorization.allowed) {
      clientWs.send(JSON.stringify({ type: 'error', payload: { status: authorization.status, code: authorization.reason, message: authorization.reason } }));
      clientWs.close(authorization.status === 503 ? 1011 : 1008, authorization.reason);
      return;
    }

    if (!sessionId) {
      console.log('Connection rejected: No sessionId provided.');
      clientWs.close(1008, 'Session ID is required.');
      return;
    }

    const trial = selectAudioTrial({ claims: decoded, scenario, mode, requested: queryObject.audio_trial });
    const connectionKey = `${userId}:${sessionId}`;
    const previousConnection = activeConnections.get(connectionKey);
    if (previousConnection && previousConnection !== clientWs) {
      console.log(`[TAKEOVER] Replacing prior connection user=${userId} session=${sessionId}`);
      try {
        if (previousConnection.readyState === WebSocket.OPEN || previousConnection.readyState === WebSocket.CONNECTING) {
          previousConnection.close(4001, 'Session connection replaced');
        }
      } catch (error) {
        console.error(`[TAKEOVER] Failed to close prior connection: ${error.message}`);
      }
    }
    activeConnections.set(connectionKey, clientWs);

    sessions.set(sessionId, {
      userId,
      status: 'active',
      connectedAt: new Date().toISOString()
    });

    console.log(`Token verified for user ID: ${userId}, Session ID: ${sessionId}`);
    clientWs.userId = userId;
    clientWs.sessionId = sessionId;

    let aiServiceWs = null;
    let bridgeReady = false;
    let downstreamCloseStarted = false;
    const messageQueue = [];
    let trialReady = false;
    let activityDate = '';
    let pendingCut = null;
    let queuedBytes = 0;
    const finishCut = (interruptMs = null) => {
      if (!pendingCut) return;
      clearTimeout(pendingCut.timer);
      pendingCut = null;
      recordTrialEvent(trial, 'interrupt', {
        source: 'web_audio', outcome: interruptMs === null ? 'unconfirmed' : 'stopped', interrupt_ms: interruptMs,
      });
    };
    const announceTrial = () => {
      if (!trial || clientWs.readyState !== WebSocket.OPEN) return;
      clientWs.send(JSON.stringify({ type: 'audio_trial_route', payload: {
        variant: trialReady ? trial.variant : null, assignment: trial.assignment,
        allow_override: trial.allowOverride,
      } }));
    };
    announceTrial();

    const closeClientForUpstreamFailure = (upstreamCode, upstreamReason) => {
      if (downstreamCloseStarted || clientWs.readyState !== WebSocket.OPEN) return;
      downstreamCloseStarted = true;
      const reason = upstreamReason?.toString() || 'AI service connection closed';
      const reconnectable = upstreamCode !== 1008 && upstreamCode !== 4400;
      clientWs.send(JSON.stringify({
        type: 'connection_closed',
        payload: {
          code: upstreamCode,
          reason,
          reconnectable,
        }
      }));
      // 1005/1006 are reserved and cannot be sent in a close frame. Normalize
      // every unexpected upstream loss to a retryable server-error close so the
      // browser's normal reconnect path runs instead of remaining falsely OPEN.
      clientWs.close(reconnectable ? 1011 : 1008, reconnectable
        ? 'AI service connection lost'
        : 'AI service rejected connection');
    };

    let sessionCheck;
    let pendingSessionBytes = 0;
    const forwardToAI = async (message, isBinary) => {
      if ((decoded.sid || (!usesRealtimeTicket && process.env.DEVICE_SESSION_LIMIT_ENABLED === 'true'))) {
        pendingSessionBytes += message.length;
        if (pendingSessionBytes > 2 * 1024 * 1024) { clientWs.close(1009, 'Session validation buffer exceeded'); return; }
        try {
          if (!sessionCheck) sessionCheck = checkLoginSession(credential.token, credential.claims).finally(() => { sessionCheck = null; });
          await sessionCheck;
        } catch (error) {
          if (clientWs.readyState === WebSocket.OPEN) {
            console.warn(`[SESSION_AUTH_FAILED] stage=message status=${error.status || 503} code=${error.code || 'authorization_unavailable'}`);
            clientWs.send(JSON.stringify({ type: 'error', payload: { status: error.status || 503, code: error.message, retryable: error.status !== 401 } }));
            clientWs.close(error.status === 401 ? 4003 : 1011, error.message);
          }
          return;
        } finally { pendingSessionBytes -= message.length; }
        if (clientWs.readyState !== WebSocket.OPEN) return;
      }
      if (!aiServiceWs || aiServiceWs.readyState !== WebSocket.OPEN) return;
      
      if (isBinary) {
        // Handle binary audio data
        const audioBase64 = message.toString('base64');
        aiServiceWs.send(JSON.stringify({
          type: 'audio_stream',
          payload: {
            audio: audioBase64,
            sample_rate: 16000,
            format: 'pcm'
          }
        }));
      } else {
        // Handle JSON messages - parse and forward appropriately
        try {
          const messageStr = message.toString();
          const parsedMessage = JSON.parse(messageStr);
          if (parsedMessage.type === 'audio_trial_cut') {
            const ms = parsedMessage.payload?.interrupt_ms;
            if (trialReady && pendingCut && parsedMessage.payload?.cut_id === pendingCut.id) {
              finishCut(Number.isFinite(ms) && ms >= 0 && ms <= 120000 ? Math.round(ms) : null);
            }
            return;
          }
          if (trialReady && parsedMessage.type === 'interrupt' && typeof parsedMessage.trial_cut_id === 'string') {
            finishCut();
            pendingCut = { id: parsedMessage.trial_cut_id.slice(0, 64), timer: setTimeout(finishCut, 5000) };
          }
          if (parsedMessage.type === 'session_start') {
            parsedMessage.userId = userId;
            delete parsedMessage.token;
            if (parsedMessage.payload && typeof parsedMessage.payload === 'object') {
              parsedMessage.payload.userId = userId;
              delete parsedMessage.payload.token;
            }
            aiServiceWs.send(JSON.stringify(parsedMessage));
            return;
          }
          
          // Check if this is an audio_stream message with the new format
          if (parsedMessage.type === 'audio_stream' && parsedMessage.payload && typeof parsedMessage.payload === 'object') {
            // Forward audio_stream messages as-is (they're already in correct format)
            aiServiceWs.send(messageStr);
          } else {
            // Forward other JSON messages as-is
            aiServiceWs.send(messageStr);
          }
        } catch (e) {
          // If parsing fails, forward as plain text
          aiServiceWs.send(message.toString());
        }
      }
    };

    const handleClientMessage = (message, isBinary) => {
      if (!isBinary) {
        try {
          const heartbeat = JSON.parse(message.toString());
          if (heartbeat.type === 'ping') {
            if (clientWs.readyState === WebSocket.OPEN) {
              clientWs.send(JSON.stringify({
                type: 'pong',
                timestamp: heartbeat.timestamp,
                sequence: heartbeat.sequence,
              }));
            }
            return;
          }
        } catch (_) {
          // Non-JSON text is forwarded to the AI bridge below.
        }
      }
      if (bridgeReady && aiServiceWs && aiServiceWs.readyState === WebSocket.OPEN) {
        forwardToAI(message, isBinary);
      } else {
        queuedBytes += message.length;
        if (messageQueue.length >= 100 || queuedBytes > 2 * 1024 * 1024) {
          clientWs.close(1009, 'Initial message buffer exceeded');
          return;
        }
        messageQueue.push({ message, isBinary });
      }
    };
    clientWs.off('message', queueEarly);
    clientWs.on('message', handleClientMessage);
    for (const { message, isBinary } of earlyMessages) handleClientMessage(message, isBinary);

    const startUpstream = () => {
    try {
      // Build connection URL — token is passed via Authorization header (not URL) to avoid log exposure
      const isAudio = trial?.variant === 'audio';
      const aiUrl = new URL(isAudio ? process.env.AUDIO_FLASH_WS_URL : AI_SERVICE_URL);
      if (trial) {
        aiUrl.searchParams.set('trial_participant_key', trial.participantKey);
        aiUrl.searchParams.set('trial_session_key', trial.sessionKey);
        aiUrl.searchParams.set('trial_variant', trial.variant);
        aiUrl.searchParams.set('trial_assignment', trial.assignment);
      }
      aiUrl.searchParams.set('sessionId', sessionId);
      if (scenario) aiUrl.searchParams.set('scenario', scenario);
      if (isAudio) {
        aiUrl.searchParams.set('voice', ['Tina', 'Serena', 'Evan', 'Arda'].includes(voice) ? voice : 'Tina');
        if (typeof queryObject.audio_voice === 'string') aiUrl.searchParams.set('audio_voice', queryObject.audio_voice);
      } else if (voice) {
        aiUrl.searchParams.set('voice', voice);
      }
      if (mode) aiUrl.searchParams.set('mode', mode);

      console.log(`[AI_CONNECT] user=${userId} session=${sessionId} mode=${mode || 'scenario'}`);

      // Add additional options for WebSocket connection
      const wsOptions = {
        headers: {
          'User-Agent': 'Oral-AI-Comms-Service/1.0',
          'Authorization': `Bearer ${aiToken}`,
          ...(trial && { 'X-Guaji-Internal-Auth': process.env.INTERNAL_AUTH_SECRET }),
        }
      };

      // Set connection timeout to prevent hanging
      const socket = new WebSocket(aiUrl.toString(), wsOptions);
      aiServiceWs = socket;
      const fallback = () => {
        if (!isAudio || trialReady || socket !== aiServiceWs || clientWs.readyState !== WebSocket.OPEN) return false;
        clearTimeout(connectionTimeout);
        aiServiceWs = null;
        socket.terminate();
        trial.variant = 'omni';
        trial.assignment = 'fallback';
        announceTrial();
        startUpstream();
        return true;
      };
      const connectionTimeout = setTimeout(() => {
        if (socket !== aiServiceWs) return;
        if (fallback()) return;
        if (!bridgeReady && aiServiceWs && aiServiceWs.readyState === WebSocket.CONNECTING) {
          console.log(`Connection timeout for user ${userId} after 15 seconds`);
          aiServiceWs.close();
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(JSON.stringify({
              type: 'error',
              message: 'AI service connection timeout. Please try again.'
            }));
          }
        }
      }, 15000);

      const flushQueue = () => {
        bridgeReady = true;
        queuedBytes = 0;
        while (messageQueue.length > 0) {
          const { message, isBinary } = messageQueue.shift();
          forwardToAI(message, isBinary);
        }
      };
      socket.on('open', () => {
        if (socket !== aiServiceWs) return;
        console.log(`[AI_OPEN] Successfully connected to AI Service for user ${userId} and session ${sessionId}`);
        // Flash holds all learner input until the provider is ready, so a
        // pre-ready fallback cannot submit the same recording to both arms.
        if (!isAudio) {
          clearTimeout(connectionTimeout);
          flushQueue();
        }
      });

      socket.on('error', (error) => {
        if (socket !== aiServiceWs || fallback()) return;
        console.error(`AI Service WebSocket error for user ${userId}:`, error.message);
        clearTimeout(connectionTimeout);
        
        // Close client connection with error message
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(JSON.stringify({
            type: 'error',
            message: `AI service connection failed: ${error.message || 'Unknown error'}. Please try again.`
          }));
          closeClientForUpstreamFailure(1011, error.message || 'AI service connection error');
        }
      });

      socket.on('message', (message) => {
        if (socket !== aiServiceWs) return;
        if (clientWs.readyState === WebSocket.OPEN) {
          let isJson = false;
          let messageString = '';
          let data = null;

          try {
            messageString = message.toString('utf8');
            data = JSON.parse(messageString);
            isJson = true;
          } catch (e) {
            isJson = false;
          }

          if (isJson) {
            if (trial && data.type === 'connection_established' && !trialReady) {
              trialReady = true;
              clearTimeout(connectionTimeout);
              recordTrialEvent(trial, 'session_open');
              announceTrial();
              if (isAudio) flushQueue();
            } else if (isAudio && !trialReady && data.type === 'error'
                && String(data.payload?.code || '').startsWith('dashscope_') && fallback()) {
              return;
            } else if (trialReady && data.type === 'user_audio_received') {
              const today = new Date().toISOString().slice(0, 10);
              if (activityDate !== today) {
                activityDate = today;
                recordTrialEvent(trial, 'activity');
              }
            }
            if (data.type === 'audio_response' && data.payload) {
              try {
                const audioBuffer = Buffer.from(data.payload, 'base64');
                const responseId = Buffer.from(String(data.responseId || ''), 'utf8');
                if (responseId.length > 255) throw new Error('responseId is too long');
                const header = Buffer.from([0x47, 0x4a, 0x01, responseId.length]);
                const packet = Buffer.concat([header, responseId, audioBuffer]);
                console.log(`Forwarding audio_response to user ${userId}, size: ${audioBuffer.length} bytes`);
                clientWs.send(packet, { binary: true });
              } catch (err) {
                console.error(`Failed to decode audio payload: ${err.message}`);
              }
            } else if (data.type === 'text_response') {
              const responseToClient = JSON.stringify({
                type: 'ai_response',
                text: data.payload
              });
              clientWs.send(responseToClient);
            } else {
              console.log(`Forwarding ${data.type} from AI service to user ${userId}`);
              clientWs.send(messageString);
            }
          } else {
            console.log(`Forwarding binary message of size ${message.length} from AI service to user ${userId}.`);
            clientWs.send(message, { binary: true });
          }
        }
      });

      socket.on('close', (code, reason) => {
        if (socket !== aiServiceWs) return;
        clearTimeout(connectionTimeout);
        if (code !== 1008 && code !== 4400 && fallback()) return;
        console.log(`Connection to AI service closed for user ${userId}. Code: ${code}, Reason: ${reason?.toString()}`);
        closeClientForUpstreamFailure(code, reason);
      });

      // Remove duplicate error handler - already handled above
      // aiServiceWs.on('error', ...) is already registered

      // `ws` automatically replies to protocol-level ping frames. Do not send
      // a second manual pong here; application heartbeat is owned by the browser.

    } catch (error) {
      console.error('Failed to connect to AI service:', error.message);
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify({
          type: 'error',
          message: `Could not connect to AI service: ${error.message}`
        }));
        closeClientForUpstreamFailure(1011, error.message);
      }
    }
    };
    startUpstream();

    clientWs.on('close', () => {
      finishCut();
      if (trialReady) recordTrialEvent(trial, 'session_end');
      console.log(`Client connection closed for user ${userId}.`);
      if (activeConnections.get(connectionKey) === clientWs) {
        activeConnections.delete(connectionKey);
        sessions.delete(sessionId);
      }
      if (aiServiceWs) {
        try {
          if (aiServiceWs.readyState === WebSocket.OPEN || aiServiceWs.readyState === WebSocket.CONNECTING) {
            aiServiceWs.close();
          }
        } catch (error) {
          console.error(`Error closing AI service connection: ${error.message}`);
        }
      }
    });

    clientWs.on('error', (error) => {
      console.error(`Error on client connection for user ${userId}:`, error);
      if (aiServiceWs) {
        try {
          aiServiceWs.close();
        } catch (closeError) {
          console.error(`Error closing AI service connection: ${closeError.message}`);
        }
      }
    });

  } catch (error) {
    console.error('An unexpected error occurred during connection setup:', error);
    if (clientWs.readyState === WebSocket.OPEN) clientWs.send(JSON.stringify({ type: 'error', payload: { status: error.status || 503, code: error.message, retryable: error.status !== 401 } }));
    clientWs.close(error.status === 401 ? 4003 : 1011, error.status === 401 ? 'SESSION_REVOKED' : 'Internal server error');
  }
});

const PORT = process.env.PORT || 3003;
server.listen(PORT, () => {
  console.log(`HTTP and WebSocket server listening on port ${PORT}`);
});

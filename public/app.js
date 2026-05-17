const startButton = document.querySelector('#start');
const applySettingsButton = document.querySelector('#applySettings');
const stopButton = document.querySelector('#stop');
const instructionsInput = document.querySelector('#instructions');
const connectionTypeInput = document.querySelector('#connectionType');
const modelInput = document.querySelector('#model');
const modelSettings = document.querySelector('#modelSettings');
const agentSettings = document.querySelector('#agentSettings');
const agentIdInput = document.querySelector('#agentId');
const projectIdInput = document.querySelector('#projectId');
const voiceInput = document.querySelector('#voice');
const statusOutput = document.querySelector('#status');
const transcriptOutput = document.querySelector('#transcript');
const eventsOutput = document.querySelector('#events');
const copyLogsButton = document.querySelector('#copyLogs');
const sampleBuild = 'webrtc-emma-voice-20260517-0752';

let signalWs;
let peerConnection;
let localStream;
let remoteAudio;
let dataChannel;

function setStatus(message) {
  statusOutput.textContent = message;
  logEvent(`STATUS ${message}`);
}

function logEvent(message) {
  const line = typeof message === 'string' ? message : JSON.stringify(message, null, 2);
  const entry = `[${new Date().toISOString()}] ${line}`;
  console.log(entry);
  eventsOutput.textContent = `${entry}\n\n${eventsOutput.textContent}`;
}

logEvent(`Sample build ${sampleBuild}`);

function appendTranscript(role, text) {
  transcriptOutput.textContent += `${role}: ${text}\n`;
}

function isAgentConnection() {
  return connectionTypeInput.value === 'agent';
}

function updateConnectionSettingsVisibility() {
  modelSettings.classList.toggle('hidden', isAgentConnection());
  agentSettings.classList.toggle('hidden', !isAgentConnection());
}

function setModelValue(model) {
  if (!model) {
    return;
  }

  const hasOption = Array.from(modelInput.options).some((option) => option.value === model);
  if (!hasOption) {
    modelInput.append(new Option(model, model));
  }

  modelInput.value = model;
}

function waitForWebSocketOpen(ws) {
  return new Promise((resolve, reject) => {
    ws.addEventListener('open', () => {
      logEvent('Local signaling WebSocket open.');
      resolve();
    }, { once: true });
    ws.addEventListener('error', () => reject(new Error('Local signaling WebSocket failed to open.')), { once: true });
  });
}

function waitForSignalReady(ws) {
  return new Promise((resolve, reject) => {
    const onMessage = (event) => {
      const message = JSON.parse(event.data);

      if (message.type === 'sample.signal.connected') {
        ws.removeEventListener('message', onMessage);
        logEvent(`Azure signaling WebSocket ready. Connection ID: ${message.connectionId}`);
        resolve();
      } else if (message.type === 'sample.error') {
        ws.removeEventListener('message', onMessage);
        reject(new Error(message.message || 'Azure signaling WebSocket failed to open.'));
      }
    };

    ws.addEventListener('message', onMessage);
  });
}

function waitForIceGatheringComplete(pc) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') {
      logEvent('ICE gathering already complete.');
      resolve();
      return;
    }

    pc.addEventListener('icegatheringstatechange', () => {
      logEvent(`ICE gathering state: ${pc.iceGatheringState}`);
      if (pc.iceGatheringState === 'complete') {
        resolve();
      }
    });
  });
}

function waitForSdpAnswer(ws) {
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      ws.removeEventListener('message', onMessage);
      reject(new Error('Timed out waiting for rtc.call.sdp.created from Azure after 30 seconds. Check the server terminal logs for Azure responses or close codes.'));
    }, 30000);

    const onMessage = (event) => {
      const message = JSON.parse(event.data);

      if (message.type === 'rtc.call.sdp.created' && message.sdp_answer) {
        window.clearTimeout(timeout);
        ws.removeEventListener('message', onMessage);
        resolve(message.sdp_answer);
      } else if (message.type === 'rtc.call.error' || message.type === 'sample.error' || message.type === 'error') {
        window.clearTimeout(timeout);
        ws.removeEventListener('message', onMessage);
        reject(new Error(message.error?.message || message.message || 'Signaling failed.'));
      }
    };

    ws.addEventListener('message', onMessage);
  });
}

function waitForSessionUpdated(ws) {
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      ws.removeEventListener('message', onMessage);
      reject(new Error('Timed out waiting for session.updated after sending session.update.'));
    }, 10000);

    const onMessage = (event) => {
      const message = JSON.parse(event.data);

      if (message.type === 'session.updated') {
        window.clearTimeout(timeout);
        ws.removeEventListener('message', onMessage);
        resolve(message);
      } else if (message.type === 'rtc.call.error' || message.type === 'sample.error' || message.type === 'error') {
        window.clearTimeout(timeout);
        ws.removeEventListener('message', onMessage);
        reject(new Error(message.error?.message || message.message || 'Session update failed.'));
      }
    };

    ws.addEventListener('message', onMessage);
  });
}

function handleDataChannelMessage(event) {
  const message = JSON.parse(event.data);
  handleVoiceLiveEvent(message);
}

function handleSignalMessage(event) {
  const message = JSON.parse(event.data);
  handleVoiceLiveEvent(message);
}

function handleVoiceLiveEvent(message) {
  logEvent(message);

  if (message.type === 'conversation.item.input_audio_transcription.completed') {
    appendTranscript('You', message.transcript);
  }

  if (message.type === 'response.audio_transcript.done' || message.type === 'response.text.done') {
    appendTranscript('Assistant', message.transcript || message.text || '');
  }

  if (message.type === 'input_audio_buffer.committed') {
    sendResponseCreate();
  }

  if (message.type === 'response.function_call_arguments.done') {
    handleFunctionCall(message);
  }
}

async function loadServerConfig() {
  const response = await fetch('/config');
  if (!response.ok) {
    throw new Error(`Failed to load server config: HTTP ${response.status}`);
  }

  const config = await response.json();
  if (config.agentId) {
    agentIdInput.value = config.agentId;
  }
  if (config.projectId) {
    projectIdInput.value = config.projectId;
  }
  if (config.model && config.model !== modelInput.value) {
    setModelValue(config.model);
    logEvent(`Loaded server .env default model: ${config.model}.`);
  }
}

function buildInstructions() {
  return `${instructionsInput.value}\n\nWhen the user asks for the current time, call get_current_time before answering.`;
}

function buildVoiceConfig() {
  const [type, name] = voiceInput.value.split('|');
  const voice = { name, type };

  if (name.includes(':')) {
    voice.temperature = 0.8;
  }

  return voice;
}

function buildSessionConfig() {
  const session = {
    modalities: ['text', 'audio'],
    turn_detection: {
      type: 'server_vad',
      create_response: false
    },
    input_audio_noise_reduction: {
      type: 'azure_deep_noise_suppression'
    },
    input_audio_echo_cancellation: {
      type: 'server_echo_cancellation'
    },
    voice: buildVoiceConfig()
  };

  if (isAgentConnection()) {
    return session;
  }

  return {
    ...session,
    instructions: buildInstructions(),
    tools: [
      {
        type: 'function',
        name: 'get_current_time',
        description: 'Get the current local date and time.',
        parameters: {
          type: 'object',
          properties: {
            time_zone: {
              type: 'string',
              description: 'Optional IANA time zone name, such as Asia/Shanghai or America/Los_Angeles.'
            }
          },
          additionalProperties: false
        }
      }
    ],
    tool_choice: 'auto'
  };
}

function buildSessionUpdate() {
  return {
    type: 'session.update',
    session: buildSessionConfig()
  };
}

function sendSessionUpdate() {
  const sessionUpdate = buildSessionUpdate();
  signalWs.send(JSON.stringify(sessionUpdate));
  logEvent({
    ...sessionUpdate,
    note: 'Sent session.update'
  });
}

function sendResponseCreate() {
  const response = {
    modalities: ['audio']
  };

  if (!isAgentConnection()) {
    response.instructions = buildInstructions();
  }

  const responseCreate = {
    type: 'response.create',
    response
  };

  signalWs.send(JSON.stringify(responseCreate));
  logEvent({
    ...responseCreate,
    note: 'Sent response.create with the WebRTC session voice'
  });
}

function getCurrentTime(args) {
  const now = new Date();
  const timeZone = typeof args.time_zone === 'string' && args.time_zone.trim()
    ? args.time_zone.trim()
    : Intl.DateTimeFormat().resolvedOptions().timeZone;

  logEvent({
    type: 'sample.tool.running',
    name: 'get_current_time',
    arguments: args,
    resolvedTimeZone: timeZone
  });

  try {
    const result = {
      iso: now.toISOString(),
      time_zone: timeZone,
      formatted: new Intl.DateTimeFormat(undefined, {
        dateStyle: 'full',
        timeStyle: 'long',
        timeZone
      }).format(now)
    };

    logEvent({
      type: 'sample.tool.completed',
      name: 'get_current_time',
      result
    });
    return result;
  } catch (error) {
    const result = {
      error: `Invalid time zone: ${timeZone}`,
      detail: error.message,
      iso: now.toISOString()
    };
    logEvent({
      type: 'sample.tool.failed',
      name: 'get_current_time',
      result
    });
    return result;
  }
}

function sendFunctionCallOutput(callId, output) {
  const functionOutput = {
    type: 'conversation.item.create',
    item: {
      type: 'function_call_output',
      call_id: callId,
      output: JSON.stringify(output)
    }
  };

  signalWs.send(JSON.stringify(functionOutput));
  logEvent({
    ...functionOutput,
    note: 'Sent function call output'
  });
  sendResponseCreate();
}

function handleFunctionCall(message) {
  const name = message.name || message.item?.name;
  const callId = message.call_id || message.item?.call_id;
  const rawArguments = message.arguments || message.item?.arguments || '{}';

  logEvent({
    type: 'sample.tool.called',
    name: name || '(missing name)',
    callId: callId || '(missing call_id)',
    arguments: rawArguments
  });

  if (!callId) {
    logEvent('Function call is missing call_id.');
    return;
  }

  if (name !== 'get_current_time') {
    sendFunctionCallOutput(callId, {
      error: `Unknown function: ${name || '(missing name)'}`
    });
    return;
  }

  let args;
  try {
    args = typeof rawArguments === 'string' ? JSON.parse(rawArguments) : rawArguments;
  } catch (error) {
    sendFunctionCallOutput(callId, {
      error: `Invalid JSON arguments: ${error.message}`
    });
    return;
  }

  sendFunctionCallOutput(callId, getCurrentTime(args));
}

async function startSession() {
  startButton.disabled = true;
  applySettingsButton.disabled = true;
  stopButton.disabled = false;
  transcriptOutput.textContent = '';
  eventsOutput.textContent = '';
  setStatus('Opening local signaling channel...');

  const params = new URLSearchParams({ mode: 'calls' });

  if (isAgentConnection()) {
    const agentId = agentIdInput.value.trim();
    const projectId = projectIdInput.value.trim();
    if (!agentId || !projectId) {
      throw new Error('Agent ID and Project ID are required for agent connections.');
    }
    params.set('agent_id', agentId);
    params.set('project_id', projectId);
  } else {
    const model = modelInput.value.trim();
    if (!model) {
      throw new Error('Model is required.');
    }
    params.set('model', model);
  }

  signalWs = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/signal?${params.toString()}`);
  signalWs.addEventListener('message', handleSignalMessage);
  signalWs.addEventListener('close', (event) => {
    logEvent(`Local signaling WebSocket closed. code=${event.code} reason=${event.reason || '(none)'}`);
  });
  const signalReady = waitForSignalReady(signalWs);
  await waitForWebSocketOpen(signalWs);
  await signalReady;

  setStatus('Creating WebRTC peer connection...');
  peerConnection = new RTCPeerConnection();
  peerConnection.addEventListener('connectionstatechange', () => {
    logEvent(`Peer connection state: ${peerConnection.connectionState}`);
  });
  peerConnection.addEventListener('iceconnectionstatechange', () => {
    logEvent(`ICE connection state: ${peerConnection.iceConnectionState}`);
  });
  peerConnection.addEventListener('signalingstatechange', () => {
    logEvent(`Peer signaling state: ${peerConnection.signalingState}`);
  });
  peerConnection.addEventListener('icecandidateerror', (event) => {
    logEvent(`ICE candidate error: ${event.errorCode} ${event.errorText || ''}`);
  });

  dataChannel = peerConnection.createDataChannel('voice-live-events');
  dataChannel.addEventListener('message', handleDataChannelMessage);
  dataChannel.addEventListener('open', () => logEvent('Data channel opened.'));
  dataChannel.addEventListener('close', () => logEvent('Data channel closed.'));
  dataChannel.addEventListener('error', () => logEvent('Data channel error.'));

  setStatus('Requesting microphone access...');
  localStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true
    }
  });
  logEvent(`Microphone access granted. Audio tracks: ${localStream.getAudioTracks().length}`);
  localStream.getTracks().forEach((track) => peerConnection.addTrack(track, localStream));

  remoteAudio = document.createElement('audio');
  remoteAudio.autoplay = true;
  document.body.appendChild(remoteAudio);

  peerConnection.addEventListener('track', (event) => {
    logEvent(`Remote track received. kind=${event.track.kind}`);
    remoteAudio.srcObject = event.streams[0];
  });

  logEvent('Creating local SDP offer...');
  const offer = await peerConnection.createOffer();
  await peerConnection.setLocalDescription(offer);
  await waitForIceGatheringComplete(peerConnection);
  logEvent(`Local SDP offer ready. bytes=${peerConnection.localDescription.sdp.length}`);

  setStatus('Sending SDP offer to Azure Voice Live...');
  const sdpCreate = {
    type: 'rtc.call.sdp.create',
    sdp_offer: peerConnection.localDescription.sdp,
    session: buildSessionConfig()
  };
  signalWs.send(JSON.stringify(sdpCreate));
  logEvent({
    ...sdpCreate,
    sdp_offer: `<${peerConnection.localDescription.sdp.length} bytes>`,
    note: 'Sent rtc.call.sdp.create with initial marin session config'
  });

  const sdpAnswer = await waitForSdpAnswer(signalWs);
  logEvent(`SDP answer received. bytes=${sdpAnswer.length}`);
  setStatus('Applying session settings...');
  const sessionUpdated = waitForSessionUpdated(signalWs);
  sendSessionUpdate();
  await sessionUpdated;
  logEvent('Session settings applied.');
  await peerConnection.setRemoteDescription({ type: 'answer', sdp: sdpAnswer });

  applySettingsButton.disabled = false;
  setStatus('Connected. Speak into your microphone.');
}

async function applySettings() {
  if (!signalWs || signalWs.readyState !== WebSocket.OPEN) {
    throw new Error('Session is not connected.');
  }

  applySettingsButton.disabled = true;
  setStatus('Applying session settings...');
  const sessionUpdated = waitForSessionUpdated(signalWs);
  sendSessionUpdate();
  await sessionUpdated;
  logEvent('Session settings applied.');
  applySettingsButton.disabled = false;
  setStatus('Settings applied. Keep speaking.');
}

function stopSession(statusMessage = 'Stopped.') {
  localStream?.getTracks().forEach((track) => track.stop());
  dataChannel?.close();
  peerConnection?.close();
  signalWs?.close();
  remoteAudio?.remove();

  localStream = undefined;
  dataChannel = undefined;
  peerConnection = undefined;
  signalWs = undefined;
  remoteAudio = undefined;

  startButton.disabled = false;
  applySettingsButton.disabled = true;
  stopButton.disabled = true;
  setStatus(statusMessage);
}

startButton.addEventListener('click', () => {
  startSession().catch((error) => {
    logEvent(error.message);
    stopSession(`Error: ${error.message}`);
  });
});

stopButton.addEventListener('click', () => stopSession());
applySettingsButton.addEventListener('click', () => {
  applySettings().catch((error) => {
    logEvent(error.message);
    setStatus(`Error: ${error.message}`);
    applySettingsButton.disabled = false;
  });
});
copyLogsButton.addEventListener('click', async () => {
  await navigator.clipboard.writeText(eventsOutput.textContent);
  logEvent('Logs copied to clipboard.');
});
connectionTypeInput.addEventListener('change', updateConnectionSettingsVisibility);

updateConnectionSettingsVisibility();
loadServerConfig().catch((error) => {
  logEvent(error.message);
});

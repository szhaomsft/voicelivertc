import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';
import WebSocket, { WebSocketServer } from 'ws';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const publicRoot = join(__dirname, 'public');
const port = Number(process.env.PORT || 3000);

const mimeTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8']
]);

function log(message, details = undefined) {
  const suffix = details === undefined ? '' : ` ${JSON.stringify(details)}`;
  console.log(`[${new Date().toISOString()}] ${message}${suffix}`);
}

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value.trim();
}

function getDefaultModel() {
  return (process.env.AZURE_VOICE_LIVE_MODEL || 'gpt-realtime').trim();
}

function getDefaultAgentId() {
  return (process.env.AZURE_VOICE_LIVE_AGENT_ID || 'promptagent').trim();
}

function getDefaultProjectId() {
  return (process.env.AZURE_VOICE_LIVE_PROJECT_ID || '').trim();
}

function buildAzureUrl({ modelOverride, agentId, projectId, mode = 'calls' } = {}) {
  const resource = requiredEnv('AZURE_AI_FOUNDRY_RESOURCE_NAME');
  const requestedModel = (modelOverride || getDefaultModel()).trim();
  const requestedAgentId = (agentId || '').trim();
  const requestedProjectId = (projectId || '').trim();
  const apiVersion = process.env.AZURE_VOICE_LIVE_API_VERSION || '2026-01-01-preview';
  const pathname = mode === 'realtime' ? '/voice-live/realtime' : '/voice-live/realtime/calls';
  const query = new URLSearchParams({ 'api-version': apiVersion });

  if (requestedAgentId || requestedProjectId) {
    if (!requestedAgentId || !requestedProjectId) {
      throw new Error('Agent connections require both agent_id and project_id.');
    }
    query.set('agent_id', requestedAgentId);
    query.set('project_id', requestedProjectId);
  } else {
    query.set('model', requestedModel);
  }

  try {
    const endpoint = new URL(resource);
    endpoint.protocol = 'wss:';
    endpoint.pathname = pathname;
    endpoint.search = query.toString();
    return endpoint.toString();
  } catch {
    const resourceName = resource
      .replace(/^wss?:\/\//i, '')
      .replace(/^https?:\/\//i, '')
      .replace(/\.services\.ai\.azure\.com\/?$/i, '')
      .replace(/\.cognitiveservices\.azure\.com\/?$/i, '')
      .replace(/\/.*$/, '');

    return `wss://${resourceName}.services.ai.azure.com${pathname}?${query.toString()}`;
  }
}

function parseMessageType(data) {
  try {
    return JSON.parse(data.toString()).type || 'unknown';
  } catch {
    return 'non-json';
  }
}

async function serveStatic(req, res) {
  const url = new URL(req.url || '/', `http://${req.headers.host}`);
  const pathname = url.pathname === '/' ? '/index.html' : url.pathname;
  const normalizedPath = normalize(pathname).replace(/^(\.\.[/\\])+/, '');
  const filePath = join(publicRoot, normalizedPath);

  if (!filePath.startsWith(publicRoot)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  try {
    const content = await readFile(filePath);
    res.writeHead(200, {
      'content-type': mimeTypes.get(extname(filePath)) || 'application/octet-stream',
      'cache-control': 'no-store'
    });
    res.end(content);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
}

function closeBoth(clientWs, azureWs, code = 1000, reason = 'closed') {
  if (clientWs.readyState === WebSocket.OPEN) {
    clientWs.close(code, reason);
  }
  if (azureWs.readyState === WebSocket.OPEN || azureWs.readyState === WebSocket.CONNECTING) {
    azureWs.close(code, reason);
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host}`);
  if (url.pathname === '/config') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      model: getDefaultModel(),
      agentId: getDefaultAgentId(),
      projectId: getDefaultProjectId()
    }));
    return;
  }

  serveStatic(req, res).catch((error) => {
    console.error('Static file error:', error);
    res.writeHead(500);
    res.end('Internal server error');
  });
});

const wss = new WebSocketServer({ server, path: '/signal' });

wss.on('connection', (clientWs, req) => {
  const connectionId = randomUUID();
  let azureWs;

  try {
    const requestUrl = new URL(req.url || '/signal', 'http://localhost');
    const modelOverride = requestUrl.searchParams.get('model');
    const agentId = requestUrl.searchParams.get('agent_id');
    const projectId = requestUrl.searchParams.get('project_id');
    const mode = requestUrl.searchParams.get('mode') || 'calls';
    const azureUrl = buildAzureUrl({ modelOverride, agentId, projectId, mode });
    log('Browser signaling connected', { connectionId });
    log('Opening Azure signaling WebSocket', {
      connectionId,
      url: azureUrl
    });

    azureWs = new WebSocket(azureUrl, {
      headers: {
        'api-key': requiredEnv('AZURE_VOICE_LIVE_API_KEY')
      }
    });
  } catch (error) {
    log('Configuration error', { connectionId, message: error.message });
    clientWs.send(JSON.stringify({
      type: 'sample.error',
      message: error.message
    }));
    clientWs.close(1011, 'configuration error');
    return;
  }

  azureWs.on('open', () => {
    log('Azure signaling WebSocket open', { connectionId });
    clientWs.send(JSON.stringify({
      type: 'sample.signal.connected',
      connectionId
    }));
  });

  clientWs.on('message', (data, isBinary) => {
    const messageText = isBinary ? data : data.toString();

    log('Browser -> Azure', {
      connectionId,
      type: parseMessageType(messageText),
      bytes: Buffer.byteLength(messageText)
    });

    if (azureWs.readyState === WebSocket.OPEN) {
      azureWs.send(messageText);
      clientWs.send(JSON.stringify({
        type: 'sample.signal.forwarded',
        direction: 'browser-to-azure',
        messageType: parseMessageType(messageText)
      }));
    } else {
      log('Azure signaling socket not open', {
        connectionId,
        readyState: azureWs.readyState
      });
      clientWs.send(JSON.stringify({
        type: 'sample.error',
        message: 'Azure signaling socket is not open yet.'
      }));
    }
  });

  azureWs.on('message', (data, isBinary) => {
    const messageText = isBinary ? data : data.toString();

    log('Azure -> Browser', {
      connectionId,
      type: parseMessageType(messageText),
      bytes: Buffer.byteLength(messageText)
    });

    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(messageText);
    }
  });

  azureWs.on('error', (error) => {
    log('Azure WebSocket error', { connectionId, message: error.message });
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(JSON.stringify({
        type: 'sample.error',
        message: `Azure WebSocket error: ${error.message}`
      }));
    }
  });

  azureWs.on('unexpected-response', (_req, res) => {
    log('Azure WebSocket unexpected response', {
      connectionId,
      statusCode: res.statusCode,
      statusMessage: res.statusMessage
    });
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(JSON.stringify({
        type: 'sample.error',
        message: `Azure WebSocket rejected the connection: HTTP ${res.statusCode} ${res.statusMessage}`
      }));
    }
  });

  clientWs.on('close', (code, reason) => {
    log('Browser signaling closed', {
      connectionId,
      code,
      reason: reason.toString()
    });
    closeBoth(clientWs, azureWs);
  });

  azureWs.on('close', (code, reason) => {
    log('Azure signaling closed', {
      connectionId,
      code,
      reason: reason.toString()
    });
    closeBoth(clientWs, azureWs, code, reason.toString());
  });
});

server.listen(port, () => {
  log(`Voice Live WebRTC sample running at http://localhost:${port}`);
});

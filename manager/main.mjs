import { computerResultOwner } from '../runner/result-owner.mjs';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Docker } from './docker.mjs';
import { Projects } from './projects.mjs';
import { createManagerServer } from './server.mjs';
import { AssistantComputers } from './assistant-computers.mjs';
import { openManagerDatabase } from './database.mjs';

process.umask(0o077);
const token = readFileSync(process.env.BOT_MANAGER_TOKEN_FILE), data = process.env.BOT_MANAGER_DATA_DIR || '/data';
// The state lives in PostgreSQL (MANAGER_DATABASE_URL); the migrations run before the manager listens, and a
// manager.sqlite left by an earlier version must have been imported first (manager/database.mjs).
const db = await openManagerDatabase({ data });
const projects = new Projects({ db, data, docker: new Docker(),
  deployment: createHash('sha256').update(token).digest('hex').slice(0, 16), image: process.env.BOT_PROJECT_IMAGE || 'department-bot-project-computer:local',
  projectTools: process.env.BOT_PROJECT_TOOLS_DIR || null,
  skillStore: process.env.BOT_SKILL_STORE_DIR || null,
  modelGateway: process.env.BOT_MODEL_GATEWAY_DIR || null,
  runnerSockets: process.env.BOT_RUNNER_SOCKETS_DIR || null,
  results: process.env.BOT_TOOL_RESULTS_DIR || null, egress: process.env.BOT_PROJECT_EGRESS !== 'false' });
// Assistant computers share the unified global computer defaults and precompiled image unless BOT_ASSISTANT_IMAGE overrides it.
const assistants = new AssistantComputers({ docker: projects.docker, db, deployment: projects.deployment, disk: projects.disk,
  allocatedMemoryMb: () => projects.busyMemoryMb(),
  resultMount:owner=>projects.resultMount(computerResultOwner('assistant',owner)), agentTools:()=>projects.agentToolsVolume(),
  modelGateway: () => projects.modelGatewayVolume(),
  runnerSocket: {
    prepare: containerName => projects.prepareRunnerSocket(containerName),
    seal: info => projects.sealRunnerSocketDir(info),
    writeSshConfig: (containerName, targets) => projects.writeSshConfig(containerName, targets),
    clearSshConfig: containerName => projects.clearSshConfig(containerName),
    cleanup: containerName => projects.cleanupRunnerSocket(containerName),
  },
  projectToolsMount: projects.projectToolsMount, projectToolsVolume: () => projects.projectToolsVolume(),
  skillStoreMount: projects.skillStoreMount, skillStoreVolume: () => projects.skillStoreVolume(),
  image: process.env.BOT_ASSISTANT_IMAGE || projects.image, homes: process.env.BOT_ASSISTANT_HOMES || '/assistant-homes',
  globalEnvironment: async () => {
    const g = await projects.assistantGlobalEnvironment();
    return process.env.BOT_ASSISTANT_IMAGE ? { ...g, image: process.env.BOT_ASSISTANT_IMAGE, tag: null } : g;
  } });
const { server, recovered } = createManagerServer({ projects, token, assistants });
server.listen(8793, '0.0.0.0');
// Bound HTTP draining and teardown below compose.yaml stop_grace_period (100s) so deployments never hit Docker SIGKILL.
const shutdownDrainMs = 5_000, shutdownLimitMs = 80_000;
let timer, assistantTimer, stopping = false, checking, checkingAssistants, sealing;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  if (stopping) return; stopping = true;
  clearInterval(timer); clearInterval(assistantTimer);
  const forceExit = setTimeout(() => { console.error('[manager] shutdown timed out before stop_grace_period, exiting'); process.exit(1); }, shutdownLimitMs);
  forceExit.unref?.();
  const forceConnections = setTimeout(() => server.closeAllConnections?.(), shutdownDrainMs);
  forceConnections.unref?.();
  server.close(async () => {
    clearTimeout(forceConnections);
    try {
      await recovered;
      await Promise.allSettled([checking, checkingAssistants, sealing]);
      await assistants.shutdown(); await projects.shutdown(); await db.close();
      clearTimeout(forceExit);
      process.exit(0);
    } catch (error) {
      console.error('[manager] shutdown failed:', error);
      process.exit(1);
    }
  });
  server.closeIdleConnections?.();
});
await recovered;
// Background work once the manager is ready: close trajectory files a stopped process left open, then remove the files no
// call replays any more (#671).
if (!stopping) sealing = projects.trajectories.seal().catch(error => console.error('[manager] sealing trajectory files failed:', error)).then(() => { if (!stopping) projects.expiry.start(); });
if (!stopping) timer = setInterval(() => {
  if (checking || stopping) return;
  checking = projects.check(assistants.activeImages())
    .catch(error => console.error('[manager] project check failed:', error)).finally(() => { checking = undefined; });
}, 5000);
// Assistant computers keep their own timer: their idle timeouts never wait behind a slow project check.
if (!stopping) assistantTimer = setInterval(() => {
  if (checkingAssistants || stopping) return;
  checkingAssistants = assistants.check()
    .catch(error => console.error('[manager] assistant computer check failed:', error)).finally(() => { checkingAssistants = undefined; });
}, 5000);

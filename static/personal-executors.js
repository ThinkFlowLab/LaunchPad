// Personal local executor page (#/identity/assistant, #56): pair this user's own machine as the web management
// assistant's executor. The console shows the one-time pairing code exactly once and manages the routing preference
// and devices; the companion process (companion/launchpad-personal-executor.mjs) consumes the code and runs the CLI.

const PERSONAL_EXECUTOR_HARNESS_NAMES = { codex: 'Codex CLI', claude_code: 'Claude Code CLI' };
// Same threshold the control plane's sweeper uses to call a device offline.
const PERSONAL_EXECUTOR_OFFLINE_MS = 45_000;

function personalExecutorStatus(device) {
  if (device.state === 'pending') return ['待配对', 'neutral'];
  if (device.state !== 'active') return ['已撤销', 'neutral'];
  const seen = Date.parse(device.last_seen_at || '');
  return Number.isFinite(seen) && Date.now() - seen < PERSONAL_EXECUTOR_OFFLINE_MS ? ['在线', 'success'] : ['离线', 'warning'];
}

function personalExecutorPairingCommand(origin, token, harness) {
  return `node launchpad-personal-executor.mjs pair \\\n  --server ${origin} \\\n  --token ${token} \\\n  --harness ${harness}`;
}

async function renderPersonalExecutorsPage(panel, current) {
  panel.replaceChildren(consoleState('正在载入个人本机执行器…', '读取执行器设备与当前偏好。', { tone: 'loading' }));
  let data;
  try { data = await api('/api/personal-assistant'); }
  catch (err) {
    if (current()) panel.replaceChildren(consoleState('无法载入个人本机执行器', readErrorText(err), { tone: 'error', retry: () => renderPersonalExecutorsPage(panel, current) }));
    return;
  }
  if (!current()) return;
  // Pairing codes and pending devices are re-created on demand; a code left on screen from an earlier paint is gone.
  let pairing = null, actionError = '', savedNotice = '', busy = false;
  const preference = data.preference || { mode: 'platform_pi', executor_id: null, revision: 1 };
  const devices = (data.devices || []).filter(d => d.state !== 'revoked');

  const paint = () => {
    if (!current()) return;
    panel.replaceChildren();
    const head = card('个人本机执行器', 'h1');
    head.classList.add('identity-overview');
    // The description carries the no-silent-fallback rule, so it has to stay whole on a phone: shell.css clamps identity
    // notes to four lines below 768px (#561) and this page opts out through .personal-executor-intro.
    const intro = note('把 Web 控制台管理助手的回合交给你自己电脑上已安装并登录的 Codex / Claude Code CLI 执行。只影响 Web 控制台的对话；飞书私聊、定时任务和事件订阅仍由平台助手处理。执行器离线时消息会明确失败，不会悄悄回退到平台模型。');
    intro.classList.add('personal-executor-intro');
    head.append(intro);
    panel.append(head);

    const modeCard = card('执行方式', 'h2');
    const form = element('form', '', 'personal-executor-form');
    const platformInput = element('input'); platformInput.type = 'radio'; platformInput.name = 'personal-assistant-mode'; platformInput.id = 'personal-mode-platform'; platformInput.checked = preference.mode !== 'personal_executor';
    const platformLabel = element('label'); platformLabel.htmlFor = 'personal-mode-platform';
    platformLabel.append(platformInput, element('strong', '平台助手'), note('回合在平台侧运行（飞书等渠道也使用它）。'));
    const personalInput = element('input'); personalInput.type = 'radio'; personalInput.name = 'personal-assistant-mode'; personalInput.id = 'personal-mode-personal'; personalInput.checked = preference.mode === 'personal_executor';
    const personalLabel = element('label'); personalLabel.htmlFor = 'personal-mode-personal';
    personalLabel.append(personalInput, element('strong', '个人本机执行器'), note('回合排队给下方选中的设备，由它在本机执行并流式回复。'));
    const deviceSelect = element('select');
    // Only an active device can take a turn: pending devices are waiting for their pairing code and revoked ones are
    // filtered out of the list entirely, so the routing choice never offers a device that cannot answer.
    const activeDevices = devices.filter(d => d.state === 'active');
    for (const device of activeDevices) {
      const option = element('option', `${device.label} · ${PERSONAL_EXECUTOR_HARNESS_NAMES[device.harness] || device.harness} · ${personalExecutorStatus(device)[0]}`);
      option.value = device.id;
      option.selected = preference.executor_id === device.id;
      deviceSelect.append(option);
    }
    const save = button('保存偏好', async () => {
      if (busy) return;
      busy = true; actionError = ''; savedNotice = ''; paint();
      try {
        const result = await api('/api/personal-assistant/preference', 'PUT', {
          mode: personalInput.checked ? 'personal_executor' : 'platform_pi',
          executor_id: personalInput.checked ? deviceSelect.value : null,
          revision: preference.revision,
        });
        preference.mode = result.preference.mode; preference.executor_id = result.preference.executor_id; preference.revision = result.preference.revision;
        savedNotice = '偏好已保存，Web 控制台的新消息将按此路由。';
      } catch (err) { actionError = readErrorText(err); }
      finally { busy = false; paint(); }
    }, 'btn-primary');
    // The choice reacts before it is saved: the device list opens with the mode, and a personal preference with no
    // device to run it can never be saved — the platform would then answer every message itself, which is exactly
    // what this page promises it will not do (#56 review).
    const syncMode = () => {
      const personal = personalInput.checked;
      deviceSelect.disabled = !personal || !activeDevices.length;
      save.disabled = busy || (personal && !activeDevices.length);
    };
    platformInput.addEventListener('change', syncMode);
    personalInput.addEventListener('change', syncMode);
    syncMode();
    const deviceRow = element('div', '', 'personal-executor-device-row');
    deviceRow.append(element('span', '执行设备'), deviceSelect);
    form.append(platformLabel, personalLabel, activeDevices.length ? deviceRow : note('还没有可用的已配对设备：先在下方新增并完成配对。'), save);
    if (savedNotice) form.append(element('p', savedNotice, 'muted'));
    if (actionError) form.append(element('p', actionError, 'view-error'));
    modeCard.append(form);
    panel.append(modeCard);

    const devicesCard = card('我的设备', 'h2');
    // The harness is chosen, not guessed: the row, the pairing command and the turn payload all carry what the user
    // picked here, corrected at pairing time by what the companion actually runs.
    const harnessSelect = element('select');
    harnessSelect.setAttribute('aria-label', '新增设备的本机 CLI');
    for (const [value, name] of Object.entries(PERSONAL_EXECUTOR_HARNESS_NAMES)) {
      const option = element('option', name);
      option.value = value;
      harnessSelect.append(option);
    }
    const add = button('＋ 新增设备', async () => {
      if (busy) return;
      busy = true; actionError = ''; paint();
      try {
        const harness = harnessSelect.value;
        const created = await api('/api/personal-assistant/devices', 'POST', { label: `我的${PERSONAL_EXECUTOR_HARNESS_NAMES[harness]}`, harness });
        devices.push(created.device);
        pairing = { token: created.pairing_token, harness: created.device.harness, expires_at: created.pairing_expires_at };
      } catch (err) { actionError = readErrorText(err); }
      finally { busy = false; paint(); }
    });
    devicesCard.append(harnessSelect, add);
    if (!devices.length) devicesCard.append(note('尚未配对任何设备。'));
    for (const device of devices) {
      const [statusText, tone] = personalExecutorStatus(device);
      const row = element('div', '', 'personal-executor-row');
      const info = element('div', '', 'personal-executor-row-info');
      info.append(element('p', `${device.label} · ${PERSONAL_EXECUTOR_HARNESS_NAMES[device.harness] || device.harness}`), badge(statusText, tone));
      if (device.cli_version) info.append(note(`CLI 版本：${device.cli_version}`));
      info.append(note(`最近在线：${typeof identityTime === 'function' ? identityTime(device.last_seen_at) : (device.last_seen_at || '从未')}`));
      // A pending device can be cancelled exactly like an active one is revoked: an unpaired row must not linger
      // until its code expires.
      const remove = button(device.state === 'pending' ? '取消' : '撤销', async () => {
        if (busy) return;
        const verb = device.state === 'pending' ? '取消' : '撤销';
        if (!confirm(`${verb}设备「${device.label}」？${device.state === 'pending' ? '未使用的配对码会立即作废。' : '它的回合会立即结束并标记为不可用。'}`)) return;
        busy = true; actionError = ''; paint();
        try {
          const revoked = await api('/api/personal-assistant/devices/' + encodeURIComponent(device.id), 'DELETE', { confirm: true });
          const index = devices.indexOf(device); if (index >= 0) devices.splice(index, 1);
          // The server reset a preference that pointed at this device (its revision moved with it): the page keeps
          // the server's answer, not a local guess, so a reload shows what routing really is.
          if (revoked.preference) { preference.mode = revoked.preference.mode; preference.executor_id = revoked.preference.executor_id; preference.revision = revoked.preference.revision; }
        } catch (err) { actionError = readErrorText(err); }
        finally { busy = false; paint(); }
      }, 'btn-secondary');
      info.append(remove);
      row.append(info);
      devicesCard.append(row);
    }
    if (pairing) {
      const box = card('配对码（仅显示一次）', 'h3');
      const expires = new Date(pairing.expires_at || Date.now() + 10 * 60_000);
      box.append(note(`在运行本机 CLI 的电脑上执行以下命令完成配对，${Math.max(0, Math.round((expires.getTime() - Date.now()) / 60_000))} 分钟内有效：`));
      box.append(agentTokenCodeBox('配对命令', personalExecutorPairingCommand(location.origin, pairing.token, pairing.harness), '复制命令'));
      box.append(note('配对成功后，运行 `node launchpad-personal-executor.mjs run` 开始接收回合。'));
      devicesCard.append(box);
    }
    if (actionError) devicesCard.append(element('p', actionError, 'view-error'));
    panel.append(devicesCard);

    const help = card('说明', 'h2');
    help.append(advancedHelp('工作原理与边界',
      'Web 控制台发送的消息按上方偏好路由：个人模式下排队给所选设备，设备领取回合后在本机运行 CLI 并把回复流回平台；平台保留会话、消息、停止与审计。',
      '每个设备同一时间只执行一个回合；设备离线或忙时新消息会以明确的错误码失败（personal_executor_offline / executor_busy 等），不会静默改由平台模型回答。',
      'v1 回合只把当前这一条消息交给本机 CLI 作答：不带平台上下文，也不带此前的会话记录——每个问题都要自包含，追问请把需要的上文一并写进消息里；设备端不调用平台工具、不产生工具回执，文本写入会话前经过平台脱敏管线，设备本身拿不到 GitHub 写凭据或模型密钥。',
      'v1 回合不支持附件：带图片、文件或语音的消息不会被排给设备，而是以明确的错误码失败（personal_executor_attachments_unsupported），不会只把文字交给 CLI 冒充看过附件。'));
    panel.append(help);
  };
  paint();
}

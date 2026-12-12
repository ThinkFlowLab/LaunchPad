// Shared SSH remote host helpers (#1379, #1412, #1434, #1443), reused by the project「机器配置」card and
// global settings「SSH 远程主机」(#/settings/ssh-targets, loaded afterwards via static/settings.js).

const sshErrorHints = {
  ssh_alias_in_use: '别名已被占用（ssh_alias_in_use），请更换其他别名。',
  ssh_target_in_use: '该主机正被其他主机依赖（ssh_target_in_use），请先修改或删除依赖它的主机。',
  ssh_key_reused: '每台主机须使用唯一专用密钥（OpenSSH 代理按公钥区分目标权限与审计），该私钥对应的公钥已登记到其他主机；请为本主机换用其他私钥或改用「系统自动生成专用密钥」（ssh_key_reused）。',
  ssh_credential_required: '缺少 SSH 私钥凭据：请上传或粘贴有效私钥，或切换为「系统自动生成专用密钥」（ssh_credential_required）。',
  invalid_ssh_credential: '私钥格式无效或不受支持：请提供有效的 OpenSSH、PKCS#8、RSA、ECDSA（P-256/P-384/P-521）或 Ed25519 私钥（不支持公钥、DSA 或 PuTTY .ppk）（invalid_ssh_credential）。',
  ssh_private_key_passphrase_required: '该私钥已设置口令保护，请在「私钥口令」栏输入对应口令（passphrase）后重试（ssh_private_key_passphrase_required）。',
  ssh_private_key_passphrase_invalid: '私钥口令不正确，无法解密私钥，请核对口令后重试（ssh_private_key_passphrase_invalid）。',
  ssh_credential_invalid: '已保存的 SSH 私钥凭据无效或无法解析，请重新上传私钥或重新生成系统密钥（ssh_credential_invalid）。',
  invalid_ssh_target: '主机配置格式无效：请检查主机别名（小写字母/数字/连字符/点）与连接地址（username@host:port，省略 :port 默认 22，IPv6 请用 [::1] 包裹）（invalid_ssh_target）。',
  ssh_password_not_supported: '为确保安全，仅支持 SSH 密钥认证，不支持密码登录（ssh_password_not_supported）。',
  ssh_probe_required: '请先通过连接测试并确认主机公钥指纹（ssh_probe_required）。',
  ssh_probe_invalid: '连接测试确认票据已过期或已使用，请重新点击「测试连接」并确认指纹（ssh_probe_invalid）。',
  ssh_probe_mismatch: '主机配置在测试后发生了变更，请重新点击「测试连接」并确认指纹（ssh_probe_mismatch）。',
  ssh_target_unverified: '该主机尚未通过连接测试与指纹确认，请先在系统设置点击「测试连接」完成启用（ssh_target_unverified）。',
  ssh_target_not_found: '目标 SSH 主机不存在或已删除（ssh_target_not_found）。',
  ssh_host_key_mismatch: '目标主机公钥指纹与已固化指纹不一致，疑似主机密钥变更或中间人攻击（ssh_host_key_mismatch）。',
  ssh_jump_host_key_mismatch: '跳板主机公钥指纹与已固化指纹不一致，疑似跳板机密钥变更或中间人攻击（ssh_jump_host_key_mismatch）。',
  ssh_auth_failed: '目标主机公钥认证失败：请确认提供的私钥与目标用户 ~/.ssh/authorized_keys 中的公钥匹配（系统生成模式请先写入生成的公钥；目录权限 700、文件权限 600；Windows 管理员账号须写入 %ProgramData%\\ssh\\administrators_authorized_keys）并核对 SSH 用户名（ssh_auth_failed）。',
  ssh_jump_auth_failed: '跳板主机公钥认证失败：请确认跳板机 ~/.ssh/authorized_keys 已授权对应公钥（使用自有私钥且跳板机密钥不同时，请取消「跳板机共用目标机私钥」并单独上传跳板机私钥）并核对跳板用户名（ssh_jump_auth_failed）。',
  ssh_connect_failed: '无法连接到目标主机，请检查目标地址、端口与网络可达性（ssh_connect_failed）。',
  ssh_connect_timeout: '连接目标主机超时（ssh_connect_timeout）。',
  ssh_jump_connect_failed: '无法连接到跳板主机，请检查跳板地址、端口与网络可达性（ssh_jump_connect_failed）。',
  ssh_jump_connect_timeout: '连接跳板主机超时（ssh_jump_connect_timeout）。',
  ssh_jump_forward_failed: '跳板机转发至目标主机失败，请确认跳板机允许 TCP 转发且目标可达（ssh_jump_forward_failed）。',
  ssh_relay_offline: '所选反向中转节点当前不在线，请先在目标主机执行完整运行命令启动 bot-ssh-relay 并确认上线（ssh_relay_offline）。',
  ssh_relay_not_found: '所选反向中转节点不存在或已被删除（ssh_relay_not_found）。',
  ssh_relay_revoked: '所选反向中转节点已被撤销，请重新创建中转节点（ssh_relay_revoked）。',
  ssh_relay_target_denied: '目标地址不在 bot-ssh-relay 允许转发的白名单内：请核对目标机器配置并重新生成运行命令启动中转（ssh_relay_target_denied）。',
  ssh_relay_connect_failed: '反向中转节点无法连接到目标主机端口，请确认目标 SSH 服务监听正常及内网可达（ssh_relay_connect_failed）。',
  ssh_relay_connect_timeout: '经反向中转连接目标主机超时（ssh_relay_connect_timeout）。',
  ssh_target_changed: '测试期间主机配置已变更，请刷新列表后重试（ssh_target_changed）。',
  ssh_target_denied: '当前无权测试该主机（ssh_target_denied）。',
  ssh_draft_key_expired: '预生成的 SSH 密钥草稿已过期，请点击「换一对新公钥」获取新公钥并更新目标机配置后重试（ssh_draft_key_expired）。',
  node_not_found: '所选反向中转节点不存在或已被删除（node_not_found）。',
  invalid_node_name: '请填写有效的中转名称（1–100 字符）（invalid_node_name）。',
  node_revoked: '该反向中转节点已被撤销（node_revoked）。',
};

const SSH_RELAY_PLATFORMS = [
  { platform: 'linux-amd64', shortLabel: 'Linux x86_64', label: 'Linux (x86_64 / amd64)', filename: 'bot-ssh-relay-linux-amd64' },
  { platform: 'linux-arm64', shortLabel: 'Linux ARM64', label: 'Linux (ARM64 / aarch64)', filename: 'bot-ssh-relay-linux-arm64' },
  { platform: 'darwin-amd64', shortLabel: 'macOS Intel', label: 'macOS (Intel / amd64)', filename: 'bot-ssh-relay-darwin-amd64' },
  { platform: 'darwin-arm64', shortLabel: 'macOS Apple Silicon', label: 'macOS (Apple Silicon / arm64)', filename: 'bot-ssh-relay-darwin-arm64' },
  { platform: 'windows-amd64', shortLabel: 'Windows x86_64', label: 'Windows (x86_64 / amd64)', filename: 'bot-ssh-relay-windows-amd64.exe' },
];

function sshRelayStripTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return end === value.length ? value : value.slice(0, end);
}

function sshRelayCurrentOrigin() {
  if (typeof location !== 'undefined' && typeof location.origin === 'string' && location.origin && location.origin !== 'null') {
    return sshRelayStripTrailingSlashes(location.origin);
  }
  return 'https://<your-control-plane>';
}

function sshRelayFormatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toLocaleString('zh-CN', { maximumFractionDigits: i ? 1 : 0 })} ${units[i]}`;
}

function sshRelayQuotePosix(val) {
  return "'" + String(val).replace(/'/g, "'\\''") + "'";
}

function sshRelayQuotePowerShell(val) {
  return "'" + String(val).replace(/'/g, "''") + "'";
}

function sshRelaySafeNodeSlug(nodeId) {
  const raw = typeof nodeId === 'string' ? nodeId.trim() : '';
  return raw && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(raw) ? raw : null;
}

function sshRelayDefaultStatePath(platform, nodeId = null) {
  const slug = sshRelaySafeNodeSlug(nodeId);
  if (platform === 'windows-amd64') {
    return slug ? `~\\.bot-ssh-relay\\nodes\\${slug}\\state.json` : '~\\.bot-ssh-relay\\state.json';
  }
  return slug ? `~/.bot-ssh-relay/nodes/${slug}/state.json` : '~/.bot-ssh-relay/state.json';
}

function sshRelayDefaultWindowsDir(nodeId = null) {
  const slug = sshRelaySafeNodeSlug(nodeId);
  return slug ? `$HOME\\.bot-ssh-relay\\nodes\\${slug}` : '$HOME\\.bot-ssh-relay';
}

function sshRelayDefaultWindowsBinaryPath(nodeId = null) {
  return `${sshRelayDefaultWindowsDir(nodeId)}\\bot-ssh-relay.exe`;
}

function sshRelayDefaultLogPath(platform, nodeId = null) {
  const slug = sshRelaySafeNodeSlug(nodeId);
  if (platform === 'windows-amd64') {
    return slug ? `~\\.bot-ssh-relay\\nodes\\${slug}\\relay.log` : '~\\.bot-ssh-relay\\relay.log';
  }
  return slug ? `~/.bot-ssh-relay/nodes/${slug}/relay.log` : '~/.bot-ssh-relay/relay.log';
}

function sshRelayFormatHostPort(host, port) {
  const raw = String(host || '').trim();
  const bare = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  const formattedHost = bare.includes(':') ? `[${bare}]` : bare;
  return `${formattedHost}:${Number(port)}`;
}

function sshRelayIsLoopbackHost(host) {
  const raw = String(host || '').trim().toLowerCase();
  const bare = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  return bare === '127.0.0.1' || bare === '::1' || bare === 'localhost';
}

function sshRelayIsDefaultLoopback(host, port) {
  return Number(port) === 22 && sshRelayIsLoopbackHost(host);
}

function sshRelayParseAddressParts(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || /[\s\0]/.test(trimmed)) return null;
  const at = trimmed.lastIndexOf('@');
  if (at <= 0 || at >= trimmed.length - 1) return null;
  const username = trimmed.slice(0, at);
  const hostPort = trimmed.slice(at + 1);
  let host = '';
  let port = 22;
  if (hostPort.startsWith('[')) {
    const close = hostPort.indexOf(']');
    if (close < 2) return null;
    host = hostPort.slice(1, close);
    const rest = hostPort.slice(close + 1);
    if (rest) {
      if (!rest.startsWith(':')) return null;
      const p = Number(rest.slice(1));
      if (!Number.isSafeInteger(p) || p < 1 || p > 65535) return null;
      port = p;
    }
  } else {
    const colon = hostPort.indexOf(':');
    if (colon >= 0) {
      if (hostPort.indexOf(':', colon + 1) >= 0) return null;
      host = hostPort.slice(0, colon);
      const p = Number(hostPort.slice(colon + 1));
      if (!Number.isSafeInteger(p) || p < 1 || p > 65535) return null;
      port = p;
    } else {
      host = hostPort;
    }
  }
  if (!host) return null;
  return { username, host, port };
}

function sshRelayParseCidrsInput(raw) {
  const text = String(raw || '').trim();
  if (!text) return [];
  const out = [];
  for (const part of text.split(/[\n,]+/)) {
    const trimmed = part.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function sshRelayRequiredAllowTarget(relayHost, relayPort, jumpAddress, noDefaultLoopback = false) {
  let host = String(relayHost || '').trim() || '127.0.0.1';
  let port = Number(String(relayPort || '').trim() || '22');
  const jumpVal = String(jumpAddress || '').trim();
  if (jumpVal) {
    const parsedJump = sshRelayParseAddressParts(jumpVal);
    if (parsedJump) {
      host = parsedJump.host;
      port = parsedJump.port;
    }
  }
  if (!host || /[\s\0]/.test(host) || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  if (!noDefaultLoopback && sshRelayIsDefaultLoopback(host, port)) return null;
  return sshRelayFormatHostPort(host, port);
}

function sshRelayBuildPolicyFlags(platform, options = {}) {
  const quote = platform === 'windows-amd64' ? sshRelayQuotePowerShell : sshRelayQuotePosix;
  const parts = [];

  if (options.defaultLogFile) {
    parts.push('--default-log-file');
  } else {
    // Only emit --log-file when explicitly customized; otherwise bot-ssh-relay preserves any saved
    // LogFile in state.json or automatically resolves DefaultLogPath(statePath).
    const rawLog = typeof options.logFile === 'string' ? options.logFile.trim() : '';
    if (rawLog) {
      parts.push(`--log-file ${quote(rawLog)}`);
    }
  }

  if (options.clearAllowTargets) {
    parts.push('--clear-allow-targets');
  }
  const allowTargets = Array.isArray(options.allowTargets)
    ? options.allowTargets
    : (options.allowTarget ? [options.allowTarget] : []);
  for (const target of allowTargets) {
    const trimmed = String(target || '').trim();
    if (trimmed) parts.push(`--allow-target ${quote(trimmed)}`);
  }

  const addAllowTargets = Array.isArray(options.addAllowTargets) ? options.addAllowTargets : [];
  for (const target of addAllowTargets) {
    const trimmed = String(target || '').trim();
    if (trimmed) parts.push(`--add-allow-target ${quote(trimmed)}`);
  }

  if (options.clearAllowCidrs) {
    parts.push('--clear-allow-cidrs');
  }
  const allowCidrs = Array.isArray(options.allowCidrs) ? options.allowCidrs : [];
  for (const cidr of allowCidrs) {
    const trimmed = String(cidr || '').trim();
    if (trimmed) parts.push(`--allow-cidr ${quote(trimmed)}`);
  }

  if (options.noDefaultLoopback) {
    parts.push('--no-default-loopback');
  } else if (options.explicitLoopback) {
    parts.push('--no-default-loopback=false');
  }
  return parts;
}

function sshRelayBuildExtraFlags(platform, options = {}) {
  const quote = platform === 'windows-amd64' ? sshRelayQuotePowerShell : sshRelayQuotePosix;
  const statePath = sshRelayDefaultStatePath(platform, options.nodeId);
  return [`--state ${quote(statePath)}`, ...sshRelayBuildPolicyFlags(platform, options)].join(' ');
}

function sshRelayBuildControlCommands(platform, options = {}) {
  const quote = platform === 'windows-amd64' ? sshRelayQuotePowerShell : sshRelayQuotePosix;
  const statePath = sshRelayDefaultStatePath(platform, options.nodeId);
  const cleanOrigin = sshRelayStripTrailingSlashes(String(options.origin || sshRelayCurrentOrigin() || '').trim());
  const centerPart = cleanOrigin ? ` --center ${quote(cleanOrigin)}` : '';
  const customLog = !options.defaultLogFile && typeof options.logFile === 'string' ? options.logFile.trim() : '';
  const background = options.background !== false;
  const subcmd = background ? 'start' : 'run';
  const policyParts = options.applyPolicy ? sshRelayBuildPolicyFlags(platform, options) : [];
  const policySuffix = policyParts.length ? ` ${policyParts.join(' ')}` : '';
  const logSuffix = customLog ? ` --log-file ${quote(customLog)}` : '';

  // Always pass `--center` on start/restart so stale exported BOT_CENTER_URL cannot reset state;
  // omit policy/log flags unless `applyPolicy` is explicitly set so reconnects preserve state.json.
  const bin = platform === 'windows-amd64'
    ? `& "${sshRelayDefaultWindowsBinaryPath(options.nodeId)}"`
    : '"$HOME/.bot-ssh-relay/bot-ssh-relay"';
  const stateArg = `--state ${quote(statePath)}`;
  return {
    start: `${bin} ${subcmd}${centerPart} ${stateArg}${policySuffix}`,
    status: `${bin} status ${stateArg}`,
    logs: `${bin} logs ${stateArg}${logSuffix} -n 50`,
    restart: `${bin} restart${centerPart} ${stateArg}${policySuffix}`,
    stop: `${bin} stop ${stateArg}`,
  };
}

function sshRelayBuildCommand(origin, platform, pairingToken, options = {}) {
  const tok = pairingToken && String(pairingToken).trim() ? String(pairingToken).trim() : null;
  if (!tok) return null;

  const cleanOrigin = sshRelayStripTrailingSlashes(String(origin || sshRelayCurrentOrigin()).trim());
  const downloadUrl = `${cleanOrigin}/relay/download/${platform}`;
  const checksumsUrl = `${cleanOrigin}/relay/checksums.txt`;
  const spec = SSH_RELAY_PLATFORMS.find(p => p.platform === platform);
  const filename = spec?.filename || `bot-ssh-relay-${platform}`;
  const pinnedSha = typeof options.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(options.sha256.trim())
    ? options.sha256.trim().toLowerCase()
    : null;
  const subcmd = options.background === false ? 'run' : 'start';
  const extraFlags = sshRelayBuildExtraFlags(platform, options);
  const statePath = sshRelayDefaultStatePath(platform, options.nodeId);

  if (platform === 'windows-amd64') {
    const winDir = sshRelayDefaultWindowsDir(options.nodeId);
    const hasNodeDir = Boolean(sshRelaySafeNodeSlug(options.nodeId));
    const stopLegacy = hasNodeDir
      ? ` elseif (Test-Path "$HOME\\.bot-ssh-relay\\bot-ssh-relay.exe") { try { & "$HOME\\.bot-ssh-relay\\bot-ssh-relay.exe" stop --state ${sshRelayQuotePowerShell(statePath)} | Out-Null } catch {} }`
      : '';
    const verifyExpr = pinnedSha
      ? `if ((Get-FileHash $tmp -Algorithm SHA256).Hash -ine ${sshRelayQuotePowerShell(pinnedSha)}) { Remove-Item $tmp -ErrorAction SilentlyContinue; throw 'SHA-256 mismatch' }`
      : `$h=((irm ${sshRelayQuotePowerShell(checksumsUrl)}) -split "\`n" | Where-Object { $_ -match 'bot-ssh-relay-windows-amd64\\.exe$' } | Select-Object -First 1) -replace '\\s+.*',''; if (-not $h -or (Get-FileHash $tmp -Algorithm SHA256).Hash -ine $h) { Remove-Item $tmp -ErrorAction SilentlyContinue; throw 'SHA-256 mismatch' }`;
    return `$d="${winDir}"; New-Item -ItemType Directory -Force -Path $d | Out-Null; $tmp="$d\\bot-ssh-relay.exe.tmp"; $bin="$d\\bot-ssh-relay.exe"; irm ${sshRelayQuotePowerShell(downloadUrl)} -OutFile $tmp; ${verifyExpr}; if (Test-Path $bin) { try { & $bin stop --state ${sshRelayQuotePowerShell(statePath)} | Out-Null } catch {} }${stopLegacy}; Move-Item -Force $tmp $bin; $env:BOT_NODE_PAIRING_TOKEN=${sshRelayQuotePowerShell(tok)}; try { & $bin ${subcmd} --center ${sshRelayQuotePowerShell(cleanOrigin)} ${extraFlags} } finally { Remove-Item Env:BOT_NODE_PAIRING_TOKEN -ErrorAction SilentlyContinue }`;
  }
  const verifyCmd = pinnedSha
    ? `printf '%s  %s\\n' ${sshRelayQuotePosix(pinnedSha)} "$HOME/.bot-ssh-relay/bot-ssh-relay.tmp" | (command -v sha256sum >/dev/null 2>&1 && sha256sum -c - || shasum -a 256 -c -)`
    : `SHA="$(curl -fsSL ${sshRelayQuotePosix(checksumsUrl)} | awk -v f=${sshRelayQuotePosix(filename)} '$2==f{print $1; exit}')" && [ -n "$SHA" ] && printf '%s  %s\\n' "$SHA" "$HOME/.bot-ssh-relay/bot-ssh-relay.tmp" | (command -v sha256sum >/dev/null 2>&1 && sha256sum -c - || shasum -a 256 -c -)` ;
  return `mkdir -p "$HOME/.bot-ssh-relay" && curl -fsSL ${sshRelayQuotePosix(downloadUrl)} -o "$HOME/.bot-ssh-relay/bot-ssh-relay.tmp" && ${verifyCmd} && chmod +x "$HOME/.bot-ssh-relay/bot-ssh-relay.tmp" && mv -f "$HOME/.bot-ssh-relay/bot-ssh-relay.tmp" "$HOME/.bot-ssh-relay/bot-ssh-relay" && BOT_NODE_PAIRING_TOKEN=${sshRelayQuotePosix(tok)} "$HOME/.bot-ssh-relay/bot-ssh-relay" ${subcmd} --center ${sshRelayQuotePosix(cleanOrigin)} ${extraFlags}`;
}

function sshFormatAuthorizedKey(rawKey, alias = '') {
  const trimmed = String(rawKey || '').trim();
  if (!trimmed) return '';
  const safeAlias = String(alias || '')
    .trim()
    .replace(/[^A-Za-z0-9._@-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
  const comment = safeAlias ? `launchpad-${safeAlias}` : 'launchpad';
  const parts = trimmed.split(/\s+/);
  if (parts.length >= 2 && /^[a-z0-9@.-]+$/.test(parts[0])) {
    return `${parts[0]} ${parts[1]} ${comment}`;
  }
  return `ssh-ed25519 ${trimmed} ${comment}`;
}

function sshBuildAuthorizedKeyInstallCommand(authorizedKey, targetOs = 'posix') {
  const key = String(authorizedKey || '').trim();
  if (!key) return '';
  if (targetOs === 'windows') {
    const q = sshRelayQuotePowerShell(key);
    // Check Builtin Administrators group SID (S-1-5-32-544) via `whoami /groups` so even non-elevated
    // admin shells detect Administrators membership and refuse to silently write ignored ~/.ssh/authorized_keys.
    return `$k=${q}; $inAdmin=(whoami /groups) -match 'S-1-5-32-544'; if ($inAdmin) { $isElev=([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); if (-not $isElev) { throw '当前账号属于 Windows Administrators 组，OpenSSH 会忽略 ~/.ssh/authorized_keys；请右键「以管理员身份运行」PowerShell 后重试以写入 %ProgramData%\\ssh\\administrators_authorized_keys' }; $f="$env:ProgramData\\ssh\\administrators_authorized_keys" } else { $f="$HOME\\.ssh\\authorized_keys" }; New-Item -ItemType Directory -Force -Path (Split-Path $f) | Out-Null; if (-not (Test-Path $f) -or -not ((Get-Content $f -ErrorAction SilentlyContinue) -contains $k)) { Add-Content -Path $f -Value $k }; if ($inAdmin) { icacls $f /inheritance:r /grant "Administrators:F" /grant "SYSTEM:F" | Out-Null }`;
  }
  const q = sshRelayQuotePosix(key);
  return `mkdir -p ~/.ssh && chmod 700 ~/.ssh && (grep -qxF ${q} ~/.ssh/authorized_keys 2>/dev/null || printf '%s\\n' ${q} >> ~/.ssh/authorized_keys) && chmod 600 ~/.ssh/authorized_keys`;
}

function sshRelayBuildCombinedCommand(platform, relayCmd, authorizedKey) {
  const cmd = String(relayCmd || '').trim();
  const key = String(authorizedKey || '').trim();
  if (!cmd || !key) return cmd;
  const isWin = platform === 'windows-amd64';
  const keyCmd = sshBuildAuthorizedKeyInstallCommand(key, isWin ? 'windows' : 'posix');
  if (!keyCmd) return cmd;
  return isWin ? `${keyCmd}; ${cmd}` : `${keyCmd} && ${cmd}`;
}

function sshExtractRelayPolicy(node) {
  const m = node && typeof node.metrics === 'object' && node.metrics ? node.metrics : null;
  if (!m) return null;
  const hasFields = Array.isArray(m.relay_allow_targets)
    || Array.isArray(m.relay_allow_cidrs)
    || typeof m.relay_no_default_loopback === 'boolean'
    || typeof m.relay_log_file === 'string';
  if (!hasFields) return null;
  const allowTargets = Array.isArray(m.relay_allow_targets)
    ? m.relay_allow_targets.map(s => String(s || '').trim()).filter(Boolean)
    : [];
  const allowCidrs = Array.isArray(m.relay_allow_cidrs)
    ? m.relay_allow_cidrs.map(s => String(s || '').trim()).filter(Boolean)
    : [];
  const noDefaultLoopback = Boolean(m.relay_no_default_loopback);
  const logFile = typeof m.relay_log_file === 'string' ? m.relay_log_file.trim() : '';
  const isDefaultLog = !logFile || /[/\\]\.bot-ssh-relay[/\\](?:nodes[/\\][^/\\]+[/\\])?relay\.log$/i.test(logFile);
  return { allowTargets, allowCidrs, noDefaultLoopback, logFile, isDefaultLog };
}

function sshFormatRelayPolicySummary(saved) {
  if (!saved) return '';
  const parts = [];
  parts.push(saved.allowTargets.length ? `目标 ${saved.allowTargets.join('、')}` : '无额外目标');
  if (saved.allowCidrs.length) parts.push(`网段 ${saved.allowCidrs.join('、')}`);
  parts.push(saved.noDefaultLoopback ? '已关闭本机 22' : '允许本机 22');
  parts.push(saved.isDefaultLog ? '默认日志路径' : `日志 ${saved.logFile}`);
  return parts.join(' · ');
}

function sshConfirmDeleteRelayNode(node) {
  const targets = Array.isArray(node?.ssh_targets) ? node.ssh_targets : [];
  const body = [`中转节点 ID：${node?.id || ''}`];
  if (targets.length) {
    body.push(`注意：当前有 ${targets.length} 台 SSH 主机使用此中转，删除后会立即断开该中转与所有活跃隧道，这些主机将无法继续通过此中转连接：`);
    body.push(targets.map(t => `${t.alias}（${t.owner_project ? (t.owner_project_name || t.owner_project) : '全局主机'}）`));
  } else {
    body.push('当前没有 SSH 主机关联此中转。删除后会立即断开该中转连接并从列表中移除，此操作不可逆。');
  }
  return askConfirm({
    title: `删除反向中转「${node?.name || node?.id || ''}」？`,
    body,
    action: '删除中转',
    danger: true,
  });
}

function sshPublicKeyBlock(initialOptions = {}) {
  const root = element('div', '', 'ssh-pubkey-card');
  root.dataset.testid = initialOptions.cardTestId || 'ssh-pubkey-card';

  let state = {
    title: initialOptions.title || '系统生成的 SSH 公钥（无需手动提供私钥）',
    authorizedKey: initialOptions.authorizedKey || '',
    emptyText: initialOptions.emptyText || '（旧密码记录尚未生成密钥，请先保存以升级为系统生成密钥）',
    loading: Boolean(initialOptions.loading),
    error: initialOptions.error || '',
    username: initialOptions.username || '',
    hasJump: Boolean(initialOptions.hasJump),
    jumpAddress: initialOptions.jumpAddress || '',
    targetOs: initialOptions.defaultOs === 'windows' ? 'windows' : 'posix',
    userPickedOs: false,
    regenerateLabel: initialOptions.regenerateLabel || '',
    regenerateDanger: Boolean(initialOptions.regenerateDanger),
    regenerateTestId: initialOptions.regenerateTestId || '',
    onRegenerate: typeof initialOptions.onRegenerate === 'function' ? initialOptions.onRegenerate : null,
    onRetry: typeof initialOptions.onRetry === 'function' ? initialOptions.onRetry : null,
    steps: Array.isArray(initialOptions.steps) ? initialOptions.steps : null,
  };

  const head = element('div', '', 'ssh-pubkey-head');
  const titleEl = element('strong', state.title);
  head.append(titleEl);

  let regenBtn = null;
  if (state.onRegenerate && state.regenerateLabel) {
    regenBtn = button(
      state.regenerateLabel,
      () => state.onRegenerate(),
      state.regenerateDanger ? 'quiet destructive ssh-mini-btn' : 'quiet ssh-mini-btn',
    );
    if (state.regenerateTestId) regenBtn.dataset.testid = state.regenerateTestId;
    head.append(regenBtn);
  }

  const pubPre = element('pre', '', 'code ssh-pubkey-pre');
  pubPre.dataset.testid = initialOptions.pubKeyTestId || 'ssh-public-key-text';

  const errorRow = element('div', '', 'ssh-pubkey-error-row');
  const errorText = element('p', '', 'ssh-target-status view-error');
  errorText.setAttribute('role', 'alert');
  let retryBtn = null;
  if (state.onRetry) {
    retryBtn = button('重试生成公钥', () => state.onRetry(), 'btn-secondary ssh-mini-btn');
    retryBtn.dataset.testid = 'ssh-retry-draft-key';
    errorRow.append(errorText, retryBtn);
  } else {
    errorRow.append(errorText);
  }

  const osSwitch = element('div', '', 'ssh-mode-switch');
  osSwitch.setAttribute('role', 'group');
  osSwitch.setAttribute('aria-label', '选择目标主机系统以生成公钥配置命令');
  const posixBtn = button('Linux / macOS 一键配置命令', () => {
    state.userPickedOs = true;
    if (state.targetOs !== 'posix') {
      state.targetOs = 'posix';
      render();
    }
  }, 'btn-secondary ssh-mode-btn is-active');
  posixBtn.dataset.sshPubOs = 'posix';
  const winBtn = button('Windows OpenSSH 一键配置命令', () => {
    state.userPickedOs = true;
    if (state.targetOs !== 'windows') {
      state.targetOs = 'windows';
      render();
    }
  }, 'quiet ssh-mode-btn');
  winBtn.dataset.sshPubOs = 'windows';
  osSwitch.append(posixBtn, winBtn);

  const installCmdPre = element('pre', '', 'code compute-node-command');
  installCmdPre.dataset.testid = 'ssh-authorized-keys-cmd';
  const osNote = element('p', '', 'muted ssh-target-meta');
  const jumpNote = element('p', '', 'muted ssh-target-meta ssh-pubkey-jump-note');
  jumpNote.dataset.testid = 'ssh-pubkey-jump-note';

  const copyStatus = element('p', '', 'ssh-target-status muted');
  copyStatus.setAttribute('role', 'status');

  const copyPubBtn = button('复制公钥', () => sshCopyText(state.authorizedKey, copyStatus, '已复制系统生成的 SSH 公钥。'), 'btn-secondary');
  copyPubBtn.dataset.testid = 'ssh-copy-public-key';
  const copyInstallBtn = button('复制公钥配置命令', () => sshCopyText(installCmdPre.textContent || '', copyStatus, '已复制目标机公钥配置命令，使用目标用户登录机器粘贴执行即可。'), 'btn-secondary');
  copyInstallBtn.dataset.testid = 'ssh-copy-auth-cmd';

  const pubActions = element('div', '', 'actions');
  pubActions.append(copyPubBtn, copyInstallBtn);

  const stepsList = element('ol', '', 'ssh-guide-steps');
  let lastStepsKey = '';

  const render = () => {
    titleEl.textContent = state.title;
    if (regenBtn) regenBtn.disabled = state.loading;

    const hasKey = Boolean(state.authorizedKey);
    if (state.loading) {
      pubPre.textContent = '正在由控制面生成专用 Ed25519 SSH 公钥…';
    } else if (hasKey) {
      pubPre.textContent = state.authorizedKey;
    } else {
      pubPre.textContent = state.emptyText;
    }

    errorRow.hidden = !state.error;
    if (state.error) errorText.textContent = state.error;

    posixBtn.setAttribute('aria-pressed', state.targetOs === 'posix' ? 'true' : 'false');
    winBtn.setAttribute('aria-pressed', state.targetOs === 'windows' ? 'true' : 'false');
    posixBtn.className = state.targetOs === 'posix' ? 'btn-secondary ssh-mode-btn is-active' : 'quiet ssh-mode-btn';
    winBtn.className = state.targetOs === 'windows' ? 'btn-secondary ssh-mode-btn is-active' : 'quiet ssh-mode-btn';

    osSwitch.hidden = !hasKey;
    installCmdPre.hidden = !hasKey;
    installCmdPre.textContent = hasKey ? sshBuildAuthorizedKeyInstallCommand(state.authorizedKey, state.targetOs) : '';
    copyPubBtn.disabled = !hasKey || state.loading;
    copyInstallBtn.disabled = !hasKey || state.loading;

    const userLabel = state.username ? `目标用户（${state.username}）` : '目标登录用户';
    osNote.textContent = !hasKey
      ? '控制面仅保存加密私钥（绝不进入容器或浏览器），无需手动上传私钥。'
      : (state.targetOs === 'windows'
        ? `请以${userLabel}在目标主机 PowerShell 执行；命令会通过 whoami /groups 检查 Windows Administrators 组成员身份（即使非提权终端也能识别并提示「以管理员身份运行」写入 %ProgramData%\\ssh\\administrators_authorized_keys 及修正 ACL），普通用户直接写入 ~/.ssh/authorized_keys。`
        : `请以${userLabel}在目标主机终端执行，命令会自动创建 ~/.ssh、去重写入公钥并设置 700/600 权限（目标机 sshd 须开启 PubkeyAuthentication yes）。`);

    jumpNote.hidden = !state.hasJump;
    if (state.hasJump) {
      jumpNote.textContent = state.jumpAddress
        ? `已启用跳板机（${state.jumpAddress}）：请将上方同一份公钥同时添加到跳板机与目标机的 authorized_keys。`
        : '已启用跳板机：请将上方同一份公钥同时添加到跳板机与目标机的 authorized_keys。';
    }

    if (Array.isArray(state.steps) && state.steps.length) {
      stepsList.hidden = false;
      const key = JSON.stringify(state.steps);
      if (key !== lastStepsKey) {
        lastStepsKey = key;
        stepsList.replaceChildren(...state.steps.map(t => element('li', t)));
      }
    } else {
      stepsList.hidden = true;
    }
  };

  render();
  root.append(head, pubPre, errorRow, osSwitch, installCmdPre, osNote, jumpNote, pubActions, copyStatus, stepsList);

  return {
    root,
    focusEl: copyPubBtn,
    statusEl: copyStatus,
    setOsAuto(nextOs) {
      if (state.userPickedOs) return;
      const normalized = nextOs === 'windows' ? 'windows' : 'posix';
      if (state.targetOs !== normalized) {
        state.targetOs = normalized;
        render();
      }
    },
    update(patch = {}) {
      let changed = false;
      for (const [k, v] of Object.entries(patch)) {
        if (k === 'steps') {
          if (JSON.stringify(state.steps) !== JSON.stringify(v)) { changed = true; break; }
        } else if (state[k] !== v) {
          changed = true;
          break;
        }
      }
      if (!changed) return;
      state = { ...state, ...patch };
      render();
    },
  };
}

const SSH_MAX_PRIVATE_KEY_BYTES = 65536;
const sshPemBlockPattern = /^-----BEGIN ((?:OPENSSH |ENCRYPTED |RSA |EC )?PRIVATE KEY)-----\n((?:[A-Za-z0-9-]+:[ \t]*[^\n]+\n)*\n?[A-Za-z0-9+/=\n]+)\n-----END \1-----$/;

function sshDecodeBase64Prefix(b64, maxBytes = 96) {
  const cleaned = String(b64 || '').replace(/\s+/g, '');
  if (typeof atob === 'function') {
    const raw = atob(cleaned.slice(0, Math.ceil(maxBytes / 3) * 4));
    return raw;
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  const limit = Math.min(cleaned.length, Math.ceil(maxBytes / 3) * 4);
  for (let i = 0; i + 3 < limit; i += 4) {
    const a = alphabet.indexOf(cleaned[i]);
    const b = alphabet.indexOf(cleaned[i + 1]);
    const c = cleaned[i + 2] === '=' ? -1 : alphabet.indexOf(cleaned[i + 2]);
    const d = cleaned[i + 3] === '=' ? -1 : alphabet.indexOf(cleaned[i + 3]);
    if (a < 0 || b < 0 || (cleaned[i + 2] !== '=' && c < 0) || (cleaned[i + 3] !== '=' && d < 0)) return '';
    const bits = (a << 18) | (b << 12) | ((c < 0 ? 0 : c) << 6) | (d < 0 ? 0 : d);
    out += String.fromCharCode((bits >> 16) & 255);
    if (c >= 0) out += String.fromCharCode((bits >> 8) & 255);
    if (d >= 0) out += String.fromCharCode(bits & 255);
  }
  return out;
}

function sshDetectOpenSshEncrypted(base64Body) {
  try {
    const cleaned = String(base64Body || '').replace(/\s+/g, '');
    if (cleaned.length < 32) return false;
    const raw = sshDecodeBase64Prefix(cleaned, 96);
    if (!raw.startsWith('openssh-key-v1\0') || raw.length < 23) return false;
    const cipherLen = ((raw.charCodeAt(15) << 24) | (raw.charCodeAt(16) << 16) | (raw.charCodeAt(17) << 8) | raw.charCodeAt(18)) >>> 0;
    if (!cipherLen || cipherLen > 64 || 19 + cipherLen > raw.length) return false;
    const cipher = raw.slice(19, 19 + cipherLen);
    return cipher !== 'none';
  } catch {
    return false;
  }
}

function sshInspectPrivateKeyText(raw) {
  const value = typeof raw === 'string' ? raw : '';
  if (!value.trim()) return { state: 'empty', encrypted: false };
  if (value.includes('\0')) {
    return { state: 'error', encrypted: false, message: '检测到二进制内容（空字节），请提供文本格式的 PEM / OpenSSH 私钥文件。' };
  }
  if (value.length > SSH_MAX_PRIVATE_KEY_BYTES) {
    return { state: 'error', encrypted: false, message: '私钥内容超过 64 KiB 上限，请确认选择的是 SSH 私钥文件而非其他文件。' };
  }
  const normalized = value.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (/^(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-|-----BEGIN (?:SSH2 |RSA |EC )?PUBLIC KEY-----)/i.test(normalized)) {
    return { state: 'error', encrypted: false, message: '检测到内容为 SSH 公钥而非私钥，请选择或粘贴对应的私钥文件（如 id_ed25519、id_rsa 或 .pem，不包含 .pub）。' };
  }
  if (/^PuTTY-User-Key-File-/i.test(normalized)) {
    return { state: 'error', encrypted: false, message: '暂不支持 PuTTY (.ppk) 格式，请先通过 puttygen 或 ssh-keygen 转换为 OpenSSH / PEM 私钥后再上传。' };
  }
  const match = sshPemBlockPattern.exec(normalized);
  if (!match) {
    return { state: 'error', encrypted: false, message: '私钥格式无效：须包含完整的 -----BEGIN ... PRIVATE KEY----- 与 -----END ... PRIVATE KEY----- 块（支持 OpenSSH / PKCS#8 / RSA / ECDSA / Ed25519）。' };
  }
  const header = match[1];
  const body = match[2];
  const hasRfc1421 = /^[A-Za-z0-9-]+:/m.test(body);
  if (hasRfc1421 && header !== 'RSA PRIVATE KEY' && header !== 'EC PRIVATE KEY') {
    return { state: 'error', encrypted: false, message: '私钥格式无效，请检查是否完整粘贴了 PEM / OpenSSH 私钥内容。' };
  }
  const encrypted = header === 'ENCRYPTED PRIVATE KEY'
    || /^Proc-Type:\s*4,\s*ENCRYPTED$/mi.test(body)
    || /^DEK-Info:/mi.test(body)
    || (header === 'OPENSSH PRIVATE KEY' && sshDetectOpenSshEncrypted(body));
  const formatLabel = header === 'OPENSSH PRIVATE KEY'
    ? 'OpenSSH'
    : (header === 'RSA PRIVATE KEY' ? 'RSA PEM' : (header === 'EC PRIVATE KEY' ? 'ECDSA PEM' : 'PKCS#8 PEM'));
  return { state: 'valid', formatLabel, encrypted };
}

async function sshReadSelectedKeyFile(file) {
  if (!file) return '';
  if (typeof file.text === 'function') return file.text();
  if (typeof FileReader !== 'undefined') {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
      reader.onerror = () => reject(new Error('file_read_failed'));
      reader.readAsText(file);
    });
  }
  throw new Error('file_read_unsupported');
}

function sshCustomPrivateKeyField({
  title,
  fileInputName,
  fileTestId,
  clearTestId,
  statusTestId,
  textName,
  textTestId,
  textPlaceholder,
  passphraseName,
  passphraseTestId,
  passphraseLabel,
  rows = 5,
  onChange = null,
}) {
  const root = element('div', '', 'ssh-custom-key-field');
  const head = element('div', '', 'ssh-custom-key-field-head');
  const titleEl = element('strong', title);
  const clearBtn = button('清除已选私钥', () => {
    clear();
    if (onChange) onChange();
  }, 'quiet ssh-mini-btn');
  clearBtn.dataset.testid = clearTestId;
  clearBtn.disabled = true;
  head.append(titleEl, clearBtn);

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.name = fileInputName;
  fileInput.dataset.testid = fileTestId;
  const fileWrap = field('上传本地私钥文件（如 id_ed25519、id_rsa、.pem）', fileInput);
  const fileRow = element('div', '', 'ssh-key-file-row');
  fileRow.append(fileWrap);

  const statusEl = element('p', '', 'ssh-target-status muted');
  statusEl.dataset.testid = statusTestId;
  statusEl.setAttribute('role', 'status');

  const textEl = textarea(textName, '', {
    rows,
    spellcheck: false,
    autocomplete: 'off',
    placeholder: textPlaceholder,
  });
  textEl.className = 'ssh-key-textarea';
  textEl.dataset.testid = textTestId;
  const textWrap = field('或直接粘贴私钥内容', textEl);

  const passEl = input(passphraseName, '', {
    type: 'password',
    autocomplete: 'new-password',
    placeholder: '若私钥未设口令请留空；加密私钥请填写解密口令',
  });
  passEl.dataset.testid = passphraseTestId;
  const passWrap = field(passphraseLabel, passEl);
  const passNote = note('口令仅在提交时于控制面内存中即时解密私钥，永不保存、落盘或回显。');

  let selectedFileName = '';
  let selectedFileSize = 0;
  let fileError = '';
  let readVersion = 0;

  const updateStatus = () => {
    const hasAny = Boolean(textEl.value || passEl.value || selectedFileName || fileError);
    clearBtn.disabled = !hasAny;
    if (fileError) {
      sshTargetAnnounce(statusEl, fileError, true);
      return;
    }
    const info = sshInspectPrivateKeyText(textEl.value);
    if (info.state === 'empty') {
      sshTargetAnnounce(statusEl, '', false);
      return;
    }
    if (info.state === 'error') {
      sshTargetAnnounce(statusEl, info.message, true);
      return;
    }
    const filePrefix = selectedFileName ? `已载入文件「${selectedFileName}」（${sshRelayFormatBytes(selectedFileSize)}）· ` : '';
    const encSuffix = info.encrypted
      ? (passEl.value ? '已识别加密私钥（已填写解密口令）。' : '检测到加密私钥，请在下方填写私钥口令（passphrase）。')
      : '格式校验通过（无口令）。';
    sshTargetAnnounce(statusEl, `${filePrefix}已识别 ${info.formatLabel} 私钥 · ${encSuffix}`, false);
  };

  fileInput.addEventListener('change', async () => {
    const picked = fileInput.files?.[0] || null;
    if (!picked) return;
    const version = ++readVersion;
    selectedFileName = picked.name || '私钥文件';
    selectedFileSize = Number(picked.size) || 0;
    fileError = '';
    if (selectedFileSize === 0) {
      textEl.value = '';
      fileError = `文件「${selectedFileName}」为空，请选择有效的 SSH 私钥文件。`;
      updateStatus();
      if (onChange) onChange();
      return;
    }
    if (selectedFileSize > SSH_MAX_PRIVATE_KEY_BYTES) {
      textEl.value = '';
      fileError = `文件「${selectedFileName}」超过 64 KiB（${sshRelayFormatBytes(selectedFileSize)}），请确认选择的是 SSH 私钥文件。`;
      updateStatus();
      if (onChange) onChange();
      return;
    }
    try {
      const content = await sshReadSelectedKeyFile(picked);
      if (version !== readVersion) return;
      if (content.includes('\0')) {
        textEl.value = '';
        fileError = `文件「${selectedFileName}」包含二进制内容，不是文本格式的 PEM / OpenSSH 私钥。`;
      } else {
        textEl.value = content;
        fileError = '';
      }
    } catch {
      if (version !== readVersion) return;
      textEl.value = '';
      fileError = `读取文件「${selectedFileName}」失败，请重试或直接粘贴私钥文本。`;
    }
    updateStatus();
    if (onChange) onChange();
  });

  textEl.addEventListener('input', () => {
    selectedFileName = '';
    selectedFileSize = 0;
    fileError = '';
    fileInput.value = '';
    updateStatus();
    if (onChange) onChange();
  });
  passEl.addEventListener('input', () => {
    updateStatus();
    if (onChange) onChange();
  });

  const clear = () => {
    readVersion++;
    selectedFileName = '';
    selectedFileSize = 0;
    fileError = '';
    fileInput.value = '';
    textEl.value = '';
    passEl.value = '';
    updateStatus();
  };

  const validate = (required, labelName) => {
    if (fileError) return { ok: false, message: fileError, focusEl: fileInput };
    const raw = textEl.value;
    const info = sshInspectPrivateKeyText(raw);
    if (info.state === 'empty') {
      if (!required) return { ok: true, privateKey: '', passphrase: '' };
      return { ok: false, message: `请上传私钥文件或粘贴${labelName}内容。`, focusEl: textEl };
    }
    if (info.state === 'error') {
      return { ok: false, message: `${labelName}：${info.message}`, focusEl: textEl };
    }
    if (info.encrypted && !passEl.value) {
      return { ok: false, message: `检测到${labelName}已加密保护，请填写对应的私钥口令（passphrase）后再试。`, focusEl: passEl };
    }
    return { ok: true, privateKey: raw, passphrase: passEl.value };
  };

  root.append(head, fileRow, statusEl, textWrap, passWrap, passNote);
  return {
    root,
    fileInput,
    textEl,
    passEl,
    clear,
    validate,
    focusKey: () => textEl.focus(),
    focusPassphrase: () => passEl.focus(),
  };
}

function sshRelayStatusBadgeInfo(status, connected) {
  if (connected || status === 'online') return ['中转在线', 'success'];
  if (status === 'pending' || status === 'pending_pair') return ['待连接', 'warning'];
  if (status === 'revoked') return ['已撤销', 'danger'];
  if (status === 'missing') return ['节点缺失', 'danger'];
  return ['中转离线', 'danger'];
}

async function sshCopyText(text, statusEl, successMessage) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    sshTargetAnnounce(statusEl, successMessage, false);
  } catch {
    sshTargetAnnounce(statusEl, '浏览器未授予剪贴板权限，请手动全选下方内容复制。', true);
  }
}

function sshRelayManagementCommandsBlock(platform, options = {}) {
  const wrap = element('div', '', 'ssh-relay-manage-box');
  wrap.dataset.testid = 'ssh-relay-manage-commands';
  const statusEl = element('p', '', 'ssh-target-status muted');
  statusEl.setAttribute('role', 'status');
  const title = element('p', '常用后台管理命令（支持随时查看状态、日志、重启或停止）：', 'muted ssh-relay-command-label');
  const list = element('div', '', 'ssh-relay-manage-grid');

  const items = [
    { key: 'status', label: '查看状态', testid: 'ssh-relay-cmd-status' },
    { key: 'logs', label: '查看日志', testid: 'ssh-relay-cmd-logs' },
    { key: 'restart', label: '重启中转', testid: 'ssh-relay-cmd-restart' },
    { key: 'stop', label: '停止中转', testid: 'ssh-relay-cmd-stop' },
  ];

  const rows = items.map(item => {
    const row = element('div', '', 'ssh-relay-manage-row');
    const head = element('div', '', 'ssh-relay-manage-row-head');
    const labelEl = element('strong', item.label);
    const codeEl = element('code', '', 'ssh-relay-manage-code');
    codeEl.dataset.testid = item.testid;
    const copyBtn = button(`复制${item.label}`, () => sshCopyText(codeEl.textContent || '', statusEl, `已复制「${item.label}」命令。`), 'quiet ssh-mini-btn');
    copyBtn.dataset.testid = `${item.testid}-copy`;
    head.append(labelEl, copyBtn);
    row.append(head, codeEl);
    list.append(row);
    return { key: item.key, codeEl };
  });

  const update = (nextPlatform, nextOpts = {}) => {
    const cmds = sshRelayBuildControlCommands(nextPlatform, nextOpts);
    for (const r of rows) {
      r.codeEl.textContent = cmds[r.key] || '';
    }
  };
  update(platform, options);

  wrap.append(title, list, statusEl);
  return { root: wrap, update };
}

function sshRelayDownloadSection(initialOptions = {}) {
  const root = element('div', '', 'ssh-relay-download-box');
  root.dataset.testid = 'ssh-relay-download-panel';

  let state = {
    catalog: initialOptions.catalog || null,
    origin: initialOptions.origin || sshRelayCurrentOrigin(),
    pairingToken: initialOptions.pairingToken || null,
    selectedPlatform: initialOptions.defaultPlatform || 'linux-amd64',
    hasNode: Boolean(initialOptions.hasNode),
    nodeId: initialOptions.nodeId || null,
    nodeOnline: Boolean(initialOptions.nodeOnline),
    nodeStatus: initialOptions.nodeStatus || null,
    background: initialOptions.background !== false,
    logFile: initialOptions.logFile || '',
    defaultLogFile: Boolean(initialOptions.defaultLogFile),
    allowTarget: initialOptions.allowTarget || null,
    allowTargets: Array.isArray(initialOptions.allowTargets) ? initialOptions.allowTargets : null,
    addAllowTargets: Array.isArray(initialOptions.addAllowTargets) ? initialOptions.addAllowTargets : [],
    clearAllowTargets: Boolean(initialOptions.clearAllowTargets),
    allowCidrs: Array.isArray(initialOptions.allowCidrs) ? initialOptions.allowCidrs : [],
    clearAllowCidrs: Boolean(initialOptions.clearAllowCidrs),
    noDefaultLoopback: Boolean(initialOptions.noDefaultLoopback),
    explicitLoopback: Boolean(initialOptions.explicitLoopback),
    applyPolicy: Boolean(initialOptions.applyPolicy),
    showPlatformBar: initialOptions.showPlatformBar !== false,
    canIncludePubkey: Boolean(initialOptions.canIncludePubkey),
    includePubkey: Boolean(initialOptions.includePubkey),
    authorizedKey: initialOptions.authorizedKey || '',
    onIncludePubkeyChange: typeof initialOptions.onIncludePubkeyChange === 'function' ? initialOptions.onIncludePubkeyChange : null,
    onPlatformChange: typeof initialOptions.onPlatformChange === 'function' ? initialOptions.onPlatformChange : null,
    onIssueToken: typeof initialOptions.onIssueToken === 'function' ? initialOptions.onIssueToken : null,
  };

  const head = element('div', '', 'ssh-relay-download-head');
  const titleEl = element('strong', '完整运行命令与客户端二进制');
  const checksumLink = element('a', '下载 checksums.txt', 'ssh-inline-link');
  checksumLink.href = '/relay/checksums.txt';
  checksumLink.download = 'checksums.txt';
  checksumLink.dataset.testid = 'ssh-relay-checksums-link';
  head.append(titleEl, checksumLink);

  const platformBar = element('div', '', 'ssh-relay-platforms');
  platformBar.setAttribute('role', 'group');
  platformBar.setAttribute('aria-label', '选择目标主机平台');

  const platformButtons = SSH_RELAY_PLATFORMS.map(spec => {
    const btn = button(spec.shortLabel, () => {
      if (state.selectedPlatform === spec.platform) return;
      state.selectedPlatform = spec.platform;
      sshTargetAnnounce(copyStatus, '', false);
      render();
      if (state.onPlatformChange) state.onPlatformChange(spec.platform);
    }, 'quiet ssh-platform-btn');
    btn.dataset.relayPlatform = spec.platform;
    platformBar.append(btn);
    return { spec, btn };
  });

  const metaBox = element('div', '', 'ssh-relay-binary-meta');
  let lastMetaKey = null;
  let lastGateKey = null;

  const cmdWrap = element('div', '', 'ssh-relay-command-wrap');
  const includePubkeyWrap = checkbox(
    'relay_include_pubkey',
    state.includePubkey,
    '一条命令同时写入当前用户 SSH 公钥并启动中转（终端用户与上方 SSH 登录用户名一致时勾选）',
  );
  const includePubkeyCheckbox = includePubkeyWrap.querySelector('input');
  includePubkeyCheckbox.dataset.testid = 'ssh-relay-include-pubkey';
  includePubkeyWrap.hidden = true;
  includePubkeyCheckbox.addEventListener('change', () => {
    state.includePubkey = Boolean(includePubkeyCheckbox.checked);
    sshTargetAnnounce(copyStatus, '', false);
    render();
    if (state.onIncludePubkeyChange) state.onIncludePubkeyChange(state.includePubkey);
  });

  const cmdLabel = element('p', '', 'muted ssh-relay-command-label');
  const cmdPre = element('pre', '', 'code compute-node-command');
  cmdPre.dataset.testid = 'ssh-relay-command';

  const copyStatus = element('p', '', 'ssh-target-status muted');
  copyStatus.setAttribute('role', 'status');

  const cmdActions = element('div', '', 'actions ssh-relay-command-actions');
  const copyCmdBtn = button('复制完整运行命令', () => sshCopyText(
    cmdPre.textContent || '',
    copyStatus,
    state.pairingToken && state.canIncludePubkey && state.includePubkey && state.authorizedKey
      ? '已复制合并命令（配置公钥 + 启动中转），使用目标 SSH 用户在终端执行即可。'
      : (state.pairingToken ? '已复制完整运行命令到剪贴板，粘贴到目标主机终端执行即可。' : '已复制启动命令到剪贴板。'),
  ), 'btn-secondary');
  copyCmdBtn.dataset.testid = 'ssh-relay-copy-command';
  cmdActions.append(copyCmdBtn);

  const tokenHint = note('');
  tokenHint.className = 'muted ssh-relay-token-hint';
  cmdWrap.append(includePubkeyWrap, cmdLabel, cmdPre, cmdActions, copyStatus, tokenHint);

  const manageBlock = sshRelayManagementCommandsBlock(state.selectedPlatform, {
    nodeId: state.nodeId,
    background: state.background,
    logFile: state.logFile,
    allowTarget: state.allowTarget,
    allowCidrs: state.allowCidrs,
    noDefaultLoopback: state.noDefaultLoopback,
  });

  const cmdGate = element('div', '', 'ssh-relay-command-gate');
  cmdGate.dataset.testid = 'ssh-relay-command-gate';

  const render = () => {
    const binaries = Array.isArray(state.catalog?.binaries) ? state.catalog.binaries : [];
    const byPlatform = new Map(binaries.map(b => [b.platform, b]));
    const selectedSpec = SSH_RELAY_PLATFORMS.find(p => p.platform === state.selectedPlatform) || SSH_RELAY_PLATFORMS[0];
    const info = byPlatform.get(selectedSpec.platform) || null;
    checksumLink.hidden = !state.catalog?.available;
    platformBar.hidden = !state.showPlatformBar;

    for (const { spec, btn } of platformButtons) {
      const active = spec.platform === selectedSpec.platform;
      btn.className = active ? 'btn-secondary ssh-platform-btn is-active' : 'quiet ssh-platform-btn';
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }

    const metaKey = JSON.stringify([
      selectedSpec.platform,
      Boolean(state.catalog),
      Boolean(info?.available),
      info?.filename || null,
      info?.size ?? null,
      info?.sha256 || null,
      info?.download_url || null,
    ]);
    if (metaKey !== lastMetaKey) {
      lastMetaKey = metaKey;
      metaBox.replaceChildren();
      const downloadRow = element('div', '', 'ssh-relay-download-row');
      const fileTitle = element('div', '', 'ssh-relay-file-info');
      fileTitle.append(element('code', info?.filename || selectedSpec.filename));
      if (info?.available) {
        fileTitle.append(
          badge(sshRelayFormatBytes(info.size), 'info'),
          element('span', selectedSpec.label, 'muted'),
        );
        const dlLink = element('a', `下载 ${info.filename}`, 'button-link btn-secondary ssh-relay-download-btn');
        dlLink.href = info.download_url || `/relay/download/${selectedSpec.platform}`;
        dlLink.download = info.filename;
        dlLink.dataset.testid = 'ssh-relay-download-link';
        downloadRow.append(fileTitle, dlLink);
        metaBox.append(downloadRow);
        if (info.sha256) {
          const shaLine = element('p', '', 'muted ssh-relay-sha');
          shaLine.append('SHA-256：', element('code', info.sha256));
          metaBox.append(shaLine);
        }
      } else {
        fileTitle.append(
          badge(state.catalog ? '当前未内置' : '正在检查', state.catalog ? 'warning' : ''),
          element('span', selectedSpec.label, 'muted'),
        );
        downloadRow.append(fileTitle);
        metaBox.append(downloadRow);
        if (state.catalog) {
          metaBox.append(note('当前实例目录未检测到该平台的预编译二进制文件（正式控制面镜像会自动内置 5 平台静态二进制；本地源码运行可执行 scripts/build-relay-binaries.sh 构建，或通过 BOT_RELAY_BINARIES_DIR 指定目录）。'));
        }
      }
    }

    const cmdOpts = {
      origin: state.origin,
      sha256: info?.sha256 || null,
      nodeId: state.nodeId,
      background: state.background,
      logFile: state.logFile,
      defaultLogFile: state.defaultLogFile,
      allowTarget: state.allowTargets ? null : state.allowTarget,
      allowTargets: state.allowTargets || undefined,
      addAllowTargets: state.addAllowTargets,
      clearAllowTargets: state.clearAllowTargets,
      allowCidrs: state.allowCidrs,
      clearAllowCidrs: state.clearAllowCidrs,
      noDefaultLoopback: state.noDefaultLoopback,
      explicitLoopback: state.explicitLoopback,
      applyPolicy: state.applyPolicy,
    };
    const isWin = selectedSpec.platform === 'windows-amd64';
    const fullCmd = sshRelayBuildCommand(state.origin, selectedSpec.platform, state.pairingToken, cmdOpts);
    const controlCmds = sshRelayBuildControlCommands(selectedSpec.platform, cmdOpts);
    manageBlock.update(selectedSpec.platform, cmdOpts);

    const gateKey = JSON.stringify([Boolean(fullCmd), state.hasNode, state.nodeOnline, state.nodeStatus, state.applyPolicy, Boolean(state.onIssueToken)]);
    const showIncludePubkey = Boolean(fullCmd && state.canIncludePubkey && state.authorizedKey);
    includePubkeyWrap.hidden = !showIncludePubkey;
    includePubkeyCheckbox.checked = Boolean(state.includePubkey);
    const combinePubkey = Boolean(showIncludePubkey && state.includePubkey);
    if (fullCmd) {
      cmdWrap.hidden = false;
      manageBlock.root.hidden = false;
      cmdGate.hidden = true;
      if (gateKey !== lastGateKey) {
        lastGateKey = gateKey;
        cmdGate.replaceChildren();
      }
      if (combinePubkey) {
        cmdLabel.textContent = isWin
          ? '在 Windows PowerShell 拷贝并执行（一条命令完成：写入 SSH 公钥 + 下载校验并启动反向中转）：'
          : '在目标主机终端拷贝并执行（一条命令完成：写入 SSH 公钥 + 下载校验并启动反向中转）：';
        cmdPre.textContent = sshRelayBuildCombinedCommand(selectedSpec.platform, fullCmd, state.authorizedKey);
        copyCmdBtn.textContent = '复制合并命令（公钥 + 启动中转）';
      } else {
        cmdLabel.textContent = isWin
          ? (state.background
            ? '在 Windows PowerShell 拷贝并执行（自动下载校验并后台守护运行，写入日志文件）：'
            : '在 Windows PowerShell 拷贝并执行（自动下载校验并前台调试运行）：')
          : (state.background
            ? '在目标主机终端拷贝并执行（自动下载校验并后台守护运行，写入日志文件）：'
            : '在目标主机终端拷贝并执行（自动下载校验并前台调试运行）：');
        cmdPre.textContent = fullCmd;
        copyCmdBtn.textContent = '复制完整运行命令';
      }
      const summaryParts = [];
      if (combinePubkey) summaryParts.push('含写入当前用户 SSH 公钥');
      if (state.background) summaryParts.push('后台常驻守护并自动轮转日志');
      else summaryParts.push('前台调试运行');
      if (state.clearAllowTargets) summaryParts.push('重置历史目标白名单');
      const targetSummary = state.addAllowTargets.length ? state.addAllowTargets.join('、') : (state.allowTargets?.length ? state.allowTargets.join('、') : (state.allowTarget || ''));
      if (targetSummary) summaryParts.push(`已放行 ${targetSummary}`);
      if (state.clearAllowCidrs) summaryParts.push('已清空网段白名单');
      else if (state.allowCidrs.length) summaryParts.push(`已放行网段 ${state.allowCidrs.join('、')}`);
      if (state.noDefaultLoopback) summaryParts.push('已关闭默认本机 22 端口放行');
      else if (state.explicitLoopback) summaryParts.push('已恢复默认本机 22 端口放行');
      if (state.defaultLogFile) summaryParts.push('已恢复默认日志路径');
      tokenHint.textContent = `已按上方配置自动编入全部参数（${summaryParts.join(' · ')}），无需手动修改命令。一次性配对令牌通过环境变量 BOT_NODE_PAIRING_TOKEN 传入，首次连回控制面后立即失效并持久化 Ed25519 密钥。`;
    } else if (state.hasNode && state.nodeOnline && state.applyPolicy) {
      cmdWrap.hidden = false;
      manageBlock.root.hidden = false;
      cmdLabel.textContent = isWin
        ? '上方转发目标或运行策略已调整，在 Windows PowerShell 执行下方重启命令即可更新生效（无需重签令牌）：'
        : '上方转发目标或运行策略已调整，在目标主机终端执行下方重启命令即可更新生效（无需重签令牌）：';
      cmdPre.textContent = controlCmds.restart;
      copyCmdBtn.textContent = '复制更新策略并重启命令';
      tokenHint.textContent = '该命令会平滑停止旧进程、按上方配置更新持久化策略并重启中转，无需重新配对。';
      cmdGate.hidden = !state.onIssueToken;
      if (gateKey !== lastGateKey) {
        lastGateKey = gateKey;
        cmdGate.replaceChildren();
        if (state.onIssueToken) {
          const gateNote = element('p', '如需更换中转主机或重新下载安装客户端，可点击下方按钮重签一次性配对令牌：', 'muted');
          const issueBtn = button('重签令牌并生成完整命令', () => state.onIssueToken(), 'quiet');
          issueBtn.dataset.testid = 'ssh-relay-issue-inline';
          const gateActions = element('div', '', 'actions');
          gateActions.append(issueBtn);
          cmdGate.append(gateNote, gateActions);
        }
      }
    } else if (state.hasNode && state.nodeStatus === 'offline' && !state.nodeOnline) {
      cmdWrap.hidden = false;
      manageBlock.root.hidden = false;
      cmdLabel.textContent = state.applyPolicy
        ? (isWin
          ? '上方转发目标或运行策略已调整，在 Windows PowerShell 执行下方命令即可应用新策略并启动重连：'
          : '上方转发目标或运行策略已调整，在目标主机终端执行下方命令即可应用新策略并启动重连：')
        : (isWin
          ? '该中转已完成过配对，在 Windows PowerShell 执行下方命令即可直接启动重连：'
          : '该中转已完成过配对，在目标主机终端执行下方命令即可直接启动重连：');
      cmdPre.textContent = controlCmds.start;
      copyCmdBtn.textContent = state.applyPolicy ? '复制应用策略并启动命令' : '复制启动命令';
      tokenHint.textContent = state.applyPolicy
        ? '已配对主机直接复用本地 Ed25519 密钥，同时按上方设置更新 state.json 中的转发白名单与日志路径。'
        : '已配对主机直接复用本地持久化 Ed25519 状态文件（含已保存的转发白名单与日志路径），无需重新提供一次性配对令牌。';
      cmdGate.hidden = !state.onIssueToken;
      if (gateKey !== lastGateKey) {
        lastGateKey = gateKey;
        cmdGate.replaceChildren();
        if (state.onIssueToken) {
          const gateNote = element('p', '如果更换了机器、清理过本地状态文件或需要首次下载安装，点击下方按钮签发新令牌并生成完整一键命令：', 'muted');
          const issueBtn = button('重签令牌并生成完整命令', () => state.onIssueToken(), 'btn-secondary');
          issueBtn.dataset.testid = 'ssh-relay-issue-inline';
          const gateActions = element('div', '', 'actions');
          gateActions.append(issueBtn);
          cmdGate.append(gateNote, gateActions);
        }
      }
    } else if (state.hasNode) {
      cmdWrap.hidden = true;
      cmdPre.textContent = '';
      manageBlock.root.hidden = false;
      cmdGate.hidden = false;
      if (gateKey !== lastGateKey) {
        lastGateKey = gateKey;
        cmdGate.replaceChildren();
        const gateText = state.nodeOnline
          ? '该反向中转当前已在线，无需重复运行配对命令；可使用下方命令查看日志、重启或停止，如需更换设备可重签一次性配对令牌。'
          : '一次性配对令牌仅在签发时展示一次。请确认上方目标机器与运行设置无误后，点击下方按钮生成完整运行命令：';
        cmdGate.append(element('p', gateText, 'muted'));
        if (state.onIssueToken) {
          const issueBtn = button(
            state.nodeOnline ? '重签令牌并生成完整命令' : '生成完整运行命令',
            () => state.onIssueToken(),
            state.nodeOnline ? 'quiet' : 'btn-secondary',
          );
          issueBtn.dataset.testid = 'ssh-relay-issue-inline';
          const gateActions = element('div', '', 'actions');
          gateActions.append(issueBtn);
          cmdGate.append(gateActions);
        }
      }
    } else {
      cmdWrap.hidden = true;
      cmdPre.textContent = '';
      manageBlock.root.hidden = true;
      cmdGate.hidden = false;
      if (gateKey !== lastGateKey) {
        lastGateKey = gateKey;
        cmdGate.replaceChildren();
        const placeholderNote = element(
          'p',
          '请先在上方填写中转名称、要连接的机器和运行设置，然后点击「生成完整运行命令」，系统将自动创建中转、填入真实配对令牌并生成可直接复制执行的完整命令（含后台守护、日志文件与停止/重启管理命令）。',
          'muted',
        );
        placeholderNote.dataset.testid = 'ssh-relay-command-placeholder';
        cmdGate.append(placeholderNote);
      }
    }
  };

  render();
  if (state.showPlatformBar) root.append(head, platformBar, cmdWrap, cmdGate, manageBlock.root, metaBox);
  else root.append(head, cmdWrap, cmdGate, manageBlock.root, metaBox);

  return {
    root,
    update(patch = {}) {
      let changed = false;
      for (const [key, val] of Object.entries(patch)) {
        const cur = state[key];
        if (Array.isArray(cur) && Array.isArray(val)) {
          if (cur.length !== val.length || cur.some((item, i) => item !== val[i])) {
            changed = true;
            break;
          }
        } else if (cur !== val) {
          changed = true;
          break;
        }
      }
      if (!changed) return;
      state = { ...state, ...patch };
      render();
    },
  };
}

const sshInvalidTargetFieldHints = {
  alias: '主机别名格式无效：须以小写字母（a-z）或数字（0-9）开头，仅支持小写字母、数字、连字符（-）和点（.），长度 1–120，不能包含连续点号（..）或以点号结尾（如 board-01）（invalid_ssh_target）。',
  address: '目标地址格式无效：请使用 username@host:port（省略 :port 默认 22，IPv6 请用 [::1] 包裹，端口 1–65535）（invalid_ssh_target）。',
  jump_address: '跳板主机地址格式无效：请使用 username@host:port（省略 :port 默认 22，IPv6 请用 [::1] 包裹，端口 1–65535）（invalid_ssh_target）。',
  relay_node: '反向中转节点 ID 格式无效，请重新选择有效的反向中转节点（invalid_ssh_target）。',
  private_key_passphrase: '私钥口令格式无效（invalid_ssh_target）。',
  jump_private_key_passphrase: '跳板机私钥口令格式无效（invalid_ssh_target）。',
  jump_private_key: '未启用跳板机时不能提供跳板机私钥（invalid_ssh_target）。',
  reuse_target_key_for_jump: '跳板机共用私钥选项格式无效（invalid_ssh_target）。',
  regenerate_key: '重新生成密钥参数格式无效（invalid_ssh_target）。',
  allow_untrusted_pr: '不可信 PR 权限选项格式无效（invalid_ssh_target）。',
  target_id: '目标主机 ID 格式无效（invalid_ssh_target）。',
  draft_key_token: '预生成密钥草稿令牌格式无效，请刷新页面或重新生成公钥后重试（invalid_ssh_target）。',
};

const sshAliasPattern = /^[a-z0-9][a-z0-9.-]*$/;
const sshHostnamePattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const sshUsernamePattern = /^[a-z0-9_][a-z0-9_.@\\-]*$/i;
const sshPortPattern = /^[1-9]\d{0,4}$/;
const sshIpv4Pattern = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

function sshIsValidIpv4(host) {
  return sshIpv4Pattern.test(host);
}

function sshIsValidIpv6(host) {
  if (!host || !host.includes(':')) return false;
  const pct = host.indexOf('%');
  const addr = pct >= 0 ? host.slice(0, pct) : host;
  const zone = pct >= 0 ? host.slice(pct + 1) : '';
  if (pct >= 0 && (!zone || /[\s\0[\]]/.test(zone))) return false;
  if (!/^[0-9a-fA-F:.]+$/.test(addr)) return false;
  try {
    const u = new URL(`http://[${addr}]`);
    return u.hostname.startsWith('[') && u.hostname.endsWith(']');
  } catch {
    return false;
  }
}

function sshValidateAlias(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return { ok: false, empty: true, message: '请填写主机别名。' };
  if (value.length > 120) return { ok: false, immediate: true, message: '主机别名不能超过 120 个字符。' };
  if (/[\s\0]/.test(value)) {
    return { ok: false, immediate: true, message: '主机别名不能包含空格，仅支持小写字母（a-z）、数字（0-9）、连字符（-）和点（.），如 board-01。' };
  }
  if (value.includes('..')) {
    return { ok: false, immediate: true, message: '主机别名不能包含连续点号（..）。' };
  }
  if (/^[.-]/.test(value)) {
    return { ok: false, immediate: true, message: '主机别名须以小写字母（a-z）或数字（0-9）开头（不能以 - 或 . 开头）。' };
  }
  if (/[A-Z]/.test(value) && /_/.test(value) && /^[A-Za-z0-9._-]+$/.test(value)) {
    const candidate = value.toLowerCase().replace(/_/g, '-');
    const hint = sshAliasPattern.test(candidate) && !candidate.endsWith('.') && !candidate.includes('..') ? `（可改为 ${candidate}）` : '';
    return { ok: false, immediate: true, message: `主机别名不支持大写字母和下划线（_），仅支持小写字母（a-z）、数字（0-9）、连字符（-）和点（.）${hint}。` };
  }
  if (/[A-Z]/.test(value) && /^[A-Za-z0-9.-]+$/.test(value)) {
    const lower = value.toLowerCase();
    const hint = sshAliasPattern.test(lower) && !lower.endsWith('.') && !lower.includes('..') ? `（可改为 ${lower}）` : '';
    return { ok: false, immediate: true, message: `主机别名不能包含大写字母，仅支持小写字母（a-z）、数字（0-9）、连字符（-）和点（.）${hint}。` };
  }
  if (/_/.test(value) && /^[a-z0-9._-]+$/.test(value)) {
    const dashed = value.replace(/_/g, '-');
    const hint = sshAliasPattern.test(dashed) && !dashed.endsWith('.') && !dashed.includes('..') ? `（可改为 ${dashed}）` : '';
    return { ok: false, immediate: true, message: `主机别名不支持下划线（_），仅支持小写字母（a-z）、数字（0-9）、连字符（-）和点（.）${hint}。` };
  }
  if (!sshAliasPattern.test(value)) {
    return { ok: false, immediate: true, message: '主机别名格式无效：须以小写字母或数字开头，仅支持小写字母（a-z）、数字（0-9）、连字符（-）和点（.），不支持大写字母、下划线、空格或中文（如 board-01）。' };
  }
  if (value.endsWith('.')) {
    return { ok: false, immediate: false, message: '主机别名不能以点号（.）结尾。' };
  }
  return { ok: true, value };
}

function sshValidateUsername(raw, label = 'SSH 登录用户名') {
  const value = String(raw ?? '').trim();
  if (!value) return { ok: false, empty: true, message: `请填写${label}。` };
  if (value.length > 128) return { ok: false, immediate: true, message: `${label}不能超过 128 个字符。` };
  if (/[\s\0]/.test(value)) return { ok: false, immediate: true, message: `${label}不能包含空格或控制字符。` };
  if (!sshUsernamePattern.test(value)) {
    return { ok: false, immediate: true, message: `${label}格式无效：须以字母、数字或下划线开头，仅支持字母、数字及 _ . @ \\ -。` };
  }
  return { ok: true, value };
}

function sshValidateHost(raw, label = '目标机器地址') {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { ok: false, empty: true, message: `请填写${label}（IP 或主机名）。` };
  if (/[\s\0]/.test(trimmed)) return { ok: false, immediate: true, message: `${label}不能包含空格。` };
  const bare = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  if (!bare) return { ok: false, message: `${label}格式无效，请填写有效的 IPv4、域名或 IPv6 地址。` };
  if (bare.includes(':')) {
    if (!sshIsValidIpv6(bare)) {
      return { ok: false, message: `${label}格式无效：若含端口请填在「端口」栏；若为 IPv6 请填写有效的 IPv6 地址。` };
    }
    return { ok: true, host: bare };
  }
  if (bare.includes('[') || bare.includes(']')) {
    return { ok: false, immediate: true, message: `${label}格式无效，方括号 [ ] 仅用于包裹 IPv6 地址。` };
  }
  if (sshIsValidIpv4(bare) || (bare.length <= 253 && sshHostnamePattern.test(bare))) {
    return { ok: true, host: bare };
  }
  return { ok: false, message: `${label}格式无效：请填写有效的 IPv4（如 192.168.1.50）、域名（如 board-01.local）或 IPv6 地址。` };
}

function sshValidatePort(raw, label = 'SSH 端口') {
  const text = String(raw ?? '').trim() || '22';
  if (!sshPortPattern.test(text)) {
    return { ok: false, immediate: true, message: `${label}须为 1–65535 之间的正整数（不能含前导 0，默认 22）。` };
  }
  const port = Number(text);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    return { ok: false, immediate: true, message: `${label}须在 1–65535 之间（默认 22）。` };
  }
  return { ok: true, port };
}

function sshValidateAddress(raw, label = '目标地址') {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { ok: false, empty: true, message: `请填写${label}（username@host:port）。` };
  if (trimmed.length > 400) return { ok: false, immediate: true, message: `${label}不能超过 400 个字符。` };
  if (/[\s\0]/.test(trimmed)) {
    return { ok: false, immediate: true, message: `${label}不能包含空格，请使用 username@host:port 格式（如 ops@10.0.1.25:22）。` };
  }
  const at = trimmed.lastIndexOf('@');
  if (at < 0) {
    const candidate = trimmed.length <= 48 && /^[\w.:\[\]-]+$/.test(trimmed) && sshValidateAddress(`ubuntu@${trimmed}`, label).ok
      ? `ubuntu@${trimmed}`
      : 'ubuntu@10.0.1.25';
    return { ok: false, message: `${label}缺少用户名：请使用 username@host:port 格式（省略 :port 默认 22，如 ${candidate}）。` };
  }
  if (at === 0) {
    return { ok: false, message: `${label}缺少「@」前的登录用户名，请使用 username@host:port 格式。` };
  }
  if (at >= trimmed.length - 1) {
    return { ok: false, message: `${label}缺少「@」后的主机地址，请使用 username@host:port 格式。` };
  }
  const username = trimmed.slice(0, at);
  if (username.length > 128 || !sshUsernamePattern.test(username)) {
    return { ok: false, message: `${label}中的用户名「${username.slice(0, 32)}」格式无效：须以字母、数字或下划线开头。` };
  }
  const hostPort = trimmed.slice(at + 1);
  let host = '';
  let port = 22;
  if (hostPort.startsWith('[')) {
    const close = hostPort.indexOf(']');
    if (close < 2) {
      return { ok: false, message: `${label}中的 IPv6 地址缺少闭合括号 ]，请使用 username@[::1]:22 格式。` };
    }
    host = hostPort.slice(1, close);
    if (!sshIsValidIpv6(host)) {
      return { ok: false, message: `${label}中的 IPv6 地址格式无效，请检查 [ ] 内地址。` };
    }
    const rest = hostPort.slice(close + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) {
        return { ok: false, message: `${label}在 ] 后仅支持 :port 端口，如 ${username}@[${host}]:22。` };
      }
      const portText = rest.slice(1);
      if (!sshPortPattern.test(portText) || Number(portText) < 1 || Number(portText) > 65535) {
        return { ok: false, message: `${label}中的端口无效：须为 1–65535 之间的正整数（不能含前导 0，省略默认 22）。` };
      }
      port = Number(portText);
    }
  } else {
    if (hostPort.includes('[') || hostPort.includes(']')) {
      return { ok: false, message: `${label}中的方括号仅用于包裹 IPv6 地址，如 username@[::1]:22。` };
    }
    const parts = hostPort.split(':');
    if (parts.length > 2) {
      return { ok: false, message: `${label}包含多个冒号：若为 IPv6 请用方括号包裹，如 ${username}@[::1]:22。` };
    }
    host = parts[0];
    if (parts.length === 2) {
      const portText = parts[1];
      if (!sshPortPattern.test(portText) || Number(portText) < 1 || Number(portText) > 65535) {
        return { ok: false, message: `${label}中的端口无效：须为 1–65535 之间的正整数（不能含前导 0，省略默认 22）。` };
      }
      port = Number(portText);
    }
    if (!sshIsValidIpv4(host) && (host.length > 253 || !sshHostnamePattern.test(host))) {
      return { ok: false, message: `${label}中的主机名或 IP 格式无效：请填写有效的 IPv4、域名或 [IPv6]（如 ${username}@10.0.1.25:22）。` };
    }
  }
  return { ok: true, username, host, port };
}

function sshFieldWrap(labelText, control, { hintText = '', feedbackTestId = '' } = {}) {
  const wrap = element('div', '', 'ssh-field-group');
  const labelEl = field(labelText, control);
  const feedback = element('p', hintText, 'ssh-field-feedback muted');
  if (feedbackTestId) {
    feedback.dataset.testid = feedbackTestId;
    feedback.id = `${feedbackTestId}-msg`;
    control.setAttribute('aria-describedby', feedback.id);
  }
  feedback.hidden = !hintText;
  wrap.append(labelEl, feedback);
  return {
    wrap,
    labelEl,
    feedback,
    setError(msg) {
      if (msg) {
        control.setAttribute('aria-invalid', 'true');
        feedback.className = 'ssh-field-feedback ssh-field-error';
        feedback.setAttribute('role', 'alert');
        feedback.textContent = msg;
        feedback.hidden = false;
      } else {
        control.removeAttribute('aria-invalid');
        feedback.className = 'ssh-field-feedback muted';
        feedback.removeAttribute('role');
        feedback.textContent = hintText;
        feedback.hidden = !hintText;
      }
    },
  };
}

function sshBindLiveValidation(control, fieldWrap, validateFn) {
  let showingError = false;
  const apply = (requireNonEmpty, onlyImmediate) => {
    const res = validateFn(control.value);
    if (res.ok) {
      showingError = false;
      fieldWrap.setError('');
      return res;
    }
    if (res.empty) {
      if (requireNonEmpty) {
        showingError = true;
        fieldWrap.setError(res.message);
        return res;
      }
      showingError = false;
      fieldWrap.setError('');
      return res;
    }
    if (onlyImmediate && !res.immediate && !showingError) {
      return res;
    }
    showingError = true;
    fieldWrap.setError(res.message);
    return res;
  };
  control.addEventListener('input', () => { apply(false, true); });
  control.addEventListener('change', () => { apply(false, false); });
  control.addEventListener('blur', () => { apply(false, false); });
  return {
    validate: (requireNonEmpty = true) => apply(requireNonEmpty, false),
    clear: () => { showingError = false; fieldWrap.setError(''); },
    setExternalError: msg => { showingError = Boolean(msg); fieldWrap.setError(msg || ''); },
  };
}

function sshTargetErrorText(err) {
  const code = String(err?.code || err?.message || '');
  const fieldName = String(err?.field || '');
  if (code === 'invalid_ssh_target' && fieldName && sshInvalidTargetFieldHints[fieldName]) {
    return sshInvalidTargetFieldHints[fieldName];
  }
  if (fieldName === 'jump_private_key' || fieldName === 'jump_private_key_passphrase') {
    if (code === 'ssh_private_key_passphrase_required') {
      return '跳板机私钥已设置口令保护，请在「跳板机私钥口令」栏输入对应口令（passphrase）后重试（ssh_private_key_passphrase_required）。';
    }
    if (code === 'ssh_private_key_passphrase_invalid') {
      return '跳板机私钥口令不正确，无法解密私钥，请核对口令后重试（ssh_private_key_passphrase_invalid）。';
    }
    if (code === 'invalid_ssh_credential') {
      return '跳板机私钥格式无效或不受支持：请提供有效的 OpenSSH、PKCS#8、RSA、ECDSA（P-256/P-384/P-521）或 Ed25519 私钥（不支持公钥、DSA 或 PuTTY .ppk）（invalid_ssh_credential）。';
    }
  }
  return sshErrorHints[code] || readErrorText(err);
}

function sshTargetAnnounce(target, text, failed = false) {
  const nextClass = 'ssh-target-status ' + (failed ? 'view-error' : text ? 'view-success' : 'muted');
  const nextRole = failed ? 'alert' : 'status';
  if (target.textContent === text && target.className === nextClass && target.getAttribute('role') === nextRole) {
    return;
  }
  target.className = nextClass;
  target.setAttribute('role', nextRole);
  target.textContent = text;
}

function sshTargetAddressText(row) {
  if (typeof row?.address === 'string' && row.address) return row.address;
  if (row?.username && row?.host) {
    const h = String(row.host).includes(':') ? `[${row.host}]` : row.host;
    return `${row.username}@${h}:${row.port ?? 22}`;
  }
  return '';
}

function sshTargetStatusCell(row) {
  const wrap = element('div', '', 'ssh-status-cell');
  if (row.verified) {
    wrap.append(badge('已验证启用', 'success'));
    if (row.host_key_sha256) {
      const fp = element('p', `指纹：${String(row.host_key_sha256).slice(0, 18)}…`, 'muted ssh-target-meta');
      fp.title = String(row.host_key_sha256);
      wrap.append(fp);
    }
  } else if (row.legacy_password) {
    wrap.append(badge('已停用（旧密码）', 'danger'));
    wrap.append(element('p', '请点编辑改用系统生成密钥或自有私钥并测试', 'muted ssh-target-meta'));
  } else {
    wrap.append(badge('待测试（未启用）', 'warning'));
    wrap.append(element('p', row.key_source === 'custom' ? '请点击「测试连接」验证自有私钥并启用' : '请配置公钥后点击「测试连接」启用', 'muted ssh-target-meta'));
  }
  return wrap;
}

function sshTargetAddressCell(row) {
  const wrap = element('div', '', 'ssh-address-cell');
  wrap.append(element('code', sshTargetAddressText(row)));
  if (row.relay_node) {
    const relayRow = element('div', '', 'ssh-relay-inline-row');
    const [relayLabel, relayTone] = sshRelayStatusBadgeInfo(row.relay_node_status, row.relay_node_connected);
    relayRow.append(
      badge(relayLabel, relayTone),
      element('span', `反向中转：${row.relay_node_name || row.relay_node}`, 'muted ssh-target-meta'),
    );
    wrap.append(relayRow);
  }
  const parts = [];
  if (row.has_jump && row.jump_address) {
    parts.push(`跳板：${row.jump_address}`);
  } else if (row.has_jump) {
    parts.push('经跳板机');
  } else if (!row.relay_node) {
    parts.push('控制面隧道直连');
  }
  if (row.key_source === 'custom') parts.push('自有私钥');
  if (row.has_jump && row.has_jump_private_key) parts.push('跳板独立私钥');
  if (row.verified) parts.push('全角色可用');
  else if (row.legacy_password) parts.push('旧密码认证已停用');
  else parts.push('待测试启用');
  if (row.allow_untrusted_pr) parts.push('允许不可信 PR');
  wrap.append(element('p', parts.join(' · '), 'muted ssh-target-meta'));
  return wrap;
}

function sshTargetChannelCell(row) {
  const wrap = element('div', '', 'ssh-channel-cell');
  const channelLabel = row.has_relay
    ? (row.has_jump ? '反向中转 · 经跳板机 · 控制面隧道' : '反向中转 · 控制面隧道')
    : (row.has_jump ? '经跳板机 · 控制面隧道' : '控制面隧道');
  wrap.append(element('span', channelLabel));
  const parts = ['已隐藏真实地址与私钥'];
  if (row.verified) parts.push('全角色可用');
  else if (row.legacy_password) parts.push('旧密码认证已停用');
  else parts.push('待测试启用');
  if (row.allow_untrusted_pr) parts.push('允许不可信 PR');
  wrap.append(element('p', parts.join(' · '), 'muted ssh-target-meta'));
  return wrap;
}

/**
 * Shared live connection test + TOFU host-key fingerprint confirmation flow for any saved SSH target.
 */
async function runSshTargetTest({ basePath, row, statusEl, isLive = () => true, onVerified = null }) {
  sshTargetAnnounce(statusEl, row.relay_node ? '正在经反向中转测试 SSH 连接并核验密钥…' : '正在从控制面测试 SSH 连接并核验密钥…', false);
  const reply = await api(`${basePath}/${row.id}/test`, 'POST', {});
  if (!isLive()) return { ok: false, cancelled: true };
  if (!reply?.ok) {
    sshTargetAnnounce(statusEl, '测试失败：' + sshTargetErrorText({ code: reply?.error || 'ssh_connect_failed' }), true);
    return { ok: false, error: reply?.error };
  }

  if (reply.needs_fingerprint_confirmation && reply.probe_token) {
    const details = [];
    if (row.relay_node) {
      details.push(`反向中转节点：${row.relay_node_name ? `${row.relay_node_name}（${row.relay_node}）` : row.relay_node}`);
    }
    if (reply.jump) {
      details.push(`跳板主机：${reply.jump.address}`);
      details.push(`跳板公钥算法：${reply.jump.host_key_algorithm}`);
      details.push(`跳板公钥指纹：${reply.jump.host_key_sha256}`);
    }
    if (reply.target) {
      details.push(`目标主机：${reply.target.address}`);
      details.push(`目标公钥算法：${reply.target.host_key_algorithm}`);
      details.push(`目标公钥指纹：${reply.target.host_key_sha256}`);
    }

    const confirmed = await askConfirm({
      title: '确认 SSH 主机公钥指纹并启用',
      body: [
        '控制面连接测试与公钥认证已通过。请核对以下主机公钥指纹，确认无误后正式启用：',
        details,
        '确认后将固化上述指纹并正式启用；容器内仅可见别名，统一经控制面隧道连接，不暴露真实地址与私钥。',
      ],
      action: '确认指纹并启用',
    });
    if (!isLive()) return { ok: false, cancelled: true };
    if (!confirmed) {
      sshTargetAnnounce(statusEl, '已取消指纹确认，主机仍保持「待测试」状态，可随时重新测试。', false);
      return { ok: false, cancelled: true };
    }

    const verified = await api(`${basePath}/${row.id}/test`, 'POST', { probe_token: reply.probe_token });
    if (!isLive()) return { ok: false, cancelled: true };
    if (!verified?.ok) {
      sshTargetAnnounce(statusEl, '确认指纹失败：' + sshTargetErrorText({ code: verified?.error || 'ssh_probe_invalid' }), true);
      return { ok: false, error: verified?.error };
    }
    sshTargetAnnounce(statusEl, '指纹核验与公钥认证通过，主机已正式启用。', false);
    if (onVerified) await onVerified(verified);
    return { ok: true, verified };
  }

  sshTargetAnnounce(statusEl, '指纹核验与认证通过', false);
  if (!row.verified && onVerified) await onVerified(reply);
  return { ok: true, verified: reply };
}

function sshTargetTestButton(basePath, row, actions, isLive = () => true, onVerified = null) {
  const rowLive = () => isLive() && actions.isConnected !== false;
  const label = row.verified ? '重新测试' : '测试连接';
  const test = button(label, async () => {
    test.disabled = true;
    actions.querySelector('[data-ssh-test-status]')?.remove();
    const result = element('p', '', 'ssh-target-status muted');
    result.dataset.sshTestStatus = '1';
    result.setAttribute('role', 'status');
    actions.append(result);
    try {
      await runSshTargetTest({ basePath, row, statusEl: result, isLive: rowLive, onVerified });
    } catch (err) {
      if (rowLive()) sshTargetAnnounce(result, sshTargetErrorText(err), true);
    } finally {
      if (rowLive()) test.disabled = false;
    }
  }, row.verified ? 'quiet' : 'btn-secondary');
  if (row.legacy_password) {
    test.disabled = true;
    test.title = '旧密码配置已停用，请先点击「编辑」切换为系统生成密钥或自有私钥';
  }
  return test;
}

/**
 * Post-save / on-demand setup guide showing the control-plane generated SSH public key,
 * one-click authorized_keys install commands, optional relay management commands, and a live「测试连接」CTA.
 */
function sshTargetSetupGuide({
  target,
  basePath,
  headingLevel = 'h3',
  justSaved = false,
  relayContext = null,
  isLive = () => true,
  onVerified = null,
  onClose = null,
}) {
  const box = element('section', '', 'ssh-setup-guide');
  box.dataset.testid = 'ssh-setup-guide';

  let currentTarget = { ...target };
  let relayPlatform = relayContext?.platform || 'linux-amd64';
  const isCustomKey = currentTarget.key_source === 'custom';

  const head = element('div', '', 'ssh-setup-guide-head');
  const titleWrap = element('div', '', 'ssh-alias-cell');
  const heading = element(
    headingLevel,
    isCustomKey
      ? (currentTarget.verified ? `自有私钥主机信息与测试：${currentTarget.alias}` : `测试并启用自有私钥主机：${currentTarget.alias}`)
      : `配置目标机公钥并测试：${currentTarget.alias}`,
    headingLevel === 'h3' ? 'card-sub' : '',
  );
  const stateBadge = badge(currentTarget.verified ? '已验证启用' : '待测试（未启用）', currentTarget.verified ? 'success' : 'warning');
  titleWrap.append(heading, stateBadge);
  head.append(titleWrap);

  const closeBtn = button(currentTarget.verified ? '关闭' : '稍后测试（关闭）', () => {
    if (onClose) onClose();
  }, 'quiet');
  closeBtn.dataset.testid = 'ssh-guide-close';

  const summaryNote = element(
    'p',
    isCustomKey
      ? (justSaved
        ? `主机「${currentTarget.alias}」已保存！您提供的自有私钥已通过 AES-256-GCM 加密保存在控制面（不再回显，绝不进入容器或浏览器）。请确认目标主机${currentTarget.has_jump ? '与跳板机' : ''}已授权对应公钥后，点击下方「测试连接」核验主机指纹并正式启用；也可先关闭，稍后随时在列表中测试。`
        : `该主机使用您上传的自有私钥并已加密保存在控制面（不再回显，绝不进入容器或浏览器）。点击下方「测试连接」即可核验认证与主机指纹；如需排查授权，可展开下方查看由该私钥派生的公钥。`)
      : (justSaved
        ? `主机「${currentTarget.alias}」已保存！专用 Ed25519 私钥已加密保存在控制面。确认目标机器已写入下方公钥后，点击「测试连接」验证并启用；也可先关闭，稍后随时在列表中测试。`
        : `该主机的 SSH 私钥由系统自动生成并加密保存在控制面（绝不进入容器或浏览器）。将下方公钥添加到目标机器的 authorized_keys 后即可通过「测试连接」核验启用。`),
    'ssh-key-only-notice',
  );

  const stepItems = isCustomKey
    ? [
      `目标连接地址：${sshTargetAddressText(currentTarget)}${currentTarget.relay_node ? `（经反向中转：${currentTarget.relay_node_name || currentTarget.relay_node}）` : ''}。`,
      ...(currentTarget.has_jump && currentTarget.jump_address
        ? [currentTarget.has_jump_private_key
          ? `跳板机地址：${currentTarget.jump_address}（已配置独立跳板机私钥）。`
          : `跳板机地址：${currentTarget.jump_address}（与目标主机共用同一自有私钥）。`]
        : []),
      '确认目标主机（及跳板机）已授权您上传私钥对应的公钥，且 sshd 开启了 PubkeyAuthentication yes；随后点击下方「测试连接」核验主机指纹并启用。',
    ]
    : [
      `目标连接地址：${sshTargetAddressText(currentTarget)}${currentTarget.relay_node ? `（经反向中转：${currentTarget.relay_node_name || currentTarget.relay_node}）` : ''}。`,
      '使用上方目标登录用户登录到被连接的机器，执行「一键配置命令」（或手动将上方公钥追加到 ~/.ssh/authorized_keys 新行）。',
      ...(currentTarget.has_jump && currentTarget.jump_address
        ? [`当前配置了跳板机（${currentTarget.jump_address}），请将同一份系统公钥一并添加到跳板机的 ~/.ssh/authorized_keys。`]
        : []),
      '确保目标机 sshd 已启用公钥认证（PubkeyAuthentication yes），完成后点击下方「测试连接」核验主机指纹并启用。',
    ];

  const pubBlock = sshPublicKeyBlock({
    title: isCustomKey ? '当前自有私钥对应的公钥（供核对，私钥永不回显）' : '系统生成的 SSH 公钥（无需手动提供私钥）',
    authorizedKey: currentTarget.authorized_key || '',
    username: currentTarget.username || '',
    hasJump: Boolean(currentTarget.has_jump && !currentTarget.has_jump_private_key),
    jumpAddress: currentTarget.jump_address || '',
    defaultOs: relayPlatform === 'windows-amd64' ? 'windows' : 'posix',
    steps: isCustomKey ? null : stepItems,
  });

  let customKeyGuideEl = null;
  if (isCustomKey) {
    const stepList = element('ol', '', 'ssh-guide-steps');
    stepList.append(...stepItems.map(item => element('li', item)));
    const derivedFold = element('details', '', 'fold ssh-custom-derived-fold');
    derivedFold.dataset.testid = 'ssh-custom-derived-pubkey';
    derivedFold.append(
      element('summary', '查看当前自有私钥对应的公钥（供排查核对，私钥永不回显）'),
      pubBlock.root,
    );
    customKeyGuideEl = element('div', '', 'ssh-pubkey-slot');
    customKeyGuideEl.append(stepList, derivedFold);
  }

  // Optional reverse relay command & management reminder block
  let relayExtra = null;
  if (currentTarget.relay_node) {
    relayExtra = element('details', '', 'fold ssh-guide-relay-fold');
    relayExtra.dataset.testid = 'ssh-guide-relay-fold';
    relayExtra.open = Boolean(relayContext?.pairingToken && !currentTarget.relay_node_connected);
    relayExtra.append(element('summary', `反向中转运行与管理命令（${currentTarget.relay_node_name || currentTarget.relay_node}）`));
    const relayBody = element('div', '', 'ssh-relay-target-advanced-body');
    const platBar = element('div', '', 'ssh-relay-platforms');
    const manageBlock = sshRelayManagementCommandsBlock(relayPlatform, {
      origin: sshRelayCurrentOrigin(),
      nodeId: currentTarget.relay_node,
      background: relayContext?.background !== false,
      logFile: relayContext?.logFile || '',
      defaultLogFile: Boolean(relayContext?.defaultLogFile),
      allowTarget: relayContext?.allowTargets ? null : (relayContext?.allowTarget || null),
      allowTargets: relayContext?.allowTargets || undefined,
      addAllowTargets: relayContext?.addAllowTargets || [],
      clearAllowTargets: Boolean(relayContext?.clearAllowTargets),
      allowCidrs: relayContext?.allowCidrs || [],
      clearAllowCidrs: Boolean(relayContext?.clearAllowCidrs),
      noDefaultLoopback: Boolean(relayContext?.noDefaultLoopback),
      explicitLoopback: Boolean(relayContext?.explicitLoopback),
      applyPolicy: Boolean(relayContext?.applyPolicy),
    });
    let startPre = null;
    let startCopyStatus = null;
    if (relayContext?.pairingToken) {
      startCopyStatus = element('p', '', 'ssh-target-status muted');
      startCopyStatus.setAttribute('role', 'status');
      startPre = element('pre', '', 'code compute-node-command');
      startPre.dataset.testid = 'ssh-guide-relay-start-cmd';
      const copyStartBtn = button('复制完整中转运行命令', () => sshCopyText(startPre.textContent || '', startCopyStatus, '已复制完整中转运行命令。'), 'btn-secondary');
      relayBody.append(
        element('p', '若尚未在目标主机启动反向中转，先执行下方完整命令（已填入本次签发的真实令牌与运行配置）：', 'muted ssh-relay-command-label'),
        startPre,
        copyStartBtn,
        startCopyStatus,
      );
    }
    const updateRelayPlat = nextPlat => {
      relayPlatform = nextPlat;
      for (const btn of platBar.querySelectorAll('button')) {
        const active = btn.dataset.relayPlatform === nextPlat;
        btn.className = active ? 'btn-secondary ssh-platform-btn is-active' : 'quiet ssh-platform-btn';
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
      const opts = {
        origin: sshRelayCurrentOrigin(),
        nodeId: currentTarget.relay_node,
        background: relayContext?.background !== false,
        logFile: relayContext?.logFile || '',
        defaultLogFile: Boolean(relayContext?.defaultLogFile),
        allowTarget: relayContext?.allowTargets ? null : (relayContext?.allowTarget || null),
        allowTargets: relayContext?.allowTargets || undefined,
        addAllowTargets: relayContext?.addAllowTargets || [],
        clearAllowTargets: Boolean(relayContext?.clearAllowTargets),
        allowCidrs: relayContext?.allowCidrs || [],
        clearAllowCidrs: Boolean(relayContext?.clearAllowCidrs),
        noDefaultLoopback: Boolean(relayContext?.noDefaultLoopback),
        explicitLoopback: Boolean(relayContext?.explicitLoopback),
        applyPolicy: Boolean(relayContext?.applyPolicy),
        sha256: relayContext?.shaByPlatform?.get(nextPlat) || null,
      };
      manageBlock.update(nextPlat, opts);
      if (startPre && relayContext?.pairingToken) {
        startPre.textContent = sshRelayBuildCommand(sshRelayCurrentOrigin(), nextPlat, relayContext.pairingToken, opts) || '';
      }
    };
    for (const spec of SSH_RELAY_PLATFORMS) {
      const b = button(spec.shortLabel, () => updateRelayPlat(spec.platform), 'quiet ssh-platform-btn');
      b.dataset.relayPlatform = spec.platform;
      platBar.append(b);
    }
    relayBody.prepend(platBar);
    relayBody.append(manageBlock.root);
    updateRelayPlat(relayPlatform);
    relayExtra.append(relayBody);
  }

  const testStatus = element('p', '', 'ssh-target-status muted');
  testStatus.setAttribute('role', 'status');

  const testBtn = button(currentTarget.verified ? '重新测试连接' : '测试连接', async () => {
    testBtn.disabled = true;
    try {
      const outcome = await runSshTargetTest({
        basePath,
        row: currentTarget,
        statusEl: testStatus,
        isLive: () => isLive() && box.isConnected !== false,
        onVerified: async verified => {
          currentTarget = {
            ...currentTarget,
            verified: true,
            host_key_sha256: verified?.host_key_sha256 || currentTarget.host_key_sha256,
          };
          stateBadge.textContent = '已验证启用';
          stateBadge.className = 'status success';
          testBtn.textContent = '重新测试连接';
          closeBtn.textContent = '完成并关闭';
          if (onVerified) await onVerified(currentTarget);
        },
      });
      if (outcome.ok && onVerified && currentTarget.verified) {
        // Already refreshed in onVerified above when transitioning from unverified.
      }
    } catch (err) {
      if (isLive()) sshTargetAnnounce(testStatus, sshTargetErrorText(err), true);
    } finally {
      if (isLive() && box.isConnected !== false) testBtn.disabled = false;
    }
  }, 'btn-primary');
  testBtn.dataset.testid = 'ssh-guide-test-btn';
  if (currentTarget.legacy_password) testBtn.disabled = true;

  const footerActions = element('div', '', 'actions form-actions');
  footerActions.append(testBtn, closeBtn);

  box.append(head, summaryNote, customKeyGuideEl || pubBlock.root);
  if (relayExtra) box.append(relayExtra);
  box.append(testStatus, footerActions);
  return { root: box, focusEl: isCustomKey ? testBtn : pubBlock.focusEl };
}

function sshTargetEditorForm({
  target = null,
  basePath = '/api/ssh-targets',
  scopeLabel,
  headingLevel = 'h4',
  onSave,
  onCancel,
  onRelaysChanged = null,
  isLive = () => true,
}) {
  const form = element('form', '', 'project-form ssh-target-editor');
  form.dataset.testid = 'ssh-target-editor-form';
  form.noValidate = true;

  const initialAddress = sshTargetAddressText(target);
  const initialParsed = sshRelayParseAddressParts(initialAddress);
  const initialJumpAddress = target?.jump_address ?? '';
  const initialJumpParsed = sshRelayParseAddressParts(initialJumpAddress);
  const initialRelayNode = target?.relay_node ?? null;
  const initialRelayHost = target?.host || initialParsed?.host || '127.0.0.1';
  const initialRelayPort = String(target?.port ?? initialParsed?.port ?? 22);
  const initialRelayUsername = target?.username || initialParsed?.username || '';
  const initialIsLanTarget = Boolean(
    initialRelayNode && (!sshRelayIsLoopbackHost(initialRelayHost) || Boolean(initialJumpAddress)),
  );

  let mode = initialRelayNode ? 'relay' : 'direct';
  let relayTargetScope = initialIsLanTarget ? 'lan' : 'local';
  let relaySource = initialRelayNode ? 'existing' : 'new';
  let relayRunMode = 'background';
  let selectedPlatform = 'linux-amd64';
  let relayNodes = [];
  let relayLoaded = false;
  let relayLoading = false;
  let deletingRelay = false;
  let selectedRelayId = initialRelayNode || '';
  let binariesCatalog = null;
  let issuedRelayToken = null;
  let issuedRelayNodeId = null;
  let generatingRelay = false;
  let relayIncludePubkey = false;
  let relayPollTimer = null;
  let lastOnlineNodeId = null;
  let relayLoadRevision = 0;

  let draftKeyToken = null;
  let draftPublicKey = '';
  let draftLoading = !target;
  let draftError = '';
  let draftRevision = 0;
  let submitBusy = false;

  const isEditVerified = Boolean(target && !target.legacy_password && target.verified);
  const isLegacyPassword = Boolean(target?.legacy_password);
  const isNormalEdit = Boolean(target && !isLegacyPassword);
  let keySource = 'generated';
  let editKeyAction = 'keep';
  let editJumpKeyMode = target?.has_jump_private_key ? 'keep' : 'reuse';

  const isUsingCustomKey = () => (isNormalEdit ? editKeyAction === 'replace' : keySource === 'custom');
  const isExistingCustomKeyKept = () => Boolean(isNormalEdit && editKeyAction === 'keep' && target?.key_source === 'custom');
  const hasJumpEnabled = () => (mode === 'relay' ? (relayTargetScope === 'lan' && relayUseJump.checked) : directUseJump.checked);
  const isProvidingSeparateJumpKey = () => {
    if (!hasJumpEnabled()) return false;
    if (isUsingCustomKey()) return !customReuseJumpCheckbox.checked;
    if (isNormalEdit) return editJumpKeyMode === 'custom';
    return false;
  };
  const isExplicitReuseJump = () => {
    if (!hasJumpEnabled()) return false;
    if (isUsingCustomKey()) return Boolean(customReuseJumpCheckbox.checked);
    if (isNormalEdit) return editJumpKeyMode === 'reuse' && Boolean(target?.has_jump_private_key);
    return false;
  };
  const isChangingJumpKeyInEdit = () => Boolean(
    isNormalEdit && hasJumpEnabled() && (editJumpKeyMode === 'custom' || (editJumpKeyMode === 'reuse' && target?.has_jump_private_key)),
  );
  const clearSensitiveKeyInputs = () => {
    targetKeyField.clear();
    jumpKeyField.clear();
  };

  const stopRelayPolling = () => {
    if (relayPollTimer !== null) {
      clearInterval(relayPollTimer);
      relayPollTimer = null;
    }
  };

  const makeStepHead = (num, title) => {
    const head = element('div', '', 'ssh-step-head');
    const badgeNum = element('span', String(num), 'ssh-step-num');
    badgeNum.setAttribute('aria-hidden', 'true');
    head.append(badgeNum, element('span', title, 'ssh-step-title'));
    return head;
  };

  const securityNotice = element(
    'p',
    target
      ? '仅支持 SSH 密钥认证，不支持密码登录。专用 Ed25519 私钥由控制面加密保存（绝不进入容器或浏览器），您无需填写私钥，可随时核对下方公钥、保存更改或直接测试连接。'
      : '仅支持 SSH 密钥认证，不支持密码登录。系统已自动为您预生成专用 Ed25519 密钥对（私钥加密留在控制面，绝不进入容器或浏览器）——配置下方公钥后可直接「测试连接并保存」一步启用，也可先保存、稍后再测试。',
    'ssh-key-only-notice',
  );
  securityNotice.dataset.testid = 'ssh-key-only-notice';

  // Connection mode switch: direct/jump vs reverse relay (NAT traversal).
  const modeWrap = element('div', '', 'ssh-mode-block');
  const modeLabel = element('p', '连接方式', 'ssh-mode-label');
  const modeSwitch = element('div', '', 'ssh-mode-switch');
  modeSwitch.setAttribute('role', 'group');
  modeSwitch.setAttribute('aria-label', '连接方式');
  modeSwitch.dataset.testid = 'ssh-mode-switch';

  const directModeBtn = button('直连 / 跳板机', () => setMode('direct'), 'quiet ssh-mode-btn');
  directModeBtn.dataset.sshMode = 'direct';
  const relayModeBtn = button('反向中转（私网 / NAT 穿透）', () => setMode('relay'), 'quiet ssh-mode-btn');
  relayModeBtn.dataset.sshMode = 'relay';
  modeSwitch.append(directModeBtn, relayModeBtn);
  modeWrap.append(modeLabel, modeSwitch);

  // Shared host alias
  const alias = input('alias', target?.alias ?? '', { required: true, spellcheck: false, autocomplete: 'off', placeholder: '如 board-01 或 office-mac' });
  const aliasGroup = sshFieldWrap('主机别名', alias, {
    hintText: '仅支持小写字母、数字、连字符（-）和点（.），须以字母或数字开头。',
    feedbackTestId: 'ssh-alias-feedback',
  });
  const aliasField = aliasGroup.wrap;
  const aliasCheck = sshBindLiveValidation(alias, aliasGroup, sshValidateAlias);

  // Direct mode controls
  const address = input('address', initialAddress, {
    required: mode === 'direct',
    spellcheck: false,
    autocomplete: 'off',
    placeholder: '如 tester@10.0.1.25:22 或 deploy@[::1]:2222',
  });
  const addressGroup = sshFieldWrap('目标地址（username@ip:port）', address, {
    hintText: '省略 :port 默认 22，兼容 IPv4、域名与 [IPv6]。',
    feedbackTestId: 'ssh-address-feedback',
  });
  const addressField = addressGroup.wrap;
  const addressCheck = sshBindLiveValidation(address, addressGroup, raw => sshValidateAddress(raw, '目标地址'));
  const directAddressHint = note('容器内仅暴露别名，统一经控制面隧道连接，不暴露真实地址。');

  const directUseJumpWrap = checkbox('direct_use_jump', Boolean(initialJumpAddress && !initialRelayNode), '需要经过跳板机连接');
  const directUseJump = directUseJumpWrap.querySelector('input');
  const jumpAddress = input('jump_address', initialJumpAddress, {
    spellcheck: false,
    autocomplete: 'off',
    placeholder: '如 ops@bastion.internal:22',
  });
  const jumpAddressGroup = sshFieldWrap('跳板主机地址（username@ip:port）', jumpAddress, {
    feedbackTestId: 'ssh-jump-address-feedback',
  });
  const jumpAddressCheck = sshBindLiveValidation(jumpAddress, jumpAddressGroup, raw => sshValidateAddress(raw, '跳板主机地址'));
  const directJumpNote = note('');
  const directJumpBox = element('div', '', 'ssh-jump-group');
  directJumpBox.append(
    jumpAddressGroup.wrap,
    directJumpNote,
  );

  const directBasicGrid = element('div', '', 'field-grid');
  directBasicGrid.append(aliasField, addressField);
  const directPubKeySlot = element('div', '', 'ssh-pubkey-slot');
  const directSection = element('div', '', 'ssh-direct-section');
  directSection.dataset.testid = 'ssh-direct-section';
  directSection.append(
    makeStepHead(1, '填写目标主机连接信息'),
    directBasicGrid,
    directAddressHint,
    directUseJumpWrap,
    directJumpBox,
    directPubKeySlot,
  );

  // Reverse relay mode — Step 1: fill ALL human-understandable info BEFORE generating the command!
  const relayPanel = element('div', '', 'ssh-relay-panel');
  relayPanel.dataset.testid = 'ssh-relay-panel';
  relayPanel.hidden = mode !== 'relay';

  // Relay source switcher (New relay vs Reuse existing relay)
  const relaySourceWrap = element('div', '', 'ssh-mode-block');
  relaySourceWrap.dataset.testid = 'ssh-relay-source-block';
  const relaySourceSwitch = element('div', '', 'ssh-mode-switch');
  relaySourceSwitch.setAttribute('role', 'group');
  relaySourceSwitch.setAttribute('aria-label', '反向中转节点来源');
  const relaySourceNewBtn = button('新建反向中转', () => setRelaySource('new'), 'quiet ssh-mode-btn');
  relaySourceNewBtn.dataset.relaySource = 'new';
  const relaySourceExistingBtn = button('使用已有中转', () => setRelaySource('existing'), 'quiet ssh-mode-btn');
  relaySourceExistingBtn.dataset.relaySource = 'existing';
  relaySourceSwitch.append(relaySourceNewBtn, relaySourceExistingBtn);
  relaySourceWrap.append(element('p', '反向中转节点', 'ssh-mode-label'), relaySourceSwitch);

  const newRelayName = input('new_relay_name', '', { placeholder: '如 办公室 Mac、测试机中转（留空默认使用主机别名）' });
  const newRelayNameField = field('中转名称', newRelayName);

  const relaySelect = document.createElement('select');
  relaySelect.name = 'relay_node';
  relaySelect.dataset.testid = 'ssh-relay-select';
  const relayRefreshBtn = button('刷新中转状态', async () => {
    relayRefreshBtn.disabled = true;
    sshTargetAnnounce(relayPanelStatus, '', false);
    try {
      await loadRelayResources(true, false);
    } catch (err) {
      if (isLive()) sshTargetAnnounce(relayPanelStatus, '刷新中转状态失败：' + sshTargetErrorText(err), true);
    } finally {
      if (isLive()) relayRefreshBtn.disabled = false;
    }
  }, 'quiet');
  relayRefreshBtn.dataset.testid = 'ssh-relay-refresh';

  const relayDeleteBtn = button('删除所选中转', async () => {
    const selected = relayNodes.find(n => n.id === selectedRelayId) || null;
    if (!selected || deletingRelay) return;
    const confirmed = await sshConfirmDeleteRelayNode(selected);
    if (!confirmed || !isLive()) return;
    deletingRelay = true;
    relayDeleteBtn.disabled = true;
    sshTargetAnnounce(relayPanelStatus, '', false);
    try {
      await api(`/api/nodes/${encodeURIComponent(selected.id)}`, 'DELETE', { confirm: true });
      if (!isLive()) return;
      const removedId = selected.id;
      const removedName = selected.name;
      relayNodes = relayNodes.filter(n => n.id !== removedId);
      if (selectedRelayId === removedId) selectedRelayId = '';
      if (issuedRelayNodeId === removedId) {
        issuedRelayNodeId = null;
        issuedRelayToken = null;
      }
      if (justCreatedRelayNodeId === removedId) justCreatedRelayNodeId = null;
      if (hydratedRelayNodeId === removedId) hydratedRelayNodeId = null;
      if (!relayNodes.length) relaySource = 'new';
      renderRelaySelection();
      syncFormState();
      sshTargetAnnounce(relayPanelStatus, `已删除反向中转「${removedName}」。`, false);
      if (onRelaysChanged) void Promise.resolve(onRelaysChanged({ action: 'deleted', nodeId: removedId })).catch(() => {});
    } catch (err) {
      if (isLive()) sshTargetAnnounce(relayPanelStatus, '删除反向中转失败：' + sshTargetErrorText(err), true);
    } finally {
      deletingRelay = false;
      if (isLive()) renderRelaySelection();
    }
  }, 'quiet destructive');
  relayDeleteBtn.dataset.testid = 'ssh-relay-delete-selected';
  relayDeleteBtn.disabled = true;

  const relayPickerRow = element('div', '', 'ssh-relay-picker-row');
  const relayPickerActions = element('div', '', 'actions ssh-relay-picker-actions');
  relayPickerActions.append(relayRefreshBtn, relayDeleteBtn);
  relayPickerRow.append(field('选择已有反向中转', relaySelect), relayPickerActions);

  // Target machine choice: Local (the machine running relay) vs Other LAN machine
  const scopeBlock = element('div', '', 'ssh-mode-block');
  const scopeSwitch = element('div', '', 'ssh-mode-switch');
  scopeSwitch.setAttribute('role', 'group');
  scopeSwitch.setAttribute('aria-label', '要连接的机器位置');
  scopeSwitch.dataset.testid = 'ssh-relay-scope-switch';
  const localScopeBtn = button('中转机本机（运行中转的这台机器）', () => setRelayScope('local'), 'quiet ssh-mode-btn');
  localScopeBtn.dataset.relayScope = 'local';
  const lanScopeBtn = button('同局域网其他机器 / 设备', () => setRelayScope('lan'), 'quiet ssh-mode-btn');
  lanScopeBtn.dataset.relayScope = 'lan';
  scopeSwitch.append(localScopeBtn, lanScopeBtn);
  scopeBlock.append(element('p', '要连接的机器', 'ssh-mode-label'), scopeSwitch);

  const relayHost = input('relay_host', initialIsLanTarget ? initialRelayHost : '', {
    spellcheck: false,
    autocomplete: 'off',
    placeholder: '如 192.168.1.50 或 board-01.local',
  });
  const relayHostGroup = sshFieldWrap('目标机器地址（局域网 IP / 主机名）', relayHost, {
    feedbackTestId: 'ssh-relay-host-feedback',
  });
  const relayHostField = relayHostGroup.wrap;
  const relayHostCheck = sshBindLiveValidation(relayHost, relayHostGroup, raw => sshValidateHost(raw, '目标机器地址'));

  const relayPort = input('relay_port', initialRelayPort, {
    type: 'number',
    min: 1,
    max: 65535,
    step: 1,
    placeholder: '22',
  });
  const relayPortGroup = sshFieldWrap('SSH 端口', relayPort, {
    feedbackTestId: 'ssh-relay-port-feedback',
  });
  const relayPortField = relayPortGroup.wrap;
  const relayPortCheck = sshBindLiveValidation(relayPort, relayPortGroup, raw => sshValidatePort(raw, 'SSH 端口'));

  const relayUsername = input('relay_username', initialRelayUsername, {
    required: mode === 'relay',
    spellcheck: false,
    autocomplete: 'off',
    placeholder: '如 ubuntu、root 或 macOS 用户名',
  });
  const relayUsernameGroup = sshFieldWrap('SSH 登录用户名', relayUsername, {
    feedbackTestId: 'ssh-relay-username-feedback',
  });
  const relayUsernameField = relayUsernameGroup.wrap;
  const relayUsernameCheck = sshBindLiveValidation(relayUsername, relayUsernameGroup, raw => sshValidateUsername(raw, 'SSH 登录用户名'));

  const relayTargetGrid = element('div', '', 'field-grid');
  const relayScopeHint = note('');

  // LAN jump host (visible clearly when LAN target selected!)
  const relayUseJumpWrap = checkbox('relay_use_jump', Boolean(initialRelayNode && initialJumpAddress), '经由局域网内的跳板机再转发到目标机器');
  const relayUseJump = relayUseJumpWrap.querySelector('input');
  const relayJumpHost = input('relay_jump_host', initialJumpParsed?.host || '', {
    spellcheck: false,
    autocomplete: 'off',
    placeholder: '如 192.168.1.10',
  });
  const relayJumpHostGroup = sshFieldWrap('跳板机地址（IP / 主机名）', relayJumpHost, {
    feedbackTestId: 'ssh-relay-jump-host-feedback',
  });
  const relayJumpHostCheck = sshBindLiveValidation(relayJumpHost, relayJumpHostGroup, raw => sshValidateHost(raw, '跳板机地址'));
  const relayJumpPort = input('relay_jump_port', String(initialJumpParsed?.port ?? 22), {
    type: 'number',
    min: 1,
    max: 65535,
    step: 1,
    placeholder: '22',
  });
  const relayJumpPortGroup = sshFieldWrap('跳板机端口', relayJumpPort, {
    feedbackTestId: 'ssh-relay-jump-port-feedback',
  });
  const relayJumpPortCheck = sshBindLiveValidation(relayJumpPort, relayJumpPortGroup, raw => sshValidatePort(raw, '跳板机端口'));
  const relayJumpUser = input('relay_jump_username', initialJumpParsed?.username || '', {
    spellcheck: false,
    autocomplete: 'off',
    placeholder: '如 ops',
  });
  const relayJumpUserGroup = sshFieldWrap('跳板机用户名', relayJumpUser, {
    feedbackTestId: 'ssh-relay-jump-username-feedback',
  });
  const relayJumpUserCheck = sshBindLiveValidation(relayJumpUser, relayJumpUserGroup, raw => sshValidateUsername(raw, '跳板机用户名'));
  const relayJumpBox = element('div', '', 'ssh-jump-group');
  const relayJumpGrid = element('div', '', 'field-grid');
  relayJumpGrid.append(
    relayJumpHostGroup.wrap,
    relayJumpPortGroup.wrap,
    relayJumpUserGroup.wrap,
  );
  const relayJumpNote = note('');
  relayJumpBox.append(
    relayJumpGrid,
    relayJumpNote,
  );

  // Client runtime settings (platform, background daemon vs foreground, log file, extra CIDR/loopback policy)
  const runtimeBox = element('div', '', 'ssh-relay-runtime-box');
  runtimeBox.dataset.testid = 'ssh-relay-runtime-box';

  const platformBar = element('div', '', 'ssh-relay-platforms');
  platformBar.setAttribute('role', 'group');
  platformBar.setAttribute('aria-label', '选择运行中转程序的机器系统');
  const platformButtons = SSH_RELAY_PLATFORMS.map(spec => {
    const btn = button(spec.shortLabel, () => {
      if (selectedPlatform === spec.platform) return;
      selectedPlatform = spec.platform;
      syncFormState();
    }, 'quiet ssh-platform-btn');
    btn.dataset.relayPlatform = spec.platform;
    platformBar.append(btn);
    return { spec, btn };
  });

  const runModeSwitch = element('div', '', 'ssh-mode-switch');
  runModeSwitch.setAttribute('role', 'group');
  runModeSwitch.setAttribute('aria-label', '中转程序运行方式');
  runModeSwitch.dataset.testid = 'ssh-relay-run-mode';
  const bgRunBtn = button('后台持续运行（推荐，守护并支持停止/重启）', () => setRunMode('background'), 'quiet ssh-mode-btn');
  bgRunBtn.dataset.relayRunMode = 'background';
  const fgRunBtn = button('前台运行（调试排障用）', () => setRunMode('foreground'), 'quiet ssh-mode-btn');
  fgRunBtn.dataset.relayRunMode = 'foreground';
  runModeSwitch.append(bgRunBtn, fgRunBtn);

  const relayLogFile = input('relay_log_file', '', {
    spellcheck: false,
    autocomplete: 'off',
    placeholder: '留空使用默认路径 ~/.bot-ssh-relay/nodes/<节点>/relay.log',
  });
  const relayLogField = field('日志文件路径（可选，留空自动按中转隔离）', relayLogFile);

  const extraCidrs = input('relay_allow_cidrs', '', {
    spellcheck: false,
    autocomplete: 'off',
    placeholder: '留空仅放行上方指定目标；可填如 192.168.1.0/24:22（多个用逗号分隔）',
  });
  const noDefaultLoopbackWrap = checkbox('relay_no_default_loopback', false, '关闭默认的本机 22 端口放行（仅允许转发到上方明确指定的局域网目标/网段）');
  const noDefaultLoopbackCheckbox = noDefaultLoopbackWrap.querySelector('input');
  const clearAllowTargetsWrap = checkbox('relay_clear_allow_targets', false, '重置历史目标白名单（清空旧的 --allow-target，仅保留本次配置）');
  const clearAllowTargetsCheckbox = clearAllowTargetsWrap.querySelector('input');
  clearAllowTargetsWrap.hidden = true;

  const savedPolicySummary = element('p', '', 'muted ssh-target-meta');
  savedPolicySummary.dataset.testid = 'ssh-relay-saved-policy';
  savedPolicySummary.hidden = true;

  const resetPolicyBtn = button('恢复默认运行策略', () => {
    relayLogFile.value = '';
    extraCidrs.value = '';
    noDefaultLoopbackCheckbox.checked = false;
    clearAllowTargetsCheckbox.checked = true;
    relayPolicyDirty = true;
    syncFormState();
    renderRelaySelection();
  }, 'quiet');
  resetPolicyBtn.dataset.testid = 'ssh-relay-reset-policy';
  const resetPolicyActions = element('div', '', 'actions');
  resetPolicyActions.append(resetPolicyBtn);
  resetPolicyActions.hidden = true;

  const extraPolicyDetails = element('details', '', 'fold ssh-relay-extra-policy');
  extraPolicyDetails.dataset.testid = 'ssh-relay-extra-policy';
  extraPolicyDetails.append(element('summary', '更多转发白名单选项（如同时放行整个局域网网段）'));
  const extraPolicyBody = element('div', '', 'ssh-relay-target-advanced-body');
  extraPolicyBody.append(
    savedPolicySummary,
    field('额外放行局域网网段（格式：CIDR:端口）', extraCidrs),
    noDefaultLoopbackWrap,
    clearAllowTargetsWrap,
    resetPolicyActions,
    note('所有选项都会自动编入下方完整命令；调整已有中转的策略时会自动生成带显式更新/重置参数的重启命令，无需手动修改命令行。'),
  );
  extraPolicyDetails.append(extraPolicyBody);

  runtimeBox.append(
    element('p', '中转客户端运行设置（自动编入命令，无需手动修改）', 'ssh-mode-label'),
    element('p', '中转机操作系统', 'muted ssh-target-meta'),
    platformBar,
    element('p', '运行方式', 'muted ssh-target-meta'),
    runModeSwitch,
    relayLogField,
    extraPolicyDetails,
  );

  // Step 2 (shared across Direct & Relay modes): live system-generated SSH public key & one-click setup command!
  const currentAuthorizedKey = () => {
    if (!target) {
      return draftPublicKey ? sshFormatAuthorizedKey(draftPublicKey, alias.value.trim()) : '';
    }
    if (!target.legacy_password && target.authorized_key) {
      return sshFormatAuthorizedKey(target.authorized_key, alias.value.trim() || target.alias);
    }
    return '';
  };

  const loadDraftKey = async () => {
    if (target) return;
    const version = ++draftRevision;
    draftLoading = true;
    draftError = '';
    syncPublicKeyBlock();
    try {
      const aliasVal = alias.value.trim();
      const res = await api(`${basePath}/key-draft`, 'POST', aliasVal ? { alias: aliasVal } : {});
      if (version !== draftRevision || !isLive()) return;
      draftKeyToken = typeof res?.draft_key_token === 'string' ? res.draft_key_token : null;
      draftPublicKey = typeof res?.public_key === 'string' && res.public_key
        ? res.public_key
        : (typeof res?.authorized_key === 'string' ? res.authorized_key : '');
      draftLoading = false;
      draftError = draftKeyToken && draftPublicKey ? '' : '未收到有效的预生成 SSH 公钥，请重试或直接先保存配置。';
    } catch (err) {
      if (version !== draftRevision || !isLive()) return;
      draftKeyToken = null;
      draftPublicKey = '';
      draftLoading = false;
      draftError = '预生成 SSH 公钥失败：' + sshTargetErrorText(err) + '（可点「重试生成公钥」，或先保存配置由系统自动生成）';
    }
    syncFormState();
    if (mode === 'relay') renderRelaySelection();
  };

  const pubKeyStepSection = element('div', '', 'ssh-pubkey-step');
  pubKeyStepSection.dataset.testid = 'ssh-editor-pubkey-step';

  const step2Head = makeStepHead(2, target ? '目标机 SSH 密钥配置' : '配置目标机 SSH 公钥（已自动生成，无需先保存）');
  const step2TitleEl = step2Head.lastElementChild;

  const handleRotateSystemKey = async statusTarget => {
    if (!target) return;
    const ok = await askConfirm({
      title: `为主机「${target.alias}」重新生成 SSH 密钥对？`,
      body: [
        '控制面将生成一对新的 Ed25519 密钥并立即替换旧私钥，当前活跃 SSH 隧道将断开。',
        '主机状态将变为「待测试」，您需要将新公钥重新配置到目标机器后再测试启用。',
      ],
      action: '重新生成密钥',
      danger: true,
    });
    if (!ok || !isLive()) return;
    try {
      stopRelayPolling();
      clearSensitiveKeyInputs();
      await onSave({ regenerate_key: true }, { rotatedKey: true });
    } catch (err) {
      if (isLive()) sshTargetAnnounce(statusTarget, sshTargetErrorText(err), true);
    }
  };

  const pubKeyBlock = sshPublicKeyBlock(
    target
      ? {
          cardTestId: 'ssh-edit-pubkey-box',
          pubKeyTestId: 'ssh-public-key-text',
          title: target.key_source === 'custom'
            ? '当前自有私钥对应的公钥（供核对，私钥永不回显）'
            : '系统已生成的 SSH 公钥（无需填写私钥）',
          authorizedKey: currentAuthorizedKey(),
          username: target.username || '',
          hasJump: Boolean(target.has_jump && !target.has_jump_private_key),
          jumpAddress: target.jump_address || '',
          regenerateLabel: target.key_source === 'custom' ? '' : '重新生成密钥对',
          regenerateDanger: true,
          regenerateTestId: 'ssh-rotate-key-btn',
          onRegenerate: target.key_source === 'custom' ? null : () => handleRotateSystemKey(pubKeyBlock.statusEl),
        }
      : {
          cardTestId: 'ssh-draft-pubkey-box',
          pubKeyTestId: 'ssh-public-key-text',
          title: '系统已预生成专用 SSH 公钥（无需填写私钥，配置后即可直接测试启用）',
          authorizedKey: '',
          loading: true,
          regenerateLabel: '换一对新公钥',
          regenerateDanger: false,
          regenerateTestId: 'ssh-refresh-draft-key',
          onRegenerate: () => { void loadDraftKey(); },
          onRetry: () => { void loadDraftKey(); },
        },
  );

  // Key source switch (Create & Legacy Password) or Key action switch (Normal Edit).
  const keySwitchBlock = element('div', '', 'ssh-mode-block');
  const keySwitchLabel = element('p', isNormalEdit ? '密钥操作' : 'SSH 密钥来源', 'ssh-mode-label');
  const keySwitchRow = element('div', '', 'ssh-mode-switch');
  keySwitchRow.setAttribute('role', 'group');
  keySwitchRow.setAttribute('aria-label', isNormalEdit ? '密钥操作' : 'SSH 密钥来源');
  keySwitchRow.dataset.testid = isNormalEdit ? 'ssh-edit-key-action-switch' : 'ssh-key-source-switch';

  let keyGenBtn = null;
  let keyCustomBtn = null;
  let editKeepKeyBtn = null;
  let editReplaceKeyBtn = null;
  if (isNormalEdit) {
    editKeepKeyBtn = button('保持当前密钥不变', () => {
      if (editKeyAction === 'keep') return;
      editKeyAction = 'keep';
      sshTargetAnnounce(formStatus, '', false);
      syncFormState();
      if (mode === 'relay') renderRelaySelection();
    }, 'btn-secondary ssh-mode-btn is-active');
    editKeepKeyBtn.dataset.sshEditKeyAction = 'keep';
    editReplaceKeyBtn = button('上传/粘贴新私钥替换', () => {
      if (editKeyAction === 'replace') return;
      editKeyAction = 'replace';
      sshTargetAnnounce(formStatus, '', false);
      syncFormState();
      if (mode === 'relay') renderRelaySelection();
    }, 'quiet ssh-mode-btn');
    editReplaceKeyBtn.dataset.sshEditKeyAction = 'replace';
    keySwitchRow.append(editKeepKeyBtn, editReplaceKeyBtn);
  } else {
    keyGenBtn = button('系统自动生成专用密钥（推荐）', () => {
      if (keySource === 'generated') return;
      keySource = 'generated';
      sshTargetAnnounce(formStatus, '', false);
      syncFormState();
      if (mode === 'relay') renderRelaySelection();
    }, 'btn-secondary ssh-mode-btn is-active');
    keyGenBtn.dataset.sshKeySource = 'generated';
    keyCustomBtn = button('上传或粘贴自有私钥', () => {
      if (keySource === 'custom') return;
      keySource = 'custom';
      sshTargetAnnounce(formStatus, '', false);
      syncFormState();
      if (mode === 'relay') renderRelaySelection();
    }, 'quiet ssh-mode-btn');
    keyCustomBtn.dataset.sshKeySource = 'custom';
    keySwitchRow.append(keyGenBtn, keyCustomBtn);
  }
  keySwitchBlock.append(keySwitchLabel, keySwitchRow);

  // Reusable custom private key inputs (mounted ONLY when custom/replace mode or separate jump key is active).
  const targetKeyField = sshCustomPrivateKeyField({
    title: isNormalEdit ? '上传或粘贴新的目标主机私钥' : '目标主机私钥',
    fileInputName: 'private_key_file',
    fileTestId: 'ssh-private-key-file',
    clearTestId: 'ssh-private-key-clear',
    statusTestId: 'ssh-private-key-file-status',
    textName: 'private_key',
    textTestId: 'ssh-private-key-input',
    textPlaceholder: '或直接粘贴私钥内容（支持 OpenSSH / PKCS#8 / RSA / ECDSA / Ed25519 PEM，以 -----BEGIN ... PRIVATE KEY----- 开头）',
    passphraseName: 'private_key_passphrase',
    passphraseTestId: 'ssh-private-key-passphrase',
    passphraseLabel: '私钥口令（passphrase，仅加密私钥需要）',
    rows: 5,
    onChange: () => sshTargetAnnounce(formStatus, '', false),
  });

  const jumpKeyField = sshCustomPrivateKeyField({
    title: '跳板机独立私钥',
    fileInputName: 'jump_private_key_file',
    fileTestId: 'ssh-jump-private-key-file',
    clearTestId: 'ssh-jump-private-key-clear',
    statusTestId: 'ssh-jump-private-key-file-status',
    textName: 'jump_private_key',
    textTestId: 'ssh-jump-private-key-input',
    textPlaceholder: '或直接粘贴跳板机私钥内容（支持 OpenSSH / PKCS#8 / RSA / ECDSA / Ed25519 PEM）',
    passphraseName: 'jump_private_key_passphrase',
    passphraseTestId: 'ssh-jump-private-key-passphrase',
    passphraseLabel: '跳板机私钥口令（passphrase，仅加密私钥需要）',
    rows: 4,
    onChange: () => sshTargetAnnounce(formStatus, '', false),
  });

  const customReuseJumpWrap = checkbox('reuse_target_key_for_jump', true, '跳板机共用目标机私钥（默认）');
  const customReuseJumpCheckbox = customReuseJumpWrap.querySelector('input');
  customReuseJumpCheckbox.dataset.testid = 'ssh-reuse-target-key-for-jump';
  const customJumpKeySlot = element('div', '', 'ssh-jump-key-wrap');
  const customJumpKeySection = element('div', '', 'ssh-jump-key-section');
  customJumpKeySection.dataset.testid = 'ssh-jump-key-section';
  customJumpKeySection.append(customReuseJumpWrap, customJumpKeySlot);

  const customKeyReplaceWarn = element(
    'p',
    '更换私钥后原隧道会立即断开：推荐点击「测试连接并保存」现场验证新私钥并保持启用；直接保存将使主机进入「待测试（未启用）」状态。',
    'ssh-custom-key-warn',
  );
  customKeyReplaceWarn.hidden = !isNormalEdit;

  const customKeySecurityNote = element(
    'p',
    '私钥仅加密保存在控制面（AES-256-GCM），保存后不再回显，绝不进入项目电脑/助手电脑、日志或浏览器。每台已登记主机须使用唯一私钥（不可与其他已登记主机共用）。',
    'ssh-custom-key-security',
  );
  customKeySecurityNote.dataset.testid = 'ssh-custom-key-security';

  const customKeyCard = element('div', '', 'ssh-custom-key-card');
  customKeyCard.dataset.testid = 'ssh-custom-key-card';
  customKeyCard.append(customKeySecurityNote, customKeyReplaceWarn, targetKeyField.root, customJumpKeySection);

  // Existing custom-key summary card for edit-keep mode (does NOT mislabel as system-generated).
  const existingCustomCard = element('div', '', 'ssh-pubkey-card');
  existingCustomCard.dataset.testid = 'ssh-edit-custom-key-box';
  const existingCustomStatus = element('p', '', 'ssh-target-status muted');
  existingCustomStatus.setAttribute('role', 'status');
  if (isNormalEdit && target?.key_source === 'custom') {
    const head = element('div', '', 'ssh-pubkey-head');
    head.append(element('strong', '当前已保存自有私钥（加密留存控制面，不回显）'));
    const rotateToGenBtn = button('重新生成系统密钥', () => handleRotateSystemKey(existingCustomStatus), 'quiet destructive ssh-mini-btn');
    rotateToGenBtn.dataset.testid = 'ssh-rotate-key-btn';
    head.append(rotateToGenBtn);
    const derivedFold = element('details', '', 'fold ssh-custom-derived-fold');
    derivedFold.dataset.testid = 'ssh-edit-custom-derived-pubkey';
    derivedFold.append(
      element('summary', '查看当前自有私钥对应的公钥（供核对）'),
      pubKeyBlock.root,
    );
    existingCustomCard.append(
      head,
      note(target.has_jump && target.has_jump_private_key
        ? '目标主机与跳板机均已分别保存独立私钥；如需更换，可切换到上方「上传/粘贴新私钥替换」或下方调整跳板机私钥。'
        : '如需更换私钥，可切换到上方「上传/粘贴新私钥替换」；也可点击右上角切换回系统自动生成的专用 Ed25519 密钥对。'),
      existingCustomStatus,
      derivedFold,
    );
  }

  // Edit-keep mode optional jump key selector (when editing an existing host with jump enabled without replacing target key).
  const editKeepJumpSection = element('div', '', 'ssh-jump-key-section');
  editKeepJumpSection.dataset.testid = 'ssh-edit-jump-key-section';
  const editKeepJumpSlot = element('div', '', 'ssh-jump-key-wrap');
  let editJumpKeepBtn = null;
  let editJumpReuseBtn = null;
  let editJumpCustomBtn = null;
  let editJumpSeparateWrap = null;
  let editJumpSeparateCheckbox = null;
  if (isNormalEdit) {
    if (target?.has_jump_private_key) {
      const bar = element('div', '', 'ssh-mode-switch');
      bar.setAttribute('role', 'group');
      bar.setAttribute('aria-label', '跳板机私钥设置');
      bar.dataset.testid = 'ssh-edit-jump-key-switch';
      editJumpKeepBtn = button('保持当前跳板机独立私钥', () => { editJumpKeyMode = 'keep'; syncFormState(); }, 'btn-secondary ssh-mode-btn is-active');
      editJumpKeepBtn.dataset.sshEditJumpKey = 'keep';
      editJumpReuseBtn = button('改为共用目标机私钥', () => { editJumpKeyMode = 'reuse'; syncFormState(); }, 'quiet ssh-mode-btn');
      editJumpReuseBtn.dataset.sshEditJumpKey = 'reuse';
      editJumpCustomBtn = button('上传/粘贴新跳板机私钥', () => { editJumpKeyMode = 'custom'; syncFormState(); }, 'quiet ssh-mode-btn');
      editJumpCustomBtn.dataset.sshEditJumpKey = 'custom';
      bar.append(editJumpKeepBtn, editJumpReuseBtn, editJumpCustomBtn);
      editKeepJumpSection.append(element('p', '跳板机私钥（当前为独立私钥）', 'ssh-mode-label'), bar, editKeepJumpSlot);
    } else {
      editJumpSeparateWrap = checkbox('edit_separate_jump_key', false, '为跳板机单独上传/粘贴自有私钥（不勾选则与目标机共用密钥）');
      editJumpSeparateCheckbox = editJumpSeparateWrap.querySelector('input');
      editJumpSeparateCheckbox.dataset.testid = 'ssh-edit-separate-jump-key';
      editJumpSeparateCheckbox.addEventListener('change', () => {
        editJumpKeyMode = editJumpSeparateCheckbox.checked ? 'custom' : 'reuse';
        syncFormState();
      });
      editKeepJumpSection.append(editJumpSeparateWrap, editKeepJumpSlot);
    }
  }

  const legacyGenNote = element(
    'p',
    '点击下方「生成密钥并保存」后，系统将自动生成专用 Ed25519 密钥对并展示公钥配置指引；也可切换为「上传或粘贴自有私钥」直接迁入自有密钥。',
    'ssh-custom-key-security',
  );

  const keyBodySlot = element('div', '', 'ssh-pubkey-slot');
  pubKeyStepSection.append(step2Head, keySwitchBlock, keyBodySlot);

  customReuseJumpCheckbox.addEventListener('change', () => {
    sshTargetAnnounce(formStatus, '', false);
    syncFormState();
  });

  // Step 3 inside relay mode: Generate complete command CTA + output panel
  const relayPanelStatus = element('p', '', 'ssh-target-status muted');
  relayPanelStatus.setAttribute('role', 'status');
  const relayNodeStatusHost = element('div', '', 'ssh-relay-node-status');
  relayNodeStatusHost.dataset.testid = 'ssh-relay-node-status';

  const generateRelayCommand = async () => {
    if (generatingRelay) return;
    sshTargetAnnounce(relayPanelStatus, '', false);

    // Validate LAN target / jump inputs before generating command so the command is immediately complete & accurate.
    if (relayTargetScope === 'lan') {
      const hostRes = relayHostCheck.validate(true);
      if (!hostRes.ok) {
        sshTargetAnnounce(relayPanelStatus, hostRes.message, true);
        relayHost.focus();
        return;
      }
      if (relayUseJump.checked) {
        const jhRes = relayJumpHostCheck.validate(true);
        if (!jhRes.ok) {
          sshTargetAnnounce(relayPanelStatus, jhRes.message, true);
          relayJumpHost.focus();
          return;
        }
        const jpRes = relayJumpPortCheck.validate(true);
        if (!jpRes.ok) {
          sshTargetAnnounce(relayPanelStatus, jpRes.message, true);
          relayJumpPort.focus();
          return;
        }
        const juRes = relayJumpUserCheck.validate(true);
        if (!juRes.ok) {
          sshTargetAnnounce(relayPanelStatus, juRes.message, true);
          relayJumpUser.focus();
          return;
        }
      }
    }
    const portRes = relayPortCheck.validate(true);
    if (!portRes.ok) {
      sshTargetAnnounce(relayPanelStatus, portRes.message, true);
      relayPort.focus();
      return;
    }

    generatingRelay = true;
    generateCmdBtn.disabled = true;
    try {
      if (relaySource === 'new') {
        const name = newRelayName.value.trim() || alias.value.trim() || `ssh-relay-${relayNodes.length + 1}`;
        const created = await api('/api/nodes', 'POST', { name, driver: 'relay', ttl_minutes: 60 });
        if (!isLive()) return;
        const node = created?.node;
        if (node) {
          relayNodes = [node, ...relayNodes.filter(n => n.id !== node.id)];
          selectedRelayId = node.id;
          justCreatedRelayNodeId = node.id;
          relaySource = 'existing';
          issuedRelayNodeId = node.id;
          issuedRelayToken = created?.pairing_token || null;
          if (onRelaysChanged) void Promise.resolve(onRelaysChanged({ action: 'created', nodeId: node.id })).catch(() => {});
        }
        sshTargetAnnounce(relayPanelStatus, `已创建反向中转「${node?.name || name}」并生成完整运行命令，复制到目标机终端执行即可。`, false);
      } else {
        if (!selectedRelayId) {
          sshTargetAnnounce(relayPanelStatus, '请先选择一个已有反向中转节点，或切换为「新建反向中转」。', true);
          relaySelect.focus();
          return;
        }
        const reissued = await api(`/api/nodes/${encodeURIComponent(selectedRelayId)}/token`, 'POST', { ttl_minutes: 60 });
        if (!isLive()) return;
        issuedRelayNodeId = selectedRelayId;
        issuedRelayToken = reissued?.pairing_token || null;
        sshTargetAnnounce(relayPanelStatus, '已签发新的一次性配对令牌并生成完整运行命令，复制到目标机终端执行即可。', false);
      }
      renderRelaySelection();
      syncFormState();
    } catch (err) {
      if (isLive()) sshTargetAnnounce(relayPanelStatus, '生成完整命令失败：' + sshTargetErrorText(err), true);
    } finally {
      generatingRelay = false;
      if (isLive()) generateCmdBtn.disabled = false;
    }
  };

  const generateCmdBtn = button('生成完整运行命令', () => generateRelayCommand(), 'btn-secondary');
  generateCmdBtn.dataset.testid = 'ssh-relay-generate-cmd';
  const generateRow = element('div', '', 'actions ssh-relay-generate-row');
  generateRow.append(generateCmdBtn);

  const downloadSection = sshRelayDownloadSection({
    origin: sshRelayCurrentOrigin(),
    defaultPlatform: selectedPlatform,
    hasNode: Boolean(selectedRelayId),
    nodeId: selectedRelayId || null,
    showPlatformBar: false,
    onIncludePubkeyChange: checked => { relayIncludePubkey = Boolean(checked); },
    onIssueToken: () => generateRelayCommand(),
  });

  const relayDownloadSlot = element('div', '');
  const relayInstallFold = element('details', '', 'fold ssh-relay-install-fold');
  relayInstallFold.dataset.testid = 'ssh-relay-install-fold';
  relayInstallFold.hidden = true;
  relayInstallFold.append(
    element('summary', '查看中转管理命令（状态/日志/重启/停止）或重签配对令牌'),
    element('div', '', 'ssh-relay-target-advanced-body'),
  );
  const relayInstallFoldBody = relayInstallFold.lastElementChild;

  const relayStep1Head = makeStepHead(1, '填写中转与目标机器信息');
  const relayPubKeySlot = element('div', '', 'ssh-pubkey-slot');
  const relayStep3Head = makeStepHead(3, '生成完整运行命令并启动中转');
  const relayAliasSlot = element('div', '', 'field-grid');

  relayPanel.append(
    relayStep1Head,
    note('适用于目标主机位于办公室局域网、家庭宽带或 NAT 后无公网 IP 的场景。填完基本信息后，在第 2 步选择系统自动生成密钥或上传自有私钥，再在第 3 步生成完整运行命令（系统生成密钥在本机场景下还可勾选合并成一条命令一次粘贴完成）。'),
    relaySourceWrap,
    relayAliasSlot,
    relayPickerRow,
    scopeBlock,
    relayTargetGrid,
    relayScopeHint,
    relayUseJumpWrap,
    relayJumpBox,
    runtimeBox,
    relayPubKeySlot,
    relayStep3Head,
    generateRow,
    relayNodeStatusHost,
    relayPanelStatus,
    relayDownloadSlot,
    relayInstallFold,
  );

  const untrusted = checkbox('allow_untrusted_pr', Boolean(target?.allow_untrusted_pr), '允许不可信 PR 使用此主机');
  const scopeHint = note(
    target?.legacy_password
      ? '旧密码认证已停用，保存后将自动切换为系统生成密钥，配置公钥后即可测试启用。'
      : '目标机已写入上方公钥（反向中转已上线）时，点击「测试连接并保存」即可一步验证指纹并启用；若暂未配置目标机，也可点击「先保存（稍后测试）」，随时再测试启用。',
  );
  const formStatus = element('p', '', 'ssh-target-status muted');
  formStatus.setAttribute('role', 'status');

  const formActions = element('div', '', 'actions form-actions');
  const testAndSaveBtn = button('测试连接并保存', event => {
    if (testAndSaveBtn.type === 'submit' && event && typeof event.preventDefault === 'function') event.preventDefault();
    void handleTestAndSave();
  }, 'btn-primary');
  testAndSaveBtn.dataset.testid = 'ssh-target-test-save-btn';
  const saveOnlyBtn = button(target ? '保存更改（稍后测试）' : '先保存（稍后测试）', event => {
    if (saveOnlyBtn.type === 'submit' && event && typeof event.preventDefault === 'function') event.preventDefault();
    void handleSaveOnly();
  }, 'btn-secondary');
  saveOnlyBtn.dataset.testid = 'ssh-target-save-btn';

  if (isEditVerified) {
    formActions.append(saveOnlyBtn, testAndSaveBtn);
  } else {
    formActions.append(testAndSaveBtn, saveOnlyBtn);
  }

  const cancel = button('取消', () => {
    stopRelayPolling();
    clearSensitiveKeyInputs();
    onCancel();
  }, 'quiet');
  formActions.append(cancel);

  const syncActionButtons = () => {
    const customNow = isUsingCustomKey();
    const keyOrJumpMutated = customNow || isChangingJumpKeyInEdit();
    if (isLegacyPassword) {
      if (customNow) {
        testAndSaveBtn.hidden = false;
        testAndSaveBtn.type = 'submit';
        testAndSaveBtn.className = 'btn-primary';
        saveOnlyBtn.hidden = false;
        saveOnlyBtn.type = 'button';
        saveOnlyBtn.className = 'btn-secondary';
        saveOnlyBtn.textContent = '保存更改（稍后测试）';
      } else {
        testAndSaveBtn.hidden = true;
        testAndSaveBtn.type = 'button';
        saveOnlyBtn.hidden = false;
        saveOnlyBtn.type = 'submit';
        saveOnlyBtn.className = 'btn-primary';
        saveOnlyBtn.textContent = '生成密钥并保存';
      }
    } else if (isEditVerified) {
      testAndSaveBtn.hidden = false;
      saveOnlyBtn.hidden = false;
      if (keyOrJumpMutated) {
        testAndSaveBtn.type = 'submit';
        testAndSaveBtn.className = 'btn-primary';
        saveOnlyBtn.type = 'button';
        saveOnlyBtn.className = 'btn-secondary';
        saveOnlyBtn.textContent = '保存更改（稍后测试）';
      } else {
        saveOnlyBtn.type = 'submit';
        saveOnlyBtn.className = 'btn-primary';
        saveOnlyBtn.textContent = '保存更改';
        testAndSaveBtn.type = 'button';
        testAndSaveBtn.className = 'btn-secondary';
      }
    } else {
      testAndSaveBtn.hidden = false;
      testAndSaveBtn.type = 'submit';
      testAndSaveBtn.className = 'btn-primary';
      saveOnlyBtn.hidden = false;
      saveOnlyBtn.type = 'button';
      saveOnlyBtn.className = 'btn-secondary';
      saveOnlyBtn.textContent = target ? '保存更改（稍后测试）' : '先保存（稍后测试）';
    }
  };

  const setSubmitBusy = busy => {
    submitBusy = busy;
    if (testAndSaveBtn) testAndSaveBtn.disabled = busy;
    if (saveOnlyBtn) saveOnlyBtn.disabled = busy;
  };

  const currentRelayValue = () => (mode === 'relay' && relaySource === 'existing' ? (selectedRelayId || null) : null);

  const effectiveRelayHost = () => (relayTargetScope === 'local' ? '127.0.0.1' : relayHost.value.trim());

  const effectiveRelayJumpAddress = () => {
    if (relayTargetScope !== 'lan' || !relayUseJump.checked) return '';
    const u = relayJumpUser.value.trim();
    const h = relayJumpHost.value.trim();
    const p = Number(relayJumpPort.value.trim() || '22');
    if (!u || !h || !Number.isSafeInteger(p) || p < 1 || p > 65535) return '';
    const fh = h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
    return `${u}@${fh}:${p}`;
  };

  const currentNoDefaultLoopback = () => (
    mode === 'relay'
    && Boolean(noDefaultLoopbackCheckbox.checked)
    && !(relayTargetScope === 'local' && Number(relayPort.value.trim() || '22') === 22)
  );

  const currentAllowTarget = () => (mode === 'relay'
    ? sshRelayRequiredAllowTarget(
      effectiveRelayHost(),
      relayPort.value,
      effectiveRelayJumpAddress(),
      currentNoDefaultLoopback(),
    )
    : null);

  const composeRelayAddress = () => {
    const userRes = relayUsernameCheck.validate(true);
    if (!userRes.ok) return { ok: false, field: 'username', message: userRes.message };
    const hostRes = relayTargetScope === 'local'
      ? { ok: true, host: '127.0.0.1' }
      : relayHostCheck.validate(true);
    if (!hostRes.ok) return { ok: false, field: 'host', message: hostRes.message };
    const portRes = relayPortCheck.validate(true);
    if (!portRes.ok) return { ok: false, field: 'port', message: portRes.message };
    const formattedHost = hostRes.host.includes(':') ? `[${hostRes.host}]` : hostRes.host;
    return { ok: true, address: `${userRes.value}@${formattedHost}:${portRes.port}` };
  };

  const syncKeySection = () => {
    const customNow = isUsingCustomKey();
    const hasJump = hasJumpEnabled();

    if (isNormalEdit) {
      editKeepKeyBtn.setAttribute('aria-pressed', editKeyAction === 'keep' ? 'true' : 'false');
      editReplaceKeyBtn.setAttribute('aria-pressed', editKeyAction === 'replace' ? 'true' : 'false');
      editKeepKeyBtn.className = editKeyAction === 'keep' ? 'btn-secondary ssh-mode-btn is-active' : 'quiet ssh-mode-btn';
      editReplaceKeyBtn.className = editKeyAction === 'replace' ? 'btn-secondary ssh-mode-btn is-active' : 'quiet ssh-mode-btn';
      step2TitleEl.textContent = editKeyAction === 'replace' ? '上传或粘贴新的 SSH 私钥' : '目标机 SSH 密钥配置';
    } else {
      keyGenBtn.setAttribute('aria-pressed', keySource === 'generated' ? 'true' : 'false');
      keyCustomBtn.setAttribute('aria-pressed', keySource === 'custom' ? 'true' : 'false');
      keyGenBtn.className = keySource === 'generated' ? 'btn-secondary ssh-mode-btn is-active' : 'quiet ssh-mode-btn';
      keyCustomBtn.className = keySource === 'custom' ? 'btn-secondary ssh-mode-btn is-active' : 'quiet ssh-mode-btn';
      step2TitleEl.textContent = keySource === 'custom'
        ? '上传或粘贴自有 SSH 私钥'
        : (isLegacyPassword ? '切换为系统自动生成 SSH 密钥' : '配置目标机 SSH 公钥（已自动生成，无需先保存）');
    }

    if (customNow) {
      customJumpKeySection.hidden = !hasJump;
      if (hasJump && !customReuseJumpCheckbox.checked) {
        if (jumpKeyField.root.parentElement !== customJumpKeySlot) {
          customJumpKeySlot.replaceChildren(jumpKeyField.root);
        }
      } else if (customJumpKeySlot.childElementCount) {
        customJumpKeySlot.replaceChildren();
      }
      if (keyBodySlot.children.length !== 1 || keyBodySlot.children[0] !== customKeyCard) {
        keyBodySlot.replaceChildren(customKeyCard);
      }
    } else if (isLegacyPassword) {
      if (keyBodySlot.children.length !== 1 || keyBodySlot.children[0] !== legacyGenNote) {
        keyBodySlot.replaceChildren(legacyGenNote);
      }
    } else if (isNormalEdit) {
      const primaryCard = target?.key_source === 'custom' ? existingCustomCard : pubKeyBlock.root;
      if (hasJump) {
        if (editJumpKeepBtn) {
          for (const [btn, val] of [[editJumpKeepBtn, 'keep'], [editJumpReuseBtn, 'reuse'], [editJumpCustomBtn, 'custom']]) {
            const active = editJumpKeyMode === val;
            btn.setAttribute('aria-pressed', active ? 'true' : 'false');
            btn.className = active ? 'btn-secondary ssh-mode-btn is-active' : 'quiet ssh-mode-btn';
          }
        } else if (editJumpSeparateCheckbox) {
          editJumpSeparateCheckbox.checked = editJumpKeyMode === 'custom';
        }
        if (editJumpKeyMode === 'custom') {
          if (jumpKeyField.root.parentElement !== editKeepJumpSlot) {
            editKeepJumpSlot.replaceChildren(jumpKeyField.root);
          }
        } else if (editKeepJumpSlot.childElementCount) {
          editKeepJumpSlot.replaceChildren();
        }
        if (keyBodySlot.children.length !== 2 || keyBodySlot.children[0] !== primaryCard || keyBodySlot.children[1] !== editKeepJumpSection) {
          keyBodySlot.replaceChildren(primaryCard, editKeepJumpSection);
        }
      } else {
        if (editKeepJumpSlot.childElementCount) editKeepJumpSlot.replaceChildren();
        if (keyBodySlot.children.length !== 1 || keyBodySlot.children[0] !== primaryCard) {
          keyBodySlot.replaceChildren(primaryCard);
        }
      }
    } else {
      if (keyBodySlot.children.length !== 1 || keyBodySlot.children[0] !== pubKeyBlock.root) {
        keyBodySlot.replaceChildren(pubKeyBlock.root);
      }
    }

    const customCopy = customNow || isExistingCustomKeyKept();
    directJumpNote.textContent = customCopy
      ? '无需先单独登记跳板机；可在下方第 2 步选择跳板机共用目标机私钥，或为跳板机单独上传/粘贴私钥。'
      : '无需先单独登记跳板机；请将下方同一份系统生成的 SSH 公钥同时添加到跳板机与目标机的 authorized_keys。';
    relayJumpNote.textContent = customCopy
      ? '勾选后，生成的运行命令会自动放行该跳板机地址；可在下方第 2 步配置跳板机共用或独立私钥。'
      : '勾选后，生成的运行命令会自动放行该跳板机地址，请将下方第 2 步系统生成的 SSH 公钥同时添加到跳板机与目标机。';

    syncActionButtons();

    if (customNow) {
      securityNotice.textContent = '仅支持 SSH 密钥认证，不支持密码登录。当前为「上传或粘贴自有私钥」模式：您提供的私钥仅加密保存在控制面（AES-256-GCM），保存后不再回显，绝不进入项目电脑/助手电脑、日志或浏览器。';
      scopeHint.textContent = '上传或粘贴私钥后，推荐点击「测试连接并保存」现场验证连通性与主机指纹并一步启用；也可点击「' + saveOnlyBtn.textContent + '」先加密保存，稍后再测试启用。';
    } else if (isLegacyPassword) {
      securityNotice.textContent = '仅支持 SSH 密钥认证，不支持密码登录。当前为已停用的旧密码主机：可直接由系统自动生成专用 Ed25519 密钥对，或切换为「上传或粘贴自有私钥」迁入现有密钥。';
      scopeHint.textContent = '旧密码认证已停用，保存后将自动切换为系统生成密钥，配置公钥后即可测试启用；也可在上方切换为自有私钥直接测试启用。';
    } else if (isExistingCustomKeyKept()) {
      securityNotice.textContent = '仅支持 SSH 密钥认证，不支持密码登录。该主机已加密保存您上传的自有私钥（绝不进入容器或浏览器），可保持当前密钥不变、上传新私钥替换，或重新生成系统专用 Ed25519 密钥。';
      scopeHint.textContent = '保持当前密钥不变时可直接保存元信息变更；如修改了连接地址、跳板机或密钥，推荐点击「测试连接并保存」立即验证启用。';
    } else if (target) {
      securityNotice.textContent = '仅支持 SSH 密钥认证，不支持密码登录。专用 Ed25519 私钥由控制面加密保存（绝不进入容器或浏览器），可随时核对下方公钥、保存更改、上传自有私钥替换或直接测试连接。';
      scopeHint.textContent = '目标机已写入上方公钥（反向中转已上线）时，点击「测试连接并保存」即可一步验证指纹并启用；若暂未配置目标机，也可先保存、稍后再测试。';
    } else {
      securityNotice.textContent = '仅支持 SSH 密钥认证，不支持密码登录。系统已自动为您预生成专用 Ed25519 密钥对（私钥加密留在控制面，绝不进入容器或浏览器），也可在下方第 2 步切换为「上传或粘贴自有私钥」——配置完成后可直接「测试连接并保存」一步启用，也可先保存、稍后再测试。';
      scopeHint.textContent = '目标机已写入上方公钥（反向中转已上线）时，点击「测试连接并保存」即可一步验证指纹并启用；若暂未配置目标机，也可点击「先保存（稍后测试）」，随时再测试启用。';
    }
  };

  const syncPublicKeyBlock = () => {
    if (isLegacyPassword) return;
    const isRelay = mode === 'relay';
    const username = isRelay
      ? relayUsername.value.trim()
      : (sshRelayParseAddressParts(address.value)?.username || '');
    const hasJump = hasJumpEnabled();
    const jumpAddr = isRelay ? effectiveRelayJumpAddress() : jumpAddress.value.trim();
    if (isRelay && relayTargetScope === 'local') {
      pubKeyBlock.setOsAuto(selectedPlatform === 'windows-amd64' ? 'windows' : 'posix');
    }
    pubKeyBlock.update({
      authorizedKey: currentAuthorizedKey(),
      loading: !target && draftLoading,
      error: !target ? draftError : '',
      username,
      hasJump: hasJump && !isProvidingSeparateJumpKey() && !(isNormalEdit && target?.has_jump_private_key && editJumpKeyMode === 'keep'),
      jumpAddress: jumpAddr,
    });
  };

  const syncRelayPolling = selectedOnline => {
    const shouldPoll = mode === 'relay'
      && relaySource === 'existing'
      && Boolean(selectedRelayId)
      && !selectedOnline
      && isLive()
      && form.isConnected !== false;
    if (!shouldPoll) {
      stopRelayPolling();
      return;
    }
    if (relayPollTimer === null) {
      relayPollTimer = setInterval(() => {
        if (!isLive() || form.isConnected === false || mode !== 'relay' || !selectedRelayId) {
          stopRelayPolling();
          return;
        }
        if (relayLoading) return;
        void loadRelayResources(true, true).catch(() => {});
      }, 4000);
    }
  };

  let lastRelaySelectKey = null;
  let lastRelayStatusKey = null;
  let hydratedRelayNodeId = null;
  let relayPolicyDirty = false;
  let justCreatedRelayNodeId = null;

  const isPendingFreshRelay = selected => Boolean(
    selected
    && selected.id === justCreatedRelayNodeId
    && !(selected.connected || selected.ws_connected || selected.status === 'online')
    && selected.status !== 'offline',
  );

  const hydrateRelayPolicyIfNeeded = selected => {
    if (!selected || relaySource !== 'existing') {
      hydratedRelayNodeId = null;
      savedPolicySummary.hidden = true;
      clearAllowTargetsWrap.hidden = true;
      resetPolicyActions.hidden = true;
      return;
    }
    const isExistingPaired = !isPendingFreshRelay(selected);
    clearAllowTargetsWrap.hidden = !isExistingPaired;
    resetPolicyActions.hidden = !isExistingPaired;
    const saved = sshExtractRelayPolicy(selected);
    if (saved) {
      savedPolicySummary.textContent = `当前中转已生效策略：${sshFormatRelayPolicySummary(saved)}`;
      savedPolicySummary.hidden = false;
    } else {
      savedPolicySummary.hidden = true;
    }
    if (hydratedRelayNodeId !== selected.id) {
      hydratedRelayNodeId = selected.id;
      if (isExistingPaired && saved) {
        extraCidrs.value = saved.allowCidrs.join(', ');
        noDefaultLoopbackCheckbox.checked = saved.noDefaultLoopback;
        relayLogFile.value = saved.isDefaultLog ? '' : saved.logFile;
        clearAllowTargetsCheckbox.checked = false;
        relayPolicyDirty = false;
      } else if (isExistingPaired) {
        clearAllowTargetsCheckbox.checked = false;
        relayPolicyDirty = false;
      }
    }
  };

  const computeRelayCommandPatch = selected => {
    const targetSpec = currentAllowTarget();
    const formCidrs = sshRelayParseCidrsInput(extraCidrs.value);
    const formNoLoopback = currentNoDefaultLoopback();
    const formLog = relayLogFile.value.trim();

    if (relaySource === 'new' || !selected || isPendingFreshRelay(selected)) {
      return {
        allowTarget: null,
        allowTargets: targetSpec ? [targetSpec] : [],
        addAllowTargets: [],
        clearAllowTargets: false,
        allowCidrs: formCidrs,
        clearAllowCidrs: false,
        noDefaultLoopback: formNoLoopback,
        explicitLoopback: false,
        logFile: formLog,
        defaultLogFile: false,
        applyPolicy: false,
      };
    }

    const saved = sshExtractRelayPolicy(selected);
    const clearTargets = Boolean(clearAllowTargetsCheckbox.checked);
    const cidrsChanged = saved
      ? JSON.stringify([...formCidrs].sort()) !== JSON.stringify([...saved.allowCidrs].sort())
      : formCidrs.length > 0;
    const loopbackChanged = saved
      ? formNoLoopback !== saved.noDefaultLoopback
      : formNoLoopback;
    const savedCustomLog = saved && !saved.isDefaultLog ? saved.logFile : '';
    const logChanged = formLog !== savedCustomLog;
    const targetMissing = Boolean(targetSpec && saved && !saved.allowTargets.includes(targetSpec));
    const needsApply = relayPolicyDirty || clearTargets || cidrsChanged || loopbackChanged || logChanged || targetMissing;

    if (!needsApply) {
      return {
        allowTarget: null,
        allowTargets: [],
        addAllowTargets: targetSpec ? [targetSpec] : [],
        clearAllowTargets: false,
        allowCidrs: [],
        clearAllowCidrs: false,
        noDefaultLoopback: false,
        explicitLoopback: false,
        logFile: '',
        defaultLogFile: false,
        applyPolicy: false,
      };
    }

    return {
      allowTarget: null,
      allowTargets: [],
      addAllowTargets: targetSpec ? [targetSpec] : [],
      clearAllowTargets: clearTargets,
      allowCidrs: formCidrs,
      clearAllowCidrs: formCidrs.length === 0,
      noDefaultLoopback: formNoLoopback,
      explicitLoopback: !formNoLoopback,
      logFile: formLog,
      defaultLogFile: formLog === '',
      applyPolicy: true,
    };
  };

  const renderRelaySelection = () => {
    const selectEntries = [];
    if (!relayNodes.length) {
      selectEntries.push([relayLoading ? '正在加载中转节点…' : '暂无反向中转节点', '']);
    } else {
      selectEntries.push(['请选择已有反向中转…', '']);
      for (const node of relayNodes) {
        const [stLabel] = sshRelayStatusBadgeInfo(node.status, node.connected || node.ws_connected);
        selectEntries.push([`${node.name}（${node.id} · ${stLabel}）`, node.id]);
      }
    }
    if (selectedRelayId && !relayNodes.some(n => n.id === selectedRelayId)) {
      selectEntries.push([`${selectedRelayId}（未找到或已撤销）`, selectedRelayId]);
    }
    const selectKey = JSON.stringify(selectEntries);
    if (selectKey !== lastRelaySelectKey) {
      lastRelaySelectKey = selectKey;
      relaySelect.replaceChildren();
      for (const [label, value] of selectEntries) {
        relaySelect.add(new Option(label, value));
      }
    }
    if (relaySelect.value !== (selectedRelayId || '')) {
      relaySelect.value = selectedRelayId || '';
    }

    const hasExistingNodes = relayNodes.length > 0 || Boolean(selectedRelayId);
    relaySourceWrap.hidden = !hasExistingNodes;
    if (!hasExistingNodes && relayLoaded) relaySource = 'new';

    relaySourceNewBtn.setAttribute('aria-pressed', relaySource === 'new' ? 'true' : 'false');
    relaySourceExistingBtn.setAttribute('aria-pressed', relaySource === 'existing' ? 'true' : 'false');
    relaySourceNewBtn.className = relaySource === 'new' ? 'btn-secondary ssh-mode-btn is-active' : 'quiet ssh-mode-btn';
    relaySourceExistingBtn.className = relaySource === 'existing' ? 'btn-secondary ssh-mode-btn is-active' : 'quiet ssh-mode-btn';

    newRelayNameField.hidden = relaySource !== 'new';
    relayPickerRow.hidden = relaySource !== 'existing';

    const selected = relaySource === 'existing' ? (relayNodes.find(n => n.id === selectedRelayId) || null) : null;
    relayDeleteBtn.disabled = deletingRelay || !selected;
    const online = Boolean(selected && (selected.connected || selected.ws_connected || selected.status === 'online'));
    hydrateRelayPolicyIfNeeded(selected);
    const policyPatch = computeRelayCommandPatch(selected);

    const tokenForSelected = selected && issuedRelayNodeId === selected.id ? issuedRelayToken : null;
    generateCmdBtn.textContent = relaySource === 'new'
      ? '生成完整运行命令'
      : (tokenForSelected
        ? '重签令牌并更新命令'
        : (online || selected?.status === 'offline' ? '重签令牌并生成完整命令' : '生成完整运行命令'));
    generateRow.hidden = Boolean(selected && online && !tokenForSelected);

    const customKeyModeNow = isUsingCustomKey() || isExistingCustomKeyKept();
    const statusKey = JSON.stringify([
      relaySource,
      selected?.id || null,
      selectedRelayId || null,
      selected?.status || null,
      online,
      Boolean(tokenForSelected),
      policyPatch.applyPolicy,
      customKeyModeNow,
    ]);
    if (statusKey !== lastRelayStatusKey) {
      lastRelayStatusKey = statusKey;
      relayNodeStatusHost.replaceChildren();
      if (selected) {
        const [label, tone] = sshRelayStatusBadgeInfo(selected.status, online);
        relayNodeStatusHost.append(
          badge(label, tone),
          element(
            'span',
            online
              ? (policyPatch.applyPolicy
                ? '中转已在线，但上方运行策略或目标白名单已变更；请在目标主机执行下方重启命令使新策略生效。'
                : (customKeyModeNow
                  ? '中转已在线。上传或粘贴自有私钥后，可直接点击下方「测试连接并保存」一步验证启用（或先保存、稍后测试）。'
                  : '中转已在线。确认已在目标机配置上方第 2 步公钥后，可直接点击下方「测试连接并保存」一步启用（或先保存、稍后测试）。'))
              : (tokenForSelected
                ? (customKeyModeNow
                  ? '等待目标主机执行下方完整命令连回控制面（连上后将自动刷新状态）；上线后即可使用自有私钥「测试连接并保存」，也可先点击「先保存（稍后测试）」。'
                  : '等待目标主机执行下方完整命令连回控制面（连上后将自动刷新状态）；上线并配好公钥即可「测试连接并保存」，也可先点击「先保存（稍后测试）」。')
                : '该中转尚未在线；可直接启动已配对的中转，或点击上方按钮生成完整运行命令。'),
            'muted',
          ),
        );
      } else if (relaySource === 'existing' && selectedRelayId) {
        relayNodeStatusHost.append(badge('节点缺失或已撤销', 'danger'), element('span', '请改选其他中转或切换为「新建反向中转」。', 'muted'));
      }
    }

    const authKey = customKeyModeNow ? '' : currentAuthorizedKey();
    downloadSection.update({
      catalog: binariesCatalog,
      selectedPlatform,
      pairingToken: tokenForSelected,
      hasNode: Boolean(selected),
      nodeId: selected?.id || null,
      nodeOnline: online,
      nodeStatus: selected?.status || null,
      background: relayRunMode === 'background',
      canIncludePubkey: relayTargetScope === 'local' && !customKeyModeNow && Boolean(authKey),
      includePubkey: customKeyModeNow ? false : relayIncludePubkey,
      authorizedKey: authKey,
      ...policyPatch,
    });

    const foldInstall = Boolean(selected && online && !tokenForSelected && !policyPatch.applyPolicy);
    if (foldInstall) {
      relayInstallFold.hidden = false;
      if (downloadSection.root.parentElement !== relayInstallFoldBody) {
        relayInstallFoldBody.append(downloadSection.root);
      }
    } else {
      relayInstallFold.hidden = true;
      if (downloadSection.root.parentElement !== relayDownloadSlot) {
        relayDownloadSlot.append(downloadSection.root);
      }
    }

    syncRelayPolling(online);
  };

  relaySelect.addEventListener('change', () => {
    selectedRelayId = relaySelect.value || '';
    renderRelaySelection();
    syncFormState();
  });

  const loadRelayResources = async (force = false, silent = false) => {
    if (relayLoading && !force) return;
    const version = ++relayLoadRevision;
    const hadLoaded = relayLoaded;
    const prevSelected = relayNodes.find(n => n.id === selectedRelayId) || null;
    const wasOnline = Boolean(prevSelected && (prevSelected.connected || prevSelected.ws_connected || prevSelected.status === 'online'));
    relayLoading = true;
    if (!silent) renderRelaySelection();
    try {
      const [nodesRes, binsRes] = await Promise.all([
        api('/api/nodes'),
        binariesCatalog && silent ? Promise.resolve(null) : api('/api/relay-binaries').catch(() => null),
      ]);
      if (version !== relayLoadRevision || !isLive()) return;
      const allNodes = Array.isArray(nodesRes?.nodes) ? nodesRes.nodes : [];
      relayNodes = allNodes.filter(n => n.driver === 'relay' && n.status !== 'revoked');
      if (binsRes && typeof binsRes === 'object') binariesCatalog = binsRes;
      if (!selectedRelayId && relayNodes.length === 1 && target) {
        selectedRelayId = relayNodes[0].id;
      }
      relayLoaded = true;
      const nowSelected = relayNodes.find(n => n.id === selectedRelayId) || null;
      const nowOnline = Boolean(nowSelected && (nowSelected.connected || nowSelected.ws_connected || nowSelected.status === 'online'));
      if (nowSelected && nowOnline && justCreatedRelayNodeId === nowSelected.id) {
        justCreatedRelayNodeId = null;
        hydratedRelayNodeId = null;
        if (issuedRelayNodeId === nowSelected.id) {
          issuedRelayToken = null;
          issuedRelayNodeId = null;
        }
      }
      if (hadLoaded && nowSelected && nowOnline && !wasOnline && lastOnlineNodeId !== nowSelected.id) {
        lastOnlineNodeId = nowSelected.id;
        if (issuedRelayNodeId === nowSelected.id) {
          issuedRelayToken = null;
          issuedRelayNodeId = null;
        }
        sshTargetAnnounce(relayPanelStatus, `反向中转「${nowSelected.name}」已上线。`, false);
      }
    } finally {
      if (version === relayLoadRevision) {
        relayLoading = false;
        if (isLive()) {
          renderRelaySelection();
          syncFormState();
        }
      }
    }
  };

  function setRelaySource(nextSource) {
    if (relaySource === nextSource) return;
    relaySource = nextSource;
    if (nextSource === 'existing' && !selectedRelayId && relayNodes.length === 1) {
      selectedRelayId = relayNodes[0].id;
    }
    renderRelaySelection();
    syncFormState();
  }

  function setRelayScope(nextScope) {
    if (relayTargetScope === nextScope) return;
    relayTargetScope = nextScope;
    if (nextScope === 'local') {
      relayHostCheck.clear();
      relayJumpHostCheck.clear();
      relayJumpPortCheck.clear();
      relayJumpUserCheck.clear();
    }
    syncFormState();
  }

  function setRunMode(nextRunMode) {
    if (relayRunMode === nextRunMode) return;
    relayRunMode = nextRunMode;
    syncFormState();
  }

  const syncFormState = () => {
    const isRelay = mode === 'relay';
    directModeBtn.setAttribute('aria-pressed', isRelay ? 'false' : 'true');
    relayModeBtn.setAttribute('aria-pressed', isRelay ? 'true' : 'false');
    directModeBtn.className = isRelay ? 'quiet ssh-mode-btn' : 'btn-secondary ssh-mode-btn is-active';
    relayModeBtn.className = isRelay ? 'btn-secondary ssh-mode-btn is-active' : 'quiet ssh-mode-btn';

    directSection.hidden = isRelay;
    relayPanel.hidden = !isRelay;
    address.required = !isRelay;
    relayUsername.required = isRelay;

    const targetPubSlot = isRelay ? relayPubKeySlot : directPubKeySlot;
    if (pubKeyStepSection.parentElement !== targetPubSlot) {
      targetPubSlot.replaceChildren(pubKeyStepSection);
    }
    syncKeySection();
    syncPublicKeyBlock();

    if (isRelay) {
      if (relaySource === 'new') {
        if (aliasField.parentElement !== relayAliasSlot || newRelayNameField.parentElement !== relayAliasSlot) {
          relayAliasSlot.replaceChildren(aliasField, newRelayNameField);
        }
        relayAliasSlot.className = 'field-grid';
      } else {
        if (aliasField.parentElement !== relayAliasSlot || relayAliasSlot.children.length !== 1) {
          relayAliasSlot.replaceChildren(aliasField);
        }
        relayAliasSlot.className = 'ssh-single-field-slot';
      }
      const isLan = relayTargetScope === 'lan';
      localScopeBtn.setAttribute('aria-pressed', isLan ? 'false' : 'true');
      lanScopeBtn.setAttribute('aria-pressed', isLan ? 'true' : 'false');
      localScopeBtn.className = isLan ? 'quiet ssh-mode-btn' : 'btn-secondary ssh-mode-btn is-active';
      lanScopeBtn.className = isLan ? 'btn-secondary ssh-mode-btn is-active' : 'quiet ssh-mode-btn';

      if (isLan) {
        if (relayHostField.parentElement !== relayTargetGrid || relayTargetGrid.children.length !== 3) {
          relayTargetGrid.replaceChildren(relayHostField, relayPortField, relayUsernameField);
        }
        relayHost.required = true;
        relayUseJumpWrap.hidden = false;
        relayJumpBox.hidden = !relayUseJump.checked;
        relayScopeHint.textContent = '中转程序将作为内网入口转发到上述局域网机器，生成的运行命令会自动附带 --allow-target 白名单参数。';
      } else {
        if (relayUsernameField.parentElement !== relayTargetGrid || relayTargetGrid.children.length !== 2) {
          relayTargetGrid.replaceChildren(relayUsernameField, relayPortField);
        }
        relayHost.required = false;
        relayUseJumpWrap.hidden = true;
        relayJumpBox.hidden = true;
        const pVal = Number(relayPort.value.trim() || '22');
        relayScopeHint.textContent = pVal !== 22
          ? `将连接中转机本机 127.0.0.1:${pVal}，生成的运行命令会自动附带 --allow-target '127.0.0.1:${pVal}'。`
          : '将直接连接运行 bot-ssh-relay 的本机 SSH（127.0.0.1:22），采用最小权限白名单。';
      }

      for (const { spec, btn } of platformButtons) {
        const active = spec.platform === selectedPlatform;
        btn.className = active ? 'btn-secondary ssh-platform-btn is-active' : 'quiet ssh-platform-btn';
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }

      const isBg = relayRunMode === 'background';
      bgRunBtn.setAttribute('aria-pressed', isBg ? 'true' : 'false');
      fgRunBtn.setAttribute('aria-pressed', isBg ? 'false' : 'true');
      bgRunBtn.className = isBg ? 'btn-secondary ssh-mode-btn is-active' : 'quiet ssh-mode-btn';
      fgRunBtn.className = isBg ? 'quiet ssh-mode-btn' : 'btn-secondary ssh-mode-btn is-active';

      const defaultLogPreview = sshRelayDefaultLogPath(selectedPlatform, relaySource === 'existing' ? selectedRelayId : null);
      relayLogFile.placeholder = isBg
        ? `留空自动使用 ${defaultLogPreview}`
        : `前台模式可选写日志文件，如 ${defaultLogPreview}`;

      const localDefault22 = !isLan && Number(relayPort.value.trim() || '22') === 22;
      noDefaultLoopbackCheckbox.disabled = localDefault22;
      if (localDefault22 && noDefaultLoopbackCheckbox.checked) {
        noDefaultLoopbackCheckbox.checked = false;
      }

      const selected = relaySource === 'existing' ? (relayNodes.find(n => n.id === selectedRelayId) || null) : null;
      const online = Boolean(selected && (selected.connected || selected.ws_connected || selected.status === 'online'));
      const policyPatch = computeRelayCommandPatch(selected);
      const customKeyModeNow = isUsingCustomKey() || isExistingCustomKeyKept();
      const authKey = customKeyModeNow ? '' : currentAuthorizedKey();
      downloadSection.update({
        selectedPlatform,
        background: isBg,
        canIncludePubkey: !isLan && !customKeyModeNow && Boolean(authKey),
        includePubkey: customKeyModeNow ? false : relayIncludePubkey,
        authorizedKey: authKey,
        ...policyPatch,
      });
      if (selected && online) {
        const tokenForSelected = issuedRelayNodeId === selected.id ? issuedRelayToken : null;
        const foldInstall = Boolean(!tokenForSelected && !policyPatch.applyPolicy);
        if (foldInstall) {
          relayInstallFold.hidden = false;
          if (downloadSection.root.parentElement !== relayInstallFoldBody) {
            relayInstallFoldBody.append(downloadSection.root);
          }
        } else {
          relayInstallFold.hidden = true;
          if (downloadSection.root.parentElement !== relayDownloadSlot) {
            relayDownloadSlot.append(downloadSection.root);
          }
        }
      }
    } else {
      stopRelayPolling();
      if (aliasField.parentElement !== directBasicGrid) {
        directBasicGrid.replaceChildren(aliasField, addressField);
      }
      directJumpBox.hidden = !directUseJump.checked;
    }
  };

  function setMode(nextMode) {
    if (mode === nextMode) return;
    if (nextMode === 'relay' && !relayUsername.value.trim()) {
      const parsed = sshRelayParseAddressParts(address.value);
      if (parsed?.username) relayUsername.value = parsed.username;
    }
    if (nextMode === 'relay') {
      addressCheck.clear();
      jumpAddressCheck.clear();
    } else {
      relayHostCheck.clear();
      relayPortCheck.clear();
      relayUsernameCheck.clear();
      relayJumpHostCheck.clear();
      relayJumpPortCheck.clear();
      relayJumpUserCheck.clear();
    }
    mode = nextMode;
    sshTargetAnnounce(formStatus, '', false);
    syncFormState();
    if (mode === 'relay') {
      if (!relayLoaded) {
        void loadRelayResources(false, false).catch(err => {
          if (isLive()) sshTargetAnnounce(relayPanelStatus, '加载反向中转信息失败：' + sshTargetErrorText(err), true);
        });
      } else {
        renderRelaySelection();
      }
    }
  }

  const onCoreFieldEdit = () => {
    sshTargetAnnounce(formStatus, '', false);
    syncFormState();
  };
  for (const ctrl of [
    alias, address, jumpAddress, relayUsername, relayHost, relayPort,
    relayJumpHost, relayJumpPort, relayJumpUser,
  ]) {
    ctrl.addEventListener('input', onCoreFieldEdit);
    ctrl.addEventListener('change', onCoreFieldEdit);
  }
  const onPolicyControlEdit = () => {
    const selected = relaySource === 'existing' ? (relayNodes.find(n => n.id === selectedRelayId) || null) : null;
    if (selected && !isPendingFreshRelay(selected)) {
      relayPolicyDirty = true;
    }
    syncFormState();
    renderRelaySelection();
  };
  for (const ctrl of [relayLogFile, extraCidrs]) {
    ctrl.addEventListener('input', onPolicyControlEdit);
    ctrl.addEventListener('change', onPolicyControlEdit);
  }
  directUseJump.addEventListener('change', () => {
    if (!directUseJump.checked) jumpAddressCheck.clear();
    syncFormState();
  });
  relayUseJump.addEventListener('change', () => {
    if (!relayUseJump.checked) {
      relayJumpHostCheck.clear();
      relayJumpPortCheck.clear();
      relayJumpUserCheck.clear();
    }
    syncFormState();
  });
  noDefaultLoopbackCheckbox.addEventListener('change', onPolicyControlEdit);
  clearAllowTargetsCheckbox.addEventListener('change', onPolicyControlEdit);

  const children = [
    element(headingLevel, (target ? '编辑' : '新增') + scopeLabel, headingLevel === 'h3' ? 'card-sub' : ''),
    securityNotice,
  ];
  if (target?.legacy_password) {
    children.push(element('p', '当前记录为已停用的旧密码配置，点击「生成密钥并保存」后系统将自动生成专用 Ed25519 密钥对并展示公钥配置指引。', 'view-error'));
  }
  children.push(modeWrap, directSection, relayPanel, untrusted, scopeHint, formStatus, formActions);
  form.append(...children);

  syncFormState();
  if (!target) void loadDraftKey();
  if (mode === 'relay') {
    void loadRelayResources(false, false).catch(err => {
      if (isLive()) sshTargetAnnounce(relayPanelStatus, '加载反向中转信息失败：' + sshTargetErrorText(err), true);
    });
  }

  const validateFormInputs = () => {
    const aliasRes = aliasCheck.validate(true);
    if (!aliasRes.ok) {
      sshTargetAnnounce(formStatus, aliasRes.message, true);
      alias.focus();
      return { ok: false };
    }
    const aliasVal = aliasRes.value;

    let addressVal = '';
    let jumpAddressVal = '';
    const relayVal = currentRelayValue();

    if (mode === 'relay') {
      const composed = composeRelayAddress();
      if (!composed.ok) {
        sshTargetAnnounce(formStatus, composed.message, true);
        (composed.field === 'username' ? relayUsername : composed.field === 'port' ? relayPort : relayHost).focus();
        return { ok: false };
      }
      addressVal = composed.address;
      if (relayTargetScope === 'lan' && relayUseJump.checked) {
        const jhRes = relayJumpHostCheck.validate(true);
        if (!jhRes.ok) {
          sshTargetAnnounce(formStatus, jhRes.message, true);
          relayJumpHost.focus();
          return { ok: false };
        }
        const jpRes = relayJumpPortCheck.validate(true);
        if (!jpRes.ok) {
          sshTargetAnnounce(formStatus, jpRes.message, true);
          relayJumpPort.focus();
          return { ok: false };
        }
        const juRes = relayJumpUserCheck.validate(true);
        if (!juRes.ok) {
          sshTargetAnnounce(formStatus, juRes.message, true);
          relayJumpUser.focus();
          return { ok: false };
        }
        const formattedJumpHost = jhRes.host.includes(':') ? `[${jhRes.host}]` : jhRes.host;
        jumpAddressVal = `${juRes.value}@${formattedJumpHost}:${jpRes.port}`;
      }
      if (relaySource === 'existing' && !relayVal) {
        sshTargetAnnounce(formStatus, '请选择一个反向中转节点，或切换为「新建反向中转」。', true);
        relaySelect.focus();
        return { ok: false };
      }
    } else {
      const addrRes = addressCheck.validate(true);
      if (!addrRes.ok) {
        sshTargetAnnounce(formStatus, addrRes.message, true);
        address.focus();
        return { ok: false };
      }
      addressVal = address.value.trim();
      if (directUseJump.checked) {
        const jumpRes = jumpAddressCheck.validate(true);
        if (!jumpRes.ok) {
          sshTargetAnnounce(formStatus, jumpRes.message, true);
          jumpAddress.focus();
          return { ok: false };
        }
        jumpAddressVal = jumpAddress.value.trim();
      }
    }
    return { ok: true, aliasVal, addressVal, jumpAddressVal, relayVal };
  };

  const buildSaveRelayContext = relayVal => {
    if (mode !== 'relay' || !relayVal) return null;
    const shaByPlatform = new Map(
      (Array.isArray(binariesCatalog?.binaries) ? binariesCatalog.binaries : [])
        .filter(b => b.available && b.sha256)
        .map(b => [b.platform, b.sha256]),
    );
    const selectedForSave = relayNodes.find(n => n.id === relayVal) || null;
    const savePolicyPatch = computeRelayCommandPatch(selectedForSave);
    return {
      platform: selectedPlatform,
      pairingToken: issuedRelayNodeId === relayVal ? issuedRelayToken : null,
      background: relayRunMode === 'background',
      ...savePolicyPatch,
      shaByPlatform,
    };
  };

  const buildKeyPayload = forProbe => {
    const customTarget = isUsingCustomKey();
    const hasJump = hasJumpEnabled();
    const payload = {};
    if (customTarget) {
      const tVal = targetKeyField.validate(true, '目标主机私钥');
      if (!tVal.ok) return { ok: false, message: tVal.message, focusEl: tVal.focusEl };
      payload.private_key = tVal.privateKey;
      if (tVal.passphrase) payload.private_key_passphrase = tVal.passphrase;
      if (target && forProbe) payload.target_id = target.id;
    } else if (!target) {
      if (forProbe) {
        if (draftLoading) return { ok: false, message: '正在生成预置 SSH 公钥，请稍候片刻再测试。' };
        if (!draftKeyToken) return { ok: false, message: '尚未生成预置 SSH 公钥，请点击第 2 步「重试生成公钥」或先保存配置。' };
        payload.draft_key_token = draftKeyToken;
      } else if (draftKeyToken) {
        payload.draft_key_token = draftKeyToken;
      }
    } else if (forProbe) {
      payload.target_id = target.id;
    }

    if (hasJump) {
      if (isProvidingSeparateJumpKey()) {
        const jVal = jumpKeyField.validate(true, '跳板机私钥');
        if (!jVal.ok) return { ok: false, message: jVal.message, focusEl: jVal.focusEl };
        payload.reuse_target_key_for_jump = false;
        payload.jump_private_key = jVal.privateKey;
        if (jVal.passphrase) payload.jump_private_key_passphrase = jVal.passphrase;
      } else if (isExplicitReuseJump()) {
        payload.reuse_target_key_for_jump = true;
      }
    }
    return { ok: true, payload, customKey: customTarget || isExistingCustomKeyKept() };
  };

  const focusKeyErrorIfNeeded = err => {
    const code = String(err?.code || err?.message || '');
    const fieldName = String(err?.field || '');
    const text = sshTargetErrorText(err);
    if (code === 'ssh_alias_in_use' || (code === 'invalid_ssh_target' && fieldName === 'alias')) {
      aliasCheck.setExternalError(text);
      alias.focus();
      return;
    }
    if (code === 'invalid_ssh_target') {
      if (fieldName === 'address') {
        if (mode === 'relay') {
          relayUsername.focus();
        } else {
          addressCheck.setExternalError(text);
          address.focus();
        }
        return;
      }
      if (fieldName === 'jump_address') {
        if (mode === 'relay') {
          relayJumpHost.focus();
        } else {
          jumpAddressCheck.setExternalError(text);
          jumpAddress.focus();
        }
        return;
      }
      if (fieldName === 'relay_node') {
        relaySelect.focus();
        return;
      }
      if (fieldName === 'private_key_passphrase') {
        targetKeyField.focusPassphrase();
        return;
      }
      if (fieldName === 'jump_private_key_passphrase') {
        jumpKeyField.focusPassphrase();
        return;
      }
    }
    if (code === 'ssh_private_key_passphrase_required' || code === 'ssh_private_key_passphrase_invalid') {
      if (fieldName === 'jump_private_key' || fieldName === 'jump_private_key_passphrase') {
        jumpKeyField.focusPassphrase();
      } else {
        targetKeyField.focusPassphrase();
      }
    } else if (code === 'invalid_ssh_credential') {
      if (fieldName === 'jump_private_key') jumpKeyField.focusKey();
      else if (isUsingCustomKey()) targetKeyField.focusKey();
    }
  };

  async function handleTestAndSave() {
    if (submitBusy) return;
    sshTargetAnnounce(formStatus, '', false);

    const validated = validateFormInputs();
    if (!validated.ok) return;
    const { aliasVal, addressVal, jumpAddressVal, relayVal } = validated;

    if (mode === 'relay' && !relayVal) {
      sshTargetAnnounce(formStatus, '请先在第 3 步点击「生成完整运行命令」并在目标主机启动反向中转，待显示「中转在线」后再测试；或点击「先保存（稍后测试）」。', true);
      generateCmdBtn.focus();
      return;
    }
    const keyRes = buildKeyPayload(true);
    if (!keyRes.ok) {
      sshTargetAnnounce(formStatus, keyRes.message, true);
      if (keyRes.focusEl && typeof keyRes.focusEl.focus === 'function') keyRes.focusEl.focus();
      return;
    }

    setSubmitBusy(true);
    try {
      sshTargetAnnounce(formStatus, relayVal ? '正在经反向中转测试 SSH 连接并核验密钥…' : '正在从控制面测试 SSH 连接并核验密钥…', false);
      const probeBody = {
        ...keyRes.payload,
        address: addressVal,
        jump_address: jumpAddressVal || null,
        relay_node: relayVal,
      };
      const probeReply = await api(`${basePath}/probe`, 'POST', probeBody);
      if (!isLive()) return;
      if (!probeReply?.ok || !probeReply?.probe_token) {
        const hint = sshTargetErrorText({ code: probeReply?.error || 'ssh_connect_failed' });
        sshTargetAnnounce(
          formStatus,
          '测试失败：' + hint + (!target ? '（也可先点击「先保存（稍后测试）」保存草稿）' : ''),
          true,
        );
        return;
      }

      const selectedNode = relayVal ? relayNodes.find(n => n.id === relayVal) : null;
      const details = [];
      if (relayVal) {
        details.push(`反向中转节点：${selectedNode?.name ? `${selectedNode.name}（${relayVal}）` : relayVal}`);
      }
      if (probeReply.jump) {
        details.push(`跳板主机：${probeReply.jump.address}`);
        details.push(`跳板公钥算法：${probeReply.jump.host_key_algorithm}`);
        details.push(`跳板公钥指纹：${probeReply.jump.host_key_sha256}`);
      }
      if (probeReply.target) {
        details.push(`目标主机：${probeReply.target.address}`);
        details.push(`目标公钥算法：${probeReply.target.host_key_algorithm}`);
        details.push(`目标公钥指纹：${probeReply.target.host_key_sha256}`);
      }

      const confirmed = await askConfirm({
        title: '确认 SSH 主机公钥指纹并保存启用',
        body: [
          '控制面连接测试与公钥认证已通过。请核对以下主机公钥指纹，确认无误后保存并正式启用：',
          details,
          '确认后将固化上述指纹并立即启用；容器内仅可见别名，统一经控制面隧道连接，不暴露真实地址与私钥。',
        ],
        action: '确认指纹并保存启用',
      });
      if (!isLive()) return;
      if (!confirmed) {
        sshTargetAnnounce(formStatus, '已取消指纹确认，可随时重新点击「测试连接并保存」，或先保存草稿。', false);
        return;
      }

      const saveKeyRes = buildKeyPayload(false);
      if (!saveKeyRes.ok) {
        sshTargetAnnounce(formStatus, saveKeyRes.message, true);
        if (saveKeyRes.focusEl && typeof saveKeyRes.focusEl.focus === 'function') saveKeyRes.focusEl.focus();
        return;
      }
      const saveBody = {
        alias: aliasVal,
        address: addressVal,
        jump_address: jumpAddressVal || null,
        relay_node: relayVal,
        allow_untrusted_pr: untrusted.querySelector('input').checked,
        probe_token: probeReply.probe_token,
        ...saveKeyRes.payload,
      };
      const relayContext = buildSaveRelayContext(relayVal);
      stopRelayPolling();
      await onSave(saveBody, { relayContext, verifiedOnSave: true, customKey: saveKeyRes.customKey });
      clearSensitiveKeyInputs();
    } catch (err) {
      if (isLive()) {
        sshTargetAnnounce(formStatus, sshTargetErrorText(err), true);
        focusKeyErrorIfNeeded(err);
      }
    } finally {
      if (isLive()) setSubmitBusy(false);
    }
  }

  async function handleSaveOnly() {
    if (submitBusy) return;
    sshTargetAnnounce(formStatus, '', false);

    const validated = validateFormInputs();
    if (!validated.ok) return;
    let { aliasVal, addressVal, jumpAddressVal, relayVal } = validated;

    const keyRes = buildKeyPayload(false);
    if (!keyRes.ok) {
      sshTargetAnnounce(formStatus, keyRes.message, true);
      if (keyRes.focusEl && typeof keyRes.focusEl.focus === 'function') keyRes.focusEl.focus();
      return;
    }

    setSubmitBusy(true);
    try {
      // If user chose「新建反向中转」and saved directly before clicking「生成完整运行命令」, create the relay node seamlessly.
      if (mode === 'relay' && relaySource === 'new' && !relayVal) {
        const name = newRelayName.value.trim() || aliasVal || `ssh-relay-${relayNodes.length + 1}`;
        const createdNode = await api('/api/nodes', 'POST', { name, driver: 'relay', ttl_minutes: 60 });
        if (!isLive()) return;
        if (createdNode?.node?.id) {
          relayNodes = [createdNode.node, ...relayNodes.filter(n => n.id !== createdNode.node.id)];
          selectedRelayId = createdNode.node.id;
          justCreatedRelayNodeId = createdNode.node.id;
          relaySource = 'existing';
          relayVal = createdNode.node.id;
          issuedRelayNodeId = createdNode.node.id;
          issuedRelayToken = createdNode.pairing_token || null;
          if (onRelaysChanged) void Promise.resolve(onRelaysChanged({ action: 'created', nodeId: createdNode.node.id })).catch(() => {});
        }
      }

      const saveBody = {
        alias: aliasVal,
        address: addressVal,
        jump_address: jumpAddressVal || null,
        relay_node: relayVal,
        allow_untrusted_pr: untrusted.querySelector('input').checked,
        ...keyRes.payload,
      };
      const relayContext = buildSaveRelayContext(relayVal);

      stopRelayPolling();
      await onSave(saveBody, { relayContext, customKey: keyRes.customKey });
      clearSensitiveKeyInputs();
    } catch (err) {
      if (isLive()) {
        sshTargetAnnounce(formStatus, sshTargetErrorText(err), true);
        focusKeyErrorIfNeeded(err);
      }
    } finally {
      if (isLive()) setSubmitBusy(false);
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    if ((isLegacyPassword && !isUsingCustomKey()) || (isEditVerified && !isUsingCustomKey() && !isChangingJumpKeyInEdit())) {
      void handleSaveOnly();
    } else {
      void handleTestAndSave();
    }
  });

  return {
    form,
    focusField: alias,
    reloadRelays: () => (mode === 'relay' ? loadRelayResources(true, true).catch(() => {}) : Promise.resolve()),
  };
}

function sshTargetsCard(project, canManage) {
  const targetProject = typeof current !== 'undefined' ? current : null;
  const token = typeof renderToken === 'number' ? renderToken : 0;
  const root = card('SSH 远程主机');
  root.dataset.testid = 'machine-ssh-targets';
  const listing = element('div', '', 'ssh-targets-listing');
  const status = element('p', '', 'ssh-target-status muted');
  status.setAttribute('role', 'status');
  listing.append(note('正在读取 SSH 主机…'));
  root.append(
    note('项目电脑里的所有角色任务（含独立 QA 门禁）均可对已验证生效的别名使用 ssh、scp、sftp、rsync 与 -L/-R/-D 端口转发；不可信 PR 默认关闭。支持直连、跳板机与轻量单二进制反向中转（NAT 穿透），支持系统自动生成专用密钥或上传自有私钥并加密留在控制面，容器内隐藏真实地址、跳板机与私钥。此处绑定与增删改操作即时生效，无需点击页面保存栏。'),
    status,
    listing,
  );

  const projectPath = '/api/repositories/' + project + '/ssh-targets';
  const poolPath = '/api/ssh-targets';
  let revision = 0;
  let pendingGuide = null; // { targetId, justSaved, relayContext }

  const live = () => (typeof current === 'undefined' || current === targetProject)
    && (typeof renderToken !== 'number' || renderToken === token)
    && root.isConnected !== false;

  async function act(control, action, successText = '') {
    if (control) control.disabled = true;
    sshTargetAnnounce(status, '', false);
    try {
      await action();
      if (!live()) return;
      await load();
      if (live() && successText) sshTargetAnnounce(status, successText, false);
    } catch (err) {
      if (live()) sshTargetAnnounce(status, sshTargetErrorText(err), true);
    } finally {
      if (control && live()) control.disabled = false;
    }
  }

  async function load() {
    const version = ++revision;
    const [projectList, pool] = await Promise.all([
      api(projectPath),
      canManage ? api(poolPath) : Promise.resolve({ targets: [] }),
    ]);
    if (version !== revision || !live()) return;

    const projectTargets = Array.isArray(projectList?.targets) ? projectList.targets : [];
    const poolTargets = Array.isArray(pool?.targets) ? pool.targets : [];
    const boundIds = new Set(projectTargets.filter(row => !row.owner_project).map(row => row.id));
    const ownTargets = projectTargets.filter(row => !!row.owner_project);

    // Section 1: Bindings to the platform global SSH host pool (bind/unbind only; no global CRUD here)
    const globalSection = element('section', '', 'ssh-targets-section');
    globalSection.dataset.testid = 'project-ssh-global-bindings';
    const globalHead = element('div', '', 'heading ssh-targets-subhead');
    globalHead.append(element('h4', '绑定全局主机'));
    if (canManage) {
      const manageLink = element('a', '管理全局 SSH 主机 →', 'button-link quiet');
      manageLink.href = '#/settings/nodes?tab=ssh';
      manageLink.dataset.testid = 'machine-ssh-global-link';
      globalHead.append(manageLink);
    }
    globalSection.append(
      globalHead,
      note(canManage
        ? '从平台全局 SSH 主机池按需绑定到本项目；全局主机的新增、编辑、公钥配置、测试验证与删除请前往「系统设置 → 计算节点与 SSH」。'
        : '以下为本项目已绑定的全局 SSH 主机（只读，隐藏真实地址与跳板拓扑）。全局主机的维护与绑定由超级管理员统一管理。'),
    );

    if (canManage) {
      if (!poolTargets.length) {
        globalSection.append(note('全局主机池尚未登记主机，可点击右上方链接前往系统设置登记。'));
      } else {
        const { table, body } = projectTable(['别名', '地址', '验证状态', '操作'], '绑定全局主机');
        table.classList.add('ssh-target-table', 'ssh-target-table-bind');
        for (const row of poolTargets) {
          const linked = boundIds.has(row.id);
          const tr = document.createElement('tr');
          tr.dataset.sshId = row.id;
          tr.dataset.sshAlias = row.alias;
          const aliasCell = element('div', '', 'ssh-alias-cell');
          aliasCell.append(element('strong', row.alias), badge(linked ? '已绑定' : '未绑定', linked ? 'success' : ''));
          tableCell(tr, '别名', aliasCell);
          tableCell(tr, '地址', sshTargetAddressCell(row));
          tableCell(tr, '验证状态', sshTargetStatusCell(row));
          const actions = element('div', '', 'ssh-target-actions');
          const bind = button(linked ? '解除绑定' : '绑定', () =>
            act(
              bind,
              () => api(`${projectPath}/${row.id}/binding`, linked ? 'DELETE' : 'PUT', {}),
              linked ? `已解除绑定全局主机「${row.alias}」。` : `已绑定全局主机「${row.alias}」。`,
            ),
          linked ? 'quiet' : 'btn-secondary');
          if (!linked && !row.verified) {
            bind.disabled = true;
            bind.title = '请先前往系统设置完成公钥配置与连接验证';
          }
          actions.append(bind);
          tableCell(tr, '操作', actions);
          body.append(tr);
        }
        globalSection.append(table);
      }
    } else {
      const boundGlobals = projectTargets.filter(row => !row.owner_project && row.verified);
      if (!boundGlobals.length) {
        globalSection.append(note('本项目尚未绑定已验证启用的全局主机。'));
      } else {
        const { table, body } = projectTable(['别名', '验证状态', '通道'], '已绑定的全局主机');
        table.classList.add('ssh-target-table', 'ssh-target-table-readonly');
        for (const row of boundGlobals) {
          const tr = document.createElement('tr');
          tr.dataset.sshId = row.id;
          tr.dataset.sshAlias = row.alias;
          const aliasCell = element('div', '', 'ssh-alias-cell');
          aliasCell.append(element('strong', row.alias), badge('已绑定', 'success'));
          tableCell(tr, '别名', aliasCell);
          tableCell(tr, '验证状态', sshTargetStatusCell(row));
          tableCell(tr, '通道', sshTargetChannelCell(row));
          body.append(tr);
        }
        globalSection.append(table);
      }
    }

    // Section 2: Project-exclusive SSH hosts
    const ownSection = element('section', '', 'ssh-targets-section');
    ownSection.dataset.testid = 'project-ssh-own-targets';
    const ownEditor = element('div', '', 'ssh-target-editor-host');

    const openOwnGuide = (row, justSaved = false, relayContext = null) => {
      pendingGuide = { targetId: row.id, justSaved, relayContext };
      const { root: guideRoot, focusEl } = sshTargetSetupGuide({
        target: row,
        basePath: projectPath,
        headingLevel: 'h4',
        justSaved,
        relayContext,
        isLive: live,
        onVerified: async () => {
          pendingGuide = null;
          await load();
          if (live()) sshTargetAnnounce(status, `已验证并启用项目专属主机「${row.alias}」。`, false);
        },
        onClose: () => {
          pendingGuide = null;
          ownEditor.replaceChildren();
        },
      });
      ownEditor.replaceChildren(guideRoot);
      if (focusEl && typeof focusEl.focus === 'function') focusEl.focus();
    };

    const openOwnEditor = target => {
      pendingGuide = null;
      let relaysMutated = false;
      const { form, focusField } = sshTargetEditorForm({
        target,
        basePath: projectPath,
        scopeLabel: '项目专属主机',
        headingLevel: 'h4',
        isLive: live,
        onRelaysChanged: () => { relaysMutated = true; },
        onCancel: () => {
          ownEditor.replaceChildren();
          if (relaysMutated) void load().catch(() => {});
        },
        onSave: async (body, meta = {}) => {
          const saved = await api(projectPath + (target ? '/' + target.id : ''), target ? 'PUT' : 'POST', body);
          if (!live()) return;
          if (!saved?.verified || meta.rotatedKey) {
            pendingGuide = { targetId: saved.id, justSaved: true, relayContext: meta.relayContext || null };
          } else {
            pendingGuide = null;
          }
          await load();
          if (live()) {
            const label = body.alias || target?.alias || '';
            const isCustom = saved?.key_source === 'custom' || Boolean(meta.customKey);
            sshTargetAnnounce(
              status,
              meta.rotatedKey
                ? `已为项目专属主机「${label}」重新生成密钥，请将新公钥配置到目标机后测试连接。`
                : (meta.verifiedOnSave
                  ? `已验证并启用项目专属主机「${label}」。`
                  : (saved?.verified
                    ? `已更新项目专属主机「${label}」。`
                    : (isCustom
                      ? `已保存项目专属主机「${label}」的自有私钥（待测试），请点击下方「测试连接」验证私钥与主机指纹后启用。`
                      : `已保存项目专属主机「${label}」（待测试），请配置公钥后测试启用。`))),
              false,
            );
          }
        },
      });
      ownEditor.replaceChildren(form);
      focusField.focus();
    };

    const ownHead = element('div', '', 'heading ssh-targets-subhead');
    ownHead.append(element('h4', '项目专属主机'));
    if (canManage) ownHead.append(button('新增项目专属主机', () => openOwnEditor(null), 'btn-secondary'));
    ownSection.append(
      ownHead,
      note('仅归本项目使用的专属 SSH 主机，不会对其他项目可见。' + (canManage ? '支持系统自动生成专用 Ed25519 密钥对或上传/粘贴自有私钥，支持直连、跳板机与轻量单二进制反向中转，可先保存再随时测试启用。' : '仅超级管理员可查看真实地址与维护主机。')),
      ownEditor,
    );

    const visibleOwnTargets = canManage ? ownTargets : ownTargets.filter(row => row.verified);
    if (!visibleOwnTargets.length) {
      ownSection.append(note(canManage ? '尚未登记项目专属主机。' : '当前没有已验证启用的项目专属主机。'));
    } else {
      const { table, body } = projectTable(canManage ? ['别名', '地址', '验证状态', '操作'] : ['别名', '验证状态', '通道'], '项目专属主机');
      table.classList.add('ssh-target-table', canManage ? 'ssh-target-table-project' : 'ssh-target-table-readonly');
      for (const row of visibleOwnTargets) {
        const tr = document.createElement('tr');
        tr.dataset.sshId = row.id;
        tr.dataset.sshAlias = row.alias;
        tableCell(tr, '别名', element('strong', row.alias));
        if (canManage) {
          tableCell(tr, '地址', sshTargetAddressCell(row));
          tableCell(tr, '验证状态', sshTargetStatusCell(row));
          const actions = element('div', '', 'ssh-target-actions');
          actions.append(
            sshTargetTestButton(projectPath, row, actions, live, () => load()),
            button('公钥与指引', () => openOwnGuide(row, false), 'quiet'),
            button('编辑', () => openOwnEditor(row), 'quiet'),
          );
          const remove = button('删除', async () => {
            if (!await askConfirm({
              title: `删除项目专属 SSH 主机「${row.alias}」？`,
              body: [`地址：${sshTargetAddressText(row)}`, '删除后该项目任务将立即无法使用此主机，且无法恢复。'],
              action: '删除',
              danger: true,
            })) return;
            if (!live()) return;
            if (pendingGuide?.targetId === row.id) pendingGuide = null;
            await act(remove, () => api(`${projectPath}/${row.id}`, 'DELETE', {}), `已删除项目专属主机「${row.alias}」。`);
          }, 'quiet destructive');
          actions.append(remove);
          tableCell(tr, '操作', actions);
        } else {
          tableCell(tr, '验证状态', sshTargetStatusCell(row));
          tableCell(tr, '通道', sshTargetChannelCell(row));
        }
        body.append(tr);
      }
      ownSection.append(table);
    }

    if (canManage && pendingGuide) {
      const matched = ownTargets.find(r => r.id === pendingGuide.targetId);
      if (matched) openOwnGuide(matched, pendingGuide.justSaved, pendingGuide.relayContext);
      else pendingGuide = null;
    }

    listing.replaceChildren(globalSection, ownSection);
  }

  const startLoad = () => load().catch(err => {
    if (!live()) return;
    sshTargetAnnounce(status, '读取 SSH 主机失败：' + sshTargetErrorText(err), true);
    listing.replaceChildren(button('重新读取 SSH 主机', () => {
      sshTargetAnnounce(status, '', false);
      listing.replaceChildren(note('正在读取 SSH 主机…'));
      startLoad();
    }, 'quiet'));
  });
  startLoad();
  return root;
}

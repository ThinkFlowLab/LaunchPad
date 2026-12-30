
// Commands still use durable, versioned management messages. History and reconnect only read events.
// A message kept by a safe shutdown (#1463) is paused mid-turn or queued before it started; both continue after the update.
const updating = state => ['paused', 'queued'].includes(state);
const unfinished = state => ['pending', 'running'].includes(state) || updating(state);
// #56: why a personal-executor turn failed, in words, with the page that fixes it. Codes the platform keeps adding
// render through the generic error copy; this stays a lookup of the codes the routing settles a turn with, plus the
// device codes whose fix is a sentence rather than the CLI's own words.
function personalExecutorErrorCopy(code) {
  const copy = {
    personal_executor_offline: '个人本机执行器不在线。启动本机的 launchpad-personal-executor（run 命令）后重发，或改回平台助手。',
    personal_executor_unavailable: '个人本机执行器不可用（设备可能已撤销或停用）。检查配对状态，或改回平台助手。',
    executor_busy: '个人本机执行器正在执行上一条消息，同一设备一次只执行一个回合。等它完成后再发送。',
    personal_executor_reconnected: '本机执行器重新连接，这条消息的回合被新会话取代。请重发一次。',
    personal_executor_lease_lost: '本机执行器与这条回合的连接中断了。请重发一次。',
    personal_authorization_changed: '你的授权在回合执行期间发生了变化，回合已停止。请重发一次。',
    personal_executor_attachments_unsupported: '个人本机执行器目前只处理文字消息，不支持图片、文件或语音附件。请去掉附件后重发，或改回平台助手。',
    cli_empty_answer: '本机 CLI 跑完了这条消息但没有给出任何回答。请重发一次；反复出现就检查本机 CLI 是否正常登录与输出。',
  }[code];
  if (!copy) return null;
  const head = element('span', copy);
  const link = element('a', '设置');
  link.href = '#/identity/assistant';
  return { head, link };
}
async function renderManagement(panel, projectId = null, onActivity = () => {}, { signal } = {}) {
  const endpoint = '/api/management', user = me.id, requestedProject = projectId || consoleScope();
  const directory = await api(endpoint + '/query', 'POST', { operation: 'list_projects', target: requestedProject ? { project_id: requestedProject } : {}, arguments: { limit: 100 } }, { signal });
  const projects = directory.projects || [], pendingRepositories = directory.pending_repositories || [];
  if (!panel.isConnected || me?.id !== user) return null;
  panel.replaceChildren(); panel.className = 'management-panel';
  let scope = requestedProject ? 'project:' + requestedProject : 'platform';
  const conversationKey = () => 'management-conversation:' + user + ':' + scope;
  const stored = key => { try { return localStorage.getItem(key); } catch { return null; } };
  const remember = (key, value) => { try { localStorage.setItem(key, value); } catch { /* Session still works when storage is disabled. */ } };
  // The directory names projects; it is not the authorization boundary. Conversation reads/creation check each scope.
  const scopeProject = value => projects.find(project => 'project:' + project.id === value) || repositories.find(project => 'project:' + project.id === value);
  const available = value => value === 'platform' || !!scopeProject(value);
  const scopeName = value => value === 'platform' ? '全部项目' : scopeProject(value)?.full_name;
  if (!available(scope)) throw Object.assign(new Error('当前账号无权管理这个项目。'), { code: 'scope_forbidden' });
  const layout = element('div', '', 'management-layout');
  const sidebar = element('aside', '', 'management-sidebar'); sidebar.id = 'management-conversation-sidebar'; sidebar.setAttribute('aria-label', '会话记录');
  const sidebarHead = element('div', '', 'management-sidebar-head');
  const closeSessions = button('关闭', () => setSessionsOpen(false), 'quiet management-session-close'); closeSessions.setAttribute('aria-label', '关闭会话列表');
  sidebarHead.append(element('h2', '会话记录'), closeSessions);
  const fresh = button('＋ 新建会话', () => { setSessionsOpen(false); openConversation(true).catch(showAccessError); }, 'quiet management-new-conversation');
  fresh.setAttribute('aria-label', '新建会话');
  const scopeLabel = element('strong', scopeName(scope), 'management-scope-name'); scopeLabel.dataset.scope = scope;
  const scopeBox = element('div', '', 'management-scope'); scopeBox.append(element('span', '当前范围', 'muted'), scopeLabel);
  // #56: a scope-box line that says whose engine answers: the owner's own machine or the platform assistant.
  const executorLabel = element('p', '', 'muted management-executor-note');
  scopeBox.append(executorLabel);
  // Below 768px the sidebar is a closed drawer, so the same statement is repeated above the feed: a phone has to see
  // whose engine answers — and that it went offline — without opening the session list.
  const executorInline = element('p', '', 'muted management-executor-inline');
  const paintExecutorNote = (node, preference, device) => {
    if (preference?.mode === 'personal_executor' && device) {
      const online = Date.now() - Date.parse(device.last_seen_at || '') < 45_000;
      node.replaceChildren('执行方式：个人本机执行器', ' · ', element('span', online ? '在线' : '离线', online ? 'status status-success' : 'status status-warning'));
      const settings = element('a', '设置'); settings.href = '#/identity/assistant';
      node.append(' · ', settings);
    } else node.replaceChildren('执行方式：平台助手');
  };
  const syncExecutorNote = () => {
    api('/api/personal-assistant').then(data => {
      const preference = data?.preference, device = (data?.devices || []).find(d => d.id === preference?.executor_id);
      if (!panel.isConnected || me?.id !== user) return;
      paintExecutorNote(executorLabel, preference, device);
      paintExecutorNote(executorInline, preference, device);
    }).catch(() => { executorLabel.replaceChildren(); executorInline.replaceChildren(); });
  };
  syncExecutorNote();
  const conversations = document.createElement('ul'); conversations.className = 'management-conversation-list'; conversations.setAttribute('aria-label', '持久会话');
  // #56: Feishu conversations are an entry of their own in the console sidebar and the phone account menu, so this panel
  // no longer carries a second way to them.
  sidebar.append(sidebarHead, fresh, scopeBox, conversations);
  const main = element('div', '', 'management-main');
  const sessionToolbar = element('div', '', 'management-conversation-toolbar');
  const sessionToggle = button('会话记录', () => setSessionsOpen(!layout.classList.contains('sessions-open')), 'quiet management-session-toggle');
  sessionToggle.setAttribute('aria-expanded', 'false'); sessionToggle.setAttribute('aria-controls', sidebar.id);
  sessionToolbar.append(sessionToggle);
  function setSessionsOpen(open) {
    layout.classList.toggle('sessions-open', open); sessionToggle.setAttribute('aria-expanded', String(open));
    if (!open && consoleMedia.matches && sidebar.contains(document.activeElement)) sessionToggle.focus();
  }
  layout.addEventListener('keydown', event => {
    if (event.key === 'Escape' && layout.classList.contains('sessions-open')) { event.preventDefault(); setSessionsOpen(false); }
  });
  layout.append(sidebar, main);
  const pageTitle = element('h1', '管理助手', 'sr-only');
  panel.append(pageTitle, layout);
  const feed = element('div', '', 'management-feed'); feed.setAttribute('aria-label', '管理会话记录'); feed.setAttribute('role', 'log'); feed.setAttribute('aria-live', 'polite');
  const historyBar = element('div', '', 'management-history-bar'); historyBar.hidden = true;
  const turnsList = element('div', '', 'management-turns');
  const welcome = element('div', '', 'management-welcome');
  const welcomeRecommendations = element('div', '', 'management-recommendations');
  welcomeRecommendations.dataset.testid = 'management-recommendations';
  const welcomeRecommendationList = document.createElement('ul');
  welcomeRecommendationList.className = 'management-recommendation-list';
  welcomeRecommendationList.setAttribute('aria-label', '推荐列表');
  welcomeRecommendations.append(element('p', '推荐列表', 'management-recommendations-label'), welcomeRecommendationList);
  const welcomeIcon = element('span', '', 'management-welcome-icon');
  welcomeIcon.setAttribute('aria-hidden', 'true');
  welcome.append(welcomeIcon, element('h2', '一起推进下一步'), element('p', '查进展、找原因、调整配置。执行过程和结果都会在这里实时呈现。', 'muted'), welcomeRecommendations);
  feed.append(historyBar, turnsList, welcome);
  const feedWrap = element('div', '', 'management-feed-wrap'), latest = button('↓ 回到最新消息', () => { flushMarkdown(true); scrollOutput(true); }, 'quiet management-latest');
  latest.addEventListener('pointerdown', event => event.preventDefault());
  latest.hidden = true; feedWrap.append(feed, latest); main.append(sessionToolbar, executorInline, feedWrap);
  const accessSlot = element('div', '', 'management-access-state'); accessSlot.hidden = true; main.append(accessSlot);
  const statusBar = element('div', '', 'management-status-bar'), status = element('p', '正在读取会话…', 'management-status muted'); status.setAttribute('role', 'status');
  const reconnect = button('重新连接', () => read(), 'quiet'); reconnect.hidden = true; statusBar.append(status, reconnect); main.append(statusBar);
  const input = document.createElement('form'), message = textarea('management-message', '', { rows: 3, placeholder: '发消息，或告诉我你想推进什么…' });
  input.className = 'management-input'; message.setAttribute('aria-label', '管理消息'); message.maxLength = 16000;
  const recommendationBar = document.createElement('ul');
  recommendationBar.className = 'management-recommendation-bar';
  recommendationBar.dataset.testid = 'management-recommendation-bar';
  recommendationBar.setAttribute('aria-label', '推荐列表');
  recommendationBar.hidden = true;
  const send = element('button', '发送', 'management-send btn-primary'), stopButton = button('停止', async () => {
    const id = active, owner = conversation; if (!id) return;
    try { await api(endpoint + '/conversations/' + owner + '/messages/' + id + '/stop', 'POST', {}); } catch (err) { showError(err); }
  }, 'quiet');
  send.type = 'submit'; send.disabled = true; stopButton.hidden = true;
  const footer = element('div', '', 'management-input-footer'), controls = element('div', '', 'actions');
  // #56: console image attachments. A picture is uploaded the moment it is chosen, shown as a thumbnail, and sent by id
  // with the message; the server decides what it accepts, so every refusal is shown next to the file it refused.
  const attachmentList = document.createElement('ul');
  attachmentList.className = 'management-attachments'; attachmentList.setAttribute('aria-label', '已添加的图片、录音与文档'); attachmentList.hidden = true;
  const picker = document.createElement('input');
  picker.type = 'file'; picker.accept = 'image/png,image/jpeg,image/webp,audio/webm,video/webm,audio/ogg,audio/opus,audio/mp4,audio/m4a,audio/x-m4a,audio/aac,audio/mpeg,audio/mp3,audio/wav,audio/x-wav,.webm,.ogg,.opus,.m4a,.mp3,.wav,text/html,.html,.htm'; picker.multiple = true; picker.hidden = true;
  picker.className = 'management-attachment-picker'; picker.tabIndex = -1; picker.setAttribute('aria-hidden', 'true');
  const attach = button('添加附件', () => picker.click(), 'quiet management-attach');
  attach.setAttribute('aria-label', '添加附件'); attach.disabled = true;
  // #56: voice. One recording at a time, in the format the browser records best, stopped by the person or by the
  // ten-minute design limit. The recorder itself never starts on a page the composer is not ready for.
  const record = button('录音', () => { void startRecording(); }, 'quiet management-record');
  record.setAttribute('aria-label', '开始录音'); record.disabled = true;
  const recordingMime = () => ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find(type => window.MediaRecorder?.isTypeSupported?.(type)) ?? null;
  if (!recordingMime() || !navigator.mediaDevices?.getUserMedia) record.hidden = true;
  let recorder = null, recordingEntry = null, recordingTimer = null;
  // #56: the composer's own attachment state — the entries the person added, their ids, and whether this deployment
  // runs a speech transcription service. The list itself is what uploadAttachment() appends to.
  const attachments = [];
  let attachmentKey = 0, transcriptionConfigured = false;
  const readyAttachments = () => attachments.filter(entry => entry.state === 'ready');
  const resourceUrl = id => id ? endpoint + '/resources/' + encodeURIComponent(id) : null;
  async function startRecording() {
    if (!conversationIdle() || recorder || recordingEntry) return;
    record.disabled = true;
    const generation = scopeGeneration;
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch (err) {
      showError(Object.assign(new Error(err?.name === 'NotAllowedError' ? '麦克风权限被拒绝，请在浏览器地址栏的权限设置中允许后重试。' : '无法访问麦克风，请确认设备可用后重试。'), { code: 'microphone_unavailable' }));
      record.disabled = false;
      return;
    }
    // The composer may have been disposed, or its conversation switched away, while the permission prompt stood
    // open: the microphone that answer opened belongs to nobody, so its tracks stop here instead of a recording
    // starting on a composer that no longer shows it.
    if (disposed || generation !== scopeGeneration) {
      stream.getTracks().forEach(track => track.stop());
      if (!disposed) record.disabled = false;
      return;
    }
    const mime = recordingMime();
    const entry = { key: ++attachmentKey, name: '', size: 0, state: 'recording', kind: 'audio', file: null };
    try { recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream); }
    catch { recorder = new MediaRecorder(stream); }
    // The name and type are decided by the recorder the person's browser chose, before it is closed over.
    const actualMime = recorder.mimeType || mime || 'audio/webm';
    recordingEntry = entry; attachments.push(entry);
    const started = Date.now();
    const chunks = [];
    recorder.ondataavailable = event => { if (event.data?.size) chunks.push(event.data); };
    // The design's hard limit stops the recording itself: nothing longer is ever uploaded.
    const limit = window.setTimeout(() => { if (recorder?.state === 'recording') recorder.stop(); }, 600_000);
    recorder.onstop = () => {
      window.clearTimeout(limit); window.clearInterval(recordingTimer);
      stream.getTracks().forEach(track => track.stop());
      recorder = null;
      const index = attachments.indexOf(entry);
      if (index >= 0 && chunks.length) {
        const extension = actualMime.includes('mp4') ? 'm4a' : 'webm';
        const stamp = new Date(); const pad = value => String(value).padStart(2, '0');
        const name = `录音-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}.${extension}`;
        entry.file = new File(chunks, name, { type: actualMime.split(';')[0] });
        entry.name = name;
        void uploadAttachment(entry.file, entry);
      } else if (index >= 0) {
        attachments.splice(index, 1);
      }
      recordingEntry = null; renderAttachments();
    };
    recorder.start(250);
    recordingTimer = window.setInterval(() => {
      const seconds = Math.round((Date.now() - started) / 1000);
      const label = attachmentList.querySelector(`.management-attachment[data-attachment-key="${entry.key}"] [data-recording-time]`);
      if (label) label.textContent = '已录音 ' + seconds + ' 秒';
    }, 1000);
    renderAttachments();
  }
  function stopRecording() {
    if (recorder?.state === 'recording') recorder.stop();
  }
  controls.append(attach, record, stopButton, send); footer.append(element('span', '支持 Markdown · Ctrl / ⌘ + Enter 发送', 'muted'), controls);
  input.append(recommendationBar, attachmentList, picker, message, footer); main.append(input);
  const attachmentFailures = {
    attachment_too_large: '图片超过 10 MiB、录音超过 25 MiB 上限，未添加。',
    attachment_too_large_dimensions: '图片像素尺寸超过上限（4000 万像素、长边 12000 像素），未添加。',
    attachment_unsupported_type: '只支持 PNG、JPEG、WebP 图片、WebM/Opus、Ogg/Opus、MP4/AAC、MP3、WAV 录音或 HTML 文档，未添加。',
    attachment_invalid: '文件不完整、已损坏或与声明的类型不一致，未添加。',
    attachment_invalid_dimensions: '读不出图片的像素尺寸，文件可能已损坏，未添加。',
    attachment_invalid_duration: '读不出录音的时长，文件可能已损坏，未添加。',
    attachment_invalid_length: '录音超过 10 分钟上限，未添加。',
    attachment_quota_exceeded: '附件存储额度已满，请先发送或移除已添加的附件。',
    attachment_too_many: '一条消息最多 8 个附件（录音、文档各最多 2 个）、合计 30 MiB，未添加。',
    attachment_not_found: '附件已失效，请重新添加。',
    attachment_already_bound: '这个附件已经随另一条消息发送。',
    attachment_bound: '这个附件已经随消息发送，不能移除。',
    attachment_upload_aborted: '上传中断，请重试。',
    conversation_not_found: '会话已不存在，附件未添加。',
    login_required: '登录已过期，请重新登录后再添加附件。',
    transcription_unavailable: '当前部署没有配置语音转写服务。',
    transcription_in_progress: '已有一条录音正在转写，请稍候。',
    transcription_not_audio: '只有录音可以转写。',
  };
  // A refusal that names its reason in `detail` is told apart from the others of its code.
  const attachmentErrorText = err => {
    const reason = err?.detail?.reason;
    const key = err?.code === 'attachment_too_large' && reason === 'dimensions' ? 'attachment_too_large_dimensions'
      : err?.code === 'attachment_invalid' && reason === 'unreadable_dimensions' ? 'attachment_invalid_dimensions'
        : err?.code === 'attachment_invalid' && reason === 'unreadable_duration' ? 'attachment_invalid_duration'
          : err?.code === 'attachment_invalid' && reason === 'duration' ? 'attachment_invalid_length'
            : err?.code;
    return attachmentFailures[key] || readErrorText(err);
  };
  const attachmentSize = bytes => bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MiB' : Math.max(1, Math.round(bytes / 1024)) + ' KiB';
  const durationText = seconds => {
    const value = Math.max(0, Math.round(Number(seconds) || 0));
    return Math.floor(value / 60) + ' 分 ' + (value % 60) + ' 秒';
  };
  /** A recording's transcript is the person's own reading of what they said: the button names what it starts, and
   * the text it lands in is always one the person can edit before it is sent (#56). */
  const transcriptionTexts = {
    idle: '转写录音并发送原文到语音转写服务',
    running: '正在转写…',
    ready: '已转写',
    failed: '转写失败，可重试',
  };
  async function transcribeAttachment(entry) {
    if (entry.state !== 'ready' || !entry.resource_id || entry.transcriptState === 'running') return;
    entry.transcriptState = 'running'; entry.transcriptError = null; renderAttachments();
    try {
      const started = await api(endpoint + '/resources/' + encodeURIComponent(entry.resource_id) + '/transcribe', 'POST', {});
      if (started.state === 'ready' && typeof started.text !== 'string') {
        // The attempt landed ready without carrying its text: the transcript endpoint is where the text is read.
        const transcript = await api(endpoint + '/resources/' + encodeURIComponent(entry.resource_id) + '/transcript');
        entry.transcript = typeof transcript.text === 'string' ? transcript.text : null;
      } else if (typeof started.text !== 'string') {
        entry.transcript = null;
      }
      entry.transcriptState = String(started.state) === 'ready' ? 'ready' : 'failed';
      entry.transcriptError = started.error ?? null;
    } catch (err) {
      entry.transcriptState = 'failed'; entry.transcriptError = attachmentErrorText(err);
    }
    renderAttachments();
  }
  function renderAttachments() {
    attachmentList.hidden = !attachments.length;
    // The list is rebuilt, so the control the person is on is looked up again by its entry: an upload that finishes
    // beside it leaves the focus where it is, and one that takes the entry away continues at the next entry.
    const focused = attachmentList.contains(document.activeElement) ? document.activeElement : null;
    const focusedKey = focused?.closest?.('.management-attachment')?.dataset.attachmentKey ?? null;
    const focusedRetry = focused?.classList?.contains('management-attachment-retry') ?? false;
    attachmentList.replaceChildren(...attachments.map(entry => {
      const item = element('li', '', 'management-attachment'); item.dataset.state = entry.state; item.dataset.attachmentKey = String(entry.key);
      const body = element('div', '', 'management-attachment-body');
      if (entry.state === 'recording') {
        // A recording in progress is its own preview: the time it has taken and the one control it accepts.
        item.classList.add('management-attachment-recording');
        const pulse = element('span', '', 'management-recording-dot'); pulse.setAttribute('aria-hidden', 'true');
        const time = element('span', '已录音 0 秒', 'management-attachment-name'); time.dataset.recordingTime = 'true';
        const stop = button('停止录音', () => stopRecording(), 'quiet management-attachment-retry');
        stop.setAttribute('aria-label', '停止录音');
        body.append(time, element('span', '最长 10 分钟，到时自动停止', 'muted'));
        item.append(pulse, body, stop);
        return item;
      }
      const url = entry.state === 'ready' ? resourceUrl(entry.resource_id) : null;
      if (url && entry.kind === 'audio') {
        // The browser's own player plays the recording back for the person who made it, from their own read of it.
        const player = document.createElement('audio'); player.className = 'management-attachment-audio'; player.controls = true;
        player.preload = 'metadata'; player.src = url; player.setAttribute('aria-label', '试听 ' + entry.name);
        item.append(player);
      } else if (url && entry.kind === 'html') {
        // A document is a preview, never a page: the server's sandboxed read of it, in an iframe the console owns.
        const preview = document.createElement('iframe'); preview.className = 'management-attachment-html';
        // The frame is opaque on top of the endpoint's own sandbox: no scripts, no forms, no navigation, no same-origin.
        preview.setAttribute('sandbox', ''); preview.setAttribute('title', '预览 ' + entry.name);
        preview.src = url + '/html'; preview.loading = 'lazy';
        preview.setAttribute('referrerpolicy', 'no-referrer');
        item.append(preview);
      } else if (url) {
        const thumb = document.createElement('img'); thumb.className = 'management-attachment-thumb'; thumb.src = url; thumb.alt = entry.name; thumb.loading = 'lazy'; thumb.decoding = 'async';
        item.append(thumb);
      } else item.append(element('span', entry.state === 'uploading' ? '上传中…' : '未添加', 'management-attachment-placeholder'));
      body.append(element('span', entry.name + ' · ' + attachmentSize(entry.size) + (entry.kind === 'audio' && entry.duration ? ' · ' + durationText(entry.duration) : ''), 'management-attachment-name'));
      if (entry.state === 'failed') {
        const reason = element('span', entry.error, 'management-attachment-error'); reason.setAttribute('role', 'alert'); body.append(reason);
        const retry = button('重试', () => { void uploadAttachment(entry.file, entry); }, 'quiet management-attachment-retry');
        retry.setAttribute('aria-label', '重试上传 ' + entry.name); body.append(retry);
      }
      // #56: a voice recording a deployment can transcribe offers its own button, and the transcript it lands in
      // stays with the entry: the person reads it, fills the composer with it, and sends what they meant to say.
      if (entry.state === 'ready' && entry.kind === 'audio') {
        const state = entry.transcriptState ?? 'idle';
        if (transcriptionConfigured && state !== 'ready') {
          const transcribe = button(state === 'running' ? transcriptionTexts.running : '转写', () => { void transcribeAttachment(entry); },
            'quiet management-attachment-retry');
          transcribe.setAttribute('aria-label', transcriptionTexts.idle);
          if (state === 'running') transcribe.disabled = true;
          if (state === 'failed') transcribe.classList.add('management-attachment-transcript-retry');
          body.append(transcribe);
          if (state === 'failed' && entry.transcriptError) {
            const failure = element('span', entry.transcriptError, 'management-attachment-error'); failure.setAttribute('role', 'alert'); body.append(failure);
          }
        }
        if (state === 'ready' && typeof entry.transcript === 'string') {
          const transcript = element('blockquote', entry.transcript, 'management-attachment-transcript');
          body.append(transcript);
          const fill = button('填入输入框', () => {
            message.value = entry.transcript; message.focus(); updateBusy();
            try { message.setSelectionRange(message.value.length, message.value.length); } catch { /* Selection range unsupported. */ }
          }, 'quiet management-attachment-retry');
          fill.setAttribute('aria-label', '把转写文本填入输入框，发送前可修改');
          body.append(fill);
        } else if (!transcriptionConfigured) {
          body.append(element('span', '该部署未配置语音转写：录音无法被助手理解，请同时输入文字。', 'muted'));
        }
      }
      const remove = button('移除', () => { void removeAttachment(entry); }, 'quiet management-attachment-remove');
      remove.setAttribute('aria-label', '移除' + (entry.kind === 'audio' ? '录音 ' : entry.kind === 'html' ? '文档 ' : '图片 ') + entry.name); body.append(remove);
      item.append(body);
      return item;
    }));
    // The control the person was on is gone with its entry: continue from the next one, or from the button that adds images.
    if (focused) {
      const item = focusedKey === null ? null : attachmentList.querySelector(`.management-attachment[data-attachment-key="${focusedKey}"]`);
      const same = item?.querySelector(focusedRetry ? '.management-attachment-retry' : '.management-attachment-remove') ?? null;
      (same ?? item?.querySelector('.management-attachment-remove') ?? attachmentList.querySelector('.management-attachment-remove') ?? attach).focus({ preventScroll: true });
    }
    updateBusy();
  }
  async function removeAttachment(entry) {
    const index = attachments.indexOf(entry); if (index < 0) return;
    attachments.splice(index, 1); renderAttachments();
    if (entry.state !== 'ready') return;
    try { await api(endpoint + '/resources/' + encodeURIComponent(entry.resource_id), 'DELETE'); }
    catch (err) { /* An upload nobody sends any more is swept by the server after a day. */ }
  }
  async function uploadAttachment(file, again = null) {
    if (!conversation || disposed) return;
    const entry = again ?? { key: ++attachmentKey, name: file.name || '附件', size: file.size, state: 'uploading', file };
    if (again) { entry.state = 'uploading'; entry.error = null; } else attachments.push(entry);
    // The same limits the server binds a message by, told before an upload is started: eight attachments, two of
    // them recordings, two of them documents. A recording still in the composer counts with the ones that finished.
    const pending = attachments.filter(item => item.state !== 'failed');
    const audio = pending.filter(item => item.kind === 'audio' || (item.file?.type || '').startsWith('audio/'));
    const html = pending.filter(item => item.kind === 'html' || /\.(html?|htm)$/i.test(item.file?.name || ''));
    if (!again && (pending.length > 8 || audio.length > 2 || html.length > 2)) {
      entry.state = 'failed'; entry.error = attachmentFailures.attachment_too_many; renderAttachments(); return;
    }
    renderAttachments();
    const id = conversation, generation = scopeGeneration;
    try {
      const response = await fetch(endpoint + '/conversations/' + id + '/resources?filename=' + encodeURIComponent(entry.name), {
        method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream', ...(me ? { 'X-CSRF-Token': me.csrf_token } : {}) }, body: file });
      let value = null;
      try { value = await response.json(); } catch { /* A gateway page instead of the service's answer is a failure below. */ }
      if (!response.ok) throw Object.assign(new Error(`${response.status} · ${value?.error ?? 'attachment_upload_failed'}`), { status: response.status, code: value?.error, detail: value?.detail });
      if (disposed || !alive(generation) || conversation !== id || !attachments.includes(entry)) {
        // The conversation changed while the attachment was uploading, or the person removed it: it belongs to the one it was
        // uploaded to, not to this composer, so it is removed again instead of being sent with a message of another
        // conversation. An upload nobody sends is swept by the server after a day.
        try { await api(endpoint + '/resources/' + encodeURIComponent(value.resource_id), 'DELETE'); } catch { /* Swept after a day. */ }
        const index = attachments.indexOf(entry); if (index >= 0) attachments.splice(index, 1);
        return;
      }
      entry.state = 'ready'; entry.resource_id = value.resource_id; entry.name = value.filename || entry.name; entry.size = Number(value.bytes ?? file.size); entry.mime = value.mime;
      entry.kind = value.kind === 'audio' ? 'audio' : value.kind === 'html' ? 'html' : 'image';
      entry.duration = value.kind === 'audio' ? Number(value.duration ?? entry.duration ?? 0) || null : null;
      entry.transcriptState = value.kind === 'audio' ? String(value.transcript_state ?? 'none') === 'ready' ? 'ready' : 'idle' : null;
    } catch (err) {
      if (attachments.includes(entry)) { entry.state = 'failed'; entry.error = attachmentErrorText(err); }
    }
    if (!disposed) renderAttachments();
  }
  const uploadFiles = files => { for (const file of files) void uploadAttachment(file); };
  // Attachments uploaded for the conversation that is open belong to it: they leave the composer with it, on the
  // server too. One that is still uploading is removed by its own answer, which finds the composer it was meant for
  // gone. A recording still in progress stops with the composer it belonged to.
  function dropAttachments() {
    stopRecording();
    for (const entry of attachments.splice(0)) {
      if (entry.state === 'ready') void api(endpoint + '/resources/' + encodeURIComponent(entry.resource_id), 'DELETE').catch(() => {});
    }
    renderAttachments();
  }
  picker.addEventListener('change', () => { uploadFiles([...picker.files]); picker.value = ''; });
  message.addEventListener('paste', event => {
    const files = [...(event.clipboardData?.files ?? [])];
    if (!files.length) return;
    if (!event.clipboardData.getData('text/plain')) event.preventDefault();
    uploadFiles(files);
  });
  input.addEventListener('dragover', event => { if (event.dataTransfer?.types?.includes('Files')) { event.preventDefault(); input.classList.add('is-dragover'); } });
  input.addEventListener('dragleave', event => { if (!input.contains(event.relatedTarget)) input.classList.remove('is-dragover'); });
  input.addEventListener('drop', event => {
    input.classList.remove('is-dragover');
    const files = [...(event.dataTransfer?.files ?? [])];
    if (!files.length) return;
    event.preventDefault(); uploadFiles(files);
  });
  const HISTORY_PAGE_SIZE = 15, TOP_LOAD_THRESHOLD = 120;
  let conversation = null, cursor = 0, active = null, reading = null, scopeGeneration = 0, streamController = null, olderController = null;
  let disposed = false, opening = false, submitting = false, historyReady = false, followOutput = true, unseenOutput = false, renderFrame = 0;
  // emptyScope: the last conversation of this scope was deleted, so nothing is open and the reader starts the next one.
  let emptyScope = false, removing = false;
  let loadedInitial = false, hasOlder = false, oldestCursor = null, loadingOlder = false, olderError = null, loadedOlderOnce = false, initialTurnCount = 0;
  let lastScrollTop = 0, expectedScrollTop = null, historyBarKey = '';
  let dynamicRecommendations = null, sessionItems = [];
  const pendingMarkdown = new Set(), recommendationButtons = new Set();
  const drafts = new Map(), prefilledDrafts = new Map(), turns = new Map(), messages = new Map();
  const conversationIdle = () => !!conversation && historyReady && !opening && !submitting && !active;
  function pickRecommendation(item) {
    if (!conversationIdle()) return;
    message.value = item.prompt;
    drafts.set(conversation, item.prompt);
    message.focus();
    try { message.setSelectionRange(item.prompt.length, item.prompt.length); } catch { /* Selection range unsupported. */ }
  }
  function syncRecommendationVisibility() {
    const idle = conversationIdle();
    welcomeRecommendations.hidden = !idle || !welcomeRecommendationList.childElementCount;
    recommendationBar.hidden = !idle || !welcome.hidden || !recommendationBar.childElementCount;
  }
  function syncRecommendations(nextDynamic = undefined) {
    if (nextDynamic !== undefined) dynamicRecommendations = Array.isArray(nextDynamic) && nextDynamic.length ? nextDynamic : null;
    const items = dynamicRecommendations || (typeof managementRecommendations === 'function'
      ? managementRecommendations({ scope, project: scope === 'platform' ? null : scopeProject(scope), projects, pendingRepositories })
      : []);
    recommendationButtons.clear();
    const disabled = opening || !conversation;
    welcomeRecommendationList.replaceChildren(...items.map(item => {
      const li = document.createElement('li');
      const choose = button('', () => pickRecommendation(item), 'quiet management-recommendation');
      choose.dataset.recommendation = item.id;
      choose.disabled = disabled;
      choose.append(element('strong', item.title, 'management-recommendation-title'),
        element('span', item.description || '', 'management-recommendation-desc'));
      recommendationButtons.add(choose);
      li.append(choose);
      return li;
    }));
    recommendationBar.replaceChildren(...items.map(item => {
      const li = document.createElement('li');
      const choose = button(item.title, () => pickRecommendation(item), 'quiet management-recommendation-chip');
      choose.dataset.recommendation = item.id;
      choose.title = item.description ? `${item.title}：${item.description}` : item.title;
      choose.disabled = disabled;
      recommendationButtons.add(choose);
      li.append(choose);
      return li;
    }));
    syncRecommendationVisibility();
  }
  const alive = generation => !disposed && panel.isConnected && me?.id === user && generation === scopeGeneration;
  const showStatus = (text = status.textContent) => { if (disposed) return; status.classList.remove('view-error'); status.setAttribute('role', 'status'); status.textContent = text; };
  const showError = err => { if (!disposed) { status.textContent = globalErrorText(err); status.classList.add('view-error'); status.setAttribute('role', 'alert'); } };
  const showConversation = () => {
    accessSlot.hidden = true; accessSlot.replaceChildren();
    statusBar.hidden = false; sidebar.hidden = false; sessionToolbar.hidden = false; feedWrap.hidden = false; input.hidden = false;
    fresh.removeAttribute('title'); fresh.removeAttribute('aria-describedby');
    syncRecommendationVisibility();
  };
  const showAccessError = err => {
    if (disposed) return;
    conversation = null; historyReady = false; active = null; emptyScope = false; setSessionsOpen(false); updateBusy();
    welcome.hidden = true;
    const empty = consoleState('无法打开管理会话', managementAccessMessage(err), { tone: 'error', retry: () => openConversation().catch(showAccessError) });
    const reload = empty.querySelector('button'); if (reload) reload.textContent = '重试';
    empty.append(consoleLink('#/projects', '查看项目列表'), consoleLink('#/identity', '查看身份与权限')); empty.id = 'management-access-reason';
    status.textContent = ''; status.classList.remove('view-error'); status.setAttribute('role', 'status');
    statusBar.hidden = true; sidebar.hidden = true; sessionToolbar.hidden = true;
    feedWrap.hidden = true; accessSlot.replaceChildren(empty); accessSlot.hidden = false; input.hidden = true;
    fresh.setAttribute('title', '恢复管理会话后才能新建会话。'); fresh.setAttribute('aria-describedby', 'management-access-reason');
    syncRecommendationVisibility();
  };
  const selectedWithin = node => {
    const selection = window.getSelection();
    return selection && !selection.isCollapsed && (node.contains(selection.anchorNode) || node.contains(selection.focusNode));
  };
  const holdingReading = () => selectedWithin(feed) || document.activeElement === message && message.value.length > 0;
  function setFeedScrollTop(nextTop) {
    const before = feed.scrollTop;
    feed.scrollTop = nextTop;
    const after = feed.scrollTop;
    lastScrollTop = after;
    if (after !== before) expectedScrollTop = after;
  }
  function updateHistoryBar() {
    if (!loadedInitial || !turns.size) {
      if (historyBarKey === 'hidden') return;
      historyBarKey = 'hidden';
      historyBar.hidden = true; delete historyBar.dataset.state; historyBar.replaceChildren();
      return;
    }
    if (loadingOlder) {
      if (historyBarKey === 'loading') return;
      historyBarKey = 'loading';
      historyBar.hidden = false; historyBar.dataset.state = 'loading';
      historyBar.replaceChildren(element('span', '正在加载更早记录…', 'management-history-text'));
      return;
    }
    if (olderError) {
      const detail = olderError && typeof olderError === 'object' && 'err' in olderError ? olderError.err : olderError;
      const prefix = olderError?.phase === 'render' ? '渲染更早记录失败：' : '加载更早记录失败：';
      const reason = globalErrorText(detail), key = 'error:' + prefix + reason;
      if (historyBarKey === key) return;
      historyBarKey = key;
      historyBar.hidden = false; historyBar.dataset.state = 'error';
      const msg = element('span', prefix + reason, 'management-history-text view-error');
      const retry = button('重试', () => { void loadOlderHistory(); }, 'quiet management-history-action');
      historyBar.replaceChildren(msg, retry);
      return;
    }
    if (hasOlder) {
      if (historyBarKey === 'more') return;
      historyBarKey = 'more';
      historyBar.hidden = false; historyBar.dataset.state = 'more';
      const more = button('加载更早记录', () => { void loadOlderHistory(); }, 'quiet management-history-action');
      historyBar.replaceChildren(more);
      return;
    }
    if (loadedOlderOnce || initialTurnCount > 0) {
      if (historyBarKey === 'end') return;
      historyBarKey = 'end';
      historyBar.hidden = false; historyBar.dataset.state = 'end';
      historyBar.replaceChildren(element('span', '已显示全部历史', 'management-history-text'));
      return;
    }
    if (historyBarKey === 'hidden') return;
    historyBarKey = 'hidden';
    historyBar.hidden = true; delete historyBar.dataset.state; historyBar.replaceChildren();
  }
  feed.addEventListener('scroll', () => {
    const currentTop = feed.scrollTop;
    if (expectedScrollTop !== null && Math.abs(currentTop - expectedScrollTop) <= 1) {
      expectedScrollTop = null;
      lastScrollTop = currentTop;
      followOutput = feed.scrollHeight - currentTop - feed.clientHeight < 64;
      if (followOutput && !holdingReading()) { unseenOutput = false; latest.hidden = true; }
      return;
    }
    expectedScrollTop = null;
    const scrolledUp = currentTop < lastScrollTop;
    lastScrollTop = currentTop;
    followOutput = feed.scrollHeight - currentTop - feed.clientHeight < 64;
    if (followOutput && !holdingReading()) { unseenOutput = false; latest.hidden = true; }
    if (loadedInitial && hasOlder && !loadingOlder && !olderError
        && feed.scrollHeight > feed.clientHeight
        && currentTop <= TOP_LOAD_THRESHOLD
        && (scrolledUp || currentTop === 0)) {
      void loadOlderHistory();
    }
  });
  const scrollOutput = (force = false) => {
    if (force) followOutput = true;
    else if (holdingReading()) followOutput = false;
    if (followOutput) { setFeedScrollTop(feed.scrollHeight); unseenOutput = false; }
    latest.hidden = !unseenOutput;
  };
  // A viewport change (rotation, phone browser chrome, a window resize) reflows the feed and can leave the newest turn
  // above the fold: whoever was following the output keeps following it, so a failure stays in view.
  const followAfterResize = () => {
    if (disposed || !followOutput) return;
    requestAnimationFrame(() => { if (!disposed && followOutput) scrollOutput(true); });
  };
  window.addEventListener('resize', followAfterResize);
  function flushMarkdown(force = false) {
    renderFrame = 0;
    const top = feed.scrollTop; let rendered = false;
    for (const item of pendingMarkdown) {
      // Replacing a selected answer's DOM would destroy the selection even if scrolling were disabled.
      if (!force && selectedWithin(item.body)) continue;
      renderManagementMarkdown(item.body, item.text); pendingMarkdown.delete(item); rendered = true;
    }
    if (rendered) unseenOutput = true;
    if (!followOutput) setFeedScrollTop(top);
    scrollOutput();
  }
  const scheduleMarkdown = () => { if (!renderFrame) renderFrame = requestAnimationFrame(() => flushMarkdown()); };
  const selectionChanged = () => { if (!disposed && panel.isConnected && pendingMarkdown.size && !selectedWithin(feed)) scheduleMarkdown(); };
  document.addEventListener('selectionchange', selectionChanged);
  const queueMarkdown = answer => { pendingMarkdown.add(answer); scheduleMarkdown(); };
  const updateBusy = () => {
    // An empty scope is the state a deletion leaves behind: nothing is read, but a new conversation can still be started.
    const composerDisabled = opening || !conversation;
    message.disabled = composerDisabled;
    attach.disabled = composerDisabled;
    record.disabled = composerDisabled || !!recorder;
    for (const choose of recommendationButtons) choose.disabled = composerDisabled;
    // An attachment still on its way up is not sent: the send waits for it instead of sending a message without it.
    // A message of recordings alone still needs every transcript ready, or words to go with them (#56): the server
    // refuses the same case where the message is bound, so the composer says it before the round trip.
    const ready = readyAttachments();
    const voiceOnly = !message.value.trim() && ready.length > 0 && ready.every(entry => entry.kind === 'audio');
    const blocked = attachments.some(entry => entry.state === 'uploading' || entry.state === 'recording')
      || (voiceOnly && !ready.every(entry => entry.transcriptState === 'ready'));
    send.disabled = !conversationIdle() || blocked; stopButton.hidden = !active;
    send.title = voiceOnly && blocked ? '仅含语音的消息需要先完成转写，或同时输入文字。' : '';
    fresh.disabled = opening || submitting || (!conversation && !emptyScope); sessionToggle.disabled = opening || (!conversation && !emptyScope);
    syncRecommendationVisibility();
    input.classList.toggle('is-running', !!active); onActivity(!!active);
  };
  // Receipt rollbacks use the same preview and explicit confirmation as other writes.
  let pendingPreview = null;
  function previewCommand(slot, command, context) {
    pendingPreview?.(); const drawn = managementPreview(command, context);
    const close = () => { if (pendingPreview === close) pendingPreview = null; slot.replaceChildren(); };
    drawn.cancel.addEventListener('click', close);
    drawn.confirm.addEventListener('click', async () => {
      drawn.confirm.disabled = true;
      if (await submit({ command })) close(); else drawn.confirm.disabled = false;
    });
    pendingPreview = close; slot.replaceChildren(drawn.box); drawn.box.scrollIntoView({ block: 'nearest' });
    return drawn;
  }
  /** The user message of a turn: the words it was sent with and the attachments bound to it. #56: an artifact the
   * assistant writes lands on the same message while the turn runs, so the poll that sees it rebuilds this block and
   * the document appears with the turn it belongs to. */
  const renderUserMessage = (record, value) => {
    const request = record?.input;
    const userMessage = element('div', '', 'management-user');
    const text = request.content ?? managementOperationLabels[request.query?.operation ?? request.command?.operation] ?? request.query?.operation ?? request.command?.operation ?? '管理请求';
    userMessage.append(element('strong', '你'));
    if (text) userMessage.append(element('p', text));
    // The attachments this message was sent with, by id. The console shows what the server keeps and never puts
    // bytes it was given into the page: a picture is an <img>, a recording an <audio> and a document a sandboxed
    // frame, each whose address is the owner's own read of that resource; a ready transcript is quoted as the words
    // the person confirmed.
    const bound = Array.isArray(record?.attachments) ? record.attachments : [];
    const images = bound.flatMap(image => {
      const url = resourceUrl(image?.resource_id);
      return url && image?.kind === 'image' ? [{ url, name: String(image.name ?? '图片') }] : [];
    });
    const recordings = bound.flatMap(audio => {
      const url = resourceUrl(audio?.resource_id);
      return url && audio?.kind === 'audio' ? [{ url, name: String(audio.name ?? '录音'), duration: Number(audio.duration ?? 0),
        transcript: audio?.transcript_state === 'ready' && typeof audio.transcript === 'string' ? audio.transcript : null }] : [];
    });
    const documents = bound.flatMap(item => {
      const url = resourceUrl(item?.resource_id);
      return url && item?.kind === 'html' ? [{ url, name: String(item.name ?? '文档'), origin: item.origin === 'assistant_artifact' ? 'assistant_artifact' : 'user_upload' }] : [];
    });
    if (images.length || recordings.length || documents.length) {
      const list = document.createElement('ul');
      list.className = 'management-turn-attachments'; list.setAttribute('aria-label', '这条消息的附件');
      for (const image of images) {
        const entry = document.createElement('li'), link = document.createElement('a'), thumb = document.createElement('img');
        link.href = image.url; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.setAttribute('aria-label', '查看原图 ' + image.name);
        thumb.className = 'management-turn-attachment'; thumb.src = image.url; thumb.alt = image.name; thumb.loading = 'lazy'; thumb.decoding = 'async';
        link.append(thumb); entry.append(link); list.append(entry);
      }
      for (const audio of recordings) {
        const entry = document.createElement('li'); entry.className = 'management-turn-attachment-audio';
        const player = document.createElement('audio'); player.controls = true; player.preload = 'metadata'; player.src = audio.url;
        player.setAttribute('aria-label', '播放录音 ' + audio.name);
        entry.append(player);
        if (audio.duration > 0) entry.append(element('span', durationText(audio.duration), 'management-turn-attachment-duration'));
        if (audio.transcript) entry.append(element('blockquote', audio.transcript, 'management-attachment-transcript'));
        list.append(entry);
      }
      for (const page of documents) {
        // A document of the round is a preview and a download: the sandboxed read the server rebuilt, and the
        // original bytes for the person alone. What the assistant wrote says so by its own name.
        const entry = document.createElement('li'), frame = document.createElement('iframe');
        entry.className = 'management-turn-attachment-html';
        frame.className = 'management-attachment-html';
        // The frame is opaque on top of the endpoint's own sandbox: no scripts, no forms, no navigation, no same-origin.
        frame.setAttribute('sandbox', ''); frame.setAttribute('title', '预览 ' + page.name);
        frame.src = page.url + '/html'; frame.loading = 'lazy'; frame.setAttribute('referrerpolicy', 'no-referrer');
        const caption = element('span', (page.origin === 'assistant_artifact' ? '助手生成的文档 · ' : '') + page.name, 'management-attachment-name');
        const link = document.createElement('a'); link.className = 'management-attachment-download'; link.href = page.url; link.download = page.name;
        link.textContent = '下载'; link.setAttribute('aria-label', '下载 ' + page.name);
        entry.append(frame, caption, link); list.append(entry);
      }
      userMessage.append(list);
    }
    if (value) { value.user = userMessage; value.attachmentCount = images.length + recordings.length + documents.length; }
    return userMessage;
  };
  const turn = (id, container = turnsList) => {
    if (turns.has(id)) return turns.get(id);
    welcome.hidden = true; syncRecommendationVisibility();
    const record = messages.get(id), item = element('article', '', 'management-turn'), request = record?.input;
    const assistant = element('div', '', 'management-assistant'), avatar = element('span', '', 'management-avatar'); avatar.setAttribute('aria-hidden', 'true');
    const content = element('div', '', 'management-assistant-content'), meta = element('div', '', 'management-assistant-meta');
    const badge = element('span', '', 'management-turn-state'), elapsed = element('span', '', 'management-elapsed'), activity = element('span', '', 'management-activity');
    const copyLabel = '复制本回合回答', copyStatus = element('span', '', 'sr-only');
    copyStatus.setAttribute('role', 'status');
    let copyTimer;
    const copy = button('', async () => {
      try {
        await navigator.clipboard.writeText(value.answers.join('\n\n'));
        copyStatus.textContent = '已复制'; copy.dataset.copied = 'true';
        clearTimeout(copyTimer);
        copyTimer = setTimeout(() => { copyStatus.textContent = ''; delete copy.dataset.copied; }, 1600);
      } catch { showError(new Error('复制失败，请选中回答后复制。')); }
    }, 'btn-text management-copy-turn');
    copy.setAttribute('aria-label', copyLabel); copy.title = copyLabel;
    meta.append(element('strong', '管理助手'), badge, elapsed, activity, copy, copyStatus);
    const progress = element('details', '', 'management-progress'), progressSummary = element('summary', '执行进展'), stepsBody = element('div', '', 'management-steps');
    progress.hidden = true; progress.open = true; progress.append(progressSummary, stepsBody);
    const replies = element('div', '', 'management-replies'); content.append(meta, progress, replies); assistant.append(avatar, content); item.append(assistant); container.append(item);
    const value = { item, replies, badge, elapsed, activity, lastActivity: NaN, copy, answers: [], progress, progressSummary, stepsBody, steps: [], notes: 0, provisional: null,
      state: record?.state ?? 'pending', stage: '正在连接助手', startedAt: record?.created_at ?? new Date().toISOString(), finishedAt: record?.updated_at, notice: null,
      // #56: the user message node, rebuilt when a late-arriving attachment (an assistant artifact) joins the record.
      user: null, attachmentCount: 0, refreshUser: null };
    if (request) { item.insertBefore(renderUserMessage(record, value), item.firstChild); }
    if (value.user) value.refreshUser = () => {
      const current = value.user;
      if (!current?.isConnected) return;
      const rebuilt = renderUserMessage(messages.get(id), value);
      current.replaceWith(rebuilt);
    };
    turns.set(id, value); paintTurn(value); return value;
  };
  function paintTurn(value) {
    // A turn kept by a safe shutdown (#1463) waits for the updated version and then continues by itself.
    if (updating(value.state)) value.stage = '系统更新中，更新后自动继续';
    const running = unfinished(value.state);
    // A command on the computer that exits non-zero is an observation for the assistant, not a failed operation of the turn.
    const uncertain = value.steps.some(step => !step.native && ['unknown', 'executing'].includes(step.state));
    value.badge.textContent = running ? value.stage : { completed: uncertain ? '结果待确认' : value.steps.some(step => !step.native && (step.state === 'failed' || step.state === 'rejected')) ? '操作未成功' : '已完成', failed: '处理失败', stopped: '已停止', interrupted: '运行中断' }[value.state] ?? value.state;
    value.badge.dataset.state = running ? 'running' : uncertain ? 'unknown' : value.state;
    const end = running ? Date.now() : Date.parse(value.finishedAt || value.startedAt), seconds = Math.max(0, Math.floor((end - Date.parse(value.startedAt)) / 1000));
    value.elapsed.textContent = seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒';
    value.activity.textContent = running ? managementActivity(value.lastActivity, Date.now()) : ''; value.activity.hidden = !value.activity.textContent;
    for (const step of value.steps) if (step.native && step.state === 'running') setStepState(step, 'running');
    const completed = value.steps.filter(step => step.state === 'succeeded' || step.native?.result).length;
    // Notices of a Pi turn sit in the same panel (#1300): a turn with model steps only still shows them, counted as notices
    // since there are no steps to count.
    value.progressSummary.textContent = '执行进展 · ' + (value.steps.length ? completed + '/' + value.steps.length + ' 步完成' : value.notes + ' 条提示');
    value.progress.hidden = !value.steps.length && !value.notes;
    value.copy.hidden = !value.answers.length;
    value.item.setAttribute('aria-busy', String(running));
  }
  function finishTurn(value, state, at) {
    value.state = state; value.finishedAt = at;
    finishAnswer(value);
    for (const step of value.steps.filter(step => step.state === 'running')) setStepState(step, state === 'completed' ? 'unknown' : 'interrupted');
    if (state === 'interrupted' && !value.notice) {
      value.notice = element('p', '服务重启中断了这次处理。已产生的结果保留在执行进展中，请核对后再继续。', 'management-run-notice'); value.replies.append(value.notice);
    }
    paintTurn(value);
  }
  function answer(value) {
    if (value.provisional) return value.provisional;
    const node = element('article', '', 'management-answer management-stream'), body = element('div', '', 'management-markdown');
    const item = { node, body, text: '' };
    node.append(body); value.replies.append(node); value.provisional = item; return item;
  }
  function finishAnswer(value) {
    const item = value.provisional;
    if (!item) return;
    item.node.classList.remove('management-stream');
    if (item.text?.trim()) value.answers.push(item.text);
    value.provisional = null;
  }
  function setStepState(step, state) {
    step.state = state; step.box.dataset.state = state;
    // A native step tells how long it has run, or how it ended and how long it took.
    if (step.native && (state === 'running' || step.native.result)) { step.status.textContent = managementNativeStatus(step.native.result, Date.now() - step.native.startedAt); return; }
    step.status.textContent = { running: '进行中', succeeded: '已完成', failed: '失败', rejected: '已拒绝', unknown: '待确认', executing: '执行中', interrupted: '结果未确认' }[state] ?? state;
  }
  const isPlainRecord = value => !!value && typeof value === 'object' && !Array.isArray(value);
  const safeJson = value => {
    if (value === undefined) return 'null';
    try { return JSON.stringify(value, null, 2) ?? String(value); }
    catch { return String(value); }
  };
  function toolStep(value, data, sequence) {
    const box = element('details', '', 'management-step'), summary = element('summary', '', 'management-step-summary');
    // The assistant's own independent tasks (#312) are named by their title; the inner queries and commands show as their own steps.
    const own = { start_own_task: '独立任务', continue_own_task: '继续独立任务', list_own_tasks: '查看独立任务' }[data.name];
    const toolLabel = { start_repository: '仓库启动与申请', start_requests: '处理启动申请', github_read: '读取仓库内容', github_search: '检索仓库内容', read_job_log: '读取 Actions 日志', github_write: '写入 GitHub', run_command: '在助手电脑运行命令', list_files: '列出助手电脑文件', read_file: '读取助手电脑文件', write_file: '写入助手电脑文件', delete_file: '删除助手电脑文件', read_skill: '读取技能', read_tool_result: '读取工具结果' }[data.name];
    const args = isPlainRecord(data.arguments) ? data.arguments : {}, target = isPlainRecord(args.target) ? args.target : {}, operation = typeof args.operation === 'string' ? args.operation : undefined;
    const caption = own ?? managementOperationLabels[operation] ?? operation ?? toolLabel ?? (data.name === 'management_command' ? '执行操作' : '查询事实');
    const preview = [args.command, args.path, args.file, args.query, args.arguments?.query, args.title, args.job_id, args.task_id, target.task_id, target.workflow_id, args.repository, target.project_id]
      .find(value => (typeof value === 'string' && value.trim()) || typeof value === 'number');
    const indicator = element('span', '', 'management-step-indicator'); indicator.setAttribute('aria-hidden', 'true');
    const state = element('span', '', 'management-step-status'), detail = element('div', '', 'management-step-detail');
    summary.append(indicator, element('span', caption, 'management-step-caption'));
    if (preview !== undefined) {
      const line = String(preview).replace(/\s*[\r\n]+\s*/g, ' ').trim();
      const snippet = element('span', line, 'management-step-preview'); snippet.title = line; summary.append(snippet);
    }
    summary.append(state); box.append(summary, detail); value.stepsBody.append(box);
    if (data.arguments !== undefined && data.arguments !== null) {
      const request = element('details', '', 'management-step-arguments'); request.append(element('summary', '查看请求参数'), element('pre', safeJson(data.arguments))); detail.append(request);
    }
    const step = { id: data.call_id ?? 'legacy-' + sequence, box, detail, status: state, name: data.name, state: 'running' };
    value.steps.push(step); setStepState(step, 'running'); paintTurn(value); return step;
  }
  // A Pi turn's own tool on the computer (#1296): a collapsed line with what it works on, then how it ended.
  function nativeStep(value, data, sequence, at) {
    const box = element('details', '', 'management-step management-native-step'), summary = element('summary', '', 'management-step-summary');
    const indicator = element('span', '', 'management-step-indicator'); indicator.setAttribute('aria-hidden', 'true');
    const caption = element('span', managementNativeCaption(data.name, true), 'management-step-caption');
    const state = element('span', '', 'management-step-status'), detail = element('div', '', 'management-step-detail');
    summary.append(indicator, caption);
    if (data.preview) {
      const snippet = element('code', data.preview, 'management-step-preview'); snippet.title = data.preview; summary.append(snippet);
      detail.append(element('p', data.preview, 'management-step-target'));
    }
    summary.append(state); box.append(summary, detail); value.stepsBody.append(box);
    const step = { id: data.call_id ?? 'legacy-' + sequence, box, detail, status: state, caption, name: data.name, state: 'running', native: { startedAt: Number.isFinite(at) ? at : Date.now(), result: null } };
    value.steps.push(step); setStepState(step, 'running'); paintTurn(value); return step;
  }
  function nativeResult(value, data, sequence, at) {
    const step = value.steps.find(item => item.native && item.id === data.call_id) ?? nativeStep(value, data, sequence, at);
    const result = isPlainRecord(data.result) ? data.result : {};
    step.native.result = result; step.caption.textContent = managementNativeCaption(step.name, false);
    if (result.tail) { const tail = element('details', '', 'management-step-arguments'); tail.append(element('summary', '输出末尾'), element('pre', String(result.tail))); step.detail.append(tail); }
    setStepState(step, result.state === 'failed' ? 'failed' : 'succeeded');
  }
  // The event log keeps a receipt as it stood when the call ran, so every rendered receipt re-reads its command before
  // telling the person what is true now; re-reading never repeats the command.
  function commandReceipt(parent, receipt, step, onState = () => {}) {
    const box = element('details', '', 'management-observation management-receipt'), summary = element('summary', ''), body = element('div', '', 'management-receipt-body');
    box.open = true; box.append(summary, body);
    const view = { box, step, receipt, busy: false };
    const repaint = next => {
      if (isPlainRecord(next)) view.receipt = { ...view.receipt, ...next };
      const value = view.receipt;
      // A failed command carries its own server reason; name the one the console can explain instead of a bare failure.
      const shown = value.state === 'failed' && value.result?.error === 'command_operator_required' ? 'not_operator' : value.state;
      const [caption, explanation] = managementCommandState(shown);
      box.dataset.state = value.state;
      summary.replaceChildren(element('strong', '操作 ' + (managementOperationLabels[value.operation] ?? value.operation)), element('span', ' · ' + caption, 'management-receipt-state'));
      const project = value.project_id ? (scopeProject('project:' + value.project_id) || pendingRepositories.find(row => String(row.id) === String(value.project_id))) : null;
      const projectName = project?.full_name || value.project_id || '未指定';
      const updated = value.updated_at ? timestamp(value.updated_at) : '未知';
      body.replaceChildren(element('p', explanation, 'management-receipt-note'), element('p', '发起人 ' + managementReceiptInitiator(value) + ' · 项目 ' + projectName + ' · 更新于 ' + updated, 'management-receipt-meta'), element('p', managementReceiptChange(value), 'management-receipt-change'));
      if (value.result?.notice) body.append(element('p', String(value.result.notice)));
      const version = managementReceiptVersion(value);
      if (version) body.append(note(version));
      if (value.arguments !== undefined && value.arguments !== null) { const args = element('details', ''); args.append(element('summary', '查看请求参数'), element('pre', safeJson(value.arguments))); body.append(args); }
      if (value.result?.diff) { const diff = element('details', ''); diff.append(element('summary', '查看配置差异'), element('pre', safeJson(value.result.diff))); body.append(diff); }
      if (value.result?.pr_url) body.append(link(value.result.pr_url, '查看配置 PR（待合入）'));
      // The card stays a summary; the structured, bookmarked view of the same receipt is the page behind this link.
      const links = element('p', '');
      if (value.id) links.append(managementReceiptLink('#/management/commands/' + value.id, '确认记录详情'), ' · ', managementReceiptLink('/api/management/commands/' + value.id, '原始确认记录（JSON）'));
      if (value.project_id) {
        if (links.childElementCount) links.append(' · ');
        links.append(link('#/projects/' + value.project_id + '/roles', '配置'), ' · ', link('#/projects/' + value.project_id + '/activity', '任务'));
      }
      if (links.childElementCount) body.append(links);
      const taskId = value.target?.task_id ?? (value.operation === 'task.create' ? value.result?.id : null);
      if (taskId) body.append(button('查看任务', () => openTask(taskId), 'quiet'));
      // A rollback writes too, so it takes the same preview→confirm path as every other console write (#355): the receipt
      // shows the command it would send, and nothing is submitted until 确认执行.
      if (value.result?.rollback && value.state !== 'rejected') {
        const slot = element('div', '', 'management-command-preview-slot');
        body.append(button('按原值回滚', () => previewCommand(slot, value.result.rollback, { project: value.project_id }), 'quiet'), slot);
      }
      if (['unknown', 'executing'].includes(value.state)) body.append(button('对账并回读', reconcile, 'quiet'));
      const details = element('details', ''); details.append(element('summary', '原始事实与确认记录'), element('pre', safeJson(value))); body.append(details);
      onState(value);
    };
    view.paint = repaint;
    // A re-read is read-only: it may repaint the card but never repeats a command.
    const refresh = () => view.receipt.id ? api(endpoint + '/commands/' + view.receipt.id, 'GET').then(next => {
      if (next && panel.isConnected && me?.id === user) repaint(next);
    }).catch(() => { /* Keep the recorded receipt when the re-read fails. */ }) : Promise.resolve();
    async function reconcile() {
      if (view.busy || !view.receipt.id) return;
      view.busy = true; repaint();
      try { repaint(await api(endpoint + '/commands/' + view.receipt.id + '/resume', 'POST', {})); }
      catch (err) { showError(err); }
      finally { view.busy = false; repaint(); }
    }
    repaint();
    parent.append(box);
    if (!['succeeded', 'failed', 'rejected'].includes(view.receipt.state)) void refresh();
    return view;
  }
  const scheduleGuardReadinessText = readiness => {
    if (typeof readiness !== 'string' || !readiness) return null;
    return (typeof asgReadinessLabels !== 'undefined' ? asgReadinessLabels[readiness]?.text : null)
      ?? managementScheduleGuardReadinessLabels[readiness]
      ?? readiness;
  };
  const appendStructuredOutput = (nodes, value) => {
    if (isPlainRecord(value.task) && (typeof value.task.summary === 'string' || typeof value.task.status === 'string' || typeof value.task.id === 'string')) {
      const task = value.task;
      const summaryParts = [task.summary ?? task.id, task.status !== undefined ? (states[task.status]?.[0] ?? task.status) : null].filter(Boolean);
      if (summaryParts.length) nodes.push(element('p', summaryParts.join(' · ')));
      if (task.phase !== undefined && task.phase !== null && task.phase !== '') {
        nodes.push(element('p', '当前阶段：' + (phaseLabels[task.phase] ?? task.phase)));
      }
      if (task.error_code) {
        nodes.push(element('p', (task.error_cause?.label ?? '等待原因') + ' · ' + task.error_code));
        const detail = task.error_detail ?? task.error_cause?.description ?? '';
        if (detail) nodes.push(element('p', detail));
      }
      const actions = [];
      if (task.id) actions.push(button('查看任务', () => openTask(task.id), 'quiet'));
      if (value.logs_url) actions.push(link(value.logs_url, '原始日志'));
      if (value.runs_url) actions.push(link(value.runs_url, '执行记录'));
      actions.forEach((node, index) => { if (index > 0) nodes.push(' · '); nodes.push(node); });
      if (Array.isArray(value.allowed_next_steps) && value.allowed_next_steps.length) {
        nodes.push(note('允许的下一步：' + value.allowed_next_steps.map(op => ({ 'task.pause': '暂停', 'task.cancel': '取消', 'task.retry': '重试', 'task.instructions': '追加指令', 'task.contract': '修订目标与验收', 'task.adopt-config': '采用新配置' }[op] ?? String(op))).join('、')));
      }
      return true;
    }
    if (Array.isArray(value.projects)) {
      for (const project of value.projects) {
        if (!isPlainRecord(project)) continue;
        const name = project.full_name || project.repository || project.id;
        if (!name) continue;
        const statusPart = typeof project.enabled === 'boolean' ? ' · ' + (project.enabled ? '已启用' : '已停用') : '';
        const gaps = Array.isArray(project.configuration_gaps) ? project.configuration_gaps.filter(Boolean) : [];
        nodes.push(element('p', name + statusPart + (gaps.length ? ' · 待补：' + gaps.join('、') : '')));
      }
      for (const repo of Array.isArray(value.pending_repositories) ? value.pending_repositories : []) {
        if (!isPlainRecord(repo) || !repo.full_name) continue;
        nodes.push(element('p', repo.full_name + ' · 待接入（未启动' + (repo.self_start ? '，可自行启动' : '，启动需超级管理员同意') + '）'));
      }
      return false;
    }
    if (isPlainRecord(value.repository) && value.repository.full_name && ['started', 'start_requested', 'withdrawn', 'already_started'].includes(value.state)) {
      const startText = { started: '已启动（权限上限 ' + (value.capability_ceiling || 'issue') + '）', already_started: '已处于启动状态', start_requested: '已提交启动申请，等待超级管理员处理', withdrawn: '已撤回启动申请' }[value.state];
      nodes.push(element('p', value.repository.full_name + ' · ' + startText));
      return false;
    }
    if (Array.isArray(value.tasks)) {
      for (const entry of value.tasks) {
        if (!isPlainRecord(entry)) continue;
        const task = isPlainRecord(entry.task) ? entry.task : entry;
        const title = task.summary ?? task.title ?? task.id;
        const rawStatus = task.status ?? task.state;
        const parts = [title, rawStatus !== undefined ? (states[rawStatus]?.[0] ?? rawStatus) : null].filter(Boolean);
        if (parts.length) nodes.push(element('p', parts.join(' · ')));
      }
      return false;
    }
    if (Array.isArray(value.workflows)) {
      for (const workflow of value.workflows) {
        if (typeof workflow === 'string') {
          if (workflow.trim()) nodes.push(element('p', workflow));
          continue;
        }
        if (!isPlainRecord(workflow)) continue;
        if (isPlainRecord(workflow.prompt) && typeof workflow.prompt.version === 'string') {
          const name = workflow.name || workflow.workflow_name || workflow.workflow_path || '未命名工作流';
          const source = workflow.prompt.source;
          const sourceLabel = (typeof layerNames !== 'undefined' && source != null ? layerNames[source] : null) ?? source ?? '未知来源';
          nodes.push(element('p', name + ' · 生效来源：' + sourceLabel + ' · 版本 ' + workflow.prompt.version.slice(0, 12)));
          continue;
        }
        if ('workflow_path' in workflow || 'readiness' in workflow) {
          const wfName = typeof workflow.workflow_name === 'string' && workflow.workflow_name.trim() ? workflow.workflow_name.trim() : '';
          const wfPath = typeof workflow.workflow_path === 'string' && workflow.workflow_path.trim() ? workflow.workflow_path.trim()
            : (typeof workflow.workflow_basename === 'string' && workflow.workflow_basename.trim() ? workflow.workflow_basename.trim() : '');
          const title = wfName && wfPath && wfName !== wfPath ? `${wfName}（${wfPath}）` : (wfName || wfPath || (typeof workflow.name === 'string' ? workflow.name.trim() : '') || '未命名工作流');
          const readinessText = scheduleGuardReadinessText(workflow.readiness);
          const reason = typeof workflow.readiness_reason === 'string' && workflow.readiness_reason.trim() ? workflow.readiness_reason.trim() : null;
          const parts = [title, readinessText, reason].filter(Boolean);
          if (parts.length) nodes.push(element('p', parts.join(' · ')));
          continue;
        }
        const wfName = typeof workflow.name === 'string' && workflow.name.trim() ? workflow.name.trim() : '';
        const wfPath = typeof workflow.path === 'string' && workflow.path.trim() ? workflow.path.trim() : '';
        const title = wfName && wfPath && wfName !== wfPath ? `${wfName}（${wfPath}）` : (wfName || wfPath);
        const wfState = typeof workflow.state === 'string' && workflow.state.trim() ? workflow.state.trim() : null;
        const parts = [title, wfState].filter(Boolean);
        if (parts.length) nodes.push(element('p', parts.join(' · ')));
      }
      return false;
    }
    return false;
  };
  const output = (parent, label, value, receipt = false) => {
    const box = element(receipt ? 'details' : 'article', '', 'management-observation' + (receipt ? ' management-receipt' : ' management-answer'));
    box.append(element(receipt ? 'summary' : 'strong', label));
    if (typeof value === 'string') box.append(element('p', value));
    else {
      if (isPlainRecord(value)) {
        const nodes = [];
        try {
          const shouldOpen = appendStructuredOutput(nodes, value) === true;
          if (shouldOpen) box.open = true;
          if (nodes.length) box.append(...nodes);
        } catch {
          // Fall back to raw JSON below so an unexpected result shape never breaks the conversation.
        }
      }
      const details = element('details', ''); details.append(element('summary', '原始事实与确认记录'), element('pre', safeJson(value))); box.append(details);
    }
    parent.append(box); return box;
  };
  function applyEvent(row, { historical = false, batchMarkdown = null, container = turnsList } = {}) {
    const data = isPlainRecord(row?.data) ? row.data : {}, currentTurn = turn(row.message_id, container), replies = currentTurn.replies, at = Date.parse(row.created_at);
    const writeMarkdown = item => { if (historical && batchMarkdown) batchMarkdown.add(item); else queueMarkdown(item); };
    if (Number.isFinite(at) && !(at <= currentTurn.lastActivity)) currentTurn.lastActivity = at;
    if (row.type === 'running' || row.type === 'model_start') {
      currentTurn.state = 'running'; currentTurn.stage = data.turn > 0 ? '正在整理结果' : '正在分析请求';
      if (row.type === 'model_start') finishAnswer(currentTurn);
      if (!historical && (!active || !unfinished(turns.get(active)?.state))) { active = row.message_id; updateBusy(); }
    } else if (row.type === 'tool_call' && data.native) {
      finishAnswer(currentTurn);
      currentTurn.stage = nativeStep(currentTurn, data, row.sequence, at).caption.textContent;
    } else if (row.type === 'tool_result' && data.native) {
      nativeResult(currentTurn, data, row.sequence, at); currentTurn.stage = '正在整理结果';
    } else if (row.type === 'progress') {
      // Notices of a Pi turn (#1296): compaction, a restart after an edit, steps left out by the rate limit.
      const text = managementProgressNotice(data);
      if (text) { currentTurn.stepsBody.append(element('p', text, 'management-step-note')); currentTurn.notes++; if (data.notice === 'compacting') currentTurn.stage = '正在压缩上下文'; }
    } else if (row.type === 'tool_call') {
      finishAnswer(currentTurn);
      const step = toolStep(currentTurn, data, row.sequence);
      currentTurn.stage = step.box.querySelector('.management-step-caption')?.textContent || '执行中';
    } else if (row.type === 'tool_result') {
      const receipt = data.result;
      const receiptRecord = isPlainRecord(receipt) ? receipt : null;
      const step = currentTurn.steps.find(item => data.call_id ? item.id === data.call_id : item.name === data.name && item.state === 'running') ?? toolStep(currentTurn, data, row.sequence);
      const ownStep = ['start_own_task', 'continue_own_task', 'list_own_tasks'].includes(step.name);
      if (!historical && step.name === 'start_repository' && receiptRecord?.state === 'started' && receiptRecord.repository?.id) {
        if (!projects.some(p => String(p.id) === String(receiptRecord.repository.id))) projects.push({ id: String(receiptRecord.repository.id), full_name: receiptRecord.repository.full_name, enabled: true, configuration_gaps: [] });
        const pendingIndex = pendingRepositories.findIndex(r => String(r.id) === String(receiptRecord.repository.id));
        if (pendingIndex >= 0) pendingRepositories.splice(pendingIndex, 1);
        syncRecommendations();
        api('/api/repositories').then(list => {
          if (me?.id === user && Array.isArray(list?.repositories)) { repositories = list.repositories; if (typeof syncScopePicker === 'function') syncScopePicker(); }
        }).catch(() => {});
      }
      const isCommandReceipt = !!(receiptRecord && typeof receiptRecord.operation === 'string' && receiptRecord.operation && typeof receiptRecord.state === 'string' && receiptRecord.state && (step.name === 'management_command' || typeof receiptRecord.id === 'string'));
      setStepState(step, isCommandReceipt
        ? receiptRecord.state
        : (ownStep || step.name === 'start_repository') && receiptRecord?.error ? 'failed'
        : receiptRecord?.state === 'failed' ? 'failed' : 'succeeded');
      try {
        if (isCommandReceipt) commandReceipt(replies, receiptRecord, step, next => { setStepState(step, next.state); paintTurn(currentTurn); });
        else output(step.detail, ownStep ? '独立任务结果' : '查询事实', receipt, true);
      } catch {
        const fallback = element('details', '', 'management-observation management-receipt');
        fallback.append(element('summary', isCommandReceipt ? '操作确认记录' : ownStep ? '独立任务结果' : '查询事实'));
        const details = element('details', ''); details.append(element('summary', '原始事实与确认记录'), element('pre', safeJson(receipt)));
        fallback.append(details);
        step.detail.append(fallback);
      }
      currentTurn.stage = '正在整理结果';
      if (!historical) onActivity(!!active, true);
    } else if (row.type === 'reply') {
      const item = answer(currentTurn); item.text = typeof data.text === 'string' ? data.text : String(data.text ?? ''); writeMarkdown(item); finishAnswer(currentTurn);
      if (!historical) onActivity(!!active, true);
    } else if (row.type === 'message') {
      // A progress message the assistant sent while working (#435): its own labelled entry, in order, before the final answer.
      finishAnswer(currentTurn);
      const item = answer(currentTurn); item.node.classList.add('management-progress-message');
      item.node.prepend(element('span', '进展消息 ' + (data.sequence ?? ''), 'management-progress-label'));
      item.text = typeof data.text === 'string' ? data.text : String(data.text ?? ''); writeMarkdown(item); finishAnswer(currentTurn);
      currentTurn.stage = '已发送进展'; if (!historical) onActivity(!!active, true);
    } else if (row.type === 'model_retry') {
      // The failed attempt's partial answer is not the answer: drop it, the retry writes a new one.
      if (currentTurn.provisional) {
        pendingMarkdown.delete(currentTurn.provisional);
        batchMarkdown?.delete(currentTurn.provisional);
        currentTurn.provisional.node.remove(); currentTurn.provisional = null;
      }
      currentTurn.stage = `模型暂时没有响应，正在重试（第 ${data.retry}/${data.retries} 次）`;
    } else if (row.type === 'text') {
      const item = answer(currentTurn); item.text += typeof data.delta === 'string' ? data.delta : ''; writeMarkdown(item);
      currentTurn.stage = '正在回复'; if (!historical) showStatus('助手正在回复…');
    } else if (row.type === 'tool_error') {
      const step = currentTurn.steps.find(item => data.call_id ? item.id === data.call_id : item.name === data.name && item.state === 'running') ?? toolStep(currentTurn, data, row.sequence);
      setStepState(step, currentTurn.state === 'stopped' ? 'interrupted' : 'failed');
      step.detail.append(element('p', '操作未完成：' + (data.error ?? '未知错误'), 'management-run-notice'));
    } else if (row.type === 'paused') { currentTurn.state = 'paused'; finishAnswer(currentTurn); }
    else if (row.type === 'done') {
      finishTurn(currentTurn, data.state ?? 'completed', row.created_at);
      if (!historical && active === row.message_id) {
        const next = [...turns.entries()].find(([, item]) => unfinished(item.state));
        if (next) { active = next[0]; updateBusy(); }
      }
    } else if (row.type === 'error' || row.type === 'stopped') {
      finishTurn(currentTurn, row.type === 'error' ? 'failed' : 'stopped', row.created_at);
      if (!currentTurn.notice) {
        // #56: a personal-executor failure names its own fix: what to start or change, and the settings page for it.
        const personalCopy = personalExecutorErrorCopy(data.error);
        if (row.type === 'error' && personalCopy) {
          currentTurn.notice = element('p', '', 'management-run-notice');
          currentTurn.notice.append(personalCopy.head, ' ', personalCopy.link);
          if (data.notice) currentTurn.notice.append(element('span', '（' + data.notice + '）'));
        } else {
          currentTurn.notice = element('p', row.type === 'stopped' ? '已停止后续处理。已提交的操作仍保留结果，请在执行进展中核对。' : managementTurnErrorNotice(data), 'management-run-notice');
        }
        replies.append(currentTurn.notice);
      }
      if (!historical) {
        if (active === row.message_id) {
          const next = [...turns.entries()].find(([, item]) => unfinished(item.state));
          if (next) { active = next[0]; updateBusy(); }
        }
        onActivity(!!active, true);
      }
    }
    paintTurn(currentTurn);
  }
  function event(row) {
    if (row.sequence <= cursor) return; cursor = row.sequence;
    applyEvent(row, { historical: false });
    unseenOutput = true; scrollOutput();
  }
  // Renders a page of historical turns off-screen with synchronous Markdown so prepend can compensate scrollHeight accurately.
  function renderHistoryBatch(pageMessages, pageEvents, { prepend = false } = {}) {
    const batchNodes = [], batchMarkdown = new Set(), batchIds = new Set(), addedMessages = [];
    const collector = { append(node) { batchNodes.push(node); } };
    for (const msg of pageMessages || []) {
      if (turns.has(msg.id)) {
        // #56: a message whose turn is already drawn still refreshes the record the turn reads — a turn that began
        // before the assistant's artifact landed shows it once the page carries it home.
        const existing = turns.get(msg.id);
        if (existing?.refreshUser && (Array.isArray(msg.attachments) ? msg.attachments.length : 0) > (existing.attachmentCount ?? 0)) {
          messages.set(msg.id, msg); existing.refreshUser();
        }
        continue;
      }
      messages.set(msg.id, msg);
      batchIds.add(msg.id);
      addedMessages.push(msg);
      turn(msg.id, collector);
    }
    for (const row of pageEvents || []) {
      if (!batchIds.has(row.message_id)) continue;
      applyEvent(row, { historical: true, batchMarkdown, container: collector });
    }
    for (const msg of addedMessages) {
      const value = turns.get(msg.id);
      if (!value) continue;
      if (!unfinished(msg.state)) finishTurn(value, msg.state, msg.updated_at);
      else {
        if (updating(msg.state)) value.state = msg.state;
        paintTurn(value);
      }
    }
    for (const item of batchMarkdown) renderManagementMarkdown(item.body, item.text);
    batchMarkdown.clear();
    if (!batchNodes.length) return 0;
    if (prepend) turnsList.prepend(...batchNodes);
    else turnsList.append(...batchNodes);
    return batchNodes.length;
  }
  async function loadOlderHistory() {
    if (!conversation || !loadedInitial || loadingOlder || !hasOlder || !oldestCursor || disposed) return;
    const id = conversation, generation = scopeGeneration, before = oldestCursor;
    loadingOlder = true; olderError = null; updateHistoryBar();
    const controller = new AbortController();
    olderController = controller;
    let phase = 'fetch';
    try {
      const page = await api(endpoint + '/conversations/' + id + '/events?before=' + encodeURIComponent(before) + '&limit=' + HISTORY_PAGE_SIZE, 'GET', undefined, { signal: controller.signal });
      if (!alive(generation) || conversation !== id) return;
      phase = 'render';
      updateConversationItem(page.conversation);
      const prevScrollHeight = feed.scrollHeight, prevScrollTop = feed.scrollTop;
      renderHistoryBatch(page.messages, page.events, { prepend: true });
      hasOlder = !!page.has_older;
      oldestCursor = page.oldest_cursor ?? null;
      loadedOlderOnce = true;
      loadingOlder = false;
      updateHistoryBar();
      const delta = feed.scrollHeight - prevScrollHeight;
      if (delta !== 0) setFeedScrollTop(Math.max(0, prevScrollTop + delta));
    } catch (err) {
      if (!alive(generation) || conversation !== id) return;
      loadingOlder = false;
      olderError = { phase, err };
      updateHistoryBar();
    } finally {
      if (olderController === controller) olderController = null;
    }
  }
  async function read() {
    if (reading || !conversation || disposed) return reading;
    showConversation(); reconnect.hidden = true; showStatus();
    const id = conversation, generation = scopeGeneration;
    const work = (async () => {
      let phase = 'fetch';
      try {
        while (alive(generation) && conversation === id) {
          streamController = new AbortController();
          let pending = null, titlePending = false;
          if (!loadedInitial) {
            phase = 'fetch';
            const page = await api(endpoint + '/conversations/' + id + '/events?limit=' + HISTORY_PAGE_SIZE, 'GET', undefined, { signal: streamController.signal });
            if (!alive(generation) || conversation !== id) return;
            phase = 'render';
            updateConversationItem(page.conversation);
            renderHistoryBatch(page.messages, page.events, { prepend: false });
            const latestSeq = Number(page.latest_sequence ?? 0);
            if (Number.isFinite(latestSeq) && latestSeq > cursor) cursor = latestSeq;
            hasOlder = !!page.has_older;
            oldestCursor = page.oldest_cursor ?? null;
            initialTurnCount = turns.size;
            loadedInitial = true;
            updateHistoryBar();
            pending = (page.messages || []).find(message => unfinished(message.state)) ?? null;
            titlePending = !!page.title_pending;
            active = pending?.id ?? null; historyReady = true; updateBusy();
            if (pending) showStatus('处理中 · 可以继续写草稿，离开助手页后仍会继续');
            else showStatus('就绪 · 操作结果可在执行进展中核对');
            followOutput = true; unseenOutput = false; latest.hidden = true;
            setFeedScrollTop(feed.scrollHeight);
          } else {
            phase = 'fetch';
            const page = await api(endpoint + '/conversations/' + id + '/events?after=' + cursor, 'GET', undefined, { signal: streamController.signal });
            if (!alive(generation) || conversation !== id) return;
            phase = 'render';
            updateConversationItem(page.conversation);
            const pageMessages = page.messages || [];
            const eventMessageIds = new Set((page.events || []).filter(row => row.sequence > cursor).map(row => row.message_id));
            const relevantMessages = pageMessages.filter(msg =>
              turns.has(msg.id) || eventMessageIds.has(msg.id) || unfinished(msg.state) || (!hasOlder && !turns.size));
            for (const message of relevantMessages) {
              messages.set(message.id, message);
              // #56: a message that gained an attachment since its turn was drawn (an assistant artifact born bound
              // to it) redraws the user message it carries, not only the answer the assistant wrote.
              const existing = turns.get(message.id);
              if (existing?.refreshUser && (Array.isArray(message.attachments) ? message.attachments.length : 0) > (existing.attachmentCount ?? 0)) existing.refreshUser();
            }
            for (const row of page.events || []) event(row);
            pending = pageMessages.find(message => unfinished(message.state)) ?? null;
            titlePending = !!page.title_pending;
            // The idle controls can shrink the feed after the reader has already returned to the bottom.
            const atLatest = followOutput && !unseenOutput && feed.scrollHeight - feed.scrollTop - feed.clientHeight <= 1;
            active = pending?.id ?? null; historyReady = !page.has_more; updateBusy();
            if (page.has_more) continue;
            for (const message of relevantMessages) {
              const value = turn(message.id);
              if (!unfinished(message.state)) finishTurn(value, message.state, message.updated_at);
              else if (updating(message.state)) { value.state = message.state; paintTurn(value); }
            }
            updateHistoryBar();
            if (pending) showStatus('处理中 · 可以继续写草稿，离开助手页后仍会继续');
            else showStatus('就绪 · 操作结果可在执行进展中核对');
            if (atLatest) scrollOutput(true);
          }
          if (!pending && !titlePending) break;
          phase = 'fetch';
          streamController = new AbortController();
          const response = await fetch(endpoint + '/conversations/' + id + '/events?stream=1&after=' + cursor, { signal: streamController.signal });
          if (!response.ok) throw new Error('读取运行流失败，请重新连接。');
          const reader = response.body.getReader(), decoder = new TextDecoder(); let text = '';
          for (;;) {
            phase = 'fetch';
            const part = await reader.read(); if (!alive(generation) || conversation !== id) { await reader.cancel(); return; }
            if (part.done) {
              if (text.trim()) {
                const parsed = JSON.parse(text);
                phase = 'render';
                event(parsed);
              }
              break;
            }
            text += decoder.decode(part.value, { stream: true });
            let at;
            while ((at = text.indexOf('\n')) >= 0) {
              const line = text.slice(0, at); text = text.slice(at + 1);
              if (line) {
                phase = 'fetch';
                const parsed = JSON.parse(line);
                phase = 'render';
                event(parsed);
              }
            }
          }
        }
      } catch (err) {
        if (alive(generation)) {
          reconnect.hidden = false;
          const reason = globalErrorText(err);
          showError(new Error(phase === 'render'
            ? '会话内容渲染失败，请刷新页面或重新连接。' + reason
            : '连接已中断，已提交的操作会继续。点击重新连接以读取进展。' + reason));
        }
      }
    })();
    reading = work;
    try { await work; } finally { if (reading === work) reading = null; if (!disposed && generation !== scopeGeneration && conversation) void read(); }
  }
  function updateConversationItem(item) {
    if (!item) return;
    const at = sessionItems.findIndex(existing => existing.id === item.id);
    const previous = sessionItems[at];
    if (!previous) return;
    const changed = previous.title !== item.title || previous.last_activity_at !== item.last_activity_at;
    sessionItems[at] = item;
    if (!changed) return;
    sessionItems.sort((a, b) => String(b.last_activity_at || '').localeCompare(String(a.last_activity_at || '')) || String(b.created_at || '').localeCompare(String(a.created_at || '')));
    renderConversations(sessionItems);
  }
  function renderConversations(all) {
    sessionItems = all;
    const held = conversations.contains(document.activeElement) ? document.activeElement : null;
    const focused = held?.dataset.conversationId || null, focusedDelete = held?.dataset.deleteConversationId || null;
    let restoreFocus;
    conversations.replaceChildren(...all.map(item => {
      const entry = document.createElement('li');
      const choose = button('', () => { setSessionsOpen(false); openConversation(false, item.id).catch(showAccessError); }, 'quiet management-conversation');
      choose.dataset.conversationId = item.id;
      if (item.id === conversation) choose.setAttribute('aria-current', 'true');
      const title = element('strong', item.title || '新会话');
      title.title = title.textContent;
      const time = element('time', '最后活动 ' + timeText(item.last_activity_at));
      time.dateTime = item.last_activity_at;
      choose.append(title, time);
      if (focused === item.id) restoreFocus = choose;
      // #56: a deletion is per conversation and cannot be undone, so its own control asks again and says what it removes.
      const remove = button('删除', () => { removeConversation(item).catch(showError); }, 'quiet destructive management-conversation-delete');
      remove.dataset.deleteConversationId = item.id;
      remove.setAttribute('aria-label', '删除会话「' + (item.title || '新会话') + '」');
      if (focusedDelete === item.id) restoreFocus = remove;
      entry.append(choose, remove); return entry;
    }));
    restoreFocus?.focus({ preventScroll: true });
  }
  // The server removes everything derived from the conversation and keeps a tombstone, so the list is read again
  // afterwards and what stays on screen is what the server kept. A conversation that is not open only leaves the list.
  async function removeConversation(item) {
    const id = item.id;
    if (removing) return;
    removing = true;
    try {
      const confirmed = await askConfirm({
        title: '删除这个会话？',
        body: [
          '删除后无法恢复。这个会话的消息与执行过程、模型请求与回复内容、工具结果文件，以及由它发起的独立任务都会被清除。',
          ['保留：用量与成本统计、操作确认记录（不含请求内容）', '不受影响：飞书聊天记录、个人记忆、项目任务与 PR'],
          '正在执行的回合会立即中止。'
        ],
        action: '删除会话',
        danger: true,
        run: () => api(endpoint + '/conversations/' + encodeURIComponent(id), 'DELETE')
      });
      if (!confirmed || disposed) return;
      drafts.delete(id); prefilledDrafts.delete(id);
      if (stored(conversationKey()) === id) { try { localStorage.removeItem(conversationKey()); } catch { /* Session still works when storage is disabled. */ } }
      const generation = scopeGeneration;
      const all = (await api(endpoint + '/conversations')).conversations.filter(entry => entry.scope === scope);
      if (!alive(generation)) return;
      if (conversation === id) {
        // The open conversation is gone: its draft goes with it, and opening the next one must not save that draft back.
        conversation = null; message.value = '';
        if (all.length) await openConversation(false, all[0].id);
        else showEmptyConversations(all);
      } else renderConversations(all);
      // The deleted row took the focus with it; the control that replaces a conversation is the one to continue from.
      fresh.focus({ preventScroll: true });
    } finally { removing = false; }
  }
  // Deleting the last conversation of a scope leaves nothing to open: no conversation is created on the reader's behalf,
  // so a deleted conversation never comes back as an empty one, and the next one starts from an explicit action.
  function showEmptyConversations(all) {
    ++scopeGeneration; streamController?.abort(); olderController?.abort(); olderController = null;
    dropAttachments();
    conversation = null; active = null; submitting = false; historyReady = false; opening = false; emptyScope = true; dynamicRecommendations = null;
    loadedInitial = false; hasOlder = false; oldestCursor = null; loadingOlder = false; olderError = null; loadedOlderOnce = false; initialTurnCount = 0;
    cursor = 0; lastScrollTop = 0; expectedScrollTop = null; historyBarKey = '';
    turns.clear(); messages.clear(); pendingMarkdown.clear(); followOutput = true; unseenOutput = false; latest.hidden = true; reconnect.hidden = true;
    historyBar.hidden = true; delete historyBar.dataset.state; historyBar.replaceChildren();
    turnsList.replaceChildren(); welcome.hidden = false; message.value = '';
    renderConversations(all);
    showConversation();
    showStatus('这个范围已没有会话。点击「新建会话」开始新的对话。');
    syncRecommendations(); updateBusy();
  }
  function inspectQueuedOnboarding() {
    const queued = typeof peekRepositoryOnboarding === 'function' ? peekRepositoryOnboarding() : null;
    if (!queued) return null;
    const startedMatch = projects.find(p => String(p.id) === queued.id) || repositories.find(p => String(p.id) === queued.id);
    const pendingMatch = pendingRepositories.find(p => String(p.id) === queued.id);
    const started = !!(queued.started || startedMatch);
    const fullName = queued.full_name || startedMatch?.full_name || pendingMatch?.full_name || null;
    const expectedScope = started ? 'project:' + queued.id : 'platform';
    return { queued, started, fullName, expectedScope };
  }
  function applyDraftToCurrentConversation(prompt, { hasMessages = false, suggestionId = null } = {}) {
    if (!conversation) return;
    if (suggestionId) message.dataset.suggestionId = suggestionId;
    else delete message.dataset.suggestionId;
    if (hasMessages) {
      const existingDraft = drafts.get(conversation) ?? '';
      if (prefilledDrafts.get(conversation) === existingDraft) {
        drafts.delete(conversation);
        prefilledDrafts.delete(conversation);
        message.value = '';
      } else {
        message.value = existingDraft;
      }
      message.focus();
      return;
    }
    const existingDraft = drafts.get(conversation) ?? '';
    const canReplace = !existingDraft.trim() || prefilledDrafts.get(conversation) === existingDraft;
    if (canReplace) {
      message.value = prompt;
      drafts.set(conversation, prompt);
      prefilledDrafts.set(conversation, prompt);
    } else {
      message.value = existingDraft;
    }
    message.focus();
  }
  async function applyQueuedOnboarding() {
    const pending = inspectQueuedOnboarding();
    if (!pending) return false;
    const { queued, started, fullName, expectedScope } = pending;
    if (scope !== expectedScope && available(expectedScope)) {
      if (started && location.hash === '#/management') history.replaceState(null, '', `#/projects/${encodeURIComponent(queued.id)}/management`);
      if (applyScope(expectedScope)) { await openConversation().catch(showAccessError); return true; }
    }
    const prompt = queued.prompt || repositoryOnboardingPrompt({ id: queued.id, full_name: fullName, started });
    if (queued.topicKey || queued.newConversation) {
      if (queued.topicKey && conversation) {
        const currentItem = sessionItems.find(item => item.id === conversation);
        if (currentItem?.topic_key === queued.topicKey && loadedInitial && (turns.size > 0 || active)) {
          clearRepositoryOnboarding();
          drafts.set(conversation, message.value);
          applyDraftToCurrentConversation(prompt, { hasMessages: true, suggestionId: queued.suggestionId || null });
          return true;
        }
      }
      await openConversation().catch(showAccessError);
      return true;
    }
    if (!conversation) return false;
    clearRepositoryOnboarding();
    if (queued.suggestionId) message.dataset.suggestionId = queued.suggestionId;
    else delete message.dataset.suggestionId;
    message.value = prompt; drafts.set(conversation, prompt);
    message.focus();
    return true;
  }
  async function openConversation(create = false, selected = null) {
    if (conversation) drafts.set(conversation, message.value);
    dropAttachments();
    const generation = ++scopeGeneration; streamController?.abort(); olderController?.abort(); olderController = null;
    conversation = null; active = null; submitting = false; historyReady = false; opening = true; emptyScope = false; dynamicRecommendations = null;
    loadedInitial = false; hasOlder = false; oldestCursor = null; loadingOlder = false; olderError = null; loadedOlderOnce = false; initialTurnCount = 0;
    cursor = 0; lastScrollTop = 0; expectedScrollTop = null; historyBarKey = '';
    turns.clear(); messages.clear(); pendingMarkdown.clear(); followOutput = true; unseenOutput = false; latest.hidden = true; reconnect.hidden = true;
    historyBar.hidden = true; delete historyBar.dataset.state; historyBar.replaceChildren();
    turnsList.replaceChildren(); welcome.hidden = false; message.value = '';
    syncRecommendations(); updateBusy();
    // The list on screen is the previous scope's (or the previous pick) until the new one arrives: none of it is current now.
    for (const choose of conversations.querySelectorAll('[aria-current]')) choose.removeAttribute('aria-current');
    showStatus('正在读取会话…');
    try {
      const pending = !create && !selected ? inspectQueuedOnboarding() : null;
      const topicRequest = pending && pending.expectedScope === scope && (pending.queued.topicKey || pending.queued.newConversation) ? pending : null;
      const listed = await api(endpoint + '/conversations');
      // #56: the list also says whether the deployment runs a transcription service, so the composer offers voice
      // transcription exactly where it exists and nowhere else.
      transcriptionConfigured = listed.transcription_configured === true;
      const all = listed.conversations.filter(item => item.scope === scope);
      if (!alive(generation)) return;
      if (topicRequest) {
        const canOpen = scope === 'platform' ? (projects.length || pendingRepositories.length || me?.role === 'super_admin') : !!scopeProject(scope);
        if (!canOpen) {
          clearRepositoryOnboarding();
          showAccessError(Object.assign(new Error(managementAccessHints.scope_forbidden), { code: 'scope_forbidden' }));
          return;
        }
        clearRepositoryOnboarding();
        const body = { scope };
        if (topicRequest.queued.topicKey) body.topic_key = topicRequest.queued.topicKey;
        if (topicRequest.queued.title) body.title = topicRequest.queued.title;
        const result = await api(endpoint + '/conversations', 'POST', body); if (!alive(generation)) return;
        const resolved = result.conversation;
        conversation = resolved.id;
        const merged = [resolved, ...all.filter(item => item.id !== resolved.id)]
          .sort((a, b) => String(b.last_activity_at || '').localeCompare(String(a.last_activity_at || '')) || String(b.created_at || '').localeCompare(String(a.created_at || '')));
        renderConversations(merged); remember(conversationKey(), conversation);
        const prompt = topicRequest.queued.prompt || repositoryOnboardingPrompt({ id: topicRequest.queued.id, full_name: topicRequest.fullName, started: topicRequest.started });
        applyDraftToCurrentConversation(prompt, { hasMessages: Number(resolved.message_count ?? 0) > 0, suggestionId: topicRequest.queued.suggestionId || null });
        void read();
      } else {
        if (create || !all.length) {
          const canOpen = scope === 'platform' ? (projects.length || pendingRepositories.length || me?.role === 'super_admin') : !!scopeProject(scope);
          if (!canOpen) {
            showAccessError(Object.assign(new Error(managementAccessHints.scope_forbidden), { code: 'scope_forbidden' }));
            return;
          }
          const result = await api(endpoint + '/conversations', 'POST', { scope: scope }); if (!alive(generation)) return;
          conversation = result.conversation.id; all.unshift(result.conversation);
        } else conversation = all.find(item => item.id === (selected || stored(conversationKey())))?.id ?? all[0].id;
        renderConversations(all); remember(conversationKey(), conversation); message.value = drafts.get(conversation) ?? '';
        await applyQueuedOnboarding();
        if (!alive(generation)) return;
        void read();
      }
    } catch (err) {
      if (alive(generation)) showAccessError(err);
    } finally { if (alive(generation)) { opening = false; updateBusy(); } }
  }
  async function submit(body, sourceMessage = crypto.randomUUID(), sentAttachments = null) {
    if (!conversationIdle()) return false;
    const id = conversation, generation = scopeGeneration; submitting = true; updateBusy(); showStatus();
    try {
      const result = await api(endpoint + '/conversations/' + id + '/messages', 'POST', { source_message: sourceMessage, ...body });
      if (!alive(generation) || conversation !== id) return true;
      prefilledDrafts.delete(id);
      const currentItem = sessionItems.find(item => item.id === id);
      if (currentItem) currentItem.message_count = Math.max(1, Number(currentItem.message_count ?? 0) + 1);
      messages.set(result.id, { source_message: sourceMessage, input: body, state: result.state, created_at: new Date().toISOString(),
        ...(sentAttachments?.length ? { attachments: sentAttachments } : {}) }); turn(result.id); active = result.id;
      followOutput = true; setSessionsOpen(false); scrollOutput(true); showStatus('请求已发送 · 正在连接助手'); void read(); return true;
    } catch (err) { if (alive(generation)) showError(err); return false; }
    finally { if (alive(generation)) { submitting = false; updateBusy(); } }
  }
  input.onsubmit = async event => {
    event.preventDefault(); const value = message.value, id = conversation;
    // Attachments are sent by id with the message; one that is still uploading or was refused is not sent with it.
    const sent = readyAttachments();
    if (!value.trim() && !sent.length) return;
    // The server binds this in the message's own transaction; the composer says the same thing first, in the
    // person's own language, so a voice-only round trip is never needed to learn it (#56).
    if (!value.trim() && sent.length && sent.every(entry => entry.kind === 'audio') && !sent.every(entry => entry.transcriptState === 'ready')) {
      showError(Object.assign(new Error('仅含语音的消息需要先完成转写，或同时输入文字。'), { code: 'one_management_input_required' }));
      return;
    }
    const body = { content: value, ...(sent.length ? { attachments: sent.map(entry => entry.resource_id) } : {}) };
    if (!await submit(body, undefined, sent.map(entry => ({ resource_id: entry.resource_id, kind: entry.kind, name: entry.name, mime: entry.mime, bytes: entry.size,
      ...(entry.kind === 'audio' ? { duration: entry.duration, transcript_state: entry.transcriptState === 'ready' ? 'ready' : 'none',
        ...(entry.transcriptState === 'ready' && typeof entry.transcript === 'string' ? { transcript: entry.transcript } : {}) } : {}) })))) return;
    for (const entry of sent) { const index = attachments.indexOf(entry); if (index >= 0) attachments.splice(index, 1); }
    renderAttachments();
    // The receipt belongs to the sending conversation even if another one is now visible. Drop the sent draft,
    // but keep any newer text the person composed while waiting for it.
    if (drafts.get(id) === value) drafts.delete(id);
    if (prefilledDrafts.get(id) === value) prefilledDrafts.delete(id);
    if (conversation === id && message.value === value) message.value = '';
  };
  message.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) { event.preventDefault(); input.requestSubmit(); }
  });
  const applyScope = value => {
    const changed = scope !== value;
    scope = value; scopeLabel.textContent = scopeName(scope); scopeLabel.dataset.scope = scope;
    return changed;
  };
  const elapsedTimer = setInterval(() => { for (const value of turns.values()) if (unfinished(value.state)) paintTurn(value); }, 1000);
  try { await openConversation(); } catch (err) { clearInterval(elapsedTimer); document.removeEventListener('selectionchange', selectionChanged); throw err; }
  return {
    async setScope(value) {
      if (!available(value) && value.startsWith('project:')) {
        const refreshed = await api(endpoint + '/query', 'POST', { operation: 'list_projects', target: { project_id: value.slice(8) }, arguments: { limit: 1 } }).catch(() => null);
        if (refreshed?.projects?.[0]) projects.push(refreshed.projects[0]);
      }
      if (!available(value)) {
        scopeGeneration++; streamController?.abort(); olderController?.abort(); olderController = null; send.disabled = true;
        showAccessError(Object.assign(new Error('当前账号无权管理这个项目。'), { code: 'scope_forbidden' })); return;
      }
      setSessionsOpen(false);
      if (applyScope(value)) await openConversation().catch(showAccessError);
    },
    focus() { message.focus(); },
    // Puts a prepared request in the composer for the person to read and send.
    draft(text) { message.value = text; if (conversation) drafts.set(conversation, text); message.focus(); },
    setRecommendations(items) { syncRecommendations(items); },
    applyOnboarding() { return applyQueuedOnboarding(); },
    dispose() { disposed = true; scopeGeneration++; stopRecording(); streamController?.abort(); olderController?.abort(); olderController = null;
      for (const entry of attachments.splice(0)) {
        if (entry.state === 'ready') void api(endpoint + '/resources/' + encodeURIComponent(entry.resource_id), 'DELETE').catch(() => {});
      }
      clearInterval(elapsedTimer); cancelAnimationFrame(renderFrame); document.removeEventListener('selectionchange', selectionChanged); window.removeEventListener('resize', followAfterResize); pendingMarkdown.clear(); recommendationButtons.clear(); drafts.clear(); prefilledDrafts.clear(); }
  };
}

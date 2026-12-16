// Event tasks (CI observation, Actions failures) have no Issue or PR number.
function projectTaskLabel(task) { return `${kindLabels[task.kind] || task.kind}${task.object_number == null ? '' : ' #' + task.object_number}`; }
const releaseNotesSkill = '.agents/skills/release-notes/SKILL.md';
function modelOption(select, value, caption) { const option = element('option', caption); option.value = value; select.append(option); }
function modelOptions(select, models, selected, empty = null) {
  if (empty) modelOption(select, '', empty);
  for (const model of models) modelOption(select, model.id, `${modelChoiceName(model)} · ${model.repository_id ? '本项目专属' : '部署共享'}${model.key_configured ? '' : ' · Key 已撤销'}`);
  if (selected && !models.some(model => model.id === selected)) modelOption(select, selected, `模型不可用（${selected}）`);
  select.value = selected || '';
}
function projectDefaultModelCard(policy, models, draft, sync, editable = true) {
  const section = card('项目默认模型'), select = document.createElement('select'), message = element('p', '', 'view-error');
  section.dataset.overviewAnchor = 'project-default-model'; message.setAttribute('role', 'alert');
  const selected = models.find(model => model.id === policy.model_id);
  modelOptions(select, models, draft ? draft.defaultId : policy.model_id, '不使用默认模型（继承它的角色会等待配置）');
  select.disabled = !editable;
  select.addEventListener('change', () => { if (draft) { draft.defaultId = select.value; sync?.(); } });
  section.append(note('未在角色设置中单独指定模型的角色（含 Manager）默认使用此项；各角色也可以单独覆写模型与 Agent 后端。'),
    note(policy.model_id && !selected ? `当前默认模型不可用（${policy.model_id}），不会自动换成其他模型。` : selected?.key_configured === false ? `当前默认模型 ${selected.model_name} 的 Key 已撤销，任务会等待配置。` : '需要为个别角色单独指定模型时，可在「AI 团队 → 角色池」配置。'),
    field('默认模型', select),
    consoleLink(`#/projects/${current.id}/roles`, '按角色配置模型', '为 Manager、Reviewer、Dev、Test、QA 等角色单独选择模型与 Agent 后端'),
    message);
  return section;
}
function modelManagementSections(editable = true) {
  const models = current.models, own = card('本项目专属模型'), shared = card('平台共享模型');
  own.dataset.overviewAnchor = 'project-own-models'; shared.dataset.overviewAnchor = 'deployment-shared-models';
  const row = model => { const li = element('li', '', 'model-entry'), result = probeResult('wide-cell'); li.append(modelLabel(model), ...(editable ? [modelActions(model, result), result] : [])); return li; };
  const ownModels = models.filter(model => model.repository_id === current.id), sharedModels = models.filter(model => model.repository_id === null);
  own.append(
    note('本项目专属模型仅对当前仓库可见，API Key 由控制面加密保管，不会进入项目电脑。'),
    ...(ownModels.length ? [providerList(ownModels, row, reloadWith, { editable })] : [note(editable ? '还没有本项目专属模型。点击下方「新增供应商」即可添加。' : '当前没有本项目专属模型。')]),
    ...(editable ? [providerCreate(current.id)] : []),
  );
  const sharedRow = model => { const li = element('li', '', 'model-entry'); li.append(modelLabel(model)); return li; };
  const catalogFold = element('details', '', 'fold model-catalog-inline');
  catalogFold.dataset.testid = 'model-catalog-info';
  let catalogLoaded = false;
  catalogFold.append(element('summary', '在线能力与价格目录状态'));
  catalogFold.addEventListener('toggle', () => {
    if (!catalogFold.open || catalogLoaded) return;
    catalogLoaded = true;
    catalogFold.append(modelCatalogPanel('h4', { allowRefresh: false }));
  });
  shared.append(
    note(isSuperAdminUser()
      ? '平台共享模型由「系统设置 → 共享模型」统一维护，在此只读展示，可供本项目默认模型或角色选用。'
      : '平台共享模型由超级管理员统一维护，在此只读展示，可供本项目默认模型或角色选用。'),
    ...(isSuperAdminUser() ? [consoleLink('#/settings/models', '前往系统设置管理共享模型', '添加或维护跨项目共享的模型供应商')] : []),
    ...(sharedModels.length ? [providerList(sharedModels, sharedRow, reloadWith, { editable: false })] : [note('当前没有可供本项目使用的平台共享模型。')]),
    catalogFold,
  );
  return [own, shared];
}

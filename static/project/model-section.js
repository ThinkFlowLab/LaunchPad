function modelsSection() {
  // Models are configured in two layers (#1122): Project Default Model + Per-Role Model overrides on #/projects/:id/roles.
  // Project-owned models, shared models, and CLI local configs are shown as flat top-level cards (no collapsed catalog trap).
  const draft = { defaultId: current.policy.model_id || '', initialDefault: current.policy.model_id || '' };
  const isDirty = () => draft.defaultId !== draft.initialDefault;
  const canConfigure = isSuperAdminUser() || current.canConfigure === true || current.environment?.can_configure === true;
  const page = element('div', '', 'models-settings');
  let sync = () => {};
  if (canConfigure) {
    const bar = consoleSaveBar({
      status: '已保存',
      dirty: false,
      onSave: async () => {
        try {
          if (!isDirty()) return;
          await patchPolicy({ model_id: draft.defaultId || null });
          current.focusAnchor = 'project-default-model';
          await reloadWith('已保存模型设置');
        } catch (err) { bar.messageEl.textContent = readErrorText(err); }
      },
      onDiscard: async () => {
        if (!isDirty()) return;
        if (!await askConfirm({ title: '放弃未保存的更改？', body: ['将丢弃本页未保存的模型选择，并重新读取已保存的设置。'], action: '放弃更改' })) return;
        await reloadProject();
      },
    });
    sync = () => bar.refresh({ dirty: isDirty(), status: isDirty() ? '有未保存的更改' : '已保存' });
    page.append(bar);
  } else {
    page.append(consoleReadOnlyBanner('当前账号仅有本项目查看权限，模型配置为只读；如需修改请联系项目管理员或超级管理员。'));
  }
  const [ownCard, sharedCard] = modelManagementSections(canConfigure);
  page.append(
    projectDefaultModelCard(current.policy, current.models, draft, sync, canConfigure),
    ownCard,
    sharedCard,
    cliConfigCard(canConfigure),
  );
  return [page];
}

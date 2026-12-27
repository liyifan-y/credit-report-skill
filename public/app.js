(function () {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const BUSINESS_KEYS = [
    'businessNature', 'firstCooperation', 'companyName', 'companyShortName', 'loanType',
    'amount', 'currency', 'marginRatio', 'termValue', 'termUnit', 'purpose', 'rateMode',
    'rateDetail', 'repaymentMethod', 'guaranteeTypes', 'guaranteeDetail', 'projectApproved',
    'midLongTermApproved', 'otherNotes',
  ];

  const REQUIRED = [
    ['businessNature', '业务性质'], ['firstCooperation', '是否首次与我行合作'],
    ['companyName', '企业名称（全称）'], ['companyShortName', '企业简称'], ['loanType', '申请贷款类型'],
    ['amount', '申请金额'], ['currency', '币种'], ['termValue', '期限'], ['termUnit', '期限单位'],
    ['purpose', '资金用途'], ['rateMode', '利率执行方式'], ['rateDetail', '利率水平'],
    ['repaymentMethod', '还款方式'], ['guaranteeDetail', '担保安排说明'],
    ['projectApproved', '是否通过立项'], ['midLongTermApproved', '是否通过对公贷款中长期名单管理核准'],
  ];

  const state = {
    step: 1,
    config: null,
    units: [],
    sections: [],
    workspace: '',
    mode: 'new',
    existingTask: null,
    business: {},
    paths: { materialRoot: '', templatePath: '' },
    modules: {},
    scan: null,
    scanOk: false,
    scanStale: false,
    scanLoading: false,
    openIds: new Set(),
    submitting: false,
    result: null,
    editTaskFile: '',
    availableModels: [],
    modelMeta: null,
    modelDefaults: null,
    checklist: null,
    models: { orchestrator: 'inherit', defaultSubagent: 'inherit', agents: {} },
    demo: null,
    picker: { open: false, mode: 'dir', purpose: 'material', dir: '', parent: '', entries: [], quick: [], roots: [], selectedFile: '', loading: false, error: '' },
  };

  function emptyBusiness() {
    return {
      businessNature: '', firstCooperation: '', companyName: '', companyShortName: '',
      loanType: '', amount: '', currency: '人民币', marginRatio: '', termValue: '', termUnit: '月',
      purpose: '', rateMode: '', rateDetail: '', repaymentMethod: '', guaranteeTypes: [],
      guaranteeDetail: '', projectApproved: '', midLongTermApproved: '', otherNotes: '',
    };
  }

  function isAutoApplicable(unit, business) {
    switch (unit.when) {
      case 'mortgage': return (business.guaranteeTypes || []).includes('抵押');
      case 'guarantee': return (business.guaranteeTypes || []).includes('保证');
      case 'project': return ['房地产开发贷款', '其他类项目贷款'].includes(business.loanType);
      default: return true;
    }
  }

  function toast(message, kind = 'info', ms = 3600) {
    const wrap = $('#toastWrap');
    const el = document.createElement('div');
    el.className = 'toast' + (kind === 'error' ? ' error' : kind === 'warn' ? ' warn' : '');
    el.textContent = message;
    wrap.appendChild(el);
    setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 220); }, ms);
  }

  function modeText() {
    return state.mode === 'edit' ? '修改任务' : '新建任务';
  }

  function normalizeScanForUi(scan) {
    if (!scan) return null;
    return {
      root: scan.root || '',
      effectiveBase: scan.effectiveBase || scan.root || '',
      baseRel: scan.baseRel || '',
      baseMatched: scan.baseMatched !== false,
      totalFiles: scan.totalFiles || 0,
      totalDirs: scan.totalDirs || 0,
      extCounts: scan.extCounts || {},
      topGroups: scan.topGroups || [],
      truncated: !!scan.truncated,
      scannedAt: scan.scannedAt || new Date().toISOString(),
      template: scan.template || null,
      checklistCoverage: scan.checklistCoverage || null,
      moduleScans: scan.moduleScans || {},
      inventory: scan.inventory || [],
    };
  }

  /* ---------------- 本机模型选择 ---------------- */
  const CUSTOM_MODEL_OPTION = '__custom__';
  const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/@+-]{0,79}$/;
  function isValidModelId(v) {
    return MODEL_ID_RE.test(String(v ?? '').trim());
  }

  function normalizeModelSelection(src) {
    const s = src && typeof src === 'object' ? src : {};
    const pickFollow = (v) => {
      const x = String(v ?? '').trim();
      if (!x || x === 'inherit' || x === 'default') return 'inherit';
      return isValidModelId(x) ? x : 'inherit';
    };
    const pickOverride = (v) => {
      const x = String(v ?? '').trim();
      if (!x) return '';
      if (x === 'inherit') return 'inherit';
      if (x === 'default') return '';
      return isValidModelId(x) ? x : '';
    };
    const models = {
      orchestrator: pickFollow(s.orchestrator),
      defaultSubagent: pickFollow(s.defaultSubagent),
      agents: {},
    };
    for (const u of state.units) models.agents[u.id] = pickOverride(s.agents?.[u.id]);
    return models;
  }

  function addCustomModel(id) {
    const list = state.availableModels || [];
    if (!list.some((m) => m.id === id)) {
      state.availableModels = [...list, { id, name: id, custom: true }];
    }
    state.modelMeta = {
      ...(state.modelMeta || {}),
      ok: true,
      models: state.availableModels,
      note: `已配置可选模型 ${state.availableModels.length} 个（含自定义模型；“跟随当前会话模型”始终可用）`,
    };
  }

  function askCustomModelId(prev = '') {
    const cur = prev && prev !== 'inherit' && prev !== 'default' && prev !== CUSTOM_MODEL_OPTION ? prev : '';
    const input = window.prompt('请输入模型 ID（需与当前 AI 助手支持的模型一致，例如 deepseek-v4.1-flash）：', cur);
    if (input === null) return '';
    const id = String(input).trim();
    if (!id) return '';
    if (!isValidModelId(id)) {
      toast('模型 ID 只能包含字母、数字及 . _ : / @ + -，且以字母或数字开头', 'error', 4000);
      return '';
    }
    addCustomModel(id);
    return id;
  }

  function effectiveModelShort(value) {
    const cur = state.modelMeta?.currentModel || '';
    const v = String(value ?? '').trim();
    if (!v || v === 'inherit') return cur ? `跟随当前会话（${cur}）` : '跟随当前会话模型';
    const found = (state.availableModels || []).find((m) => m.id === v);
    return found && found.name && found.name !== v ? `${found.name}（${v}）` : v;
  }

  function modelDisplay(value) {
    const v = String(value ?? '').trim();
    const cur = state.modelMeta?.currentModel || '';
    if (!v || v === 'inherit') return cur ? `跟随当前会话（当前模型 ${cur}）` : '跟随当前会话模型（inherit）';
    return effectiveModelShort(v);
  }

  function modelOptionListHtml(sel) {
    let html = '';
    const known = new Set();
    for (const m of state.availableModels || []) {
      known.add(m.id);
      const label = m.name && m.name !== m.id ? `${m.name} · ${m.id}` : m.id;
      html += `<option value="${esc(m.id)}" ${sel === m.id ? 'selected' : ''}>${esc(label)}</option>`;
    }
    if (sel && sel !== 'inherit' && sel !== 'default' && sel !== CUSTOM_MODEL_OPTION && !known.has(sel)) {
      html += `<option value="${esc(sel)}" selected>自定义 · ${esc(sel)}</option>`;
    }
    html += `<option value="${CUSTOM_MODEL_OPTION}">＋ 自定义模型 ID…</option>`;
    return html;
  }

  function modelOptions(selected) {
    const sel = String(selected ?? '');
    let html = `<option value="inherit" ${sel === 'inherit' ? 'selected' : ''}>${esc(effectiveModelShort('inherit'))}</option>`;
    html += modelOptionListHtml(sel);
    return html;
  }

  function moduleDefaultLabel() {
    const def = state.models.defaultSubagent || 'inherit';
    return def === 'inherit' || def === 'default'
      ? '跟随默认（即跟随当前会话模型）'
      : `跟随默认（${effectiveModelShort(def)}）`;
  }

  function moduleModelOptions(selected) {
    const sel = String(selected ?? '');
    let html = `<option value="" ${sel === '' ? 'selected' : ''}>${esc(moduleDefaultLabel())}</option>`;
    html += `<option value="inherit" ${sel === 'inherit' ? 'selected' : ''}>${esc(effectiveModelShort('inherit'))}</option>`;
    html += modelOptionListHtml(sel);
    return html;
  }

  function refreshModuleModelSelects() {
    $$('#moduleCards select[data-model]').forEach((sel) => {
      const id = sel.dataset.model;
      const val = state.models.agents?.[id] || '';
      sel.innerHTML = moduleModelOptions(val);
      sel.value = val;
      sel.classList.toggle('custom', val !== '');
    });
  }

  function updateModelSummary() {
    const el = $('#modelSummary');
    if (!el) return;
    const agents = state.models.agents || {};
    const custom = state.units.filter((u) => agents[u.id] && agents[u.id] !== 'inherit').length;
    const followOri = state.units.filter((u) => agents[u.id] === 'inherit').length;
    let text = `共 ${state.units.length} 个板块：${custom ? `${custom} 个单独指定模型，` : ''}${followOri ? `${followOri} 个跟随总控，` : ''}其余跟随默认`;
    const cur = state.modelMeta?.currentModel || '';
    if (cur && state.models.orchestrator !== 'inherit' && state.models.orchestrator !== cur) {
      text += `；任务记录的总控模型为 ${state.models.orchestrator}，当前对话实际为 ${cur}，请先在对话底部切换`;
    }
    el.textContent = text;
  }

  function renderModelsUi() {
    const note = $('#modelSourceNote');
    if (note) {
      const meta = state.modelMeta;
      if (!meta) note.textContent = '未获取到模型配置，仅支持“跟随当前会话模型”';
      else if (Array.isArray(meta.models) && meta.models.length) note.textContent = meta.note || `已读取可选模型 ${meta.models.length} 个`;
      else note.textContent = meta.note || '未配置可选模型列表：可点模型下拉框选择“自定义模型 ID…”手动输入，或在 config/models.json 的 availableModels 中填写模型 ID';
    }
    const ori = $('#m-orchestrator');
    const def = $('#m-defaultSubagent');
    if (ori) ori.innerHTML = modelOptions(state.models.orchestrator);
    if (def) def.innerHTML = modelOptions(state.models.defaultSubagent);
    updateModelSummary();
  }

  function initNew(cfg) {
    state.business = emptyBusiness();
    state.paths = { materialRoot: cfg.defaults?.materialRoot || '', templatePath: cfg.defaults?.templatePath || '' };
    state.models = normalizeModelSelection(cfg.modelDefaults || {});
    state.modules = {};
    for (const unit of state.units) {
      const auto = isAutoApplicable(unit, state.business);
      state.modules[unit.id] = {
        applicable: auto, autoApplicable: auto, enabled: auto, requirement: unit.defaultRequirement,
        requirementEdited: false, manualOverride: false, confirm: '', folders: null, folderWarnings: null,
      };
    }
  }

  function applyExistingTask(task) {
    state.mode = 'edit';
    state.existingTask = task;
    state.editTaskFile = task.taskFile || '';
    state.business = { ...emptyBusiness(), ...(task.business || {}) };
    if (!Array.isArray(state.business.guaranteeTypes)) state.business.guaranteeTypes = state.business.guaranteeTypes ? [state.business.guaranteeTypes] : [];
    state.paths = {
      materialRoot: task.paths?.materialRoot || task.materialScan?.root || '',
      templatePath: task.paths?.templateSource === 'builtin' ? '' : (task.paths?.templatePath || task.materialScan?.template?.path || ''),
    };
    state.scan = normalizeScanForUi(task.materialScan);
    state.scanOk = !!(state.scan && state.scan.totalFiles > 0 && state.scan.template?.ok !== false);
    state.scanStale = false;
    state.models = normalizeModelSelection(task.models || state.modelDefaults || {});
    state.modules = {};
    const oldById = new Map((task.modules || []).map((m) => [m.id, m]));
    for (const unit of state.units) {
      const old = oldById.get(unit.id);
      const auto = isAutoApplicable(unit, state.business);
      const ms = state.scan?.moduleScans?.[unit.id];
      const folders = ms?.folders || old?.folders || null;
      const folderWarnings = ms?.warnings || old?.folderWarnings || null;
      const enabled = old ? !!old.enabled : auto;
      state.modules[unit.id] = {
        applicable: old?.applicable !== undefined ? !!old.applicable : auto,
        autoApplicable: auto,
        enabled,
        requirement: old?.requirement || unit.defaultRequirement,
        requirementEdited: old ? (old.requirementEdited !== undefined ? !!old.requirementEdited : old.requirement !== unit.defaultRequirement) : false,
        manualOverride: old ? enabled !== auto : false,
        confirm: old?.confirm || '',
        folders,
        folderWarnings,
      };
      if (old && old.confirm === 'supplement_later' && !enabled) state.modules[unit.id].confirm = 'supplement_later';
    }
  }

  function syncFormFromState() {
    for (const key of BUSINESS_KEYS) {
      const el = document.querySelector(`[data-biz="${key}"]`);
      if (!el) continue;
      const v = state.business[key];
      if (key === 'guaranteeTypes') {
        $$('#guaranteeChips input[type="checkbox"]').forEach((c) => { c.checked = (v || []).includes(c.value); });
      } else if (key === 'rateMode') {
        $$('#rateModeGroup .pill-choice').forEach((b) => {
          const on = b.dataset.value === v;
          b.classList.toggle('active', on);
          b.setAttribute('aria-checked', on ? 'true' : 'false');
        });
      } else {
        el.value = v ?? '';
      }
    }
    $('#f-materialRoot').value = state.paths.materialRoot || '';
    $('#f-templatePath').value = state.paths.templatePath || '';
    const packDest = $('#f-packDest');
    if (packDest) packDest.value = state.mode === 'edit' ? (state.paths.materialRoot || '') : '';
    updateTermEcho();

    $('#modePill').textContent = state.mode === 'edit' && state.existingTask
      ? `修改任务 · v${state.existingTask.revision || 1}`
      : '新建任务';
    $('#editBanner').hidden = state.mode !== 'edit';
    if (state.mode === 'edit' && state.existingTask) {
      $('#editBannerText').textContent = `任务 ${state.existingTask.taskId || ''}（当前 v${state.existingTask.revision || 1}）。保存后总控将按变更范围处理，未变更的板块不会重复撰写。`;
    }
  }

  function updateTermEcho() {
    const v = state.business.termValue;
    const u = state.business.termUnit || '月';
    $('#termEcho').textContent = v ? `报告口径：期限 ${v}${u}` : '期限将同步用于报告结论与测算口径';
  }

  /* ---------------- validation ---------------- */
  function validateStep1(opts = {}) {
    const errors = [];
    let firstEl = null;
    for (const [key, label] of REQUIRED) {
      const v = state.business[key];
      const missing = v === undefined || v === null || String(v).trim() === '';
      if (missing) errors.push(`请填写：${label}`);
      if (key === 'amount' && !missing && !(Number(v) > 0)) errors.push('申请金额须为大于 0 的数字（单位：万元）');
      if (key === 'termValue' && !missing && !(Number(v) > 0)) errors.push('期限须为大于 0 的数字');
      if (missing || ((key === 'amount' || key === 'termValue') && !(Number(v) > 0))) {
        const el = key === 'rateMode' ? $('#rateModeGroup') : document.querySelector(`[data-biz="${key}"]`);
        if (el) { el.classList && el.classList.add('invalid'); if (!firstEl) firstEl = el; }
      } else {
        const el = key === 'rateMode' ? null : document.querySelector(`[data-biz="${key}"]`);
        if (el) el.classList.remove('invalid');
      }
    }
    if (!(state.business.guaranteeTypes || []).length) {
      errors.push('请至少选择一种担保方式');
      $('#guaranteeChips').classList.add('invalid');
    } else $('#guaranteeChips').classList.remove('invalid');
    if (errors.length && opts.focus && firstEl) {
      firstEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      firstEl.focus && firstEl.focus({ preventScroll: true });
    }
    return { ok: errors.length === 0, errors: [...new Set(errors)] };
  }

  function validateStep2() {
    const errors = [];
    if (!state.paths.materialRoot || !state.paths.materialRoot.trim()) errors.push('请选择客户材料文件夹');
    if (!errors.length) {
      if (!state.scan) errors.push('请先点击“扫描检查”，确认材料文件夹可用');
      else if (state.scanStale) errors.push('材料或模板路径已变更，请重新点击“扫描检查”');
      else if (!state.scanOk) errors.push('材料扫描尚未通过，请检查路径后重新扫描');
      else {
        if (state.paths.templatePath && state.scan.template && state.scan.template.ok === false) errors.push(state.scan.template.error || '调查报告模板不可用');
        if (!state.scan.totalFiles) errors.push('客户材料文件夹中没有可识别的文件，无法开展撰写');
      }
    }
    return { ok: errors.length === 0, errors };
  }

  function validateStep3() {
    const errors = [];
    const enabled = state.units.filter((u) => state.modules[u.id]?.enabled);
    if (!enabled.length) errors.push('至少需要启用一个撰写板块');
    for (const u of enabled) {
      if (!String(state.modules[u.id].requirement || '').trim()) errors.push(`「${u.cardTitle}」的撰写要求不能为空`);
    }
    return { ok: errors.length === 0, errors };
  }

  function unresolvedWarnings() {
    return state.units.filter((u) => {
      const m = state.modules[u.id];
      return m && m.enabled && (m.folderWarnings || []).length > 0 && !m.confirm;
    });
  }

  function validateStep4() {
    const errors = [];
    const unresolved = unresolvedWarnings();
    if (unresolved.length) errors.push(`还有 ${unresolved.length} 个板块存在缺失/为空的主要参考文件夹，请在确认区逐项选择处理方式`);
    return { ok: errors.length === 0, errors, unresolved };
  }

  function validateStep(n, opts = {}) {
    if (n === 1) return validateStep1(opts);
    if (n === 2) return validateStep2();
    if (n === 3) return validateStep3();
    if (n === 4) return validateStep4();
    return { ok: true, errors: [] };
  }

  /* ---------------- navigation ---------------- */
  function setStep(n, opts = {}) {
    state.step = n;
    $$('.panel').forEach((p) => { p.hidden = Number(p.dataset.panel) !== n; });
    $$('.step-item').forEach((b) => {
      const s = Number(b.dataset.step);
      b.classList.toggle('active', s === n);
      b.classList.toggle('done', s < n);
    });
    if (n === 2) renderScanState();
    if (n === 3) renderModules();
    if (n === 4) renderReview();
    if (!opts.noScroll) window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function goTo(target) {
    const t = Number(target);
    if (t === state.step) return;
    if (t > state.step) {
      for (let s = state.step; s < t; s++) {
        const r = validateStep(s, { focus: true });
        if (!r.ok) {
          if (s !== state.step) setStep(s);
          toast(r.errors[0], 'warn', 4200);
          if (s === state.step && s === 1) validateStep1({ focus: true });
          return;
        }
      }
    }
    setStep(t);
  }

  /* ---------------- business inputs ---------------- */
  function applyAutoApplicability(opts = {}) {
    for (const unit of state.units) {
      const mod = state.modules[unit.id];
      const auto = isAutoApplicable(unit, state.business);
      mod.autoApplicable = auto;
      if (!mod.manualOverride) {
        const prevEnabled = mod.enabled;
        mod.applicable = auto;
        mod.enabled = auto;
        if (prevEnabled !== mod.enabled && (mod.folderWarnings || []).length) mod.confirm = '';
      }
      if (opts.force) {
        mod.manualOverride = false;
        mod.applicable = auto;
        mod.enabled = auto;
        if (opts.resetConfirm) mod.confirm = '';
      }
    }
  }

  function onBizChange(key, value) {
    state.business[key] = value;
    const el = document.querySelector(`[data-biz="${key}"]`);
    if (el) el.classList.remove('invalid');
    if (key === 'termValue' || key === 'termUnit') updateTermEcho();
    if (['loanType', 'guaranteeTypes'].includes(key)) applyAutoApplicability();
    if (state.step === 3) { renderModules(); }
  }

  function bindBusinessInputs() {
    $$('[data-biz]').forEach((el) => {
      const key = el.dataset.biz;
      if (['rateMode', 'guaranteeTypes'].includes(key)) return;
      const handler = () => onBizChange(key, el.type === 'number' ? el.value : el.value);
      el.addEventListener('input', handler);
      el.addEventListener('change', handler);
    });
    $$('#rateModeGroup .pill-choice').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.value;
        $$('#rateModeGroup .pill-choice').forEach((b) => {
          const on = b === btn;
          b.classList.toggle('active', on);
          b.setAttribute('aria-checked', on ? 'true' : 'false');
        });
        $('#f-rateMode').value = val;
        $('#rateModeGroup').classList.remove('invalid');
        onBizChange('rateMode', val);
      });
    });
    $$('#guaranteeChips input[type="checkbox"]').forEach((c) => {
      c.addEventListener('change', () => {
        const vals = $$('#guaranteeChips input[type="checkbox"]').filter((x) => x.checked).map((x) => x.value);
        $('#guaranteeChips').classList.remove('invalid');
        onBizChange('guaranteeTypes', vals);
      });
    });
  }

  /* ---------------- scan ---------------- */
  function setScanState(kind, text) {
    const el = $('#scanState');
    el.innerHTML = `<span class="dot ${kind}"></span>${esc(text)}`;
  }

  function renderScanState() {
    const hasScan = !!state.scan;
    $('#scanEmpty').hidden = hasScan && !state.scanStale;
    $('#scanResult').hidden = !hasScan;
    if (state.scanLoading) setScanState('dot-info', '正在扫描材料文件夹…');
    else if (!hasScan) setScanState('dot-muted', '尚未扫描');
    else if (state.scanStale) setScanState('dot-warn', '路径已变更，需重新扫描');
    else if (state.scan.template && state.scan.template.ok === false) setScanState('dot-miss', '模板不可用，请修正后重扫');
    else if (!state.scan.totalFiles) setScanState('dot-warn', `扫描完成，但未发现文件`);
    else setScanState('dot-ok', `已扫描 · ${state.scan.totalFiles} 个文件`);
    $('#step2Hint').textContent = state.scanStale
      ? '路径已变更，请重新扫描检查后才能继续'
      : (hasScan && state.paths.templatePath && state.scan.template?.ok === false ? '所选模板文件不可用，请重新选择或点击“改用内置模板”' : '路径变更后需重新扫描');
    if (hasScan) renderScanResult();
  }

  function warningsForEnabled() {
    return state.units.filter((u) => state.modules[u.id]?.enabled && (state.modules[u.id].folderWarnings || []).length > 0);
  }

  function renderScanResult() {
    const scan = state.scan;
    const warnCount = warningsForEnabled().length;
    const cov = scan.checklistCoverage || { total: 0, withFiles: 0, existing: 0, empty: 0, missing: 0 };
    $('#scanStats').innerHTML = `
      <div class="stat-card accent">
        <div class="stat-label">材料文件总数</div>
        <div class="stat-value">${scan.totalFiles}<small>个</small></div>
        <div class="stat-sub">文件夹 ${scan.totalDirs} 个${scan.truncated ? ' · 数量较多已截断' : ''}</div>
      </div>
      <div class="stat-card ${scan.baseMatched ? '' : 'warn'}">
        <div class="stat-label">材料目录识别</div>
        <div class="stat-value" style="font-size:17px;line-height:34px">${scan.baseMatched ? (scan.baseRel ? '已自动定位基准目录' : '已识别标准目录') : '未识别到标准根目录'}</div>
        <div class="stat-sub" title="${esc(scan.effectiveBase)}">${esc(scan.effectiveBase || scan.root)}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">标准清单覆盖</div>
        <div class="stat-value">${cov.withFiles}<small>/ ${cov.total} 个目录有材料</small></div>
        <div class="stat-sub">存在 ${cov.existing} · 空 ${cov.empty} · 未见 ${cov.missing}</div>
      </div>
      <div class="stat-card ${warnCount ? 'warn' : 'accent'}">
        <div class="stat-label">待确认缺口板块</div>
        <div class="stat-value">${warnCount}<small>个已启用板块</small></div>
        <div class="stat-sub">${warnCount ? '缺失/为空的主要参考文件夹将在第 4 步确认' : '已启用板块的主要参考文件夹均有材料'}</div>
      </div>`;

    const tpl = scan.template;
    if (tpl && tpl.ok) {
      $('#templateCard').innerHTML = `
        <div class="card-title-row" style="margin-bottom:8px">
          <h3>调查报告模板</h3>
          <span class="status-tag auto">${tpl.builtin ? '内置默认模板' : '已就绪'}</span>
        </div>
        <div class="template-line"><span class="file-pill">${esc(tpl.path)}</span></div>
        <p class="template-note">${tpl.builtin
          ? '未选择外部模板，已自动使用技能内置默认模板（结构、15 个板块及默认撰写要求与模板一致）。如需使用客户特定模板，可在上方点击“选择模板”另行指定。'
          : '已选择外部模板，将只读复制到工作底稿，原始文件不会被改写。'}</p>`;
    } else {
      $('#templateCard').innerHTML = `
        <div class="card-title-row" style="margin-bottom:8px">
          <h3>调查报告模板</h3>
          <span class="status-tag na">不可用</span>
        </div>
        <p class="template-note" style="color:#9f2d21">${esc(tpl?.error || '请选择有效的 .docx 模板，或点击“改用内置模板”后重新扫描')}</p>`;
    }

    const rows = [];
    for (const unit of state.units) {
      const mod = state.modules[unit.id];
      let chips = '';
      if (!unit.primaryFolders || !unit.primaryFolders.length) {
        chips = `<span class="folder-chip none">综合引用任务包与前序章节，无固定主要文件夹</span>`;
      } else {
        for (const f of (mod.folders || [])) {
          const cls = f.status === 'ok' ? 'ok' : f.status === 'empty' ? 'empty' : 'missing';
          const txt = f.status === 'ok' ? `有 ${f.fileCount} 份` : f.status === 'empty' ? '为空' : '缺失';
          chips += `<span class="folder-chip ${cls}" title="${esc(f.path)}">${esc(f.path)} <span class="tiny-count">· ${txt}${f.inChecklist ? '' : ' · 未在标准清单'}</span></span>`;
        }
      }
      rows.push(`<div class="folder-check-row">
        <div class="folder-check-title">${esc(unit.cardTitle)}<small>${esc(unit.agent)}</small></div>
        <div class="folder-chips">${chips}</div>
      </div>`);
    }
    $('#folderChecks').innerHTML = rows.join('');
    $('#inventoryHint').textContent = `${scan.totalFiles} 个文件，${scan.topGroups.length} 个顶层分类；其他文件夹的材料同样会被通盘考虑`;
    $('#inventoryList').innerHTML = scan.topGroups.length ? scan.topGroups.map((g) => `
      <details class="inv-group">
        <summary>${esc(g.name)}<span class="cnt">${g.fileCount} 个文件 · ${g.dirCount} 个子文件夹</span></summary>
        <ul class="inv-files">
          ${g.files.map((f) => `<li><code>${esc(f.relPath)}</code><span class="inv-size">${esc(formatSize(f.size))}</span></li>`).join('')}
        </ul>
      </details>`).join('') : '<p class="hint">未发现文件。</p>';
  }

  function formatSize(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
  }

  async function doScan() {
    if (state.scanLoading) return;
    const materialRoot = $('#f-materialRoot').value.trim();
    const templatePath = $('#f-templatePath').value.trim();
    state.paths.materialRoot = materialRoot;
    state.paths.templatePath = templatePath;
    if (!materialRoot) { toast('请先选择客户材料文件夹', 'warn'); $('#f-materialRoot').focus(); return; }
    state.scanLoading = true;
    const btn = $('#btnScan');
    btn.disabled = true; btn.textContent = '扫描中…';
    renderScanState();
    try {
      const resp = await fetch('/api/prepare', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ materialRoot, templatePath }) });
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error((data.errors || ['扫描失败']).join('；'));
      state.scan = normalizeScanForUi(data.scan);
      state.scanOk = state.scan.totalFiles > 0 && state.scan.template?.ok !== false;
      state.scanStale = false;
      for (const unit of state.units) {
        const ms = state.scan.moduleScans?.[unit.id];
        if (ms) {
          state.modules[unit.id].folders = ms.folders || [];
          state.modules[unit.id].folderWarnings = ms.warnings || [];
          state.modules[unit.id].confirm = '';
        }
      }
      state.openIds.clear();
      renderScanState();
      if (state.paths.templatePath && state.scan.template?.ok === false) toast('材料已扫描，但所选模板文件不可用，请重新选择模板或点击“改用内置模板”', 'warn', 4600);
      else if (!state.scan.totalFiles) toast('未在材料文件夹中发现文件，请检查路径', 'warn', 4600);
      else toast(`扫描完成：共识别 ${state.scan.totalFiles} 个文件${state.scan.template?.builtin ? '（使用内置默认模板）' : ''}`, 'info');
    } catch (e) {
      state.scan = null; state.scanOk = false; state.scanStale = false;
      renderScanState();
      toast(e.message || '扫描失败', 'error', 5000);
    } finally {
      state.scanLoading = false;
      btn.disabled = false; btn.textContent = '扫描检查';
      renderScanState();
    }
  }

  function onPathChange() {
    state.paths.materialRoot = $('#f-materialRoot').value;
    state.paths.templatePath = $('#f-templatePath').value;
    if (state.scan) {
      state.scanStale = true;
      state.scanOk = false;
      for (const unit of state.units) {
        if (state.modules[unit.id]) state.modules[unit.id].confirm = '';
      }
    }
    renderScanState();
  }

  /* ---------------- modules step 3 ---------------- */
  function moduleDisplayNo(unit) {
    if (unit.id === 'sec06a') return '6.1';
    if (unit.id === 'sec06b') return '6.2';
    return unit.sectionNo;
  }

  function applyRule(html) { return html; }

  function renderModules() {
    const container = $('#moduleCards');
    const enabledCount = state.units.filter((u) => state.modules[u.id]?.enabled).length;
    $('#enabledCount').textContent = `已启用 ${enabledCount} / ${state.units.length}`;
    const disabledAuto = state.units.filter((u) => !state.modules[u.id]?.enabled && !isAutoApplicable(u, state.business));
    const disabledAutoNames = disabledAuto.map((u) => u.unitTitle || u.cardTitle);
    const autoEnabled = state.units.filter((u) => {
      const auto = isAutoApplicable(u, state.business);
      return auto && (u.id === 'sec06a' || u.id === 'sec06b' || u.id === 'sec09');
    }).map((u) => u.unitTitle || u.cardTitle);
    const notes = [];
    if (autoEnabled.length) notes.push(`按当前业务要素自动适用：${autoEnabled.join('、')}`);
    if (disabledAutoNames.length) notes.push(`自动不适用（成稿仍保留章节标题并标注不适用）：${disabledAutoNames.join('、')}`);
    if ((state.business.guaranteeTypes || []).length && !['抵押', '保证'].some((g) => state.business.guaranteeTypes.includes(g))) notes.push('担保方式未包含抵押或保证，第六章两节均未自动启用');
    if (state.business.loanType === '流动资金贷款') notes.push('流动资金贷款：第 8 章需按《流动资金贷款额度测算表》公式进行额度测算');
    $('#applicabilityNote').textContent = notes[0] || '可逐项调整适用性与撰写要求';
    const callout = $('#step3Callout');
    if (notes.length || state.business.loanType) {
      callout.hidden = false;
      callout.innerHTML = `<b>适用性提示：</b>${esc(notes.join('；') || '将按企业类型与担保方式自动判断项目类、抵押、保证板块是否适用')}。可手动开关任一板块；手动调整后不会被自动规则覆盖。`;
    } else callout.hidden = true;

    if (!state.units.length) { container.innerHTML = '<div class="empty-state card"><h3>配置尚未加载</h3></div>'; return; }

    container.innerHTML = state.units.map((unit) => {
      const mod = state.modules[unit.id];
      const enabled = !!mod.enabled;
      const warnings = mod.folderWarnings || [];
      const needsConfirm = enabled && warnings.length > 0;
      const edited = !!mod.requirementEdited;
      const open = state.openIds.has(unit.id);
      let refs = '';
      if (!state.scan) {
        refs = (unit.primaryFolders || []).length
          ? unit.primaryFolders.map((p) => `<span class="ref-chip pending" title="扫描材料后显示该文件夹是否存在">${esc(p)}</span>`).join('')
          : `<span class="ref-chip pending">综合引用任务包与前序章节</span>`;
      } else if (!(unit.primaryFolders || []).length) {
        refs = `<span class="ref-chip pending">综合引用任务包与前序章节，无固定主要文件夹</span>`;
      } else {
        refs = (mod.folders || []).map((f) => {
          const cls = f.status === 'ok' ? 'ok' : f.status === 'empty' ? 'empty' : 'missing';
          const txt = f.status === 'ok' ? `${f.fileCount} 份` : f.status === 'empty' ? '为空' : '缺失';
          return `<span class="ref-chip ${cls}" title="${esc(f.path)}">${esc(f.path)} <span class="rc">· ${txt}${f.inChecklist ? '' : ' · 未在标准清单'}</span></span>`;
        }).join('');
      }
      let warningHtml = '';
      if (state.scan && (unit.primaryFolders || []).length) {
        if (warnings.length) {
          const list = warnings.map((w) => `${w.path}（${w.status === 'empty' ? '为空' : '缺失'}）`).join('、');
          warningHtml = enabled
            ? `<div class="module-warning"><b>需要确认：</b>${esc(list)}。提交前需在“确认并提交”步骤选择“材料缺失继续 / 不适用 / 暂缓撰写”。其他文件夹仍会被通盘核查。</div>`
            : `<div class="module-warning" style="background:#f4f6f9;border-color:#dde5ee;color:#65768a">该板块当前未启用；其主要参考文件夹存在缺口：${esc(list)}。</div>`;
        } else if (enabled) {
          warningHtml = `<div class="module-warning ok">主要参考文件夹均有材料；撰写时仍会通盘查看其他文件夹。</div>`;
        }
      }
      const preview = String(mod.requirement || '').replace(/\s+/g, ' ').slice(0, 90);
      const restoreDisabled = !edited ? 'disabled' : '';
      const agentModel = state.models.agents?.[unit.id] ?? '';
      return `<article class="module-card ${enabled ? 'enabled' : 'disabled'} ${needsConfirm ? 'needs-confirm' : ''} ${edited ? 'edited' : ''}" data-module="${unit.id}">
        <div class="module-head">
          <div class="num-badge">${esc(moduleDisplayNo(unit))}</div>
          <div class="module-titles">
            <h3>${esc(unit.unitTitle || unit.sectionTitle)} <span class="agent-chip">${esc(unit.agent)}</span></h3>
            <p class="module-sub"><span class="status-tag ${mod.applicable ? 'auto' : 'na'}">${mod.applicable ? '适用' : '不适用'}</span><span>${esc(unit.whenText)}</span>${mod.manualOverride ? '<span>· 已手动调整</span>' : ''}</p>
          </div>
          <label class="model-pick" title="该板块子智能体使用的模型；未单独指定时使用默认子智能体模型">
            <span>模型</span>
            <select data-model="${unit.id}" class="${agentModel ? 'custom' : ''}" aria-label="${esc(unit.cardTitle)} 子智能体模型">${moduleModelOptions(agentModel)}</select>
          </label>
          <label class="switch-wrap" title="${enabled ? '点击停用该板块' : '点击启用该板块'}">
            <input type="checkbox" data-toggle="${unit.id}" ${enabled ? 'checked' : ''} aria-label="启用 ${esc(unit.cardTitle)}">
            <span class="switch"></span><span class="switch-label">启用</span>
          </label>
        </div>
        <div class="module-meta">
          <div class="ref-line"><span class="ref-label">主要参考方向</span><div class="ref-chips">${refs}</div></div>
          ${warningHtml}
        </div>
        <details class="req-details" data-details="${unit.id}" ${open ? 'open' : ''}>
          <summary><span class="chev"></span>撰写要求 <span class="edited-flag">已自定义</span><span class="sum-preview">${esc(preview)}…</span></summary>
          <div class="req-body">
            <textarea class="req-textarea" data-req="${unit.id}" spellcheck="false" aria-label="${esc(unit.cardTitle)} 撰写要求">${esc(mod.requirement || '')}</textarea>
            <div class="req-actions">
              <div class="req-actions-left">
                <button type="button" class="text-btn demo-link" data-example="${unit.id}" title="一键填入演示用示例要求，方便教学演示">填入示例</button>
                <button type="button" class="text-btn" data-restore="${unit.id}" ${restoreDisabled}>恢复默认要求</button>
                <span class="req-count" data-count="${unit.id}">${(mod.requirement || '').length} 字</span>
              </div>
              <span class="hint">修改仅影响当前任务；硬性规则（只依据材料、不编造、缺口留空）始终生效</span>
            </div>
          </div>
        </details>
      </article>`;
    }).join('');
  }

  /* ---------------- 演示示例 ---------------- */
  function exampleRequirementFor(unit) {
    const add = String(state.demo?.moduleExamples?.[unit.id] || '').trim();
    const base = String(unit.defaultRequirement || '');
    return add ? `${base}\n\n${add}` : base;
  }

  function applyExampleToModule(id) {
    const unit = state.units.find((u) => u.id === id);
    const mod = state.modules[id];
    if (!unit || !mod) return false;
    mod.requirement = exampleRequirementFor(unit);
    mod.requirementEdited = mod.requirement.trim() !== String(unit.defaultRequirement || '').trim();
    if (!mod.manualOverride) mod.manualOverride = false;
    const card = document.querySelector(`.module-card[data-module="${id}"]`);
    if (!card) return true;
    const ta = card.querySelector(`[data-req="${id}"]`);
    if (ta) ta.value = mod.requirement;
    card.classList.toggle('edited', mod.requirementEdited);
    const restore = card.querySelector(`[data-restore="${id}"]`);
    if (restore) restore.disabled = !mod.requirementEdited;
    const cnt = card.querySelector(`[data-count="${id}"]`);
    if (cnt) cnt.textContent = `${mod.requirement.length} 字`;
    const preview = card.querySelector('.sum-preview');
    if (preview) preview.textContent = mod.requirement.replace(/\s+/g, ' ').slice(0, 90) + '…';
    return true;
  }

  function fillDemoBusiness() {
    const demo = state.demo?.business;
    if (!demo) { toast('未找到演示示例配置（config/demo.json）', 'warn'); return; }
    state.business = { ...emptyBusiness(), ...JSON.parse(JSON.stringify(demo)) };
    if (!Array.isArray(state.business.guaranteeTypes)) state.business.guaranteeTypes = [];
    syncFormFromState();
    applyAutoApplicability({ force: true, resetConfirm: true });
    toast('已填入虚构演示业务数据，可直接点击下一步（全部数据仅用于演示）', 'info', 3200);
  }

  async function prepareDemoMaterials() {
    const btn = $('#btnDemoMaterialPack');
    if (!btn || btn.disabled) return;
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = '正在生成演示材料…';
    try {
      const resp = await fetch('/api/demo/materials', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error((data.errors || ['生成演示材料失败']).join('；'));
      state.paths.materialRoot = data.root;
      state.paths.templatePath = '';
      $('#f-materialRoot').value = data.root;
      $('#f-templatePath').value = '';
      state.scan = null;
      state.scanOk = false;
      state.scanStale = false;
      for (const unit of state.units) {
        if (state.modules[unit.id]) state.modules[unit.id].confirm = '';
      }
      renderScanState();
      toast(`已生成演示材料（${data.totalFiles} 个虚构示例文件），正在扫描…`, 'info', 2600);
      await doScan();
    } catch (e) {
      toast(e.message || '生成演示材料失败', 'error', 5500);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  }

  function fillAllModuleExamples() {
    const examples = state.demo?.moduleExamples || {};
    if (!Object.keys(examples).length) { toast('未找到演示示例配置（config/demo.json）', 'warn'); return; }
    let n = 0;
    for (const u of state.units) { if (applyExampleToModule(u.id)) n++; }
    toast(`已为 ${n} 个板块填入演示示例要求，可逐项查看或点击“恢复默认要求”`, 'info', 3000);
  }

  function bindModuleEvents() {
    const container = $('#moduleCards');
    container.addEventListener('change', (e) => {
      const t = e.target;
      if (t.matches('[data-model]')) {
        const id = t.dataset.model;
        if (!state.models.agents) state.models.agents = {};
        if (t.value === CUSTOM_MODEL_OPTION) {
          const prev = state.models.agents[id] || '';
          const mid = askCustomModelId(prev);
          if (!mid) {
            t.innerHTML = moduleModelOptions(prev);
            t.value = prev;
            return;
          }
          state.models.agents[id] = mid;
          t.innerHTML = moduleModelOptions(mid);
          t.value = mid;
          t.classList.toggle('custom', mid !== '');
          renderModelsUi();
          refreshModuleModelSelects();
          return;
        }
        state.models.agents[id] = t.value;
        t.classList.toggle('custom', t.value !== '');
        updateModelSummary();
        return;
      }
      if (t.matches('[data-toggle]')) {
        const id = t.dataset.toggle;
        const unit = state.units.find((u) => u.id === id);
        const mod = state.modules[id];
        if (!unit || !mod) return;
        mod.enabled = t.checked;
        mod.manualOverride = true;
        if (!t.checked) {
          if (mod.confirm === 'supplement_later') mod.confirm = '';
        } else if (mod.confirm === 'supplement_later') {
          mod.confirm = '';
        }
        renderModules();
      }
    });
    container.addEventListener('input', (e) => {
      const t = e.target;
      if (t.matches('[data-req]')) {
        const id = t.dataset.req;
        const unit = state.units.find((u) => u.id === id);
        const mod = state.modules[id];
        if (!unit || !mod) return;
        mod.requirement = t.value;
        mod.requirementEdited = t.value.trim() !== String(unit.defaultRequirement).trim();
        const card = t.closest('.module-card');
        card.classList.toggle('edited', mod.requirementEdited);
        const cnt = container.querySelector(`[data-count="${id}"]`);
        if (cnt) cnt.textContent = `${t.value.length} 字`;
        const restore = container.querySelector(`[data-restore="${id}"]`);
        if (restore) restore.disabled = !mod.requirementEdited;
        const preview = card.querySelector('.sum-preview');
        if (preview) preview.textContent = t.value.replace(/\s+/g, ' ').slice(0, 90) + '…';
      }
    });
    container.addEventListener('click', (e) => {
      const ex = e.target.closest('[data-example]');
      if (ex) {
        const id = ex.dataset.example;
        if (applyExampleToModule(id)) toast('已填入演示示例要求，可继续修改或点击“恢复默认要求”', 'info', 2200);
        return;
      }
      const t = e.target.closest('[data-restore]');
      if (!t) return;
      const id = t.dataset.restore;
      const unit = state.units.find((u) => u.id === id);
      const mod = state.modules[id];
      if (!unit || !mod) return;
      mod.requirement = unit.defaultRequirement;
      mod.requirementEdited = false;
      const card = t.closest('.module-card');
      const ta = card.querySelector(`[data-req="${id}"]`);
      if (ta) ta.value = unit.defaultRequirement;
      card.classList.remove('edited');
      t.disabled = true;
      const cnt = card.querySelector(`[data-count="${id}"]`);
      if (cnt) cnt.textContent = `${unit.defaultRequirement.length} 字`;
      const preview = card.querySelector('.sum-preview');
      if (preview) preview.textContent = unit.defaultRequirement.replace(/\s+/g, ' ').slice(0, 90) + '…';
      toast('已恢复模板默认撰写要求', 'info', 1800);
    });
    container.addEventListener('toggle', (e) => {
      const d = e.target;
      if (d.matches && d.matches('details[data-details]')) {
        if (d.open) state.openIds.add(d.dataset.details); else state.openIds.delete(d.dataset.details);
      }
    }, true);
  }

  /* ---------------- step 4 review ---------------- */
  function sanitizeClientName(name) {
    return String(name || '客户').trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').replace(/[. ]+$/g, '').replace(/\s+/g, '').slice(0, 36) || '客户';
  }
  function todayCompact() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
  }
  function fmtAmount(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || !v) return '<span class="v empty">未填写</span>';
    const wan = n.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
    const yuan = (n * 10000).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
    return `${wan} 万元 <span class="hint">（${yuan} 元）</span>`;
  }
  function kv(label, value, full = false) {
    const empty = value === undefined || value === null || String(value).trim() === '';
    return `<div class="kv ${full ? 'full' : ''}"><span class="k">${esc(label)}</span><span class="v ${empty ? 'empty' : ''}">${empty ? '<span class="v empty">未填写</span>' : value}</span></div>`;
  }

  function renderReview() {
    const b = state.business;
    const term = b.termValue ? `${esc(b.termValue)}${esc(b.termUnit || '')}` : '';
    $('#reviewBusiness').innerHTML = `<div class="card-title-row"><h3>业务概况</h3><span class="hint">全报告统一口径</span></div>
      <div class="kv-grid">
        ${kv('企业名称', esc(b.companyName))}
        ${kv('企业简称', esc(b.companyShortName))}
        ${kv('业务性质', esc(b.businessNature))}
        ${kv('首次合作', esc(b.firstCooperation))}
        ${kv('贷款类型', esc(b.loanType))}
        ${kv('申请金额', fmtAmount(b.amount))}
        ${kv('币种', esc(b.currency))}
        ${kv('保证金比例', b.marginRatio !== '' && b.marginRatio !== undefined ? esc(b.marginRatio) + '%' : '')}
        ${kv('期限', esc(term))}
        ${kv('利率执行方式', esc(b.rateMode))}
        ${kv('利率水平', esc(b.rateDetail), true)}
        ${kv('还款方式', esc(b.repaymentMethod), true)}
        ${kv('资金用途', esc(b.purpose), true)}
        ${kv('担保方式', (b.guaranteeTypes || []).map(esc).join('、'))}
        ${kv('担保安排', esc(b.guaranteeDetail), true)}
        ${kv('是否通过立项', esc(b.projectApproved))}
        ${kv('中长期名单核准', esc(b.midLongTermApproved))}
        ${kv('其他说明', esc(b.otherNotes), true)}
      </div>`;

    const scanInfo = state.scan
      ? `${state.scan.totalFiles} 个文件 / ${state.scan.totalDirs} 个文件夹${state.scanStale ? '（路径已变更，需重新扫描）' : ''}`
      : (state.scanStale ? '路径已变更，需重新扫描' : '尚未扫描');
    const tplPath = state.paths.templatePath;
    const tplBuiltin = !tplPath || !!state.scan?.template?.builtin;
    $('#reviewPaths').innerHTML = `<div class="card-title-row"><h3>材料与模板</h3><span class="hint">只读引用原始文件</span></div>
      <div class="path-box"><b>客户材料文件夹</b>${esc(state.paths.materialRoot)}</div>
      <div class="path-box"><b>调查报告模板</b>${tplBuiltin ? '未选择外部模板（使用技能内置默认模板 templates/模版.docx）' : esc(tplPath)}</div>
      <div class="path-box"><b>扫描结果</b>${esc(scanInfo)}</div>`;

    const enabledUnits = state.units.filter((u) => state.modules[u.id]?.enabled);
    $('#reviewModules').innerHTML = `<div class="card-title-row"><h3>撰写板块与分工</h3><span class="hint">已启用 ${enabledUnits.length} / ${state.units.length} 个单元 · 共 15 个报告板块</span></div>
      <div class="mini-module-list">${state.units.map((u) => {
        const m = state.modules[u.id];
        const flags = [];
        if (m.enabled) flags.push('<span class="flag on">启用</span>'); else flags.push('<span class="flag off">停用</span>');
        if (m.requirementEdited) flags.push('<span class="flag edit">要求已改</span>');
        if (m.enabled && (m.folderWarnings || []).length) flags.push(`<span class="flag warn">缺口 ${m.folderWarnings.length}</span>`);
        return `<div class="mini-module"><span class="mini-num">${esc(moduleDisplayNo(u))}</span><span class="mini-title" title="${esc(u.unitTitle || u.sectionTitle)}">${esc(u.unitTitle || u.sectionTitle)} <span class="hint" style="font-family:var(--mono);font-size:10.5px">${esc(u.agent)}</span></span><span class="mini-flags">${flags.join('')}</span></div>`;
      }).join('')}</div>`;

    const customModelUnits = state.units.filter((u) => state.modules[u.id]?.enabled && state.models.agents?.[u.id]);
    const curModel = state.modelMeta?.currentModel || '';
    const oriRecord = state.models.orchestrator && state.models.orchestrator !== 'inherit' ? state.models.orchestrator : '';
    $('#reviewModels').innerHTML = `<div class="card-title-row"><h3>模型配置</h3><span class="hint">派发子智能体时生效；可在第 3 步调整</span></div>
      <div class="kv-grid">
        ${kv('当前会话模型', curModel ? esc(curModel) : '跟随当前会话')}
        ${kv('总控模型（记录值）', esc(oriRecord || '跟随总控（当前对话模型）'))}
        ${kv('默认子智能体模型', esc(modelDisplay(state.models.defaultSubagent)), true)}
        ${kv('单独指定模型的板块', customModelUnits.length
          ? customModelUnits.map((u) => `${esc(u.unitTitle || u.sectionTitle)}（${esc(u.agent)}）→ ${esc(modelDisplay(state.models.agents[u.id]))}`).join('<br>')
          : '无（全部板块使用默认子智能体模型）', true)}
      </div>`;

    const shortName = sanitizeClientName(b.companyShortName);
    $('#previewOut').textContent = `输出结果/${shortName}-${todayCompact()}/`;
    $('#previewWork').textContent = `工作底稿/${shortName}-${todayCompact()}/`;
    $('#forceRerunWrap').hidden = state.mode !== 'edit';
    renderConfirmWarnings();
    updateSubmitFootnote();
  }

  function renderConfirmWarnings() {
    const zone = $('#confirmWarnings');
    const warns = state.units.filter((u) => state.modules[u.id]?.enabled && (state.modules[u.id].folderWarnings || []).length > 0);
    if (!warns.length) { zone.hidden = true; zone.innerHTML = ''; updateSubmitFootnote(); return; }
    zone.hidden = false;
    const opts = [
      ['missing_continue', '确认材料缺失，按现有材料撰写并标注【待补充】', '该板块继续生成；缺失内容由客户经理后续补充，智能体不得编造。'],
      ['not_applicable', '确认该参考方向不适用，不视为材料缺口', '该板块照常生成，但相应文件夹不按缺口处理，仅按现有材料和其他文件夹撰写。'],
      ['supplement_later', '材料待补充，本板块暂不撰写', '成稿保留章节标题并标注【待补充】，待材料补齐后通过“修改要求”重跑该板块。'],
    ];
    zone.innerHTML = `<div class="confirm-intro"><b>请确认材料缺口（${warns.length} 个板块）</b>以下已启用板块的主要参考文件夹缺失或为空。请逐项选择处理方式；若确认材料缺失，可一键全部按“材料缺失继续”。</div>
      <div class="confirm-actions"><button type="button" class="btn btn-outline" id="btnAllMissing">全部按“材料缺失继续”</button></div>
      ${warns.map((u) => {
        const m = state.modules[u.id];
        const gaps = (m.folderWarnings || []).map((w) => `<code>${esc(w.path)}</code>（${w.status === 'empty' ? '文件夹为空' : '文件夹缺失'}）`).join('、');
        return `<div class="confirm-card ${m.confirm ? '' : 'unresolved'}" data-confirm-card="${u.id}">
          <div class="confirm-head"><strong>${esc(u.cardTitle)}</strong><span class="confirm-agent">${esc(u.agent)}</span></div>
          <div class="confirm-gap">${gaps}</div>
          <div class="confirm-opts">${opts.map(([val, title, desc]) => `
            <label class="confirm-opt"><input type="radio" name="confirm-${u.id}" value="${val}" ${m.confirm === val ? 'checked' : ''}><span><b>${title}</b><small>${desc}</small></span></label>`).join('')}</div>
        </div>`;
      }).join('')}`;
    const allBtn = $('#btnAllMissing');
    if (allBtn) allBtn.addEventListener('click', () => {
      for (const u of warns) state.modules[u.id].confirm = 'missing_continue';
      renderConfirmWarnings();
      toast('已全部选择“材料缺失继续”，缺失处将标注【待补充】', 'info', 2600);
    });
    zone.querySelectorAll('input[type="radio"]').forEach((r) => {
      r.addEventListener('change', () => {
        const id = r.name.replace(/^confirm-/, '');
        if (state.modules[id]) state.modules[id].confirm = r.value;
        const card = r.closest('.confirm-card');
        if (card) card.classList.remove('unresolved');
        updateSubmitFootnote();
        if (state.step === 4) {
          const mini = $('#reviewModules');
          if (mini) renderReviewModuleFlagsOnly();
        }
      });
    });
    updateSubmitFootnote();
  }

  function renderReviewModuleFlagsOnly() {
    // 轻量更新板块标签中的缺口状态，不重绘整个页面，避免单选框失焦
    const container = $('#reviewModules');
    if (!container) return;
    let i = 0;
    for (const u of state.units) {
      const row = container.querySelectorAll('.mini-module')[i++];
      if (!row) continue;
      const m = state.modules[u.id];
      const flags = [];
      if (m.enabled) flags.push('<span class="flag on">启用</span>'); else flags.push('<span class="flag off">停用</span>');
      if (m.requirementEdited) flags.push('<span class="flag edit">要求已改</span>');
      if (m.enabled && (m.folderWarnings || []).length) flags.push(`<span class="flag warn">缺口 ${m.folderWarnings.length}</span>`);
      const el = row.querySelector('.mini-flags');
      if (el) el.innerHTML = flags.join('');
    }
  }

  function updateSubmitFootnote() {
    const foot = $('#submitFootnote');
    if (!foot) return;
    const unresolved = unresolvedWarnings();
    if (unresolved.length) {
      foot.textContent = `还有 ${unresolved.length} 个板块的材料缺口未确认，请在上方逐项选择后再提交。`;
      foot.classList.add('error');
    } else {
      foot.textContent = '提交后本页面会显示任务编号；请回到 AI 助手对话查看总控智能体进度。';
      foot.classList.remove('error');
    }
  }

  /* ---------------- submit ---------------- */
  function buildPayload() {
    const modules = {};
    for (const u of state.units) {
      const m = state.modules[u.id];
      modules[u.id] = {
        enabled: !!m.enabled,
        applicable: !!m.applicable,
        requirement: m.requirement,
        requirementEdited: !!m.requirementEdited,
        confirm: m.confirm || '',
      };
    }
    return {
      mode: state.mode,
      business: { ...state.business, amount: Number(state.business.amount), termValue: Number(state.business.termValue) },
      paths: { materialRoot: state.paths.materialRoot.trim(), templatePath: state.paths.templatePath.trim() },
      modules,
      models: {
        orchestrator: state.models.orchestrator || 'inherit',
        defaultSubagent: state.models.defaultSubagent || 'inherit',
        agents: Object.fromEntries(state.units.map((u) => [u.id, state.models.agents?.[u.id] ?? ''])),
      },
      forceAll: !!($('#forceAll') && $('#forceAll').checked),
    };
  }

  async function submitTask() {
    if (state.submitting) return;
    const checks = [validateStep1({ focus: true }), validateStep2(), validateStep3(), validateStep4()];
    const failIndex = checks.findIndex((r) => !r.ok);
    if (failIndex >= 0) {
      const failStep = failIndex + 1;
      const errs = checks[failIndex].errors;
      toast(errs[0] || '请检查填写内容', 'warn', 4600);
      if (failStep !== state.step) setStep(failStep);
      if (failStep === 4) {
        const first = document.querySelector('.confirm-card.unresolved');
        if (first) first.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      return;
    }
    state.submitting = true;
    const btn = $('#btnSubmit');
    btn.disabled = true; btn.textContent = '正在创建任务与目录…';
    try {
      const resp = await fetch('/api/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(buildPayload()) });
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error((data.errors || ['提交失败，请稍后重试']).join('；'));
      state.result = data;
      renderSuccess();
    } catch (e) {
      toast(e.message || '提交失败，请稍后重试', 'error', 6000);
      btn.disabled = false; btn.textContent = '创建任务并提交';
    } finally {
      state.submitting = false;
    }
  }

  function renderSuccess() {
    const r = state.result;
    const isNoChange = Array.isArray(r.changedScope) && r.changedScope.length === 1 && r.changedScope[0] === 'NONE';
    const scopeText = isNoChange
      ? '未检测到修改，任务保持不变'
      : r.changedScope && r.changedScope[0] === 'ALL'
        ? (r.revision > 1 ? '业务概况/材料路径变更：全部已启用板块' : '首次生成：全部已启用板块')
        : `仅重跑变更板块：${(r.changedScope || []).join('、')}`;
    const stepDone = $$('.step-item').map((b) => `<button type="button" class="step-item done" disabled><span class="step-no">✓</span><span class="step-copy"><b>${esc(b.querySelector('b').textContent)}</b></span></button>`).join('<span class="step-line"></span>');
    const rm = r.models || {};
    const modelSummary = `总控记录：${!rm.orchestrator || rm.orchestrator === 'inherit' ? `跟随当前对话（${rm.currentConversationModel || '未知'}）` : rm.orchestrator}；默认子智能体：${!rm.defaultSubagent || rm.defaultSubagent === 'inherit' ? '跟随总控' : rm.defaultSubagent}${rm.customCount ? `；${rm.customCount} 个板块单独指定模型` : ''}`;
    $('#stepper').innerHTML = stepDone;
    $('#editBanner').hidden = true;
    $('#main').innerHTML = `<div class="success-wrap">
      <div class="success-card">
        <div class="success-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="M4.5 12.5l5 5L19.5 6.5" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg></div>
        <h2>${isNoChange ? '任务未发生变化' : (r.revision > 1 ? '修改已保存并提交' : '任务已创建并提交')}</h2>
        <p>${isNoChange ? '本次没有修改任何会影响报告的内容，总控智能体可继续使用原有草稿。' : '总控智能体已收到任务包，正在进入撰写流程。输出结果目录与工作底稿目录已自动创建。'}</p>
        <div class="success-details">
          <div class="success-row"><span class="k">任务编号</span><span class="v"><code>${esc(r.taskId)}</code></span></div>
          <div class="success-row"><span class="k">任务目录名</span><span class="v"><code>${esc(r.runId)}</code>（第 ${esc(r.revision)} 版）</span></div>
          <div class="success-row"><span class="k">处理范围</span><span class="v">${esc(scopeText)}</span></div>
          <div class="success-row"><span class="k">模型配置</span><span class="v">${esc(modelSummary)}</span></div>
          <div class="success-row"><span class="k">输出结果</span><span class="v"><code>${esc(r.outputDir)}</code></span></div>
          <div class="success-row"><span class="k">工作底稿</span><span class="v"><code>${esc(r.workDir)}</code></span></div>
          <div class="success-row"><span class="k">任务包</span><span class="v"><code>${esc(r.taskFile)}</code></span></div>
        </div>
        <div class="success-next">
          <b>下一步</b>：回到 AI 助手对话窗口。总控智能体通常会在几秒内继续；若对话框没有动静，请在对话中输入下面这句话并发送：
          <div class="copy-line">
            <span class="copy-pill"><span>已提交</span><button type="button" id="btnCopySubmitted">复制</button></span>
            <button type="button" class="btn btn-outline" id="btnCopyPaths">复制任务路径</button>
          </div>
        </div>
        <p class="success-footnote">本页面不会自动关闭；可保留用于核对目录与任务编号。最终报告为智能体辅助形成的调查草稿，须由客户经理核实后上报。</p>
      </div>
    </div>`;
    $('#btnCopySubmitted').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText('已提交'); toast('已复制“已提交”', 'info', 1600); } catch { toast('请手动复制：已提交', 'warn'); }
    });
    $('#btnCopyPaths').addEventListener('click', async () => {
      const txt = `任务编号：${r.taskId}\n输出结果：${r.outputDir}\n工作底稿：${r.workDir}\n任务包：${r.taskFile}`;
      try { await navigator.clipboard.writeText(txt); toast('任务路径已复制', 'info', 1800); } catch { toast('复制失败，请手动选择路径', 'warn'); }
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /* ---------------- 空白材料文件夹包 ---------------- */
  function bindPackEvents(data) {
    const total = data.checklist?.total || 0;
    const roots = data.checklist?.roots || [];
    const info = $('#packInfo');
    if (info && total) info.textContent = `按标准清单 ${total} 个文件夹生成${roots.length ? `（顶层：${roots.join(' / ')}）` : ''}，不含任何客户数据`;
    const dl = $('#btnDownloadPack');
    if (dl) dl.addEventListener('click', async () => {
      if (dl.disabled) return;
      dl.disabled = true;
      const old = dl.textContent;
      dl.textContent = '正在生成文件夹包…';
      try {
        const resp = await fetch('/api/checklist-package.zip');
        if (!resp.ok) throw new Error('生成文件夹包失败，请确认本地表单服务正在运行');
        const blob = await resp.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = '公司授信业务材料清单模板.zip';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        $('#packStatus').textContent = `已生成并下载空白文件夹包（约 ${Math.max(1, Math.round(blob.size / 1024))} KB，${total} 个标准文件夹）。解压后把客户材料按目录放入，再把解压出的文件夹路径填入上方“客户材料文件夹”。`;
        toast('已开始下载空白材料文件夹包', 'info', 2400);
      } catch (e) {
        toast(e.message || '下载失败', 'error', 5000);
      } finally {
        dl.disabled = false;
        dl.textContent = old;
      }
    });
    const mk = $('#btnMakeFolders');
    if (mk) mk.addEventListener('click', async () => {
      if (mk.disabled) return;
      const input = $('#f-packDest');
      const destDir = input.value.trim();
      if (!destDir) { toast('请先选择或填写要创建到的本机位置（可点击“选择位置”）', 'warn', 3600); input.focus(); return; }
      mk.disabled = true;
      const old = mk.textContent;
      mk.textContent = '正在创建…';
      try {
        const resp = await fetch('/api/make-folders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ destDir }) });
        const out = await resp.json();
        if (!resp.ok || !out.ok) throw new Error((out.errors || ['创建文件夹失败']).join('；'));
        input.value = out.destDir;
        $('#f-materialRoot').value = out.destDir;
        onPathChange();
        $('#packStatus').textContent = `已在 ${out.destDir} 创建/核对 ${out.total} 个标准文件夹（新建 ${out.created} 个，已存在 ${out.existing} 个），并已填入上方“客户材料文件夹”。把客户材料放入对应文件夹后点击“扫描检查”。`;
        toast(`文件夹包已就绪：新建 ${out.created} 个，已存在 ${out.existing} 个`, 'info', 3200);
      } catch (e) {
        toast(e.message || '创建文件夹失败', 'error', 6000);
      } finally {
        mk.disabled = false;
        mk.textContent = old;
      }
    });
  }

  /* ---------------- 文件夹/文件选择器 ---------------- */
  function pickerTargetPath() {
    if (state.picker.purpose === 'packdest') return String($('#f-packDest')?.value || '').trim();
    if (state.picker.purpose === 'template') return state.paths.templatePath || '';
    return state.paths.materialRoot || '';
  }

  function applyPickedPath(purpose, pickedPath) {
    if (purpose === 'packdest') {
      const el = $('#f-packDest');
      if (el) el.value = pickedPath;
      toast('已选择创建位置，点击“一键创建 74 个文件夹”即可', 'info', 2400);
      return;
    }
    if (purpose === 'template') {
      state.paths.templatePath = pickedPath;
      const el = $('#f-templatePath');
      if (el) el.value = pickedPath;
      onPathChange();
      toast('已选择调查报告模板', 'info', 2000);
      if (String($('#f-materialRoot')?.value || '').trim()) doScan();
      return;
    }
    state.paths.materialRoot = pickedPath;
    const el = $('#f-materialRoot');
    if (el) el.value = pickedPath;
    onPathChange();
    toast('已选择客户材料文件夹，正在扫描…', 'info', 2200);
    doScan();
  }

  async function pickerLoad(dir) {
    const p = state.picker;
    p.loading = true;
    p.error = '';
    p.selectedFile = '';
    renderPicker();
    try {
      const q = new URLSearchParams();
      if (dir) q.set('dir', dir);
      q.set('mode', p.mode);
      const resp = await fetch(`/api/fs/list?${q.toString()}`);
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error((data.errors || ['读取文件夹失败']).join('；'));
      p.dir = data.dir || '';
      p.parent = data.parent || '';
      p.entries = data.entries || [];
      p.quick = data.quick || [];
      p.roots = data.roots || [];
    } catch (e) {
      if (dir) {
        p.loading = false;
        await pickerLoad('');
        toast(e.message || '读取文件夹失败', 'warn', 3000);
        return;
      }
      p.dir = ''; p.parent = ''; p.entries = [];
      p.error = e.message || '读取文件夹失败';
    } finally {
      p.loading = false;
    }
    renderPicker();
  }

  async function openPicker(mode, purpose) {
    const p = state.picker;
    p.open = true;
    p.mode = mode;
    p.purpose = purpose;
    p.dir = ''; p.parent = ''; p.entries = []; p.selectedFile = ''; p.error = '';
    renderPicker();
    const current = pickerTargetPath();
    let initial = '';
    if (purpose === 'material' && current) initial = current;
    else if (purpose === 'template' && current) initial = current.replace(/[\\/][^\\/]*$/, '');
    else if (purpose === 'packdest' && current) initial = current;
    else initial = state.workspace || '';
    await pickerLoad(initial);
  }

  function closePicker() {
    state.picker.open = false;
    const mask = $('#pickerMask');
    if (mask) mask.hidden = true;
  }

  function renderPicker() {
    const p = state.picker;
    const mask = $('#pickerMask');
    if (!mask) return;
    mask.hidden = !p.open;
    if (!p.open) return;
    const isFile = p.mode === 'file';
    $('#pickerTitle').textContent = isFile ? '选择调查报告模板' : `选择文件夹${p.purpose === 'packdest' ? '（创建位置）' : ''}`;
    $('#pickerSubtitle').textContent = isFile
      ? '点击文件夹进入；点击 .docx 文件选中后点击“选择此模板”'
      : '点击文件夹进入目录；确认后选择当前所在文件夹';
    $('#pickerPath').textContent = p.dir || '请从下方选择位置';
    $('#pickerPath').title = p.dir || '';
    $('#pickerUp').disabled = !p.parent;
    const quickItems = [...(p.roots || []), ...(p.quick || [])];
    const quickHtml = [];
    const seen = new Set();
    for (const q of quickItems) {
      if (!q || !q.path || seen.has(q.path)) continue;
      seen.add(q.path);
      quickHtml.push(`<button type="button" class="quick-chip" data-quick="${esc(q.path)}" title="${esc(q.path)}">${esc(q.label)}</button>`);
    }
    $('#pickerQuick').innerHTML = quickHtml.join('');
    const confirmBtn = $('#pickerConfirm');
    if (p.loading) {
      $('#pickerList').innerHTML = '<div class="picker-empty">正在读取文件夹…</div>';
    } else if (p.error && !p.entries.length) {
      $('#pickerList').innerHTML = `<div class="picker-empty error">${esc(p.error)}</div>`;
    } else if (!p.dir) {
      $('#pickerList').innerHTML = '<div class="picker-empty">请从上方选择磁盘或快捷位置</div>';
    } else if (!p.entries.length) {
      $('#pickerList').innerHTML = `<div class="picker-empty">该文件夹下没有子文件夹${isFile ? '或 .docx 文件' : ''}</div>`;
    } else {
      $('#pickerList').innerHTML = p.entries.map((e) => {
        const selected = !e.isDir && p.selectedFile === e.path;
        const cls = ['picker-item', e.isDir ? 'is-dir' : 'is-file', selected ? 'selected' : ''].join(' ');
        return `<button type="button" class="${cls}" data-entry="${esc(e.path)}" data-kind="${e.isDir ? 'dir' : 'file'}" title="${esc(e.path)}">
          <span class="pi-tag ${e.isDir ? 'dir' : 'file'}">${e.isDir ? '文件夹' : 'DOCX'}</span>
          <span class="pi-name">${esc(e.name)}</span>
          ${e.isDir ? '<span class="pi-meta">进入 ›</span>' : `<span class="pi-meta">${esc(formatSize(e.size || 0))}</span>`}
        </button>`;
      }).join('');
    }
    if (isFile) {
      confirmBtn.textContent = '选择此模板';
      confirmBtn.disabled = !p.selectedFile;
    } else {
      confirmBtn.textContent = '选择当前文件夹';
      confirmBtn.disabled = !p.dir;
    }
    $('#pickerHint').textContent = isFile
      ? (p.selectedFile ? `已选中：${p.selectedFile.split(/[\\/]/).pop()}` : '请选择一个 .docx 文件')
      : (p.dir ? '将选择当前显示的文件夹' : '');
  }

  function pickerConfirm() {
    const p = state.picker;
    if (p.mode === 'file') {
      if (!p.selectedFile) return;
      const path = p.selectedFile;
      closePicker();
      applyPickedPath(p.purpose, path);
    } else {
      if (!p.dir) return;
      const dir = p.dir;
      closePicker();
      applyPickedPath(p.purpose, dir);
    }
  }

  async function pickerNative() {
    const p = state.picker;
    const btn = $('#pickerNative');
    if (btn.disabled) return;
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = '等待系统窗口…';
    try {
      const resp = await fetch(p.mode === 'file' ? '/api/pick-file' : '/api/pick-folder', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ initialDir: p.dir || state.workspace || '' }),
      });
      const data = await resp.json();
      if (data && data.ok && data.path) {
        const path = data.path;
        const purpose = p.purpose;
        closePicker();
        applyPickedPath(purpose, path);
      } else if (data && data.cancelled) {
        toast('已取消系统选择框', 'info', 1800);
      } else {
        toast(data?.error ? `系统选择框不可用：${data.error}；请直接在当前窗口中选择` : '系统选择框不可用，请直接在当前窗口中选择', 'warn', 4200);
      }
    } catch (e) {
      toast('系统选择框不可用，请直接在当前窗口中选择', 'warn', 3600);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  }

  function bindPickerEvents() {
    $('#pickerClose').addEventListener('click', closePicker);
    $('#pickerCancel').addEventListener('click', closePicker);
    $('#pickerMask').addEventListener('click', (e) => { if (e.target === e.currentTarget) closePicker(); });
    $('#pickerUp').addEventListener('click', () => { if (state.picker.parent) pickerLoad(state.picker.parent); });
    $('#pickerConfirm').addEventListener('click', pickerConfirm);
    $('#pickerNative').addEventListener('click', pickerNative);
    $('#pickerQuick').addEventListener('click', (e) => {
      const b = e.target.closest('[data-quick]');
      if (b) pickerLoad(b.dataset.quick);
    });
    const list = $('#pickerList');
    list.addEventListener('click', (e) => {
      const item = e.target.closest('[data-entry]');
      if (!item) return;
      const p = state.picker;
      if (item.dataset.kind === 'dir') {
        pickerLoad(item.dataset.entry);
      } else {
        p.selectedFile = item.dataset.entry;
        renderPicker();
      }
    });
    list.addEventListener('dblclick', (e) => {
      const item = e.target.closest('[data-entry]');
      if (!item) return;
      const p = state.picker;
      if (item.dataset.kind === 'file') { p.selectedFile = item.dataset.entry; renderPicker(); pickerConfirm(); }
      else pickerLoad(item.dataset.entry);
    });
    document.addEventListener('keydown', (e) => {
      if (!state.picker.open) return;
      if (e.key === 'Escape') { e.preventDefault(); closePicker(); return; }
      if (e.key === 'Enter' && !state.picker.loading) {
        const p = state.picker;
        if (p.mode === 'dir' || p.selectedFile) { e.preventDefault(); pickerConfirm(); }
      }
    });
  }

  /* ---------------- init ---------------- */
  async function init() {
    try {
      const [resp, mResp] = await Promise.all([
        fetch('/api/config'),
        fetch('/api/models').catch(() => null),
      ]);
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error('无法加载配置');
      if (mResp && mResp.ok) {
        try {
          const md = await mResp.json();
          if (md && Array.isArray(md.models)) {
            state.availableModels = md.models;
            state.modelMeta = md;
          }
        } catch { /* 模型列表读取失败时仅支持跟随总控 */ }
      }
      if (!state.modelMeta) {
        state.modelMeta = {
          ok: false,
          currentModel: data.localModels?.currentModel || '',
          note: '未配置可选模型列表：可点模型下拉框选择“自定义模型 ID…”手动输入，或在 config/models.json 的 availableModels 中填写模型 ID',
        };
      }
      state.modelDefaults = data.modelDefaults || null;
      state.checklist = data.checklist || null;
      state.demo = data.demo || null;
      state.config = data.config;
      state.units = data.config.units || [];
      state.sections = data.config.sections || [];
      state.workspace = data.workspace || '';
      if (data.editTask) applyExistingTask(data.editTask); else initNew(data);
      syncFormFromState();
      renderModelsUi();

      bindBusinessInputs();
      bindPackEvents(data);
      bindPickerEvents();
      $('#btnScan').addEventListener('click', doScan);
      $('#f-materialRoot').addEventListener('input', onPathChange);
      $('#f-templatePath').addEventListener('input', onPathChange);
      $('#f-materialRoot').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doScan(); } });
      $('#f-templatePath').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doScan(); } });
      $('#btnPickMaterial').addEventListener('click', () => openPicker('dir', 'material'));
      $('#btnPickTemplate').addEventListener('click', () => openPicker('file', 'template'));
      $('#btnPickPackDest').addEventListener('click', () => openPicker('dir', 'packdest'));
      $('#btnClearTemplate').addEventListener('click', () => {
        state.paths.templatePath = '';
        $('#f-templatePath').value = '';
        onPathChange();
        if (String($('#f-materialRoot').value || '').trim()) doScan();
        toast('已改用技能内置默认模板', 'info', 2000);
      });
      $('#btnDemoBusiness').addEventListener('click', fillDemoBusiness);
      $('#btnDemoMaterialPack').addEventListener('click', prepareDemoMaterials);
      $('#btnDemoAllModules').addEventListener('click', fillAllModuleExamples);
      $$('[data-next]').forEach((b) => b.addEventListener('click', () => goTo(Number(b.dataset.next))));
      $$('[data-prev]').forEach((b) => b.addEventListener('click', () => goTo(Number(b.dataset.prev))));
      $$('.step-item').forEach((b) => b.addEventListener('click', () => goTo(Number(b.dataset.step))));
      bindModuleEvents();
      $('#m-orchestrator').addEventListener('change', (e) => {
        if (e.target.value === CUSTOM_MODEL_OPTION) {
          const prev = state.models.orchestrator || 'inherit';
          const mid = askCustomModelId(prev);
          if (!mid) {
            e.target.innerHTML = modelOptions(prev);
            e.target.value = prev;
            return;
          }
          state.models.orchestrator = mid;
          renderModelsUi();
          refreshModuleModelSelects();
          return;
        }
        state.models.orchestrator = e.target.value || 'inherit';
        updateModelSummary();
      });
      $('#m-defaultSubagent').addEventListener('change', (e) => {
        if (e.target.value === CUSTOM_MODEL_OPTION) {
          const prev = state.models.defaultSubagent || 'inherit';
          const mid = askCustomModelId(prev);
          if (!mid) {
            e.target.innerHTML = modelOptions(prev);
            e.target.value = prev;
            return;
          }
          state.models.defaultSubagent = mid;
          renderModelsUi();
          refreshModuleModelSelects();
          return;
        }
        state.models.defaultSubagent = e.target.value || 'inherit';
        updateModelSummary();
        $$('#moduleCards select[data-model]').forEach((sel) => {
          const opt = sel.querySelector('option[value=""]');
          if (opt) opt.textContent = moduleDefaultLabel();
        });
      });
      $('#btnApplyDefaultToAll').addEventListener('click', () => {
        for (const u of state.units) state.models.agents[u.id] = '';
        if (state.step === 3) renderModules();
        updateModelSummary();
        toast('全部板块已设为跟随默认子智能体模型', 'info', 2200);
      });
      $('#btnResetModels').addEventListener('click', () => {
        state.models = { orchestrator: 'inherit', defaultSubagent: 'inherit', agents: Object.fromEntries(state.units.map((u) => [u.id, ''])) };
        renderModelsUi();
        if (state.step === 3) renderModules();
        toast('已全部恢复跟随总控', 'info', 2200);
      });
      $('#btnAutoModules').addEventListener('click', () => {
        applyAutoApplicability({ force: true, resetConfirm: false });
        // 自动不适用导致停用的模块无需保留此前“暂缓撰写”的确认
        for (const u of state.units) {
          const m = state.modules[u.id];
          if (!m.enabled && m.confirm === 'supplement_later') m.confirm = '';
        }
        renderModules();
        toast('已按贷款类型与担保方式恢复自动适用', 'info', 2400);
      });
      $('#btnExpandAll').addEventListener('click', () => {
        state.openIds = new Set(state.units.map((u) => u.id));
        renderModules();
      });
      $('#btnCollapseAll').addEventListener('click', () => {
        state.openIds.clear();
        renderModules();
      });
      $('#btnSubmit').addEventListener('click', submitTask);
      setStep(1, { noScroll: true });
    } catch (e) {
      $('#main').innerHTML = `<div class="empty-state card" style="margin-top:30px"><div class="empty-icon">!</div><h3>页面配置加载失败</h3><p>${esc(e.message || '请刷新页面重试')}</p></div>`;
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();

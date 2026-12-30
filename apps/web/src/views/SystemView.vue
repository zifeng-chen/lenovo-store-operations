<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { describeError } from '@lenovo-store/shared/error-catalog';
import ErrorDoc from '../components/ErrorDoc.vue';

const MAINTENANCE_HEADER = { 'X-Lenovo-Store-Maintenance': '1' };
const loading = ref(true);
const error = ref('');
const health = ref(null);
const uptimeSnapshotSeconds = ref(null);
const uptimeSnapshotAt = ref(0);
const uptimeNow = ref(0);
const updateLoading = ref(false);
const updateError = ref('');
const updateErrorDetail = ref(null);
const updateStatus = ref(null);
const installSubmitting = ref(false);
const lastInstallationResult = ref('');
let updatePollTimer = null;
let updateUnknownRetryCount = 0;
const MAX_UPDATE_UNKNOWN_RETRIES = 30;
let uptimeTimer = null;
const backupLoading = ref(false);
const inspectLoading = ref(false);
const fileInput = ref(null);
const selectedFile = ref(null);
const restoreSession = ref(null);
const maintenanceToken = ref('');
const installStartedAt = ref(0);
const installElapsedSeconds = ref(0);
let installElapsedTimer = null;
// 升级进度与结果统一在弹窗中呈现，页面只保留入口，避免长期占用版面。
const installDialogVisible = ref(false);
// 检查更新失败同样用弹窗说明原因与处理办法。
const checkErrorDialogVisible = ref(false);

// 安装阶段按顺序展示；weight 为该阶段在总进度中的权重（合计 100）。
// 更新器只上报阶段、不上报字节进度，因此百分比按阶段权重估算。
const INSTALL_STEPS = [
  { phase: 'queued', label: '等待更新器领取任务', weight: 2 },
  { phase: 'claimed', label: '更新器已领取任务', weight: 3 },
  { phase: 'backing-up', label: '创建数据库备份', weight: 3 },
  { phase: 'downloading', label: '下载签名发布包', weight: 17 },
  { phase: 'verifying', label: '验证 Ed25519 签名与校验和', weight: 5 },
  { phase: 'installing', label: '安装运行时依赖并校验候选版本', weight: 55 },
  { phase: 'switching', label: '原子切换运行版本', weight: 3 },
  { phase: 'restarting', label: '重启服务', weight: 3 },
  { phase: 'health-check', label: '验证版本、数据库与模块', weight: 7 },
  { phase: 'finalizing', label: '更新签名更新器程序', weight: 2 },
];
const INSTALL_PHASE_INDEX = new Map(INSTALL_STEPS.map((step, index) => [step.phase, index]));
const TERMINAL_SUCCESS_PHASES = new Set(['completed']);
const TERMINAL_FAILURE_PHASES = new Set(['rolled-back', 'failed-before-switch', 'rollback-failed']);

function maintenanceHeaders() {
  return maintenanceToken.value
    ? { ...MAINTENANCE_HEADER, Authorization: `Bearer ${maintenanceToken.value}` }
    : MAINTENANCE_HEADER;
}

async function ensureMaintenanceAccess() {
  if (!health.value?.maintenanceAuthenticationRequired || maintenanceToken.value) return true;
  try {
    const result = await ElMessageBox.prompt(
      '统一备份、恢复和在线更新属于高风险维护操作，请输入服务器配置的维护令牌。令牌只保存在当前页面内存中。',
      '维护身份验证',
      {
        confirmButtonText: '验证并继续',
        cancelButtonText: '取消',
        inputType: 'password',
        inputPlaceholder: 'LENOVO_STORE_MAINTENANCE_TOKEN',
        inputValidator: value => String(value || '').trim().length >= 24 || '维护令牌至少 24 个字符',
        closeOnClickModal: false,
      },
    );
    maintenanceToken.value = String(result.value).trim();
    return true;
  } catch {
    return false;
  }
}

async function readApiResponse(response) {
  const body = await response.json().catch(() => null);
  if (response.status === 401) maintenanceToken.value = '';
  if (!response.ok || body?.code !== 0) throw new Error(body?.msg || `请求失败（HTTP ${response.status}）`);
  return body;
}

async function loadHealth() {
  loading.value = true;
  error.value = '';
  try {
    const response = await fetch('/api/system/health');
    const body = await readApiResponse(response);
    const sampledAt = window.performance.now();
    health.value = body.data;
    uptimeSnapshotSeconds.value = Number.isFinite(Number(body.data.uptimeSeconds))
      ? Math.max(0, Math.floor(Number(body.data.uptimeSeconds)))
      : null;
    uptimeSnapshotAt.value = sampledAt;
    uptimeNow.value = sampledAt;
  } catch (requestError) {
    error.value = requestError.message;
  } finally {
    loading.value = false;
  }
}

function clearUpdatePolling() {
  if (updatePollTimer) window.clearTimeout(updatePollTimer);
  updatePollTimer = null;
}

function scheduleUpdatePolling({ retryUnknown = false } = {}) {
  clearUpdatePolling();
  const active = Boolean(updateStatus.value?.installation?.active);
  if (!active && !retryUnknown) return;
  // 服务重启期间页面会暂时拿不到状态，此处固定 2 秒重试，直到恢复或任务结束。
  const delay = document.visibilityState === 'hidden' ? 5000 : 2000;
  updatePollTimer = window.setTimeout(() => loadUpdateStatus({ silent: true }), delay);
}

function stopInstallElapsedTimer() {
  if (installElapsedTimer) window.clearInterval(installElapsedTimer);
  installElapsedTimer = null;
}

function startInstallElapsedTimer(startedAtMs) {
  installStartedAt.value = Number(startedAtMs) || Date.now();
  stopInstallElapsedTimer();
  const tick = () => {
    installElapsedSeconds.value = Math.max(0, Math.floor((Date.now() - installStartedAt.value) / 1000));
  };
  tick();
  installElapsedTimer = window.setInterval(tick, 1000);
}

async function applyUpdateSnapshot(snapshot, { notify = false } = {}) {
  updateStatus.value = snapshot;
  if (snapshot.lastError) {
    updateError.value = snapshot.lastError;
    updateErrorDetail.value = snapshot.lastErrorDetail || { code: snapshot.lastErrorCode || '', title: '检查更新失败', explanation: snapshot.lastError, solutions: [], rawMessage: snapshot.lastError };
  }
  const state = snapshot.installation?.state;
  const installationActive = Boolean(snapshot.installation?.active);
  if (installationActive) {
    // 任务进行中持续计时；任务跨页面刷新后也能从 startedAt 续算。
    const startedAtMs = state?.startedAt ? Date.parse(state.startedAt) : Date.now();
    if (!installElapsedTimer) startInstallElapsedTimer(startedAtMs);
  } else if (state?.finishedAt) {
    stopInstallElapsedTimer();
    const startedAtMs = state.startedAt ? Date.parse(state.startedAt) : installStartedAt.value;
    const finishedAtMs = Date.parse(state.finishedAt);
    if (Number.isFinite(startedAtMs) && Number.isFinite(finishedAtMs) && finishedAtMs >= startedAtMs) {
      installElapsedSeconds.value = Math.max(0, Math.floor((finishedAtMs - startedAtMs) / 1000));
    }
  } else {
    stopInstallElapsedTimer();
  }
  if (state && !['queued', 'running'].includes(state.status)) {
    const marker = `${state.jobId}:${state.status}:${state.phase}`;
    if (marker !== lastInstallationResult.value) {
      lastInstallationResult.value = marker;
      if (state.status === 'succeeded') {
        ElMessage.success(`系统已更新到 ${state.targetTag}`);
        await loadHealth();
      } else if (state.rolledBack) {
        ElMessage.warning('安装未通过健康检查，系统已自动回滚到原版本');
        await loadHealth();
      } else if (notify || state.status === 'rollback-failed') {
        ElMessage.error(state.error?.message || '系统更新失败');
      }
    }
  }
  scheduleUpdatePolling();
}

async function loadUpdateStatus({ silent = false } = {}) {
  if (!silent) updateLoading.value = true;
  if (!silent) { updateError.value = ''; updateErrorDetail.value = null; }
  try {
    const response = await fetch('/api/system/update/status');
    const body = await readApiResponse(response);
    updateUnknownRetryCount = 0;
    await applyUpdateSnapshot(body.data);
  } catch (requestError) {
    const active = Boolean(updateStatus.value?.installation?.active);
    if (active) {
      // 安装期间服务会短暂重启，此处的失败通常是预期内的，界面保留上次进度并继续轮询。
      updateUnknownRetryCount = 0;
      scheduleUpdatePolling();
    } else if (!updateStatus.value && updateUnknownRetryCount < MAX_UPDATE_UNKNOWN_RETRIES) {
      updateError.value = requestError.message;
      updateErrorDetail.value = { code: requestError.code || '', title: '读取更新状态失败', explanation: '暂时无法从业务服务读取升级状态，系统会自动重试。若持续失败，说明业务服务尚未就绪。', solutions: ['稍等片刻，页面会自动重试。', '若长时间无进展，请刷新页面。', '仍然失败时联系维护人员检查业务服务状态。'], severity: 'warning', rawMessage: requestError.message };
      updateUnknownRetryCount += 1;
      scheduleUpdatePolling({ retryUnknown: true });
    } else {
      updateError.value = requestError.message;
      updateErrorDetail.value = { code: requestError.code || '', title: '读取更新状态失败', explanation: '无法从业务服务读取升级状态。', solutions: ['刷新页面后重试。', '若持续失败，联系维护人员检查业务服务日志。'], severity: 'warning', rawMessage: requestError.message };
    }
  } finally {
    if (!silent) updateLoading.value = false;
  }
}

async function checkForUpdates() {
  updateLoading.value = true;
  updateError.value = '';
  updateErrorDetail.value = null;
  try {
    const response = await fetch('/api/system/update/check', { method: 'POST' });
    const body = await readApiResponse(response);
    await applyUpdateSnapshot(body.data);
    if (body.data.lastError) {
      updateError.value = body.data.lastError;
      updateErrorDetail.value = body.data.lastErrorDetail || { code: body.data.lastErrorCode || '', title: '检查更新失败', explanation: body.data.lastError, solutions: [], rawMessage: body.data.lastError };
      checkErrorDialogVisible.value = true;
    } else if (body.data.updateAvailable) {
      ElMessage.success(`发现新版本 ${body.data.latestRelease.version}`);
    } else if (!body.data.latestRelease) {
      ElMessage.info('GitHub 仓库暂时没有正式 Release');
    } else {
      ElMessage.success('当前已是最新稳定版本');
    }
  } catch (requestError) {
    updateError.value = requestError.message;
    updateErrorDetail.value = { code: requestError.code || '', title: '检查更新失败', explanation: '向业务服务发起更新检查时出错。', solutions: ['稍后重试一次。', '若持续失败，联系维护人员检查业务服务与网络。'], severity: 'warning', rawMessage: requestError.message };
    checkErrorDialogVisible.value = true;
  } finally {
    updateLoading.value = false;
  }
}

async function installLatestUpdate() {
  const release = updateStatus.value?.latestRelease;
  if (!release || !canInstallUpdate.value || !await ensureMaintenanceAccess()) return;
  try {
    await ElMessageBox.prompt(
      `将安装 v${release.version}。系统会先创建一致性备份，安装期间将短暂离线；健康检查失败会自动回滚。请输入“安装”确认。`,
      `安装 ${release.tag}`,
      {
        confirmButtonText: '提交安装任务',
        cancelButtonText: '取消',
        inputPlaceholder: '请输入：安装',
        inputPattern: /^安装$/,
        inputErrorMessage: '必须完整输入“安装”',
        type: 'warning',
        closeOnClickModal: false,
      },
    );
  } catch {
    return;
  }

  installSubmitting.value = true;
  updateError.value = '';
  installDialogVisible.value = true;
  try {
    const response = await fetch('/api/system/update/install', {
      method: 'POST',
      headers: {
        ...maintenanceHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ tag: release.tag }),
    });
    const body = await readApiResponse(response);
    await applyUpdateSnapshot(body.data, { notify: true });
  } catch (requestError) {
    updateError.value = requestError.message;
    updateErrorDetail.value = {
      code: requestError.code || '',
      title: '提交升级任务失败',
      explanation: requestError.message,
      solutions: [
        '确认当前没有其他升级任务正在执行。',
        '刷新页面后重新点击“检查更新”，再提交一次。',
        '如果反复失败，请把原始错误信息反馈给系统维护人员。',
      ],
      retryable: true,
      severity: 'warning',
      rawMessage: requestError.message,
    };
  } finally {
    installSubmitting.value = false;
  }
}

// 页面上的“升级状态”卡片只做摘要，点击后打开详情弹窗。
function openInstallDialog() {
  installDialogVisible.value = true;
}

const installDialogTitle = computed(() => {
  const state = installationState.value;
  if (!state) return '在线升级';
  if (state.status === 'succeeded') return '升级完成';
  if (state.status === 'rollback-failed') return '升级异常';
  if (state.status === 'failed') return state.rolledBack ? '升级失败（已回滚）' : '升级未完成';
  if (state.status === 'queued') return '等待执行升级';
  return '正在升级';
});

// 升级结束后允许关闭弹窗；进行中锁定，避免用户误以为可以中断。
const installDialogClosable = computed(() => !updateStatus.value?.installation?.active);

// 页面上的摘要只保留一句结论，详情放进弹窗。
const installSummaryText = computed(() => {
  const state = installationState.value;
  if (!state) return '';
  if (state.status === 'succeeded') {
    return `已更新到 v${state.target?.version || state.targetTag}，全部步骤通过健康检查。`;
  }
  if (state.status === 'rollback-failed') return '升级失败且回退未成功，需要人工处理。';
  if (state.error?.code === 'UPDATE_CLAIM_TIMEOUT') {
    return '更新器超过 3 分钟未领取任务，升级已自动取消。';
  }
  if (state.status === 'failed') {
    return state.rolledBack
      ? '新版本未通过检查，已自动回到原版本，业务数据未受影响。'
      : '升级未完成，当前版本仍正常运行。';
  }
  if (state.status === 'queued') return '任务已提交，正在等待更新器领取。';
  return `${installationPhaseText(state.phase)}…`;
});

const installSummaryAction = computed(() => (installationState.value?.error ? '查看原因与处理办法' : '查看升级详情'));

// 页面只展示一句结论，完整解释与步骤放在弹窗里，避免长期占用版面。
const installSummaryError = computed(() => {
  const error = installationState.value?.error;
  if (!error) return '';
  const doc = describeError(error);
  return doc.title || '升级过程出现问题';
});

function installationPhaseText(phase) {
  return {
    queued: '等待更新器领取任务',
    claimed: '更新器已领取任务',
    'backing-up': '正在创建一致性备份',
    downloading: '正在下载签名发布包',
    verifying: '正在验证签名和发布包',
    installing: '正在安装运行时依赖并校验候选版本',
    switching: '正在原子切换运行版本',
    restarting: '正在重启服务',
    'health-check': '正在验证版本、数据库和模块',
    finalizing: '正在更新已签名的更新器程序',
    'rolling-back': '安装失败，正在自动回滚',
    completed: '安装及健康验证完成',
    'rolled-back': '已自动回滚到原版本',
    'failed-before-switch': '切换前安装失败，当前服务未变更',
    'rollback-failed': '自动回滚未通过健康检查，需要人工处理',
  }[phase] || '等待状态更新';
}

function formatUpdateTime(value) {
  if (!value) return '—';
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

function formatUptime(value) {
  const totalSeconds = Number(value);
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return '—';

  let remainingSeconds = Math.floor(totalSeconds);
  const units = [
    { label: '年', seconds: 365 * 24 * 60 * 60 },
    { label: '月', seconds: 30 * 24 * 60 * 60 },
    { label: '天', seconds: 24 * 60 * 60 },
    { label: '小时', seconds: 60 * 60 },
    { label: '分钟', seconds: 60 },
    { label: '秒', seconds: 1 },
  ];
  const parts = [];
  let started = false;

  for (const unit of units) {
    const count = Math.floor(remainingSeconds / unit.seconds);
    remainingSeconds %= unit.seconds;
    if (count > 0 || started || unit.seconds === 1) {
      parts.push(`${count}${unit.label}`);
      started = true;
    }
  }

  return parts.join(' ');
}

async function downloadBackup() {
  if (!await ensureMaintenanceAccess()) return;
  backupLoading.value = true;
  try {
    const response = await fetch('/api/system/backups/export', { headers: maintenanceHeaders() });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new Error(body?.msg || '统一备份生成失败');
    }
    const blob = await response.blob();
    const disposition = response.headers.get('Content-Disposition') || '';
    const filename = disposition.match(/filename="([^"]+)"/)?.[1] || `lenovo-store-backup-${new Date().toISOString().slice(0, 10)}.lsbackup`;
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    ElMessage.success('统一备份已下载，请妥善保管');
  } catch (requestError) {
    ElMessage.error(requestError.message);
  } finally {
    backupLoading.value = false;
  }
}

async function discardSession({ notify = false } = {}) {
  const sessionId = restoreSession.value?.sessionId;
  restoreSession.value = null;
  if (!sessionId) return;
  try {
    const response = await fetch(`/api/system/restores/${sessionId}`, { method: 'DELETE', headers: maintenanceHeaders() });
    await readApiResponse(response);
    if (notify) ElMessage.success('已清理恢复会话');
  } catch {
    if (notify) ElMessage.warning('本地会话已关闭，服务端会在 30 分钟后自动清理');
  }
}

async function selectBackupFile(event) {
  const file = event.target.files?.[0] || null;
  if (!file) return;
  if (!file.name.toLowerCase().endsWith('.lsbackup')) {
    ElMessage.error('请选择 .lsbackup 统一备份文件');
    event.target.value = '';
    return;
  }
  await discardSession();
  selectedFile.value = file;
}

async function inspectBackup() {
  if (!selectedFile.value) return ElMessage.warning('请先选择统一备份文件');
  if (!await ensureMaintenanceAccess()) return;
  inspectLoading.value = true;
  try {
    await discardSession();
    const form = new FormData();
    form.append('file', selectedFile.value);
    const response = await fetch('/api/system/restores/inspect', {
      method: 'POST',
      headers: maintenanceHeaders(),
      body: form,
    });
    const body = await readApiResponse(response);
    restoreSession.value = {
      ...body.data,
      modules: body.data.modules.map(module => ({ ...module, error: module.error || '' })),
    };
    ElMessage.success(body.msg);
  } catch (requestError) {
    ElMessage.error(requestError.message);
  } finally {
    inspectLoading.value = false;
  }
}

async function restoreModule(module) {
  if (!await ensureMaintenanceAccess()) return;
  try {
    await ElMessageBox.prompt(
      `此操作会覆盖“${module.name}”当前数据库中的全部记录，且不会影响备份包内其他模块。请输入“恢复”继续。`,
      `确认恢复：${module.name}`,
      {
        confirmButtonText: '确认恢复此模块',
        cancelButtonText: '取消',
        inputPlaceholder: '请输入：恢复',
        inputPattern: /^恢复$/,
        inputErrorMessage: '必须完整输入“恢复”',
        type: 'warning',
        closeOnClickModal: false,
      },
    );
  } catch {
    return;
  }

  module.status = 'restoring';
  module.error = '';
  try {
    const response = await fetch(`/api/system/restores/${restoreSession.value.sessionId}/modules/${module.id}`, {
      method: 'POST',
      headers: maintenanceHeaders(),
    });
    const body = await readApiResponse(response);
    module.status = 'succeeded';
    ElMessage.success(body.msg);
    await loadHealth();
  } catch (requestError) {
    module.status = requestError.message.includes('过期') ? 'expired' : 'failed';
    module.error = requestError.message;
    ElMessage.error(requestError.message);
  }
}

function resetFile() {
  selectedFile.value = null;
  if (fileInput.value) fileInput.value.value = '';
  discardSession({ notify: true });
}

function statusClass(value) {
  if (value === null) return 'neutral';
  return value ? 'ready' : 'waiting';
}

function statusText(value, readyText, errorText, neutralText) {
  if (value === null) return neutralText;
  return value ? readyText : errorText;
}

function stageText(stage) {
  if (stage === 'migrated') return '已迁移';
  if (stage === 'ready') return '已就绪';
  return '待处理';
}

function formatByteCount(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return '未知';
  if (bytes < 1024) return `${bytes.toLocaleString()} B`;
  const units = ['KiB', 'MiB', 'GiB'];
  let amount = bytes;
  let unitIndex = -1;
  do {
    amount /= 1024;
    unitIndex += 1;
  } while (amount >= 1024 && unitIndex < units.length - 1);
  return `${amount.toLocaleString('zh-CN', { maximumFractionDigits: 2 })} ${units[unitIndex]}`;
}

function restoreStatusText(module) {
  return {
    ready: '检查通过',
    restoring: '恢复中',
    succeeded: '已恢复',
    failed: '恢复失败',
    incompatible: '不兼容',
    absent: '旧版备份未包含',
    expired: '会话已过期',
  }[module.status] || module.status;
}

function restoreErrorText(error) {
  return error === 'not-in-backup' ? '此 v1 备份创建时尚未包含价格展牌数据库' : error;
}

function formatCounts(module) {
  if (module.present === false) return '此备份中无此模块数据';
  const labels = {
    products: '商品',
    categories: '品类',
    sales: '销售',
    ocrConfig: 'OCR 配置',
    ocrHistory: 'OCR 历史',
    ocrUsage: 'OCR 调用',
    placards: '展牌',
    versions: '版本',
    images: '图片',
    imageBytes: '图片容量',
  };
  return Object.entries(module.counts).map(([key, value]) => {
    if (key === 'imageBytes') return `${labels[key]} ${formatByteCount(value)}`;
    return `${labels[key] || key} ${value.toLocaleString()} 条`;
  }).join('，');
}

const liveUptimeSeconds = computed(() => {
  if (uptimeSnapshotSeconds.value === null) return null;
  const elapsedSeconds = Math.max(0, Math.floor((uptimeNow.value - uptimeSnapshotAt.value) / 1000));
  return uptimeSnapshotSeconds.value + elapsedSeconds;
});

const currentBuild = computed(() => updateStatus.value?.current || health.value?.build || {
  version: health.value?.version || '未知',
  commit: null,
  shortCommit: null,
  channel: 'stable',
});

const installationState = computed(() => updateStatus.value?.installation?.state || null);

// 当前阶段索引；终态或未知阶段返回 -1，避免把回滚阶段误算成进度。
const installStepIndex = computed(() => {
  const phase = installationState.value?.phase;
  if (!phase || TERMINAL_FAILURE_PHASES.has(phase)) return -1;
  if (TERMINAL_SUCCESS_PHASES.has(phase)) return INSTALL_STEPS.length;
  const index = INSTALL_PHASE_INDEX.get(phase);
  return index === undefined ? -1 : index;
});

const installProgress = computed(() => {
  const state = installationState.value;
  if (!state) return 0;
  if (state.status === 'succeeded' || TERMINAL_SUCCESS_PHASES.has(state.phase)) return 100;
  // 失败与回滚不在步骤序列内：按实际中断位置估算，避免满格进度造成“已完成”的错觉。
  if (TERMINAL_FAILURE_PHASES.has(state.phase) || state.status === 'failed' || state.status === 'rollback-failed') {
    const index = installStepIndex.value;
    if (index < 0) return 0;
    return Math.min(99, progressBeforeStep(index));
  }
  const index = installStepIndex.value;
  if (index < 0) return 0;
  if (index >= INSTALL_STEPS.length) return 100;
  // 停留在当前阶段的起点，避免出现"已完成"的错觉。
  return progressBeforeStep(index);
});

function progressBeforeStep(index) {
  let done = 0;
  for (let i = 0; i < index && i < INSTALL_STEPS.length; i += 1) done += INSTALL_STEPS[i].weight;
  return Math.min(99, done);
}

const installStepsView = computed(() => {
  const state = installationState.value;
  const currentIndex = installStepIndex.value;
  const phase = state?.phase;
  // 后端在失败时只保留最终 phase，不记录失败前到达的阶段，
  // 因此失败时统一按"未完成"呈现，由错误提示说明原因，不臆测具体卡点。
  const failed = Boolean(
    state && (TERMINAL_FAILURE_PHASES.has(phase) || state.status === 'failed' || state.status === 'rollback-failed')
  );
  return INSTALL_STEPS.map((step, index) => {
    let status = 'pending';
    if (failed) {
      status = 'pending';
    } else if (state?.status === 'succeeded') {
      status = 'done';
    } else if (currentIndex >= INSTALL_STEPS.length) {
      status = 'done';
    } else if (index < currentIndex) {
      status = 'done';
    } else if (index === currentIndex) {
      status = 'current';
    }
    return { ...step, status };
  });
});

const installElapsedText = computed(() => {
  const seconds = installElapsedSeconds.value;
  if (!seconds) return '';
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return minutes ? `${minutes} 分 ${String(rest).padStart(2, '0')} 秒` : `${rest} 秒`;
});

const canInstallUpdate = computed(() => Boolean(
  updateStatus.value?.installation?.enabled
  && updateStatus.value?.installation?.configured
  && !updateStatus.value?.installation?.active
  && updateStatus.value?.updateAvailable
  && updateStatus.value?.latestRelease
  && updateStatus.value?.checkedAt
  && !updateStatus.value?.stale
  && !updateStatus.value?.lastError
));
const installButtonText = computed(() => {
  const installation = updateStatus.value?.installation;
  if (installation?.active) return '安装进行中';
  if (!installation?.enabled) return '在线安装未启用';
  if (!installation?.configured) return '更新器未配置';
  if (updateStatus.value?.stale) return '请重新检查更新';
  return '安装最新版本';
});
const installationTagType = computed(() => {
  const status = installationState.value?.status;
  if (status === 'succeeded') return 'success';
  if (status === 'failed' || status === 'rollback-failed') return 'danger';
  if (status === 'queued' || status === 'running') return 'warning';
  return 'info';
});
const installationStatusText = computed(() => {
  const state = installationState.value;
  if (!state) return updateStatus.value?.installation?.enabled ? '尚无安装任务' : '未启用';
  if (state.status === 'succeeded') return '安装成功';
  if (state.status === 'rollback-failed') return '回滚异常';
  if (state.status === 'failed' && state.rolledBack) return '安装失败，已回滚';
  if (state.status === 'failed') return '安装失败';
  if (state.status === 'queued') return '等待执行';
  return '执行中';
});

const updateStateText = computed(() => {
  if (!updateStatus.value?.checkedAt) return '尚未检查';
  if (!updateStatus.value.latestRelease) return '暂无正式 Release';
  if (updateStatus.value.updateAvailable) return '发现新版本';
  if (updateStatus.value.aheadOfLatest) return '当前版本领先';
  return '已是最新版本';
});

const updateTagType = computed(() => {
  if (updateStatus.value?.updateAvailable) return 'warning';
  if (updateStatus.value?.checkedAt && updateStatus.value?.latestRelease) return 'success';
  return 'info';
});

const sessionExpiresText = computed(() => restoreSession.value
  ? new Date(restoreSession.value.expiresAt).toLocaleString('zh-CN', { hour12: false })
  : '');

const subsidyGroups = [
  { key: 'computer', title: '电脑国补', scope: '适用笔记本、台式机' },
  { key: 'mobile', title: '手机国补', scope: '适用手机、平板' },
];
const DEFAULT_SUBSIDY = {
  computer: { rate: 15, cap: 1500 },
  mobile: { rate: 15, cap: 500 },
};
const subsidyForm = reactive({
  enabled: true,
  computer: { ...DEFAULT_SUBSIDY.computer },
  mobile: { ...DEFAULT_SUBSIDY.mobile },
});
const subsidySaving = ref(false);
const subsidyError = ref('');

function subsidyExample(key, price) {
  const rule = subsidyForm[key];
  if (!rule) return '0.00';
  const subsidy = Math.min(price * (rule.rate / 100), rule.cap);
  return subsidy.toFixed(2);
}

async function loadSubsidyConfig() {
  try {
    const response = await fetch('/api/price-tags/subsidy-config');
    const payload = await response.json();
    if (payload.code !== 0 || !payload.data) throw new Error(payload.msg || '读取国补规则失败');
    subsidyForm.enabled = payload.data.enabled !== false;
    for (const group of subsidyGroups) {
      subsidyForm[group.key] = {
        ...DEFAULT_SUBSIDY[group.key],
        ...(payload.data[group.key] || {}),
      };
    }
    subsidyError.value = '';
  } catch (error) {
    subsidyError.value = error.message || '读取国补规则失败';
  }
}

async function saveSubsidyConfig() {
  subsidySaving.value = true;
  subsidyError.value = '';
  try {
    const response = await fetch('/api/price-tags/subsidy-config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: subsidyForm.enabled,
        computer: { rate: subsidyForm.computer.rate, cap: subsidyForm.computer.cap },
        mobile: { rate: subsidyForm.mobile.rate, cap: subsidyForm.mobile.cap },
      }),
    });
    const payload = await response.json();
    if (payload.code !== 0) throw new Error(payload.msg || '保存国补规则失败');
    if (payload.data) {
      subsidyForm.enabled = payload.data.enabled !== false;
      for (const group of subsidyGroups) {
        subsidyForm[group.key] = { ...DEFAULT_SUBSIDY[group.key], ...(payload.data[group.key] || {}) };
      }
    }
    ElMessage.success('国补规则已保存');
  } catch (error) {
    subsidyError.value = error.message || '保存国补规则失败';
  } finally {
    subsidySaving.value = false;
  }
}

function handleVisibilityChange() {
  uptimeNow.value = window.performance.now();
  if (updateStatus.value?.installation?.active) scheduleUpdatePolling();
}

onMounted(() => {
  uptimeNow.value = window.performance.now();
  uptimeTimer = window.setInterval(() => {
    uptimeNow.value = window.performance.now();
  }, 1000);
  loadHealth();
  loadUpdateStatus();
  loadSubsidyConfig();
  document.addEventListener('visibilitychange', handleVisibilityChange);
});
onBeforeUnmount(() => {
  if (uptimeTimer) window.clearInterval(uptimeTimer);
  uptimeTimer = null;
  clearUpdatePolling();
  stopInstallElapsedTimer();
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  discardSession();
});
</script>

<template>
  <section class="page-stack">
    <div class="page-heading">
      <div>
        <span class="eyebrow">联想门店运营系统</span>
        <h1>系统配置</h1>
        <p>检查统一服务、业务板块、数据目录和独立数据库的运行状态，并配置价格展牌打印使用的国补规则。</p>
      </div>
      <el-button :loading="loading" @click="loadHealth">刷新状态</el-button>
    </div>

    <el-alert v-if="error" :title="error" type="error" :closable="false" show-icon />

    <div v-if="health" class="status-summary">
      <div><span>服务状态</span><b class="healthy">正常</b></div>
      <div><span>服务版本</span><b>{{ health.version }}</b></div>
      <div><span>运行时间</span><b>{{ formatUptime(liveUptimeSeconds) }}</b></div>
      <div><span>板块数量</span><b>{{ health.modules.length }}</b></div>
    </div>

    <section class="update-panel" aria-labelledby="update-title">
      <div class="update-heading">
        <div>
          <span class="card-kicker">GitHub 稳定通道</span>
          <h2 id="update-title">系统版本与更新</h2>
          <p>检查固定 GitHub 正式版本；已配置签名更新平台的 Ubuntu 主机可直接安装最新版本，安装前自动备份，并在健康检查失败时自动回滚。</p>
        </div>
        <div class="update-heading-actions">
          <el-tag type="info" effect="plain">stable</el-tag>
          <el-button type="primary" :loading="updateLoading" :disabled="updateStatus?.installation?.active" @click="checkForUpdates">检查更新</el-button>
          <el-button
            v-if="updateStatus?.installation"
            type="warning"
            :loading="installSubmitting || updateStatus.installation.active"
            :disabled="!canInstallUpdate"
            @click="installLatestUpdate"
          >{{ installButtonText }}</el-button>
        </div>
      </div>

      <el-dialog
        v-model="checkErrorDialogVisible"
        title="检查更新失败"
        width="560px"
        top="10vh"
        class="install-dialog"
        append-to-body
      >
        <ErrorDoc v-if="updateErrorDetail" :error="updateErrorDetail" type="warning" :show-raw="true" />
        <template #footer>
          <el-button @click="checkErrorDialogVisible = false">关闭</el-button>
          <el-button type="primary" :loading="updateLoading" @click="checkErrorDialogVisible = false; checkForUpdates()">重新检查</el-button>
        </template>
      </el-dialog>
      <el-alert v-if="updateStatus?.updateAvailable && !updateStatus.installation?.enabled" title="已检测到新版本，但在线安装未启用。请安装root updater平台，或在环境文件中显式设置 LENOVO_STORE_UPDATE_ENABLED=true 后重启服务。" type="warning" :closable="false" show-icon />
      <ErrorDoc
        v-if="updateStatus?.installation?.enabled && !updateStatus.installation.configured"
        :error="updateStatus.installation.configurationErrorDetail || updateStatus.installation.configurationError"
        title="更新器尚未配置完整"
      />
      <el-alert v-if="updateStatus?.updateAvailable && updateStatus.stale && !updateStatus.lastError" title="当前更新结果已过期，请点击“检查更新”获取有效结果后再安装。" type="warning" :closable="false" show-icon />
      <el-alert v-if="updateStatus?.searchTruncated" title="Release 数量超过检查上限，当前结果仅基于最近 300 条记录。" type="warning" :closable="false" show-icon />

      <div v-loading="updateLoading" class="update-content">
        <div class="update-grid">
          <article class="update-info-card">
            <span>当前运行版本</span>
            <strong>v{{ currentBuild.version }}</strong>
            <dl>
              <div><dt>提交</dt><dd><code :title="currentBuild.commit || '当前构建未包含提交信息'">{{ currentBuild.shortCommit || '未知' }}</code></dd></div>
              <div><dt>通道</dt><dd>{{ currentBuild.channel }}</dd></div>
            </dl>
          </article>

          <article class="update-info-card">
            <div class="update-card-title">
              <span>最新 GitHub Release</span>
              <el-tag :type="updateTagType" effect="light">{{ updateStateText }}</el-tag>
            </div>
            <strong>{{ updateStatus?.latestRelease ? `v${updateStatus.latestRelease.version}` : '—' }}</strong>
            <dl>
              <div><dt>发布时间</dt><dd>{{ formatUpdateTime(updateStatus?.latestRelease?.publishedAt) }}</dd></div>
              <div><dt>检查时间</dt><dd>{{ formatUpdateTime(updateStatus?.checkedAt) }}</dd></div>
            </dl>
          </article>
        </div>

        <div v-if="updateStatus?.latestRelease" class="release-notes">
          <div class="release-notes-heading">
            <div>
              <span>更新说明</span>
              <strong>{{ updateStatus.latestRelease.name }}</strong>
            </div>
            <a v-if="updateStatus.latestRelease.url" class="update-release-link" :href="updateStatus.latestRelease.url" target="_blank" rel="noopener noreferrer">查看 GitHub Release <span aria-hidden="true">↗</span></a>
          </div>
          <pre>{{ updateStatus.latestRelease.notes || '该版本未提供更新说明。' }}</pre>
          <p v-if="updateStatus.stale" class="update-stale-note">当前显示上次成功的缓存结果。</p>
        </div>
        <p v-else class="update-empty-note">{{ updateStatus?.stale ? '当前显示上次成功检查的“无正式 Release”结果，本次无法连接 GitHub，暂时不能确认最新状态。' : (updateStatus?.checkedAt ? 'GitHub 仓库暂时没有正式 Release。' : '点击“检查更新”获取最新稳定版本。') }}</p>

        <section v-if="updateStatus?.installation" class="installation-status" aria-labelledby="installation-status-title">
          <div class="installation-status-heading">
            <div>
              <span>签名在线更新</span>
              <strong id="installation-status-title">{{ installationStatusText }}</strong>
            </div>
            <el-tag :type="installationTagType" effect="light">{{ installationState?.targetTag || (updateStatus.installation.enabled ? '已启用' : '未启用') }}</el-tag>
          </div>
          <template v-if="installationState">
            <div class="install-summary">
              <div class="install-summary__main">
                <el-tag :type="installationTagType" effect="dark" size="small">{{ installationStatusText }}</el-tag>
                <span class="install-summary__text">{{ installSummaryText }}</span>
              </div>
              <el-button link type="primary" @click="openInstallDialog">{{ installSummaryAction }}</el-button>
            </div>
            <el-progress
              v-if="installationState.status !== 'succeeded' && !installationState.error"
              class="install-progress-bar"
              :percentage="installProgress"
              :stroke-width="8"
              :status="installationTagType === 'danger' ? 'exception' : undefined"
              :show-text="false"
            />
            <div v-if="installationState.error" class="install-summary__alert">
              <el-alert
                :title="installSummaryError"
                :type="installationState.rolledBack || installationState.status === 'failed' ? 'warning' : 'error'"
                :closable="false"
                show-icon
              />
            </div>
          </template>
          <p v-else class="installation-note">{{ updateStatus.installation.enabled ? '尚无安装任务。安装只接受刚检查到的最新签名稳定版本；可信局域网无维护令牌时可直接确认安装，令牌模式仍需维护令牌。' : '此环境只提供版本检查；需先按 Ubuntu 部署文档配置签名公钥和 systemd 更新平台。' }}</p>
        </section>
      </div>
    </section>

    <el-dialog
      v-model="installDialogVisible"
      :title="installDialogTitle"
      width="640px"
      top="6vh"
      class="install-dialog"
      :close-on-click-modal="installDialogClosable"
      :close-on-press-escape="installDialogClosable"
      :show-close="installDialogClosable"
      append-to-body
    >
      <div v-if="installationState" class="install-dialog__body">
        <div class="install-dialog__meta">
          <span>目标版本 <strong>{{ installationState.targetTag || installationState.target?.version || '—' }}</strong></span>
          <span v-if="installElapsedText">已用时 <strong>{{ installElapsedText }}</strong></span>
          <span v-if="installationState.finishedAt">结束于 <strong>{{ formatUpdateTime(installationState.finishedAt) }}</strong></span>
        </div>

        <div v-if="installationState.status === 'succeeded'" class="install-banner install-banner--success" role="status" aria-live="polite">
          <div class="install-banner__icon" aria-hidden="true">✓</div>
          <div class="install-banner__body">
            <strong>升级完成，系统已更新到 {{ installationState.target?.version || installationState.targetTag }}</strong>
            <span>总耗时 {{ installElapsedText || '—' }} · 全部 {{ INSTALL_STEPS.length }} 个步骤已完成并通过健康检查</span>
          </div>
        </div>

        <div
          v-else-if="updateStatus.installation.active || installationState.status === 'running' || installationState.status === 'queued'"
          class="install-progress-head"
        >
          <div class="install-progress-head__text">
            <b>{{ installationPhaseText(installationState.phase) }}</b>
            <span v-if="installElapsedText">已用时 {{ installElapsedText }}</span>
          </div>
          <strong class="install-progress-head__percent">{{ installProgress }}%</strong>
        </div>

        <el-progress
          v-if="installationState.status !== 'succeeded'"
          class="install-progress-bar"
          :percentage="installProgress"
          :stroke-width="10"
          :status="installationTagType === 'danger' ? 'exception' : (installationState.status === 'succeeded' ? 'success' : undefined)"
          :show-text="false"
        />

        <ol class="install-steps" aria-label="升级步骤">
          <li
            v-for="step in installStepsView"
            :key="step.phase"
            :class="['install-step', `install-step--${step.status}`, { 'install-step--active': updateStatus.installation.active }]"
          >
            <span class="install-step__marker" aria-hidden="true">
              <template v-if="step.status === 'done'">✓</template>
              <template v-else-if="step.status === 'failed'">!</template>
              <template v-else-if="step.status === 'current'">•</template>
            </span>
            <span class="install-step__label">{{ step.label }}</span>
            <span class="install-step__weight">{{ step.weight }}%</span>
          </li>
        </ol>

        <p v-if="updateStatus.installation.active" class="installation-note installation-note--live">
          升级期间服务会在“重启服务”步骤短暂离线，页面会自动重连并继续显示进度，请勿关闭本页。
        </p>

        <ErrorDoc v-if="installationState.error" :error="installationState.error" :type="installationState.rolledBack ? 'warning' : 'error'" />
        <ErrorDoc v-else-if="updateErrorDetail" :error="updateErrorDetail" type="warning" />
        <p v-if="installationState.rolledBack" class="installation-note">候选版本未通过验证，current 已切回原版本并重新通过健康检查，业务数据未自动覆盖。</p>
      </div>
      <p v-else class="installation-note">尚无安装任务记录。</p>

      <template #footer>
        <div class="install-dialog__footer">
          <span v-if="updateStatus.installation?.active" class="install-dialog__hint">升级进行中，完成后可关闭此窗口。</span>
          <el-button v-if="!updateStatus.installation?.active && !installationState?.error" type="primary" @click="installDialogVisible = false">完成</el-button>
          <el-button v-if="updateStatus.installation?.active" type="primary" disabled>升级进行中…</el-button>
          <el-button v-if="!updateStatus.installation?.active" @click="installDialogVisible = false">关闭</el-button>
        </div>
      </template>
    </el-dialog>

    <div v-loading="loading" class="status-table-wrap">
      <table class="status-table">
        <thead><tr><th>业务板块</th><th>API</th><th>数据目录</th><th>数据库</th><th>准备状态</th></tr></thead>
        <tbody>
          <tr v-for="module in health?.modules || []" :key="module.id">
            <td><span class="table-module-mark" :style="{ background: module.accent }"></span><strong>{{ module.name }}</strong></td>
            <td><span :class="['status-value', statusClass(module.apiReady)]">{{ statusText(module.apiReady, '已就绪', '异常', '无需 API') }}</span></td>
            <td><span :class="['status-value', statusClass(module.dataDirectoryReady)]">{{ statusText(module.dataDirectoryReady, '已创建', '未创建', '无需目录') }}</span></td>
            <td><span :class="['status-value', statusClass(module.databaseConnected)]" :title="module.databaseError || ''">{{ statusText(module.databaseConnected, '已连接', '连接失败', '无需数据库') }}</span></td>
            <td><span :class="['status-value', ['migrated', 'ready'].includes(module.stage) ? 'ready' : 'waiting']">{{ stageText(module.stage) }}</span></td>
          </tr>
        </tbody>
      </table>
    </div>

    <section class="persistence-panel" aria-labelledby="persistence-title">
      <div class="persistence-heading">
        <div>
          <span class="card-kicker">统一数据保护</span>
          <h2 id="persistence-title">全部备份，按模块恢复</h2>
          <p>一次下载电脑标签打印、外设价签打印、付款凭证打印和价格展牌四个模块的数据库；上传后只检查，不会立即覆盖数据。</p>
        </div>
        <el-button type="primary" :loading="backupLoading" @click="downloadBackup">下载全部数据库备份</el-button>
      </div>

      <el-alert
        title="统一备份可能包含已加密的 OCR 凭据及其配套密钥，属于敏感文件。格式、摘要和数据库检查只能发现损坏，不能证明文件来源；请仅使用从受信任服务器下载并保存在受控位置的备份。"
        type="warning"
        :closable="false"
        show-icon
      />

      <div class="restore-upload">
        <input ref="fileInput" class="visually-hidden" type="file" accept=".lsbackup,application/octet-stream" @change="selectBackupFile">
        <el-button @click="fileInput?.click()">选择 .lsbackup 文件</el-button>
        <span class="selected-backup">{{ selectedFile ? `${selectedFile.name}（${(selectedFile.size / 1024 / 1024).toFixed(2)} MB）` : '尚未选择文件' }}</span>
        <el-button type="primary" plain :disabled="!selectedFile" :loading="inspectLoading" @click="inspectBackup">上传并检查</el-button>
        <el-button v-if="selectedFile" text @click="resetFile">清除</el-button>
      </div>

      <div v-if="restoreSession" class="restore-inspection">
        <div class="inspection-meta">
          <div><span>备份编号</span><code>{{ restoreSession.backupId }}</code></div>
          <div><span>创建时间</span><b>{{ new Date(restoreSession.createdAt).toLocaleString('zh-CN', { hour12: false }) }}</b></div>
          <div><span>会话过期时间</span><b>{{ sessionExpiresText }}</b></div>
        </div>
        <div class="restore-table-wrap">
          <table class="restore-table">
            <thead><tr><th>模块</th><th>备份内容</th><th>校验状态</th><th>独立操作</th></tr></thead>
            <tbody>
              <tr v-for="module in restoreSession.modules" :key="module.id">
                <td><strong>{{ module.name }}</strong></td>
                <td>{{ formatCounts(module) }}</td>
                <td>
                  <span :class="['restore-state', module.status]">{{ restoreStatusText(module) }}</span>
                  <small v-if="module.error">{{ restoreErrorText(module.error) }}</small>
                </td>
                <td><el-button type="danger" plain :loading="module.status === 'restoring'" :disabled="['restoring', 'expired', 'incompatible', 'absent'].includes(module.status)" @click="restoreModule(module)">恢复此模块</el-button></td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="restore-note">没有“一键恢复全部”：四个模块相互独立，请核对统计后逐个恢复。v1 备份只包含前三个模块，价格展牌会明确显示为未包含；某个模块失败不会覆盖其他模块。</p>
      </div>
    </section>

    <section class="legacy-backup-panel" aria-labelledby="legacy-title">
      <div>
        <span class="card-kicker">兼容入口</span>
        <h2 id="legacy-title">现有导入导出功能继续保留</h2>
        <p>统一入口稳定验证期间，原页面功能不会取消，可继续用于单模块迁移或应急恢复。</p>
      </div>
      <div class="legacy-links">
        <a href="/#/computer-labels">电脑标签打印：Excel / SQLite <span>→</span></a>
        <a href="/#/price-labels">外设价签打印：JSON <span>→</span></a>
        <a href="/#/price-tags">价格展牌打印：展牌与服务 <span>→</span></a>
        <span>付款凭证打印：当前通过本页统一入口恢复</span>
      </div>
    </section>

    <section class="subsidy-panel" aria-labelledby="subsidy-title">
      <div class="subsidy-heading">
        <div>
          <span class="card-kicker">全局唯一规则</span>
          <h2 id="subsidy-title">国补规则</h2>
          <p>价格展牌打印共用这一套规则。补贴 = min(原价 × 比例, 封顶金额)，国补价 = 原价 − 补贴。修改后需在展牌页面执行一次重算，才会覆盖展牌上已有的国补价。</p>
        </div>
        <el-button type="primary" :loading="subsidySaving" @click="saveSubsidyConfig">保存国补规则</el-button>
      </div>

      <el-alert
        v-if="subsidyError"
        :title="subsidyError"
        type="error"
        :closable="false"
        show-icon
      />

      <div class="subsidy-switch">
        <div>
          <strong>启用国补</strong>
          <p>关闭后价格展牌不再自动计算国补价，国补价输入框变为不可编辑；已填的国补价会在展牌页面重算时清空，展牌只显示原价。</p>
        </div>
        <el-switch
          v-model="subsidyForm.enabled"
          active-text="开启"
          inactive-text="关闭"
          inline-prompt
        />
      </div>

      <div class="subsidy-grid" :class="{ 'subsidy-grid-off': !subsidyForm.enabled }">
        <div v-for="group in subsidyGroups" :key="group.key" class="subsidy-card">
          <h3>{{ group.title }}</h3>
          <p class="subsidy-scope">{{ group.scope }}</p>
          <label class="subsidy-field">
            <span>补贴比例</span>
            <el-input-number v-model="subsidyForm[group.key].rate" :min="0" :max="100" :precision="0" :step="1" :disabled="!subsidyForm.enabled" controls-position="right" />
            <em>%</em>
          </label>
          <label class="subsidy-field">
            <span>封顶金额</span>
            <el-input-number v-model="subsidyForm[group.key].cap" :min="0" :max="100000" :precision="0" :step="100" :disabled="!subsidyForm.enabled" controls-position="right" />
            <em>元</em>
          </label>
          <p class="subsidy-example">示例：5999 元 → 补贴 {{ subsidyExample(group.key, 5999) }} 元，国补价 {{ (5999 - subsidyExample(group.key, 5999)).toFixed(2) }} 元</p>
        </div>
      </div>
    </section>
  </section>
</template>

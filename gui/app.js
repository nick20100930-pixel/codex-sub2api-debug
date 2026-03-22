'use strict'

const storageKey = 'sub2api-cleaner-gui-config-v1'

const elements = {
  baseUrl: document.getElementById('baseUrl'),
  email: document.getElementById('email'),
  password: document.getElementById('password'),
  pageSize: document.getElementById('pageSize'),
  confirmDelete: document.getElementById('confirm-delete'),
  scanButton: document.getElementById('scan-button'),
  deleteButton: document.getElementById('delete-button'),
  copyJson: document.getElementById('copy-json'),
  statusPill: document.getElementById('status-pill'),
  messageBox: document.getElementById('message-box'),
  resultsBody: document.getElementById('results-body'),
  rawJson: document.getElementById('raw-json'),
  metricTotal: document.getElementById('metric-total'),
  metricCandidates: document.getElementById('metric-candidates'),
  metricDeleted: document.getElementById('metric-deleted'),
  summaryMode: document.getElementById('summary-mode'),
  summaryTime: document.getElementById('summary-time'),
  summaryBackup: document.getElementById('summary-backup')
}

let lastResult = null

function loadSavedConfig() {
  try {
    const raw = localStorage.getItem(storageKey)
    if (!raw) return
    const saved = JSON.parse(raw)
    if (typeof saved.baseUrl === 'string') elements.baseUrl.value = saved.baseUrl
    if (typeof saved.email === 'string') elements.email.value = saved.email
    if (typeof saved.pageSize === 'number' && Number.isFinite(saved.pageSize)) {
      elements.pageSize.value = String(saved.pageSize)
    }
  } catch (error) {
    console.error('Failed to load saved GUI config', error)
  }
}

function saveConfig() {
  const payload = {
    baseUrl: elements.baseUrl.value.trim(),
    email: elements.email.value.trim(),
    pageSize: Number(elements.pageSize.value || 100)
  }
  localStorage.setItem(storageKey, JSON.stringify(payload))
}

function getPayload() {
  return {
    baseUrl: elements.baseUrl.value.trim(),
    email: elements.email.value.trim(),
    password: elements.password.value,
    pageSize: Number(elements.pageSize.value || 100)
  }
}

function setBusy(isBusy) {
  elements.scanButton.disabled = isBusy
  elements.deleteButton.disabled = isBusy
  elements.copyJson.disabled = isBusy || !lastResult
}

function setStatus(text, kind) {
  elements.statusPill.textContent = text
  elements.statusPill.className = `status-pill ${kind}`
}

function setMessage(text, kind = 'muted') {
  elements.messageBox.textContent = text
  elements.messageBox.className = `message-box ${kind}`
}

function renderRows(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    elements.resultsBody.innerHTML = `
      <tr class="empty-row">
        <td colspan="7">暂无候选账号</td>
      </tr>
    `
    return
  }

  elements.resultsBody.innerHTML = candidates.map((item) => `
    <tr>
      <td>${escapeHtml(String(item.id ?? '-'))}</td>
      <td>${escapeHtml(item.name ?? '-')}</td>
      <td>${escapeHtml(item.status ?? '-')}</td>
      <td>${escapeHtml(String(item.schedulable))}</td>
      <td>${escapeHtml(String(item.codex_7d_used_percent ?? '-'))}</td>
      <td>${escapeHtml(item.codex_7d_reset_at ?? '-')}</td>
      <td>${escapeHtml(item.result ?? '-')}</td>
    </tr>
  `).join('')
}

function updateSummary(result) {
  const deletedCount = Array.isArray(result?.deleted) ? result.deleted.length : 0
  elements.metricTotal.textContent = String(result?.total_accounts ?? '-')
  elements.metricCandidates.textContent = String(result?.candidates_count ?? '-')
  elements.metricDeleted.textContent = String(deletedCount || 0)
  elements.summaryMode.textContent = result?.mode ?? '-'
  elements.summaryTime.textContent = result?.scanned_at ? formatTime(result.scanned_at) : '-'
  elements.summaryBackup.textContent = result?.backup_path ?? '-'
}

function renderResult(result) {
  lastResult = result
  elements.copyJson.disabled = false
  elements.rawJson.textContent = JSON.stringify(result, null, 2)
  updateSummary(result)
  renderRows(result.candidates)
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function formatTime(value) {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).format(new Date(value))
  } catch {
    return value
  }
}

async function runAction(action) {
  const payload = getPayload()
  if (!payload.baseUrl || !payload.email || !payload.password) {
    setMessage('请先填完整的 Sub2API 地址、邮箱和密码。', 'error')
    return
  }

  if (action === 'delete' && !elements.confirmDelete.checked) {
    setMessage('删除前请先勾选确认。', 'error')
    return
  }

  saveConfig()
  setBusy(true)
  setStatus('Working', 'loading')
  setMessage(action === 'scan' ? '正在扫描候选账号…' : '正在备份并删除候选账号…')

  try {
    const response = await fetch(action === 'scan' ? '/api/scan' : '/api/delete', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        ...payload,
        confirm: action === 'delete'
      })
    })

    const result = await response.json()
    if (!response.ok) {
      throw new Error(result.error || '请求失败')
    }

    renderResult(result)

    if (action === 'scan') {
      setMessage(`扫描完成：共检查 ${result.total_accounts} 个账号，命中 ${result.candidates_count} 个候选。`, 'success')
      setStatus('Scanned', 'success')
    } else {
      setMessage(
        `删除完成：删除 ${result.deleted.length} 个，失败 ${result.failed.length} 个，跳过 ${result.skipped.length} 个。${result.backup_path ? ` 备份：${result.backup_path}` : ''}`,
        result.failed.length > 0 ? 'error' : 'success'
      )
      setStatus(result.failed.length > 0 ? 'Partial' : 'Deleted', result.failed.length > 0 ? 'error' : 'success')
    }
  } catch (error) {
    console.error(error)
    setMessage(error instanceof Error ? error.message : String(error), 'error')
    setStatus('Error', 'error')
  } finally {
    setBusy(false)
  }
}

async function copyJson() {
  if (!lastResult) return
  try {
    await navigator.clipboard.writeText(JSON.stringify(lastResult, null, 2))
    setMessage('JSON 已复制到剪贴板。', 'success')
  } catch (error) {
    console.error(error)
    setMessage('复制失败。', 'error')
  }
}

elements.scanButton.addEventListener('click', () => runAction('scan'))
elements.deleteButton.addEventListener('click', () => runAction('delete'))
elements.copyJson.addEventListener('click', copyJson)

loadSavedConfig()
setBusy(false)
setStatus('Idle', 'idle')
updateSummary(null)
renderRows([])
elements.rawJson.textContent = '{}'
elements.copyJson.disabled = true

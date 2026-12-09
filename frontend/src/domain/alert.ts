import { listRows, saveRows } from '@/data/local-store'
import type { EntryRow } from '@/data/types'
import { AIR_INDICATORS, AIR_INDICATOR_KEYS, type AirIndicatorKey } from './air'

export const MODULE = 'alert'
export const ENTITY = '超标报警'
export const NAME = '超标报警'
export const OPERATION_TERM = "发出报警"
export const FIELDS = ["监测项目", "超标倍数", "通知对象", "登记编号", "负责人", "生效版本", "附注"]
export const REQUIRED_FIELDS = ["监测项目", "超标倍数", "通知对象"]
export const STATUS_ORDER = ["草稿", "待确认", "已确认", "已撤回"]
export const ACTION_RULES: Record<string, string> = {"发出报警": "已确认", "提交确认": "待确认", "撤回记录": "已撤回"}

export function validate(values: Record<string, string>): string[] {
  return REQUIRED_FIELDS.filter((field) => !values[field]?.trim())
}

export function actionTarget(action: string): string | undefined {
  return ACTION_RULES[action]
}

export function domainSnapshot(rows: EntryRow[]) {
  return {
    module: MODULE,
    entity: ENTITY,
    artifact: `${ENTITY}状态记录`,
    count: rows.length,
    abnormal: rows.filter((row) => row.abnormal).length,
    byStatus: Object.fromEntries(
      STATUS_ORDER.map((status) => [status, rows.filter((row) => row.status === status).length]),
    ),
  }
}

// === 跨模块业务逻辑 ===

/** 按通知对象汇总报警（转换者：alert→按对象聚合） */
export function alertSummaryByTarget(): Record<string, number> {
  const recs = listRows('alert')
  const summary: Record<string, number> = {}
  for (const r of recs) {
    const target = String(r['通知对象'] || '未指定')
    summary[target] = (summary[target] || 0) + 1
  }
  return summary
}

/** 按监测项目分类报警（转换者：alert→按项目聚合） */
export function alertSummaryByProject(): Record<string, number> {
  const recs = listRows('alert')
  const summary: Record<string, number> = {}
  for (const r of recs) {
    const project = String(r['监测项目'] || '未知')
    summary[project] = (summary[project] || 0) + 1
  }
  return summary
}

/** 交班待办与报警的关联匹配：报警#4 不能误中 报警#40 */
function linkedToAlert(id: number | string): (row: EntryRow) => boolean {
  const pattern = new RegExp(`报警#${id}(?!\\d)`)
  return (row) => pattern.test(String(row['附注'] || ''))
}

/** 确认报警后生成班次交班待办（写入者：alert→handover） */
export function createHandoverOnAlertConfirm(alertRow: EntryRow): EntryRow | null {
  // 以存储里的最新报警为准：动作刚落盘时调用方手里的可能还是旧状态
  const stored = listRows('alert').find((r) => Number(r.id) === Number(alertRow.id))
  const confirmed = [stored, alertRow].some((r) => r && r.status === '已确认')
  if (!confirmed) return null
  const current = stored ?? alertRow
  const handoverRows = listRows('handover')
  // 同一起报警只形成一笔交班待办：已存在就按最新处置进度更新，不再生成新待办
  const linked = linkedToAlert(current.id)
  const existingIndex = handoverRows.findIndex((r) => linked(r) && r.status !== '已撤回')
  if (existingIndex >= 0) {
    const existing = handoverRows[existingIndex]
    if (!isGasAlert(current)) return existing
    const updated: EntryRow = {
      ...existing,
      待办事项: gasAlertTodoText(current),
      pending: !isGasAlertResolved(current),
    }
    const next = [...handoverRows]
    next[existingIndex] = updated
    saveRows('handover', next)
    return updated
  }
  const id = Math.max(0, ...handoverRows.map((r) => Number(r.id) || 0)) + 1
  const gas = isGasAlert(current)
  const resolved = gas && isGasAlertResolved(current)
  const todo: EntryRow = {
    id,
    status: '草稿',
    pending: !resolved,
    abnormal: true,
    交班人员: String(current['负责人'] || '当前班次'),
    接班人员: '下一班次',
    待办事项: gas
      ? gasAlertTodoText(current)
      : `超标报警待处理：${current['监测项目']} - ${current['超标倍数']}`,
    登记编号: `HAND-${String(id).padStart(4, '0')}`,
    负责人: String(current['通知对象'] || '值班员'),
    生效版本: `v1.${id}`,
    附注: `关联报警#${current.id}`,
  }
  saveRows('handover', [...handoverRows, todo])
  return todo
}

/** 获取报警关联的审核记录（消费者：alert→audit） */
export function getAuditForAlert(alertRow: EntryRow): EntryRow[] {
  return listRows('audit').filter((r) =>
    String(r['附注'] || '').includes(`报警#${alertRow.id}`)
  )
}

/** 报警等级分类（转换者：报警严重度分类） */
export function alertSeverityDistribution() {
  const recs = listRows('alert')
  const result = { critical: 0, warning: 0, info: 0 }
  for (const r of recs) {
    const factor = String(r['超标倍数'] || '')
    if (factor.includes('毒性') || factor.includes('严重')) result.critical++
    else if (r.abnormal) result.warning++
    else result.info++
  }
  return result
}

// === 气体报警按实际超标指标逐项处置 ===

const GAS_ALERT_PREFIX = '气体-'

// 每个指标已履行的处置结果回写到报警的对应字段上
const AIR_DISPOSAL_FIELDS: Record<AirIndicatorKey, string> = {
  so2: '二氧化硫处置',
  nox: '氮氧化物处置',
}

/** 是否为气体分析触发的报警 */
export function isGasAlert(row: EntryRow): boolean {
  return String(row['监测项目'] || '').startsWith(GAS_ALERT_PREFIX)
}

/** 该气体报警实际超标的指标（优先读登记时落盘的指标清单，兼容从超标文本解析） */
export function exceededIndicatorsOfAlert(alertRow: EntryRow): AirIndicatorKey[] {
  const stored = String(alertRow['超标指标'] || '').trim()
  const factor = String(alertRow['超标倍数'] || '')
  return AIR_INDICATOR_KEYS.filter((key) => {
    const meta = AIR_INDICATORS[key]
    return stored ? stored.includes(meta.label) : factor.includes(`${meta.tag}超标`)
  })
}

export type AirIndicatorDisposal = {
  key: AirIndicatorKey
  label: string
  exceeded: boolean
  recovered: boolean
  note: string
}

/** 气体报警逐项处置状态：哪些指标已实际履行、哪个确认事项仍可办理 */
export function airDisposalState(alertRow: EntryRow): AirIndicatorDisposal[] {
  const exceeded = exceededIndicatorsOfAlert(alertRow)
  return AIR_INDICATOR_KEYS.map((key) => {
    const note = String(alertRow[AIR_DISPOSAL_FIELDS[key]] || '').trim()
    return {
      key,
      label: AIR_INDICATORS[key].label,
      exceeded: exceeded.includes(key),
      recovered: note !== '',
      note,
    }
  })
}

/** 整起气体异常是否结束：所有实际超标的指标都已登记恢复 */
export function isGasAlertResolved(alertRow: EntryRow): boolean {
  const items = airDisposalState(alertRow).filter((item) => item.exceeded)
  return items.length > 0 && items.every((item) => item.recovered)
}

/** 气体报警的交班待办文案：已恢复的指标与仍待处理的指标分开写 */
function gasAlertTodoText(alertRow: EntryRow): string {
  const project = String(alertRow['监测项目'] || '')
  const factor = String(alertRow['超标倍数'] || '')
  const items = airDisposalState(alertRow).filter((item) => item.exceeded)
  const remaining = items.filter((item) => !item.recovered)
  if (remaining.length === 0) {
    return `超标报警已办结：${project} - ${items.map((item) => item.label).join('、')}均已恢复（原始超标：${factor}）`
  }
  const done = items.filter((item) => item.recovered)
  const doneText = done.length > 0 ? `，已恢复：${done.map((item) => item.label).join('、')}` : ''
  return `超标报警待处理：${project} - 仍待处理：${remaining.map((item) => item.label).join('、')}${doneText}（原始超标：${factor}）`
}

/** 把气体报警的处置进度同步到关联的交班待办（不新增处置单，只更新原有待办） */
export function syncHandoverTodosForAlert(alertRow: EntryRow): number {
  const linked = linkedToAlert(alertRow.id)
  const rows = listRows('handover')
  const resolved = isGasAlertResolved(alertRow)
  let changed = 0
  const next = rows.map((row) => {
    if (!linked(row) || row.status === '已撤回') return row
    changed += 1
    return { ...row, 待办事项: gasAlertTodoText(alertRow), pending: !resolved }
  })
  if (changed > 0) saveRows('handover', next)
  return changed
}

export type AirDisposalResult = {
  ok: boolean
  message: string
  already?: boolean
  resolved?: boolean
}

/**
 * 登记气体报警单个超标指标的处置结果。
 * 处理结果回写到报警详情，关联交班待办随之更新；
 * 同一指标重复提交只确认一次，不会再生成一份处置单；
 * 未超标的指标不能登记恢复，避免被误判为已恢复。
 */
export function registerAirIndicatorDisposal(
  alertId: number,
  indicator: AirIndicatorKey,
  result: string,
  team: string,
): AirDisposalResult {
  const meta = AIR_INDICATORS[indicator]
  if (!meta) {
    return { ok: false, message: `没有登记名为 ${indicator} 的气体指标` }
  }
  const rows = listRows('alert')
  const index = rows.findIndex((row) => Number(row.id) === Number(alertId))
  if (index < 0) {
    return { ok: false, message: `没有找到编号为 ${alertId} 的超标报警` }
  }
  const alert = rows[index]
  if (!isGasAlert(alert)) {
    return { ok: false, message: '该报警不是气体分析报警，不能按指标登记处置' }
  }
  if (!exceededIndicatorsOfAlert(alert).includes(indicator)) {
    return { ok: false, message: `${meta.label}未超标，不能按恢复登记` }
  }
  const field = AIR_DISPOSAL_FIELDS[indicator]
  if (String(alert[field] || '').trim() !== '') {
    return { ok: false, already: true, message: `${meta.label}已登记恢复，重复提交不再生成处置单` }
  }
  const resultText = result.trim()
  if (!resultText) {
    return { ok: false, message: '请填写处置结果' }
  }
  const teamText = team.trim() || '检修班组'
  const note = `${resultText}（${teamText}）`
  const updated: EntryRow = {
    ...alert,
    [field]: note,
    附注: [String(alert['附注'] || ''), `${meta.label}处置：${note}`].filter(Boolean).join('；'),
  }
  const resolved = isGasAlertResolved(updated)
  if (resolved) {
    updated.pending = false
    updated['附注'] = `${updated['附注']}；全部指标已恢复，气体异常办结`
  }
  const next = [...rows]
  next[index] = updated
  saveRows('alert', next)
  syncHandoverTodosForAlert(updated)
  return {
    ok: true,
    resolved,
    message: resolved
      ? `${meta.label}处置已登记，全部指标恢复，气体异常办结`
      : `${meta.label}处置已登记：${note}`,
  }
}
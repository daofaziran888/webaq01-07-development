/**
 * 气体报警按实际超标指标逐项处置的关键链路断言
 * - 样例一：只有二氧化硫超标
 * - 样例二：二氧化硫、氮氧化物同时超标（AIR-00001 场景）
 * 覆盖：部分恢复 → 交班待办更新 → 完成剩余指标 → 异常办结；
 * 重复提交只确认一次；未超标指标不能被误判为恢复；来源登记号可回查。
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { saveRows, listRows } from '@/data/local-store'
import { SEED_ROWS } from '@/data/seed'
import type { EntryRow } from '@/data/types'
import { checkAirAndAlert } from '@/domain/air'
import {
  airDisposalState,
  createHandoverOnAlertConfirm,
  exceededIndicatorsOfAlert,
  isGasAlert,
  isGasAlertResolved,
  registerAirIndicatorDisposal,
} from '@/domain/alert'

function resetAllData() {
  for (const [key, rows] of Object.entries(SEED_ROWS)) {
    saveRows(key, rows.map((r) => ({ ...r })))
  }
}

function makeAirRow(id: number, so2: string, nox: string, reg: string): EntryRow {
  return {
    id,
    status: '待确认',
    pending: true,
    abnormal: false,
    监测点位: `排气筒${id}`,
    二氧化硫: so2,
    氮氧化物: nox,
    登记编号: reg,
    负责人: '分析员',
    生效版本: 'v1',
    附注: '',
  }
}

/** 模拟「发出报警」：状态置为已确认后生成交班待办 */
function issueAlertAndHandover(alert: EntryRow): EntryRow {
  const rows = listRows('alert').map((r) =>
    Number(r.id) === Number(alert.id) ? { ...r, status: '已确认', pending: false } : r,
  )
  saveRows('alert', rows)
  const confirmed = rows.find((r) => Number(r.id) === Number(alert.id))!
  const todo = createHandoverOnAlertConfirm(confirmed)
  expect(todo).not.toBeNull()
  return confirmed
}

function freshAlert(alertId: number): EntryRow {
  return listRows('alert').find((r) => Number(r.id) === Number(alertId))!
}

function handoversFor(alertId: number): EntryRow[] {
  return listRows('handover').filter((r) => String(r['附注'] || '').includes(`报警#${alertId}`))
}

// ============================================================
// 样例一：只有二氧化硫超标
// ============================================================
describe('气体报警逐项处置：仅二氧化硫超标', () => {
  beforeEach(() => resetAllData())

  it('报警只登记二氧化硫为实际超标指标', () => {
    const airRow = makeAirRow(900, '0.6', '0.1', 'AIR-900')
    saveRows('air', [...listRows('air'), airRow])
    const alert = checkAirAndAlert(airRow)
    expect(alert).not.toBeNull()
    if (!alert) return
    expect(isGasAlert(alert)).toBe(true)
    expect(exceededIndicatorsOfAlert(alert)).toEqual(['so2'])
    expect(String(alert['超标指标'])).toContain('二氧化硫')
    expect(String(alert['超标指标'])).not.toContain('氮氧化物')
  })

  it('未超标的氮氧化物不能登记恢复', () => {
    const airRow = makeAirRow(901, '0.6', '0.1', 'AIR-901')
    saveRows('air', [...listRows('air'), airRow])
    const alert = checkAirAndAlert(airRow)!
    const result = registerAirIndicatorDisposal(Number(alert.id), 'nox', '复测合格', '检修组')
    expect(result.ok).toBe(false)
    // 氮氧化物不能被误判为恢复
    const state = airDisposalState(freshAlert(Number(alert.id)))
    expect(state.find((s) => s.key === 'nox')?.recovered).toBe(false)
    expect(isGasAlertResolved(freshAlert(Number(alert.id)))).toBe(false)
  })

  it('二氧化硫处置登记后异常办结，交班待办随之更新', () => {
    const airRow = makeAirRow(902, '0.6', '0.1', 'AIR-902')
    saveRows('air', [...listRows('air'), airRow])
    const alert = checkAirAndAlert(airRow)!
    issueAlertAndHandover(alert)

    const before = handoversFor(Number(alert.id))
    expect(before.length).toBe(1)
    expect(before[0].pending).toBe(true)
    expect(String(before[0]['待办事项'])).toContain('二氧化硫')

    const result = registerAirIndicatorDisposal(Number(alert.id), 'so2', '更换脱硫剂，复测0.3', '脱硫班组')
    expect(result.ok).toBe(true)
    expect(result.resolved).toBe(true)

    // 处理结果回写到气体报警详情
    const updated = freshAlert(Number(alert.id))
    expect(String(updated['二氧化硫处置'])).toContain('更换脱硫剂')
    expect(String(updated['二氧化硫处置'])).toContain('脱硫班组')
    expect(String(updated['附注'])).toContain('二氧化硫处置')
    expect(updated.pending).toBe(false)
    expect(isGasAlertResolved(updated)).toBe(true)

    // 交班待办随之更新为已办结
    const after = handoversFor(Number(alert.id))
    expect(after.length).toBe(1)
    expect(after[0].pending).toBe(false)
    expect(String(after[0]['待办事项'])).toContain('已办结')
  })
})

// ============================================================
// 样例二：两项指标同时超标（AIR-00001 场景）
// ============================================================
describe('气体报警逐项处置：两项均超标', () => {
  beforeEach(() => resetAllData())

  function setupBothExceeded(): EntryRow {
    const airRow = makeAirRow(1001, '0.6', '0.3', 'AIR-00001')
    saveRows('air', [...listRows('air'), airRow])
    const alert = checkAirAndAlert(airRow)!
    issueAlertAndHandover(alert)
    return alert
  }

  it('报警同时登记两项实际超标指标，并保留来源登记号', () => {
    const alert = setupBothExceeded()
    expect(exceededIndicatorsOfAlert(alert)).toEqual(['so2', 'nox'])
    expect(String(alert['附注'])).toContain('AIR-00001')
    const todo = handoversFor(Number(alert.id))
    expect(todo.length).toBe(1)
    expect(todo[0].pending).toBe(true)
    expect(String(todo[0]['待办事项'])).toContain('二氧化硫')
    expect(String(todo[0]['待办事项'])).toContain('氮氧化物')
  })

  it('部分恢复后：报警可查已履行指标与待办事项，交班仍挂未结清处置', () => {
    const alert = setupBothExceeded()
    const result = registerAirIndicatorDisposal(Number(alert.id), 'so2', '更换脱硫剂，复测0.32', '脱硫班组')
    expect(result.ok).toBe(true)
    expect(result.resolved).toBe(false)

    // 重开原报警：二氧化硫已履行，氮氧化物仍可办理
    const reopened = freshAlert(Number(alert.id))
    const state = airDisposalState(reopened)
    expect(state.find((s) => s.key === 'so2')?.recovered).toBe(true)
    expect(state.find((s) => s.key === 'nox')?.recovered).toBe(false)
    // 另一个指标不能被误判为恢复
    expect(String(reopened['氮氧化物处置'] || '')).toBe('')
    expect(isGasAlertResolved(reopened)).toBe(false)

    // 班次交班：仍是一笔没有结清的组合处置，且只此一笔
    const todos = handoversFor(Number(alert.id))
    expect(todos.length).toBe(1)
    expect(todos[0].pending).toBe(true)
    expect(String(todos[0]['待办事项'])).toContain('仍待处理：氮氧化物')
    expect(String(todos[0]['待办事项'])).toContain('已恢复：二氧化硫')
  })

  it('同一项恢复申请重复提交只确认一次，不再生成处置单', () => {
    const alert = setupBothExceeded()
    const first = registerAirIndicatorDisposal(Number(alert.id), 'so2', '更换脱硫剂', '脱硫班组')
    expect(first.ok).toBe(true)
    const handoverCount = handoversFor(Number(alert.id)).length
    const noteAfterFirst = String(freshAlert(Number(alert.id))['附注'])

    const second = registerAirIndicatorDisposal(Number(alert.id), 'so2', '更换脱硫剂', '脱硫班组')
    expect(second.ok).toBe(false)
    expect(second.already).toBe(true)
    // 不再生成一份处置单，报警详情也不重复登记
    expect(handoversFor(Number(alert.id)).length).toBe(handoverCount)
    expect(String(freshAlert(Number(alert.id))['附注'])).toBe(noteAfterFirst)
  })

  it('完成剩余指标后整起异常办结，来源登记号与通知记录仍可回查', () => {
    const alert = setupBothExceeded()
    registerAirIndicatorDisposal(Number(alert.id), 'so2', '更换脱硫剂，复测0.32', '脱硫班组')
    const final = registerAirIndicatorDisposal(Number(alert.id), 'nox', '检修喷氨系统，复测0.18', '脱硝班组')
    expect(final.ok).toBe(true)
    expect(final.resolved).toBe(true)

    const updated = freshAlert(Number(alert.id))
    expect(isGasAlertResolved(updated)).toBe(true)
    expect(updated.pending).toBe(false)
    expect(String(updated['附注'])).toContain('氮氧化物处置')
    expect(String(updated['附注'])).toContain('气体异常办结')

    // 交班待办全部结清
    const todos = handoversFor(Number(alert.id))
    expect(todos.length).toBe(1)
    expect(todos[0].pending).toBe(false)
    expect(String(todos[0]['待办事项'])).toContain('已办结')

    // 原气体分析登记号及通知记录仍需回查
    expect(String(updated['附注'])).toContain('AIR-00001')
    expect(String(updated['通知对象'])).toBe('分析员')
    const airRow = listRows('air').find((r) => String(r['登记编号']) === 'AIR-00001')
    expect(airRow).toBeDefined()
  })

  it('非气体报警不能按指标登记处置', () => {
    const waterAlert: EntryRow = {
      id: 810,
      status: '已确认',
      pending: false,
      abnormal: true,
      监测项目: '水质-测试点位',
      超标倍数: '溶解氧偏低',
      通知对象: '值班员',
      登记编号: 'ALRT-0810',
      负责人: '监控员',
      生效版本: 'v1',
      附注: '',
    }
    saveRows('alert', [...listRows('alert'), waterAlert])
    const result = registerAirIndicatorDisposal(810, 'so2', '测试', '测试组')
    expect(result.ok).toBe(false)
  })
})

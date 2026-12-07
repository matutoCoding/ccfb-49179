/**
 * 方案编辑操作与导出：挪柜、盲板调整、功率调整、开孔率分区调整、JSON/CSV 导出。
 * 所有操作返回新 Scenario（不可变更新），方便 A/B 对比与撤销。
 */
import type { RackSpec, Scenario, SimResult } from '../types';
import { ALARM_THRESHOLD_C } from '../types';
import { airflowFromPower, clamp, uid } from './constants';

export function moveRack(
  scenario: Scenario,
  rackId: string,
  x: number,
  y: number,
): Scenario {
  return {
    ...scenario,
    racks: scenario.racks.map((r) =>
      r.id === rackId
        ? { ...r, x: clamp(x, 0.5, scenario.room.length - 0.5), y: clamp(y, 0.5, scenario.room.width - 0.5) }
        : r,
    ),
    updatedAt: Date.now(),
  };
}

export function updateRack(
  scenario: Scenario,
  rackId: string,
  patch: Partial<RackSpec>,
): Scenario {
  return {
    ...scenario,
    racks: scenario.racks.map((r) => {
      if (r.id !== rackId) return r;
      const next = { ...r, ...patch };
      if (patch.powerKw !== undefined && r.airflowM3h !== null) {
        // 保持目标温升不变时风量随功率联动（用户手动改风量后不再联动）
      }
      return next;
    }),
    updatedAt: Date.now(),
  };
}

/** 整柜批量调功率，风量按原目标温升自动匹配 */
export function scaleRackPower(
  scenario: Scenario,
  rackId: string,
  powerKw: number,
): Scenario {
  return {
    ...scenario,
    racks: scenario.racks.map((r) => {
      if (r.id !== rackId) return r;
      return {
        ...r,
        powerKw: Math.max(0, round1(powerKw)),
        airflowM3h: Math.round(airflowFromPower(powerKw, r.targetDeltaT)),
      };
    }),
    updatedAt: Date.now(),
  };
}

/** 加盲板：提升盲板覆盖率，减少旁通混风 */
export function setBlanking(
  scenario: Scenario,
  rackId: string,
  fraction: number,
): Scenario {
  return updateRack(scenario, rackId, {
    blankingFraction: clamp(fraction, 0, 1),
  });
}

/** 全机房统一盲板整改 */
export function applyBlankingToAll(scenario: Scenario, fraction: number): Scenario {
  return {
    ...scenario,
    racks: scenario.racks.map((r) => ({ ...r, blankingFraction: clamp(fraction, 0, 1) })),
    updatedAt: Date.now(),
  };
}

/** 调整某开孔率分区 */
export function setZoneOpenRatio(
  scenario: Scenario,
  zoneId: string,
  ratio: number,
): Scenario {
  return {
    ...scenario,
    ventZones: scenario.ventZones.map((z) =>
      z.id === zoneId ? { ...z, openRatio: clamp(ratio, 0.05, 0.95) } : z,
    ),
    updatedAt: Date.now(),
  };
}

/** 把超温柜迁移到指定冷通道空位（简化：与冷量富余区域的低负载柜交换位置） */
export function swapRacks(
  scenario: Scenario,
  rackIdA: string,
  rackIdB: string,
): Scenario {
  const a = scenario.racks.find((r) => r.id === rackIdA);
  const b = scenario.racks.find((r) => r.id === rackIdB);
  if (!a || !b) return scenario;
  return {
    ...scenario,
    racks: scenario.racks.map((r) => {
      if (r.id === rackIdA) return { ...r, x: b.x, y: b.y };
      if (r.id === rackIdB) return { ...r, x: a.x, y: a.y };
      return r;
    }),
    updatedAt: Date.now(),
  };
}

/** 导出完整方案 JSON */
export function exportScenarioJson(scenario: Scenario): string {
  return JSON.stringify(
    {
      format: 'dc-flowsim/scenario@1',
      exportedAt: new Date().toISOString(),
      scenario,
    },
    null,
    2,
  );
}

/** 导入方案 JSON（做基本结构校验） */
export function importScenarioJson(text: string): Scenario {
  const parsed = JSON.parse(text) as { format?: string; scenario?: Scenario };
  const s = parsed.scenario ?? (parsed as unknown as Scenario);
  if (!s.room || !Array.isArray(s.racks) || !Array.isArray(s.cracs)) {
    throw new Error('文件格式不正确：缺少 room/racks/cracs 字段');
  }
  return {
    ...s,
    id: uid('scn'),
    updatedAt: Date.now(),
    createdAt: s.createdAt ?? Date.now(),
  };
}

/** 导出热分析结果 CSV（每柜一行） */
export function exportResultCsv(scenario: Scenario, result: SimResult): string {
  const header = [
    '机柜', '功率kW', '风量m3h', '平均进风℃', '最高进风℃',
    '排风℃', '温升℃', '再循环比例', '超温U位数', '状态',
  ];
  const byId = new Map(result.rackThermals.map((r) => [r.rackId, r]));
  const lines = scenario.racks.map((rack) => {
    const t = byId.get(rack.id);
    const status = !t ? '无数据'
      : t.maxInletTemp >= ALARM_THRESHOLD_C ? '报警'
      : t.alarmCount > 0 ? '警告' : '正常';
    return [
      rack.name,
      rack.powerKw,
      rack.airflowM3h ?? 0,
      t?.avgInletTemp ?? '',
      t?.maxInletTemp ?? '',
      t?.exhaustTemp ?? '',
      t?.deltaT ?? '',
      t?.recircFraction ?? '',
      t?.alarmCount ?? 0,
      status,
    ].join(',');
  });
  return [header.join(','), ...lines].join('\n');
}

/** 导出每 U 位温度明细 CSV */
export function exportUTempCsv(_scenario: Scenario, result: SimResult): string {
  const header = ['机柜', 'U位', '进风温度℃', '排风温度℃', '是否超温'];
  const lines: string[] = [header.join(',')];
  for (const rt of result.rackThermals) {
    for (const u of rt.uThermals) {
      lines.push([
        rt.name, u.u, u.inletTemp, u.exhaustTemp, u.alarm ? '是' : '否',
      ].join(','));
    }
  }
  return lines.join('\n');
}

export function downloadText(filename: string, content: string, mime = 'application/json'): void {
  const blob = new Blob([content], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

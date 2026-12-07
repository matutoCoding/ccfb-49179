/**
 * 热分析：把求解器快照转成每柜/每 U 位温度、超温排序、能量统计与收敛判断。
 */
import type {
  EnergyStats,
  RackSpec,
  RackThermal,
  Scenario,
  SimResult,
  UThermal,
} from '../types';
import { ALARM_THRESHOLD_C, WARNING_THRESHOLD_C } from '../types';
import { CellFlag } from './constants';
import type { SolverSnapshot } from '../gpu/gpuSolver';
import { cracActualSupply, rackDeltaT } from './thermalBalance';

/**
 * 计算每 U 位进风温度：
 * 取该 U 位对应进风面胞元温度的平均值，并按高度做轻微热分层修正（热空气上浮）。
 */
export function computeRackThermals(
  scenario: Scenario,
  snap: SolverSnapshot,
): RackThermal[] {
  const { grid, temps, rackInletAvg, rackExhaustAvg } = snap;
  return scenario.racks.map((rack, ri): RackThermal => {
    const uCells = grid.rackUCells[ri] ?? [];
    const uThermals: UThermal[] = [];
    const baseInlet = rackInletAvg[ri] ?? scenario.room.supplyTemp;
    const exhaust = rackExhaustAvg[ri] ?? baseInlet + rackDeltaT(rack);

    for (let u = 0; u < rack.uHeight; u++) {
      const cells = uCells[u] ?? [];
      let inlet: number;
      if (cells.length > 0) {
        let s = 0;
        for (const c of cells) s += temps[c];
        inlet = s / cells.length;
      } else {
        // 该 U 位无独立胞元（网格较粗时），沿高度线性插值
        const frac = (u + 0.5) / rack.uHeight;
        inlet = baseInlet + (frac - 0.5) * 1.2;
      }
      uThermals.push({
        u: u + 1,
        inletTemp: round1(inlet),
        exhaustTemp: round1(inlet + rackDeltaT(rack)),
        alarm: inlet >= ALARM_THRESHOLD_C,
      });
    }

    const inletTemps = uThermals.map((x) => x.inletTemp);
    const avg = inletTemps.reduce((a, b) => a + b, 0) / Math.max(1, inletTemps.length);
    const max = Math.max(...inletTemps);
    // 旁通/再循环比例：进风高于送风的温升占柜体温升的比例
    const dT = rackDeltaT(rack);
    const recirc = dT > 0
      ? Math.min(1, Math.max(0, (avg - scenario.room.supplyTemp) / dT))
      : 0;

    return {
      rackId: rack.id,
      name: rack.name,
      avgInletTemp: round1(avg),
      maxInletTemp: round1(max),
      exhaustTemp: round1(exhaust),
      deltaT: round1(dT),
      powerKw: rack.powerKw,
      airflowM3h: rack.airflowM3h ?? 0,
      recircFraction: round3(recirc),
      alarmCount: uThermals.filter((x) => x.alarm).length,
      uThermals,
    };
  });
}

/** 能量统计：IT 发热 vs 空调制冷，空调容量饱和判定 */
export function computeEnergyStats(
  scenario: Scenario,
  snap: SolverSnapshot,
): EnergyStats {
  const totalItLoadKw = scenario.racks.reduce((s, r) => s + r.powerKw, 0);
  const totalAirflow = scenario.racks.reduce((s, r) => s + (r.airflowM3h ?? 0), 0);
  const totalVentOpenArea = scenario.ventTiles.reduce((s, tile) => {
    const z = scenario.ventZones.find((zz) => zz.id === tile.zoneId);
    return s + tile.size * tile.size * (z?.openRatio ?? 0.25);
  }, 0);

  // 空调回风温度：优先取 CracReturn 胞元均值；不足时回退到顶部流体胞元
  const { nx, ny, nz } = snap.grid.dims;
  let retSum = 0;
  let retCnt = 0;
  for (let i = 0; i < snap.flags.length; i++) {
    if (snap.flags[i] === CellFlag.CracReturn) {
      retSum += snap.temps[i];
      retCnt++;
    }
  }
  // 回退：从最高层往下找第一层含流体胞元的（热空气上浮，顶部即回风区）
  if (retCnt === 0) {
    for (let z = nz - 2; z >= 1 && retCnt === 0; z--) {
      for (let y = 1; y < ny - 1; y++) {
        for (let x = 1; x < nx - 1; x++) {
          const id = x + nx * (y + ny * z);
          const f = snap.flags[id];
          if (f === CellFlag.Fluid || f === CellFlag.RackOutlet) {
            retSum += snap.temps[id];
            retCnt++;
          }
        }
      }
    }
  }
  const globalReturnTemp = retCnt > 0 ? retSum / retCnt : scenario.room.supplyTemp;

  const cracRows = scenario.cracs.map((crac) => {
    const returnTemp = crac.enabled ? globalReturnTemp : crac.supplyTemp;
    const bal = cracActualSupply(crac, returnTemp);
    return {
      cracId: crac.id,
      name: crac.name,
      returnTemp: round1(returnTemp),
      supplyTempActual: round1(bal.actualSupplyTemp),
      coolingKw: round1(bal.coolingKw),
      capacityKw: crac.coolingCapacityKw,
      saturated: bal.saturated,
    };
  });

  const totalCoolingKw = cracRows.reduce((s, r) => s + r.coolingKw, 0);
  return {
    totalItLoadKw: round1(totalItLoadKw),
    totalCoolingKw: round1(totalCoolingKw),
    totalAirflowM3h: Math.round(totalAirflow),
    totalVentOpenArea: round3(totalVentOpenArea),
    netEnergyKw: round1(totalItLoadKw - totalCoolingKw),
    cracRows,
  };
}

export function analyzeScenario(
  scenario: Scenario,
  snap: SolverSnapshot,
): SimResult {
  const rackThermals = computeRackThermals(scenario, snap)
    .sort((a, b) => b.maxInletTemp - a.maxInletTemp);
  const energy = computeEnergyStats(scenario, snap);
  return {
    rackThermals,
    energy,
    simTime: snap.simTime,
    tempDrift: snap.tempDrift,
    converged: snap.tempDrift < 0.01 && snap.frame > 30,
  };
}

/** 超温柜位排序（红榜），含警告/报警两级 */
export function rankHotRacks(thermals: RackThermal[]): RackThermal[] {
  return [...thermals].sort((a, b) => {
    const sev = (r: RackThermal) =>
      r.maxInletTemp >= ALARM_THRESHOLD_C ? 2
        : r.maxInletTemp >= WARNING_THRESHOLD_C ? 1 : 0;
    return sev(b) - sev(a) || b.maxInletTemp - a.maxInletTemp;
  });
}

export function alarmLevel(temp: number): 'normal' | 'warning' | 'alarm' {
  if (temp >= ALARM_THRESHOLD_C) return 'alarm';
  if (temp >= WARNING_THRESHOLD_C) return 'warning';
  return 'normal';
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}
function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

export function rackSummary(rack: RackSpec, result: RackThermal | undefined): string {
  if (!result) return `${rack.name}：无数据`;
  return `${rack.name}：进风 ${result.avgInletTemp}℃（峰值 ${result.maxInletTemp}℃），`
    + `排风 ${result.exhaustTemp}℃，温升 ${result.deltaT}℃，${result.alarmCount} 个 U 位超温`;
}

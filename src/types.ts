/**
 * 领域模型：机房 / 机柜 / 空调 / 送风口 / 仿真方案
 * 所有长度单位米，温度摄氏度，功率千瓦（界面）/ 瓦（仿真内核）
 */

export type RackOrientation = 0 | 1 | 2 | 3;

export interface RoomSpec {
  name: string;
  /** 机房净长 X（米） */
  length: number;
  /** 机房净宽 Y（米） */
  width: number;
  /** 板到板层高 Z（米） */
  height: number;
  /** 架空地板（下送风静压箱）高度（米） */
  raisedFloorHeight: number;
  /** 吊顶回风静压箱高度（米），0 表示机房内直接回风 */
  ceilingPlenumHeight: number;
  /** 冷通道是否封闭 */
  coldAisleContained: boolean;
  /** 设计送风温度（℃），空调默认值 */
  supplyTemp: number;
  /** 网格边长（米），0.4~0.6，越小越精细 */
  cellSize: number;
}

export interface RackSpec {
  id: string;
  name: string;
  /**  footprint 中心坐标（米，机房坐标系，原点在墙角，Z=0 为架空地板面） */
  x: number;
  y: number;
  width: number;
  depth: number;
  /** 机柜高度（米） */
  height: number;
  /** U 位数（42/47/52） */
  uHeight: number;
  /** IT 负载（千瓦） */
  powerKw: number;
  /** 风量（m³/h），null 表示按 targetDeltaT 自动计算 */
  airflowM3h: number | null;
  /** 自动风量的目标温升（℃） */
  targetDeltaT: number;
  /** 进风面朝向：0 = -Y，1 = +X，2 = +Y，3 = -X */
  orientation: RackOrientation;
  /** 盲板覆盖率 0~1（空置 U 位中被盲板封闭的比例） */
  blankingFraction: number;
  /** U 位上架填充率 0~1 */
  fillFraction: number;
}

export interface CracSpec {
  id: string;
  name: string;
  /** footprint 中心坐标 */
  x: number;
  y: number;
  width: number;
  depth: number;
  height: number;
  enabled: boolean;
  /** 额定制冷量（千瓦） */
  coolingCapacityKw: number;
  /** 送风量（m³/h） */
  airflowM3h: number;
  /** 送风温度设定（℃） */
  supplyTemp: number;
}

export interface VentZone {
  id: string;
  name: string;
  /** 开孔率 0~1 */
  openRatio: number;
}

export interface VentTile {
  id: string;
  /** 地板开孔中心坐标（米） */
  x: number;
  y: number;
  /** 通常 0.6 × 0.6 */
  size: number;
  zoneId: string;
}

export interface Scenario {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  /** 派生自哪个方案（挪柜/加盲板对比用） */
  parentId: string | null;
  note: string;
  room: RoomSpec;
  racks: RackSpec[];
  cracs: CracSpec[];
  ventZones: VentZone[];
  ventTiles: VentTile[];
}

/** 单 U 位热仿真结果 */
export interface UThermal {
  u: number;
  /** 该 U 位进风温度 ℃ */
  inletTemp: number;
  /** 机柜排风温度 ℃ */
  exhaustTemp: number;
  /** 是否超温 */
  alarm: boolean;
}

export interface RackThermal {
  rackId: string;
  name: string;
  avgInletTemp: number;
  maxInletTemp: number;
  exhaustTemp: number;
  deltaT: number;
  powerKw: number;
  airflowM3h: number;
  /** 内循环/旁通混风比例 0~1 */
  recircFraction: number;
  alarmCount: number;
  uThermals: UThermal[];
}

export interface EnergyStats {
  totalItLoadKw: number;
  totalCoolingKw: number;
  totalAirflowM3h: number;
  totalVentOpenArea: number;
  /** 净能量（正=蓄热升温，千瓦） */
  netEnergyKw: number;
  cracRows: {
    cracId: string;
    name: string;
    returnTemp: number;
    supplyTempActual: number;
    coolingKw: number;
    capacityKw: number;
    saturated: boolean;
  }[];
}

export interface SimResult {
  rackThermals: RackThermal[];
  energy: EnergyStats;
  /** 仿真时间（秒） */
  simTime: number;
  /** 平均温度变化率（℃/s），判断是否收敛 */
  tempDrift: number;
  converged: boolean;
}

export const ALARM_THRESHOLD_C = 27;
export const WARNING_THRESHOLD_C = 24;

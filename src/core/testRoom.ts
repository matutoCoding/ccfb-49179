/**
 * 测试机房生成器：200 柜高功率机房。
 * 布局：10 行 × 20 列，行对行背靠背形成热通道、面对面形成冷通道；
 * 架空地板下送风，冷通道地板开孔，4 台周界空调，3 个开孔率分区。
 */
import type {
  CracSpec,
  RackSpec,
  RoomSpec,
  Scenario,
  VentTile,
  VentZone,
} from '../types';
import { airflowFromPower, uid } from './constants';

export interface TestRoomOptions {
  /** 每柜默认功率 kW */
  defaultPowerKw?: number;
  cellSize?: number;
  contained?: boolean;
  /** 高功率柜占比（0~1），随机分布在热点区 */
  highPowerFraction?: number;
  highPowerKw?: number;
  /** 布局规模覆盖（测试用小机房） */
  cols?: number;
  rows?: number;
}

export function buildTestScenario(opts: TestRoomOptions = {}): Scenario {
  const {
    defaultPowerKw = 12,
    cellSize = 0.5,
    contained = true,
    highPowerFraction = 0.2,
    highPowerKw = 25,
  } = opts;

  // ---- 机房几何 ----
  // 机柜 0.6 宽 × 1.2 深；通道 1.5m（与 0.5m 网格对齐，避免相邻排进/出风面共胞元）；外围维护空间 2.4m
  const cols = opts.cols ?? 20;
  const rows = opts.rows ?? 10;
  const rackW = 0.6;
  const rackD = 1.2;
  // 通道 2.0m = 4 个胞元：机柜两侧面各占 1 胞元后，通道内仍有独立流体/风口胞元
  const aisle = 2.0;
  // 维护空间 ≥ 2 个胞元，保证贴墙空调与首排机柜之间至少留一个完整流体胞元
  const margin = 3.0;
  const pitchX = 1.5; // 0.6m 柜宽 + 0.9m 间隙（对齐 0.5m 网格，保证风口不共胞元）
  const pitchY = rackD + aisle; // 2.7m
  // 房间尺寸按实际排布外轮廓 + 两侧维护空间
  const roomLength = margin * 2 + (cols - 1) * pitchX + rackW; // X
  const roomWidth = margin * 2 + (rows - 1) * pitchY + rackD; // Y
  const room: RoomSpec = {
    name: '200 柜高功率测试机房',
    length: round1(roomLength),
    width: round1(roomWidth),
    height: 3.6,
    raisedFloorHeight: 0.6,
    ceilingPlenumHeight: 0.8,
    coldAisleContained: contained,
    supplyTemp: 18,
    cellSize,
  };

  // ---- 机柜 ----
  // 经典冷热通道：行对行，偶数行进风 -Y（朝南），奇数行进风 +Y（朝北），
  // 偶/奇相邻行面对面形成冷通道，奇/下一组偶行背靠背形成热通道。
  // 所有中心线取 0.25m 网格的奇数半胞元，保证进/出风面各占独立胞元。
  const racks: RackSpec[] = [];
  const x0 = margin + rackW / 2;
  const y0 = margin + rackD / 2;
  // 确定性伪随机，保证每次生成一致（可复现的测试数据）
  let seed = 42;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      // 偶数行进风 -Y（orientation 0），奇数行进风 +Y（orientation 2）
      const orientation = (r % 2 === 0 ? 0 : 2) as 0 | 2;
      const isHigh = rand() < highPowerFraction;
      const powerKw = isHigh
        ? round1(highPowerKw * (0.85 + rand() * 0.3))
        : round1(defaultPowerKw * (0.7 + rand() * 0.5));
      const targetDeltaT = 12;
      racks.push({
        id: uid('rack'),
        name: `R${String(r + 1).padStart(2, '0')}-${String(c + 1).padStart(2, '0')}`,
        x: round2(x0 + c * pitchX),
        y: round2(y0 + r * pitchY),
        width: rackW,
        depth: rackD,
        height: 2.2,
        uHeight: 42,
        powerKw,
        airflowM3h: Math.round(airflowFromPower(powerKw, targetDeltaT)),
        targetDeltaT,
        orientation,
        blankingFraction: 0.6,
        fillFraction: isHigh ? 0.9 : 0.7,
      });
    }
  }

  // ---- 开孔率分区：冷通道三段（近端/中段/远端） ----
  const ventZones: VentZone[] = [
    { id: 'zone_near', name: '近端冷通道区', openRatio: 0.5 },
    { id: 'zone_mid', name: '中段冷通道区', openRatio: 0.35 },
    { id: 'zone_far', name: '远端冷通道区', openRatio: 0.25 },
  ];

  // ---- 地板送风口：铺满每条冷通道 ----
  const ventTiles: VentTile[] = [];
  const tileSize = 0.6;
  const coldAisles = rows / 2; // 5 条冷通道
  for (let a = 0; a < coldAisles; a++) {
    // 冷通道在面对面的行 (2a, 2a+1) 之间，由两行机柜的实际边缘计算：
    const northEdgeOfSouthRow = y0 + 2 * a * pitchY + rackD / 2;
    const southEdgeOfNorthRow = y0 + (2 * a + 1) * pitchY - rackD / 2;
    const aisleY = (northEdgeOfSouthRow + southEdgeOfNorthRow) / 2;
    const zoneId = a < 2 ? 'zone_near' : a < 4 ? 'zone_mid' : 'zone_far';
    for (let c = 0; c < cols; c++) {
      const tx = x0 + c * pitchX;
      // 每个柜位前一块地板
      ventTiles.push({
        id: uid('tile'),
        x: round2(tx),
        y: round2(aisleY),
        size: tileSize,
        zoneId,
      });
    }
  }

  // ---- 空调：4 台沿 Y 方向两端墙布置 ----
  const totalItKw = racks.reduce((s, r) => s + r.powerKw, 0);
  const cracs: CracSpec[] = [];
  const cracAirflow = Math.round(
    racks.reduce((s, r) => s + (r.airflowM3h ?? 0), 0) / 4 * 1.1,
  );
  // 空调贴 X 方向两端墙、沿 Y 均匀布置，与首排机柜保持 ≥1.5m 净距
  const cracCount = 4;
  const cracPositions = Array.from({ length: cracCount }, (_, i) => {
    const side = i % 2 === 0 ? 1 : -1;
    const order = Math.floor(i / 2);
    return {
      x: side > 0 ? 0.9 : roomLength - 0.9,
      // 两台同侧空调分别落在 1/3、2/3 机房宽度处
      y: roomWidth * (order === 0 ? 1 / 3 : 2 / 3),
    };
  });
  cracPositions.forEach((p, i) => {
    cracs.push({
      id: uid('crac'),
      name: `CRAC-${i + 1}`,
      x: round2(p.x),
      y: round2(p.y),
      width: 1.2,
      depth: 1.8,
      height: 2.4,
      enabled: true,
      // 单机容量按总负载 30% 配置（N+1 冗余视角，常态留余量）
      coolingCapacityKw: Math.round(totalItKw * 0.3),
      airflowM3h: cracAirflow,
      supplyTemp: 18,
    });
  });

  return {
    id: uid('scn'),
    name: '基线方案：200 柜高功率机房',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    parentId: null,
    note: '自动生成的 200 柜测试机房，约 20% 为 25kW 高功率柜',
    room,
    racks,
    cracs,
    ventZones,
    ventTiles,
  };
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}
function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

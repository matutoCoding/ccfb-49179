/** 热点分析页：超温排序、U 位温度分布、能量平衡、整改建议与 A/B 对比 */
import { appStore } from '../../app/appStore';
import { h, clear, fmt, badge, tempColorCss } from '../../ui/dom';
import { createViewport } from '../../render/viewport';
import {
  ALARM_THRESHOLD_C,
  WARNING_THRESHOLD_C,
} from '../../core/constants';
import {
  applyBlankingToAll,
  setBlanking,
  swapRacks,
} from '../../core/scenarioOps';
import { rankHotRacks } from '../../core/analysis';
import { cloneScenario, scenarioStore } from '../../storage/scenarioStore';

export function renderHotspotPage(): HTMLElement {
  const sidebar = h('div', { class: 'sidebar' });
  const viewport = createViewport({ showParticles: true });
  let lastSig = '';

  function rebuild(): void {
    const s = appStore.scenario;
    const result = appStore.simState?.result;
    // 仿真数据持续更新，温度相关内容每帧都要刷新；表单类只按签名刷新
    const sig = `${s.id}:${s.racks.map((r) => r.id).join(',')}:${s.racks.map((r) => r.blankingFraction).join(',')}`;
    const formChanged = sig !== lastSig;
    lastSig = sig;
    clear(sidebar);

    // ---- 能量平衡 ----
    if (result) {
      sidebar.append(renderEnergyCard(result.energy));
    }

    // ---- 红榜 ----
    const rankCard = h('div', { class: 'card' },
      h('h3', { text: `超温红榜（阈值 ≥${ALARM_THRESHOLD_C}℃）` }));
    if (!result) {
      rankCard.append(h('p', { class: 'muted', text: '仿真启动后生成排名…' }));
    } else {
      const ranked = rankHotRacks(result.rackThermals);
      const alarms = ranked.filter((r) => r.maxInletTemp >= ALARM_THRESHOLD_C);
      const warns = ranked.filter((r) =>
        r.maxInletTemp >= WARNING_THRESHOLD_C && r.maxInletTemp < ALARM_THRESHOLD_C);
      rankCard.append(h('div', { class: 'stat-grid', style: 'margin-bottom:10px' },
        miniStat('报警柜', String(alarms.length), alarms.length ? 'alarm' : 'ok'),
        miniStat('预警柜', String(warns.length), warns.length ? 'warn' : 'ok'),
        miniStat('最高进风', `${fmt(ranked[0]?.maxInletTemp ?? s.room.supplyTemp)}℃`,
          (ranked[0]?.maxInletTemp ?? 0) >= ALARM_THRESHOLD_C ? 'alarm' : 'ok'),
      ));
      const top = ranked.slice(0, 25);
      rankCard.append(h('div', { style: 'max-height:380px;overflow:auto' },
        ...top.map((r, i) => {
          const level = r.maxInletTemp >= ALARM_THRESHOLD_C ? 'alarm'
            : r.maxInletTemp >= WARNING_THRESHOLD_C ? 'warning' : 'normal';
          return h('div', {
            class: `list-item ${r.rackId === appStore.selectedRackId ? 'selected' : ''}`,
            onclick: () => appStore.selectRack(r.rackId),
          },
            h('div', {},
              h('div', {},
                h('span', { class: 'muted mono', style: 'margin-right:6px', text: `#${i + 1}` }),
                h('strong', { text: r.name })),
              h('div', { class: 'meta', text: `${fmt(r.powerKw)}kW · 再循环 ${Math.round(r.recircFraction * 100)}% · ${r.alarmCount}U 超温` })),
            badge(level, `${fmt(r.maxInletTemp)}℃`),
          );
        })));
    }
    sidebar.append(rankCard);

    // ---- 整改操作（表单部分，签名不变则跳过重建以保留展开状态） ----
    if (formChanged) {
      sidebar.append(renderActionsCard());
    }

    // ---- 选中柜 U 位温度 ----
    const detail = renderSelectedDetail();
    if (detail) sidebar.append(detail);
  }

  rebuild();
  const unsub = appStore.subscribe(() => {
    if (appStore.page === 'hotspot') rebuild();
  });
  void unsub;

  return h('div', { class: 'page' }, sidebar, h('div', { class: 'main-pane' }, viewport));
}

function renderEnergyCard(energy: import('../../types').EnergyStats): HTMLElement {
  const card = h('div', { class: 'card' }, h('h3', { text: '能量平衡（发热 vs 制冷）' }));
  const balance = energy.totalCoolingKw / Math.max(0.01, energy.totalItLoadKw);
  const tone = energy.netEnergyKw > 5 ? 'alarm' : energy.netEnergyKw > 0 ? 'warn' : 'ok';
  card.append(h('div', { class: 'stat-grid' },
    miniStat('IT 发热', `${fmt(energy.totalItLoadKw)} kW`),
    miniStat('空调制冷', `${fmt(energy.totalCoolingKw)} kW`),
    miniStat('净蓄热', `${fmt(energy.netEnergyKw)} kW`, tone),
    miniStat('供需比', fmt(balance, 2), balance >= 1 ? 'ok' : 'alarm'),
  ));
  // 平衡条
  const maxV = Math.max(energy.totalItLoadKw, energy.totalCoolingKw, 1);
  const bar = h('div', { class: 'balance-bar' },
    h('div', { class: 'cool', style: `width:${(energy.totalCoolingKw / maxV) * 100}%` }),
    h('div', { class: 'heat', style: `width:${(energy.totalItLoadKw / maxV) * 100}%` }));
  card.append(bar);
  card.append(h('div', { class: 'muted', style: 'display:flex;justify-content:space-between' },
    h('span', { text: `蓝 制冷 ${fmt(energy.totalCoolingKw)}kW` }),
    h('span', { text: `红 发热 ${fmt(energy.totalItLoadKw)}kW` })));

  if (energy.netEnergyKw > 5) {
    card.append(h('div', { class: 'notice warn', style: 'margin-bottom:0;margin-top:8px' },
      `制冷量缺口 ${fmt(energy.netEnergyKw)} kW：空调容量不足或风量失衡，全场将持续蓄热升温。`));
  }

  // 空调明细
  const rows = energy.cracRows.map((c) =>
    h('tr', {},
      h('td', { text: c.name }),
      h('td', { text: `${fmt(c.returnTemp)}℃` }),
      h('td', { text: `${fmt(c.supplyTempActual)}℃` }),
      h('td', { text: `${fmt(c.coolingKw)}/${fmt(c.capacityKw)} kW` }),
      h('td', {}, c.saturated ? badge('alarm', '容量饱和') : badge('normal', '正常')),
    ));
  card.append(h('details', { style: 'margin-top:10px' },
    h('summary', { class: 'muted', style: 'cursor:pointer', text: '空调运行明细' }),
    h('table', { style: 'margin-top:8px' },
      h('thead', {}, h('tr', {},
        h('th', { text: '设备' }), h('th', { text: '回风' }),
        h('th', { text: '实际送风' }), h('th', { text: '制冷/容量' }), h('th', { text: '状态' }))),
      h('tbody', {}, ...rows))));
  return card;
}

function renderActionsCard(): HTMLElement {
  const card = h('div', { class: 'card' }, h('h3', { text: '整改措施（生成对比方案）' }));
  const selected = appStore.scenario.racks.find((r) => r.id === appStore.selectedRackId);

  card.append(h('button', {
    class: 'btn ghost small',
    style: 'width:100%;margin-bottom:8px',
    text: '🔧 全机房盲板整改（覆盖率→95%）',
    title: '盲板封堵空置 U 位，减少冷热风短路',
    onclick: async () => {
      const derived = cloneScenario(
        applyBlankingToAll(appStore.scenario, 0.95),
        `${appStore.scenario.name} / 全盲板整改`,
        '全部机柜盲板覆盖率提升至 95%，观察旁通混风与超温改善',
      );
      await scenarioStore.put(derived);
      await appStore.loadScenario(derived);
    },
  }));

  if (selected) {
    card.append(h('button', {
      class: 'btn ghost small',
      style: 'width:100%;margin-bottom:8px',
      text: `🔧 ${selected.name} 加盲板至 95%`,
      onclick: async () => {
        const derived = cloneScenario(
          setBlanking(appStore.scenario, selected.id, 0.95),
          `${appStore.scenario.name} / ${selected.name}盲板`,
        );
        await scenarioStore.put(derived);
        await appStore.loadScenario(derived);
      },
    }));
    // 挪柜：与温度最低的柜交换位置
    card.append(h('button', {
      class: 'btn ghost small',
      style: 'width:100%;margin-bottom:8px',
      text: '↔ 挪柜：与最冷柜位交换',
      onclick: async () => {
        const result = appStore.simState?.result;
        if (!result) return;
        const coolest = [...result.rackThermals].sort((a, b) => a.maxInletTemp - b.maxInletTemp)[0];
        if (!coolest || coolest.rackId === selected.id) return;
        const derived = cloneScenario(
          swapRacks(appStore.scenario, selected.id, coolest.rackId),
          `${appStore.scenario.name} / 挪柜`,
          `将 ${selected.name} 与 ${coolest.name} 交换柜位`,
        );
        await scenarioStore.put(derived);
        await appStore.loadScenario(derived);
      },
    }));
  }

  card.append(h('p', {
    class: 'muted',
    style: 'margin-bottom:0',
    text: '每项整改都会派生新方案并自动重新仿真，可在「上架方案」页与基线对比。',
  }));
  return card;
}

function renderSelectedDetail(): HTMLElement | null {
  const selectedId = appStore.selectedRackId;
  if (!selectedId) return null;
  const result = appStore.simState?.result;
  const rt = result?.rackThermals.find((r) => r.rackId === selectedId);
  const rack = appStore.scenario.racks.find((r) => r.id === selectedId);
  if (!rack || !rt) return null;

  const card = h('div', { class: 'card' },
    h('h3', { text: `${rack.name} · 每 U 位进风温度` }));
  card.append(h('div', { class: 'stat-grid', style: 'margin-bottom:10px' },
    miniStat('平均进风', `${fmt(rt.avgInletTemp)}℃`),
    miniStat('峰值进风', `${fmt(rt.maxInletTemp)}℃`,
      rt.maxInletTemp >= ALARM_THRESHOLD_C ? 'alarm' : 'ok'),
    miniStat('排风温度', `${fmt(rt.exhaustTemp)}℃`),
    miniStat('柜体温升', `${fmt(rt.deltaT)}℃`),
  ));

  // U 位条（U1 在底部，视觉上自下而上，所以反转数组）
  const strip = h('div', { class: 'u-strip', style: 'height:260px;flex-direction:column-reverse' });
  for (const u of rt.uThermals) {
    const cell = h('div', {
      class: 'u-cell',
      style: `background:${tempColorCss(u.inletTemp, appStore.scenario.room.supplyTemp, ALARM_THRESHOLD_C + 6)}`,
      title: `U${u.u}：${fmt(u.inletTemp)}℃`,
    });
    strip.append(cell);
  }
  const wrap = h('div', { style: 'display:flex;gap:10px' },
    strip,
    h('div', { style: 'display:flex;flex-direction:column;justify-content:space-between;font-size:10px;color:var(--text-dim)' },
      h('span', { text: `U${rack.uHeight}` }),
      h('span', { text: `U${Math.round(rack.uHeight / 2)}` }),
      h('span', { text: 'U1' })),
  );
  card.append(wrap);
  return card;
}

function miniStat(k: string, v: string, tone?: 'ok' | 'warn' | 'alarm'): HTMLElement {
  return h('div', { class: 'stat' },
    h('div', { class: 'k', text: k }),
    h('div', { class: `v ${tone ?? ''}`, style: 'font-size:15px', text: v }));
}

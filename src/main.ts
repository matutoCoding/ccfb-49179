import './styles.css';
import { appStore, type PageId } from './app/appStore';
import { SimController } from './app/simController';
import { h, clear } from './ui/dom';
import { renderRoomPage } from './ui/pages/roomPage';
import { renderRacksPage } from './ui/pages/racksPage';
import { renderAirflowPage } from './ui/pages/airflowPage';
import { renderSimPage } from './ui/pages/simPage';
import { renderHotspotPage } from './ui/pages/hotspotPage';
import { renderPlanPage } from './ui/pages/planPage';
import { scenarioStore } from './storage/scenarioStore';

const PAGES: { id: PageId; label: string; render: () => HTMLElement }[] = [
  { id: 'sim', label: '气流仿真', render: renderSimPage },
  { id: 'room', label: '机房', render: renderRoomPage },
  { id: 'racks', label: '机柜', render: renderRacksPage },
  { id: 'airflow', label: '空调气流', render: renderAirflowPage },
  { id: 'hotspot', label: '热点分析', render: renderHotspotPage },
  { id: 'plan', label: '上架方案', render: renderPlanPage },
];

async function boot(): Promise<void> {
  const app = document.getElementById('app')!;

  // 优先恢复最近编辑的方案
  try {
    const saved = await scenarioStore.list();
    if (saved.length > 0) {
      appStore.loadScenario(saved[0]);
    }
  } catch (err) {
    console.warn('IndexedDB 读取失败，使用内置测试机房', err);
  }

  const controller = new SimController(appStore.scenario);
  appStore.attachController(controller);

  const nav = h('nav', { class: 'nav' });
  const saveState = h('span', { class: 'save-state', text: '' });
  const topbar = h('header', { class: 'topbar' },
    h('div', { class: 'brand', text: 'DC FlowSim ' }, h('span', { class: 'dot', text: '·' }), ' 机房气流热仿真'),
    h('div', { class: 'scenario-name', id: 'scenario-title' }),
    saveState,
    nav,
  );
  const content = h('main', { style: 'flex:1;min-height:0;overflow:hidden' });
  app.append(topbar, content);

  function renderNav(): void {
    clear(nav);
    for (const p of PAGES) {
      nav.append(h('button', {
        class: appStore.page === p.id ? 'active' : '',
        text: p.label,
        onclick: () => appStore.setPage(p.id),
      }));
    }
    const title = document.getElementById('scenario-title');
    if (title) title.textContent = appStore.scenario.name;
    saveState.textContent = appStore.saving ? '保存中…' : appStore.dirty ? '未保存' : '已存库';
    saveState.style.color = appStore.saving ? 'var(--warn)' : appStore.dirty ? 'var(--warn)' : 'var(--ok)';
  }

  function renderPage(): void {
    // 销毁旧视口的渲染循环
    const old = content.firstElementChild as (HTMLElement & { destroy?: () => void }) | null;
    old?.destroy?.();
    clear(content);
    const page = PAGES.find((p) => p.id === appStore.page)!;
    content.append(page.render());
  }

  appStore.subscribe(() => {
    renderNav();
  });
  // 页面切换才重建主区，仿真帧更新只走各页面内部订阅
  let lastPage: PageId | '' = '';
  appStore.subscribe(() => {
    if (appStore.page !== lastPage) {
      lastPage = appStore.page;
      renderPage();
    }
  });

  renderNav();
  renderPage();

  await controller.init();
  controller.start();

  // 页面卸载时释放 GPU 资源
  window.addEventListener('beforeunload', () => controller.dispose());
}

void boot();

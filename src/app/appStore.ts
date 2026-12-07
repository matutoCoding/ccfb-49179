/**
 * 应用状态容器：当前方案、仿真控制器、选中机柜、页面路由、IndexedDB 联动。
 * 轻量发布订阅，避免引入框架。
 */
import type { Scenario } from '../types';
import { scenarioStore } from '../storage/scenarioStore';
import { SimController, type SimControllerState } from './simController';

export type PageId = 'room' | 'racks' | 'airflow' | 'sim' | 'hotspot' | 'plan';

interface AppState {
  scenario: Scenario;
  selectedRackId: string | null;
  page: PageId;
  saving: boolean;
  dirty: boolean;
}

type Listener = () => void;

class AppStore {
  private state: AppState;
  controller: SimController | null = null;
  private listeners = new Set<Listener>();
  private simListenerUnsub: (() => void) | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSimState: SimControllerState | null = null;

  constructor(initial: Scenario) {
    this.state = {
      scenario: initial,
      selectedRackId: null,
      page: 'sim',
      saving: false,
      dirty: false,
    };
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify(): void {
    for (const fn of this.listeners) fn();
  }

  get scenario(): Scenario {
    return this.state.scenario;
  }
  get page(): PageId {
    return this.state.page;
  }
  get selectedRackId(): string | null {
    return this.state.selectedRackId;
  }
  get dirty(): boolean {
    return this.state.dirty;
  }
  get saving(): boolean {
    return this.state.saving;
  }
  get simState(): SimControllerState | null {
    return this.lastSimState;
  }

  setPage(page: PageId): void {
    if (this.state.page === page) return;
    this.state.page = page;
    this.notify();
  }

  selectRack(id: string | null): void {
    this.state.selectedRackId = id;
    this.notify();
  }

  /** 挂载仿真控制器（main 入口调用一次） */
  attachController(controller: SimController): void {
    this.controller = controller;
    this.simListenerUnsub?.();
    this.simListenerUnsub = controller.subscribe((s) => {
      this.lastSimState = s;
      this.notify();
    });
  }

  /**
   * 更新方案：本地状态立即生效，仿真器按需重建，IndexedDB 防抖保存。
   * @param rebuild 是否需要重建求解器（几何/边界变化时 true，纯 UI 选择不需要）
   */
  async updateScenario(next: Scenario, rebuild = true): Promise<void> {
    this.state.scenario = next;
    this.state.dirty = true;
    this.notify();
    this.scheduleSave();
    if (rebuild && this.controller) {
      await this.controller.replaceScenario(next, true);
    }
  }

  /** 不触发重建的方案补丁（用于已经暂停且将由显式动作重建的场景） */
  patchScenario(next: Scenario): void {
    this.state.scenario = next;
    this.state.dirty = true;
    this.notify();
    this.scheduleSave();
  }

  async loadScenario(scenario: Scenario): Promise<void> {
    this.state.scenario = scenario;
    this.state.selectedRackId = null;
    this.state.dirty = false;
    this.notify();
    if (this.controller) {
      await this.controller.replaceScenario(scenario, true);
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.state.saving = true;
    this.notify();
    this.saveTimer = setTimeout(async () => {
      try {
        await scenarioStore.put(this.state.scenario);
        this.state.dirty = false;
        this.state.saving = false;
        this.notify();
      } catch (err) {
        console.error('方案保存失败', err);
        this.state.saving = false;
        this.notify();
      }
    }, 600);
  }

  async saveNow(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    await scenarioStore.put(this.state.scenario);
    this.state.dirty = false;
    this.state.saving = false;
    this.notify();
  }

  dispose(): void {
    this.simListenerUnsub?.();
    if (this.saveTimer) clearTimeout(this.saveTimer);
  }
}

import { buildTestScenario } from '../core/testRoom';
export const appStore = new AppStore(buildTestScenario());

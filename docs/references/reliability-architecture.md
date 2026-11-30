# 多窗口 Tab 生命周期、存储并发与导入恢复可靠性

本文描述桌面端多窗口 Tab 生命周期、主进程存储同步、前端持久化批处理以及数据导入/备份恢复链路的可靠性设计、竞态修复与离线测试体系。

## 1. Tab 生命周期状态机

### 1.1 状态与迁移

纯 TypeScript 状态机位于 `electron/main/services/tab-service/tab-lifecycle.ts`，不依赖 Electron、GUI、session 或真实定时器。

```
                activate
 background ───────────────▶ active
     │  ▲                      │
     │  └────────deactivate────┘
     │
     │ sleep                    wake
     ▼                          │
  sleeping ─────────────────────┘
     │
     │ schedulePendingDestroy（任意存活状态均可进入）
     ▼
 pending-destroy ──cancelPendingDestroy──▶ 恢复进入前的状态（active/background/sleeping）
     │
     │ timer fires / beginDestroy
     ▼
  destroyed ──completeDestroy──▶ 记录移除
```

关键不变量：

- `active` 表示该 Tab 在所属窗口存在可用的 `WebContentsView`；`sleeping` 必须先 `wake` 才能 `activate`。
- `pending-destroy` 会保存进入前的状态；复活时恢复该状态，而不是无条件设为 `background`。
- 每个延迟销毁定时器带单调递增的 generation token。即使 `clearTimeout` 之后仍有已排队的回调执行，token 不匹配也不会触发销毁。
- `beginDestroy` 幂等：重复关闭只执行一次副作用。
- `completeDestroy` 是唯一移除记录的入口，便于断言资源释放。

### 1.2 Adapter 边界

`tab-lifecycle-orchestrator.ts` 负责把状态机与运行时副作用组合起来。所有 Electron 相关操作收敛到 `TabLifecyclePorts`：

| Port                                         | 责任                                                   |
| -------------------------------------------- | ------------------------------------------------------ |
| `isViewAlive` / `detachView` / `closeView`   | 视图存活判断、从窗口摘除、关闭 WebContents             |
| `cleanupWithoutView` / `cleanupAfterDestroy` | 无视图或 destroyed 事件后的业务与映射清理              |
| `onSleepingViewDestroyed`                    | 休眠视图销毁时保留 Tab 元数据                          |
| `migrateView`                                | 跨窗口重新挂载视图、更新 renderer windowId、重绑快捷键 |
| `persistResurrectedTab` / `focusTab`         | 复活后的存储与焦点恢复                                 |
| `isThreadBusy`                               | 忙线程延迟销毁 / 二次延迟                              |

`TabService` 在 `createLifecyclePorts()` 中实现这些 Port；测试中可用纯对象 fake 在无 GUI、无 Electron 的环境下驱动完整编排。

### 1.3 已修复的生命周期竞态

| 位置                               | 根因                                                                                                                   | 修复                                                                                                                          |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `tab-service/index.ts` 延迟销毁    | 旧实现用 `Set + Map` 手工维护，定时器与 `resurrectTab` 之间仅靠“是否还在 Set 中”判断；已排队回调可能在新视图创建后执行 | 统一交给 generation-guarded 状态机；取消销毁同时清理 token                                                                    |
| `tab-service/index.ts` 复活        | 复活只取消 `pendingDestroy`，未处理旧窗口 `windowTabView` 中的残留视图引用                                             | `migrateView` 从旧窗口列表移除并重新挂载，`persistResurrectedTab` 会先清除所有窗口中的重复 Tab                                |
| `tab-service/index.ts` 休眠        | 请求快照最多等待 500ms，期间 Tab 可能被激活、关闭或再次休眠；await 后直接关闭视图                                      | 增加 `sleepInFlight` 去重，并在 await 后重新校验视图身份、active 状态、pending/destroyed 状态                                 |
| `tab-service/index.ts` 唤醒        | 两次并发唤醒可能各创建一个视图；创建期间 Tab 可能已被关闭                                                              | `wakeInFlight` 单飞；`reviveDestroyed: false` 拒绝为已销毁 Tab 建视图；迟到的视图进入 `discardedViews` 后关闭且不执行二次清理 |
| `tab-service/index.ts` onDestroyed | 旧视图销毁时可能误删新视图对应数据；休眠分支直接 return，临时文件泄漏                                                  | 先判断当前视图身份与 discarded 标记；统一走 orchestrator；休眠销毁清理临时文件但保留元数据                                    |
| `tab-service/index.ts` 重复关闭    | 多次 `removeTab` 可能重复 detach/close/业务清理                                                                        | `beginDestroy` 幂等，第二次返回 `already-destroyed`                                                                           |
| `tab-service/index.ts` 临时目录    | `tempFileRegistry` 从未写入，创建的 superjson 临时文件无人清理；唤醒时覆盖注册表导致旧文件泄漏                         | 创建视图时登记全部临时文件；重建前先清理；休眠/销毁/失败路径均清理                                                            |
| `tab-service/index.ts` 隐私清理    | 每个线程读取/删除失败会中断整个窗口清理；内存视图与映射没有释放                                                        | 按 Tab 隔离异常；成功删除的隐私 Tab 统一 `beginDestroy/completeDestroy` + 映射/临时文件清理                                   |
| `tab-service/index.ts` 窗口销毁    | 存储读取失败直接 return，shell view 与窗口映射残留                                                                     | `finally` 式清理内存资源，单 Tab 失败降级清理                                                                                 |
| `tab-service/lru-tab-manager.ts`   | `calculateEvictions` 原地排序调用方数组                                                                                | 克隆后排序                                                                                                                    |
| `tab-service/view-load-tracker.ts` | 超时 Promise 的定时器未清理，会拖住事件循环                                                                            | 注入式定时器 + `finally` 清理；回调 settle 去重                                                                               |

## 2. 存储并发一致性

### 2.1 事件源追踪（防广播回环）

`storage-service/update-source-tracker.ts` 维护 `key -> {sourceWebContentsId, sequence}`。`StorageService.watch` 在**异步读取之前同步 consume** 来源：

```ts
const sourceWebContentsId = this.updateSources.consume(jsonKey);
const syncValue = await this.getItemInternal(watchKey);
emit("persisted-state:sync", { sendKey, syncValue, sourceWebContentsId });
```

旧实现是“读取完成后再 `lastUpdateSource.delete(key)`”。如果读取期间另一个窗口写入同一键，新来源会覆盖 Map，随后被旧回调删除，下一次文件事件只能广播给所有窗口（包括写入者自身），形成回声循环。先 consume 后读取保证：

- 本次广播使用写入发生时的真实来源；
- 读取期间的新写入保留自己的来源，供下一次 watcher 回调使用；
- 单测 `update-source-tracker.test.ts` 通过显式交错复现该场景。

### 2.2 迁移单飞

- 纯工具 `storage-service/single-flight.ts`：相同 key 的并发任务共享一个 Promise。
- `StorageService.migrateIfNeeded` 对“读取 + 迁移 + 写回”整体单飞；并发读取同一旧版本值时只执行一次迁移写回。
- 写回前重新读取最新值；若已被其他写入升级到当前版本，则返回最新值而不是覆盖。
- 非对象（畸形/半损坏）状态返回 `null` 并记录日志；`getItemInternal` 对所有读取/解析异常降级为 `null`，避免损坏文件导致启动崩溃。
- `migration-utils.createMigrate` 将原始类型的状态视为损坏，从版本 0 重新构建默认值。

### 2.3 Tab 存储边界

`tab-storage.ts` 对缺失窗口、缺失 `tabs`、非数组及缺少 `id/threadId` 的 Tab 做容错，避免半损坏 `tab-bar-state` 触发 `undefined.tabs` 异常。

### 2.4 前端 PersistedState / Batcher

`PersistedStateBatcher`：

- 相同 key 合并去重，保留最新值；
- 满批、微任务自动刷盘和显式 `flush()` 全部通过同一条 Promise 链串行化，避免两个 `setItems` 并发导致旧快照后写；
- 批量失败后逐条降级重试，单条失败只记录日志，不阻断其余条目；
- 在途写期间的新写入留在队列，由下一轮 drain 处理，保持每键顺序。

`PersistedState`：

- 防抖写使用 generation token；显式 `flush()` 取消 timeout/idle callback，旧 idle 回调不会在 flush 后写入旧值；
- 多次并发 `flush()` 串行执行，并在调用时捕获快照，保证后一次 flush 的值最终落盘；
- hydration 期间若已有本地修改，不再用磁盘旧值覆盖；
- 订阅清理时取消定时器并尽力写出最后一次修改。

## 3. 数据导入、备份与恢复

- `DataService.importStorageFromPath` 把导入流程从 Electron 对话框中拆出，便于离线测试；导入/恢复/历史导入共用同一条串行队列，避免两个操作互相快照到半应用状态。
- ZIP 校验从“能 `readFile`”升级为校验 ZIP 文件头（`PK\x03\x04` / 空包 / 分卷）。
- 解压目标从 storage 目录内移到系统临时目录（`mkdtemp`），并用 `finally` 清理，避免自包含、半解压目录残留在备份内。
- 备份写入独立备份目录；storage 尚不存在时创建空备份，保证首次启动也可回滚。
- `safeRestoreDirectory` 先复制到 staging，再删除旧目录并 rename；跨设备/权限异常时回退 copy，失败时保留 staging 路径用于恢复，避免“删完旧目录才失败”。
- `importLegacyJson` / `importStorageFromPath` 在 `success: false` 或抛错时统一回滚到导入前快照；抛错路径回滚成功后清理临时备份，返回非成功结果时保留快照供排查。
- `legacy-import.ts`：
    - 支持 `{data: {...}}` 与历史扁平结构，缺失的可选集合补空数组，过滤 `null`/原始类型条目；
    - 导入函数改为注入 `LegacyImportStorage`，可完全离线测试；
    - 任一 section 失败会返回 `success:false`，由 DataService 回滚，而不是留下部分写入；
    - 修复“替换已有 provider/model/mcpServer 但未写回”的脏标记缺陷；
    - 消息 metadata 深拷贝，避免修改调用方输入；
    - 非法日期回退为当前时间，非法 content 强制转字符串；
    - 重复 thread 在导入批次内去重。

## 4. 多窗口、线程状态与广播编排

### 4.1 窗口关闭决策

纯函数与重入守卫位于 `window-service/window-lifecycle.ts`：

- `decideWindowClose` 统一决定 `hide / close`、是否需要移除 Tab 存储、是否只清理隐私会话、以及主窗口后继者。
- macOS 最后一个窗口隐藏、退出流程跳过清理、主窗口关闭时转移 mainWindowId 等分支不再散落在事件回调中。
- `WindowCloseGuard` 防止异步清理（`removeWindowTabs` / `cleanupPrivateChatData`）期间 Electron 再次触发 close 导致重复清理。
- `WindowService` 只统计未销毁窗口；`destroy()` 前再次检查 `isDestroyed()`；`getMainWindow()` / `hasAnyWindows()` 不再返回已销毁窗口。
- 设置窗创建增加单飞 Promise，避免同一 tick 的两个 IPC 调用创建两个窗口；关闭时不再对 `webContents` 调用 `removeAllListeners()`（会误删 Electron 内部及其他服务监听器），并用 `closed` 兑底清理引用。
- Tab 拖拽/跨窗口移动在目标窗口已销毁、存储缺失或迁移失败时回滚新窗口，且所有读取 `tab-bar-state` 的位置都校验 `tabs` 数组形状。

### 4.2 线程忙状态

`thread-state-service/thread-busy-registry.ts` 将 Map 操作提取为纯类，并通过“状态是否真正变化”决定是否广播：

- 重复的 `busy=true` / `busy=false` 报告不会重复广播或重复触发 Tab 延迟销毁。
- 空 threadId 被忽略。
- 本地 Agent 查询使用 `Promise.allSettled`，单个配置读取失败不会让整个查询失败。
- `ThreadService` 关闭关联 Tab 使用 `Promise.allSettled`，单视图关闭失败不阻断其他 Tab；线程已删除时，Tab 清理失败不会把返回值降级为 0。

### 4.3 广播服务

- `broadcastChannelToAll` / `broadcastExcludeSourceWC` / `sendBroadcast` 统一跳过已销毁 WebContents，并按目标隔离发送异常。
- 单个 renderer 崩溃或发送失败不会中断对其他窗口的广播。

## 5. 快捷键引擎生命周期

`shortcut-service/engine.ts`：

- `global / app / window / webview` 四类索引现在都会实际构建。`window` 与 `webview` 索引基于已附加视图的 `(windowId, viewId)` 上下文生成，而不是永远为空。
- `attachToView` 记录 `before-input-event` 与 `destroyed` 监听器；重复 attach（视图复用/跨窗口迁移）会先解绑旧监听；视图销毁自动清理上下文与索引。
- `detachFromView` / `detachAll` / `dispose` 完整释放监听器、全局快捷键注册和 handler。
- `before-input-event` 只响应 `keyDown`，去重键包含 `windowId:viewId:key`，避免 keyUp 二次触发及视图切换时误吞快捷键。
- 冲突检测同时报告 `same-scope`、跨作用域 `shadowed` 和 `global-failed`。
- 同步抛错与异步 reject 的 action handler 都被隔离，不会破坏输入监听器。

`ShortcutService` 保存 `ipcMain` 监听器引用，`dispose()` 可移除；重复 `init` 不会重复注册。渲染层 `shortcut-settings.state.svelte.ts` 的平台迁移与 IPC payload 提取为纯函数，发送前始终复制 keys 数组。

## 6. 工作区/缓存/临时目录边界

统一工具 `electron/main/utils/path-safety.ts`：

| 工具                                              | 作用                                                          |
| ------------------------------------------------- | ------------------------------------------------------------- |
| `isNonRootAbsolutePath`                           | 拒绝空、相对、`.`、文件系统根路径                             |
| `isPathInside`                                    | 基于 `path.relative`，杜绝 `/cache-evil` 前缀碰撞与 `..` 逃逸 |
| `sanitizeFileComponent`                           | 清理分隔符、控制字符、Windows 保留字符与 `.`/`..`             |
| `sanitizeRelativeSubPath`                         | 拒绝绝对路径与任意 `..` 段，用于 workspace 子路径             |
| `resolveSafeChildPath` / `resolveTempCleanupBase` | 生成并验证安全子路径 / 可删除的临时父目录                     |
| `assertTreeContained`                             | 解压后校验所有条目与符号链接真实路径仍在解压根内              |

应用点：

- `cache-manager`：不安全 base 不进入 stray 清理；stray 清理只删除 `<base>/temp`；只迁移/删除 `<non-root-base>/302-ai-studio`；`clearAllCache` 拒绝根目录外路径与符号链接 temp 目录；大小统计不追随符号链接。
- `code-agent-service`：workspace 删除/重命名改为 `resolveWorkspaceChild`，阻止 `../`、绝对路径和兄弟目录前缀碰撞。
- `app-service`：ZIP 名称、技能名、解压目标均经过安全组件校验；解压后执行符号链接逃逸检查；`deleteTempDir` 只允许删除 temp 的严格后代父目录，拒绝空路径、temp 根和 `/tmp-evil` 前缀；扫描目录不追随符号链接。
- `temp-storage`：临时文件前缀被清理；读取/删除仅允许缓存 temp 目录内路径，避免任意路径读取或误删。

## 7. 渲染层状态同步契约

- `ThreadBusyState` 先注册广播监听再请求初始快照，并用 `touched` 集合保证 await 期间到达的事件不会被旧快照覆盖；支持 `dispose()` 解绑。
- `ThreadsState` 对并发 `getThreads` 使用 generation 序号，慢的旧响应不能覆盖新响应；广播触发重新同步；收藏操作为“立即乐观更新 + 100ms 防抖持久化”，失败精确回滚该项。
- `tab-bar-state` 的关闭/Tab 选择逻辑复用 `src/shared/utils/tab-state-utils.ts`，并补齐 throttle 异步失败捕获、广播失败隔离。
- 快捷键 Store 使用 `toShortcutSyncPayload` 生成无共享引用的 IPC payload，平台键位迁移使用纯函数。

## 8. 离线测试清单

| 测试文件                                            | 覆盖                                                                                                                                |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `tab-service/tab-lifecycle.test.ts`                 | 创建/激活切换、LRU 休眠唤醒前提、延迟销毁、复活取消、忙碌二次延迟、重复关闭、无视图清理、休眠视图销毁、跨窗口迁移、取消后陈旧定时器 |
| `tab-service/memory-manager.test.ts`（既有）        | 压力策略与定时调度                                                                                                                  |
| `tab-service/view-load-tracker.test.ts`（既有）     | 加载完成/超时                                                                                                                       |
| `storage-service/update-source-tracker.test.ts`     | 高频写入 + watch 读取交错，来源不被误删                                                                                             |
| `storage-service/single-flight.test.ts`             | 并发迁移去重、失败清理、不同 key 隔离                                                                                               |
| `storage-service/migration-utils.test.ts`           | 空状态、逐版本迁移、新版本保护、失败包装、畸形输入                                                                                  |
| `storage-service/keyed-debouncer.test.ts`           | watcher 防抖、按 key 隔离、cancel/dispose                                                                                           |
| `src/lib/hooks/persisted-state-batcher.test.ts`     | 合并去重、满批自动刷盘、并发 flush 互斥、在途写入、失败逐条降级                                                                     |
| `src/lib/hooks/persisted-state.svelte.test.ts`      | hydration 竞态、防抖写、显式 flush、陈旧 idle 回调、并发 flush 顺序                                                                 |
| `data-service/backup-utils.test.ts`                 | ZIP 签名、递归列举、目录合并、staging 恢复、非法备份保护                                                                            |
| `data-service/legacy-import.test.ts`                | 多种历史结构、畸形条目、解析器、重复线程、失败信号、输入不可变                                                                      |
| `data-service/data-service.test.ts`                 | ZIP 导入合并、非法 ZIP、解压失败回滚、备份恢复、缺失备份                                                                            |
| `window-service/window-lifecycle.test.ts`           | 隐藏/清理/退出决策、主窗口转移、关闭重入守卫                                                                                        |
| `window-service/window-service.test.ts`             | 销毁窗口过滤、非法窗口 ID、活动 Tab 持久化、陈旧 Tab 导航、畸形 Tab 状态                                                            |
| `thread-state-service/thread-busy-registry.test.ts` | 状态变更去重、空 ID、快照隔离、批量清理                                                                                             |
| `thread-state-service/thread-state-service.test.ts` | 广播去重、初始快照、本地 Agent 查询失败隔离                                                                                         |
| `thread-service/thread-service.test.ts`             | 删除广播、关联 Tab 关闭/激活重选、清理失败不降级、畸形 Tab 状态                                                                     |
| `broadcast-service/broadcast-service.test.ts`       | 目标过滤、销毁跳过、发送异常隔离、persisted-state 排除来源                                                                          |
| `shortcut-service/shortcut-engine.test.ts`          | 四作用域索引、keyDown 去重、attach/detach/destroyed 监听清理、冲突、全局注册失败、handler 异常隔离、dispose                         |
| `shortcut-service/shortcut-service.test.ts`         | IPC 监听单次注册/释放、更新广播排除发送者、查询委托                                                                                 |
| `shortcut-service/actions-handler.test.ts`          | 未知动作、动作异常隔离、单 Tab 短路、活动视图/Shell 路由、设置窗与 AI 应用回退                                                      |
| `utils/path-safety.test.ts`                         | 空/相对/根路径、前缀碰撞、符号链接逃逸、文件名/相对路径清理、archive entry 校验                                                     |
| `utils/temp-storage.test.ts`                        | 前缀逃逸、目录外读写/删除拒绝、注册表清理、损坏 JSON                                                                                |
| `cache-manager/cache-manager.test.ts`               | 非法 base、精确 stray 清理、兄弟目录保护、符号链接 temp、受控迁移、根路径拒绝                                                       |
| `code-agent-service/workspace-paths.test.ts`        | 嵌套路径、`..`/绝对路径/前缀碰撞、畸形输入                                                                                          |
| `src/shared/utils/tab-state-utils.test.ts`          | 活动 Tab 关闭后的重选、非活动删除、输入不可变                                                                                       |
| `src/lib/shortcut/shortcut-settings-utils.test.ts`  | 同步 payload 复制、平台键位迁移、不可变返回                                                                                         |
| `src/lib/stores/thread-busy-state.svelte.test.ts`   | 初始快照 + 事件交错、陈旧快照防回填、dispose 解绑                                                                                   |
| `src/lib/stores/threads-state.svelte.test.ts`       | 乱序加载、广播重载、乐观收藏回滚、删除本地同步、dispose                                                                             |

所有测试使用 Vitest fake timers / 注入式 scheduler / fake ports / fake storage / 临时目录，不依赖真实 Electron 窗口、GUI 或网络。

## 9. 质量门禁

```bash
pnpm generate:ipc
pnpm test
pnpm check
pnpm lint
pnpm format:check
```

本次改造未修改任何 IPC Service 方法签名，`generate:ipc` 用于验证生成物无漂移。

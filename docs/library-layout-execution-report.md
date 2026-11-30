# L 系列：分类导航与文献存储执行记录

## 2026-11-16 隔离宿主补充验证

- 使用独立 profile、data、Vault 和 queue，安装 Zotero 候选 XPI SHA-256 `0d912bfd29ef8849c525f9f7774721c2c3b35b736dfbe1eac67005481325e32c` 并启用测试 companion。配对后无需手动刷新，首次启动自动生成 `Collections/Library (user-0)/Uncategorized/Papers.md`。
- 在隔离 Zotero 为同一合成论文添加两个测试分类，两张分类页均自动生成，并链接到同一份 `Papers/` 下的 Paper 文件；请求最终结算。活动编辑器打开未分类页时更新按保护规则等待，关闭测试标签后队列恢复并更新页面。
- 设置页在隔离宿主显示分类范围；companion 离线时手动刷新给出失败提示，在线刷新返回处理结果。这些结果验证了所测启动与界面路径，不代表已覆盖全部异常或性能场景。
- 主 Vault 仍需在索引完成后重新预览当前文件、外部链接与冲突；旧文件数量和旧哈希不能用于新的迁移确认。真实主库迁移、备份提交和分类页生成尚未在本轮执行。下文较早的主端安装状态与文件数量是当时的历史记录，不代表当前状态。

## 2026-11-16 首次分类修复

- Zotero 对账在配对与 companion 能力有效、无活动迁移时，首次缺少检查点或来源快照会执行完整分类快照；离线时保留待执行状态，定期重试。空 Vault 也持久化检查点，避免反复扫描。
- 全文库范围下，已有分类页但扫描结果为零篇论文时拒绝替换已有导航；显式选择文库范围产生的空结果仍按原有范围语义处理。自动失败会写入 Zotero 调试日志；手动刷新立即显示进行中状态。
- 设置页绑定改为等待末尾 sentinel 挂载，防止分类控件尚未出现时提前绑定。该时序与现有主宿主症状一致，但仍需新包真实宿主验证，尚不能认定是唯一根因。
- 定向自动测试覆盖离线启动、上线首次入队、空 Vault 不重复扫描、来源快照丢失与异常空扫描保护、分类回执以及隔离迁移事务。测试使用临时 Vault 和模拟 Zotero API，不代表真实双应用验收。
- 主 Vault 仍保留 `文献/` 旧目录；`Papers/` 的实际迁移需要在 Obsidian 中重新预览外链、确认备份与冲突检查，并经用户确认后执行。主 Vault 分类页生成和实际迁移均未在本轮完成。

日期：2026-11-16（本轮更新）。状态：L0–L7 的主要代码实现及自动化回归已完成；真实隔离双应用验收、迁移演练、性能矩阵和候选冻结仍未完成。主 Vault 尚未迁移。主 Obsidian 当前安装的 companion 与主 Zotero 当前安装的 XPI 都早于本轮英文目录候选，不能视为已应用新路径改动。

**目录命名：** 新生成的真实文献目录统一为 `Papers/`，新生成的分类导航目录统一为 `Collections/`；旧版 `文献/`、`分类/` 与 `文献列表.md` 只用于兼容读取、识别和显式迁移，不作为新建目标。已注册的旧分类页可保留其原路径，避免移动后破坏用户的已有链接。

## 当前实现

- `library-layout.ts`：稳定身份、纯内存文献目录分配和多分类投影。
- `collection-index.ts`：受管块更新、用户区保留、损坏标记与代码块内伪标记拒绝。
- `collection-protocol.ts`：独立分类请求/回执格式，Vault、布局代次、身份、路径、字节大小和并发基线检查。
- Zotero `collection-queue.ts`：能力/配对检查、准备请求、幂等提交、读取回执和单独确认 ACK。生成服务先保存请求检查点再发送、先提交结果登记再 ACK。
- companion `collection-queue.ts` 与 `main.ts`：复用原单写入者所有权和串行轮询，处理独立 `navigation/requests`、`responses`、`acks`，经 Vault API 创建/更新分类页，活动编辑器延迟、CAS 基线保护和回执重放。
- Obsidian 设置新增 `Collection navigation` 开关，默认关闭；心跳公布版本、开关与当前固定为 1 的布局代次。固定代次仅用于当前开发链路，不代表已实现可恢复布局升级。
- `collection-pages.ts`：生成页面与相对链接，多分类共享同一 Paper 目标，保留已登记的分类页路径，避免刷新时另建同身份文件。
- `collection-sync.ts`：分类检查点、持久计划、有界发送、结果提交和 ACK 顺序、冲突保留及重启恢复。
- `services/collection-navigation.ts`：读取已同步 Paper 的 Zotero 分类和祖先，验证来源及快照代次，接入登记、生成和队列；Zotero 设置新增“刷新分类导航”，后台续处理已有计划/请求，并对分类/成员事件及顶层文献条目变更做去抖对账。批注、附件和原生笔记修改不会触发分类全量扫描。
- 分类导航范围设置支持默认全部文库或显式选择用户/群组文库，使用稳定 `user:N` / `group:N` 身份；范围改变后通过完整快照安全收敛，不导入文献，也不移动文献文件。
- 普通 Paper 元数据变化可在有效来源快照和计划基线匹配时走有限增量更新；分类结构/成员变化、范围改变、缓存损坏或无法验证时回退完整快照。增量快照只刷新受影响 Paper 的来源字段。
- 分类页手动移动通过 Obsidian companion 写入路径登记；Zotero 侧会核验登记路径、受管身份和内容基线，待旧请求结算后才接受新路径。冲突或两处文件同时存在时暂停而不猜测。
- `scripts/create-library-layout-fixture.mjs` 与 `scripts/test-library-layout-fixture.mjs`：生成并验证纯合成的新/旧 Vault 布局、用户/群组同名条目、多分类与未分类样本、批注/原生笔记、资源及只读迁移预检；不读取真实 Vault 或 Zotero 数据。
- `obsidian-plugin/src/main.ts`：迁移预览支持明确确认后执行；确认前重新核验快照，展示事务备份说明和冲突。大文件清单折叠后按 200 条分页生成，避免打开预览时一次创建全部 DOM 节点。
- `obsidian-plugin/src/literature-migration-transaction.ts` 及相邻模块：跨进程停写租约、事务外备份、持久化哈希链日志、逐目录移动检查点、迁后快照、恢复和基线冲突保护回滚已接入执行器。

新布局标记将新建写入根固定为 `Papers/`；路径解析仍能读取已有 `文献/` 标记和旧路径。发现未迁移 legacy 内容时拒绝把它当作新布局静默续写，需先走显式迁移。没有自动开启新布局，不会将旧文件静默移动到新目录。分类改名/成员变化通过去抖后的完整安全快照收敛；仅普通 Paper 更新在缓存和计划均可验证时采用增量路径。旧分类页以停用受管块保留路径和用户区。分类页手动移动后的登记重绑定已有 companion 登记与 Zotero 校验，但仍需真实 Obsidian/Zotero 宿主验收。

## 新布局与迁移预检更新

- 已新增受配对和输出根约束的 `.bridge-literature-layout.json` 标记。companion 的 `Separated literature storage / Initialize` 只允许在输出目录不存在或为空、队列已结算、无活动文献编辑器时显式启用；已有内容会拒绝，不冒充旧库迁移。
- 批注建卡、父文献原生笔记和独立原生笔记已接入新 `Papers/` 根；Paper 按隐藏身份定位，支持标题变化、整目录移动和 Paper 文件改名。只存在父笔记时可从 Notes 归属找回目录；已有批注但 Paper 丢失时拒绝另建一套。
- `src/core/layout-paths.ts` 将 `Papers/`、`Collections/`、`Papers.md` 设为新路径；集中保留 `文献/`、`分类/`、`文献列表.md` 的旧路径识别常量。分类登记已有旧路径时保留登记，不强制搬动旧导航页。
- 新布局在 Zotero 的直接/companion 写入适配器及 companion 接收端都拒绝旧根路径写入，包含文件创建、移动、资源和恢复文件；没有标记的 legacy 安装保留原行为。
- 迁移预检已接入 Obsidian `Literature migration / Preview`，识别受管目录、文件哈希及资源，报告目标占用、重复身份、嵌套目录、用户文件及异常资源；确认 UI 会重新核验快照并调用事务执行器。预检本身不写入，只有用户显式确认才会执行。
- 预检追加针对已识别文献目录的磁盘清点：发现索引未列出的隐藏文件、符号链接、硬链接、目标实际占用、文件消失或哈希变化时报告冲突；这是时点检查，不能取代执行时重新核验和持久停写。
- Zotero 存储写入适配器使用跨进程租约：取得租约前检查迁移锁，建租约后再次检查；迁移端先原子建立持久锁，再等待已开始的租约释放并复核队列/编辑器。这样覆盖“写入者先检查、迁移随后加锁”的竞态；同机可证明 PID 已退出的陈旧租约会安全回收，异机、未知主机或权限不确定的租约保守阻塞。
- 生产 companion 迁移入口先暂停并等待活动查询服务，确认相关队列和编辑器空闲，再创建事务；事务 ID 在任何 Vault 改动前持久化到 Obsidian 设置。持锁期间 companion 不消费写请求，Zotero 内容/分类写入口会被租约拒绝。失败或进程退出时保留锁，必须显式恢复或回滚后才能继续写。
- 追加式迁移日志已接入事务执行器，按序号和前序摘要校验，记录计划、快照、搬迁/回滚 intent 与结果。日志摘要用于检测意外损坏，不是认证机制，也不替代文件身份/hash 核验。
- 迁移备份已接入执行器：在 Vault 外、共享队列下按事务 ID 独占保存被识别的文献目录及扫描到的外部 Markdown 引用文件；按文件大小/hash 复核，再写 manifest 并回读校验。先写唯一临时快照目录，完整验证后原子发布；中断残留不会被误认为正式备份。该备份不是整个 Vault、`.obsidian` 配置或 PDF/附件仓库的全量备份。
- 目录移动、迁移标记、逐目录迁后快照和回滚均按持久日志推进；恢复时结合源/目标位置、身份与内容 hash 决定续做或暂停。回滚前若用户内容、外部引用、布局标记或目标状态与迁后基线不符，会拒绝覆盖并保留锁/备份供人工处理。
- 隐藏布局标记不依赖 Obsidian 的文件树缓存：companion 在限定路径内读取文件系统状态，使用临时文件和独占提交创建标记，拒绝符号链接/超大标记；模拟文件树不暴露标记时的幂等初始化和旧路径拒绝回归通过。该选择依据 [Obsidian Vault 文档](https://docs.obsidian.md/Plugins/Vault) 对可见文件与 Adapter 访问边界的说明。

## 开发验证

以下为自动化证据，不是实际 Zotero/Obsidian 桌面验收，也不是完整 L0–L9 已完成的结论。

| 项目                | 证据与结果                                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 分类传输往返        | `test:collection-queue` 使用真实临时文件系统和模拟 Zotero IOUtils：请求、写入、回执、显式 ACK、清理通过                                    |
| 写入后的回执丢失    | 删除回执后重试，不重复创建或改变内容                                                                                                       |
| 编辑器占用          | 不写入、不提前回执，解除后继续                                                                                                             |
| 用户内容/过期基线   | 用户区保留；旧基线请求产生冲突且原文件不变                                                                                                 |
| 配对、能力和路径    | 错代次、direct 模式、符号链接目录拒绝；未在外部测试目录产生文件                                                                            |
| ACK 顺序            | 只读取回执不会删除请求，显式确认后才清理                                                                                                   |
| 生产 companion 入口 | `test:companion-r3` 加入启用/停用分类接收、活动页延迟、创建/更新、用户内容与 ACK 检查，通过生产构建 bundle 的模拟 Vault 执行               |
| 原工作流            | 原 v2/v3 写入、移动/重放、资源、恢复/冲突、配对和单 owner 回归通过                                                                         |
| 文库范围与增量刷新  | `test:collection-scope`、`test:collection-source-snapshot`、`test:collection-service` 覆盖稳定文库范围、缓存校验、Paper 定向更新及失效回退 |
| 分类页移动重绑定    | `test:collection-path-registry`、`test:collection-navigation` 覆盖 companion 登记、来源侧核验、冲突保护和新路径提交                        |
| L0 合成布局夹具     | `test:library-layout-fixture` 校验 manifest 哈希、新旧布局隔离、分类页、唯一卡片身份、资源及只读迁移预检                                   |

`test:collection-navigation` 另已覆盖安全链接、登记持久化后发送、结果持久化后 ACK、两个检查点故障窗口和超出单批上限后的续跑。`test:collection-service` 编译实际 Zotero 生成服务，用模拟分类 API、真实临时文件和队列验证双分类生成、持久检查点、重复刷新、legacy 拒绝与来源失败保留。`test:b5-recovery`、`smoke:integration`、生产构建与包核验通过。

新布局的 `smoke:integration` 增补了独立临时 Vault/data：父笔记先导入、标题变化后新增批注、整目录移动、Paper 改名、独立笔记、旧路径写入拒绝和 Paper 丢失保护；另覆盖进程内停写、活动写入等待、失败和超时释放。`test:companion-r3` 增补生产 bundle 的空根初始化、幂等初始化、legacy 拒绝、旧路径迟到请求拒绝和新路径接受。`test:layout-migration` 覆盖只读预检、隐藏文件、符号链接、内容变化、目标占用及源快照校验。`test:migration-journal` 覆盖日志状态机与重放。新增 `test:migration-transaction` 使用真实临时目录验证迁移租约排空、同机陈旧租约清理/异机租约保留、原子备份发布、rename 后中断续跑、冲突安全回滚拒绝、回滚中断恢复及原文件 hash 保持。上述证据限自动化临时 Vault，不是主库迁移或真实双应用宿主签收。

临时测试由测试脚本生成并自行清理；未打开桌面测试应用，未读取主 Vault 正文、未替换主库插件、未移动 Zotero PDF 或主 Vault 文件。

2026-11-16 最终复核：`test:library-layout`、`test:library-layout-fixture`、全部 `test:collection-*`、`test:layout-migration`、`test:migration-journal`、`test:migration-transaction`、`smoke:integration`、`test:companion-r3`、`test:companion-safety`、`test:b5-recovery` 与图谱可见性测试通过。Zotero 生产构建/类型检查、Obsidian companion 构建、全量 ESLint、相关文件 Prettier 检查及 `verify:package` 通过。`fixture:library-layout` 已生成一份可人工检查的合成 Vault；夹具测试另会创建并清理独立临时副本，核对落盘 manifest 和所有文件哈希。

## 剩余工作与边界

以下是当前仍未完成的验收/交付工作；不再把已经实现并有自动回归的范围选择、Paper 增量更新、分类页路径重绑定或事务恢复写作“开发缺失”：

1. L0：建立并核验独立 L 隔离 Zotero profile、data、Obsidian Vault 和 queue；固定桌面版本、迁移前后清单及真实夹具。此前自动化使用临时目录，不等同于宿主隔离验收。
2. L1/L2/L4/L5/L7：实现与自动化回归已覆盖身份、路径、批注/Notes 归属、文库范围、分类导航刷新、Paper 增量更新和分类页重绑定；仍缺真实宿主中的新建/移动/改名/范围切换/重启组合验收。
3. L6：事务代码、跨进程停写、事务备份、持久日志、中断恢复及冲突安全回滚已有临时文件系统自动化证据；仍需在全新 L 隔离环境实际执行迁移、中断、重启恢复、冲突回滚和双端重启。该缺口关闭前，不应迁移主 Vault。
4. L8：100 分类/1000 文献/5000 卡片性能矩阵、压力和长时间稳定性尚未执行；真实 Obsidian 自动改链偏好、云同步冲突及双应用组合需要现场记录。
5. L9：隔离验收后冻结精确 XPI/companion 产物、核对 hash、更新安装/恢复说明并交付候选；不包含自动发布或主库迁移。

## 主库更新前核对（2026-11-16）

- 主 Vault 当前布局标记为 generation 2，未写 `literatureDirectory`，按兼容规则解析为旧 `文献/` 根；5 个受管 Paper 目录仍在该根下。
- 当前待安装候选：companion `main.js` SHA-256 为 `69ff86fe81ada64ac4572dadbc4783bb84e06566b54a5d0e53c02402b1db3f64`；Zotero XPI SHA-256 为 `23400fdd68c3f123d0b61edb1b8d6ec27a731644b3c3790e85a93c450c5a7cd0`。主端实际安装仍分别是旧 companion `f2de1cd4116e856ff32a242762ca444ac3b333272566edcab77d2d2da9a8d6e7` 和旧 XPI `d515a3c52832e57ebe9433b3783a7ff1e04317f8325afda0df4c5398703f8b48`；候选尚未安装。
- 只读预览映射这 5 个目录到 `Papers/`，涉及 103 个文件、306,746 字节，当前磁盘审计无冲突。此 CLI 预览没有 Obsidian `metadataCache.resolvedLinks`，因此没有覆盖 Vault 外部 Markdown 引用；实际迁移前必须在更新后的 Obsidian companion 预览 UI 中取得包含外链清单的快照。
- 本次没有移动、改写或备份提交主 Vault 内容，也没有替换主 Zotero XPI。更新 companion、更新主 Zotero 及执行迁移都须分别绑定到当前精确构建、当前预览和明确授权；旧哈希或旧中文目标预览不可复用。

本轮补充的自动化覆盖：分类 Notifier 过滤（批注修改不触发论文全量扫描、论文修改触发对账）、Obsidian 文件夹重命名后的查询子路径重索引、分类停用页/路径复用、迁移预览大清单分页、迁移事务故障恢复，以及可复现的新/旧布局合成夹具。不能把这些临时环境结果写成真实双应用签收。当前构建仍是开发候选，不应安装到主库。

## 工作树备份

开发中源码快照位于 `.scaffold/l-development-backup/source-after-collection-transport-20261115.tgz`；该快照包含当时的既有未提交改动，不含主库正文、运行 profile、queue 或密钥，也不是迁移前的用户数据备份。后续迁移仍必须独立备份目标 Vault 和对应索引。

## 主 Vault 迁移结果（2026-11-16）

- 用户批准的 Obsidian 预览范围为 `Zotero Literature/文献/` 下 5 个已识别论文目录，119 个文件、324.0 KiB；没有外部 Markdown 引用快照项。预览映射到 `Zotero Literature/Papers/`，未包含 PDF 或整个 Vault。
- Obsidian 事务执行器已提交迁移，插件提示 `Migration committed: 5 folders`。备份保存在 Vault 外的共享队列事务目录；出于隐私考虑，本报告不公开本机路径和事务 ID。
- 备份 `manifest.json` 回读结果为 119 个文件、0 个引用；迁后目标目录也为 119 个文件。对照备份与迁后 5 个目录逐项 `diff -qr` 均一致；旧 `Zotero Literature/文献/` 目录为空，尚保留为空目录。迁移没有改写论文或批注文件内容。
- 主 Obsidian companion `main.js` SHA-256 为 `69ff86fe81ada64ac4572dadbc4783bb84e06566b54a5d0e53c02402b1db3f64`，主 Zotero 安装的 XPI SHA-256 为 `23400fdd68c3f123d0b61edb1b8d6ec27a731644b3c3790e85a93c450c5a7cd0`；与已批准安装的英文目录候选一致。Obsidian 设置中的 `Collection navigation` 当前开启。
- 本次检查时运行的 Zotero 进程参数指向隔离 L-host profile/data，而非主 profile；因此主 Zotero 尚未发送分类来源快照，`Zotero Literature/Collections/` 还未生成。迁移本身只搬移文献目录，不会创建分类页。下一步需启动主 Zotero profile 并让配对/队列完成首次分类快照与 ACK，再核验 `Collections/` 页面及其 Paper 链接；不能把隔离库生成的分类数据复制到主 Vault。

以上结果覆盖本文档中早先标注“主库尚未迁移”的历史状态；隔离宿主测试记录仍有效，但不能代替主 Zotero 分类快照的真实验收。

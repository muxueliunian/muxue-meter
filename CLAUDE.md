# muxue-meter 开发规范

依据 Claude Code 自带的插件开发文档（`plugin-authoring` 技能的 `reference.md` 与 `claude-code.d.ts`）。API 处于早期阶段，以本机生成的 `claude-code.d.ts` 为准。

## 结构
- `.claude-plugin/plugin.json`：清单（name / version / description）
- `hooks/hooks.json`：`{ "modules": ["./register.js"] }`，只写一个模块路径
- `hooks/register.js`：导出 `register(on, options)`，所有逻辑都在这里
- `hooks/prices.js`：价格表，由 `scripts/update-prices.mjs` 生成，不要手改
- `scripts/update-prices.mjs`：解析官方价格页，重写 `hooks/prices.js` 并把 `plugin.json` 的补丁版本号加 1；页面有认不出的内容就报错、不写文件
- `scripts/recount.mjs`：按会话记录重算 0.7.11 之前的缓存写入价值和额度估算；不加 `--write` 只预览，写入前自动备份
- `types/index.d.ts`：`$.state` 的类型契约
- `tests/*.test.ts`：`claude plugin test .` 运行的测试
- `scripts/*.test.mjs`：两个脚本的测试，用 `node --test scripts/update-prices.test.mjs scripts/recount.test.mjs` 运行
- `.github/workflows/test.yml`：在 Windows / macOS / Linux 上跑 validate 和 test
- `.github/workflows/prices.yml`：每天运行更新脚本，有变化时推到 `auto/prices` 分支并开 PR

## API 约定
- hook 签名统一为 `($, e, next)`；不处理的事件必须 `return next(e)`
- 运行环境没有 DOM、没有 Node：访问外部一律通过 `$`（`$.fs` `$.env` `$.store` `$.clock`）
- `turn.step` 是流式事件，必须写成 `async function*`，每个 chunk 原样 `yield`
- 元素一律从 `$.ui.resolve(e)` 取，不要假设界面；terminal 与 desktop 支持的元素不同
- 宽度用格子数（Box `width`）控制；不要用 █ ░ 等宽度不固定的字符做布局
- 渲染树校验失败时，引擎会改画自己的默认内容（这块显示会消失）；改完要在 CLI 和 Desktop 两边都看
- 绘制时不能写状态；写操作放在按钮回调或其他事件里
- 模块变量在热重载后会重置；需要保留的界面状态应放 `$.state` / `$.store`

## 数据
- 持久数据放 `$.store`（`~/.claude/plugins/store/`），每个会话只写自己的 `s:<sessionId>` key
- 引擎把整个 store 存成一个文件、每次 set 都整份重写；写入后不久断电会留下全是 `\0` 的文件，之后引擎拒绝所有 `$.store` 调用。所以：
  - `$.store` 一律经 `storeGet` / `storeSet` / `storeKeys` / `storeDelete` 调用，失败记入 `storeErr` 并在界面提示，不要直接调用
  - 会话数据最多每 `FLUSH_MS`（30 秒）写一次，不要调高写入频率
  - 整个 store 的两份轮换备份放 `$CLAUDE_CONFIG_DIR` 或 `~/.claude` 下的 `muxue-meter-backup/`（不放引擎管理的 `plugins/` 下），最多每 30 分钟覆盖较旧的一份
  - 缺 `migrated` 的 store 视为被清空，先经 `ensureStore` 从备份恢复再做别的；读写 store 的定时任务要先走 `keepStore`，否则会把空 store 备份覆盖掉好的备份
  - 会话自己的已存 doc 没读到之前（`docLoaded` 为 false）不得写 `s:<sessionId>`；store 恢复后由 `loadDoc` 读出并把期间记录合并进去
- 账户只存 uuid 的 SHA-256 前 8 位，不存 uuid 原文；邮箱只存打码形式（`cfg.hints`），用作默认显示名
- `$.state` 的键必须在 `types/index.d.ts` 声明，且调用处的 ref 必须是字面量常量（不能经由辅助函数传入变量）
- 账户来源优先级：环境变量 `CLAUDE_CODE_ACCOUNT_UUID`（桌面版按会话注入）> `$CLAUDE_CONFIG_DIR/.claude.json`（设置了该变量的 CLI）> `~/.claude.json`（CLI 的 /login）
- 桌面版切换账户只影响之后新建的会话
- `$.store` 按插件名隔离：改 `plugin.json` 的 `name` 会读不到旧数据，必须写迁移（参考 `migrateStore`）
- 共享配置 `cfg` 只能经 `updateCfg` 修改（先读最新存储再改），避免多会话互相覆盖
- 路径只用 `/` 拼接，home 目录取 `USERPROFILE` 或 `HOME`，保证 Windows 与 macOS / Linux 都能用

## 价格
- 按模型 id 里的完整版本号精确匹配；表里没有的版本显示“无价格”，不要让它落到旧版本的价格上
- 官方页面删掉的模型保留在表里，历史用量还要用它计价

- 缓存写入分 5 分钟和 1 小时两档（价格数组第 3、5 项），行里的 `c1` 是 `cw` 中 1 小时档的部分。响应里带分档就用响应的，否则由 `cacheTtl` 按 Claude Code 的优先级推断；`turn.step` 带 `agentId` 的是 subagent

## 额度估算
- 限额读数在响应结束时才送到，但数值是响应开始时的：`at` 必须记响应开始的时间（`readingTime`），否则并行会话的旧读数会被当成提前重置
- 首尾两个桶按单笔花费（`s`）切分，不要整桶舍弃；其余桶的 `s` 由 `dropSpends` 清理
- 估算方法有变、旧估算不能再用时，把 `EST_V` 加 1

## 发版
- 版本号只在 `.claude-plugin/plugin.json` 的 `version`，插件运行时自己读取
- 更新检查读取 GitHub 默认分支上的 `plugin.json`（`UPDATE_URL`），所以推送到 main 即等于发布；未完成的改动不要推到 main
- 发现新版本时只提示，不自动更新（桌面版无法执行命令）

## 验证
- 改完先运行 `claude plugin validate .` 和 `claude plugin test .`
- 测试里被插件调用的 `$` 接口要在测试的 `on` 中应答，结果包成 `{ value: ... }`；每个用例在 terminal 和 desktop 两种界面各跑一遍
- 调试：`claude --plugin-dir . --debug`，被引擎拒绝的原因写在 debug 日志里
- 版本更新后用 `/plugin-types` 重新生成类型文件，不要手改 `claude-code.d.ts`

## Git
- commit message 不加 AI 署名、Co-Authored-By 或会话链接

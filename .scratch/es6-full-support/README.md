# ES2015 全面支持规划（dp-driven）

分支：`feat/es6-full-support`；方法：`zj-dp-driven`；日期：2026-12-05。

- **目标终态**：ES2015 语言用例（钉住版本 test262 的 `test/language` ES2015 子集，扣除明确裁定为范围外的项）在 VM 中与规范一致，
  未支持的形式给出编译期诊断，`docs/compatibility.md` 同步更新。
- **现状**：21,563 个 ES2015 语言变体，排除 native oracle 失败后 VM 通过率 96.00%；
  853 个 VM 失败中有 403 个与 eval/with 无关，可以直接修复。详见 [audit.md](audit.md)。
- **任务图**：8 个任务、25 个 ticket，见 [tasks.md](tasks.md)。
- **范围裁定**（F8，2026-12-05）：`with` 纳入；direct `eval`、`Function` 构造器、尾调用优化范围外，编译期诊断。
- **Spec**：[MoMeak9/script-vm-next#14](https://github.com/MoMeak9/script-vm-next/issues/14)（`ready-for-agent`）。
- **Tickets**：ES2015-01…21 = #16–#36（GitHub 原生 blocked-by 关系）。
  起点（无阻塞）：#16 `~`、#17 catch 解构、#18 审计命令、#19 for 初始化解构、#20 for-in/of TDZ、#21 生成器回退、
  #22 arguments、#23 数组字面量、#24 正则早期错误、#25 语句级早期错误、#26 全局语义决策（需人工审批）、#27 范围外诊断、#28 `with` 最小切片。
  后续：#29 基线扩展 ← #18；#30 NamedEvaluation ← #17；#31 全局语义实现 ← #26；#32 `with` 完整 ← #28；#33–#35 审计 ← #18；#36 收口 ← 全部修复。

## 文件

| 文件 | 性质 |
| --- | --- |
| `README.md`、`audit.md`、`tasks.md` | 规划语料，收尾时交 `/zj-docs-ontology` 治理（提升、提取或删除） |
| `probe/es2015-audit.mjs`、`probe/audit-failures.json` | 审计证据；K0 落地后由仓库内命令取代 |
| `dp_driven.sqlite`、`*.lock`、`*.events.jsonl`、`*.mmd`、`*.html` | 过程状态，不进 git，收尾时删除 |

## 复现审计

```sh
git -C <dir> init && git -C <dir> remote add origin https://github.com/tc39/test262.git
git -C <dir> sparse-checkout set test/language harness
git -C <dir> fetch --depth 1 --filter=blob:none origin 7ab7fafa0003f73fc85c1b95d88094d33f7eb8bd && git -C <dir> checkout FETCH_HEAD
pnpm build && node .scratch/es6-full-support/probe/es2015-audit.mjs <dir> "$PWD" /tmp/results.json
```

# ES2015 全面支持：任务图

状态图的第一层任务（T0–T7）与第二层 ticket（K0–K24）。证据见 [audit.md](audit.md)。
本页是交给 `/zj-to-spec` 的输入：顺序、依赖与验收条件以此为准；实时状态在 dp-driven carrier 中派生，不抄写到这里。

验收的统一口径：每个修复 ticket 都要 (1) 在 `src/__tests__/` 增加 native-vs-VM 回归用例，
(2) 让 `probe/audit-failures.json` 中对应用例在 `auto` 与 `full` 两种 runtime 下通过，
(3) 若该用例已在提交基线的 `pendingSemanticFixes` 中，同一评审中移出并更新 `docs/test262.md` 计数。

## T0 基线与审计基础设施 {#t0}

把一次性探测变成可重复的审计，并把基线从 219 文件扩到 ES2015 language 子集。

- **K0** 把 `probe/es2015-audit.mjs` 并入 `scripts/test262/` 作为非门禁命令（例如 `pnpm test:test262:audit`），
  接受外部 test262 检出路径与 `--runtime`，输出与 `artifacts/test262/report.json` 同构的报告。不下载、不进 CI 门禁。
- **K1** 测算全量子集在 CI（2 worker × 2 runtime × Node 20/22/24）上的时长，确定选择或分片策略。
- **K2** 扩展 `vendor/test262/manifest.json`：纳入当前通过的 ES2015 language 用例，排除 native oracle 失败用例，
  未修复用例逐条进 `pendingSemanticFixes`。依赖 K0、K1。

## T1 解构绑定缺陷 {#t1}

- **K3** catch 参数解构（F1）。`catch ({x})` / `catch ([x])` 及默认值、迭代器关闭、嵌套模式。约 150 变体。
- **K4** for 语句 init 中解构声明的迭代器路径崩溃（F2）：`states`/`slotKinds` 为 null、`null/undefined` 初值的错误类型、步进错误传播。
- **K5** for-in/for-of 头部 TDZ 环境与 `head-lhs-let` 栈溢出（F3）。

## T2 编译器正确性缺陷 {#t2}

- **K6** 一元 `~`（F4）：`UNARY_OPS` 增加编码、runtime 分发、BigInt 路径、回归测试。**最高优先级，最小改动。**
- **K7** 生成器 `prototype` 非对象时回退 `%GeneratorPrototype%`（F5）。
- **K8** 参数名为 `arguments` 的编译崩溃 `Duplicate declaration "_arguments"` 与 `typeof arguments`（F5）。
- **K9** 数组字面量元素用 CreateDataProperty 而不是赋值（F5）。
- **K10** catch 作用域内闭包的 `apply on undefined`、`arguments-object/10.6-11-b-1` 栈溢出（F5）。
- **K11** 绑定模式默认值与赋值目标的 NamedEvaluation，包括基线里已有的 `let/const fn-name-*` pending 项（F5）。
- **K12** arguments 对象的 `delete`、不可变性与属性特性（F5）。

## T3 早期错误 {#t3}

- **K13** RegExp 字面量模式的早期错误校验（58 变体），校验规则要与目标 ES 版本一致，并且不能拒绝合法的正则。
- **K14** 语句级早期错误（如 `continue` 指向非迭代标签）；`compileSource` 遇到 `import`/`export` 时报 parse 阶段的 `SYNTAX_ERROR`。

## T4 脚本全局环境语义 {#t4}

- **K15** 设计决策（ADR）：IIFE / ESM / CJS 产物下是否以及如何模拟 GlobalDeclarationInstantiation，
  包括顶层 `var`/函数是否成为全局对象属性、`delete` 不可配置绑定，以及 restricted global 的词法声明检查。需要权衡隔离性与模块产物的语义。
- **K16** 按 K15 落地实现（F7，约 25 变体）。依赖 K15。

## T5 eval / with 范围裁定 {#t5}

- **K17** 写 ADR 记录 Human 对 F8 的裁定，同时裁定尾调用优化（F9）的范围。依赖 F8（Human 外部裁定）。
- **K18** 不支持的形式给出明确的编译期诊断：strict 下 `with` 是 SyntaxError，sloppy 下是 `UNSUPPORTED_FEATURE`；
  direct `eval` 给出诊断，不再在运行时悄悄出错。依赖 K17。
- **K19** 若裁定纳入 `with`：实现对象环境记录（`Symbol.unscopables`、引用解析、赋值与 `typeof`）。依赖 K17。

## T6 覆盖面扩展 {#t6}

- **K20** 在 `full` runtime 下复跑审计，确认与 `auto` 结果一致。依赖 K0。
- **K21** 基于文件 API 的模块 harness，审计 `module-code/`、`import/`、`export/` 中的 ES2015 子集（731 文件）。
- **K22** 审计 VM 自有内建表面：生成器原型链、`GeneratorFunction`、函数 `length`/`name`/`toString`、arguments。依赖 K0。

## T7 对外声明与文档同步 {#t7}

- **K23** 更新 `docs/compatibility.md`、`docs/test262.md`、README 的 ES2015 声明与计数。依赖 K2 与所有修复/诊断 ticket。
- **K24** 修正 `CLAUDE.md` 的架构描述漂移：opcode 数量、各文件职责，以及 frontend 承担大部分 ES2015 desugar 的事实。交 `/zj-docs-ontology` 治理。

## 建议执行顺序

1. K6（`~`）→ K3（catch 解构）：缺陷最常见、修复面最小。
2. K0 → K1 → K2：先建立扩展基线，后续修复都以移出 pending 项作为验收。
3. T1/T2 其余 ticket 并行。T3 独立进行。
4. F8 裁定 → K17 → K18/K19。K15 → K16。
5. T6 扩展覆盖面，回灌新发现的 finding。
6. K23 收口。

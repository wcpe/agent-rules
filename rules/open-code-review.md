---
trigger: always_on
---

# Open Code Review 门禁规则（适用于所有仓库）

每个 PR 合并前必须经过 Open Code Review（ocr）审查。本规则统一使用 delegate 委托模式：零配置、宿主 agent 自己的模型执行分析，ocr CLI 提供文件选择/规则匹配/覆盖率护栏。

## 安装

```bash
npm install -g @alibaba-group/open-code-review
```

## 门禁流程（硬规则）

1. PR 就绪待审前，先 `git fetch` 再用远端 base 引用跑文件选择：`ocr delegate preview --from origin/<base分支>`（base 与 PR base 一致；**禁止裸写 master/main 本地引用**——本地引用陈旧会把无关 diff 卷进审查范围，实测 70 文件事故）。fork 场景 origin 指向 fork 时，改用上游远端引用（`git remote add upstream <上游>` 后 `upstream/<base>`），禁止拿 fork 的落后分支当基线。
2. 逐文件取审查规则：`ocr delegate rule <file1> <file2> ...`（preview 输出的未划线文件清单），按规则清单以审查者心态逐项核对 diff 与可达上下文。delegate 模式无 `ocr review` 命令可用——该命令属 native 模式，无 LLM 端点即报错，禁止调用。
3. 结果处置：
   - High/Critical 必须清零才可合并——修复后重跑确认消失。
   - Medium/Low 逐条处置：修复，或在合并总结/PR 评论写明驳回理由（误报/可接受代价），禁止静默忽略。
4. 审查记录写 `.tmp/ocr-result.md`（不入库）；审查结论在 PR 评论或合并正文留痕一句话，**必须标明所审 head SHA**——合并前 head 核对时据此证明 OCR 审的是最新提交，head 已变的须重审。
5. delegate 模式是宿主自审不是免检：审查时切换「审查者心态」专挑缺陷，严禁走形式输出零问题——零 findings 的大 diff 本身可疑，须核对 ocr 文件选择覆盖率输出确实覆盖了全部变更文件。

## 例外

- 纯文档/版本号 bump 豁免类提交（见 pr-workflow 豁免条款）不强制。
- dependabot 等机器人票不强制做 OCR（豁免的是 OCR 这一步；是否合并按 pr-workflow 与用户当次指令另行裁定，本规则不作合并许可）。

## 与其他审查的关系

ocr 不替代 Devin Review 与人工三轮复审，是叠加门禁：Devin Review 处理仓库语义与回归，ocr 处理缺陷模式（NPE/线程安全/注入等），三者全部通过才可合并。

# 稳定群会话绑定（Stable Shared-Chat Binding）

状态：**设计条目，未实现**
起因：`bc35fab` 已按异构审计结论回退（见该 revert 提交）。本文记录它试图解决的真实问题，
以及重做时必须满足的约束，避免同一个坑被第二次用"取最近一条"绕过去。

## 1. 问题

飞书普通群（非话题群）里，机器人的回复**不一定**开出原生话题。于是 `when_mentioned` 模式下
用户的后续 @ 消息**不带任何锚点**（无 `contextId` / `threadId` / `rootId`），
`findActiveFeishuContext()` 查不到已有绑定，直接落到 `new_mention_context`
——**每 @ 一次就新铸一个 context binding 和一个 Runtime Session**。

实测：群 `oc_1dc86ce4` 在 08:14–08:16 的两分钟内产生 4 条 thread binding。
用户体感是"它每次都失忆"，因为每一轮都在一个全新的会话里。

## 2. 被否决的做法

`bc35fab` 的做法是：无锚点的被 @ 消息 → 取该群 `last_active_at` 最新的一条 thread binding。

否决理由（异构审计 H2，已按值复核）：

- **无时间边界**。`getLatestImContextBinding` 只有 `ORDER BY last_active_at DESC`，
  没有任何 cutoff。三周前的 context 同样会被选中。
- **无生命周期边界**。`isUsableFeishuContextBinding` 只校验 workspace 归属，
  而 `agents` 表有 `status` / `completed_at` / `result_summary`，**一列都没查**
  ⇒ 已完成/已归档的 agent 必然可被复活。
- **用"最近"模拟"稳定"**。recency 是观测量，不是身份。

一处**不成立**的否决理由，记在这里以免被写进新设计：
"可能把另一个用户送进旧 agent"。群内跨用户共享上下文不是新越界——
`activation_mode=always` 按设计就是整群共享主上下文（见 `CLAUDE.md` §6.3），
且相关群当前均为 `audience_mode=owner_only`。**缺口在时间维度与 agent 生命周期，不在用户边界**，
因此新设计要补的是 TTL 与 status，而不是按用户分流。

## 3. 先定产品语义

重做之前必须先回答一个产品问题，两条路不能混：

| 语义 | 含义 | 代价 |
| --- | --- | --- |
| 一群一会话 | 普通群共享一个稳定会话，@ 只决定是否激活 | 与话题群的"每话题独立"不一致，需要说明何时分叉 |
| 话题隔离 | 每个根消息一个会话 | 普通群里机器人不开话题时，回到 §1 的爆炸 |

`CLAUDE.md` §6.3 目前描述的是后者（"首次 @ 消息作为根建立飞书话题和独立 Runtime Session"），
但它隐含假设"回复一定会开出原生话题"，而这个假设在普通群里不成立。
**语义定不下来之前不要写代码**——`bc35fab` 就是在语义未定时用实现细节替产品做了决定。

## 4. 若选"一群一会话"，实现约束

- 建**显式的 shared-chat binding**（`context_type` 新增一种，或独立表），
  由"该群当前会话"这个身份直接寻址，**不要借最近 thread 模拟**。
- 复用前必须同时满足：
  - `workspace_jid` 与 `agent.chat_jid` 匹配（现有校验，保留）
  - **agent 存活**：`status` 非终态、`completed_at IS NULL`
  - **TTL 未过期**：`last_active_at` 在可配置窗口内；超期显式开新会话，不静默沿用
- TTL 到期、agent 终止、用户显式 `/new` 都应走**同一条**"结束当前群会话"的路径，
  不要各自实现。
- 保留现有的**有锚点优先**顺序：带 `contextId`/`threadId`/`rootId` 的消息仍按锚点解析；
  shared binding 只服务真正无锚点的消息。
- 保留"回复旧消息链（有 rootId 无 threadId）新开会话"的既有行为，现有测试守着它。

## 5. 验收

- 普通群连续 @ N 次：**只产生 1 条 binding、1 个 Runtime Session**（当前是 N 个）
- TTL 过期后再 @：**开新会话**，且旧会话不被复活
- agent 已完成后再 @：**开新会话**
- 话题群不受影响：每个原生话题仍独立
- 回复旧消息链仍新开会话（回归）

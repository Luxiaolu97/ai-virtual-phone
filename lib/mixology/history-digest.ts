// lib/mixology/history-digest.ts
// 独家特调 · 长篇历史档案生成器。
//
// 把一局已经跑完的对话（session.turns 全量）从头按轮次总结成一份「前情档案」，
// 解决长篇对话里开头剧情被淡忘的问题。走全局默认 API（与特调出杯同一接口），
// 分三层：① 逐轮卡片 → ② 每 10 轮合并一卷 → ③ 全局提炼（含情感浓度与关系张力）。
//
// 设计约束：
// - 素材来自 session.turns 全量，与 historyLimit 无关——哪怕对局只回传最近 N 轮，
//   档案依然覆盖从第 1 轮到最后一轮。
// - 机括拿不到历史轮次、也不能自己调 AI（沙盒 CSP 断了出站），所以这件事必须在
//   宿主侧做，不能塞进机括。这也是本模块存在的理由。
// - 分批带进度回调；可中止；单批失败会重试一次，仍失败则清楚报错，不静默吞掉。
// - 所有总结要求「只依据已发生素材、零推测零补写」，团聚情感浓度是为了不干巴，
//   不是为了编造没发生的情绪。

import { sendLLMRequest } from "../chat-engine";
import type { LLMMessage } from "../llm-prompt-assembler";
import type { MixSession, MixTurn } from "./types";
import { resolveMixApiConfig } from "./engine";

/** 生成进度：给 UI 显示「第几层 / 第几批 / 共几批」 */
export type DigestProgress = {
    stage: "rounds" | "volumes" | "final";
    current: number;
    total: number;
    label: string;
};

export type DigestOptions = {
    /** 每批多少轮送一次模型；默认 8，小批次更稳、摘要更细 */
    batchSize?: number;
    /** 每多少轮合并成一卷；默认 10 */
    volumeSize?: number;
    /** 取消信号 */
    signal?: AbortSignal;
    /** 进度回调 */
    onProgress?: (progress: DigestProgress) => void;
};

/** 一轮 = 一次玩家发言 + 紧随其后的 AI 回复（最后可能是一条孤立玩家发言） */
type DigestRound = {
    index: number;
    timeLabel: string;
    userText: string;
    assistantText: string;
};

const fmtTime = (ts: number): string => {
    const d = new Date(ts);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** 把扁平 turns 配成"轮"：一条 user（可连续多条合并）后跟一条 assistant 即一轮 */
function pairRounds(turns: MixTurn[]): DigestRound[] {
    const rounds: DigestRound[] = [];
    let pendingUsers: string[] = [];
    let pendingTime = 0;
    for (const turn of turns) {
        if (turn.role === "user") {
            if (!pendingTime) pendingTime = turn.createdAt;
            if (turn.text.trim()) pendingUsers.push(turn.text.trim());
            continue;
        }
        // assistant：与前面攒的玩家发言配成一轮
        const start = pendingTime || turn.createdAt;
        rounds.push({
            index: rounds.length + 1,
            timeLabel: `${fmtTime(start)} - ${fmtTime(turn.createdAt)}`,
            userText: pendingUsers.join("\n") || "（无玩家发言）",
            assistantText: turn.text.trim() || "（空回复）",
        });
        pendingUsers = [];
        pendingTime = 0;
    }
    // 结尾若有孤立玩家发言（AI 尚未回复），单独成一轮，避免漏掉
    if (pendingUsers.length) {
        rounds.push({
            index: rounds.length + 1,
            timeLabel: `${fmtTime(pendingTime)} - （未回复）`,
            userText: pendingUsers.join("\n"),
            assistantText: "（本轮无 AI 回复）",
        });
    }
    return rounds;
}

/** 小结一轮文本，避免把整段原文塞进一次请求：卡片阶段每轮正文压到 1200 字 */
function clip(text: string, max: number): string {
    return text.length <= max ? text : `${text.slice(0, max)}…（本轮原文已截断，总结须基于可见部分，不得据此推测被略去的内容）`;
}

const SYSTEM_BASE = `你是一位严谨的剧情档案整理员，为长篇角色扮演整理"前情档案"，帮助后续对话不遗忘开头剧情。
铁律（违反即失败）：
1. 只依据提供的对话素材，禁止主观推测、情节延伸、补写未发生的内容。
2. 首次出现的人名、地名、特有称号、核心道具、关键情节要素加粗（用 ** **）。
3. 行文精炼、客观中立，不复述原文对白，用概述语句。
4. 必须完整保留：所有约定、承诺、信物交接、身份揭示、关键信息披露、关系定性变化——这类信息一个字都不能省，用 ★ 标在条目开头。`;

/** 第一层：逐轮单轮摘要 */
function roundPrompt(rounds: DigestRound[], charName: string): string {
    const body = rounds.map((r) => [
        `【第 ${r.index} 轮｜${r.timeLabel}】`,
        `玩家：${clip(r.userText, 1200)}`,
        `${charName}：${clip(r.assistantText, 1200)}`,
    ].join("\n")).join("\n\n");

    return `${SYSTEM_BASE}

任务：把下面每一轮压缩成一条"单轮摘要"，有几轮就输出几条，不得合并、不得遗漏、序号与输入一致。
每条严格按这个模板（总长 100 字以内，语言精炼）：
[序号] 时间：地点：[具体位置]
- 起因：简述触发事件或场景切入点
- 经过：核心互动、关键对白要点与行为（保留情绪色彩与语气，不要干巴巴地记流水账）
- 结果：直接后果、状态/关系变化

补充要求：
- 遇到约定、承诺、信物交接、身份揭示、关键信息披露、关系定性变化，在该条开头加 ★，并原样写清内容（可超出 100 字）。
- "经过"要留住这一轮的情感温度与关系张力：谁的态度软了/硬了、有没有试探、吃醋、试探边界、欲言又止、身体距离的拉近拉远等细腻变化，用一句话点出。没有就写"无显著情感变化"，不要硬编。
- 按时间严格排序，一条一行块，用空行分隔。只输出摘要本身，不要任何前言后语。

对话素材：
${body}`;
}

/** 第二层：每 10 轮合并成一卷（把单轮卡片聚合，保留不可遗忘项） */
function volumePrompt(cards: string, volumeIndex: number, from: number, to: number): string {
    return `${SYSTEM_BASE}

任务：把第 ${from}–${to} 轮的"单轮摘要"合并成一份"卷摘要"（第 ${volumeIndex} 卷）。这是滚动合并，不是重写历史。
输出格式：
【第 ${volumeIndex} 卷 · 第 ${from}–${to} 轮】
- 主线推进：这段时间剧情如何往前走（2-3 句）
- ★不可遗忘：把这段里所有带 ★ 的约定/承诺/信物/身份/关系变化逐条列出，原样保留
- 情感浓度：这段整体的情感基调与浓度（如"从试探转为黏着""高压对峙里第一次示弱"），点出最浓的 1-2 个瞬间
- 关系阶段：这一卷开头是什么关系阶段、结尾变成什么阶段（陌生/试探/亲近/依赖/占有/破裂等）
- 卷末关键状态：卷结束时必须延续下去的状态（谁欠谁一句话、某信物在谁手上、某约定待兑现等）

要求：只依据下面的单轮摘要，不新增事实；★ 项一条都不能丢；情感描述要有画面感但不编造。只输出卷摘要本身。

单轮摘要素材：
${cards}`;
}

/** 第三层：全局提炼 */
function finalPrompt(volumes: string, charName: string, userName: string, totalRounds: number): string {
    return `${SYSTEM_BASE}

任务：基于全部卷摘要，产出最终的"前情档案"，供后续每一轮对话常驻参考，防止长篇遗忘。
角色：${charName}；用户：${userName}；共 ${totalRounds} 轮。
档案必须包含且只包含以下三大块（用二级标题分块）：

## 一、不可遗忘的重要节点
- 关键事件 / 转折点：按时间顺序列出真正改变关系或推动主线的事件
- 约定与承诺：所有约定，无论大小，注明约定双方与内容
- 信物 / 地点 / 纪念日：所有具备情感或剧情锚定作用的物品、场所、日期
（此块内容一律加 ★，逐条列出，零遗漏）

## 二、情感浓度与关系张力
- 情感基调演变：从头到尾情绪浓度如何变化，分阶段描述
- 关系张力高光：最有张力/最浓烈的 3-5 个瞬间（对峙、示弱、心动、吃醋、边界试探、欲言又止等），点明当时两人各自的心态
- 未竟的情绪线索：还悬着没说破的话、没兑现的承诺、没解开的误会——这些是后续最该接续的钩子
（这一块是重点：要让人读得出这段关系的"味道"，拒绝流水账式干巴总结）

## 三、关系动态与人物演进
- 当前关系阶段：参照（陌生/试探/亲近/依赖/占有/破裂等）判断
- 关系定性：一句话精确定义当前关系状态
- 主要人物互动与关系演进：聚焦导致关系性质变化的显著互动、情感转折、权力位移或心理状态变化；若有第三方角色介入，说明其作用与影响

行文规范：精炼陈述，不复述对白；首次出现的人名/地名/称号/道具加粗；客观中立、条理清晰；所有结论严格依据卷摘要，禁止推测或补写。只输出档案正文。

卷摘要素材：
${volumes}`;
}

/** 单次调用：带一次重试；可中止 */
async function callModel(config: NonNullable<ReturnType<typeof resolveMixApiConfig>>, system: string, user: string, meta: { characterName: string; userName: string }, signal?: AbortSignal): Promise<string> {
    const messages: LLMMessage[] = [
        { role: "system", content: system, _debugMeta: { marker: "mixology_digest_system" } },
        { role: "user", content: user, _debugMeta: { marker: "mixology_digest_input" } },
    ];
    const options = {
        appId: "mixology",
        appTags: ["mixology", "digest"],
        skipOutputRegex: true,
        skipTimestampStrip: true,
        signal,
    };
    const attempt = async () => (await sendLLMRequest(config, null, messages, [], meta, options)).trim();
    try {
        const out = await attempt();
        if (out) return out;
        throw new Error("模型返回空内容");
    } catch (first) {
        if (signal?.aborted) throw first;
        // 重试一次：长文本摘要偶发超时/限流，重试一次成功率明显更高
        const out = await attempt();
        if (out) return out;
        throw first;
    }
}

export type DigestResult = {
    /** 最终档案正文 */
    text: string;
    /** 覆盖轮数 */
    rounds: number;
    /** 生成时间 */
    generatedAt: number;
};

/**
 * 为一局生成前情档案。返回档案文本，由调用方决定存到哪里（默认存进 session.historyDigest）。
 */
export async function generateHistoryDigest(session: MixSession, options: DigestOptions = {}): Promise<DigestResult> {
    const config = resolveMixApiConfig();
    if (!config) throw new Error("没有可用的 API 配置，无法生成档案。请先在设置里配好接口。");

    const batchSize = Math.max(2, Math.floor(options.batchSize ?? 8));
    const volumeSize = Math.max(2, Math.floor(options.volumeSize ?? 10));
    const rounds = pairRounds(session.turns);
    if (rounds.length === 0) throw new Error("这一局还没有可总结的对话轮次。");

    const meta = { characterName: session.charName || "角色", userName: session.userName || "你" };
    const batches = Math.ceil(rounds.length / batchSize);

    // 第一层：逐轮卡片
    const allCards: string[] = [];
    for (let b = 0; b < batches; b += 1) {
        if (options.signal?.aborted) throw new DOMException("已取消", "AbortError");
        options.onProgress?.({ stage: "rounds", current: b + 1, total: batches, label: `逐轮摘要 · 第 ${b + 1}/${batches} 批` });
        const slice = rounds.slice(b * batchSize, (b + 1) * batchSize);
        const cards = await callModel(config, SYSTEM_BASE, roundPrompt(slice, meta.characterName), meta, options.signal);
        allCards.push(cards);
    }

    // 第二层：每 volumeSize 轮合并一卷
    const cardText = allCards.join("\n\n");
    const volumeCount = Math.ceil(rounds.length / volumeSize);
    const volumes: string[] = [];
    for (let v = 0; v < volumeCount; v += 1) {
        if (options.signal?.aborted) throw new DOMException("已取消", "AbortError");
        options.onProgress?.({ stage: "volumes", current: v + 1, total: volumeCount, label: `分段合并 · 第 ${v + 1}/${volumeCount} 卷` });
        const from = v * volumeSize + 1;
        const to = Math.min((v + 1) * volumeSize, rounds.length);
        const summary = await callModel(config, SYSTEM_BASE, volumePrompt(cardText, v + 1, from, to), meta, options.signal);
        volumes.push(summary);
    }

    // 第三层：全局提炼
    if (options.signal?.aborted) throw new DOMException("已取消", "AbortError");
    options.onProgress?.({ stage: "final", current: 1, total: 1, label: "全局提炼 · 生成前情档案" });
    const body = await callModel(config, SYSTEM_BASE, finalPrompt(volumes.join("\n\n"), meta.characterName, meta.userName, rounds.length), meta, options.signal);

    const header = [
        `# 前情档案（截至第 ${rounds.length} 轮 · ${new Date().toLocaleString("zh-CN")}）`,
        "> 本档案由历史对话逐轮总结生成，供后续每轮常驻参考。只记录已发生的事实。",
    ].join("\n");
    return { text: `${header}\n\n${body}`, rounds: rounds.length, generatedAt: Date.now() };
}

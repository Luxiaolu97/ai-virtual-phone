// lib/memory-import.ts
//
// 记忆一键导入 · 把「按轮次总结的剧情记忆」文本切分成一条条可写入的记忆。
// 纯函数：只做「文本 → 结构化条目」，不碰 IndexedDB、不碰 UI，便于单独校验。
//
// 支持三类输入（按优先级自动识别）：
//   1. 本 App 导出的记忆归档（### [日期] 核心记忆/长期记忆 + 正文）——保留类型与日期
//   2. 按轮次/卷总结的剧情记忆（[序号] 时间地点、第N轮、【第X卷】、## 标题 等）——每块一条
//   3. 兜底：按空行分段
// 只保留有意义的块，过长截断、过短丢弃、内容去重。

export type ImportedMemoryType = "long_term" | "core";

export type ParsedMemory = {
    /** 正文（已清理首尾空白、去掉纯装饰行） */
    content: string;
    /** 推断的类型：从归档标签识别，否则由调用方的默认类型决定 */
    type?: ImportedMemoryType;
    /** 从文本里解析出的日期（ISO yyyy-mm-dd），解析不到则 undefined */
    date?: string;
    /** 这块原本的标题/序号，用于预览展示 */
    label?: string;
};

export type MemoryImportResult = {
    entries: ParsedMemory[];
    /** 识别到的格式，便于 UI 提示 */
    format: "archive" | "rounds" | "paragraphs" | "empty";
    /** 被跳过的块数量（太短/重复/装饰行） */
    skipped: number;
    /** 是否检测到归档里的类型标签 */
    hasTypeLabels: boolean;
};

/** 单条记忆正文上限（字符）。超长截断，避免一条撑爆注入预算。 */
const MAX_ENTRY_CHARS = 1200;
/** 少于这个字符数的块视为噪声丢弃。 */
const MIN_ENTRY_CHARS = 6;

/** 把全角冒号/括号等统一，便于匹配；不改正文内容本身。 */
function normalizeLine(line: string): string {
    return line.replace(/\r/g, "").trimEnd();
}

/** 尝试从一行文字里提取 yyyy-mm-dd / yyyy年m月d日 / yyyy.m.d。 */
function extractDate(line: string): string | undefined {
    let m = line.match(/(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})/);
    if (!m) m = line.match(/(20\d{2})年(\d{1,2})月(\d{1,2})日/);
    if (!m) return undefined;
    const y = m[1];
    const mo = m[2].padStart(2, "0");
    const d = m[3].padStart(2, "0");
    return `${y}-${mo}-${d}`;
}

/** 从「### [2024-05-01] 核心记忆」这类归档标题里取类型和日期。 */
function parseArchiveHeading(line: string): { date?: string; type?: ImportedMemoryType } | null {
    const m = line.match(/^#{1,4}\s*\[([^\]]+)\]\s*(核心记忆|长期记忆)/);
    if (!m) return null;
    const date = extractDate(m[1]);
    const type: ImportedMemoryType = m[2] === "核心记忆" ? "core" : "long_term";
    return { date, type };
}

/**
 * 判断一行是不是「条目起始标题」。
 * 覆盖：## 标题 / ### 标题 / [序号] / 第N轮 / 第N条 / 【第X卷·第N–M轮】 / 【第X卷】 / 序号. / 序号、
 */
function isBlockHeading(line: string): boolean {
    const s = normalizeLine(line);
    if (!s) return false;
    if (/^#{1,4}\s+\S/.test(s) && !/^#{1,4}\s*\[[^\]]+\]\s*(核心记忆|长期记忆)/.test(s)) return true;
    // 注意下面几条不要误伤正文里以数字开头的话——要求标题较短。
    if (s.length > 60) return false;
    if (/^\[[^\]]{1,40}\]/.test(s)) return true;           // [12] 2024/05/01 ...
    if (/^第\s*\d+\s*[轮条章节卷]/u.test(s)) return true;   // 第 12 轮 / 第3卷
    if (/^【[^】]{1,40}】/.test(s)) return true;             // 【第 1 卷 · 第 1–10 轮】
    if (/^\d+\s*[.、．)）]\s*\S/.test(s)) return true;       // 1. xxx / 1、xxx
    return false;
}

/** 去掉一份文本里常见但不属于记忆正文的装饰行。 */
function cleanBody(lines: string[]): string {
    const kept = lines
        .map((l) => normalizeLine(l))
        .filter((l) => {
            if (!l) return false;
            // 分隔线、纯标记、元信息行
            if (/^[-*_=]{3,}$/.test(l)) return false;
            if (/^(导出时间|导出范围|分组方式|内容说明)[：:]/.test(l)) return false;
            return true;
        });
    return kept.join("\n").trim();
}

function pushEntry(
    out: ParsedMemory[],
    bodyLines: string[],
    meta: { type?: ImportedMemoryType; date?: string; label?: string },
    seen: Set<string>,
): void {
    const content = cleanBody(bodyLines);
    if (content.length < MIN_ENTRY_CHARS) return;
    // 去重：用去掉所有空白后的前 200 字做指纹
    const fingerprint = content.replace(/\s+/g, "").slice(0, 200);
    if (seen.has(fingerprint)) return;
    seen.add(fingerprint);
    out.push({
        content: content.length > MAX_ENTRY_CHARS ? content.slice(0, MAX_ENTRY_CHARS) + "…" : content,
        type: meta.type,
        date: meta.date,
        label: meta.label,
    });
}

/**
 * 解析导入文本。自动识别格式并按最细粒度切分。
 */
export function parseMemoryImport(rawText: string): MemoryImportResult {
    const text = (rawText || "").replace(/\r\n?/g, "\n");
    if (!text.trim()) return { entries: [], format: "empty", skipped: 0, hasTypeLabels: false };

    const lines = text.split("\n");
    const seen = new Set<string>();
    const entries: ParsedMemory[] = [];
    let format: MemoryImportResult["format"] = "paragraphs";
    let hasTypeLabels = false;
    let skipped = 0;

    // ── 路径 1：本 App 归档格式 ──
    const archiveHeadingCount = lines.filter((l) => parseArchiveHeading(l)).length;
    if (archiveHeadingCount > 0) {
        format = "archive";
        hasTypeLabels = true;
        let cur: { type?: ImportedMemoryType; date?: string; label: string; lines: string[] } | null = null;
        const flush = () => {
            if (!cur) return;
            const before = entries.length;
            pushEntry(entries, cur.lines, { type: cur.type, date: cur.date, label: cur.label }, seen);
            skipped += before === entries.length ? 1 : 0;
        };
        for (const line of lines) {
            const parsed = parseArchiveHeading(line);
            if (parsed) {
                flush();
                cur = { type: parsed.type, date: parsed.date, label: normalizeLine(line), lines: [] };
                continue;
            }
            if (cur) cur.lines.push(line);
        }
        flush();
        return { entries, format, skipped, hasTypeLabels };
    }

    // ── 路径 2：按轮次/卷/标题的结构化总结 ──
    const headingCount = lines.filter((l) => isBlockHeading(l)).length;
    if (headingCount > 0) {
        format = "rounds";
        let cur: { label: string; date?: string; lines: string[] } | null = null;
        const flush = () => {
            if (!cur) return;
            const bodyText = cleanBody(cur.lines);
            if (!bodyText) { skipped += 1; return; }
            // 标题本身也带信息（如「[12] 2024/05/01 地点：xxx」），并进正文首行。
            const combined = [cur.label, bodyText].join("\n");
            const before = entries.length;
            pushEntry(entries, [combined], { date: cur.date, label: cur.label }, seen);
            skipped += before === entries.length ? 1 : 0;
        };
        for (const line of lines) {
            if (isBlockHeading(line)) {
                flush();
                cur = { label: normalizeLine(line), date: extractDate(line), lines: [] };
                continue;
            }
            if (cur) cur.lines.push(line);
            // 标题之前的前言（如「# 标题」后的说明）忽略，避免混入第一条
        }
        flush();
        if (entries.length) return { entries, format, skipped, hasTypeLabels };
    }

    // ── 路径 3：兜底——按空行分段 ──
    const paragraphs = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    for (const para of paragraphs) {
        const before = entries.length;
        pushEntry(entries, para.split("\n"), { date: extractDate(para), label: undefined }, seen);
        skipped += before === entries.length ? 1 : 0;
    }
    format = entries.length ? "paragraphs" : "empty";
    return { entries, format, skipped, hasTypeLabels };
}

/** 把解析出的条目转成写入用的 createdAt：优先解析出的日期，否则用给定的导入时间。 */
export function importedCreatedAt(entry: ParsedMemory, fallback: Date): string {
    if (entry.date) {
        const t = Date.parse(`${entry.date}T12:00:00`);
        if (!Number.isNaN(t)) return new Date(t).toISOString();
    }
    return fallback.toISOString();
}

import type { MixSession, MixTurn } from "./types";
import { mixTurnEncoreBlocks, mixTurnTicketBlocks } from "./types";

/**
 * 独家特调 · 对局剧情导出
 *
 * 把一整局对话转成一份人类可读、也方便整段喂给 AI 的 Markdown 存档。
 * 数据全部取自 session.turns（与 historyLimit 无关——存储永远是完整的），
 * 每轮导出：玩家发言 / 角色正文 / 状态栏原文 / 小剧场原文。
 *
 * 只做「数据 → 文本」这一件事，不碰下载、不碰 UI，便于单独校验。
 */

/** 毫秒时间戳 → YYYY/MM/DD HH:mm（本地时区）；无值返回空串。 */
function formatTime(ts: number | undefined): string {
    if (!ts || !Number.isFinite(ts)) return "";
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 导出文件名里的时间戳：YYYYMMDD_HHmm */
function fileStamp(d: Date): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
}

/** 清掉文件名里在各平台非法的字符。 */
function safeFileNamePart(name: string): string {
    const cleaned = name.replace(/[\\/:*?"<>|\r\n\t]/g, "_").trim();
    return cleaned || "角色";
}

/** 导出文件名，如「黄天纵_剧情记录_20261211_2151.md」 */
export function sessionExportFileName(session: MixSession, now: Date = new Date()): string {
    return `${safeFileNamePart(session.charName || "角色")}_剧情记录_${fileStamp(now)}.md`;
}

/**
 * 把一块原文规整成可写进 Markdown 的文本：
 * 去掉首尾空行；块内如果已经带 [状态栏]/[小剧场] 壳则原样保留（不重复加标题）。
 */
function blockText(raw: string | undefined): string {
    return (raw || "").replace(/^\s+|\s+$/g, "");
}

/**
 * 生成整局剧情的 Markdown 存档（完整版）。
 *
 * 结构：
 *   # {角色} · 剧情记录
 *   > 元信息（角色/玩家/轮数/消息数/导出时间）
 *   ---
 *   ## 第 N 轮 · {角色/你} · {时间}
 *   [状态栏] ... [/状态栏]
 *   正文
 *   [小剧场] ... [/小剧场]
 */
export function buildSessionMarkdown(session: MixSession, exportedAt: Date = new Date()): string {
    const charName = session.charName || "角色";
    const userName = session.userName?.trim() || "你";
    const playerTurns = session.turns.filter((t) => t.role === "user").length;
    const lines: string[] = [];

    lines.push(`# ${charName} · 剧情记录`);
    lines.push("");
    lines.push(`> **角色**：${charName}`);
    lines.push(`> **玩家**：${userName}`);
    lines.push(`> **轮数**：${playerTurns} 轮（按玩家发言计）`);
    lines.push(`> **消息数**：${session.turns.length} 条`);
    lines.push(`> **导出时间**：${formatTime(exportedAt.getTime())}`);
    if (session.historyDigest) {
        lines.push(`> **前情档案**：本局曾生成前情档案（含常驻摘要），正文以本记录为准。`);
    }
    lines.push("");
    lines.push("---");
    lines.push("");

    session.turns.forEach((turn: MixTurn, i: number) => {
        const who = turn.role === "user" ? userName : charName;
        const time = formatTime(turn.createdAt);
        lines.push(`## 第 ${i + 1} 条 · ${who}${time ? ` · ${time}` : ""}`);
        lines.push("");

        if (turn.role === "assistant") {
            // 状态栏：每块原文独立成段；老数据用 ticketRaw，新数据用 ticketRaws
            const tickets = mixTurnTicketBlocks(turn)
                .map((b) => blockText(b.raw))
                .filter(Boolean);
            for (const raw of tickets) {
                lines.push("[状态栏]");
                lines.push(raw);
                lines.push("[/状态栏]");
                lines.push("");
            }
        }

        // 正文（assistant 侧已剥离小票/小剧场块，这里就是纯剧情正文）
        const text = blockText(turn.text);
        if (text) {
            lines.push(text);
            lines.push("");
        }

        if (turn.role === "assistant") {
            // 小剧场：同样按块导出
            const encores = mixTurnEncoreBlocks(turn)
                .map((b) => blockText(b.raw))
                .filter(Boolean);
            for (const raw of encores) {
                lines.push("[小剧场]");
                lines.push(raw);
                lines.push("[/小剧场]");
                lines.push("");
            }
        }

        lines.push("---");
        lines.push("");
    });

    return lines.join("\n");
}

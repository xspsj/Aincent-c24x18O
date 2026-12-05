// lib/floatmark-deep-review.ts
// 迁移后的可选深度整理：角色通读全部已迁移记忆的摘要，提炼出若干条凝练认知，
// 作为新增记忆写入（trigger: "review"），不覆盖、不删除原始数据。
//
// 和 floatmark-generator.ts 的核心生成函数不同：那个是"判断一件新事值不值得记"，
// 单条输入单条（或不）输出；这个是"回顾一堆旧事，提炼几条结论"，全量输入、
// 多条输出，提示词和输出解析都不同，但调用 LLM 的底层方式一致。

import type { Character } from "./character-types";
import type { FloatmarkIndexEntry } from "./floatmark-types";
import { resolveAuxiliaryApiConfig } from "./settings-storage";
import { simpleLLMCall } from "./api-helpers";

export type ReviewedMemory = {
    content: string;
    reflection: string;
    importance: number;
    emotionIntensity: number;
    tags: string[];
};

export type DeepReviewResult =
    | { ok: true; memories: ReviewedMemory[] }
    | { ok: false; error: string };

const REVIEW_MIN_IMPORTANCE = 7; // 整理出的认知级记忆保底重要度，低于模型打分时取这个

function resolvePersonaSummary(character: Character): string {
    if (character.briefPersona && character.briefPersona.trim()) return character.briefPersona.trim();
    return character.persona?.trim() || "（暂无人设描述）";
}

function buildReviewPrompt(character: Character, personaSummary: string, entries: FloatmarkIndexEntry[]): string {
    const memoryLines = entries
        .map(e => `- ${e.summary}`)
        .join("\n");

    return [
        `你是 ${character.name}。`,
        `你的性格与背景：${personaSummary}`,
        "",
        "以下是你记忆里的全部往事（摘要形式，按时间顺序）：",
        memoryLines,
        "",
        `请你以 ${character.name} 的视角，静下心来通读这些往事，像是在某个安静的时刻回顾自己这段时间的经历，`,
        "从中提炼出几条真正重要、值得长久记在心里的认知——可以是对一个人的理解、一段关系的性质、一个反复出现的模式或习惯、一件影响深远的事。",
        "",
        "要求：",
        "- 不要简单复述某一条往事，要跨越多条往事去归纳、提炼",
        "- 提炼出 2 到 5 条即可，宁缺毋滥，不要为了凑数而牵强归纳",
        "- 每条认知都应该是你现在依然会这么想、不会轻易改变的结论",
        "",
        "只输出以下 JSON 数组，不要输出任何多余文字、不要用 Markdown 代码块包裹：",
        "[",
        "  {",
        '    "content": "用第三人称客观描述这条认知的内容",',
        '    "reflection": "用你自己的第一人称，写下你是怎么想的，口语化、像心里话，不要写成书面语或总结报告",',
        '    "importance": 0到10的数字（诚实打分，不用考虑门槛）,',
        '    "emotionIntensity": 0到10的数字（诚实打分，不用考虑门槛）,',
        '    "tags": ["1到4个简短关键词"]',
        "  }",
        "]",
    ].join("\n");
}

function parseReviewOutput(raw: string): DeepReviewResult {
    const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
    let parsed: unknown;
    try {
        parsed = JSON.parse(cleaned);
    } catch {
        return { ok: false, error: "模型输出不是合法 JSON: " + cleaned.slice(0, 200) };
    }
    if (!Array.isArray(parsed)) {
        return { ok: false, error: "模型输出不是一个 JSON 数组" };
    }
    const clamp010 = (v: unknown): number => {
        const n = typeof v === "number" ? v : Number(v);
        if (Number.isNaN(n)) return 0;
        return Math.max(0, Math.min(10, n));
    };
    const memories: ReviewedMemory[] = parsed
        .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
        .map(item => ({
            content: typeof item.content === "string" ? item.content.trim() : "",
            reflection: typeof item.reflection === "string" ? item.reflection.trim() : "",
            importance: Math.max(REVIEW_MIN_IMPORTANCE, clamp010(item.importance)),
            emotionIntensity: clamp010(item.emotionIntensity),
            tags: Array.isArray(item.tags)
                ? item.tags.filter((x): x is string => typeof x === "string").slice(0, 4)
                : [],
        }))
        .filter(m => m.content.length > 0);

    return { ok: true, memories };
}

/**
 * 执行一次深度整理：通读该角色全部记忆摘要，提炼若干条认知。
 * 调用方负责把结果转换成 FloatmarkIndexEntry/FloatmarkMemory（trigger: "review"）并推送。
 */
export async function runDeepReview(character: Character, allEntries: FloatmarkIndexEntry[]): Promise<DeepReviewResult> {
    if (allEntries.length === 0) {
        return { ok: false, error: "没有可供回顾的记忆" };
    }

    const apiConfig = resolveAuxiliaryApiConfig("floatmarkApiConfigId");
    if (!apiConfig) {
        return { ok: false, error: "未配置浮痕 API（请在设置 → 配置绑定 → 辅助API绑定中设置，或配置全局默认 API）" };
    }

    const personaSummary = resolvePersonaSummary(character);
    const prompt = buildReviewPrompt(character, personaSummary, allEntries);

    const result = await simpleLLMCall(
        apiConfig,
        [{ role: "user", content: prompt }],
        { temperature: 0.7, label: `浮痕深度整理·${character.name}` },
    );

    if (!result.content) {
        return { ok: false, error: result.error || "LLM 返回了空内容" };
    }
    if (result.wasTruncated) {
        return { ok: false, error: "整理结果疑似被截断，请稍后重试或提高模型输出上限" };
    }

    return parseReviewOutput(result.content);
}

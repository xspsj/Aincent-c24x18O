// lib/floatmark-generator.ts
// 浮痕的核心生成函数：给定角色上下文 + 一段新发生的内容，判断是否值得记住，
// 值得的话产出结构化的记忆（事实描述 + 主观心境 + 评分 + 关联旧记忆 + 标签）。
//
// 这是第六步所有场景的共用底层：自主冲动判断、兜底结算总结、迁移后深度整理，
// 都调用这同一个函数，只是喂给它的"新发生的内容"和候选记忆不同。
//
// 调用方式对齐 memory-summarizer.ts：走 resolveAuxiliaryApiConfig("floatmarkApiConfigId")
// + simpleLLMCall，不走沙盒 APP 的 AiPhone.ai.generate（那是给自定义 APP 用的 SDK，
// 浮痕是宿主内置代码）。

import type { Character } from "./character-types";
import type { FloatmarkIndexEntry } from "./floatmark-types";
import { resolveAuxiliaryApiConfig } from "./settings-storage";
import { simpleLLMCall } from "./api-helpers";
import { rankByActivation } from "./floatmark-activation";

export type CandidateMemory = {
    id: string;
    summary: string;
};

export type GenerationInput = {
    character: Character;
    /** 本次待评估的新内容：一段对话摘录、一段短期记忆事件流文本等 */
    newContent: string;
    /** 该角色当前全部记忆索引，用于挑选候选关联记忆（活跃度 + 标签双通道） */
    allEntries: FloatmarkIndexEntry[];
};

export type GeneratedMemory = {
    shouldRecord: boolean;
    content?: string;
    reflection?: string;
    importance?: number;
    emotionIntensity?: number;
    relatedMemoryIds?: string[];
    tags?: string[];
    /** 独立于 shouldRecord 的另一个判断维度，没提取到事实时为 undefined */
    fact?: ExtractedFact;
};

/**
 * 从这段内容里顺带提取出的一条持续性事实（生日/纪念日/忌口/偏好），和
 * "这件事值不值得记"是完全独立的判断维度——一段话可能同时命中事件记忆和
 * 事实提取，也可能事件判断是 false 但事实命中（平淡地提一句"我不吃香菜"，
 * 这事本身不够重要到记一条事件，但这个事实该记）。
 *
 * 只负责"提取"，不管这个事实是否已经存在于记忆库里——查重/覆盖逻辑在
 * 6-5c 里由调用方接入，这里保持单一职责方便独立验证提取准不准。
 */
export type ExtractedFact = {
    content: string;
    factKind: "constant" | "preference";
    tags: string[];
};

export type GenerationResult =
    | { ok: true; memory: GeneratedMemory }
    | { ok: false; error: string };

const ACTIVATION_CANDIDATE_COUNT = 6;
const TAG_MATCH_CANDIDATE_COUNT = 6;
const MAX_TOTAL_CANDIDATES = 10;

/**
 * 候选关联记忆：活跃度最高的几条（最近常想到的）+ 标签命中新内容文本的几条
 * （可能相关但当前不活跃、已经沉下去的旧事），两路去重合并，封顶 10 条。
 * 只给 summary，不给完整正文，控制这次调用的体量。
 *
 * 事实类记忆（type === "fact"）不参与这里的挑选——它不衰减、没有"活跃度"这个
 * 排序依据，混进活跃度排名没有意义；事实记忆的查重候选走独立的逻辑（见 6-5c）。
 */
function pickCandidateMemories(allEntries: FloatmarkIndexEntry[], newContent: string): CandidateMemory[] {
    const eventEntries = allEntries.filter(e => e.type !== "fact");
    const ranked = rankByActivation(eventEntries).slice(0, ACTIVATION_CANDIDATE_COUNT);
    const activeIds = new Set(ranked.map(r => r.entry.id));

    const tagMatched = eventEntries
        .filter(e => !activeIds.has(e.id))
        .filter(e => e.tags.some(tag => tag && newContent.includes(tag)))
        .slice(0, TAG_MATCH_CANDIDATE_COUNT);

    const combined = [...ranked.map(r => r.entry), ...tagMatched].slice(0, MAX_TOTAL_CANDIDATES);
    return combined.map(e => ({ id: e.id, summary: e.summary }));
}

function resolvePersonaSummary(character: Character): string {
    if (character.briefPersona && character.briefPersona.trim()) return character.briefPersona.trim();
    return character.persona?.trim() || "（暂无人设描述）";
}

function buildPrompt(character: Character, personaSummary: string, candidates: CandidateMemory[], newContent: string): string {
    const candidateLines = candidates.length > 0
        ? candidates.map(c => `- [${c.id}] ${c.summary}`).join("\n")
        : "（暂无过去的记忆可参考）";

    return [
        `你是 ${character.name}。`,
        `你的性格与背景：${personaSummary}`,
        "",
        "以下是你过去印象最深、或最近常常想起的一些事（仅供参考判断是否有关联，不代表你记忆的全部）：",
        candidateLines,
        "",
        "刚才发生了这件事：",
        newContent,
        "",
        `请你以 ${character.name} 的视角做两个完全独立的判断：`,
        "",
        "【判断一】这件事对你来说重不重要、情绪波动大不大，决定要不要把它记在心里（shouldRecord）。",
        "判断标准（请严格把关，大部分日常对话都不需要记录）：",
        "- 只有真正重要的事件（纪念日、重大承诺、关系里程碑、深刻的误会或和解）才值得记录",
        "- 或者即使事情本身不算大，但让你情绪产生强烈波动（委屈、感动、愤怒、狂喜）的，也值得记录",
        "- 普通的日常寒暄、重复的话题、无关紧要的碎碎念，不要记录",
        "",
        "【判断二】这段内容里有没有透露出一个关于对方（用户）的持续性事实（fact）——",
        "这和判断一完全独立：这件事可能不重要到需要记一条事件，但可能顺带提到了一个值得记住的事实；",
        "也可能这件事很重要，但没有提到任何新事实。两边互不影响，各自诚实判断。",
        "只有以下两类才算事实，不要把一次性的心情/状态当成事实：",
        "- constant（恒定事实）：几乎不会变的信息，如生日、纪念日、籍贯、过敏源、血型",
        "- preference（可变偏好）：大概率稳定但理论上可能因某次经历改变的信息，如忌口、喜欢的颜色、习惯、爱好",
        "普通的一次性状态（今天很累、现在有点饿）不是事实，不要提取。没有新事实就不要输出 fact 字段。",
        "",
        "只输出以下 JSON，不要输出任何多余文字、不要用 Markdown 代码块包裹。",
        "两个判断都要给，即使 shouldRecord 是 false：",
        "{",
        '  "shouldRecord": true 或 false,',
        '  // 以下字段仅当 shouldRecord 为 true 时需要，为 false 时可省略：',
        '  "content": "用第三人称客观描述发生了什么，像在写事实记录",',
        '  "reflection": "这不是写日记，是你脑子里真实划过的念头，可以不完整、可以有口头禅、可以很短，像是你自己对自己说的话，不要写成正式的书面语或总结报告",',
        '  "importance": 0到10的数字（这件事本身有多重要，只管诚实打分，不用考虑门槛）,',
        '  "emotionIntensity": 0到10的数字（你的情绪波动有多强烈，只管诚实打分，不用考虑门槛）,',
        '  "relatedMemoryIds": ["如果这件事让你联想到了上面某条过去的记忆，填那条的 id；没有就填空数组"],',
        '  "tags": ["1到4个简短关键词，方便以后检索"],',
        '  // fact 字段独立于上面所有字段，没有提取到事实就完全不要出现这个字段：',
        '  "fact": {',
        '    "content": "用第三人称客观描述这个事实本身，如：她的生日是3月5日 / 她不吃香菜",',
        '    "factKind": "constant 或 preference",',
        '    "tags": ["1到3个简短关键词"]',
        '  }',
        "}",
    ].join("\n");
}

function parseModelOutput(raw: string): GenerationResult {
    // 容错：有的模型即使被要求不要用代码块，仍会包一层 ```json ... ```
    const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
    let parsed: unknown;
    try {
        parsed = JSON.parse(cleaned);
    } catch {
        return { ok: false, error: "模型输出不是合法 JSON: " + cleaned.slice(0, 200) };
    }
    if (typeof parsed !== "object" || parsed === null) {
        return { ok: false, error: "模型输出不是一个 JSON 对象" };
    }
    const obj = parsed as Record<string, unknown>;
    const clamp010 = (v: unknown): number => {
        const n = typeof v === "number" ? v : Number(v);
        if (Number.isNaN(n)) return 0;
        return Math.max(0, Math.min(10, n));
    };

    // fact 是独立于 shouldRecord 的判断维度，不管事件判断结果是什么都要单独解析，
    // 不能因为 shouldRecord 为 false 就把它一起丢掉。
    const parseFact = (): ExtractedFact | undefined => {
        const rawFact = obj.fact;
        if (typeof rawFact !== "object" || rawFact === null) return undefined;
        const factObj = rawFact as Record<string, unknown>;
        const content = typeof factObj.content === "string" ? factObj.content.trim() : "";
        const factKind = factObj.factKind === "constant" || factObj.factKind === "preference"
            ? factObj.factKind
            : undefined;
        if (!content || !factKind) return undefined; // 字段不全：当作没有提取到，宁可漏判不要存半成品数据
        return {
            content,
            factKind,
            tags: Array.isArray(factObj.tags)
                ? factObj.tags.filter((x): x is string => typeof x === "string").slice(0, 3)
                : [],
        };
    };
    const fact = parseFact();

    if (obj.shouldRecord !== true) {
        return { ok: true, memory: { shouldRecord: false, fact } };
    }

    return {
        ok: true,
        memory: {
            shouldRecord: true,
            content: typeof obj.content === "string" ? obj.content.trim() : "",
            reflection: typeof obj.reflection === "string" ? obj.reflection.trim() : "",
            importance: clamp010(obj.importance),
            emotionIntensity: clamp010(obj.emotionIntensity),
            relatedMemoryIds: Array.isArray(obj.relatedMemoryIds)
                ? obj.relatedMemoryIds.filter((x): x is string => typeof x === "string")
                : [],
            tags: Array.isArray(obj.tags)
                ? obj.tags.filter((x): x is string => typeof x === "string").slice(0, 4)
                : [],
            fact,
        },
    };
}

/**
 * 核心生成函数：判断 newContent 是否值得记住，值得的话产出结构化记忆。
 * 不做阈值判断（是否达到 importance/emotionIntensity 门槛由调用方决定）——
 * 这里只负责让模型诚实打分，权责分开。
 */
export async function generateFloatmarkMemory(input: GenerationInput): Promise<GenerationResult> {
    const apiConfig = resolveAuxiliaryApiConfig("floatmarkApiConfigId");
    if (!apiConfig) {
        return { ok: false, error: "未配置浮痕 API（请在设置 → 配置绑定 → 辅助API绑定中设置，或配置全局默认 API）" };
    }

    const personaSummary = resolvePersonaSummary(input.character);
    const candidates = pickCandidateMemories(input.allEntries, input.newContent);
    const prompt = buildPrompt(input.character, personaSummary, candidates, input.newContent);

    const result = await simpleLLMCall(
        apiConfig,
        [{ role: "user", content: prompt }],
        { temperature: 0.7, label: `浮痕记忆生成·${input.character.name}` },
    );

    if (!result.content) {
        return { ok: false, error: result.error || "LLM 返回了空内容" };
    }
    if (result.wasTruncated) {
        return { ok: false, error: "生成结果疑似被截断，请稍后重试或提高模型输出上限" };
    }

    return parseModelOutput(result.content);
}

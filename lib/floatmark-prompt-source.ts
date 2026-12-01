// lib/floatmark-prompt-source.ts
// 启用浮痕的角色，memoryCore / memoryLongTerm 两个预设坑位的内容来源。
// 对标原生 memory-service.ts 的 retrieveCoreMemoriesForPrompt / retrieveMemoriesForPrompt，
// 但数据源是浮痕本机缓存，排序依据是活跃度分数（而不是时间或向量相似度）。
//
// 预算沿用原生 MemoryConfig 里用户已经调过的 coreMemoryTokenBudget / longTermTokenBudget
// ——这两个数值的含义是"这个坑位最多能塞多少字"，和数据来源无关，不需要浮痕另开一套配置，
// 也尊重用户已经做过的个性化调整。
//
// 分配规则：按活跃度从高到低排序后，先尽量填满 core 预算（最活跃的一批，呼应"离中心最近"），
// 剩下的记忆再尽量填满 long_term 预算；core 预算用不完的部分不会"借给" long_term，
// 两边各自独立按预算截断，这样 core 坑位始终只放最活跃的那一小批，不会因为长期记忆
// 预算吃紧就把普通记忆也混进 core。

import type { FloatmarkIndexEntry } from "./floatmark-types";
import { loadMemoryIndex } from "./floatmark-storage";
import { rankByActivation } from "./floatmark-activation";
import { estimateTokens } from "./token-counter";

function fillByBudget(entries: FloatmarkIndexEntry[], budget: number): FloatmarkIndexEntry[] {
    const result: FloatmarkIndexEntry[] = [];
    let used = 0;
    for (const entry of entries) {
        const tokens = estimateTokens(entry.summary) + 4; // 用 summary 估算：注入文本就是逐条 summary，不是完整正文
        if (used + tokens > budget) break;
        result.push(entry);
        used += tokens;
    }
    return result;
}

function formatEntries(entries: FloatmarkIndexEntry[]): string {
    return entries.map(e => `- ${e.summary}`).join("\n");
}

export type FloatmarkPromptMemories = {
    coreMemoriesText: string;
    longTermMemoriesText: string;
};

/**
 * 供 chat-engine.ts 在该角色启用浮痕时调用，取代原生的两次检索调用。
 * budgets 直接传入该用户在"记忆设置"页面已经配置好的 coreMemoryTokenBudget / longTermTokenBudget。
 */
export async function retrieveFloatmarkMemoriesForPrompt(
    characterId: string,
    budgets: { coreMemoryTokenBudget: number; longTermTokenBudget: number },
): Promise<FloatmarkPromptMemories> {
    const allEntries = await loadMemoryIndex(characterId);
    if (allEntries.length === 0) {
        return { coreMemoriesText: "", longTermMemoriesText: "" };
    }

    const ranked = rankByActivation(allEntries).map(r => r.entry);

    const coreSelected = fillByBudget(ranked, budgets.coreMemoryTokenBudget);
    const coreIds = new Set(coreSelected.map(e => e.id));
    const remaining = ranked.filter(e => !coreIds.has(e.id));
    const longTermSelected = fillByBudget(remaining, budgets.longTermTokenBudget);

    return {
        coreMemoriesText: formatEntries(coreSelected),
        longTermMemoriesText: formatEntries(longTermSelected),
    };
}

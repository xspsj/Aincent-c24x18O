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
//
// 重要修复：注入 Prompt 的必须是完整正文（content），不是索引里的一句话摘要（summary）
// ——summary 在写入时就被截到了前 40 字，是给列表/3D 视图快速预览用的，不是给角色
// "记起来"用的。角色读到自己的记忆被砍掉大半，这是不可接受的。所以这里按预算粗筛
// 候选条目后，还要去拉每条的完整正文，再做一次基于真实长度的预算修正。

import type { FloatmarkIndexEntry, FloatmarkMemory, FloatmarkRepoConfig } from "./floatmark-types";
import { loadMemoryIndex } from "./floatmark-storage";
import { rankByActivation } from "./floatmark-activation";
import { estimateTokens } from "./token-counter";
import { loadFloatmarkRepoConfig } from "./floatmark-config-storage";
import { getMemoryBody } from "./floatmark-sync";

/** 用 summary 做第一轮粗筛（够快，不用等拉正文），粗筛结果会比最终数量略多一点，
 *  留出余量给第二轮基于真实 content 长度的精确裁剪。 */
function roughFilterByBudget(entries: FloatmarkIndexEntry[], budget: number): FloatmarkIndexEntry[] {
    const result: FloatmarkIndexEntry[] = [];
    let used = 0;
    for (const entry of entries) {
        const tokens = estimateTokens(entry.summary) + 4;
        if (used + tokens > budget) break;
        result.push(entry);
        used += tokens;
    }
    return result;
}

/** 按真实正文长度做精确裁剪，确保最终真正拼进 Prompt 的文本不超预算。 */
function finalizeByBudget(items: { entry: FloatmarkIndexEntry; content: string }[], budget: number): string[] {
    const result: string[] = [];
    let used = 0;
    for (const item of items) {
        const text = item.content || item.entry.summary; // 正文拉取失败时退回摘要，好过完全丢失这条记忆
        const tokens = estimateTokens(text) + 4;
        if (used + tokens > budget) break;
        result.push(text);
        used += tokens;
    }
    return result;
}

async function resolveContents(config: FloatmarkRepoConfig, entries: FloatmarkIndexEntry[]): Promise<{ entry: FloatmarkIndexEntry; content: string }[]> {
    const bodies = await Promise.all(entries.map(e => getMemoryBody(config, e.id).catch(() => null)));
    return entries.map((entry, i) => ({
        entry,
        content: (bodies[i] as FloatmarkMemory | null)?.content || "",
    }));
}

function formatContents(contents: string[]): string {
    return contents.map(c => `- ${c}`).join("\n");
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
    const config = loadFloatmarkRepoConfig(characterId);
    if (!config) {
        return { coreMemoriesText: "", longTermMemoriesText: "" };
    }

    const ranked = rankByActivation(allEntries).map(r => r.entry);

    const coreRough = roughFilterByBudget(ranked, budgets.coreMemoryTokenBudget);
    const coreIds = new Set(coreRough.map(e => e.id));
    const remaining = ranked.filter(e => !coreIds.has(e.id));
    const longTermRough = roughFilterByBudget(remaining, budgets.longTermTokenBudget);

    const [coreResolved, longTermResolved] = await Promise.all([
        resolveContents(config, coreRough),
        resolveContents(config, longTermRough),
    ]);

    return {
        coreMemoriesText: formatContents(finalizeByBudget(coreResolved, budgets.coreMemoryTokenBudget)),
        longTermMemoriesText: formatContents(finalizeByBudget(longTermResolved, budgets.longTermTokenBudget)),
    };
}

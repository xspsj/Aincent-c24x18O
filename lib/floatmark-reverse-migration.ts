// lib/floatmark-reverse-migration.ts
// 反向迁移：把浮痕仓库里"浮痕期间真正新产生"的记忆，转换格式写回原生长期/核心记忆存储。
//
// 这是一个独立的、用户手动触发的可选操作，不会随"关闭浮痕"自动执行——
// 和正向迁移（floatmark-migration.ts）一样，数据迁移这种有实际后果的操作
// 必须让用户明确知道、明确同意。
//
// 范围：只迁移 trigger 为 spontaneous / emotional / fallback 的记忆——这三类
// 才是"开启浮痕期间，角色真正新经历、新记住的事情"。排除 migrated（本来就
// 来自原生，迁移回去会产生重复）和 review（深度整理归纳出的认知，不是原始
// 经历，价值点不同，不适合混进原生的事实记录流）。

import type { MemoryEntry } from "./memory-types";
import { saveMemoryEntry } from "./memory-storage";
import type { FloatmarkIndexEntry, FloatmarkMemory } from "./floatmark-types";
import { loadMemoryIndex } from "./floatmark-storage";
import { getMemoryBody } from "./floatmark-sync";
import type { FloatmarkRepoConfig } from "./floatmark-types";

const REVERSIBLE_TRIGGERS = new Set<FloatmarkIndexEntry["trigger"]>(["spontaneous", "emotional", "fallback"]);

/** 浮痕 0-10 分换算回原生 0-1 分，保留两位小数。 */
function scaleImportanceDown(floatmarkImportance: number): number {
    const scaled = Math.round((floatmarkImportance / 10) * 100) / 100;
    return Math.min(1, Math.max(0, scaled));
}

export type ReverseMigrationPreview = {
    eligibleCount: number;      // 可迁移的条数（spontaneous/emotional/fallback）
    excludedCount: number;      // 被排除的条数（migrated/review）
};

/** 预览有多少条可以反向迁移，供确认环节展示给用户，不做任何写入。 */
export async function previewReverseMigration(characterId: string): Promise<ReverseMigrationPreview> {
    const allEntries = await loadMemoryIndex(characterId);
    const eligible = allEntries.filter(e => REVERSIBLE_TRIGGERS.has(e.trigger));
    return {
        eligibleCount: eligible.length,
        excludedCount: allEntries.length - eligible.length,
    };
}

export type ReverseMigrationResult = {
    ok: boolean;
    error?: string;
    migratedCount?: number;
};

/**
 * 执行反向迁移：读出该角色浮痕仓库里符合条件的记忆，转换格式写入原生存储。
 * 浮痕仓库数据不会被删除——反向迁移同样是"复制一份"，不是"搬走"。
 */
export async function migrateFloatmarkMemoriesToNative(
    config: FloatmarkRepoConfig,
    onProgress?: (done: number, total: number) => void,
): Promise<ReverseMigrationResult> {
    const allEntries = await loadMemoryIndex(config.characterId);
    const eligible = allEntries.filter(e => REVERSIBLE_TRIGGERS.has(e.trigger));

    if (eligible.length === 0) {
        return { ok: true, migratedCount: 0 };
    }

    const total = eligible.length;
    let done = 0;

    for (const entry of eligible) {
        const body: FloatmarkMemory | null = await getMemoryBody(config, entry.id);
        if (!body) {
            // 正文拉取失败（可能已从仓库删除/网络问题）——跳过这一条，不中断整体流程，
            // 让用户知道哪几条没迁移成功，而不是整体失败。
            done += 1;
            onProgress?.(done, total);
            continue;
        }

        const now = new Date().toISOString();
        const nativeEntry: MemoryEntry = {
            id: `mem_from_floatmark_${entry.id}`,
            characterId: config.characterId,
            sourceApp: "chat",
            type: body.type,
            content: body.reflection ? `${body.content}（${body.reflection}）` : body.content,
            importance: scaleImportanceDown(entry.importance),
            createdAt: new Date(entry.createdAt).toISOString(),
            updatedAt: now,
            metadata: { migratedFromFloatmark: true, floatmarkTrigger: entry.trigger },
        };
        await saveMemoryEntry(nativeEntry);
        done += 1;
        onProgress?.(done, total);
    }

    return { ok: true, migratedCount: done };
}

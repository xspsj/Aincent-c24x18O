// lib/floatmark-spontaneous-trigger.ts
// 承接聊天室里 [记忆触发] 标记之后的真正处理：判断该角色是否启用浮痕，
// 调核心生成函数判断这一刻值不值得记住，值得就推送到仓库。
//
// 调用方（chat-room.tsx）用 void 触发、不 await——这是一次性的信号响应，
// 不应该阻塞当前这一轮消息的发布；失败也不影响聊天本身，只记日志。

import type { Character } from "./character-types";
import { isFloatmarkEnabledForCharacter, loadFloatmarkRepoConfig } from "./floatmark-config-storage";
import { loadMemoryIndex } from "./floatmark-storage";
import { generateFloatmarkMemory } from "./floatmark-generator";
import { pushNewMemory } from "./floatmark-sync";
import type { FloatmarkIndexEntry, FloatmarkMemory } from "./floatmark-types";

function generateMemoryId(): string {
    return "mem_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
}

export async function triggerFloatmarkSpontaneousCheck(
    character: Character,
    characterId: string,
    recentContent: string,
): Promise<void> {
    try {
        if (!isFloatmarkEnabledForCharacter(characterId)) return;
        const config = loadFloatmarkRepoConfig(characterId);
        if (!config || !config.token) return;

        const allEntries = await loadMemoryIndex(characterId);
        const result = await generateFloatmarkMemory({
            character,
            newContent: recentContent,
            allEntries,
        });

        if (!result.ok) {
            console.warn("[Floatmark] spontaneous check failed:", result.error);
            return;
        }
        if (!result.memory.shouldRecord) return;

        const now = Date.now();
        const id = generateMemoryId();
        const indexEntry: FloatmarkIndexEntry = {
            id,
            createdAt: now,
            type: "long_term",
            importance: result.memory.importance ?? 0,
            emotionIntensity: result.memory.emotionIntensity ?? 0,
            emotionLock: (result.memory.emotionIntensity ?? 0) >= 7.5,
            accessCount: 0,
            lastRecalledAt: now,
            tags: result.memory.tags ?? [],
            relatedTo: result.memory.relatedMemoryIds ?? [],
            trigger: "spontaneous",
            summary: (result.memory.content ?? "").slice(0, 40) + ((result.memory.content ?? "").length > 40 ? "…" : ""),
        };
        const memory: FloatmarkMemory = {
            id,
            createdAt: now,
            type: "long_term",
            content: result.memory.content ?? "",
            reflection: result.memory.reflection ?? "",
            trigger: "spontaneous",
            sourceEvent: "chat",
        };

        const pushResult = await pushNewMemory(config, indexEntry, memory, "浮痕自主记忆");
        if (!pushResult.ok) {
            console.warn("[Floatmark] spontaneous memory push failed:", pushResult.error);
        }
    } catch (e) {
        console.warn("[Floatmark] spontaneous check threw:", e);
    }
}

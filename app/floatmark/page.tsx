"use client";
// 浮痕 · 测试壁炉页面
//
// 这不是最终 UI（没有 3D 记忆球、没有开场动画），是一个常驻的功能验证场所：
// 选真实角色 → 配置/启用该角色的浮痕仓库 → 推送/拉取记忆 → 查看列表。
// 后续「存量迁移」「活跃度算法」「预设接入」做完后都在这个页面里加操作按钮验证，
// 验证稳定后再把这个页面升级成正式的三页式 UI（空状态/选择页/记忆球）。

import { useEffect, useState } from "react";
import type { Character } from "@/lib/character-types";
import { loadCharacters } from "@/lib/character-storage";
import type { FloatmarkRepoConfig, FloatmarkIndexEntry, FloatmarkMemory, FloatmarkFallbackConfig } from "@/lib/floatmark-types";
import { saveFloatmarkRepoConfig, loadFloatmarkRepoConfig } from "@/lib/floatmark-config-storage";
import { loadFloatmarkFallbackConfig, saveFloatmarkFallbackConfig } from "@/lib/floatmark-config-storage";
import { pushNewMemory, pullIndexIfNewer, getMemoryBody, pushIndexOnly } from "@/lib/floatmark-sync";
import { loadMemoryIndex } from "@/lib/floatmark-storage";
import { testConnection } from "@/lib/floatmark-github-client";
import { previewMigration, migrateNativeMemoriesToFloatmark } from "@/lib/floatmark-migration";
import { rankByActivation, resetRecalledAtToNow, type RankedMemory } from "@/lib/floatmark-activation";
import { checkFallbackTrigger, incrementTurnCount, resetFallbackCounters } from "@/lib/floatmark-fallback";
import { generateFloatmarkMemory } from "@/lib/floatmark-generator";
import { runFallbackSettlement } from "@/lib/floatmark-fallback-settlement";
import { runDeepReview } from "@/lib/floatmark-deep-review";
import { previewReverseMigration, migrateFloatmarkMemoriesToNative } from "@/lib/floatmark-reverse-migration";
import { hydrateKvDb } from "@/lib/kv-db";

export default function FloatmarkHearthPage() {
    const [hydrated, setHydrated] = useState(false);
    const [characters, setCharacters] = useState<Character[]>([]);
    const [selectedId, setSelectedId] = useState<string>("");
    const [owner, setOwner] = useState("");
    const [repo, setRepo] = useState("");
    const [branch, setBranch] = useState("main");
    const [token, setToken] = useState("");
    const [log, setLog] = useState<string[]>(["正在加载本机数据…"]);
    const [entries, setEntries] = useState<FloatmarkIndexEntry[]>([]);
    const [bodyPreview, setBodyPreview] = useState<string>("");
    const [fallbackConfig, setFallbackConfig] = useState<FloatmarkFallbackConfig | null>(null);
    const [simulateInput, setSimulateInput] = useState("");
    const [simulateResult, setSimulateResult] = useState<string>("");

    // 这个页面是独立路由，不经过 MainApp 入口，所以要自己等一次 kv 水合完成，
    // 否则 loadCharacters() 读到的内存缓存还是空的（角色数据实际在 IndexedDB 里，
    // 水合完成前同步读取拿不到）。
    useEffect(() => {
        hydrateKvDb().finally(() => {
            const chars = loadCharacters();
            setCharacters(chars);
            if (chars.length > 0) setSelectedId(chars[0].id);
            setHydrated(true);
            setLog(prev => [`已加载 ${chars.length} 个角色。`, ...prev]);
        });
    }, []);

    useEffect(() => {
        if (!selectedId) return;
        const existing = loadFloatmarkRepoConfig(selectedId);
        if (existing) {
            setOwner(existing.owner);
            setRepo(existing.repo);
            setBranch(existing.branch || "main");
            // token 不回填展示，和产品定下的"仓库 token 不可见"原则保持一致——
            // 测试壁炉里也不回显明文，需要改配置时重新输入即可。
        } else {
            setOwner("");
            setRepo("");
            setBranch("main");
        }
        setToken("");
        loadMemoryIndex(selectedId).then(setEntries);
        setFallbackConfig(loadFloatmarkFallbackConfig(selectedId));
        setLog(prev => [`[${new Date().toLocaleTimeString()}] 已切换角色`, ...prev]);
    }, [selectedId]);

    function appendLog(msg: string) {
        setLog(prev => [`[${new Date().toLocaleTimeString()}] ${msg}`, ...prev]);
    }

    function currentCharacterName(): string {
        return characters.find(c => c.id === selectedId)?.name || selectedId;
    }

    function buildConfig(): FloatmarkRepoConfig {
        const existing = loadFloatmarkRepoConfig(selectedId);
        const now = Date.now();
        return {
            characterId: selectedId,
            owner: owner.trim(),
            repo: repo.trim(),
            branch: branch.trim() || "main",
            token: token.trim() || existing?.token || "",
            enabled: existing?.enabled ?? false,
            migratedAt: existing?.migratedAt,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
        };
    }

    async function handleSaveConfig() {
        if (!selectedId) return appendLog("请先选择角色");
        const config = buildConfig();
        if (!config.owner || !config.repo || !config.token) {
            return appendLog("owner / repo / token 不能为空");
        }
        saveFloatmarkRepoConfig(config);
        appendLog(`已保存 ${currentCharacterName()} 的仓库配置，测试连接中…`);
        const result = await testConnection(config);
        appendLog(result.ok ? "连接成功，仓库可访问" : `连接失败: ${result.error}`);
    }

    async function handleToggleEnabled() {
        const existing = loadFloatmarkRepoConfig(selectedId);
        if (!existing) return appendLog("请先保存一次配置再启用");
        const next = { ...existing, enabled: !existing.enabled, updatedAt: Date.now() };
        saveFloatmarkRepoConfig(next);
        appendLog(`${currentCharacterName()} 的浮痕接管已${next.enabled ? "启用" : "关闭"}`);

        if (next.enabled) {
            // 启用的瞬间自动拉一次仓库最新索引，确保本机缓存不是空的——否则刚启用时
            // 角色聊天会表现得"两眼一抹黑"（memoryCore/memoryLongTerm 坑位读到空数据）。
            appendLog("启用浮痕：自动拉取仓库最新索引中…");
            const pullResult = await pullIndexIfNewer(next, 0);
            if (pullResult.ok) {
                appendLog(`自动拉取完成，本机缓存共 ${pullResult.pulledCount} 条记忆。`);
                loadMemoryIndex(selectedId).then(setEntries);
            } else {
                appendLog("自动拉取失败（不影响启用本身，可以手动点「拉取同步」重试）: " + pullResult.error);
            }
        }
    }

    async function handlePushTestMemory() {
        const config = loadFloatmarkRepoConfig(selectedId);
        if (!config || !config.token) return appendLog("请先保存配置");
        const id = "mem_" + Date.now().toString(36);
        const now = Date.now();
        const entry: FloatmarkIndexEntry = {
            id,
            createdAt: now,
            type: "long_term",
            importance: 8,
            emotionIntensity: 5,
            emotionLock: false,
            accessCount: 0,
            lastRecalledAt: now,
            tags: ["测试"],
            relatedTo: [],
            trigger: "spontaneous",
            summary: `壁炉测试记忆 · ${new Date(now).toLocaleString()}`,
        };
        const memory: FloatmarkMemory = {
            id,
            createdAt: now,
            type: "long_term",
            content: "这是在浮痕测试壁炉里手动推送的一条记忆正文。",
            reflection: "（测试数据，没有真实心境）",
            trigger: "spontaneous",
            sourceEvent: "debug",
        };
        appendLog("推送测试记忆中…");
        const result = await pushNewMemory(config, entry, memory, "浮痕壁炉测试");
        if (result.ok) {
            appendLog(`推送成功，当前索引共 ${result.pulledCount} 条`);
            loadMemoryIndex(selectedId).then(setEntries);
        } else {
            appendLog("推送失败: " + result.error);
        }
    }

    async function handlePushTestFact(factKind: "constant" | "preference") {
        const config = loadFloatmarkRepoConfig(selectedId);
        if (!config || !config.token) return appendLog("请先保存配置");
        const id = "mem_fact_" + Date.now().toString(36);
        const now = Date.now();
        const sampleContent = factKind === "constant"
            ? "她的生日是 3 月 5 日。"
            : "她不吃香菜，闻到味道就会皱眉。";
        const entry: FloatmarkIndexEntry = {
            id,
            createdAt: now,
            type: "fact",
            // 衰减相关字段对事实记忆无意义，统一填占位值（见 floatmark-types.ts 字段注释）
            importance: 0,
            emotionIntensity: 0,
            emotionLock: false,
            accessCount: 0,
            lastRecalledAt: now,
            tags: factKind === "constant" ? ["生日"] : ["忌口"],
            relatedTo: [],
            trigger: "spontaneous",
            summary: sampleContent,
            factKind,
        };
        const memory: FloatmarkMemory = {
            id,
            createdAt: now,
            type: "fact",
            content: sampleContent,
            reflection: "",
            trigger: "spontaneous",
            sourceEvent: "debug",
            factKind,
        };
        appendLog(`推送测试事实记忆（${factKind === "constant" ? "恒定事实" : "可变偏好"}）中…`);
        const result = await pushNewMemory(config, entry, memory, "浮痕壁炉测试·事实记忆");
        if (result.ok) {
            appendLog(`推送成功，当前索引共 ${result.pulledCount} 条`);
            loadMemoryIndex(selectedId).then(setEntries);
        } else {
            appendLog("推送失败: " + result.error);
        }
    }

    async function handlePull() {
        const config = loadFloatmarkRepoConfig(selectedId);
        if (!config || !config.token) return appendLog("请先保存配置");
        appendLog("拉取仓库最新索引中…");
        const result = await pullIndexIfNewer(config, 0);
        if (!result.ok) return appendLog("拉取失败: " + result.error);
        appendLog(`拉取完成，共 ${result.pulledCount} 条`);
        loadMemoryIndex(selectedId).then(setEntries);
    }

    async function handleViewBody(id: string) {
        const config = loadFloatmarkRepoConfig(selectedId);
        if (!config) return;
        const body = await getMemoryBody(config, id);
        setBodyPreview(body ? `${body.content}\n\n心境：${body.reflection}` : "未找到正文");
    }

    async function handleMigrate() {
        const config = loadFloatmarkRepoConfig(selectedId);
        if (!config || !config.token) return appendLog("请先保存配置");

        appendLog("统计存量记忆数量中…");
        const preview = await previewMigration(selectedId);
        if (preview.totalCount === 0) {
            appendLog("该角色没有原生长期/核心记忆，无需迁移。");
            return;
        }
        const confirmed = window.confirm(
            `${currentCharacterName()} 当前有 ${preview.coreCount} 条核心记忆、`
            + `${preview.longTermCount} 条长期记忆（共 ${preview.totalCount} 条）。\n\n`
            + `迁移只是把它们复制一份到浮痕仓库，不会删除原生记忆。确认开始迁移？`
        );
        if (!confirmed) {
            appendLog("已取消迁移。");
            return;
        }

        appendLog(`开始迁移，共 ${preview.totalCount} 条…`);
        const result = await migrateNativeMemoriesToFloatmark(config, (done, total) => {
            if (done % 5 === 0 || done === total) appendLog(`迁移进度 ${done}/${total}`);
        });
        if (result.ok) {
            appendLog(`迁移完成，共 ${result.migratedCount} 条（原生记忆保持不变）`);
            loadMemoryIndex(selectedId).then(setEntries);
        } else {
            appendLog("迁移失败: " + result.error);
        }
    }

    async function handleDeepReview() {
        const character = characters.find(c => c.id === selectedId);
        const config = loadFloatmarkRepoConfig(selectedId);
        if (!character) return appendLog("请先选择角色");
        if (!config || !config.token) return appendLog("请先保存配置");
        if (entries.length === 0) return appendLog("当前没有记忆可供回顾，请先迁移或积累一些记忆");

        const confirmed = window.confirm(
            `将让 ${character.name} 通读全部 ${entries.length} 条记忆，提炼出几条认知作为新增记忆写入仓库。\n\n`
            + `这不会覆盖或删除任何现有记忆，只是新增。确认开始？`
        );
        if (!confirmed) return appendLog("已取消深度整理。");

        appendLog(`开始深度整理，通读 ${entries.length} 条记忆中…`);
        const result = await runDeepReview(character, entries);
        if (!result.ok) {
            appendLog("深度整理失败: " + result.error);
            return;
        }
        if (result.memories.length === 0) {
            appendLog("模型没有提炼出任何认知（可能记忆数量太少或内容过于零散）。");
            return;
        }

        appendLog(`提炼出 ${result.memories.length} 条认知，逐条推送中…`);
        let pushed = 0;
        for (const reviewed of result.memories) {
            const now = Date.now();
            const id = "mem_review_" + now.toString(36) + "_" + Math.random().toString(36).slice(2, 6);
            const indexEntry: FloatmarkIndexEntry = {
                id,
                createdAt: now,
                type: "core",
                importance: reviewed.importance,
                emotionIntensity: reviewed.emotionIntensity,
                emotionLock: reviewed.emotionIntensity >= 7.5,
                accessCount: 0,
                lastRecalledAt: now,
                tags: reviewed.tags,
                relatedTo: [],
                trigger: "review",
                summary: reviewed.content.slice(0, 40) + (reviewed.content.length > 40 ? "…" : ""),
            };
            const memory: FloatmarkMemory = {
                id,
                createdAt: now,
                type: "core",
                content: reviewed.content,
                reflection: reviewed.reflection,
                trigger: "review",
                sourceEvent: "deep_review",
            };
            const pushResult = await pushNewMemory(config, indexEntry, memory, "浮痕深度整理");
            if (pushResult.ok) {
                pushed += 1;
            } else {
                appendLog(`第 ${pushed + 1} 条推送失败: ${pushResult.error}`);
            }
        }
        appendLog(`深度整理完成，成功推送 ${pushed}/${result.memories.length} 条认知。`);
        loadMemoryIndex(selectedId).then(setEntries);
    }

    async function handleReverseMigrate() {
        const config = loadFloatmarkRepoConfig(selectedId);
        if (!config || !config.token) return appendLog("请先保存配置");

        appendLog("统计可反向迁移的记忆数量中…");
        const preview = await previewReverseMigration(selectedId);
        if (preview.eligibleCount === 0) {
            appendLog(`没有可反向迁移的记忆（已排除 ${preview.excludedCount} 条迁移/整理类记忆）。`);
            return;
        }
        const confirmed = window.confirm(
            `将把浮痕期间新产生的 ${preview.eligibleCount} 条记忆（不含迁移/整理类）复制一份写回原生长期/核心记忆。\n\n`
            + `浮痕仓库数据不会被删除，这只是复制。确认开始？`
        );
        if (!confirmed) return appendLog("已取消反向迁移。");

        appendLog(`开始反向迁移，共 ${preview.eligibleCount} 条…`);
        const result = await migrateFloatmarkMemoriesToNative(config, (done, total) => {
            if (done % 5 === 0 || done === total) appendLog(`反向迁移进度 ${done}/${total}`);
        });
        if (result.ok) {
            appendLog(`反向迁移完成，共 ${result.migratedCount} 条（浮痕仓库数据保持不变）`);
        } else {
            appendLog("反向迁移失败: " + result.error);
        }
    }

    function rankedEntries(): RankedMemory[] {
        // 事实记忆（type==="fact"）不参与活跃度排序——见 floatmark-generator.ts
        // pickCandidateMemories 的同一条原则，这里的展示列表与真实挑选逻辑保持一致。
        return rankByActivation(entries.filter(e => e.type !== "fact"));
    }

    function factEntries(): FloatmarkIndexEntry[] {
        return entries.filter(e => e.type === "fact");
    }

    function handleSimulateTurn() {
        if (!fallbackConfig) return;
        const next = incrementTurnCount(fallbackConfig);
        saveFloatmarkFallbackConfig(next);
        setFallbackConfig(next);
        appendLog(`模拟推进一轮对话，当前计数 ${next.turnsSinceLastSettlement}/${next.turnThreshold}`);
    }

    function handleCheckFallback() {
        if (!fallbackConfig) return;
        const result = checkFallbackTrigger(fallbackConfig);
        if (result.shouldTrigger) {
            appendLog(`应触发兜底结算（原因：${result.reason === "turn" ? "轮次达到阈值" : "距上次结算时间已达阈值"}）`
                + "——真正的生成逻辑留到接入预设坑位那一步，这里先只验证判断逻辑。");
        } else {
            appendLog(`暂不触发兜底（轮次 ${fallbackConfig.turnsSinceLastSettlement}/${fallbackConfig.turnThreshold}，`
                + `距上次结算 ${Math.round((Date.now() - fallbackConfig.lastSettlementAt) / 60000)} 分钟 / `
                + `阈值 ${Math.round(fallbackConfig.timeThresholdMs / 60000)} 分钟）`);
        }
    }

    function handleResetFallback() {
        if (!fallbackConfig) return;
        const next = resetFallbackCounters(fallbackConfig);
        saveFloatmarkFallbackConfig(next);
        setFallbackConfig(next);
        appendLog("兜底计数器已手动清零重新计时。");
    }

    async function handleRunSettlement() {
        const character = characters.find(c => c.id === selectedId);
        const config = loadFloatmarkRepoConfig(selectedId);
        if (!character) return appendLog("请先选择角色");
        if (!config || !config.token) return appendLog("请先保存配置");
        if (!fallbackConfig) return appendLog("兜底配置尚未加载");

        appendLog("执行兜底结算中（取事件流 → 判断 → 可能推送）…");
        const result = await runFallbackSettlement(character, config, fallbackConfig);
        if (!result.ok) {
            appendLog("结算失败（计数器未清零，下次会重试）: " + result.error);
            return;
        }
        if (result.recorded) {
            appendLog("结算完成：产生了一条新记忆，已推送到仓库。");
            loadMemoryIndex(selectedId).then(setEntries);
        } else {
            appendLog("结算完成：未产生新记忆（" + result.reason + "）。计数器已清零。");
        }
        setFallbackConfig(loadFloatmarkFallbackConfig(selectedId));
    }

    async function handleResetRecalledAt() {
        const config = loadFloatmarkRepoConfig(selectedId);
        if (!config || !config.token) return appendLog("请先保存配置");
        if (entries.length === 0) return appendLog("当前没有可修复的记忆");
        appendLog(`修复旧测试数据：把 ${entries.length} 条记忆的唤醒时间重置为现在…`);
        const fixed = entries.map(e => resetRecalledAtToNow(e));
        const result = await pushIndexOnly(config, fixed, "浮痕修复：重置测试数据的唤醒时间");
        if (result.ok) {
            appendLog("已修复，活跃度分数应恢复正常。");
            loadMemoryIndex(selectedId).then(setEntries);
        } else {
            appendLog("修复失败: " + result.error);
        }
    }

    async function handleSimulateGenerate() {
        const character = characters.find(c => c.id === selectedId);
        if (!character) return appendLog("请先选择角色");
        if (!simulateInput.trim()) return appendLog("请先输入要模拟的对话/事件内容");

        appendLog("调用浮痕 API 判断中…");
        setSimulateResult("");
        const result = await generateFloatmarkMemory({
            character,
            newContent: simulateInput.trim(),
            allEntries: entries,
        });

        if (!result.ok) {
            appendLog("生成失败: " + result.error);
            return;
        }
        const factNote = result.memory.fact
            ? `\n提取到事实：「${result.memory.fact.content}」（${result.memory.fact.factKind === "constant" ? "恒定事实" : "可变偏好"}）`
            : "\n未提取到任何事实。";
        if (!result.memory.shouldRecord) {
            appendLog("判断结果：不值得记录（这是正常情况，大部分日常对话都不该触发）。" + factNote);
            setSimulateResult("shouldRecord: false" + (result.memory.fact ? "\n\n" + JSON.stringify(result.memory.fact, null, 2) : ""));
            return;
        }
        appendLog(`判断结果：值得记录 · 重要度 ${result.memory.importance} · 情绪强度 ${result.memory.emotionIntensity}` + factNote);
        setSimulateResult(JSON.stringify(result.memory, null, 2));
    }

    return (
        <div style={{
            minHeight: "100dvh",
            maxHeight: "100dvh",
            overflowY: "auto",
            WebkitOverflowScrolling: "touch",
            padding: "24px 16px 60px",
            background: "#0b0d12",
            color: "#e8eaf0",
            fontFamily: "-apple-system, sans-serif",
            fontSize: 14,
        }}>
            <h1 style={{ fontSize: 16, color: "#9fb4ff", margin: 0 }}>浮痕 · 测试壁炉</h1>
            <p style={{ fontSize: 12, color: "#8a90a2", marginTop: 4 }}>
                常驻验证页面，后续功能都在这里加按钮测试。
            </p>

            <label style={labelStyle}>选择角色</label>
            <select value={selectedId} onChange={e => setSelectedId(e.target.value)} style={inputStyle}>
                {!hydrated && <option value="">加载中…</option>}
                {hydrated && characters.length === 0 && <option value="">（没有找到任何角色，请先在聊天里创建一个角色）</option>}
                {characters.map(c => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                ))}
            </select>

            <label style={labelStyle}>仓库 owner</label>
            <input value={owner} onChange={e => setOwner(e.target.value)} style={inputStyle} />

            <label style={labelStyle}>仓库 repo</label>
            <input value={repo} onChange={e => setRepo(e.target.value)} style={inputStyle} />

            <label style={labelStyle}>分支</label>
            <input value={branch} onChange={e => setBranch(e.target.value)} style={inputStyle} />

            <label style={labelStyle}>token（不回显明文，改配置需重新输入）</label>
            <input type="password" value={token} onChange={e => setToken(e.target.value)} style={inputStyle} placeholder="已保存的 token 不会显示在这里" />

            <div style={{ display: "flex", gap: 8, marginTop: 16, flexWrap: "wrap" }}>
                <button onClick={handleSaveConfig} style={btnStyle}>保存配置并测试连接</button>
                <button onClick={handleToggleEnabled} style={btnStyle}>切换启用状态</button>
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
                <button onClick={handlePushTestMemory} style={btnStyle}>推送测试记忆</button>
                <button onClick={handlePull} style={btnStyle}>拉取同步</button>
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
                <button onClick={() => handlePushTestFact("constant")} style={{ ...btnStyle, background: "#2a4a5a" }}>
                    推送测试事实（恒定）
                </button>
                <button onClick={() => handlePushTestFact("preference")} style={{ ...btnStyle, background: "#2a4a5a" }}>
                    推送测试事实（可变偏好）
                </button>
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
                <button onClick={handleMigrate} style={{ ...btnStyle, background: "#5a4a2a" }}>迁移现有记忆</button>
                <button onClick={handleDeepReview} style={{ ...btnStyle, background: "#4a3a5a" }}>深度整理（可选）</button>
                <button onClick={handleResetRecalledAt} style={{ ...btnStyle, background: "#3a4a4a" }}>
                    修复旧测试数据的唤醒时间
                </button>
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
                <button onClick={handleReverseMigrate} style={{ ...btnStyle, background: "#5a2a3a" }}>
                    反向迁移到原生记忆
                </button>
            </div>

            {fallbackConfig && (
                <div style={{ marginTop: 16, padding: 10, border: "1px solid #2a2f3d", borderRadius: 8 }}>
                    <h2 style={{ fontSize: 13, color: "#aab0c2", margin: 0 }}>兜底结算测试</h2>
                    <div style={{ fontSize: 11, color: "#8a90a2", marginTop: 4 }}>
                        轮次 {fallbackConfig.turnsSinceLastSettlement}/{fallbackConfig.turnThreshold}
                        （{fallbackConfig.turnEnabled ? "已启用" : "已关闭"}） ·
                        距上次结算 {Math.round((Date.now() - fallbackConfig.lastSettlementAt) / 60000)} 分钟 /
                        阈值 {Math.round(fallbackConfig.timeThresholdMs / 60000)} 分钟
                        （{fallbackConfig.timeEnabled ? "已启用" : "已关闭"}）
                    </div>
                    <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
                        <button onClick={handleSimulateTurn} style={{ ...btnStyle, minHeight: 36 }}>模拟推进一轮</button>
                        <button onClick={handleCheckFallback} style={{ ...btnStyle, minHeight: 36 }}>检查是否该触发</button>
                        <button onClick={handleResetFallback} style={{ ...btnStyle, minHeight: 36, background: "#4a3a3a" }}>手动清零计数</button>
                        <button onClick={handleRunSettlement} style={{ ...btnStyle, minHeight: 36, background: "#3a5a4a" }}>立即执行兜底结算</button>
                    </div>
                </div>
            )}

            <div style={{ marginTop: 16, padding: 10, border: "1px solid #2a2f3d", borderRadius: 8 }}>
                <h2 style={{ fontSize: 13, color: "#aab0c2", margin: 0 }}>核心生成函数测试（第六步 6-1）</h2>
                <div style={{ fontSize: 11, color: "#8a90a2", marginTop: 4 }}>
                    粘贴一段假设的对话/事件内容，验证"判断要不要记 + 产出结构化记忆"这套逻辑，
                    不接入真实聊天，需要先在上面配置好浮痕 API（或配好全局默认 API）。
                </div>
                <textarea
                    value={simulateInput}
                    onChange={e => setSimulateInput(e.target.value)}
                    placeholder="例如：用户说今天是我们认识一周年，TA很惊讶地笑了，说原来你还记得。"
                    style={{ ...inputStyle, minHeight: 80, marginTop: 8 }}
                />
                <div style={{ marginTop: 8 }}>
                    <button onClick={handleSimulateGenerate} style={{ ...btnStyle, background: "#3a5a4a" }}>
                        模拟判断并生成
                    </button>
                </div>
                {simulateResult && (
                    <pre style={{ ...logStyle, marginTop: 8, maxHeight: "25vh" }}>{simulateResult}</pre>
                )}
            </div>

            <div style={{ marginTop: 16 }}>
                <h2 style={{ fontSize: 13, color: "#aab0c2" }}>事实记忆 · 不参与活跃度衰减（{factEntries().length} 条）</h2>
                {factEntries().length === 0 && (
                    <div style={{ fontSize: 11, color: "#8a90a2" }}>暂无，用上面的「推送测试事实」按钮试一条。</div>
                )}
                {factEntries().map(entry => (
                    <div key={entry.id} style={{ padding: 8, border: "1px solid #2a2f3d", borderRadius: 8, marginTop: 6 }}>
                        <div>{entry.summary}</div>
                        <div style={{ fontSize: 11, color: "#8a90a2" }}>
                            分类 <strong style={{ color: entry.factKind === "constant" ? "#9fb4ff" : "#d9b36c" }}>
                                {entry.factKind === "constant" ? "恒定事实" : "可变偏好"}
                            </strong> · 标签 {entry.tags.join("、") || "（无）"} · 触发 {entry.trigger}
                        </div>
                        <button onClick={() => handleViewBody(entry.id)} style={{ ...btnStyle, marginTop: 6, flex: "none", minHeight: 32 }}>
                            查看正文
                        </button>
                    </div>
                ))}
            </div>

            <div style={{ marginTop: 16 }}>
                <h2 style={{ fontSize: 13, color: "#aab0c2" }}>本机缓存索引 · 按活跃度排序（{rankedEntries().length} 条）</h2>
                {rankedEntries().map(({ entry, score }) => (
                    <div key={entry.id} style={{ padding: 8, border: "1px solid #2a2f3d", borderRadius: 8, marginTop: 6 }}>
                        <div>{entry.summary}</div>
                        <div style={{ fontSize: 11, color: "#8a90a2" }}>
                            活跃度 <strong style={{ color: "#9fb4ff" }}>{score.toFixed(2)}</strong> ·
                            重要度 {entry.importance} · 情绪 {entry.emotionIntensity} ·
                            唤醒 {entry.accessCount} 次 · 触发 {entry.trigger}
                        </div>
                        <button onClick={() => handleViewBody(entry.id)} style={{ ...btnStyle, marginTop: 6, flex: "none", minHeight: 32 }}>
                            查看正文
                        </button>
                    </div>
                ))}
            </div>

            {bodyPreview && (
                <div style={{ marginTop: 12, padding: 10, border: "1px solid #2a2f3d", borderRadius: 8, whiteSpace: "pre-wrap" }}>
                    {bodyPreview}
                </div>
            )}

            <pre style={logStyle}>{log.join("\n\n")}</pre>
        </div>
    );
}

const labelStyle: React.CSSProperties = {
    display: "block",
    fontSize: 12,
    color: "#aab0c2",
    margin: "12px 0 4px",
};

const inputStyle: React.CSSProperties = {
    width: "100%",
    padding: 10,
    borderRadius: 8,
    border: "1px solid #2a2f3d",
    background: "#151823",
    color: "#e8eaf0",
    fontSize: 14,
};

const btnStyle: React.CSSProperties = {
    flex: 1,
    minHeight: 44,
    border: "none",
    borderRadius: 8,
    background: "#3a4a8a",
    color: "#fff",
    fontSize: 14,
    fontWeight: 600,
};

const logStyle: React.CSSProperties = {
    marginTop: 16,
    padding: 10,
    borderRadius: 8,
    background: "#0e1016",
    border: "1px solid #222632",
    fontSize: 11,
    whiteSpace: "pre-wrap",
    wordBreak: "break-all",
    maxHeight: "30vh",
    overflowY: "auto",
};

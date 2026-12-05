// lib/floatmark-types.ts
// 浮痕（Afterglow）：基于角色独立 GitHub 仓库的外部长期记忆系统。
// 心智模型：
// - 短期记忆（shortTermMemory）不受影响，仍走宿主原生事件流。
// - 开启浮痕的角色，memoryCore / memoryLongTerm 两个预设坑位的内容来源
//   从本地 memory-service 切换为本模块的仓库缓存数据。
// - GitHub 仓库是权威数据源（source of truth），本机 Dexie 缓存是运行时工作副本，
//   聊天时的 Prompt 组装只读本机缓存，不实时请求网络。

export type FloatmarkTrigger =
    | "spontaneous"   // 角色在一次正常回复中顺带判定为值得记住，触发二次详细生成
    | "emotional"      // 情绪强度达到阈值，强制写入（不要求重要度也达标）
    | "fallback"        // 兜底结算（轮次或时间阈值触发的后台整理）
    | "migrated"       // 开启浮痕时，从原生长期/核心记忆迁移过来的存量数据
    | "review";         // 迁移后的可选深度整理：角色通读全部已迁移记忆后提炼出的认知，
                        // 不覆盖/不删除原始数据，只是新增的凝练结论

// 浮痕不再区分"核心记忆/长期记忆"两种运行时类别——是否常驻在活跃度顶端完全由
// 活跃度分数自然决定（见 floatmark-activation.ts），不存在写入时钉死、之后不变的分类。
// FloatmarkMemoryType 仅作为历史出身标记保留：迁移存量数据时记录它在原生系统里
// 曾经是 core 还是 long_term，可用于给迁移时的初始 importance 一个参考，
// 不参与任何运行时的衰减/排序逻辑。
//
// "fact" 是第三种性质，和 core/long_term 不是平行的三选一——它是持续成立的属性
// （生日、纪念日、忌口、偏好），不是"发生过的一件事"，不参与活跃度衰减/排序
// （rankByActivation 的调用方要自行过滤掉 type==="fact" 的条目），emotionIntensity/
// emotionLock/accessCount/lastRecalledAt 这些衰减相关字段对它无意义，写入时填占位值即可。
export type FloatmarkMemoryType = "core" | "long_term" | "fact";

/**
 * 事实类记忆的子分类，仅当 type === "fact" 时有意义：
 * - "constant"：恒定事实（生日、纪念日、籍贯），正常不会变。查重命中已有同主题记录时，
 *   直接放弃本次写入，不覆盖——代码层面硬规则，不交给模型判断，避免误覆盖这类不该变的数据。
 * - "preference"：可变偏好（忌口、喜欢的颜色、习惯），大概率稳定但可能因某次经历改变。
 *   查重命中已有同主题记录时，要让模型判断"是确认旧偏好，还是发生了改变"，改变才覆盖。
 */
export type FloatmarkFactKind = "constant" | "preference";

/**
 * index.json 里每条记忆的轻量元数据。
 * 只放算法和 3D 视图需要的字段，不放完整正文/向量，保证索引文件小、加载快。
 */
export type FloatmarkIndexEntry = {
    id: string;                    // 对应 memories/{id}.json
    createdAt: number;             // 首次写入时间（ms epoch）
    type: FloatmarkMemoryType;
    importance: number;            // 0-10，写入时打的初始重要度
    emotionIntensity: number;      // 0-10，情绪烈度（杏仁核权重）；type==="fact" 时填 0 占位，无实际意义
    emotionLock: boolean;          // true 时衰减速度按极长半衰期处理，不受一般衰减公式影响；type==="fact" 时填 false 占位
    accessCount: number;           // 被唤醒/命中的次数，用于频率强化；type==="fact" 时填 0 占位
    lastRecalledAt: number;        // 最近一次被唤醒的时间（ms epoch），初始等于 createdAt；type==="fact" 时填 createdAt 占位
    tags: string[];                // 用于关键词唤醒命中 + 3D 视图里的同标签连线
    relatedTo: string[];           // 显式关联的其它记忆 id，用于 3D 视图连线
    trigger: FloatmarkTrigger;
    summary: string;               // 一句话摘要，列表/3D 视图悬浮展示用，不需要拉完整文件
    /** 仅 type === "fact" 时有值：区分恒定事实 / 可变偏好，决定查重命中后的覆盖策略（见 FloatmarkFactKind 定义） */
    factKind?: FloatmarkFactKind;
};

/**
 * memories/{id}.json 单条记忆的完整内容。
 */
export type FloatmarkMemory = {
    id: string;
    createdAt: number;
    type: FloatmarkMemoryType;
    content: string;               // 发生了什么（海马体式的事件记录）；type==="fact" 时是事实本身的客观描述
    reflection: string;             // 角色对这件事的主观认知/心境（可为空，迁移数据常为空）；type==="fact" 时通常为空
    trigger: FloatmarkTrigger;
    sourceEvent?: string;           // 可选：来源场景，如 "chat" / "moments" / "offline"
    embedding?: number[];           // 可选：语义向量，按需加载，不进 index.json
    /** 仅 type === "fact" 时有值，含义同 FloatmarkIndexEntry.factKind（索引与正文保持一致） */
    factKind?: FloatmarkFactKind;
};

/**
 * index.json 整体结构。
 */
export type FloatmarkIndex = {
    characterId: string;
    updatedAt: number;             // 仓库侧最后一次更新时间，用于和本机缓存比对版本
    memories: FloatmarkIndexEntry[];
};

/**
 * 单个角色的浮痕仓库连接配置。
 * token 只读写、不展示明文、不提供复制；会随整体数据备份一起导出（见产品侧说明）。
 */
export type FloatmarkRepoConfig = {
    characterId: string;
    owner: string;
    repo: string;
    branch: string;                // 默认 "main"
    token: string;
    enabled: boolean;              // 是否已对该角色启用浮痕接管
    migratedAt?: number;            // 存量迁移完成的时间；未迁移过为 undefined
    createdAt: number;
    updatedAt: number;
};

/**
 * 兜底结算配置（按角色），对应产品侧"轮次结算 / 时间结算"两个独立开关。
 */
export type FloatmarkFallbackConfig = {
    characterId: string;
    turnEnabled: boolean;
    turnThreshold: number;          // 默认 45
    timeEnabled: boolean;
    timeThresholdMs: number;        // 默认 3 小时 = 3 * 60 * 60 * 1000
    // 计数器状态：触发一次后清零重新计时
    turnsSinceLastSettlement: number;
    lastSettlementAt: number;       // ms epoch
};

export const DEFAULT_FALLBACK_TURN_THRESHOLD = 45;
export const DEFAULT_FALLBACK_TIME_THRESHOLD_MS = 3 * 60 * 60 * 1000;

export function createDefaultFallbackConfig(characterId: string, now = Date.now()): FloatmarkFallbackConfig {
    return {
        characterId,
        turnEnabled: true,
        turnThreshold: DEFAULT_FALLBACK_TURN_THRESHOLD,
        timeEnabled: true,
        timeThresholdMs: DEFAULT_FALLBACK_TIME_THRESHOLD_MS,
        turnsSinceLastSettlement: 0,
        lastSettlementAt: now,
    };
}

/**
 * 自主写入的重要度/情绪强度门槛（可在角色配置页调整，这里是默认值）。
 */
export const DEFAULT_IMPORTANCE_THRESHOLD = 7.5;
export const DEFAULT_EMOTION_THRESHOLD = 7.5;

/**
 * 本机缓存里，某个角色浮痕数据的整体快照（供缓存层存取使用）。
 */
export type FloatmarkCacheSnapshot = {
    characterId: string;
    index: FloatmarkIndex;
    memories: Record<string, FloatmarkMemory>; // 按 id 索引，按需填充（不要求全量常驻）
    cachedAt: number;              // 本机缓存最后一次与仓库同步的时间
};

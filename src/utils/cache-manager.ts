// 缓存管理器 - 提供通用内存缓存能力

import { createLogger } from '../utils/logger.js';

const logger = createLogger('CacheManager');

/**
 * 缓存配置
 */
export interface CacheOptions {
  /** 默认过期时间（毫秒），0 表示永不过期 */
  defaultTTL?: number;
  /** 最大缓存条目数，0 表示无限制 */
  maxSize?: number;
  /** 是否启用 LRU 淘汰策略 */
  enableLRU?: boolean;
  /** 是否启用自适应 TTL */
  adaptiveTTL?: boolean;
  /** 自适应 TTL 上限（毫秒） */
  maxTTL?: number;
  /** 自适应 TTL 下限（毫秒） */
  minTTL?: number;
  /** TTL 调整乘数（默认 1.5） */
  ttlMultiplier?: number;
  /** 缓存命中回调 */
  onHit?: (key: string) => void;
  /** 缓存miss回调 */
  onMiss?: (key: string) => void;
  /** 缓存过期回调 */
  onExpire?: (key: string, value: unknown) => void;
}

/**
 * 缓存条目
 */
interface CacheEntry<T> {
  value: T;
  baseTTL: number;      // 原始 TTL
  currentTTL: number;   // 当前 TTL（可能被自适应调整）
  expiresAt: number;    // 绝对过期时间
  accessCount: number;
  lastAccessed: number;
  createdAt: number;
}

/**
 * 缓存统计
 */
export interface CacheStats {
  hits: number;
  misses: number;
  evictions: number;
  expirations: number;
  size: number;
  hitRate: number;
}

/**
 * 通用缓存管理器
 * 支持 TTL、LRU、统计等功能
 */
// 时间常量（毫秒）
const ONE_MINUTE = 60 * 1000;
const FIVE_MINUTES = 5 * ONE_MINUTE;
const TEN_MINUTES = 10 * ONE_MINUTE;
const THIRTY_MINUTES = 30 * ONE_MINUTE;
const ONE_HOUR = 60 * ONE_MINUTE;

/**
 * 缓存管理器
 */
export class CacheManager<T = unknown> {
  private cache: Map<string, CacheEntry<T>> = new Map();
  private options: Required<CacheOptions>;
  private stats: {
    hits: number;
    misses: number;
    evictions: number;
    expirations: number;
  };
  /** 定期清理定时器 */
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  /** 自适应 TTL 的命中率历史（滑动窗口） */
  private hitRateWindow: number[] = [];
  /** 滑动窗口大小（最近 N 次访问的命中率） */
  private static readonly HIT_RATE_WINDOW_SIZE = 20;

  constructor(options: CacheOptions = {}) {
    const defaultTTL = options.defaultTTL ?? FIVE_MINUTES;
    this.options = {
      defaultTTL,
      maxSize: options.maxSize ?? 1000,
      enableLRU: options.enableLRU ?? true,
      adaptiveTTL: options.adaptiveTTL ?? true,
      maxTTL: options.maxTTL ?? Math.max(defaultTTL * 4, ONE_HOUR),
      minTTL: options.minTTL ?? Math.min(defaultTTL * 0.1, ONE_MINUTE),
      ttlMultiplier: options.ttlMultiplier ?? 1.5,
      onHit: options.onHit ?? (() => { /* empty callback */ }),
      onMiss: options.onMiss ?? (() => { /* empty callback */ }),
      onExpire: options.onExpire ?? (() => { /* empty callback */ }),
    };

    this.stats = {
      hits: 0,
      misses: 0,
      evictions: 0,
      expirations: 0,
    };

    // 定期清理过期缓存
    this.startCleanupTimer();
  }

  /**
   * 设置缓存
   */
  set(key: string, value: T, ttl?: number): void {
    const baseTTL = ttl ?? this.options.defaultTTL;
    const currentTTL = baseTTL;

    // 检查是否需要淘汰
    if (this.options.maxSize > 0 && this.cache.size >= this.options.maxSize) {
      this.evict();
    }

    this.cache.set(key, {
      value,
      baseTTL,
      currentTTL,
      expiresAt: baseTTL > 0 ? Date.now() + baseTTL : 0,
      accessCount: 0,
      lastAccessed: Date.now(),
      createdAt: Date.now(),
    });

    logger.debug('Cache set', { key, baseTTL, currentTTL });
  }

  /**
   * 获取缓存
   */
  get(key: string): T | undefined {
    const entry = this.cache.get(key);

    if (!entry) {
      this.stats.misses++;
      this.recordHitRate(0);
      this.options.onMiss(key);
      logger.debug('Cache miss', { key });
      return undefined;
    }

    // 检查是否过期
    if (entry.expiresAt > 0 && Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      this.stats.expirations++;
      this.recordHitRate(0);
      this.options.onExpire(key, entry.value);
      this.options.onMiss(key);
      logger.debug('Cache expired', { key });
      return undefined;
    }

    // 更新访问统计
    entry.accessCount++;
    entry.lastAccessed = Date.now();

    // 自适应 TTL：每次访问都重新评估 TTL
    if (this.options.adaptiveTTL) {
      this.adjustEntryTTL(entry);
    }

    // LRU: 移到最新位置
    if (this.options.enableLRU) {
      this.cache.set(key, entry);
    }

    this.stats.hits++;
    this.recordHitRate(1);
    this.options.onHit(key);
    logger.debug('Cache hit', { key, currentTTL: entry.currentTTL });

    return entry.value;
  }

  /**
   * 获取缓存（如果不存在则设置）
   */
  getOrSet(key: string, factory: () => T, ttl?: number): T {
    const existing = this.get(key);
    if (existing !== undefined) {
      return existing;
    }

    const value = factory();
    this.set(key, value, ttl);
    return value;
  }

  /**
   * 异步获取缓存（如果不存在则设置）
   */
  async getOrSetAsync(key: string, factory: () => Promise<T>, ttl?: number): Promise<T> {
    const existing = this.get(key);
    if (existing !== undefined) {
      return existing;
    }

    const value = await factory();
    this.set(key, value, ttl);
    return value;
  }

  /**
   * 检查缓存是否存在（未过期）
   */
  has(key: string): boolean {
    const entry = this.cache.get(key);
    
    if (!entry) {
      return false;
    }

    if (entry.expiresAt > 0 && Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      this.stats.expirations++;
      return false;
    }

    return true;
  }

  /**
   * 删除缓存
   */
  delete(key: string): boolean {
    return this.cache.delete(key);
  }

  /**
   * 清空缓存
   */
  clear(): void {
    const size = this.cache.size;
    this.cache.clear();
    logger.info('Cache cleared', { entriesRemoved: size });
  }

  /**
   * 批量删除（支持模式匹配）
   */
  deleteByPattern(pattern: string | RegExp): number {
    let count = 0;
    const regex = typeof pattern === 'string' 
      ? new RegExp(pattern.replace(/\*/g, '.*')) 
      : pattern;

    for (const key of this.cache.keys()) {
      if (regex.test(key)) {
        this.cache.delete(key);
        count++;
      }
    }

    logger.debug('Cache pattern delete', { pattern, count });
    return count;
  }

  /**
   * 记录命中率到滑动窗口
   */
  private recordHitRate(hit: 0 | 1): void {
    this.hitRateWindow.push(hit);
    if (this.hitRateWindow.length > CacheManager.HIT_RATE_WINDOW_SIZE) {
      this.hitRateWindow.shift();
    }
  }

  /**
   * 获取当前滑动窗口内的命中率
   */
  private getCurrentHitRate(): number {
    if (this.hitRateWindow.length === 0) return 0;
    const sum = this.hitRateWindow.reduce((a, b) => a + b, 0);
    return sum / this.hitRateWindow.length;
  }

  /**
   * 自适应调整条目的 TTL
   * - 命中率 > 80% → 延长 TTL（热点数据）
   * - 命中率 < 20% → 缩短 TTL（冷数据）
   */
  private adjustEntryTTL(entry: CacheEntry<T>): void {
    const hitRate = this.getCurrentHitRate();

    if (hitRate > 0.8) {
      // 热点数据：延长 TTL，但不超过 maxTTL
      const newTTL = Math.min(
        entry.currentTTL * this.options.ttlMultiplier,
        this.options.maxTTL
      );
      entry.currentTTL = newTTL;
      entry.expiresAt = Date.now() + newTTL;
      logger.debug('Adaptive TTL extended', {
        hitRate: hitRate.toFixed(2),
        newTTL,
      });
    } else if (hitRate < 0.2 && entry.currentTTL > this.options.minTTL) {
      // 冷数据：缩短 TTL，但不低于 minTTL
      const newTTL = Math.max(
        entry.currentTTL / this.options.ttlMultiplier,
        this.options.minTTL
      );
      entry.currentTTL = newTTL;
      entry.expiresAt = Date.now() + newTTL;
      logger.debug('Adaptive TTL shortened', {
        hitRate: hitRate.toFixed(2),
        newTTL,
      });
    }
  }

  /**
   * 获取缓存统计
   */
  getStats(): CacheStats {
    const total = this.stats.hits + this.stats.misses;
    return {
      ...this.stats,
      size: this.cache.size,
      hitRate: total > 0 ? this.stats.hits / total : 0,
    };
  }

  /**
   * 重置统计
   */
  resetStats(): void {
    this.stats = {
      hits: 0,
      misses: 0,
      evictions: 0,
      expirations: 0,
    };
    this.hitRateWindow = [];
  }

  /**
   * 获取缓存大小
   */
  size(): number {
    return this.cache.size;
  }

  /**
   * 获取所有缓存键
   */
  keys(): string[] {
    return Array.from(this.cache.keys());
  }

  /**
   * 手动触发过期清理
   */
  cleanup(): number {
    let cleaned = 0;
    const now = Date.now();

    for (const [key, entry] of this.cache.entries()) {
      if (entry.expiresAt > 0 && now > entry.expiresAt) {
        this.cache.delete(key);
        this.stats.expirations++;
        this.options.onExpire(key, entry.value);
        cleaned++;
      }
    }

    return cleaned;
  }

  /**
   * 淘汰最少使用的缓存项
   */
  private evict(): void {
    if (!this.options.enableLRU || this.cache.size === 0) {
      // 如果没有启用 LRU，删除最老的
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) {
        this.cache.delete(oldestKey);
        this.stats.evictions++;
      }
      return;
    }

    // LRU: 删除最少使用的
    let minAccess = Infinity;
    let lruKey: string | null = null;

    for (const [key, entry] of this.cache.entries()) {
      if (entry.accessCount < minAccess) {
        minAccess = entry.accessCount;
        lruKey = key;
      }
    }

    if (lruKey) {
      this.cache.delete(lruKey);
      this.stats.evictions++;
      logger.debug('LRU eviction', { key: lruKey, accessCount: minAccess });
    }
  }

  /**
   * 启动定期清理定时器
   */
  private startCleanupTimer(): void {
    this.cleanupTimer = setInterval(() => {
      const cleaned = this.cleanup();
      if (cleaned > 0) {
        logger.debug('Periodic cache cleanup', { cleaned });
      }
    }, ONE_MINUTE);
  }

  /**
   * 销毁缓存管理器（清理定时器）
   */
  destroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.cache.clear();
    logger.debug('CacheManager destroyed');
  }
}

/**
 * 创建指定类型的缓存实例
 */
export function createCache<T>(options?: CacheOptions): CacheManager<T> {
  return new CacheManager<T>(options);
}

// ========== 专用缓存工厂 ==========

/**
 * 创建结果缓存（用于 Skill 执行结果）
 * 启用自适应 TTL：热点结果（如热门模板）延长缓存
 */
export function createResultCache(): CacheManager {
  return new CacheManager({
    defaultTTL: TEN_MINUTES,
    maxSize: 500,
    enableLRU: true,
    adaptiveTTL: true,
    maxTTL: TEN_MINUTES * 4,
    minTTL: ONE_MINUTE,
  });
}

/**
 * 创建知识库搜索缓存
 * 启用自适应 TTL：热门搜索词延长缓存
 */
export function createSearchCache(): CacheManager {
  return new CacheManager({
    defaultTTL: THIRTY_MINUTES,
    maxSize: 200,
    enableLRU: true,
    adaptiveTTL: true,
    maxTTL: THIRTY_MINUTES * 2,
    minTTL: FIVE_MINUTES,
  });
}

/**
 * 创建模板缓存
 * 禁用自适应 TTL：模板相对稳定，不需要动态调整
 */
export function createTemplateCache(): CacheManager {
  return new CacheManager({
    defaultTTL: ONE_HOUR,
    maxSize: 100,
    enableLRU: false,
    adaptiveTTL: false,
  });
}

export default CacheManager;

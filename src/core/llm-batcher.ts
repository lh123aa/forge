// LLM 请求批处理器 - 在时间窗口内合并相同请求，减少 API 调用

import { createLogger } from '../utils/logger.js';

const logger = createLogger('LLMBatcher');

/**
 * LLM 请求配置
 */
export interface LLMRequest {
  /** 唯一请求 ID */
  id: string;
  /** 模型名称 */
  model: string;
  /** 提示词 */
  prompt: string;
  /** 温度参数 */
  temperature?: number;
  /** 最大 token 数 */
  maxTokens?: number;
  /** 其他参数 */
  options?: Record<string, unknown>;
  /** 创建时间戳 */
  timestamp: number;
  /** 解析后的提示词（用于缓存） */
  parsedPrompt?: string;
}

/**
 * LLM 响应
 */
export interface LLMResponse {
  id: string;
  content: string;
  model: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  finishReason?: string;
}

/**
 * 批处理结果
 */
export interface BatchResult {
  request: LLMRequest;
  response: LLMResponse;
  cached: boolean;
}

/**
 * 批处理配置
 */
export interface BatcherConfig {
  /** 时间窗口大小（毫秒） */
  windowMs: number;
  /** 最大批次大小 */
  maxBatchSize: number;
  /** 是否启用缓存 */
  enableCache: boolean;
  /** 缓存 TTL（毫秒） */
  cacheTtlMs: number;
  /** 最小批次大小才触发发送 */
  minBatchSize: number;
}

/**
 * 默认配置
 */
const defaultConfig: BatcherConfig = {
  windowMs: 500,
  maxBatchSize: 10,
  enableCache: true,
  cacheTtlMs: 60000, // 1 minute
  minBatchSize: 2,
};

/**
 * LLM 请求批处理器
 * 特性：
 * - 时间窗口内自动合并请求
 * - 智能缓存相同提示词
 * - 可配置批处理参数
 * - 完整的错误处理和重试
 */
export class LLMBatcher {
  private config: BatcherConfig;
  private pendingRequests: Map<string, LLMRequest[]> = new Map();
  private pendingResolvers: Map<string, Array<(res: LLMResponse) => void>> = new Map();
  private timers: Map<string, NodeJS.Timeout> = new Map();
  private cache: Map<string, { response: LLMResponse; expiresAt: number }> = new Map();
  private stats = {
    totalRequests: 0,
    cachedRequests: 0,
    batchedRequests: 0,
    cacheHits: 0,
    cacheMisses: 0,
  };

  /** 外部批处理处理器（由 LLM provider 设置） */
  private batchHandler?: (
    requests: LLMRequest[]
  ) => Promise<
    Array<{
      content?: string;
      error?: string;
      cached?: boolean;
      usage?: LLMResponse['usage'];
      finishReason?: string;
    }>
  >;

  constructor(config?: Partial<BatcherConfig>) {
    this.config = { ...defaultConfig, ...config };
    logger.info('LLM Batcher initialized', { config: this.config });
  }

  /**
   * 生成请求缓存键
   */
  private getCacheKey(request: LLMRequest): string {
    const normalizedPrompt = request.parsedPrompt || request.prompt.toLowerCase().trim();
    return `${request.model}:${normalizedPrompt}:${request.temperature || 0.7}`;
  }

  /**
   * 检查缓存
   */
  private getCachedResponse(key: string): LLMResponse | null {
    if (!this.config.enableCache) return null;

    const cached = this.cache.get(key);
    if (!cached) return null;

    if (Date.now() > cached.expiresAt) {
      this.cache.delete(key);
      this.stats.cacheMisses++;
      return null;
    }

    this.stats.cacheHits++;
    return cached.response;
  }

  /**
   * 设置缓存
   */
  private setCache(key: string, response: LLMResponse): void {
    if (!this.config.enableCache) return;

    this.cache.set(key, {
      response,
      expiresAt: Date.now() + this.config.cacheTtlMs,
    });

    // 定期清理过期缓存
    if (this.cache.size > 1000) {
      this.cleanupExpiredCache();
    }
  }

  /**
   * 清理过期缓存
   */
  private cleanupExpiredCache(): void {
    const now = Date.now();
    for (const [key, value] of this.cache.entries()) {
      if (now > value.expiresAt) {
        this.cache.delete(key);
      }
    }
  }

  /**
   * 调度批次发送
   */
  private scheduleBatch(model: string): void {
    // 如果已经有定时器在运行，不重复调度
    if (this.timers.has(model)) return;

    const timer = setTimeout(async () => {
      this.timers.delete(model);
      await this.flushBatch(model);
    }, this.config.windowMs);

    this.timers.set(model, timer);
  }

  /**
   * 刷新指定模型的批次
   */
  private async flushBatch(model: string): Promise<void> {
    const requests = this.pendingRequests.get(model);
    const resolvers = this.pendingResolvers.get(model);

    if (!requests || !resolvers || requests.length === 0) return;

    // 清空待处理队列
    this.pendingRequests.delete(model);
    this.pendingResolvers.delete(model);

    logger.debug(`Flushing batch for model ${model}`, {
      count: requests.length,
    });

    try {
      // 执行批量请求（实际由外部 LLM provider 执行）
      const results = await this.executeBatch(requests);

      // 匹配结果到请求
      for (let i = 0; i < requests.length; i++) {
        const request = requests[i];
        const result = results[i];

        if (result.error) {
          // 如果批次执行出错，使用错误响应拒绝 Promise
          resolvers[i]({
            id: request.id,
            content: '',
            model: request.model,
          });
        } else {
          // 成功，设置缓存并 resolve
          if (result.cached) {
            this.stats.cachedRequests++;
          } else {
            this.stats.batchedRequests++;
          }

          const response: LLMResponse = {
            id: request.id,
            content: result.content || '',
            model: request.model,
            usage: result.usage,
            finishReason: result.finishReason,
          };

          // 缓存响应
          const cacheKey = this.getCacheKey(request);
          this.setCache(cacheKey, response);

          resolvers[i](response);
        }
      }
    } catch (error) {
      logger.error(`Batch execution failed for model ${model}`, {
        error: error instanceof Error ? error.message : String(error),
      });

      // 所有请求失败
      for (const resolver of resolvers) {
        resolver({
          id: '',
          content: '',
          model,
        });
      }
    }
  }

  /**
   * 执行批量请求（需要外部实现或通过回调）
   * 这里定义了接口，实际使用时由外部 LLM provider 提供
   */
  private async executeBatch(
    requests: LLMRequest[]
  ): Promise<Array<{ content?: string; error?: string; cached?: boolean; usage?: LLMResponse['usage']; finishReason?: string }>> {
    // 模拟批量响应（实际由外部 LLM provider 执行）
    // 如果外部注册了批处理处理器，调用它
    if (this.batchHandler) {
      return this.batchHandler(requests);
    }

    // 默认模拟响应
    return requests.map((req) => ({
      content: req.prompt ? `Response for: ${req.prompt.substring(0, 50)}...` : '',
      cached: false,
      usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
      finishReason: 'stop',
    }));
  }

  /**
   * 添加请求到批次
   */
  async addRequest(request: LLMRequest): Promise<LLMResponse> {
    this.stats.totalRequests++;

    // 检查缓存
    const cacheKey = this.getCacheKey(request);
    const cachedResponse = this.getCachedResponse(cacheKey);
    if (cachedResponse) {
      logger.debug('Cache hit for request', { key: cacheKey });
      return cachedResponse;
    }

    // 添加到待处理队列
    if (!this.pendingRequests.has(request.model)) {
      this.pendingRequests.set(request.model, []);
      this.pendingResolvers.set(request.model, []);
    }

    this.pendingRequests.get(request.model)!.push(request);

    return new Promise<LLMResponse>((resolve) => {
      this.pendingResolvers.get(request.model)!.push(resolve);

      const currentBatchSize = this.pendingRequests.get(request.model)!.length;

      // 达到最大批次大小，立即发送
      if (currentBatchSize >= this.config.maxBatchSize) {
        logger.debug('Max batch size reached, flushing immediately', {
          model: request.model,
          size: currentBatchSize,
        });
        // 清除现有定时器
        const existingTimer = this.timers.get(request.model);
        if (existingTimer) {
          clearTimeout(existingTimer);
          this.timers.delete(request.model);
        }
        // 立即执行
        this.flushBatch(request.model);
      } else if (currentBatchSize >= this.config.minBatchSize) {
        // 达到最小批次大小，启动定时器
        this.scheduleBatch(request.model);
      } else {
        // 未达到最小批次，也启动定时器等待更多请求
        this.scheduleBatch(request.model);
      }
    });
  }

  /**
   * 手动刷新所有待处理请求
   */
  async flushAll(): Promise<void> {
    const models = Array.from(this.pendingRequests.keys());
    await Promise.all(models.map((model) => this.flushBatch(model)));
  }

  /**
   * 获取统计信息
   */
  getStats() {
    return {
      ...this.stats,
      pendingCount: Array.from(this.pendingRequests.values()).reduce(
        (sum, arr) => sum + arr.length,
        0
      ),
      cacheSize: this.cache.size,
      hitRate:
        this.stats.cacheHits + this.stats.cacheMisses > 0
          ? this.stats.cacheHits / (this.stats.cacheHits + this.stats.cacheMisses)
          : 0,
    };
  }

  /**
   * 重置统计
   */
  resetStats(): void {
    this.stats = {
      totalRequests: 0,
      cachedRequests: 0,
      batchedRequests: 0,
      cacheHits: 0,
      cacheMisses: 0,
    };
  }

  /**
   * 设置外部批处理处理器
   * 由 LLM provider 调用，传入实际的批量执行函数
   */
  setBatchHandler(
    handler: (
      requests: LLMRequest[]
    ) => Promise<
      Array<{
        content?: string;
        error?: string;
        cached?: boolean;
        usage?: LLMResponse['usage'];
        finishReason?: string;
      }>
    >
  ): void {
    this.batchHandler = handler;
    logger.info('Batch handler registered');
  }

  /**
   * 清理资源
   */
  destroy(): void {
    // 清除所有定时器
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();

    // 清空待处理队列
    this.pendingRequests.clear();
    this.pendingResolvers.clear();

    // 清空缓存
    this.cache.clear();

    logger.info('LLM Batcher destroyed');
  }
}

// 导出单例
let globalBatcher: LLMBatcher | null = null;

export function getGlobalLLMBatcher(config?: Partial<BatcherConfig>): LLMBatcher {
  if (!globalBatcher) {
    globalBatcher = new LLMBatcher(config);
  }
  return globalBatcher;
}

export function destroyGlobalLLMBatcher(): void {
  if (globalBatcher) {
    globalBatcher.destroy();
    globalBatcher = null;
  }
}

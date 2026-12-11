import { MAX_BATCH_CHARS, MAX_BATCH_ITEMS, TARGET_LANGUAGES } from '../shared/constants';
import { AppError, isAbortError, normalizeError } from '../shared/errors';
import type {
  GlossaryEntry,
  ModelConfig,
  TranslateBatchData,
  TranslateBatchRequest,
  TranslationStyle,
} from '../shared/types';
import { sleep } from '../shared/utils';
import { createChatProvider } from '../providers/factory';
import { isQwenMtModel } from '../providers/openai';
import type { ChatMessage, ModelApiProvider } from '../providers/types';
import type { SettingsRepository } from '../settings/repository';
import { taskChatModel } from '../settings/validation';
import { buildCacheKey, TranslationCache } from './cache';
import { parseTranslationPayload } from './parse';
import { protectText, restoreText } from './placeholder';
import { buildSingleSystemPrompt, buildSystemPrompt, buildUserPrompt } from './prompt';
import { joinTranslatedPieces, splitLongText, type TextPiece } from './segments';

export interface TranslationServiceDeps {
  providerFactory?: (model: ModelConfig) => ModelApiProvider;
  retryDelaysMs?: number[];
}

interface WorkItem {
  workId: string;
  chunkIndex: number;
  pieceIndex: number;
  text: string;
  separator: string;
  cacheKey: string;
  cached?: string;
}

interface TranslationOptions {
  sourceLanguage: string;
  targetLanguage: string;
  style: TranslationStyle;
  customPrompt: string;
  context: string;
  glossary: GlossaryEntry[];
  useGlossary: boolean;
  taskLabel: string;
}

const TARGET_CODES = new Set<string>(TARGET_LANGUAGES.map((language) => language.code));
const MAX_REQUEST_CHUNKS = 200;
const MAX_REQUEST_CHARS = 120_000;
const QWEN_MT_DELIMITER = '<<<IHOU_SEG>>>';

const QWEN_MT_LANGUAGES: Record<string, string> = {
  auto: 'auto',
  'zh-CN': 'Chinese',
  'zh-TW': 'Traditional Chinese',
  en: 'English',
  ja: 'Japanese',
  ko: 'Korean',
  fr: 'French',
  de: 'German',
  es: 'Spanish',
  ru: 'Russian',
  pt: 'Portuguese',
  it: 'Italian',
  ar: 'Arabic',
  hi: 'Hindi',
  th: 'Thai',
  vi: 'Vietnamese',
  tr: 'Turkish',
  id: 'Indonesian',
  nl: 'Dutch',
  pl: 'Polish',
};

function qwenMtLang(code: string): string {
  return QWEN_MT_LANGUAGES[code] ?? 'English';
}

export class TranslationService {
  constructor(
    private readonly repository: SettingsRepository,
    private readonly cache: TranslationCache,
    private readonly deps: TranslationServiceDeps = {},
  ) {}

  async translateBatch(
    request: TranslateBatchRequest,
    signal?: AbortSignal,
  ): Promise<TranslateBatchData> {
    if (!request || !Array.isArray(request.chunks) || request.chunks.length === 0) {
      throw new AppError('INVALID_REQUEST', '没有需要翻译的文本。');
    }
    if (request.chunks.length > MAX_REQUEST_CHUNKS) {
      throw new AppError('INVALID_REQUEST', '单次翻译段落过多，请分批请求。');
    }
    if (request.chunks.some((chunk) => typeof chunk !== 'string')) {
      throw new AppError('INVALID_REQUEST', '翻译文本必须是字符串。');
    }
    const totalChars = request.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    if (totalChars > MAX_REQUEST_CHARS) {
      throw new AppError('INVALID_REQUEST', '单次翻译内容过长，请减少文本后重试。');
    }
    if (signal?.aborted) throw new AppError('CANCELLED');

    const settings = await this.repository.load();
    this.cache.setMaxEntries(settings.cache.maxEntries);
    await this.cache.init();

    const model = this.resolveModel(settings, request);
    const sourceLanguage = request.sourceLanguage || settings.languages.source || 'auto';
    const targetLanguage =
      request.targetLanguage && TARGET_CODES.has(request.targetLanguage)
        ? request.targetLanguage
        : settings.languages.target;
    if (sourceLanguage === targetLanguage) {
      throw new AppError('INVALID_REQUEST', '源语言与目标语言相同，请选择不同的目标语言。');
    }
    const style = request.style ?? settings.translation.style;
    const glossary = settings.translation.useGlossary ? settings.translation.glossary : [];
    const context = [settings.translation.context.trim(), request.context?.trim().slice(0, 1000)]
      .filter(Boolean)
      .join('\n');
    const options: TranslationOptions = {
      sourceLanguage,
      targetLanguage,
      style,
      customPrompt: settings.translation.customPrompt,
      context,
      glossary,
      useGlossary: settings.translation.useGlossary,
      taskLabel:
        request.task === 'subtitles'
          ? '视频字幕翻译（保持字幕简短，不合并相邻条目）'
          : request.task === 'quality'
            ? '高质量文本翻译'
            : '网页文本翻译',
    };

    const provider = this.deps.providerFactory?.(model) ?? createChatProvider(model);
    const workByChunk: WorkItem[][] = [];
    const pending: WorkItem[] = [];
    let cachedCount = 0;

    request.chunks.forEach((chunk, chunkIndex) => {
      if (!chunk.trim()) {
        workByChunk[chunkIndex] = [];
        return;
      }
      const pieces = splitLongText(chunk, 1800);
      const items: WorkItem[] = pieces.map((piece, pieceIndex) => {
        const cacheKey = buildCacheKey({
          model,
          text: piece.text,
          sourceLanguage,
          targetLanguage,
          style,
          customPrompt: settings.translation.customPrompt,
          context,
          glossary: settings.translation.glossary,
          useGlossary: settings.translation.useGlossary,
        });
        return {
          workId: `${chunkIndex}:${pieceIndex}`,
          chunkIndex,
          pieceIndex,
          text: piece.text,
          separator: piece.separator,
          cacheKey,
        };
      });
      for (const item of items) {
        if (!request.bypassCache) {
          const cached = this.cache.get(item.cacheKey);
          if (cached !== undefined) {
            item.cached = cached;
            cachedCount += 1;
          }
        }
        if (item.cached === undefined) pending.push(item);
      }
      workByChunk[chunkIndex] = items;
    });

    // Deduplicate identical pieces within the same batch so repeated UI labels
    // or subtitle lines are only translated once per request.
    const uniquePending: WorkItem[] = [];
    const duplicatesByKey = new Map<string, WorkItem[]>();
    for (const item of pending) {
      const existing = duplicatesByKey.get(item.cacheKey);
      if (existing) {
        existing.push(item);
      } else {
        duplicatesByKey.set(item.cacheKey, [item]);
        uniquePending.push(item);
      }
    }

    const groups = groupWorkItems(uniquePending);
    for (const group of groups) {
      if (signal?.aborted) throw new AppError('CANCELLED');
      const translations = await this.translateGroup(group, provider, options, signal);
      for (const item of group) {
        const translation = translations.get(item.workId);
        if (translation === undefined) {
          throw new AppError('INVALID_RESPONSE', '模型返回结果未能覆盖全部段落。');
        }
        for (const dup of duplicatesByKey.get(item.cacheKey) ?? [item]) {
          dup.cached = translation;
        }
        this.cache.set(item.cacheKey, translation);
      }
    }

    if (uniquePending.length > 0) await this.cache.persist();

    const translations = request.chunks.map((chunk, chunkIndex) => {
      if (!chunk.trim()) return chunk;
      const items = workByChunk[chunkIndex] ?? [];
      const pieces: TextPiece[] = items.map((item) => ({
        text: item.text,
        separator: item.separator,
      }));
      return joinTranslatedPieces(
        pieces,
        items.map((item) => item.cached ?? ''),
      );
    });

    return {
      translations,
      modelId: model.id,
      modelName: model.name,
      cachedCount,
    };
  }

  /**
   * Stream a single text translation (used by selection popover for low-latency
   * progressive output). Falls back cleanly if the provider ignores stream=true.
   */
  async translateSingleStream(
    request: {
      requestId: string;
      text: string;
      task?: TranslateBatchRequest['task'];
      modelId?: string;
      sourceLanguage?: string;
      targetLanguage?: string;
      context?: string;
      bypassCache?: boolean;
    },
    onDelta: (accumulatedText: string) => void,
    signal?: AbortSignal,
  ): Promise<{ translation: string; modelId: string; modelName: string; cached: boolean }> {
    const trimmed = request.text.trim();
    if (!trimmed) throw new AppError('INVALID_REQUEST', '没有需要翻译的文本。');
    if (trimmed.length > MAX_REQUEST_CHARS) {
      throw new AppError('INVALID_REQUEST', '翻译文本过长，请分段翻译。');
    }
    if (signal?.aborted) throw new AppError('CANCELLED');

    const settings = await this.repository.load();
    this.cache.setMaxEntries(settings.cache.maxEntries);
    await this.cache.init();

    const task = request.task ?? 'webpage';
    const model = this.resolveModel(settings, {
      requestId: request.requestId,
      task,
      chunks: [trimmed],
      modelId: request.modelId,
    });
    const sourceLanguage = request.sourceLanguage || settings.languages.source || 'auto';
    const targetLanguage =
      request.targetLanguage && TARGET_CODES.has(request.targetLanguage)
        ? request.targetLanguage
        : settings.languages.target;
    if (sourceLanguage === targetLanguage) {
      throw new AppError('INVALID_REQUEST', '源语言与目标语言相同，请选择不同的目标语言。');
    }
    const style = settings.translation.style;
    const glossary = settings.translation.useGlossary ? settings.translation.glossary : [];
    const context = [settings.translation.context.trim(), request.context?.trim().slice(0, 1000)]
      .filter(Boolean)
      .join('\n');

    const cacheKey = buildCacheKey({
      model,
      text: trimmed,
      sourceLanguage,
      targetLanguage,
      style,
      customPrompt: settings.translation.customPrompt,
      context,
      glossary: settings.translation.glossary,
      useGlossary: settings.translation.useGlossary,
    });
    if (!request.bypassCache) {
      const cached = this.cache.get(cacheKey);
      if (cached !== undefined) {
        onDelta(cached);
        return { translation: cached, modelId: model.id, modelName: model.name, cached: true };
      }
    }

    const provider = this.deps.providerFactory?.(model) ?? createChatProvider(model);
    const protectedText = protectText(trimmed, glossary);
    const qwenMt = isQwenMtModel(model.modelId);
    const messages: ChatMessage[] = qwenMt
      ? [{ role: 'user', content: protectedText.text }]
      : [
          {
            role: 'system',
            content: buildSingleSystemPrompt({
              sourceLanguage,
              targetLanguage,
              style,
              customPrompt: settings.translation.customPrompt,
              context,
            }),
          },
          { role: 'user', content: protectedText.text },
        ];
    const extraBody = qwenMt
      ? {
          translation_options: {
            source_lang: qwenMtLang(sourceLanguage),
            target_lang: qwenMtLang(targetLanguage),
          },
        }
      : undefined;

    let rawAccumulated = '';
    const result = await this.withRetry(
      () => {
        rawAccumulated = '';
        return provider.chat(messages, {
          signal,
          stream: true,
          extraBody,
          onDelta: (delta) => {
            rawAccumulated += delta;
            let preview = rawAccumulated;
            for (const replacement of protectedText.replacements) {
              preview = preview.split(replacement.token).join(replacement.value);
            }
            onDelta(preview);
          },
        });
      },
      signal,
    );
    const restored = restoreText(result.content.trim(), protectedText).trim();
    if (!restored) throw new AppError('INVALID_RESPONSE', '模型返回了空译文。');
    this.cache.set(cacheKey, restored);
    await this.cache.persist();
    onDelta(restored);
    return { translation: restored, modelId: model.id, modelName: model.name, cached: false };
  }

  private resolveModel(
    settings: Awaited<ReturnType<SettingsRepository['load']>>,
    request: TranslateBatchRequest,
  ): ModelConfig {
    if (request.task === 'asr') {
      throw new AppError('UNSUPPORTED_PROTOCOL', '语音识别不能使用文本翻译接口。');
    }
    if (request.modelId) {
      const configured = settings.models.find((model) => model.id === request.modelId);
      if (!configured) throw new AppError('NOT_FOUND', '请求的模型配置不存在。');
      if (!configured.enabled) throw new AppError('MODEL_DISABLED');
      if (configured.protocol !== 'openai-chat') {
        throw new AppError('UNSUPPORTED_PROTOCOL', '该模型不是 Chat Completions 协议，无法翻译文本。');
      }
      return configured;
    }
    return taskChatModel(settings, request.task);
  }

  private async translateGroup(
    items: WorkItem[],
    provider: ModelApiProvider,
    options: TranslationOptions,
    signal?: AbortSignal,
  ): Promise<Map<string, string>> {
    if (items.length === 0) return new Map();
    const ids = items.map((_, index) => String(index));
    const segments = items.map((item, index) => {
      const protectedText = protectText(item.text, options.glossary);
      return { id: ids[index]!, text: protectedText.text, protectedText };
    });
    const qwenMt = isQwenMtModel(provider.model.modelId);
    const messages: ChatMessage[] = qwenMt
      ? [
          {
            role: 'user',
            content:
              segments.length === 1
                ? segments[0]!.text
                : segments.map((segment) => segment.text).join(`\n${QWEN_MT_DELIMITER}\n`),
          },
        ]
      : [
          { role: 'system', content: buildSystemPrompt() },
          {
            role: 'user',
            content: buildUserPrompt(
              segments.map((segment) => ({ id: segment.id, text: segment.text })),
              options,
            ),
          },
        ];
    const extraBody = qwenMt
      ? {
          translation_options: {
            source_lang: qwenMtLang(options.sourceLanguage),
            target_lang: qwenMtLang(options.targetLanguage),
          },
        }
      : undefined;
    try {
      const content = await this.withRetry(
        () => provider.chat(messages, { signal, extraBody }),
        signal,
      );
      if (qwenMt) {
        const parts =
          segments.length === 1
            ? [content.content.trim()]
            : content.content.split(/\s*<<<IHOU_SEG>>>\s*/).map((part) => part.trim());
        if (parts.length !== items.length) {
          throw new AppError('INVALID_RESPONSE', '专用翻译模型返回分段数量不一致。');
        }
        const result = new Map<string, string>();
        parts.forEach((text, index) => {
          const item = items[index];
          const segment = segments[index];
          if (!item || !segment) throw new AppError('INVALID_RESPONSE');
          const restored = restoreText(text, segment.protectedText);
          if (!restored.trim()) throw new AppError('INVALID_RESPONSE', '模型返回了空译文。');
          result.set(item.workId, restored);
        });
        return result;
      }
      const parsed = parseTranslationPayload(content.content, ids);
      const result = new Map<string, string>();
      parsed.forEach((entry, index) => {
        const item = items[index];
        const segment = segments[index];
        if (!item || !segment) throw new AppError('INVALID_RESPONSE');
        const restored = restoreText(entry.text, segment.protectedText);
        if (!restored.trim()) {
          throw new AppError('INVALID_RESPONSE', '模型返回了空译文。');
        }
        result.set(item.workId, restored);
      });
      return result;
    } catch (error) {
      const normalized = normalizeError(error);
      if (normalized.code !== 'INVALID_RESPONSE' || items.length <= 1) {
        throw normalized;
      }
    }

    // Fall back to individual requests so one malformed translation cannot
    // discard the whole batch. Only format failures reach this path.
    const result = new Map<string, string>();
    for (const item of items) {
      if (signal?.aborted) throw new AppError('CANCELLED');
      const translated = await this.translateGroup([item], provider, options, signal);
      const value = translated.get(item.workId);
      if (value !== undefined) result.set(item.workId, value);
    }
    return result;
  }

  private async withRetry<T>(
    operation: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const retryDelays = this.deps.retryDelaysMs ?? [700, 1800];
    let lastError: unknown;
    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      if (signal?.aborted) throw new AppError('CANCELLED');
      try {
        return await operation();
      } catch (error) {
        if (isAbortError(error)) throw new AppError('CANCELLED');
        const normalized = normalizeError(error);
        if (!normalized.retryable || attempt >= retryDelays.length) throw normalized;
        lastError = normalized;
        await sleep(retryDelays[attempt] ?? 2000, signal);
      }
    }
    throw normalizeError(lastError);
  }
}

function groupWorkItems(items: WorkItem[]): WorkItem[][] {
  const groups: WorkItem[][] = [];
  let current: WorkItem[] = [];
  let charCount = 0;
  for (const item of items) {
    if (
      current.length > 0 &&
      (current.length >= MAX_BATCH_ITEMS || charCount + item.text.length > MAX_BATCH_CHARS)
    ) {
      groups.push(current);
      current = [];
      charCount = 0;
    }
    current.push(item);
    charCount += item.text.length;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}
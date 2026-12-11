import { DEFAULT_TIMEOUT_MS } from '../shared/constants';
import { AppError, normalizeError } from '../shared/errors';
import type { ModelConfig, TestModelResult } from '../shared/types';
import { arrayBufferToBase64, createSilentWav } from '../shared/wav';
import type {
  AudioApiProvider,
  AudioTranscriptionOptions,
  AudioTranscriptionResult,
  ChatCompletionOptions,
  ChatCompletionResult,
  ChatMessage,
  ModelApiProvider,
} from './types';
import {
  classifyHttpFailure,
  fetchWithTimeout,
  parseJsonResponse,
  providerHeaders,
  readResponseText,
  resolveApiUrl,
  type FetchLike,
} from './http';

interface ChatApiResponse {
  choices?: Array<{
    message?: { content?: unknown };
    delta?: { content?: unknown };
    text?: unknown;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  };
}

export function isQwenMtModel(modelId: string): boolean {
  return /^qwen-mt/i.test(modelId.trim());
}

export function isOmniAudioModel(modelId: string): boolean {
  return /(?:omni|audio-preview)/i.test(modelId.trim());
}

interface AudioApiResponse {
  text?: unknown;
  result?: { text?: unknown };
  data?: { text?: unknown };
}

function contentToText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') parts.push(part);
      else if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
        parts.push((part as { text: string }).text);
      }
    }
    return parts.join('');
  }
  return null;
}

export class OpenAICompatibleProvider implements ModelApiProvider, AudioApiProvider {
  readonly id: string;
  readonly model: ModelConfig;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(model: ModelConfig, options: { fetchImpl?: FetchLike; timeoutMs?: number } = {}) {
    this.id = model.id;
    this.model = model;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  get protocol(): ModelConfig['protocol'] {
    return this.model.protocol;
  }

  private get secrets(): string[] {
    return [this.model.apiKey, ...Object.values(this.model.headers)];
  }

  private async request(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    return fetchWithTimeout(url, init, {
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
      signal,
      secrets: this.secrets,
    });
  }

  async chat(messages: ChatMessage[], options: ChatCompletionOptions = {}): Promise<ChatCompletionResult> {
    if (this.model.protocol !== 'openai-chat') {
      throw new AppError('UNSUPPORTED_PROTOCOL', '该配置不是 Chat Completions 协议，不能用于文本翻译。');
    }
    const url = resolveApiUrl(this.model.baseUrl, '/chat/completions');
    const qwenMt = isQwenMtModel(this.model.modelId);
    const effectiveMessages = qwenMt
      ? messages.filter((message) => message.role !== 'system')
      : messages;
    const useStream = Boolean(options.stream && options.onDelta);
    const baseParams = { ...this.model.params };
    if (qwenMt) {
      delete baseParams.enable_thinking;
    }
    const body: Record<string, unknown> = {
      ...baseParams,
      ...(options.extraBody ?? {}),
      model: this.model.modelId,
      messages: effectiveMessages.length > 0 ? effectiveMessages : messages,
      stream: useStream,
    };
    if (qwenMt && !body.translation_options) {
      body.translation_options = { source_lang: 'auto', target_lang: 'Chinese' };
    }
    if (this.model.temperature !== undefined) body.temperature = this.model.temperature;
    const maxTokens = options.maxTokens ?? this.model.maxTokens;
    if (maxTokens !== undefined) {
      body[this.model.maxTokensField ?? 'max_tokens'] = maxTokens;
    }
    let response: Response;
    try {
      response = await this.request(
        url,
        {
          method: 'POST',
          headers: providerHeaders(this.model, {
            'Content-Type': 'application/json',
            ...(useStream ? { Accept: 'text/event-stream, application/json' } : {}),
          }),
          body: JSON.stringify(body),
        },
        options.signal,
      );
    } catch (error) {
      throw normalizeError(error);
    }
    if (!response.ok) {
      const raw = await readResponseText(response);
      throw classifyHttpFailure(response.status, raw, this.secrets);
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (useStream && options.onDelta && response.body && contentType.includes('text/event-stream')) {
      return this.readSseStream(response, options.onDelta);
    }
    const raw = await readResponseText(response);
    if (useStream && options.onDelta && raw.trimStart().startsWith('data:')) {
      return this.parseSseText(raw, options.onDelta);
    }
    const json = await parseJsonResponse<ChatApiResponse>(response, this.secrets, raw);
    const choice = json.choices?.[0];
    const content = contentToText(choice?.message?.content) ?? contentToText(choice?.text);
    if (typeof content !== 'string') {
      throw new AppError('INVALID_RESPONSE', '接口响应中没有 choices[0].message.content。请确认使用 Chat Completions 兼容接口。');
    }
    if (useStream && options.onDelta && content) {
      options.onDelta(content);
    }
    return {
      content,
      usage: {
        promptTokens: json.usage?.prompt_tokens,
        completionTokens: json.usage?.completion_tokens,
      },
    };
  }

  private async readSseStream(
    response: Response,
    onDelta: (delta: string) => void,
  ): Promise<ChatCompletionResult> {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const delta = this.extractSseDelta(line);
          if (delta) {
            content += delta;
            onDelta(delta);
          }
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        for (const line of buffer.split(/\r?\n/)) {
          const delta = this.extractSseDelta(line);
          if (delta) {
            content += delta;
            onDelta(delta);
          }
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore lock release errors.
      }
    }
    if (!content) {
      throw new AppError('INVALID_RESPONSE', '流式接口未返回有效译文内容。');
    }
    return { content };
  }

  private parseSseText(raw: string, onDelta: (delta: string) => void): ChatCompletionResult {
    let content = '';
    for (const line of raw.split(/\r?\n/)) {
      const delta = this.extractSseDelta(line);
      if (delta) {
        content += delta;
        onDelta(delta);
      }
    }
    if (!content) {
      throw new AppError('INVALID_RESPONSE', '流式接口未返回有效译文内容。');
    }
    return { content };
  }

  private extractSseDelta(line: string): string {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return '';
    const data = trimmed.slice(5).trim();
    if (!data || data === '[DONE]') return '';
    try {
      const json = JSON.parse(data) as ChatApiResponse;
      const choice = json.choices?.[0];
      return (
        contentToText(choice?.delta?.content) ??
        contentToText(choice?.message?.content) ??
        contentToText(choice?.text) ??
        ''
      );
    } catch {
      return '';
    }
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const url = resolveApiUrl(this.model.baseUrl, '/models');
    let response: Response;
    try {
      response = await this.request(
        url,
        { method: 'GET', headers: providerHeaders(this.model) },
        signal,
      );
    } catch (error) {
      throw normalizeError(error);
    }
    const raw = await readResponseText(response);
    if (!response.ok) throw classifyHttpFailure(response.status, raw, this.secrets);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new AppError('INVALID_RESPONSE', '模型列表接口返回的不是 JSON。');
    }
    const seen = new Set<string>();
    const add = (value: unknown) => {
      if (typeof value === 'string' && value.trim()) seen.add(value);
    };
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === 'string') add(item);
        else if (item && typeof item === 'object') add((item as { id?: unknown }).id);
      }
    } else if (parsed && typeof parsed === 'object') {
      const data = (parsed as { data?: unknown; models?: unknown }).data;
      const models = (parsed as { data?: unknown; models?: unknown }).models;
      const list = Array.isArray(data) ? data : Array.isArray(models) ? models : [];
      for (const item of list) {
        if (typeof item === 'string') add(item);
        else if (item && typeof item === 'object') add((item as { id?: unknown }).id);
      }
    }
    return [...seen].sort((a, b) => a.localeCompare(b));
  }

  async testConnection(signal?: AbortSignal): Promise<TestModelResult> {
    const start = Date.now();
    try {
      if (this.model.protocol === 'openai-audio') {
        const result = await this.transcribe(createSilentWav(0.25), 'audio/wav', { signal });
        return {
          ok: true,
          latencyMs: Date.now() - start,
          message: result.text
            ? `连接成功，语音接口返回了 ${result.text.length} 个字符。`
            : '连接成功（静音测试未返回文本）。',
          model: this.model.modelId,
        };
      }
      const testMessages: ChatMessage[] = isQwenMtModel(this.model.modelId)
        ? [{ role: 'user', content: 'Hello' }]
        : [
            { role: 'system', content: 'You are a connectivity test. Follow the instruction exactly.' },
            { role: 'user', content: 'Reply with exactly: OK' },
          ];
      const result = await this.chat(testMessages, { maxTokens: 24, signal });
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: result.content.trim()
          ? `连接成功，模型返回：${result.content.trim().slice(0, 60)}`
          : '连接成功，但模型返回空内容。',
        model: this.model.modelId,
      };
    } catch (error) {
      const normalized = normalizeError(error);
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: normalized.message,
        model: this.model.modelId,
        code: normalized.code,
      };
    }
  }

  async transcribe(
    audio: Uint8Array,
    mimeType: string,
    options: AudioTranscriptionOptions = {},
  ): Promise<AudioTranscriptionResult> {
    if (this.model.protocol !== 'openai-audio') {
      throw new AppError('UNSUPPORTED_PROTOCOL', '该配置不是音频转写协议。');
    }
    if (isOmniAudioModel(this.model.modelId)) {
      return this.transcribeViaChatAudio(audio, mimeType, options);
    }
    const url = resolveApiUrl(this.model.baseUrl, '/audio/transcriptions');
    const form = new FormData();
    const copy = new Uint8Array(audio.byteLength);
    copy.set(audio);
    const extension = mimeType.includes('webm') ? 'webm' : mimeType.includes('mp3') ? 'mp3' : 'wav';
    form.append('file', new Blob([copy.buffer], { type: mimeType }), `audio.${extension}`);
    form.append('model', this.model.modelId);
    if (options.language) form.append('language', options.language);
    if (options.prompt) form.append('prompt', options.prompt);
    let response: Response;
    try {
      response = await this.request(
        url,
        {
          method: 'POST',
          headers: providerHeaders(this.model),
          body: form,
        },
        options.signal,
      );
    } catch (error) {
      throw normalizeError(error);
    }
    const raw = await readResponseText(response);
    if (response.status === 404) {
      // Some OpenAI-compatible gateways do not expose /audio/transcriptions
      // and instead accept input_audio via /chat/completions.
      return this.transcribeViaChatAudio(audio, mimeType, options);
    }
    if (!response.ok) throw classifyHttpFailure(response.status, raw, this.secrets);
    let parsed: AudioApiResponse | null = null;
    try {
      parsed = JSON.parse(raw) as AudioApiResponse;
    } catch {
      // Some servers return plain text for transcriptions.
      if (raw.trim()) return { text: raw.trim() };
      throw new AppError('INVALID_RESPONSE', '语音识别接口返回了空内容。');
    }
    const candidates = [parsed.text, parsed.result?.text, parsed.data?.text];
    const hasTextField = candidates.some((value) => typeof value === 'string');
    if (!hasTextField) {
      throw new AppError('INVALID_RESPONSE', '语音识别接口响应中缺少 text 字段。');
    }
    const text = candidates.find((value): value is string => typeof value === 'string') ?? '';
    // A 200 response with {"text": ""} is valid (for example silent audio) and
    // should not turn the connectivity test into a false failure.
    return { text };
  }

  private async transcribeViaChatAudio(
    audio: Uint8Array,
    mimeType: string,
    options: AudioTranscriptionOptions = {},
  ): Promise<AudioTranscriptionResult> {
    const url = resolveApiUrl(this.model.baseUrl, '/chat/completions');
    const copy = new Uint8Array(audio.byteLength);
    copy.set(audio);
    const safeMime = mimeType || 'audio/wav';
    const format = safeMime.includes('mp3') ? 'mp3' : 'wav';
    const base64 = arrayBufferToBase64(copy.buffer);
    const instruction = options.language
      ? `Transcribe the speech in this audio accurately in ${options.language}. Output ONLY the spoken transcript text with no explanation. If there is no speech or only silence, output an empty string.`
      : 'Transcribe the speech in this audio accurately in its original language. Output ONLY the spoken transcript text with no explanation. If there is no speech or only silence, output an empty string.';
    const body: Record<string, unknown> = {
      ...this.model.params,
      model: this.model.modelId,
      stream: false,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'input_audio',
              input_audio: {
                data: `data:${safeMime};base64,${base64}`,
                format,
              },
            },
            { type: 'text', text: instruction },
          ],
        },
      ],
    };
    let response: Response;
    try {
      response = await this.request(
        url,
        {
          method: 'POST',
          headers: providerHeaders(this.model, { 'Content-Type': 'application/json' }),
          body: JSON.stringify(body),
        },
        options.signal,
      );
    } catch (error) {
      throw normalizeError(error);
    }
    const raw = await readResponseText(response);
    if (!response.ok) throw classifyHttpFailure(response.status, raw, this.secrets);
    const json = await parseJsonResponse<ChatApiResponse>(response, this.secrets, raw);
    const choice = json.choices?.[0];
    const content = contentToText(choice?.message?.content) ?? contentToText(choice?.text);
    if (typeof content !== 'string') {
      throw new AppError('INVALID_RESPONSE', '多模态语音识别接口响应中缺少有效文本内容。');
    }
    return { text: content.trim() };
  }
}
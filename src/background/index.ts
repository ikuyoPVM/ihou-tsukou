import { LEGACY_STORAGE_KEY, STORAGE_KEY, TAB_STATE_PREFIX } from '../shared/constants';
import { AppError, normalizeError } from '../shared/errors';
import { isRuntimeRequest } from '../shared/messages';
import type { ApiResult, ContentPageSnapshot } from '../shared/types';
import { ChromeStorageArea, SettingsRepository } from '../settings/repository';
import { createDefaultSettings } from '../settings/defaults';
import { TranslationCache } from '../translation/cache';
import { TranslationService } from '../translation/service';
import { BackgroundRouter, isContentSender } from './router';
import { ModelService } from './model-service';
import { progressFromState } from './state';

const storage = new ChromeStorageArea(chrome.storage.local);
const repository = new SettingsRepository(storage);
const cache = new TranslationCache(storage);
const translation = new TranslationService(repository, cache);
const models = new ModelService(repository);

const uiPorts = new Set<chrome.runtime.Port>();

const router = new BackgroundRouter({
  repository,
  cache,
  translation,
  models,
  onStateReport: (tabId, snapshot) => {
    updateBadge(tabId, snapshot);
    broadcastState(tabId, snapshot);
  },
});

function updateBadge(tabId: number, snapshot: ContentPageSnapshot): void {
  const progress = progressFromState(snapshot.page);
  try {
    void chrome.action.setBadgeText({ tabId, text: progress?.text ?? '' });
    if (progress) {
      void chrome.action.setBadgeBackgroundColor({ tabId, color: progress.color });
      void chrome.action.setTitle({
        tabId,
        title: `意方通行 · ${snapshot.page.completed}/${snapshot.page.total} 段${
          snapshot.page.failed ? ` · ${snapshot.page.failed} 失败` : ''
        }`,
      });
    } else {
      void chrome.action.setTitle({ tabId, title: '意方通行' });
    }
  } catch {
    // Badge updates are cosmetic and must not break translation.
  }
}

function broadcastState(tabId: number, snapshot: ContentPageSnapshot): void {
  const message = { type: 'tabState', tabId, snapshot };
  for (const port of uiPorts) {
    try {
      port.postMessage(message);
    } catch {
      uiPorts.delete(port);
    }
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'ihou-ui') {
    uiPorts.add(port);
    port.onDisconnect.addListener(() => uiPorts.delete(port));
    port.onMessage.addListener((message: unknown) => {
      if (
        message &&
        typeof message === 'object' &&
        (message as { type?: unknown }).type === 'ping'
      ) {
        port.postMessage({ type: 'pong' });
      }
    });
    return;
  }
  if (port.name === 'ihou-stream') {
    if (!port.sender || !isContentSender(port.sender, chrome.runtime.id)) {
      port.disconnect();
      return;
    }
    let controller: AbortController | null = null;
    port.onDisconnect.addListener(() => {
      controller?.abort();
      controller = null;
    });
    port.onMessage.addListener((message: unknown) => {
      if (!message || typeof message !== 'object') return;
      const payload = message as {
        type?: unknown;
        requestId?: unknown;
        text?: unknown;
        context?: unknown;
      };
      if (payload.type !== 'translate.selectionStream' || typeof payload.text !== 'string') return;
      controller?.abort();
      const current = new AbortController();
      controller = current;
      const requestId =
        typeof payload.requestId === 'string' ? payload.requestId.slice(0, 100) : `sel-${Date.now()}`;
      void translation
        .translateSingleStream(
          {
            requestId,
            task: 'webpage',
            text: payload.text,
            context: typeof payload.context === 'string' ? payload.context.slice(0, 500) : undefined,
          },
          (accumulated) => {
            if (current.signal.aborted) return;
            try {
              port.postMessage({ type: 'delta', requestId, text: accumulated });
            } catch {
              current.abort();
            }
          },
          current.signal,
        )
        .then((result) => {
          if (current.signal.aborted) return;
          try {
            port.postMessage({ type: 'done', requestId, translation: result.translation });
          } catch {
            // Port already closed.
          }
        })
        .catch((error) => {
          if (current.signal.aborted) return;
          const normalized = normalizeError(error);
          try {
            port.postMessage({ type: 'error', requestId, error: normalized.toShape() });
          } catch {
            // Port already closed.
          }
        });
    });
  }
});

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (!isRuntimeRequest(message)) {
    const error: ApiResult<never> = {
      ok: false,
      error: new AppError('INVALID_REQUEST', '扩展消息格式无效。').toShape(),
    };
    sendResponse(error);
    return false;
  }
  void router.handle(message, sender).then(sendResponse);
  return true;
});

chrome.runtime.onInstalled.addListener(() => {
  void initializeExtension();
});

chrome.runtime.onStartup.addListener(() => {
  void applyStorageAccessLevel();
});

chrome.commands.onCommand.addListener((command) => {
  void (async () => {
    try {
      if (command === 'translate-page') await router.togglePageTranslation();
      else if (command === 'restore-page') await router.restoreActivePage();
      else if (command === 'toggle-subtitles') await router.openSubtitlePanel();
    } catch (error) {
      console.warn(`[意方通行] Command ${command} failed.`);
    }
  })();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  router.abortTab(tabId);
  void chrome.storage.session.remove(`${TAB_STATE_PREFIX}${tabId}`).catch(() => undefined);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    router.abortTab(tabId);
    void chrome.storage.session.remove(`${TAB_STATE_PREFIX}${tabId}`).catch(() => undefined);
    void chrome.action.setBadgeText({ tabId, text: '' }).catch(() => undefined);
  }
});

async function applyStorageAccessLevel(): Promise<void> {
  try {
    if (chrome.storage.local.setAccessLevel) {
      await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    }
  } catch {
    console.warn('[意方通行] Could not restrict storage.local access level.');
  }
}

async function initializeExtension(): Promise<void> {
  await applyStorageAccessLevel();
  try {
    const existing = await storage.get([STORAGE_KEY, LEGACY_STORAGE_KEY]);
    if (!existing[STORAGE_KEY] && !existing[LEGACY_STORAGE_KEY]) {
      await repository.save(createDefaultSettings());
    }
  } catch (error) {
    console.warn('[意方通行] Settings initialization failed.');
  }
}

void initializeExtension();
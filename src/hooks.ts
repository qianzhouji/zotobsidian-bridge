import {
  createCardFromAnnotation,
  getOrCreateCardReference,
  importAllSavedAnnotations,
} from "./services/annotation-card.ts";
import { openMarkdownEditor } from "./services/markdown-editor.ts";
import { checkpointEditorSessions } from "./services/editor-session.ts";
import { recoverPendingCardDrafts } from "./services/pending-card-handoff.ts";
import { bindBridgePreferences } from "./services/preferences.ts";
import {
  initializeAutoEnrollment,
  handleAutoEnrollmentNotifierEvent,
} from "./services/auto-enrollment.ts";
import {
  acknowledgeCompanionResponses,
  CompanionPendingError,
} from "./adapters/companion-queue.ts";
import { acquireMigrationWriterLease } from "./adapters/migration-writer-lease.ts";
import { showPendingCompanionRequest } from "./services/companion-pending-window.ts";
import { initLocale } from "./utils/locale.ts";
import {
  attachExistingReaderPopupPrototypes,
  attachReaderPopupPrototype,
  detachReaderPopupPrototypes,
  refreshReaderPopupPrototypes,
  readerPopupDocument,
} from "./adapters/reader-popup-prototype.ts";
import {
  handleNotifierEvent,
  queueSourceSync,
  startSyncQueue,
  stopSyncQueue,
} from "./services/sync-queue.ts";
import { shutdownDesktopEdgeOverlayRuntimes } from "./services/desktop-edge-overlay-runtime.ts";
import { clearKnowledgeNoteMemoryCache } from "./core/note-query-cache.ts";
import { runWhenElementMounted } from "./utils/run-when-element-mounted.ts";
import {
  reconcileCollectionNavigation,
  notifyCollectionNavigationItemChange,
  stopCollectionNavigationNotifications,
  waitForCollectionNavigation,
} from "./services/collection-navigation.ts";

let listenersRegistered = false;
let notifierObserverID: string | null = null;
let companionResponseTimer: ReturnType<typeof setInterval> | null = null;
let readerAdapterTimer: ReturnType<typeof setInterval> | null = null;
let pendingDraftRecoveryTimer: ReturnType<typeof setInterval> | null = null;
let collectionRecoveryTimer: ReturnType<typeof setInterval> | null = null;
let companionRecoveryRunning = false;
let preferencesPaneID: string | null = null;
let readerModeObserver: symbol | null = null;
const noteCachePreferenceObservers: symbol[] = [];
const pendingPreferenceWindows = new WeakSet<Window>();
const boundPreferenceControls = new WeakSet<Element>();

function onReaderModePreferenceChanged(): void {
  refreshReaderPopupPrototypes();
}

async function reconcileCompanionResponses(): Promise<void> {
  const writerMode = Zotero.Prefs.get(
    "extensions.zotero.zoteroobsidianbridge.writerMode",
    true,
  );
  if (writerMode !== "companion" && writerMode !== "transition") {
    return;
  }
  if (companionRecoveryRunning) return;
  companionRecoveryRunning = true;
  let releaseLease: (() => Promise<void>) | undefined;
  try {
    releaseLease = await acquireMigrationWriterLease();
    await acknowledgeCompanionResponses(async (sourceIDs) => {
      await Promise.all(
        sourceIDs.map((sourceID) =>
          queueSourceSync(sourceID, "companion-recovered", true),
        ),
      );
      await recoverPendingCardDrafts(sourceIDs);
    });
  } catch (error) {
    Zotero.debug(
      `[Zotero Obsidian Bridge] Companion recovery: ${String(error)}`,
    );
  } finally {
    await releaseLease?.().catch((error) =>
      Zotero.debug(
        `[Zotero Obsidian Bridge] Companion response lease: ${String(error)}`,
      ),
    );
    companionRecoveryRunning = false;
  }
}

function reportError(error: unknown): void {
  Zotero.debug(`[Zotero Obsidian Bridge] ${String(error)}`);
  if (error instanceof CompanionPendingError) {
    showPendingCompanionRequest(error.requestId);
    return;
  }
  Zotero.getMainWindow().alert(
    `Zotero Obsidian Bridge 操作失败：${String(error)}\n` +
      `Zotero Obsidian Bridge action failed: ${String(error)}`,
  );
}

function addPopupButton(
  event: _ZoteroTypes.Reader.EventParams<"renderSidebarAnnotationHeader">,
): void {
  const button = event.doc.createElement("button");
  button.type = "button";
  button.textContent = "Open / Add Obsidian card";
  button.style.cssText =
    "margin-inline-start: 8px; padding: 4px 8px; cursor: pointer;";
  button.addEventListener("click", () => {
    void createCardFromAnnotation(event.reader, event.params.annotation).catch(
      reportError,
    );
  });
  event.append(button);

  const editButton = event.doc.createElement("button");
  editButton.type = "button";
  editButton.textContent = "Edit Markdown in Zotero";
  editButton.style.cssText =
    "margin-inline-start: 8px; padding: 4px 8px; cursor: pointer;";
  editButton.addEventListener("click", () => {
    void getOrCreateCardReference(event.reader, event.params.annotation)
      .then(openMarkdownEditor)
      .catch(reportError);
  });
  event.append(editButton);
}

function onAnnotationContextMenu(
  event: _ZoteroTypes.Reader.EventParams<"createAnnotationContextMenu">,
): void {
  const selectedIDs = [...new Set(event.params.ids)];
  const label =
    selectedIDs.length > 1
      ? `Open / Add Obsidian cards (${selectedIDs.length})`
      : "Open / Add Obsidian card";
  event.append({
    label,
    onCommand: () => {
      void createCardFromAnnotation(
        event.reader,
        { id: event.params.currentID },
        selectedIDs,
      ).catch(reportError);
    },
  });
  event.append({
    label: "Edit current annotation card in Zotero",
    onCommand: () => {
      void getOrCreateCardReference(event.reader, {
        id: event.params.currentID,
      })
        .then(openMarkdownEditor)
        .catch(reportError);
    },
  });
  event.append({
    label: "Import all saved annotations from this PDF",
    onCommand: () => {
      void importAllSavedAnnotations(
        event.reader,
        event.params.currentID,
      ).catch(reportError);
    },
  });
}

function onSidebarAnnotationHeader(
  event: _ZoteroTypes.Reader.EventParams<"renderSidebarAnnotationHeader">,
): void {
  addPopupButton(event);
}

function onReaderToolbar(
  event: _ZoteroTypes.Reader.EventParams<"renderToolbar">,
): void {
  attachReaderPopupPrototype(
    event.reader,
    readerPopupDocument(event.reader, event.doc),
  );
}

function onPrefsEvent(type: string, data: { window: Window }): void {
  if (type !== "load") return;
  const window = data.window;
  const bind = () => {
    pendingPreferenceWindows.delete(window);
    const scopeControl = window.document.getElementById(
      "zotero-prefpane-zoteroobsidianbridge-ready",
    );
    if (!scopeControl || boundPreferenceControls.has(scopeControl)) return;
    bindBridgePreferences(window);
    boundPreferenceControls.add(scopeControl);
  };
  if (pendingPreferenceWindows.has(window)) return;
  pendingPreferenceWindows.add(window);
  runWhenElementMounted(
    window,
    "zotero-prefpane-zoteroobsidianbridge-ready",
    bind,
  );
}

async function onStartup(): Promise<void> {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);

  if (listenersRegistered) return;
  initLocale();
  preferencesPaneID = await Zotero.PreferencePanes.register({
    pluginID: addon.data.config.addonID,
    src: "content/preferences.xhtml",
    id: "zotero-obsidian-bridge",
    label: "Zotero Obsidian Bridge",
  });
  await startSyncQueue();
  await initializeAutoEnrollment();
  if (pendingDraftRecoveryTimer !== null)
    clearInterval(pendingDraftRecoveryTimer);
  pendingDraftRecoveryTimer = setInterval(() => {
    void recoverPendingCardDrafts();
  }, 5000);
  void recoverPendingCardDrafts();
  if (companionResponseTimer !== null) clearInterval(companionResponseTimer);
  companionResponseTimer = setInterval(() => {
    void reconcileCompanionResponses();
  }, 1000);
  void reconcileCompanionResponses();
  if (collectionRecoveryTimer !== null) clearInterval(collectionRecoveryTimer);
  collectionRecoveryTimer = setInterval(() => {
    void reconcileCollectionNavigation().catch((error) =>
      Zotero.debug(
        `[Zotero Obsidian Bridge] Collection recovery remains pending: ${String(error)}`,
      ),
    );
  }, 5000);
  notifierObserverID = Zotero.Notifier.registerObserver(
    {
      notify: (event, type, ids, extraData) => {
        void notifyCollectionNavigationItemChange(
          event,
          type,
          ids,
          extraData,
        ).catch((error) =>
          Zotero.debug(
            `[Zotero Obsidian Bridge] Collection notification failed: ${String(error)}`,
          ),
        );
        if (type === "item" || type === "trash") {
          handleNotifierEvent(event, type, ids, extraData);
          handleAutoEnrollmentNotifierEvent(event, type, ids);
        }
      },
    },
    ["item", "trash", "collection", "collection-item"],
    addon.data.config.addonID,
    50,
  );
  Zotero.Reader.registerEventListener(
    "createAnnotationContextMenu",
    onAnnotationContextMenu,
    addon.data.config.addonID,
  );
  Zotero.Reader.registerEventListener(
    "renderSidebarAnnotationHeader",
    onSidebarAnnotationHeader,
    addon.data.config.addonID,
  );
  Zotero.Reader.registerEventListener(
    "renderToolbar",
    onReaderToolbar,
    addon.data.config.addonID,
  );
  attachExistingReaderPopupPrototypes(Zotero.Reader._readers);
  if (readerAdapterTimer !== null) clearInterval(readerAdapterTimer);
  // Reader tabs can be restored after Zotero reports UI readiness or replace their iframe.
  readerAdapterTimer = setInterval(() => {
    attachExistingReaderPopupPrototypes(Zotero.Reader._readers);
  }, 750);
  readerModeObserver = Zotero.Prefs.registerObserver(
    "extensions.zotero.zoteroobsidianbridge.readerMode",
    onReaderModePreferenceChanged,
    true,
  );
  for (const preference of ["companionQueuePath", "companionVaultId"])
    noteCachePreferenceObservers.push(
      Zotero.Prefs.registerObserver(
        `extensions.zotero.zoteroobsidianbridge.${preference}`,
        () => clearKnowledgeNoteMemoryCache(),
        true,
      ),
    );
  listenersRegistered = true;
  addon.data.initialized = true;
}

async function onShutdown(): Promise<void> {
  if (collectionRecoveryTimer !== null) {
    clearInterval(collectionRecoveryTimer);
    collectionRecoveryTimer = null;
  }
  stopCollectionNavigationNotifications();
  await waitForCollectionNavigation();
  if (preferencesPaneID) {
    Zotero.PreferencePanes.unregister(preferencesPaneID);
    preferencesPaneID = null;
  }
  if (readerModeObserver) {
    Zotero.Prefs.unregisterObserver(readerModeObserver);
    readerModeObserver = null;
  }
  for (const observer of noteCachePreferenceObservers.splice(0))
    Zotero.Prefs.unregisterObserver(observer);
  if (companionResponseTimer !== null) {
    clearInterval(companionResponseTimer);
    companionResponseTimer = null;
  }
  if (pendingDraftRecoveryTimer !== null) {
    clearInterval(pendingDraftRecoveryTimer);
    pendingDraftRecoveryTimer = null;
  }
  if (readerAdapterTimer !== null) {
    clearInterval(readerAdapterTimer);
    readerAdapterTimer = null;
  }
  companionRecoveryRunning = false;
  if (notifierObserverID) {
    Zotero.Notifier.unregisterObserver(notifierObserverID);
    notifierObserverID = null;
  }
  await stopSyncQueue();
  try {
    await shutdownDesktopEdgeOverlayRuntimes();
  } catch (error) {
    Zotero.debug(
      `[Zotero Obsidian Bridge] Native overlay shutdown failed: ${String(error)}`,
    );
  }
  if (listenersRegistered) {
    try {
      await detachReaderPopupPrototypes();
    } catch (error) {
      Zotero.debug(
        `[Zotero Obsidian Bridge] Reader shutdown checkpoint failed: ${String(error)}`,
      );
    }
    Zotero.Reader.unregisterEventListener(
      "createAnnotationContextMenu",
      onAnnotationContextMenu,
    );
    Zotero.Reader.unregisterEventListener(
      "renderSidebarAnnotationHeader",
      onSidebarAnnotationHeader,
    );
    Zotero.Reader.unregisterEventListener("renderToolbar", onReaderToolbar);
    listenersRegistered = false;
  }
  try {
    await checkpointEditorSessions();
  } catch (error) {
    Zotero.debug(
      `[Zotero Obsidian Bridge] Editor shutdown checkpoint failed: ${String(error)}`,
    );
  }
  clearKnowledgeNoteMemoryCache();
  addon.data.alive = false;
  // @ts-expect-error Zotero does not declare the add-on's dynamic namespace key.
  delete Zotero[addon.data.config.addonInstance];
}

export default {
  onStartup,
  onShutdown,
  onMainWindowLoad: async (_win: _ZoteroTypes.MainWindow) => {},
  onMainWindowUnload: async (_win: Window) => {},
  onPrefsEvent,
};

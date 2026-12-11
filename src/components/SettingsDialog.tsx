import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { backendMessage } from "../backendMessage";
import { messageAsWritten } from "../displayText";
import { DialogKeys } from "./DialogKeys";
import { useAppStore } from "../stores/appStore";
import { useSessionStore } from "../stores/sessionStore";
import {
  useSettingsStore,
  ALLOWED_TERMINAL_FONTS,
  loadConnectionSettings,
} from "../stores/settingsStore";
import { XTERM_THEMES, resolveTerminalTheme } from "../terminalTheme";
import { pickFile } from "../pickFile";
import { useTheme } from "../hooks/useTheme";
import {
  useHighlightStore,
  type HighlightProfile,
  type HighlightRule,
} from "../stores/highlightStore";
import { useToastLayer } from "../hooks/useToastLayer";
import { HighlightProfileDialog } from "./HighlightProfileDialog";
import { CustomSelect } from "./CustomSelect";
import { ConfirmDialog } from "./ConfirmDialog";
import { ToastLayer } from "./ToastContainer";
import {
  DataExportDialog,
  DataImportDialog,
  exportResultLines,
  importFileErrorMessage,
  importResultLine,
  type DataResultLine,
} from "./DataTransferDialog";
import {
  MAX_IMPORT_FILE_SIZE,
  errorText,
  exportData,
  importData,
  parseExportFile,
  type ParsedExportFile,
  type SectionSelection,
} from "../dataTransfer";
import { SecureCrtImportDialog } from "./SecureCrtImportDialog";
import { OPEN_ALL_THRESHOLD, isOpenAllThreshold } from "../openAll";
import {
  hasSecureCrtContent,
  importSecureCrtButtons,
  readSecureCrtFile,
  type SecureCrtFile,
  type SecureCrtSelection,
} from "../secureCrtImport";

// eslint-disable-next-line @typescript-eslint/no-empty-function
const noop = (): void => {};

const AVAILABLE_LANGUAGES = [
  { code: "en", label: "English" },
  { code: "de", label: "Deutsch" },
  { code: "es", label: "Espa\u00f1ol" },
  { code: "fr", label: "Fran\u00e7ais" },
  { code: "it", label: "Italiano" },
  { code: "ja", label: "\u65e5\u672c\u8a9e" },
  { code: "ko", label: "\ud55c\uad6d\uc5b4" },
  { code: "nl", label: "Nederlands" },
  { code: "pl", label: "Polski" },
  { code: "pt", label: "Portugu\u00eas" },
  { code: "ru", label: "\u0420\u0443\u0441\u0441\u043a\u0438\u0439" },
  { code: "sv", label: "Svenska" },
  { code: "tr", label: "T\u00fcrk\u00e7e" },
  { code: "zh", label: "\u4e2d\u6587" },
];

// 150% is intentionally omitted: at exactly that ratio, dnd-kit's overlay
// retains a small (~50px) item-dependent residual offset under the current
// wry/webview after the CSS-zoom compensation in SessionSidebar.tsx.
// All other listed scales (75-125%) are compensated correctly.
const UI_SCALE_OPTIONS = [75, 80, 90, 100, 110, 120, 125];

const FONT_OPTIONS = ALLOWED_TERMINAL_FONTS;

interface AppConfig {
  db_backend: "sqlite" | "postgres";
  sqlite_path: string | null;
  postgres: {
    host: string;
    port: number;
    database: string;
    username: string;
    password: string;
    ssl_mode: string;
  };
}

interface LoggingConfig {
  enabled: boolean;
  log_directory: string | null;
  filename_format: string;
  max_size_mb: number;
  max_files: number;
}

// The limits on a session's log. Mirrors LoggingConfig::MAX_SIZE_MB and
// LoggingConfig::MAX_FILES in src-tauri/src/config.rs, which check what is
// saved; neither limit can be switched off.
const LOG_MAX_SIZE_MB = { min: 1, max: 256, default: 10 };
const LOG_MAX_FILES = { min: 1, max: 50, default: 10 };

/**
 * What a number field holds, as a whole number within `range`. The field
 * keeps what was typed until it loses focus, so that it can be emptied and
 * typed into; this is what it then shows, and what is saved.
 */
function clampToRange(value: string, range: { min: number; max: number }): number {
  const number = Math.trunc(Number(value)) || range.min;
  return Math.max(range.min, Math.min(range.max, number));
}

interface AppLoggingConfig {
  enabled: boolean;
  log_directory: string | null;
  level: string;
}

interface SettingsDialogProps {
  onClose: () => void;
}

export function SettingsDialog({ onClose }: SettingsDialogProps): React.JSX.Element {
  const { t, i18n } = useTranslation();
  // What Settings reports while it is open is shown in a strip on top of it.
  const { layer, addToast } = useToastLayer();
  /** A setting the backend keeps could not be loaded from it or saved there. */
  const reportBackendError = useCallback(
    (err: unknown): void => {
      addToast(String(err), "error");
    },
    [addToast],
  );
  const {
    language,
    setLanguage,
    uiScale,
    setUiScale,
    themeMode,
    setThemeMode,
    closeOnDisconnect,
    setCloseOnDisconnect,
    openLocalOnStartup,
    setOpenLocalOnStartup,
    confirmOnQuit,
    setConfirmOnQuit,
    confirmOnCloseTab,
    setConfirmOnCloseTab,
    terminalFontFamily,
    setTerminalFontFamily,
    terminalFontSize,
    setTerminalFontSize,
    terminalBackgroundColor,
    setTerminalBackgroundColor,
    terminalForegroundColor,
    setTerminalForegroundColor,
    copyOnSelect,
    setCopyOnSelect,
    pasteOnRightClick,
    setPasteOnRightClick,
    confirmMultilinePaste,
    setConfirmMultilinePaste,
    confirmOpenAll,
    setConfirmOpenAll,
    openAllThreshold,
    setOpenAllThreshold,
    restrictPrivateIps,
    setRestrictPrivateIps,
    autoRefreshInterval,
    setAutoRefreshInterval,
    connectTimeout,
    setConnectTimeout,
    keepaliveInterval,
    setKeepaliveInterval,
    keepaliveMax,
    setKeepaliveMax,
    toastAutoDismiss,
    setToastAutoDismiss,
    toastDismissSeconds,
    setToastDismissSeconds,
    autoCheckForUpdates,
    setAutoCheckForUpdates,
  } = useSettingsStore();

  const currentLang = language !== "" ? language : (i18n.resolvedLanguage ?? "en");

  // Active app theme — used to source the default background/foreground
  // colors shown in the picker swatches when the user hasn't set an
  // override. Lets a "Reset to theme default" click snap the picker back
  // to the visible color for the current theme.
  const resolvedTheme = useTheme();
  const themeDefaultBg = XTERM_THEMES[resolvedTheme].background;
  const themeDefaultFg = XTERM_THEMES[resolvedTheme].foreground;

  // The preview swatch renders through the same derivation a live terminal
  // uses, so it cannot drift from what a session actually looks like.
  const previewTheme = resolveTerminalTheme(
    resolvedTheme,
    terminalBackgroundColor,
    terminalForegroundColor,
  );
  // Split the preview line so its last word can be drawn as a selection.
  // `lastIndexOf` returning -1 puts the whole string in the selected half,
  // which is the sensible reading of a single-word preview. Trailing space is
  // trimmed first, or a translation carrying one would select the empty
  // string and the demo would silently vanish.
  const previewText = t("settings.fontPreview").trimEnd();
  const previewSplitAt = previewText.lastIndexOf(" ") + 1;
  const previewHead = previewText.slice(0, previewSplitAt);
  const previewSelectedWord = previewText.slice(previewSplitAt);

  // What is typed into the field for the number of sessions Open All warns
  // above, while it is no number the setting takes; `null` shows the setting.
  const [openAllDraft, setOpenAllDraft] = useState<string | null>(null);

  // Database config — local state, loaded from backend
  const [dbBackend, setDbBackend] = useState<"sqlite" | "postgres">("sqlite");
  const [sqlitePath, setSqlitePath] = useState("");
  const [pgHost, setPgHost] = useState("");
  const [pgPort, setPgPort] = useState(5432);
  const [pgDatabase, setPgDatabase] = useState("");
  const [pgUsername, setPgUsername] = useState("");
  const [pgPassword, setPgPassword] = useState("");
  const [pgSslMode, setPgSslMode] = useState("prefer");
  const [dbTestResult, setDbTestResult] = useState<string | null>(null);
  const [dbTestLoading, setDbTestLoading] = useState(false);
  const [dbCreateLoading, setDbCreateLoading] = useState(false);
  const [dbCreateResult, setDbCreateResult] = useState<string | null>(null);
  const [dbSaved, setDbSaved] = useState(false);
  const [dbError, setDbError] = useState<string | null>(null);
  const [dbDirty, setDbDirty] = useState(false);

  // Data export / import
  const [exportDialogOpen, setExportDialogOpen] = useState(false);
  const [importFile, setImportFile] = useState<ParsedExportFile | null>(null);
  const [dataBusy, setDataBusy] = useState(false);
  const [dataResults, setDataResults] = useState<DataResultLine[]>([]);

  // SecureCRT import: the file read, while the user picks what to take from it
  const [secureCrtFile, setSecureCrtFile] = useState<SecureCrtFile | null>(null);

  // User identity (PG mode only)
  const appDbBackend = useAppStore((s) => s.dbBackend);
  const appUserIdent = useAppStore((s) => s.userIdent);
  const [userIdentInput, setUserIdentInput] = useState(appUserIdent ?? "");
  const [userIdentSaved, setUserIdentSaved] = useState(false);
  const userIdentSavedTimer = useRef<number | null>(null);

  // The field follows the identity the app has, where that changes. During
  // the render, as state that follows another value.
  const [identShown, setIdentShown] = useState(appUserIdent);
  if (appUserIdent !== identShown) {
    setIdentShown(appUserIdent);
    setUserIdentInput(appUserIdent ?? "");
  }

  // Clear the "saved" indicator timer on unmount so it cannot fire a
  // setState on a torn-down component.
  useEffect(() => {
    return () => {
      if (userIdentSavedTimer.current !== null) {
        window.clearTimeout(userIdentSavedTimer.current);
        userIdentSavedTimer.current = null;
      }
    };
  }, []);

  const handleUserIdentSave = useCallback(async () => {
    const trimmed = userIdentInput.trim();
    if (!trimmed) return;
    try {
      await useAppStore.getState().setUserIdent(trimmed);
      setUserIdentSaved(true);
      if (userIdentSavedTimer.current !== null) {
        window.clearTimeout(userIdentSavedTimer.current);
      }
      userIdentSavedTimer.current = window.setTimeout(() => {
        setUserIdentSaved(false);
        userIdentSavedTimer.current = null;
      }, 3000);
    } catch (err: unknown) {
      addToast(String(err));
    }
  }, [addToast, userIdentInput]);

  const [importProgress, setImportProgress] = useState<{
    phase: string;
    current: number;
    total: number;
  } | null>(null);

  // Logging config — loaded from backend
  const [loggingEnabled, setLoggingEnabled] = useState(false);
  const [logDirectory, setLogDirectory] = useState("");
  const [logFilenameFormat, setLogFilenameFormat] = useState("{name}_{mm}-{hh}_{dd}{MM}{yy}.log");
  // As typed: see `clampToRange`.
  const [logMaxSizeMb, setLogMaxSizeMb] = useState(String(LOG_MAX_SIZE_MB.default));
  const [logMaxFiles, setLogMaxFiles] = useState(String(LOG_MAX_FILES.default));
  const [loggingDirty, setLoggingDirty] = useState(false);
  const [loggingSaved, setLoggingSaved] = useState(false);
  const [loggingError, setLoggingError] = useState<string | null>(null);

  // Application logging — separate from session logging.
  const [appLoggingEnabled, setAppLoggingEnabled] = useState(false);
  const [appLogDirectory, setAppLogDirectory] = useState("");
  const [appLogLevel, setAppLogLevel] = useState("info");
  const [appLoggingDirty, setAppLoggingDirty] = useState(false);
  const [appLoggingSaved, setAppLoggingSaved] = useState(false);
  const [appLoggingError, setAppLoggingError] = useState<string | null>(null);

  // Highlight profiles
  const highlightProfiles = useHighlightStore((s) => s.profiles);
  const loadHighlightProfiles = useHighlightStore((s) => s.loadProfiles);
  const createHighlightProfile = useHighlightStore((s) => s.createProfile);
  const updateHighlightProfile = useHighlightStore((s) => s.updateProfile);
  const deleteHighlightProfile = useHighlightStore((s) => s.deleteProfile);
  const [highlightDialog, setHighlightDialog] = useState<{
    mode: "create" | "edit";
    profile?: HighlightProfile;
  } | null>(null);
  const [highlightDeleteConfirm, setHighlightDeleteConfirm] = useState<HighlightProfile | null>(
    null,
  );

  useEffect(() => {
    loadHighlightProfiles().catch(noop);
  }, [loadHighlightProfiles]);

  const handleHighlightSubmit = (name: string, rules: HighlightRule[]): void => {
    if (highlightDialog?.mode === "create") {
      createHighlightProfile(name, rules).catch(noop);
    } else if (highlightDialog?.mode === "edit" && highlightDialog.profile) {
      updateHighlightProfile(highlightDialog.profile.id, name, rules).catch(noop);
    }
    setHighlightDialog(null);
  };

  const handleImportHighlights = useCallback((): void => {
    void (async () => {
      const file = await pickFile(".ini");
      if (!file) return;
      // Mirrors MAX_IMPORT_SIZE in commands/highlight.rs, checked before the
      // whole file is read into memory and sent over IPC.
      const MAX_HIGHLIGHT_IMPORT_SIZE = 10 * 1024 * 1024;
      if (file.size > MAX_HIGHLIGHT_IMPORT_SIZE) {
        addToast(t("highlighting.importTooLarge"), "error");
        return;
      }
      try {
        const text = await file.text();
        const result = await invoke<{ profiles_created: number; total_rules: number }>(
          "import_securecrt_highlights",
          { content: text },
        );
        await loadHighlightProfiles();
        addToast(
          t("highlighting.importSuccess", {
            count: String(result.profiles_created),
            rules: String(result.total_rules),
          }),
          "success",
        );
      } catch (e) {
        addToast(String(e), "error");
      }
    })();
  }, [addToast, loadHighlightProfiles, t]);

  useEffect(() => {
    invoke<AppConfig>("db_get_config")
      .then((config) => {
        setDbBackend(config.db_backend);
        setSqlitePath(config.sqlite_path ?? "");
        setPgHost(config.postgres.host);
        setPgPort(config.postgres.port);
        setPgDatabase(config.postgres.database);
        setPgUsername(config.postgres.username);
        setPgPassword(config.postgres.password);
        setPgSslMode(config.postgres.ssl_mode || "prefer");
      })
      .catch(() => {
        // Config load failed — keep defaults
      });
  }, []);

  // The connection settings are the backend's; show what it holds now. Until
  // it has answered, the private-address box stays disabled, so it never
  // shows a default as if it were the real state. A failure is shown too.
  const [connectionLoaded, setConnectionLoaded] = useState(false);
  useEffect(() => {
    loadConnectionSettings().then(() => {
      setConnectionLoaded(true);
    }, reportBackendError);
  }, [reportBackendError]);

  // Load logging config from backend on mount
  useEffect(() => {
    invoke<LoggingConfig>("logging_get_config")
      .then((cfg) => {
        setLoggingEnabled(cfg.enabled);
        setLogDirectory(cfg.log_directory ?? "");
        setLogFilenameFormat(cfg.filename_format);
        setLogMaxSizeMb(String(cfg.max_size_mb));
        setLogMaxFiles(String(cfg.max_files));
      })
      .catch(() => {
        // Config load failed — keep defaults
      });
  }, []);

  useEffect(() => {
    invoke<AppLoggingConfig>("app_logging_get_config")
      .then((cfg) => {
        setAppLoggingEnabled(cfg.enabled);
        setAppLogDirectory(cfg.log_directory ?? "");
        setAppLogLevel(cfg.level);
      })
      .catch(() => {
        // Config load failed — keep defaults
      });
  }, []);

  const loggingSavedTimer = useRef<number | null>(null);
  const appLoggingSavedTimer = useRef<number | null>(null);

  // Clear "saved" indicator timers on unmount so they cannot fire a setState
  // on a torn-down component.
  useEffect(() => {
    return () => {
      if (loggingSavedTimer.current !== null) {
        window.clearTimeout(loggingSavedTimer.current);
        loggingSavedTimer.current = null;
      }
      if (appLoggingSavedTimer.current !== null) {
        window.clearTimeout(appLoggingSavedTimer.current);
        appLoggingSavedTimer.current = null;
      }
    };
  }, []);

  const handleLoggingSave = useCallback(async () => {
    setLoggingError(null);
    // A field that still has the focus holds what was typed.
    const maxSizeMb = clampToRange(logMaxSizeMb, LOG_MAX_SIZE_MB);
    const maxFiles = clampToRange(logMaxFiles, LOG_MAX_FILES);
    setLogMaxSizeMb(String(maxSizeMb));
    setLogMaxFiles(String(maxFiles));
    try {
      await invoke("logging_save_config", {
        enabled: loggingEnabled,
        logDirectory: logDirectory || null,
        filenameFormat: logFilenameFormat || null,
        maxSizeMb,
        maxFiles,
      });
      setLoggingDirty(false);
      setLoggingSaved(true);
      if (loggingSavedTimer.current !== null) {
        window.clearTimeout(loggingSavedTimer.current);
      }
      loggingSavedTimer.current = window.setTimeout(() => {
        setLoggingSaved(false);
        loggingSavedTimer.current = null;
      }, 3000);
    } catch (e) {
      setLoggingError(String(e));
    }
  }, [loggingEnabled, logDirectory, logFilenameFormat, logMaxSizeMb, logMaxFiles]);

  const handleAppLoggingSave = useCallback(async () => {
    setAppLoggingError(null);
    try {
      await invoke("app_logging_save_config", {
        enabled: appLoggingEnabled,
        logDirectory: appLogDirectory || null,
        level: appLogLevel,
      });
      setAppLoggingDirty(false);
      setAppLoggingSaved(true);
      if (appLoggingSavedTimer.current !== null) {
        window.clearTimeout(appLoggingSavedTimer.current);
      }
      appLoggingSavedTimer.current = window.setTimeout(() => {
        setAppLoggingSaved(false);
        appLoggingSavedTimer.current = null;
      }, 3000);
    } catch (e) {
      setAppLoggingError(String(e));
    }
  }, [appLoggingEnabled, appLogDirectory, appLogLevel]);

  const handleDbBackendChange = useCallback((backend: "sqlite" | "postgres") => {
    setDbBackend(backend);
    setDbDirty(true);
    setDbSaved(false);
    setDbTestResult(null);
  }, []);

  const handlePgFieldChange = useCallback(() => {
    setDbDirty(true);
    setDbSaved(false);
    setDbTestResult(null);
  }, []);

  const handleTestConnection = useCallback(async () => {
    setDbTestLoading(true);
    setDbTestResult(null);
    try {
      const result = await invoke<string>("db_test_connection", {
        host: pgHost,
        port: pgPort,
        database: pgDatabase,
        sslMode: pgSslMode,
        username: pgUsername,
        password: pgPassword,
      });
      setDbTestResult(result === "db_not_found" ? "db_not_found" : "success");
    } catch (e) {
      setDbTestResult(String(e));
    } finally {
      setDbTestLoading(false);
    }
  }, [pgHost, pgPort, pgDatabase, pgUsername, pgPassword, pgSslMode]);

  const handleCreateDatabase = useCallback(async () => {
    setDbCreateLoading(true);
    setDbCreateResult(null);
    try {
      await invoke<string>("db_create_database", {
        host: pgHost,
        port: pgPort,
        database: pgDatabase,
        sslMode: pgSslMode,
        username: pgUsername,
        password: pgPassword,
      });
      setDbCreateResult("success");
    } catch (e) {
      setDbCreateResult(String(e));
    } finally {
      setDbCreateLoading(false);
    }
  }, [pgHost, pgPort, pgDatabase, pgUsername, pgPassword, pgSslMode]);

  // The backend opens the file dialog: an existing database, or with
  // `create` a name for a new one.
  const handleSqlitePick = useCallback(async (create: boolean) => {
    setDbError(null);
    try {
      const path = await invoke<string | null>("db_pick_sqlite_path", { create });
      if (path) {
        setSqlitePath(path);
        setDbDirty(true);
        setDbSaved(false);
      }
    } catch (e) {
      setDbError(String(e));
    }
  }, []);

  const handleDbSave = useCallback(async () => {
    setDbError(null);
    try {
      await invoke("db_save_config", {
        backend: dbBackend,
        sqlitePath: sqlitePath || null,
        host: pgHost,
        port: pgPort,
        database: pgDatabase,
        username: pgUsername,
        password: pgPassword,
        sslMode: pgSslMode,
      });
      setDbSaved(true);
      setDbDirty(false);
    } catch (e) {
      setDbError(String(e));
    }
  }, [dbBackend, sqlitePath, pgHost, pgPort, pgDatabase, pgUsername, pgPassword, pgSslMode]);

  const handleDataExport = useCallback(
    async (selection: SectionSelection) => {
      setExportDialogOpen(false);
      setDataResults([]);
      // The save dialog is shown by the backend and always settles, cancel
      // included, so the busy flag cannot get stuck.
      setDataBusy(true);
      try {
        const result = await exportData(selection, t("settings.dbExport"));
        if (result) setDataResults(exportResultLines(t, selection, result));
      } catch (e) {
        setDataResults([
          { ok: false, message: t("settings.dataExportFailed", { error: errorText(e) }) },
        ]);
      } finally {
        setDataBusy(false);
      }
    },
    [t],
  );

  // Reads the file first, so the import dialog can offer exactly the
  // sections it holds.
  const handleDataImportPick = useCallback(() => {
    setDataResults([]);
    void (async () => {
      const file = await pickFile(".json");
      if (!file) return;
      if (file.size > MAX_IMPORT_FILE_SIZE) {
        setDataResults([{ ok: false, message: t("settings.importTooLarge") }]);
        return;
      }
      // Busy only once a file is chosen (see pickFile): reading and parsing
      // a large file takes a moment, and the buttons must not start another.
      setDataBusy(true);
      try {
        setImportFile(parseExportFile(await file.text()));
      } catch (e) {
        setDataResults([{ ok: false, message: importFileErrorMessage(t, e) }]);
      } finally {
        setDataBusy(false);
      }
    })();
  }, [t]);

  const handleDataImport = useCallback(
    async (file: ParsedExportFile, selection: SectionSelection) => {
      setImportFile(null);
      setDataBusy(true);
      try {
        const results = await importData(file, selection);
        setDataResults(results.map((r) => importResultLine(t, r)));
      } catch (e) {
        setDataResults([
          { ok: false, message: t("settings.dataImportFailed", { error: errorText(e) }) },
        ]);
      } finally {
        setDataBusy(false);
      }
    },
    [t],
  );

  /** Pick an XML file from another tool and read it, or null if cancelled or too large. */
  const pickExternalFile = useCallback(async (): Promise<string | null> => {
    const file = await pickFile(".xml");
    if (!file) return null;
    // Mirrors MAX_XML_SIZE in src-tauri/src/import/mod.rs, checked before
    // the whole file is read into memory and sent over IPC.
    const MAX_SIZE = 100 * 1024 * 1024;
    if (file.size > MAX_SIZE) {
      addToast(t("settings.importTooLarge"));
      return null;
    }
    try {
      return await file.text();
    } catch (e) {
      addToast(String(e));
      return null;
    }
  }, [addToast, t]);

  /** Import the sessions of an mRemoteNG or SecureCRT file, with progress and a summary. */
  const runSessionImport = useCallback(
    async (command: "import_mremoteng" | "import_securecrt", xml: string): Promise<void> => {
      let unlisten: (() => void) | null = null;
      try {
        setImportProgress({ phase: "reading", current: 0, total: 0 });
        unlisten = await listen<{ phase: string; current: number; total: number }>(
          "import:progress",
          (event) => {
            setImportProgress(event.payload);
          },
        );
        const result = await invoke<{
          folders_created: number;
          sessions_created: number;
          skipped: number;
          warnings: string[];
        }>(command, { xml });
        const parts = [
          `${String(result.folders_created)} folders`,
          `${String(result.sessions_created)} sessions`,
        ];
        if (result.skipped > 0) {
          parts.push(`${String(result.skipped)} skipped`);
        }
        await useSessionStore.getState().loadAll();
        addToast(t("settings.importSuccess", { summary: parts.join(", ") }), "success");
        for (const w of result.warnings) {
          addToast(w, "warning");
        }
      } catch (e) {
        addToast(String(e));
      } finally {
        if (unlisten) unlisten();
        setImportProgress(null);
      }
    },
    [addToast, t],
  );

  const handleImportMremoteng = useCallback((): void => {
    void (async () => {
      const xml = await pickExternalFile();
      if (xml !== null) await runSessionImport("import_mremoteng", xml);
    })();
  }, [pickExternalFile, runSessionImport]);

  /** Read a SecureCRT export and offer what it holds; nothing is imported yet. */
  const handleImportSecureCrtPick = useCallback((): void => {
    void (async () => {
      const xml = await pickExternalFile();
      if (xml === null) return;
      setImportProgress({ phase: "parsing", current: 0, total: 0 });
      try {
        const file = await readSecureCrtFile(xml);
        if (hasSecureCrtContent(file)) {
          setSecureCrtFile(file);
        } else {
          addToast(t("settings.secureCrtNothingToImport"));
        }
      } catch (e) {
        addToast(String(e));
      } finally {
        setImportProgress(null);
      }
    })();
  }, [addToast, pickExternalFile, t]);

  const handleSecureCrtImport = useCallback(
    async (file: SecureCrtFile, selection: SecureCrtSelection): Promise<void> => {
      setSecureCrtFile(null);
      // Each part on its own, as with a ShellStation export: a failed
      // session import does not stop the buttons.
      if (selection.sessions) await runSessionImport("import_securecrt", file.xml);
      try {
        const result = importSecureCrtButtons(file, selection);
        if (result === null) return;
        addToast(
          t("settings.dataImportedCommandButtons", {
            added: result.added,
            skipped: result.skipped,
          }),
          "success",
        );
        for (const w of result.warnings) {
          addToast(w, "warning");
        }
      } catch (e) {
        addToast(
          t("settings.dataSectionFailed", {
            section: t("settings.dataSectionCommandButtons"),
            error: errorText(e),
          }),
        );
      }
    },
    [addToast, runSessionImport, t],
  );

  // Clear sensitive fields from state when the dialog unmounts.
  useEffect(() => {
    return () => {
      setPgPassword("");
    };
  }, []);

  return (
    <div className="dialog-overlay dialog-overlay-messages" role="presentation">
      <DialogKeys onEscape={onClose} />
      <ToastLayer layer={layer} />
      {importProgress && (
        <div className="dialog-overlay" style={{ zIndex: 10000 }} role="presentation">
          {/* It takes neither key, but lies over Settings and its toasts:
              Escape must not close Settings under it, and a toast must not
              run out of time there. */}
          <DialogKeys />
          <div className="dialog" style={{ minWidth: 320, textAlign: "center" }}>
            <div className="dialog-title">
              {t("settings.importInProgress", { defaultValue: "Importing…" })}
            </div>
            <div style={{ marginTop: 12 }}>
              {t(`settings.importPhase.${importProgress.phase}`, {
                defaultValue: importProgress.phase,
              })}
              {importProgress.total > 0 && (
                <>
                  {" "}
                  — {importProgress.current} / {importProgress.total}
                </>
              )}
            </div>
          </div>
        </div>
      )}
      <div
        className="dialog dialog-wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
      >
        <h3 className="dialog-title" id="settings-title">
          {t("settings.title")}
        </h3>
        <h4 className="settings-section-title">{t("settings.general")}</h4>
        <div className="dialog-field">
          <label htmlFor="settings-language">🌐 {t("settings.languageLabel")}</label>
          <CustomSelect
            id="settings-language"
            value={currentLang}
            onChange={setLanguage}
            options={AVAILABLE_LANGUAGES.map((lang) => ({
              value: lang.code,
              label: lang.label,
            }))}
          />
        </div>
        <div className="dialog-field">
          <label htmlFor="settings-ui-scale">{t("settings.uiScaleLabel")}</label>
          <CustomSelect
            id="settings-ui-scale"
            value={String(uiScale)}
            onChange={(v) => {
              setUiScale(Number(v));
            }}
            options={UI_SCALE_OPTIONS.map((scale) => ({
              value: String(scale),
              label: `${String(scale)}%`,
            }))}
          />
        </div>
        <div className="dialog-field">
          <label htmlFor="settings-theme">{t("settings.themeLabel")}</label>
          <CustomSelect
            id="settings-theme"
            value={themeMode}
            onChange={(v) => {
              setThemeMode(v as "dark" | "light" | "system");
            }}
            options={[
              { value: "dark", label: t("settings.themeDark") },
              { value: "light", label: t("settings.themeLight") },
              { value: "system", label: t("settings.themeSystem") },
            ]}
          />
        </div>
        <h4 className="settings-section-title">{t("settings.sessions")}</h4>
        <div className="dialog-field dialog-field-row">
          <input
            type="checkbox"
            id="settings-close-on-disconnect"
            checked={closeOnDisconnect}
            onChange={(e) => {
              setCloseOnDisconnect(e.target.checked);
            }}
          />
          <label htmlFor="settings-close-on-disconnect">
            {t("settings.closeOnDisconnectLabel")}
          </label>
          <span className="settings-help" title={t("settings.closeOnDisconnectHint")}>
            ?
          </span>
        </div>
        <div className="dialog-field dialog-field-row">
          <input
            type="checkbox"
            id="settings-open-local-on-startup"
            checked={openLocalOnStartup}
            onChange={(e) => {
              setOpenLocalOnStartup(e.target.checked);
            }}
          />
          <label htmlFor="settings-open-local-on-startup">
            {t("settings.openLocalOnStartupLabel")}
          </label>
          <span className="settings-help" title={t("settings.openLocalOnStartupHint")}>
            ?
          </span>
        </div>
        <div className="dialog-field dialog-field-row">
          <input
            type="checkbox"
            id="settings-confirm-on-close-tab"
            checked={confirmOnCloseTab}
            onChange={(e) => {
              setConfirmOnCloseTab(e.target.checked);
            }}
          />
          <label htmlFor="settings-confirm-on-close-tab">
            {t("settings.confirmOnCloseTabLabel")}
          </label>
          <span className="settings-help" title={t("settings.confirmOnCloseTabHint")}>
            ?
          </span>
        </div>
        <div className="dialog-field dialog-field-row">
          <input
            type="checkbox"
            id="settings-confirm-on-quit"
            checked={confirmOnQuit}
            onChange={(e) => {
              setConfirmOnQuit(e.target.checked);
            }}
          />
          <label htmlFor="settings-confirm-on-quit">{t("settings.confirmOnQuitLabel")}</label>
          <span className="settings-help" title={t("settings.confirmOnQuitHint")}>
            ?
          </span>
        </div>
        <div className="dialog-field dialog-field-row">
          <input
            type="checkbox"
            id="settings-confirm-open-all"
            checked={confirmOpenAll}
            onChange={(e) => {
              setConfirmOpenAll(e.target.checked);
            }}
          />
          <label htmlFor="settings-confirm-open-all">{t("settings.confirmOpenAllLabel")}</label>
          <span className="settings-help" title={t("settings.confirmOpenAllHint")}>
            ?
          </span>
        </div>
        {confirmOpenAll && (
          <div className="dialog-field">
            <label htmlFor="settings-open-all-threshold">
              {t("settings.openAllThresholdLabel")}
            </label>
            <input
              id="settings-open-all-threshold"
              type="number"
              value={openAllDraft ?? String(openAllThreshold)}
              min={OPEN_ALL_THRESHOLD.min}
              max={OPEN_ALL_THRESHOLD.max}
              step={1}
              onChange={(e) => {
                setOpenAllDraft(e.target.value);
                const count = Number(e.target.value);
                if (isOpenAllThreshold(count)) setOpenAllThreshold(count);
              }}
              onBlur={() => {
                setOpenAllDraft(null);
              }}
            />
            <span className="settings-help" title={t("settings.openAllThresholdHint")}>
              ?
            </span>
          </div>
        )}
        <div className="dialog-field dialog-field-row">
          <input
            type="checkbox"
            id="settings-auto-check-updates"
            checked={autoCheckForUpdates}
            onChange={(e) => {
              setAutoCheckForUpdates(e.target.checked);
            }}
          />
          <label htmlFor="settings-auto-check-updates">{t("settings.autoCheckUpdatesLabel")}</label>
          <span className="settings-help" title={t("settings.autoCheckUpdatesHint")}>
            ?
          </span>
        </div>

        <div className="dialog-field">
          <label htmlFor="settings-auto-refresh">{t("settings.autoRefreshLabel")}</label>
          <CustomSelect
            id="settings-auto-refresh"
            value={String(autoRefreshInterval)}
            onChange={(v) => {
              setAutoRefreshInterval(Number(v));
            }}
            options={[
              { value: "0", label: t("settings.autoRefreshOff") },
              { value: "10", label: "10s" },
              { value: "30", label: "30s" },
              { value: "60", label: "60s" },
              { value: "120", label: "120s" },
              { value: "300", label: "300s" },
            ]}
          />
          <span className="settings-help" title={t("settings.autoRefreshHint")}>
            ?
          </span>
        </div>

        <div className="dialog-field">
          <label htmlFor="settings-connect-timeout">{t("settings.connectTimeoutLabel")}</label>
          <CustomSelect
            id="settings-connect-timeout"
            value={String(connectTimeout)}
            onChange={(v) => {
              setConnectTimeout(Number(v)).catch(reportBackendError);
            }}
            options={[
              { value: "5", label: "5s" },
              { value: "10", label: "10s" },
              { value: "15", label: "15s" },
              { value: "30", label: "30s" },
              { value: "60", label: "60s" },
              { value: "120", label: "120s" },
            ]}
          />
          <span className="settings-help" title={t("settings.connectTimeoutHint")}>
            ?
          </span>
        </div>

        <div className="dialog-field">
          <label htmlFor="settings-keepalive-interval">
            {t("settings.keepaliveIntervalLabel")}
          </label>
          <CustomSelect
            id="settings-keepalive-interval"
            value={String(keepaliveInterval)}
            onChange={(v) => {
              setKeepaliveInterval(Number(v)).catch(reportBackendError);
            }}
            options={[
              { value: "0", label: t("settings.keepaliveOff") },
              { value: "15", label: "15s" },
              { value: "30", label: "30s" },
              { value: "60", label: "60s" },
              { value: "120", label: "120s" },
              { value: "300", label: "300s" },
            ]}
          />
          <span className="settings-help" title={t("settings.keepaliveIntervalHint")}>
            ?
          </span>
        </div>

        {keepaliveInterval > 0 && (
          <div className="dialog-field">
            <label htmlFor="settings-keepalive-max">{t("settings.keepaliveMaxLabel")}</label>
            <CustomSelect
              id="settings-keepalive-max"
              value={String(keepaliveMax)}
              onChange={(v) => {
                setKeepaliveMax(Number(v)).catch(reportBackendError);
              }}
              options={[
                { value: "1", label: "1" },
                { value: "3", label: "3" },
                { value: "5", label: "5" },
                { value: "10", label: "10" },
              ]}
            />
            <span className="settings-help" title={t("settings.keepaliveMaxHint")}>
              ?
            </span>
          </div>
        )}

        <div className="dialog-field dialog-field-row">
          <input
            type="checkbox"
            id="settings-toast-auto-dismiss"
            checked={toastAutoDismiss}
            onChange={(e) => {
              setToastAutoDismiss(e.target.checked);
            }}
          />
          <label htmlFor="settings-toast-auto-dismiss">{t("settings.toastAutoDismissLabel")}</label>
          <span className="settings-help" title={t("settings.toastAutoDismissHint")}>
            ?
          </span>
        </div>
        {toastAutoDismiss && (
          <div className="dialog-field">
            <label htmlFor="settings-toast-dismiss-seconds">
              {t("settings.toastDismissSecondsLabel")}
            </label>
            <CustomSelect
              id="settings-toast-dismiss-seconds"
              value={String(toastDismissSeconds)}
              onChange={(v) => {
                setToastDismissSeconds(Number(v));
              }}
              options={[
                { value: "3", label: "3s" },
                { value: "5", label: "5s" },
                { value: "10", label: "10s" },
                { value: "15", label: "15s" },
                { value: "30", label: "30s" },
              ]}
            />
          </div>
        )}

        {/* ── Terminal Section ──────────────────────────────────────── */}
        <h4 className="settings-section-title">{t("settings.terminal")}</h4>
        <div className="dialog-field">
          <label htmlFor="settings-font-family">{t("settings.fontFamilyLabel")}</label>
          <CustomSelect
            id="settings-font-family"
            value={terminalFontFamily}
            onChange={setTerminalFontFamily}
            options={FONT_OPTIONS.map((font) => ({ value: font, label: font }))}
          />
        </div>
        <div className="dialog-field">
          <label htmlFor="settings-font-size">{t("settings.fontSizeLabel")}</label>
          <input
            id="settings-font-size"
            type="number"
            value={terminalFontSize}
            min={6}
            max={72}
            onChange={(e) => {
              const val = Math.max(6, Math.min(72, Number(e.target.value) || 6));
              setTerminalFontSize(val);
            }}
          />
          <span className="settings-help" title={t("settings.fontSizeHint")}>
            ?
          </span>
        </div>
        <div
          className="settings-font-preview"
          style={{
            fontFamily: FONT_OPTIONS.includes(terminalFontFamily)
              ? `"${terminalFontFamily}", monospace`
              : "monospace",
            fontSize: `${String(terminalFontSize)}px`,
            background: previewTheme.background,
            color: previewTheme.foreground,
          }}
        >
          {previewHead}
          {/* Trailing word shown selected, so the swatch also answers "what
              does a selection look like against these colors?". Reusing the
              preview's own text keeps this free of new translation keys. */}
          <span
            style={{
              background: previewTheme.selectionBackground,
              color: previewTheme.selectionForeground,
            }}
          >
            {previewSelectedWord}
          </span>
          {/* Block cursor, the other color that follows the override. */}
          <span style={{ background: previewTheme.cursor }}>&nbsp;</span>
        </div>
        <div className="dialog-field dialog-field-row">
          <label htmlFor="settings-terminal-bg">{t("settings.terminalBackgroundLabel")}</label>
          <input
            type="color"
            id="settings-terminal-bg"
            value={terminalBackgroundColor ?? themeDefaultBg}
            onChange={(e) => {
              setTerminalBackgroundColor(e.target.value);
            }}
          />
          {terminalBackgroundColor !== null && (
            <button
              type="button"
              className="settings-color-reset"
              onClick={() => {
                setTerminalBackgroundColor(null);
              }}
              title={t("settings.terminalColorResetHint")}
            >
              {t("settings.terminalColorReset")}
            </button>
          )}
        </div>
        <div className="dialog-field dialog-field-row">
          <label htmlFor="settings-terminal-fg">{t("settings.terminalForegroundLabel")}</label>
          <input
            type="color"
            id="settings-terminal-fg"
            value={terminalForegroundColor ?? themeDefaultFg}
            onChange={(e) => {
              setTerminalForegroundColor(e.target.value);
            }}
          />
          {terminalForegroundColor !== null && (
            <button
              type="button"
              className="settings-color-reset"
              onClick={() => {
                setTerminalForegroundColor(null);
              }}
              title={t("settings.terminalColorResetHint")}
            >
              {t("settings.terminalColorReset")}
            </button>
          )}
        </div>
        <div className="dialog-field dialog-field-row">
          <input
            type="checkbox"
            id="settings-copy-on-select"
            checked={copyOnSelect}
            onChange={(e) => {
              setCopyOnSelect(e.target.checked);
            }}
          />
          <label htmlFor="settings-copy-on-select">{t("settings.copyOnSelectLabel")}</label>
          <span className="settings-help" title={t("settings.copyOnSelectHint")}>
            ?
          </span>
        </div>
        <div className="dialog-field dialog-field-row">
          <input
            type="checkbox"
            id="settings-paste-on-right-click"
            checked={pasteOnRightClick}
            onChange={(e) => {
              setPasteOnRightClick(e.target.checked);
            }}
          />
          <label htmlFor="settings-paste-on-right-click">
            {t("settings.pasteOnRightClickLabel")}
          </label>
          <span className="settings-help" title={t("settings.pasteOnRightClickHint")}>
            ?
          </span>
        </div>

        {/* ── Security Section ────────────────────────────────────── */}
        <h4 className="settings-section-title">{t("settings.security")}</h4>
        <div className="dialog-field dialog-field-row">
          <input
            type="checkbox"
            id="settings-restrict-private-ips"
            checked={restrictPrivateIps}
            disabled={!connectionLoaded}
            onChange={(e) => {
              // Unticking makes the backend ask first; the box follows the answer.
              setRestrictPrivateIps(e.target.checked).catch(reportBackendError);
            }}
          />
          <label htmlFor="settings-restrict-private-ips">
            {t("settings.restrictPrivateIpsLabel")}
          </label>
          <span className="settings-help" title={t("settings.restrictPrivateIpsHint")}>
            ?
          </span>
        </div>
        <div className="dialog-field dialog-field-row">
          <input
            type="checkbox"
            id="settings-confirm-multiline-paste"
            checked={confirmMultilinePaste}
            onChange={(e) => {
              setConfirmMultilinePaste(e.target.checked);
            }}
          />
          <label htmlFor="settings-confirm-multiline-paste">
            {t("settings.confirmMultilinePasteLabel")}
          </label>
          <span className="settings-help" title={t("settings.confirmMultilinePasteHint")}>
            ?
          </span>
        </div>

        {/* ── Session Logging Section ──────────────────────────────── */}
        <h4 className="settings-section-title">{t("settings.logging")}</h4>
        <div className="dialog-field dialog-field-row">
          <input
            type="checkbox"
            id="settings-logging-enabled"
            checked={loggingEnabled}
            onChange={(e) => {
              setLoggingEnabled(e.target.checked);
              setLoggingDirty(true);
              setLoggingSaved(false);
            }}
          />
          <label htmlFor="settings-logging-enabled">{t("settings.loggingEnabledLabel")}</label>
          <span className="settings-help" title={t("settings.loggingEnabledHint")}>
            ?
          </span>
        </div>
        {loggingEnabled && (
          <>
            <div className="dialog-field">
              <div className="settings-label-row">
                <label htmlFor="settings-log-directory">
                  {t("settings.loggingDirectoryLabel")}
                </label>
                <span className="settings-help" title={t("settings.loggingDirectoryHint")}>
                  ?
                </span>
              </div>
              <div className="dialog-row">
                <div className="dialog-field-grow">
                  {/* Read-only: the backend saves only a folder chosen in its
                      own dialog (Browse), or the default. */}
                  <input
                    id="settings-log-directory"
                    type="text"
                    value={logDirectory}
                    title={logDirectory || undefined}
                    placeholder={t("settings.loggingDirectoryPlaceholder")}
                    readOnly
                  />
                </div>
                <button
                  type="button"
                  className="dialog-btn"
                  onClick={() => {
                    setLoggingError(null);
                    void (async () => {
                      try {
                        const path = await invoke<string | null>("logging_pick_directory");
                        if (path) {
                          setLogDirectory(path);
                          setLoggingDirty(true);
                          setLoggingSaved(false);
                        }
                      } catch (e) {
                        setLoggingError(String(e));
                      }
                    })();
                  }}
                >
                  {t("settings.dbBrowse")}
                </button>
                {/* Disabled rather than hidden, so the row does not shift
                    under the pointer when it is clicked. */}
                <button
                  type="button"
                  className="dialog-btn"
                  disabled={logDirectory === ""}
                  onClick={() => {
                    setLoggingError(null);
                    setLogDirectory("");
                    setLoggingDirty(true);
                    setLoggingSaved(false);
                  }}
                >
                  {t("settings.useDefault")}
                </button>
              </div>
            </div>
            <div className="dialog-field">
              <div className="settings-label-row">
                <label htmlFor="settings-log-filename">{t("settings.loggingFilenameLabel")}</label>
                <span className="settings-help" title={t("settings.loggingFilenameHint")}>
                  ?
                </span>
              </div>
              <input
                id="settings-log-filename"
                type="text"
                value={logFilenameFormat}
                onChange={(e) => {
                  setLogFilenameFormat(e.target.value);
                  setLoggingDirty(true);
                  setLoggingSaved(false);
                }}
              />
            </div>
            <div className="dialog-field">
              <div className="settings-label-row">
                <label htmlFor="settings-log-max-size">{t("settings.loggingMaxSizeLabel")}</label>
                <span className="settings-help" title={t("settings.loggingMaxSizeHint")}>
                  ?
                </span>
              </div>
              <input
                id="settings-log-max-size"
                type="number"
                value={logMaxSizeMb}
                min={LOG_MAX_SIZE_MB.min}
                max={LOG_MAX_SIZE_MB.max}
                onChange={(e) => {
                  setLogMaxSizeMb(e.target.value);
                  setLoggingDirty(true);
                  setLoggingSaved(false);
                }}
                onBlur={() => {
                  setLogMaxSizeMb(String(clampToRange(logMaxSizeMb, LOG_MAX_SIZE_MB)));
                }}
              />
            </div>
            <div className="dialog-field">
              <div className="settings-label-row">
                <label htmlFor="settings-log-max-files">{t("settings.loggingMaxFilesLabel")}</label>
                <span className="settings-help" title={t("settings.loggingMaxFilesHint")}>
                  ?
                </span>
              </div>
              <input
                id="settings-log-max-files"
                type="number"
                value={logMaxFiles}
                min={LOG_MAX_FILES.min}
                max={LOG_MAX_FILES.max}
                onChange={(e) => {
                  setLogMaxFiles(e.target.value);
                  setLoggingDirty(true);
                  setLoggingSaved(false);
                }}
                onBlur={() => {
                  setLogMaxFiles(String(clampToRange(logMaxFiles, LOG_MAX_FILES)));
                }}
              />
            </div>
          </>
        )}
        {loggingDirty && (
          <div className="dialog-field">
            <button
              type="button"
              className="dialog-btn dialog-btn-primary"
              onClick={() => {
                void handleLoggingSave();
              }}
            >
              {t("settings.loggingSave")}
            </button>
          </div>
        )}
        {loggingSaved && <span className="settings-db-success">{t("settings.loggingSaved")}</span>}
        {loggingError !== null && <p className="settings-db-error">{loggingError}</p>}

        {/* ── Application Logging Section ──────────────────────────── */}
        <h4 className="settings-section-title">{t("settings.appLogging")}</h4>
        <div className="dialog-field dialog-field-row">
          <input
            type="checkbox"
            id="settings-app-logging-enabled"
            checked={appLoggingEnabled}
            onChange={(e) => {
              setAppLoggingEnabled(e.target.checked);
              setAppLoggingDirty(true);
              setAppLoggingSaved(false);
            }}
          />
          <label htmlFor="settings-app-logging-enabled">
            {t("settings.appLoggingEnabledLabel")}
          </label>
          <span className="settings-help" title={t("settings.appLoggingEnabledHint")}>
            ?
          </span>
        </div>
        {appLoggingEnabled && (
          <>
            <div className="dialog-field">
              <div className="settings-label-row">
                <label htmlFor="settings-app-log-directory">
                  {t("settings.appLoggingDirectoryLabel")}
                </label>
                <span className="settings-help" title={t("settings.appLoggingDirectoryHint")}>
                  ?
                </span>
              </div>
              <div className="dialog-row">
                <div className="dialog-field-grow">
                  {/* Read-only, as for the session log directory above. */}
                  <input
                    id="settings-app-log-directory"
                    type="text"
                    value={appLogDirectory}
                    title={appLogDirectory || undefined}
                    placeholder={t("settings.appLoggingDirectoryPlaceholder")}
                    readOnly
                  />
                </div>
                <button
                  type="button"
                  className="dialog-btn"
                  onClick={() => {
                    setAppLoggingError(null);
                    void (async () => {
                      try {
                        const path = await invoke<string | null>("app_logging_pick_directory");
                        if (path) {
                          setAppLogDirectory(path);
                          setAppLoggingDirty(true);
                          setAppLoggingSaved(false);
                        }
                      } catch (e) {
                        setAppLoggingError(String(e));
                      }
                    })();
                  }}
                >
                  {t("settings.dbBrowse")}
                </button>
                <button
                  type="button"
                  className="dialog-btn"
                  disabled={appLogDirectory === ""}
                  onClick={() => {
                    setAppLoggingError(null);
                    setAppLogDirectory("");
                    setAppLoggingDirty(true);
                    setAppLoggingSaved(false);
                  }}
                >
                  {t("settings.useDefault")}
                </button>
              </div>
            </div>
            <div className="dialog-field">
              <div className="settings-label-row">
                <label htmlFor="settings-app-log-level">{t("settings.appLoggingLevelLabel")}</label>
                <span className="settings-help" title={t("settings.appLoggingLevelHint")}>
                  ?
                </span>
              </div>
              <CustomSelect
                id="settings-app-log-level"
                value={appLogLevel}
                onChange={(v) => {
                  setAppLogLevel(v);
                  setAppLoggingDirty(true);
                  setAppLoggingSaved(false);
                }}
                options={[
                  { value: "error", label: "ERROR" },
                  { value: "warn", label: "WARN" },
                  { value: "info", label: "INFO" },
                  { value: "debug", label: "DEBUG" },
                  { value: "trace", label: "TRACE" },
                ]}
              />
            </div>
          </>
        )}
        {appLoggingDirty && (
          <div className="dialog-field">
            <button
              type="button"
              className="dialog-btn dialog-btn-primary"
              onClick={() => {
                void handleAppLoggingSave();
              }}
            >
              {t("settings.appLoggingSave")}
            </button>
          </div>
        )}
        {appLoggingSaved && (
          <span className="settings-db-success">{t("settings.appLoggingSaved")}</span>
        )}
        {appLoggingError !== null && <p className="settings-db-error">{appLoggingError}</p>}

        {/* ── Database Section ─────────────────────────────────────── */}
        <h4 className="settings-section-title">{t("settings.database")}</h4>
        <div className="dialog-field">
          <label htmlFor="settings-db-backend">{t("settings.dbBackendLabel")}</label>
          <CustomSelect
            id="settings-db-backend"
            value={dbBackend}
            onChange={(v) => {
              handleDbBackendChange(v as "sqlite" | "postgres");
            }}
            options={[
              { value: "sqlite", label: t("settings.dbSqlite") },
              { value: "postgres", label: t("settings.dbPostgres") },
            ]}
          />
        </div>
        {dbBackend === "sqlite" && (
          <div className="dialog-field">
            <label htmlFor="settings-sqlite-path">{t("settings.dbSqlitePathLabel")}</label>
            <div className="dialog-row">
              <div className="dialog-field-grow">
                {/* Read-only, as for the log directories: the backend saves
                    only a file chosen in its own dialog, or the default. */}
                <input
                  id="settings-sqlite-path"
                  type="text"
                  value={sqlitePath}
                  title={sqlitePath || undefined}
                  placeholder={t("settings.dbSqlitePathPlaceholder")}
                  readOnly
                />
              </div>
              <button
                type="button"
                className="dialog-btn"
                onClick={() => {
                  void handleSqlitePick(false);
                }}
              >
                {t("settings.dbBrowse")}
              </button>
              <button
                type="button"
                className="dialog-btn"
                onClick={() => {
                  void handleSqlitePick(true);
                }}
              >
                {t("settings.dbCreateNew")}
              </button>
              <button
                type="button"
                className="dialog-btn"
                disabled={sqlitePath === ""}
                onClick={() => {
                  setDbError(null);
                  setSqlitePath("");
                  setDbDirty(true);
                  setDbSaved(false);
                }}
              >
                {t("settings.useDefault")}
              </button>
              <span className="settings-help" title={t("settings.dbSqlitePathHint")}>
                ?
              </span>
            </div>
          </div>
        )}
        {dbBackend === "postgres" && (
          <>
            <div className="dialog-row">
              <div className="dialog-field dialog-field-grow">
                <label htmlFor="settings-pg-host">{t("settings.dbHostLabel")}</label>
                <input
                  id="settings-pg-host"
                  type="text"
                  value={pgHost}
                  placeholder={t("settings.dbHostPlaceholder")}
                  onChange={(e) => {
                    setPgHost(e.target.value);
                    handlePgFieldChange();
                  }}
                />
              </div>
              <div className="dialog-field dialog-field-small">
                <label htmlFor="settings-pg-port">{t("settings.dbPortLabel")}</label>
                <input
                  id="settings-pg-port"
                  type="number"
                  value={pgPort}
                  min={1}
                  max={65535}
                  onChange={(e) => {
                    setPgPort(Number(e.target.value));
                    handlePgFieldChange();
                  }}
                />
              </div>
            </div>
            <div className="dialog-field">
              <label htmlFor="settings-pg-database">{t("settings.dbDatabaseLabel")}</label>
              <div className="dialog-row">
                <div className="dialog-field-grow">
                  <input
                    id="settings-pg-database"
                    type="text"
                    value={pgDatabase}
                    placeholder={t("settings.dbDatabasePlaceholder")}
                    onChange={(e) => {
                      setPgDatabase(e.target.value);
                      setDbCreateResult(null);
                      handlePgFieldChange();
                    }}
                  />
                </div>
                <button
                  type="button"
                  className="dialog-btn"
                  disabled={dbCreateLoading || !pgHost || !pgDatabase || !pgUsername}
                  onClick={() => {
                    void handleCreateDatabase();
                  }}
                >
                  {dbCreateLoading ? "..." : t("settings.dbCreateDatabase")}
                </button>
              </div>
              {dbCreateResult === "success" && (
                <span className="settings-db-success">{t("settings.dbCreateDatabaseSuccess")}</span>
              )}
              {dbCreateResult !== null && dbCreateResult !== "success" && (
                <span className="settings-db-error">
                  {t("settings.dbCreateDatabaseFailed", { message: dbCreateResult })}
                </span>
              )}
            </div>
            <div className="dialog-field">
              <label htmlFor="settings-pg-username">{t("settings.dbUsernameLabel")}</label>
              <input
                id="settings-pg-username"
                type="text"
                value={pgUsername}
                placeholder={t("settings.dbUsernamePlaceholder")}
                onChange={(e) => {
                  setPgUsername(e.target.value);
                  handlePgFieldChange();
                }}
              />
            </div>
            <div className="dialog-field">
              <label htmlFor="settings-pg-password">{t("settings.dbPasswordLabel")}</label>
              <input
                id="settings-pg-password"
                type="password"
                value={pgPassword}
                placeholder={t("settings.dbPasswordPlaceholder")}
                autoComplete="off"
                onChange={(e) => {
                  setPgPassword(e.target.value);
                  handlePgFieldChange();
                }}
              />
              <span className="dialog-hint">{t("settings.dbPasswordUnchangedHint")}</span>
            </div>
            <div className="dialog-field">
              <label htmlFor="settings-pg-sslmode">{t("settings.dbSslModeLabel")}</label>
              <CustomSelect
                id="settings-pg-sslmode"
                value={pgSslMode}
                onChange={(v) => {
                  setPgSslMode(v);
                  handlePgFieldChange();
                }}
                options={[
                  { value: "disable", label: t("settings.dbSslModeDisable") },
                  { value: "prefer", label: t("settings.dbSslModePrefer") },
                  { value: "require", label: t("settings.dbSslModeRequire") },
                ]}
              />
              {pgSslMode === "disable" && (
                <p className="settings-db-error">⚠ {t("settings.dbSslModeDisableWarning")}</p>
              )}
              {pgSslMode === "prefer" && (
                <p className="settings-db-warning">{t("settings.dbSslModePreferWarning")}</p>
              )}
            </div>
            <div className="dialog-field">
              <button
                type="button"
                className="dialog-btn"
                disabled={dbTestLoading || !pgHost || !pgDatabase || !pgUsername}
                onClick={() => {
                  void handleTestConnection();
                }}
              >
                {dbTestLoading ? "..." : t("settings.dbTestConnection")}
              </button>
              {dbTestResult === "success" && (
                <span className="settings-db-success">{t("settings.dbTestSuccess")}</span>
              )}
              {dbTestResult === "db_not_found" && (
                <span className="settings-db-warning">{t("settings.dbTestDbNotFound")}</span>
              )}
              {dbTestResult !== null &&
                dbTestResult !== "success" &&
                dbTestResult !== "db_not_found" && (
                  <span className="settings-db-error">
                    {t("settings.dbTestFailed", { message: dbTestResult })}
                  </span>
                )}
            </div>
            <p className="settings-db-note">{t("settings.dbCredentialNote")}</p>
            <p className="settings-db-note">{t("settings.pgIsolationNote")}</p>
          </>
        )}
        {appDbBackend === "postgres" && (
          <div className="dialog-field">
            <label htmlFor="settings-user-ident">{t("settings.userIdentLabel")}</label>
            <div className="dialog-row">
              <div className="dialog-field-grow">
                <input
                  id="settings-user-ident"
                  type="text"
                  value={userIdentInput}
                  onChange={(e) => {
                    setUserIdentInput(e.target.value);
                  }}
                  maxLength={128}
                />
              </div>
              <button
                type="button"
                className="dialog-btn"
                disabled={!userIdentInput.trim() || userIdentInput.trim() === appUserIdent}
                onClick={() => {
                  void handleUserIdentSave();
                }}
              >
                {t("dialog.save")}
              </button>
            </div>
            <span className="dialog-hint">{t("settings.userIdentHint")}</span>
            {userIdentSaved && (
              <span className="settings-db-success">{t("settings.userIdentSaved")}</span>
            )}
          </div>
        )}
        {dbDirty && (
          <div className="dialog-field">
            <button
              type="button"
              className="dialog-btn dialog-btn-primary"
              onClick={() => {
                void handleDbSave();
              }}
            >
              {t("settings.dbSaveRestart")}
            </button>
          </div>
        )}
        {dbSaved && <p className="settings-db-restart">{t("settings.dbRestartRequired")}</p>}
        {dbError !== null && <p className="settings-db-error">{dbError}</p>}

        {/* ── Data Export / Import ─────────────────────────────────── */}
        <div className="settings-label-row">
          <h4 className="settings-section-title">{t("settings.dataExportImport")}</h4>
          <span className="settings-help" title={t("settings.dbExportImportHint")}>
            ?
          </span>
        </div>
        <div className="dialog-field dialog-field-row">
          <button
            type="button"
            className="dialog-btn"
            disabled={dataBusy}
            onClick={() => {
              setDataResults([]);
              setExportDialogOpen(true);
            }}
          >
            {t("settings.dbExport")}
          </button>
          <button
            type="button"
            className="dialog-btn"
            disabled={dataBusy}
            onClick={handleDataImportPick}
          >
            {t("settings.dbImport")}
          </button>
        </div>
        {dataResults.length > 0 && (
          <div
            className="data-transfer-results"
            role={dataResults.some((line) => !line.ok) ? "alert" : "status"}
          >
            {dataResults.map((line, i) => (
              <p key={i} className={line.ok ? "settings-db-success" : "settings-db-error"}>
                {messageAsWritten(backendMessage(line.message, t))}
              </p>
            ))}
          </div>
        )}

        {/* ── Keyword Highlighting ──────────────────────────── */}
        <div className="settings-label-row">
          <h4 className="settings-section-title">{t("highlighting.sectionTitle")}</h4>
          <span className="settings-help" title={t("highlighting.sectionHint")}>
            ?
          </span>
        </div>
        {appDbBackend === "postgres" && (
          <p className="settings-hint">{t("highlighting.ownHint")}</p>
        )}
        {highlightProfiles.length === 0 ? (
          <p className="settings-hint">{t("highlighting.noProfiles")}</p>
        ) : (
          <div className="highlight-profiles-list">
            {highlightProfiles.map((p) => (
              <div key={p.id} className="highlight-profile-item">
                <span className="highlight-profile-name">{p.name}</span>
                <span className="highlight-profile-count">
                  {p.rules.length} {p.rules.length === 1 ? "rule" : "rules"}
                </span>
                <button
                  type="button"
                  className="btn-icon"
                  title={t("common.edit")}
                  onClick={() => {
                    setHighlightDialog({ mode: "edit", profile: p });
                  }}
                >
                  {"\u270E"}
                </button>
                <button
                  type="button"
                  className="btn-icon btn-icon-danger"
                  title={t("common.delete")}
                  onClick={() => {
                    setHighlightDeleteConfirm(p);
                  }}
                >
                  {"\u2715"}
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="dialog-field dialog-field-row">
          <button
            type="button"
            className="dialog-btn"
            onClick={() => {
              setHighlightDialog({ mode: "create" });
            }}
          >
            {t("highlighting.addProfile")}
          </button>
          <button type="button" className="dialog-btn" onClick={handleImportHighlights}>
            {t("highlighting.importProfile")}
          </button>
        </div>

        {/* ── Import from External Tools ──────────────────────────── */}
        <h4 className="settings-section-title">{t("settings.importExternal")}</h4>
        <div className="dialog-field dialog-field-row">
          <button type="button" className="dialog-btn" onClick={handleImportMremoteng}>
            {t("settings.importMremoteng")}
          </button>
          <button type="button" className="dialog-btn" onClick={handleImportSecureCrtPick}>
            {t("settings.importSecurecrt")}
          </button>
        </div>

        <div className="dialog-actions">
          <button
            type="button"
            className="dialog-btn dialog-btn-primary"
            onClick={
              dbSaved
                ? () => {
                    void invoke("app_restart");
                  }
                : onClose
            }
          >
            {dbSaved ? t("settings.dbSaveRestart") : t("settings.close")}
          </button>
        </div>
      </div>
      {highlightDialog && (
        <HighlightProfileDialog
          title={
            highlightDialog.mode === "create"
              ? t("highlighting.addProfile")
              : t("highlighting.editProfile")
          }
          initialName={highlightDialog.profile?.name ?? ""}
          initialRules={highlightDialog.profile?.rules ?? []}
          onSubmit={handleHighlightSubmit}
          onCancel={() => {
            setHighlightDialog(null);
          }}
        />
      )}
      {highlightDeleteConfirm && (
        <ConfirmDialog
          message={t("highlighting.deleteConfirm", { name: highlightDeleteConfirm.name })}
          onConfirm={() => {
            deleteHighlightProfile(highlightDeleteConfirm.id).catch(noop);
            setHighlightDeleteConfirm(null);
          }}
          onCancel={() => {
            setHighlightDeleteConfirm(null);
          }}
        />
      )}
      {exportDialogOpen && (
        <DataExportDialog
          onConfirm={(selection) => {
            void handleDataExport(selection);
          }}
          onCancel={() => {
            setExportDialogOpen(false);
          }}
        />
      )}
      {importFile && (
        <DataImportDialog
          file={importFile}
          onConfirm={(selection) => {
            void handleDataImport(importFile, selection);
          }}
          onCancel={() => {
            setImportFile(null);
          }}
        />
      )}
      {secureCrtFile && (
        <SecureCrtImportDialog
          file={secureCrtFile}
          onConfirm={(selection) => {
            void handleSecureCrtImport(secureCrtFile, selection);
          }}
          onCancel={() => {
            setSecureCrtFile(null);
          }}
        />
      )}
    </div>
  );
}

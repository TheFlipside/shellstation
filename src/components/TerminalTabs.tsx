import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useTerminalStore, type SessionType } from "../stores/terminalStore";
import { sessionTabKind, useSessionStore } from "../stores/sessionStore";
import { Terminal } from "./Terminal";
import { QuickConnect, type QuickConnectParams } from "./QuickConnect";
import { HostVerifyDialog, type HostVerifyRequest } from "./HostVerifyDialog";
import { KbdInteractiveDialog, type KbdInteractiveRequest } from "./KbdInteractiveDialog";
import { ConfirmDialog } from "./ConfirmDialog";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import { useSettingsStore } from "../stores/settingsStore";
import { useToastStore } from "../stores/toastStore";
import { CommandBar } from "./CommandBar";
import { listedName } from "../displayText";
import { invokeConnect } from "../page";

// eslint-disable-next-line @typescript-eslint/no-empty-function
const noop = (): void => {};

/** Tear down a backend session. Failures are ignored — it may already be gone. */
async function disconnectSession(id: string, type: SessionType): Promise<void> {
  if (type === "ssh") {
    await invoke("ssh_disconnect", { id }).catch(noop);
  } else if (type === "telnet") {
    await invoke("telnet_disconnect", { id }).catch(noop);
  } else {
    await invoke("pty_kill", { id }).catch(noop);
  }
}

/** A login prompt with its number, which tells it from every other one. */
type NumberedKbdRequest = KbdInteractiveRequest & { number: number };

interface TerminalTabsProps {
  uiScale: number;
}

/**
 * The order the terminals are laid out in: the order the tabs were opened
 * (`previous`, the store's `openOrder`), without the tabs that are gone and
 * with any tab it does not name at the end, or `previous` itself where it
 * names every tab and no other. Reordering tabs must not reorder their
 * terminals in the DOM, because xterm.js loses its WebGL context when its
 * container is moved.
 */
export function keepInsertionOrder(previous: string[], tabs: readonly { id: string }[]): string[] {
  const current = new Set(tabs.map((t) => t.id));
  const kept = previous.filter((id) => current.has(id));
  const known = new Set(kept);
  const added = tabs.map((t) => t.id).filter((id) => !known.has(id));
  if (added.length === 0 && kept.length === previous.length) return previous;
  return [...kept, ...added];
}

export function TerminalTabs({ uiScale }: TerminalTabsProps): React.JSX.Element {
  const { t } = useTranslation();
  const {
    tabs,
    activeTabId,
    openOrder,
    addTab,
    removeTab,
    setActiveTab,
    reorderTabs,
    markTabExited,
    replaceTab,
  } = useTerminalStore();
  const addToast = useToastStore((s) => s.addToast);
  const dragIndexRef = useRef<number | null>(null);
  const dragStartXRef = useRef(0);
  const isDraggingRef = useRef(false);
  const tabBarRef = useRef<HTMLDivElement>(null);
  const tabScrollRef = useRef<HTMLDivElement>(null);
  // Where a dragged tab would go, and the place it was dragged from, which
  // the render compares; the ref has the place for the handlers at once.
  const [dropMark, setDropMark] = useState<{ from: number; to: number } | null>(null);
  const [isOverflowing, setIsOverflowing] = useState(false);

  // Detect whether the tab scroll area overflows (needs arrows).
  const checkOverflow = useCallback(() => {
    const el = tabScrollRef.current;
    if (!el) return;
    setIsOverflowing(el.scrollWidth > el.clientWidth);
  }, []);

  useLayoutEffect(() => {
    checkOverflow();
  }, [tabs.length, checkOverflow]);

  useEffect(() => {
    const el = tabScrollRef.current;
    if (!el) return;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      clearTimeout(timerId);
      timerId = setTimeout(checkOverflow, 150);
    });
    observer.observe(el);
    return () => {
      clearTimeout(timerId);
      observer.disconnect();
    };
  }, [checkOverflow]);

  // Keep the active tab in view. New tabs are appended at the end of the
  // strip, past its right edge once it overflows, and closing a tab can hand
  // activation to a neighbour that is scrolled out of view. scrollIntoView
  // rather than scrollLeft math, because the tab bar's CSS zoom skews
  // getBoundingClientRect differently per webview engine.
  useLayoutEffect(() => {
    tabScrollRef.current
      ?.querySelector<HTMLElement>(".tab-active")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTabId]);

  const SCROLL_AMOUNT = 150;

  const scrollTabs = useCallback((direction: "left" | "right") => {
    const el = tabScrollRef.current;
    if (!el) return;
    el.scrollBy({
      left: direction === "left" ? -SCROLL_AMOUNT : SCROLL_AMOUNT,
      behavior: "smooth",
    });
  }, []);

  // Stable insertion-order list of tab IDs for rendering Terminal components.
  // Reordering tabs in the store must NOT reorder DOM nodes, because xterm.js
  // loses its WebGL context when its container is detached/reattached.
  // The store keeps it, so that a reconnect moves no terminal: the new
  // session takes the old one's place in the same update as its tab.
  const terminalOrder = useMemo(() => keepInsertionOrder(openOrder, tabs), [openOrder, tabs]);
  const tabById = new Map(tabs.map((t) => [t.id, t]));

  const getTabIndexAtX = useCallback(
    (clientX: number): number => {
      if (!tabBarRef.current) return 0;
      const tabElements = tabBarRef.current.querySelectorAll<HTMLElement>(".tab:not(.tab-new)");
      for (let i = 0; i < tabElements.length; i++) {
        const rect = tabElements[i].getBoundingClientRect();
        if (clientX < rect.left + rect.width / 2) return i;
      }
      return tabs.length - 1;
    },
    [tabs.length],
  );

  const DRAG_THRESHOLD = 8;

  const handlePointerDown = useCallback((e: React.PointerEvent, index: number) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest(".tab-close")) return;
    dragIndexRef.current = index;
    dragStartXRef.current = e.clientX;
    isDraggingRef.current = false;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }, []);

  const handlePointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (dragIndexRef.current === null) return;
      if (!isDraggingRef.current) {
        if (Math.abs(e.clientX - dragStartXRef.current) < DRAG_THRESHOLD) return;
        isDraggingRef.current = true;
      }
      setDropMark({ from: dragIndexRef.current, to: getTabIndexAtX(e.clientX) });
    },
    [getTabIndexAtX],
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent) => {
      if (dragIndexRef.current === null) return;
      if (isDraggingRef.current) {
        const toIndex = getTabIndexAtX(e.clientX);
        reorderTabs(dragIndexRef.current, toIndex);
      }
      dragIndexRef.current = null;
      isDraggingRef.current = false;
      setDropMark(null);
    },
    [getTabIndexAtX, reorderTabs],
  );
  const { closeOnDisconnect, openLocalOnStartup, confirmOnCloseTab } = useSettingsStore();
  const [showQuickConnect, setShowQuickConnect] = useState(false);
  const [tabCtx, setTabCtx] = useState<{ x: number; y: number; tabId: string } | null>(null);
  const [confirmClose, setConfirmClose] = useState<{
    message: string;
    confirmLabel: string;
    onConfirm: () => void;
  } | null>(null);
  const [hostVerifyRequest, setHostVerifyRequest] = useState<HostVerifyRequest | null>(null);
  const verifyQueueRef = useRef<HostVerifyRequest[]>([]);
  const [kbdInteractiveRequest, setKbdInteractiveRequest] = useState<NumberedKbdRequest | null>(
    null,
  );
  const kbdInteractiveQueueRef = useRef<NumberedKbdRequest[]>([]);
  const kbdInteractiveCountRef = useRef(0);

  const createLocalTab = useCallback(async () => {
    try {
      const id = await invokeConnect("pty_spawn", { cols: 80, rows: 24 });
      addTab(id, t("terminal.newTab", { count: String(tabs.length + 1) }), "local");
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      addToast(t("terminal.connectionFailed", { message }));
    }
  }, [addTab, tabs.length, t, addToast]);

  const handleQuickConnect = useCallback(
    async (params: QuickConnectParams) => {
      setShowQuickConnect(false);
      try {
        if (params.protocol === "telnet") {
          const id = await invokeConnect("telnet_connect", {
            host: params.host,
            port: params.port,
            cols: 80,
            rows: 24,
          });
          addTab(id, `${params.host}:${String(params.port)}`, "telnet", {
            host: params.host,
            port: params.port,
          });
        } else {
          const id = await invokeConnect("ssh_connect", {
            host: params.host,
            port: params.port,
            username: params.username,
            authMethod: params.authMethod,
            authCredential: params.authCredential,
            cols: 80,
            rows: 24,
          });
          addTab(id, `${params.username}@${params.host}`, "ssh", {
            host: params.host,
            username: params.username,
          });
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        addToast(t("terminal.connectionFailed", { message }));
      }
    },
    [addTab, t, addToast, setShowQuickConnect],
  );

  const showNextVerifyRequest = useCallback(() => {
    const next = verifyQueueRef.current.shift();
    setHostVerifyRequest(next ?? null);
  }, []);

  const handleHostVerifyResponse = useCallback(
    (sessionId: string, accept: boolean) => {
      // Close the dialog immediately — don't wait for the backend round-trip.
      showNextVerifyRequest();
      invoke("ssh_host_verify_response", { id: sessionId, accept }).catch(noop);
    },
    [showNextVerifyRequest],
  );

  const showNextKbdRequest = useCallback(() => {
    const next = kbdInteractiveQueueRef.current.shift();
    setKbdInteractiveRequest(next ?? null);
  }, []);

  const handleKbdInteractiveResponse = useCallback(
    (sessionId: string, responses: string[] | null) => {
      showNextKbdRequest();
      invoke("ssh_kbd_interactive_response", { id: sessionId, responses }).catch(noop);
    },
    [showNextKbdRequest],
  );

  // Tabs being closed. destroyTab awaits the backend teardown before removing
  // the tab, and a reconnect resolving in that window must not hand its new
  // session to a tab that is about to disappear.
  const closingRef = useRef(new Set<string>());

  const destroyTab = useCallback(
    async (id: string) => {
      // Already closing — e.g. close-on-disconnect racing a manual close.
      if (closingRef.current.has(id)) return;
      const tab = tabs.find((tb) => tb.id === id);
      closingRef.current.add(id);
      try {
        await disconnectSession(id, tab?.type ?? "local");
        removeTab(id);
      } finally {
        closingRef.current.delete(id);
      }
    },
    [removeTab, tabs],
  );

  const requestCloseTab = useCallback(
    (id: string) => {
      const tab = tabs.find((tb) => tb.id === id);
      if (confirmOnCloseTab && !tab?.exited) {
        setConfirmClose({
          message: t("terminal.closeTabConfirm"),
          confirmLabel: t("terminal.tabContextClose"),
          onConfirm: () => {
            destroyTab(id).catch(noop);
            setConfirmClose(null);
          },
        });
      } else {
        destroyTab(id).catch(noop);
      }
    },
    [confirmOnCloseTab, destroyTab, tabs, t, setConfirmClose],
  );

  const destroyMultipleTabs = useCallback(
    async (ids: string[]) => {
      for (const id of ids) {
        await destroyTab(id);
      }
    },
    [destroyTab],
  );

  const requestCloseMultipleTabs = useCallback(
    (ids: string[]) => {
      if (ids.length === 0) return;
      const hasAlive = ids.some((id) => {
        const tab = tabs.find((tb) => tb.id === id);
        return tab && !tab.exited;
      });
      if (confirmOnCloseTab && hasAlive) {
        setConfirmClose({
          message: t("terminal.closeAllTabsConfirm", { count: String(ids.length) }),
          confirmLabel: t("terminal.tabContextClose"),
          onConfirm: () => {
            destroyMultipleTabs(ids).catch(noop);
            setConfirmClose(null);
          },
        });
      } else {
        destroyMultipleTabs(ids).catch(noop);
      }
    },
    [confirmOnCloseTab, destroyMultipleTabs, tabs, t, setConfirmClose],
  );

  const cloneTab = useCallback(
    (id: string) => {
      const tab = tabs.find((tb) => tb.id === id);
      if (!tab) return;
      if (tab.sessionDbId) {
        useSessionStore
          .getState()
          .connectSession(tab.sessionDbId)
          .catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            addToast(t("terminal.connectionFailed", { message: msg }));
          });
      } else if (tab.type === "local") {
        createLocalTab().catch(noop);
      }
    },
    [tabs, createLocalTab, addToast, t],
  );

  // Tabs with a reconnect in flight. The tab stays `exited` until
  // session_connect resolves, so a second Enter (or key repeat) would
  // otherwise open a second connection that no tab can claim — left open
  // until the app quits.
  const reconnectingRef = useRef(new Set<string>());

  const reconnectTab = useCallback(
    (tabId: string) => {
      const tab = tabs.find((tb) => tb.id === tabId);
      if (!tab?.sessionDbId || !tab.exited) return;
      if (reconnectingRef.current.has(tabId) || closingRef.current.has(tabId)) return;
      const session = useSessionStore.getState().sessions.find((s) => s.id === tab.sessionDbId);
      if (!session) {
        addToast(t("terminal.connectionFailed", { message: "Session not found" }));
        return;
      }

      reconnectingRef.current.add(tabId);
      const { type: newType, meta: newMeta } = sessionTabKind(session);
      const tabGone = (): boolean =>
        closingRef.current.has(tabId) ||
        !useTerminalStore.getState().tabs.some((tb) => tb.id === tabId);
      // The old session has ended, but the backend holds it until it is told
      // to close it. Close it before connecting again, so that a device which
      // counts sessions has seen it end before the new one arrives. The tab
      // still holds the old session, so its own type picks the command.
      disconnectSession(tabId, tab.type)
        .then(() => {
          // Closed meanwhile: there is no tab left to reconnect.
          if (tabGone()) return null;
          return invokeConnect("session_connect", {
            id: tab.sessionDbId,
            cols: 80,
            rows: 24,
          });
        })
        .then((newConnId) => {
          if (newConnId === null) return;
          // The tab was closed, or is being closed, while connecting. Nothing
          // would ever show or close this session, so tear it down instead of
          // leaking it.
          if (tabGone()) {
            void disconnectSession(newConnId, newType);
            return;
          }
          // The new session takes the tab's place in the order of the
          // terminals, in the same update, so that it keeps its DOM position.
          replaceTab(tabId, newConnId, newType, newMeta);
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          addToast(t("terminal.connectionFailed", { message: msg }));
        })
        .finally(() => {
          reconnectingRef.current.delete(tabId);
        });
    },
    [tabs, replaceTab, addToast, t],
  );

  const getTabContextItems = useCallback(
    (tabId: string): ContextMenuItem[] => {
      const index = tabs.findIndex((tb) => tb.id === tabId);
      if (index === -1) return [];
      const tab = tabs[index];
      const items: ContextMenuItem[] = [
        {
          label: t("terminal.tabContextClose"),
          onClick: () => {
            requestCloseTab(tabId);
          },
        },
        {
          label: t("terminal.tabContextCloseOthers"),
          onClick: () => {
            requestCloseMultipleTabs(tabs.filter((tb) => tb.id !== tabId).map((tb) => tb.id));
          },
        },
        {
          label: t("terminal.tabContextCloseRight"),
          onClick: () => {
            requestCloseMultipleTabs(tabs.slice(index + 1).map((tb) => tb.id));
          },
        },
        {
          label: t("terminal.tabContextCloseAll"),
          danger: true,
          onClick: () => {
            requestCloseMultipleTabs(tabs.map((tb) => tb.id));
          },
        },
      ];
      if (tab.exited && tab.sessionDbId) {
        items.push({
          label: t("terminal.tabContextReconnect"),
          onClick: () => {
            reconnectTab(tabId);
          },
        });
      }
      if (tab.sessionDbId || tab.type === "local") {
        items.push({
          label: t("terminal.tabContextClone"),
          onClick: () => {
            cloneTab(tabId);
          },
        });
      }
      return items;
    },
    [tabs, t, requestCloseTab, requestCloseMultipleTabs, cloneTab, reconnectTab],
  );

  // Listen for host key verification events from any SSH session.
  // The `cancelled` flag ensures that if React strict-mode unmounts before the
  // async `listen()` resolves, the stale listener is cleaned up immediately
  // instead of leaking (which would cause duplicate events and multi-click bugs).
  useEffect(() => {
    let cancelled = false;
    let unlisten: UnlistenFn | null = null;

    listen<HostVerifyRequest>("ssh-host-verify", (event) => {
      if (cancelled) return;
      setHostVerifyRequest((current) => {
        if (current !== null) {
          // A dialog is already showing — queue this request.
          verifyQueueRef.current.push(event.payload);
          return current;
        }
        return event.payload;
      });
    })
      .then((fn) => {
        if (cancelled) {
          fn(); // Cleanup already ran — unlisten immediately.
        } else {
          unlisten = fn;
        }
      })
      .catch(noop);

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // Listen for keyboard-interactive authentication prompt events.
  useEffect(() => {
    let cancelled = false;
    let unlisten: UnlistenFn | null = null;

    listen<KbdInteractiveRequest>("ssh-kbd-interactive", (event) => {
      if (cancelled) return;
      kbdInteractiveCountRef.current += 1;
      const request = { ...event.payload, number: kbdInteractiveCountRef.current };
      setKbdInteractiveRequest((current) => {
        if (current !== null) {
          kbdInteractiveQueueRef.current.push(request);
          return current;
        }
        return request;
      });
    })
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(noop);

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // Open a local terminal on first mount if the setting is enabled. At the
  // first mount only: with the setting and the tabs as dependencies, turning
  // the setting on later with no tab open would open a shell there and then.
  const didSpawnRef = useRef(false);
  useEffect(() => {
    if (!didSpawnRef.current && openLocalOnStartup && tabs.length === 0) {
      didSpawnRef.current = true;
      createLocalTab().catch(noop);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the first mount only, as above
  }, []);

  return (
    <div className="terminal-container">
      <div
        className={`tab-bar${isOverflowing ? " tab-bar-overflowing" : ""}`}
        ref={tabBarRef}
        style={{ "--ui-scale": uiScale / 100 } as React.CSSProperties}
      >
        <button
          type="button"
          className="tab-bar-scroll-btn"
          onClick={() => {
            scrollTabs("left");
          }}
          title={t("terminal.scrollLeft")}
        >
          &#9664;
        </button>
        <button
          type="button"
          className="tab-bar-scroll-btn"
          onClick={() => {
            scrollTabs("right");
          }}
          title={t("terminal.scrollRight")}
        >
          &#9654;
        </button>
        <div className="tab-bar-tabs" ref={tabScrollRef}>
          {tabs.map((tab, index) => (
            <button
              key={tab.id}
              className={`tab ${tab.id === activeTabId ? "tab-active" : ""}${dropMark?.to === index && dropMark.from !== index ? " tab-drop-target" : ""}`}
              onClick={() => {
                setActiveTab(tab.id);
              }}
              type="button"
              title={listedName(tab.title)}
              onPointerDown={(e) => {
                handlePointerDown(e, index);
              }}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onContextMenu={(e) => {
                e.preventDefault();
                setTabCtx({ x: e.clientX, y: e.clientY, tabId: tab.id });
              }}
            >
              <span className="tab-title">
                {tab.type === "ssh" && <span className="tab-icon-terminal">&gt;_</span>}
                {tab.type === "telnet" && "\u{1F4E1} "}
                {listedName(tab.title)}
              </span>
              <span
                className="tab-close"
                onClick={(e) => {
                  e.stopPropagation();
                  requestCloseTab(tab.id);
                }}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.stopPropagation();
                    requestCloseTab(tab.id);
                  }
                }}
              >
                &times;
              </span>
            </button>
          ))}
        </div>
        <div className="tab-bar-actions">
          <button
            className="tab tab-new"
            onClick={() => {
              createLocalTab().catch(noop);
            }}
            type="button"
            title={t("terminal.newLocalTerminal")}
          >
            +
          </button>
          <button
            className="tab tab-new tab-ssh"
            onClick={() => {
              setShowQuickConnect(true);
            }}
            type="button"
            title={t("terminal.quickConnect")}
          >
            {t("terminal.connect")}
          </button>
        </div>
      </div>
      <div className="terminal-pane">
        {terminalOrder.map((id) => {
          const tab = tabById.get(id);
          if (!tab) return null;
          return (
            <Terminal
              key={tab.id}
              sessionId={tab.id}
              sessionType={tab.type}
              sessionDbId={tab.sessionDbId}
              visible={tab.id === activeTabId}
              exited={tab.exited}
              onExit={() => {
                markTabExited(tab.id);
                if (closeOnDisconnect) {
                  destroyTab(tab.id).catch(noop);
                }
              }}
              onReconnect={
                tab.sessionDbId
                  ? () => {
                      reconnectTab(tab.id);
                    }
                  : undefined
              }
              onClose={() => {
                requestCloseTab(tab.id);
              }}
            />
          );
        })}
      </div>
      <CommandBar uiScale={uiScale} />
      {showQuickConnect && (
        <QuickConnect
          onConnect={(params) => {
            handleQuickConnect(params).catch(noop);
          }}
          onCancel={() => {
            setShowQuickConnect(false);
          }}
        />
      )}
      {hostVerifyRequest && (
        // A new dialog for each request: a queued one must not inherit the
        // last one's focused Accept button, which Enter would click.
        <HostVerifyDialog
          key={hostVerifyRequest.sessionId}
          request={hostVerifyRequest}
          onRespond={handleHostVerifyResponse}
        />
      )}
      {kbdInteractiveRequest && (
        // A new dialog for each request, also for the next of one session:
        // it holds what is typed, and one that stayed for a queued request
        // had the password for the host before in its field.
        <KbdInteractiveDialog
          key={kbdInteractiveRequest.number}
          request={kbdInteractiveRequest}
          onRespond={handleKbdInteractiveResponse}
        />
      )}
      {tabCtx && (
        <ContextMenu
          x={tabCtx.x}
          y={tabCtx.y}
          // The items' handlers read refs when they are clicked; building them
          // reads none, which the rule cannot tell from inside the callback.
          // eslint-disable-next-line react-hooks/refs
          items={getTabContextItems(tabCtx.tabId)}
          onClose={() => {
            setTabCtx(null);
          }}
        />
      )}
      {confirmClose && (
        <ConfirmDialog
          message={confirmClose.message}
          confirmLabel={confirmClose.confirmLabel}
          onConfirm={confirmClose.onConfirm}
          onCancel={() => {
            setConfirmClose(null);
          }}
        />
      )}
    </div>
  );
}

import { create } from "zustand";

export type SessionType = "local" | "ssh" | "telnet";

export interface SshMeta {
  host: string;
  username: string;
}

export interface TelnetMeta {
  host: string;
  port: number;
}

export type TabMeta = SshMeta | TelnetMeta;

export interface TerminalTab {
  id: string;
  title: string;
  type: SessionType;
  meta?: TabMeta;
  sessionDbId?: string;
  exited?: boolean;
}

interface TerminalState {
  tabs: TerminalTab[];
  /**
   * The tabs' IDs in the order they were opened, which the terminals are
   * laid out in whatever order the tab bar shows: xterm.js loses its WebGL
   * context when its container is moved in the DOM. A reconnect puts the new
   * session in the old one's place, in the same update as the tab itself.
   */
  openOrder: string[];
  activeTabId: string | null;
  addTab: (
    id: string,
    title: string,
    type: SessionType,
    meta?: TabMeta,
    sessionDbId?: string,
  ) => void;
  removeTab: (id: string) => void;
  setActiveTab: (id: string) => void;
  updateTabTitle: (id: string, title: string) => void;
  markTabExited: (id: string) => void;
  replaceTab: (oldId: string, newId: string, type: SessionType, meta?: TabMeta) => void;
  reorderTabs: (fromIndex: number, toIndex: number) => void;
}

export const useTerminalStore = create<TerminalState>((set, get) => ({
  tabs: [],
  openOrder: [],
  activeTabId: null,
  addTab: (id: string, title: string, type_: SessionType, meta?: TabMeta, sessionDbId?: string) => {
    set((state) => ({
      tabs: [...state.tabs, { id, title, type: type_, meta, sessionDbId }],
      openOrder: state.openOrder.includes(id) ? state.openOrder : [...state.openOrder, id],
      activeTabId: id,
    }));
  },

  removeTab: (id: string) => {
    const { tabs, openOrder, activeTabId } = get();
    const index = tabs.findIndex((t) => t.id === id);
    const newTabs = tabs.filter((t) => t.id !== id);
    let newActive = activeTabId;

    if (activeTabId === id) {
      if (newTabs.length === 0) {
        newActive = null;
      } else if (index >= newTabs.length) {
        newActive = newTabs[newTabs.length - 1].id;
      } else {
        newActive = newTabs[index].id;
      }
    }

    set({ tabs: newTabs, openOrder: openOrder.filter((o) => o !== id), activeTabId: newActive });
  },

  setActiveTab: (id: string) => {
    set({ activeTabId: id });
  },

  updateTabTitle: (id: string, title: string) => {
    set((state) => ({
      tabs: state.tabs.map((t) => (t.id === id ? { ...t, title } : t)),
    }));
  },

  markTabExited: (id: string) => {
    set((state) => ({
      tabs: state.tabs.map((t) => (t.id === id ? { ...t, exited: true } : t)),
    }));
  },

  // `type` is the new session's protocol, which picks the commands that write
  // to and close it. It, and `meta` with it, can differ from the old one's
  // if the saved session was edited in between.
  replaceTab: (oldId: string, newId: string, type: SessionType, meta?: TabMeta) => {
    set((state) => ({
      tabs: state.tabs.map((t) =>
        t.id === oldId ? { ...t, id: newId, type, meta, exited: false } : t,
      ),
      openOrder: state.openOrder.map((o) => (o === oldId ? newId : o)),
      activeTabId: state.activeTabId === oldId ? newId : state.activeTabId,
    }));
  },

  reorderTabs: (fromIndex: number, toIndex: number) => {
    set((state) => {
      if (fromIndex === toIndex) return state;
      const newTabs = [...state.tabs];
      const [moved] = newTabs.splice(fromIndex, 1);
      newTabs.splice(toIndex, 0, moved);
      return { tabs: newTabs };
    });
  },
}));

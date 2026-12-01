import { app, Tray, Menu, nativeImage, BrowserWindow } from 'electron';
import path from 'path';
import { APP_NAME } from './appConstants';
import type { SqliteStore } from './sqliteStore';
import { inferLanguageFromLocale, getOsLocale } from './libs/appLanguage';

export interface TrayRemoteAccessMenuState {
  bound: boolean;
  enabled: boolean;
  state: string;
  connectedMobileClients: number;
  onToggleEnabled: (enabled: boolean) => void;
}

let tray: Tray | null = null;
let contextMenu: Menu | null = null;
let clickHandler: (() => void) | null = null;
let rightClickHandler: (() => void) | null = null;
let remoteAccessMenuState: TrayRemoteAccessMenuState | null = null;
let lastGetWindow: (() => BrowserWindow | null) | null = null;
let lastStore: SqliteStore | null = null;

function getTrayIconPath(): string {
  const isMac = process.platform === 'darwin';
  const isWin = process.platform === 'win32';

  const basePath = app.isPackaged
    ? path.join(process.resourcesPath, 'tray')
    : path.join(__dirname, '..', 'resources', 'tray');

  if (isMac) {
    return path.join(basePath, 'tray-icon-mac.png');
  }
  if (isWin) {
    return path.join(basePath, 'tray-icon.ico');
  }
  // Linux
  return path.join(basePath, 'tray-icon.png');
}

function getTrayLang(store: SqliteStore): 'zh' | 'en' {
  try {
    const config = store.get<{ language?: string; language_initialized?: boolean }>('app_config');
    if (config?.language_initialized === true && (config.language === 'zh' || config.language === 'en')) {
      return config.language;
    }
    if (config?.language === 'en') {
      return 'en';
    }
    return inferLanguageFromLocale(getOsLocale());
  } catch {
    return 'en';
  }
}

function getLabels(store: SqliteStore) {
  const lang = getTrayLang(store);
  return lang === 'en'
    ? {
        showWindow: 'Open IDBots',
        newTask: 'New Task',
        settings: 'Settings',
        quit: 'Quit',
        remoteOnline: (n: number) => (n > 0 ? `Mobile Remote: Online (${n} connected)` : 'Mobile Remote: Online'),
        remoteConnecting: 'Mobile Remote: Connecting...',
        remotePaused: 'Mobile Remote: Paused',
        remoteRevoked: 'Mobile Remote: Rebind Required',
        remoteOffline: 'Mobile Remote: Offline',
        pauseRemote: 'Pause Remote Access',
        resumeRemote: 'Resume Remote Access',
      }
    : {
        showWindow: '打开 IDBots',
        newTask: '新建任务',
        settings: '设置',
        quit: '退出',
        remoteOnline: (n: number) => (n > 0 ? `手机远程访问：在线（${n} 台设备已连接）` : '手机远程访问：在线'),
        remoteConnecting: '手机远程访问：连接中...',
        remotePaused: '手机远程访问：已暂停',
        remoteRevoked: '手机远程访问：需重新绑定',
        remoteOffline: '手机远程访问：离线',
        pauseRemote: '暂停手机远程访问',
        resumeRemote: '恢复手机远程访问',
      };
}

function buildContextMenu(getWindow: () => BrowserWindow | null, store: SqliteStore): Menu {
  const labels = getLabels(store);
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: labels.showWindow,
      click: () => {
        const win = getWindow();
        if (win && !win.isDestroyed()) {
          if (!win.isVisible()) win.show();
          if (!win.isFocused()) win.focus();
        }
      },
    },
    {
      label: labels.newTask,
      click: () => {
        const win = getWindow();
        if (win && !win.isDestroyed()) {
          if (!win.isVisible()) win.show();
          if (!win.isFocused()) win.focus();
          // desktop-only: addressed to a specific window (not a broadcast)
          win.webContents.send('app:newTask');
        }
      },
    },
  ];

  if (remoteAccessMenuState?.bound) {
    const remote = remoteAccessMenuState;
    let statusLabel = labels.remoteOffline;
    if (!remote.enabled || remote.state === 'paused') {
      statusLabel = labels.remotePaused;
    } else if (remote.state === 'online') {
      statusLabel = labels.remoteOnline(remote.connectedMobileClients);
    } else if (remote.state === 'connecting' || remote.state === 'reconnecting') {
      statusLabel = labels.remoteConnecting;
    } else if (remote.state === 'auth_revoked') {
      statusLabel = labels.remoteRevoked;
    }

    template.push(
      { type: 'separator' },
      {
        label: statusLabel,
        click: () => {
          const win = getWindow();
          if (win && !win.isDestroyed()) {
            if (!win.isVisible()) win.show();
            if (!win.isFocused()) win.focus();
            win.webContents.send('app:openSettings', { initialTab: 'remoteAccess' });
          }
        },
      },
      {
        label: remote.enabled ? labels.pauseRemote : labels.resumeRemote,
        click: () => {
          remote.onToggleEnabled(!remote.enabled);
        },
      },
    );
  }

  template.push(
    { type: 'separator' },
    {
      label: labels.settings,
      click: () => {
        const win = getWindow();
        if (win && !win.isDestroyed()) {
          if (!win.isVisible()) win.show();
          if (!win.isFocused()) win.focus();
          // desktop-only: addressed to a specific window (not a broadcast)
          win.webContents.send('app:openSettings');
        }
      },
    },
    { type: 'separator' },
    {
      label: labels.quit,
      click: () => {
        app.quit();
      },
    },
  );

  return Menu.buildFromTemplate(template);
}

export function createTray(getWindow: () => BrowserWindow | null, store: SqliteStore): Tray {
  if (tray) {
    return tray;
  }

  const iconPath = getTrayIconPath();
  let icon = nativeImage.createFromPath(iconPath);

  if (process.platform === 'darwin') {
    icon.setTemplateImage(false);
    // Keep the tray icon within macOS menu bar bounds.
    if (icon.getSize().height > 18) {
      icon = icon.resize({ height: 18 });
      icon.setTemplateImage(false);
    }
  }

  tray = new Tray(icon);
  tray.setToolTip(APP_NAME);
  lastGetWindow = getWindow;
  lastStore = store;

  contextMenu = buildContextMenu(getWindow, store);

  clickHandler = () => {
    const win = getWindow();
    if (!win || win.isDestroyed()) return;
    if (!win.isVisible()) win.show();
    if (!win.isFocused()) win.focus();
  };

  rightClickHandler = () => {
    if (contextMenu) {
      tray?.popUpContextMenu(contextMenu);
    }
  };

  tray.on('click', clickHandler);
  tray.on('right-click', rightClickHandler);

  return tray;
}

export function updateTrayMenu(getWindow: () => BrowserWindow | null, store: SqliteStore): void {
  lastGetWindow = getWindow;
  lastStore = store;
  if (!tray) return;
  contextMenu = buildContextMenu(getWindow, store);
}

export function setTrayRemoteAccessState(state: TrayRemoteAccessMenuState | null): void {
  remoteAccessMenuState = state;
  if (tray && lastGetWindow && lastStore) {
    contextMenu = buildContextMenu(lastGetWindow, lastStore);
  }
}

export function destroyTray(): void {
  if (tray) {
    if (clickHandler) tray.removeListener('click', clickHandler);
    if (rightClickHandler) tray.removeListener('right-click', rightClickHandler);
    tray.destroy();
    tray = null;
    contextMenu = null;
    clickHandler = null;
    rightClickHandler = null;
  }
}

import React from 'react';
import { useCatalogPosition } from '../../features/botBrowser/studioCatalog';
import MetaAppsManager from './MetaAppsManager';
import ComposeIcon from '../icons/ComposeIcon';
import WindowTitleBar from '../window/WindowTitleBar';
import type { MetaAppRecord } from '../../types/metaApp';
import { getMetaAppsHeaderModel } from './metaAppViewModel.js';
import { i18nService } from '../../services/i18n';

interface MetaAppsViewProps {
  isSidebarCollapsed?: boolean;
  onNewChat?: () => void;
  onOpenMetaAppInBrowser?: (app: MetaAppRecord) => Promise<boolean> | boolean;
  onStartTaskWithMetaApp?: (app: MetaAppRecord) => Promise<void> | void;
  onPreviewMetaAppByPin?: (pin: string) => Promise<boolean> | boolean;
  onOpenBotInBrowser?: (input: {
    globalMetaId: string;
    name?: string | null;
    avatar?: string | null;
  }) => void | Promise<void>;
  updateBadge?: React.ReactNode;
}

const MetaAppsView: React.FC<MetaAppsViewProps> = ({
  isSidebarCollapsed,
  onNewChat,
  onOpenMetaAppInBrowser,
  onStartTaskWithMetaApp,
  onOpenBotInBrowser,
  onPreviewMetaAppByPin,
  updateBadge,
}) => {
  const { ref, embedded } = useCatalogPosition();
  const isMac = window.electron.platform === 'darwin';
  const header = getMetaAppsHeaderModel((key) => i18nService.t(key));

  return (
    <div className="flex-1 flex flex-col dark:bg-claude-darkBg bg-claude-bg h-full">
      {embedded ? <h1 className="sr-only">{header.title}</h1> : (
        <div className="draggable flex h-12 items-center justify-between px-4 border-b dark:border-claude-darkBorder border-claude-border shrink-0">
          <div className="flex items-center space-x-3 h-8">
            {isSidebarCollapsed ? (
              <div className={`non-draggable flex items-center gap-1 ${isMac ? 'pl-[68px]' : ''}`}>
                <button
                  type="button"
                  onClick={onNewChat}
                  className="h-8 w-8 inline-flex items-center justify-center rounded-[8px] dark:text-claude-darkTextSecondary text-claude-textSecondary hover:bg-claude-surfaceHover dark:hover:bg-claude-darkSurfaceHover transition-colors"
                >
                  <ComposeIcon className="h-4 w-4" />
                </button>
                {updateBadge}
              </div>
            ) : null}
            <h1 className="text-lg font-semibold dark:text-claude-darkText text-claude-text">
              {header.title}
            </h1>
          </div>
          <WindowTitleBar inline />
        </div>
      )}

      <div ref={ref} className="flex-1 overflow-y-auto min-h-0">
        <div className="max-w-3xl mx-auto px-4 py-6">
          <MetaAppsManager
            onOpenMetaAppInBrowser={onOpenMetaAppInBrowser}
            onStartTaskWithMetaApp={onStartTaskWithMetaApp}
            onOpenBotInBrowser={onOpenBotInBrowser}
            onPreviewMetaAppByPin={onPreviewMetaAppByPin}
          />
        </div>
      </div>
    </div>
  );
};

export default MetaAppsView;

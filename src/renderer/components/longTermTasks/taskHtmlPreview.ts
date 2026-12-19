import { buildLocalPreviewUri } from '../../features/botBrowser/localPreviewUri';

// Override only primary clicks. LocalFileLink still owns the native file menu.
export function taskHtmlOpenHandler(path: string, directory = false) {
  if (directory || !/\.html?$/i.test(path) || /^[\\/]{2}/.test(path)) return undefined;
  const uri = buildLocalPreviewUri(path);
  if (!uri) return undefined;
  return () => {
    window.dispatchEvent(new CustomEvent('botBrowser:openUri', { detail: { uri, newTab: true } }));
  };
}

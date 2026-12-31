import { parsePreviewMetaAppUri } from '@openagentinternet/agent-browser-core';
import { buildLocalPreviewUri } from '../../features/botBrowser/localPreviewUri';

// Bot Browser matches new tabs against its canonical URI. Use its own encoder
// so a projected report and the same Unicode filename in either center agree.
export function reportPreviewUri(path: string): string | null {
  if (!/\.html?$/i.test(path) || /^[\\/]{2}/.test(path)) return null;
  const uri = buildLocalPreviewUri(path);
  if (!uri) return null;
  try {
    return parsePreviewMetaAppUri(uri).normalizedUri;
  } catch {
    return null;
  }
}

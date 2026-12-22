import { toBrowserFileUrl } from '../../../renderer/services/localFileUrl';
import { MOCK_LOGIN_API } from '../../buildFlags';
import { DEFAULT_UPLOAD_URL, uploadFile } from '../../bridge/upload';
import { getMobileElectron } from '../appBridge';
import { buildNodeUploadUrl, getActiveNodeId } from '../nodeContext';

export interface MobilePreviewFile {
  name: string;
  data: Uint8Array;
  mime: string;
}

export interface PublishMobilePreviewOptions {
  useMockEndpoint?: boolean;
}

export async function publishMobilePreviewFile(
  file: MobilePreviewFile,
  options?: PublishMobilePreviewOptions,
): Promise<string> {
  const bytes = file.data.buffer.slice(file.data.byteOffset, file.data.byteOffset + file.data.byteLength) as ArrayBuffer;
  if (options?.useMockEndpoint ?? MOCK_LOGIN_API) {
    const url = `/__mobile_preview__/${encodeURIComponent(file.name)}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': file.mime },
      body: bytes,
    });
    if (!response.ok) throw new Error(`MetaApp preview publish failed with HTTP ${response.status}.`);
    const result = await response.json() as { url?: string };
    if (!result.url) throw new Error('MetaApp preview publish returned no URL.');
    return result.url;
  }
  // Node-scope the upload: the device may be a phone connected to a Desktop
  // node (`?node=d_...`). Without `?node=`, the control plane routes the
  // upload to the cloud tenant (or fails with NO_TENANT for desktop-only
  // accounts), so the MetaApp preview package never lands on the node that
  // serves gateway:file:sign / the /files token.
  const uploadUrl = buildNodeUploadUrl(DEFAULT_UPLOAD_URL, getActiveNodeId());
  const uploaded = await uploadFile(new Blob([bytes], { type: file.mime }), { name: file.name, url: uploadUrl });
  const signed = await getMobileElectron().gateway.fileSign({ path: uploaded.path, disposition: 'inline' });
  if (!('url' in signed) || typeof signed.url !== 'string' || !signed.url) {
    throw new Error(('error' in signed && signed.error) || 'MetaApp preview URL could not be created.');
  }
  return toBrowserFileUrl(signed.url);
}

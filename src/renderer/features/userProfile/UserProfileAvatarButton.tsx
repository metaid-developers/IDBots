import React, { useEffect } from 'react';
import NftAvatarFrame from '../../components/metabots/NftAvatarFrame';
import { useUserProfileCopy } from './i18n';
import {
  getUserProfileIdentity,
  openUserProfile,
  refreshUserProfileIdentity,
  subscribeUserProfileIdentity,
} from './userProfileStore';

// Keep the portrait centered on the rail with the same target for plain and NFT avatars.
const portrait = 'size-10 rounded-[10px]';

function EmptyPortrait() {
  return (
    <span
      data-slot="user-profile-avatar-empty-slot"
      aria-hidden="true"
      className={`${portrait} inline-flex items-center justify-center bg-main text-content-secondary ring-1 ring-inset ring-slate-500/15 transition-colors group-hover:bg-hover group-hover:text-content-primary group-hover:ring-slate-500/30 dark:ring-white/10 dark:group-hover:ring-white/25`}
    >
      <svg viewBox="0 0 28 28" className="size-7" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.65">
        <circle cx="13" cy="9.5" r="4.25" fill="currentColor" fillOpacity=".09" />
        <path d="M4.5 22.5c.4-4 3.6-6.1 8.5-6.1s8.1 2.1 8.5 6.1" strokeLinecap="round" />
        <path d="M22 3c.4 2.6 1.2 3.5 3.7 4-2.5.5-3.3 1.4-3.7 4-.4-2.6-1.2-3.5-3.7-4 2.5-.5 3.3-1.4 3.7-4Z"
          stroke="none" fill="#F5A93B" />
      </svg>
    </span>
  );
}

const UserProfileAvatarButton: React.FC = () => {
  const copy = useUserProfileCopy();
  const snapshot = React.useSyncExternalStore(
    subscribeUserProfileIdentity,
    getUserProfileIdentity,
    getUserProfileIdentity,
  );

  useEffect(() => {
    void refreshUserProfileIdentity();
  }, []);

  const identity = snapshot.identity;
  const name = (identity?.name || '').trim();
  const hasAvatar = Boolean(identity?.avatar);
  const tooltip = hasAvatar
    ? `${copy.avatarEntryLabel}${name ? ` · ${name}` : ''}`
    : copy.avatarSlotEmptyHint;

  return (
    <button
      type="button"
      data-slot="user-profile-entry"
      data-user-profile-has-identity={identity ? 'true' : 'false'}
      data-user-profile-has-avatar={hasAvatar ? 'true' : 'false'}
      onClick={() => openUserProfile()}
      aria-label={tooltip}
      aria-haspopup="dialog"
      title={tooltip}
      className="non-draggable group inline-flex size-12 items-center justify-center rounded-xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-content-secondary"
    >
      <NftAvatarFrame
        avatar={identity?.avatar ?? null}
        fallbackSource={identity?.avatar_fallback}
        frameClassName={portrait}
        fallback={<EmptyPortrait />}
        alt={name || copy.entryLabel}
      />
    </button>
  );
};

export default UserProfileAvatarButton;

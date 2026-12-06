/** URL scheme served by the main process (src/main/media-protocol.ts). */
export const MEDIA_SCHEME = 'aulve-media';

/** URL of a project media file. The fingerprint keeps caches from mixing up files that reuse an id. */
export function mediaUrl(id: string, fingerprint?: string): string {
  return `${MEDIA_SCHEME}://media/${encodeURIComponent(id)}${fingerprint ? `?fp=${fingerprint}` : ''}`;
}

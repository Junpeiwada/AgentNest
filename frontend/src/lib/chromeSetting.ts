/** Claude in Chrome を使うかどうかの保存先（リポジトリ単位） */
export function chromeStorageKey(repoId: string): string {
  return `agentnest.chrome.${repoId}`;
}

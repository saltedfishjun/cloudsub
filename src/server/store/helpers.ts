export const nowSec = () => Math.floor(Date.now() / 1000);

/**
 * Keep active review items indefinitely while trimming oldest historical rows
 * once the combined queue exceeds maxTotal. Input order is newest-first.
 */
export function trimPendingItems<T extends { state: string }>(items: T[], maxTotal = 2000): void {
  while (items.length > maxTotal) {
    let oldestHistoricalIndex = -1;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (items[i].state !== 'wait' && items[i].state !== 'approved') {
        oldestHistoricalIndex = i;
        break;
      }
    }
    if (oldestHistoricalIndex < 0) break;
    items.splice(oldestHistoricalIndex, 1);
  }
}

export function mountPrototypeMethods(
  Target: { prototype: object },
  Source: { prototype: object }
): void {
  const descriptors = Object.getOwnPropertyDescriptors(Source.prototype);
  for (const key of Object.keys(descriptors)) {
    if (key === 'constructor') continue;
    Object.defineProperty(Target.prototype, key, descriptors[key]);
  }
}

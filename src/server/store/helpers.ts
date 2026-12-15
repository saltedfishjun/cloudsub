export const nowSec = () => Math.floor(Date.now() / 1000);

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

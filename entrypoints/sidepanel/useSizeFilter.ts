import { useEffect, useMemo, useState } from 'react';
import { subscribePreview } from '../../lib/preview';
import type { ImageResource, Result } from '../../lib/types';

export const SMALL_IMAGE_EDGE = 128;

export function sourceSize(image: ImageResource) {
  const source = image.sources.find((item) => item.naturalWidth > 0 && item.naturalHeight > 0);
  return source && { width: source.naturalWidth, height: source.naturalHeight };
}

type Size = { width: number; height: number };

export function useSizeFilter(
  result: Result | undefined,
  hideSmall: boolean,
  largestFirst: boolean,
  resolvePreviews: boolean,
) {
  const active = hideSmall || largestFirst;
  const resources = result?.resources;
  const [previewSizes, setPreviewSizes] = useState<ReadonlyMap<string, Size | null>>(
    () => new Map(),
  );

  useEffect(() => {
    if (!active || !resources || !resolvePreviews) return;
    // Resolve offscreen backgrounds and lazy images through the shared, bounded preview queue.
    // A null size means the preview finished without usable dimensions.
    const sizes = new Map<string, Size | null>();
    let frame = 0;
    const subscriptions = resources
      .filter((image) => !sourceSize(image))
      .map((image) =>
        subscribePreview(image.url, (preview) => {
          if (preview.status === 'ready' || preview.status === 'failed') {
            sizes.set(
              image.url,
              preview.width && preview.height
                ? { width: preview.width, height: preview.height }
                : null,
            );
          } else if (!sizes.delete(image.url)) return;
          if (!frame)
            frame = requestAnimationFrame(() => {
              frame = 0;
              setPreviewSizes(new Map(sizes));
            });
        }),
      );
    setPreviewSizes(new Map(sizes));
    return () => {
      for (const unsubscribe of subscriptions.reverse()) unsubscribe();
      cancelAnimationFrame(frame);
    };
  }, [active, resources, resolvePreviews]);

  return useMemo(() => {
    if (!result || !active) return { result, pendingSizes: 0 };
    const sized = result.resources.map((image) => ({
      image,
      size: sourceSize(image) ?? previewSizes.get(image.url),
    }));
    const visible = sized.filter(
      ({ size }) => !hideSmall || !size || Math.max(size.width, size.height) > SMALL_IMAGE_EDGE,
    );
    if (largestFirst) {
      const area = (size: Size | null | undefined) => (size ? size.width * size.height : 0);
      visible.sort((a, b) => area(b.size) - area(a.size));
    }
    return {
      result: { ...result, resources: visible.map(({ image }) => image) },
      pendingSizes: sized.filter(({ size }) => size === undefined).length,
    };
  }, [result, active, hideSmall, largestFirst, previewSizes]);
}

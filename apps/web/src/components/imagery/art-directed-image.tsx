import { getImageProps, type ImageProps } from "next/image";

type Crop = {
  src: string;
  width: number;
  height: number;
};

type ArtDirectedImageProps = Pick<ImageProps, "alt" | "className" | "sizes" | "quality" | "loading" | "fetchPriority"> & {
  phone: Crop;
  wide: Crop;
  wideFrom: number;
};

export function ArtDirectedImage({ className, phone, wide, wideFrom, ...imageProps }: ArtDirectedImageProps) {
  const { props } = getImageProps({ ...imageProps, ...phone });
  const { props: { srcSet } } = getImageProps({ ...imageProps, ...wide });

  return (
    <picture className={className}>
      <source media={`(min-width: ${wideFrom}px)`} srcSet={srcSet} sizes={imageProps.sizes} width={wide.width} height={wide.height} />
      {/* Next.js art direction uses one image with a different source per crop. */}
      <img {...props} />
    </picture>
  );
}

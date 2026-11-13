import { ArtDirectedImage } from "@/components/imagery/art-directed-image";

export function AboutHeroImage({ alt, className, sizes }: {
  alt: string;
  className?: string;
  sizes: string;
}) {
  return (
    <ArtDirectedImage
      alt={alt}
      className={className}
      sizes={sizes}
      phone={{ src: "/images/about/conversation-phone.png", width: 960, height: 540 }}
      wide={{ src: "/images/about/conversation-wide.png", width: 960, height: 576 }}
      wideFrom={601}
      quality={75}
      loading="eager"
      fetchPriority="high"
    />
  );
}

import type { ReactNode } from "react";
import { Plus } from "lucide-react";
import { ArtDirectedImage } from "@/components/imagery/art-directed-image";
import styles from "./help.module.css";

type GuidePhoto = "preparation" | "documents" | "return-request" | "write-request";

// The single column fills the wrap; the desktop guide takes one of 2.35 shares after the gap.
const guideSizes = [
  "(max-width: 355px) calc(100vw - 2rem)",
  "(max-width: 650px) calc(100vw - 2.5rem)",
  "(max-width: 670px) 92vw",
  "calc((min(100vw - 2 * clamp(1.25rem, 4vw, 2.75rem), 73.75rem) - clamp(1.625rem, 7vw, 5.25rem)) / 2.35)",
].join(", ");

export function GuideDisclosure({ heading, photo, children }: {
  heading: string;
  photo: GuidePhoto;
  children: ReactNode;
}) {
  return (
    // The browser owns open and can change it before React hydrates the page.
    <details name="help-guides" suppressHydrationWarning>
      <summary>{heading}<Plus size={18} aria-hidden="true" /></summary>
      <ArtDirectedImage
        alt=""
        className={styles.guideImage}
        sizes={guideSizes}
        phone={{ src: `/images/help/guide-${photo}-phone.webp`, width: 1120, height: 630 }}
        wide={{ src: `/images/help/guide-${photo}-wide.webp`, width: 960, height: 600 }}
        wideFrom={671}
        quality={75}
        loading="lazy"
      />
      {children}
    </details>
  );
}

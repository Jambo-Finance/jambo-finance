import Image from "next/image";

export function LocationMap({ className }: { className?: string }) {
  return (
    <Image
      src="/images/about/west-covina-vicinity.svg"
      width={640}
      height={360}
      alt=""
      aria-hidden="true"
      className={className}
      unoptimized
    />
  );
}

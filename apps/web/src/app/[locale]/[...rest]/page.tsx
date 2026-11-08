import { notFound } from "next/navigation";

export function generateMetadata(): never {
  // Native metadata recovery selects the same not-found convention on hydration.
  notFound();
}

export default function UnmatchedPage() {
  notFound();
}

import { Button } from "@/components/controls/button";
import { Link } from "@/localization/navigation";

export function GetStartedButton({ label }: { label: string }) {
  const registrationActionContent = (
    <>
      <span>{label}</span>
      <svg viewBox="0 0 24 24" className="size-5 shrink-0 fill-none stroke-current" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <path d="M7 17 17 7M7 7h10v10" />
      </svg>
    </>
  );

  return (
    <div className="jambo-finance-get-started-control">
      {process.env.NODE_ENV === "development" ? (
        <Button asChild variant="primary" className="jambo-finance-get-started-button">
          <Link href="/register">{registrationActionContent}</Link>
        </Button>
      ) : (
        <Button
          variant="primary"
          aria-disabled="true"
          data-jambo-finance-pending-destination="registration"
          className="jambo-finance-get-started-button"
        >
          {registrationActionContent}
        </Button>
      )}
    </div>
  );
}

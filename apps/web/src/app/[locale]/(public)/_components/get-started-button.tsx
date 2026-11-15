import { Button } from "@/components/controls/button";
import { LandingEntryLink, LandingRegistrationHelper } from "./landing-entry";

export function GetStartedButton({ registrationHelper, helperClassName }: {
  registrationHelper: string;
  helperClassName?: string;
}) {
  return (
    <>
      <div className="jambo-finance-get-started-control">
        <Button asChild variant="primary" className="jambo-finance-get-started-button">
          <LandingEntryLink>
            <svg viewBox="0 0 24 24" className="size-5 shrink-0 fill-none stroke-current" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
              <path d="M7 17 17 7M7 7h10v10" />
            </svg>
          </LandingEntryLink>
        </Button>
      </div>
      <LandingRegistrationHelper className={helperClassName}>{registrationHelper}</LandingRegistrationHelper>
    </>
  );
}

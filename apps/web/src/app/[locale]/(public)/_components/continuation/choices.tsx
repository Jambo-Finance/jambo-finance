import { Button } from "@/components/controls/button";
import {
  LandingChoiceButton,
  LandingChoiceInteraction,
  type LandingChoicesProps,
} from "./choice-interaction";

// Resolve shared styling on the server; only selection behavior reaches the browser.
export function LandingChoices(props: LandingChoicesProps) {
  return (
    <LandingChoiceInteraction {...props}>
      {props.choices.map((choice) => (
        <Button key={choice.id} asChild variant="secondary" className="jambo-finance-continuation-choice">
          <LandingChoiceButton choiceId={choice.id}>
            {choice.label}
          </LandingChoiceButton>
        </Button>
      ))}
    </LandingChoiceInteraction>
  );
}

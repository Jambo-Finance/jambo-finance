"use client";

import {
  createContext,
  useContext,
  useId,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import type { LandingChoice } from "./continuation-labels";
import { LandingSymbol } from "./symbol";

export type LandingChoicesProps = {
  kind: "protection" | "people";
  groupLabel: string;
  choices: readonly (LandingChoice & { id: string })[];
  rows?: Readonly<Record<string, string>>;
};

const LandingChoiceContext = createContext<{
  selectedId: string;
  descriptionId: string;
  selectChoice: (choiceId: string) => void;
} | null>(null);

export function LandingChoiceInteraction({
  kind,
  groupLabel,
  choices,
  rows,
  children,
}: LandingChoicesProps & { children: ReactNode }) {
  const [selectedId, setSelectedId] = useState(choices[0]?.id);
  const selected = choices.find((choice) => choice.id === selectedId) ?? choices[0];
  const descriptionId = useId();
  if (!selected) return null;

  return (
    <LandingChoiceContext.Provider
      value={{ selectedId: selected.id, descriptionId, selectChoice: setSelectedId }}
    >
      <div className="jambo-finance-continuation-interaction">
        <div className="choice-summary" data-choice={selected.id}>
          <LandingSymbol name={kind === "protection" ? "lock-keyhole" : "hand-heart"} />
          <h3>{selected.title}</h3>
          {selected.visualCopy && <p>{selected.visualCopy}</p>}
          {rows && (
            <ul>
              {Object.entries(rows).map(([id, row]) => (
                <li key={id} data-selected={id === selected.id}>
                  {row}
                </li>
              ))}
            </ul>
          )}
        </div>
        <div
          className="jambo-finance-continuation-choices"
          role="group"
          aria-label={groupLabel}
        >
          {children}
        </div>
        <p
          id={descriptionId}
          className="jambo-finance-continuation-choice-description"
          aria-live="polite"
          aria-atomic="true"
        >
          {selected.detail}
        </p>
      </div>
    </LandingChoiceContext.Provider>
  );
}

export function LandingChoiceButton({
  choiceId,
  ...buttonProps
}: ComponentProps<"button"> & { choiceId: string }) {
  const selection = useContext(LandingChoiceContext);
  if (!selection) {
    throw new Error("A landing choice button requires its selection provider.");
  }

  return (
    <button
      {...buttonProps}
      type="button"
      aria-pressed={choiceId === selection.selectedId}
      aria-controls={selection.descriptionId}
      onClick={() => selection.selectChoice(choiceId)}
    />
  );
}

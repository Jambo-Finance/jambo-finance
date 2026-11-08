"use client";

import { useId, type ComponentProps, type ReactNode } from "react";
import "./form-fields.css";

export type TextFieldProps = Omit<ComponentProps<"input">, "children"> & {
  label: string;
  hint?: string;
  error?: string;
  containerClassName?: string;
  trailingControl?: ReactNode;
};

export function TextField({
  label,
  hint,
  error,
  id,
  className,
  containerClassName,
  trailingControl,
  "aria-describedby": describedBy,
  "aria-invalid": invalid,
  ...inputProps
}: TextFieldProps) {
  const generatedInputId = useId();
  const inputId = id ?? generatedInputId;
  const hintId = `${inputId}-hint`;
  const errorId = `${inputId}-error`;
  const visibleHint = error ? undefined : hint;
  const descriptionIds = [describedBy, visibleHint ? hintId : undefined, error ? errorId : undefined]
    .filter(Boolean)
    .join(" ") || undefined;

  return (
    <div className={["form-field", containerClassName].filter(Boolean).join(" ")}>
      <label className="form-field-label" htmlFor={inputId}>{label}</label>
      <div className="form-field-control" data-invalid={Boolean(error) || invalid === true || invalid === "true"}>
        <input
          {...inputProps}
          id={inputId}
          className={["form-field-input", className].filter(Boolean).join(" ")}
          aria-describedby={descriptionIds}
          aria-invalid={error ? true : invalid}
        />
        {trailingControl ? <span className="form-field-trailing">{trailingControl}</span> : null}
      </div>
      {visibleHint ? <p id={hintId} className="form-field-hint">{visibleHint}</p> : null}
      {error ? <p id={errorId} className="form-field-error">{error}</p> : null}
    </div>
  );
}

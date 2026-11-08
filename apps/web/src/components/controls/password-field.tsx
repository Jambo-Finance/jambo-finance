"use client";

import { useId, useState } from "react";
import { Button } from "./button";
import { TextField, type TextFieldProps } from "./text-field";

export type PasswordFieldProps = Omit<TextFieldProps, "type" | "trailingControl"> & {
  showPasswordLabel: string;
  hidePasswordLabel: string;
  showPasswordText?: string;
  hidePasswordText?: string;
};

export function PasswordField({
  showPasswordLabel,
  hidePasswordLabel,
  showPasswordText = showPasswordLabel,
  hidePasswordText = hidePasswordLabel,
  id,
  disabled,
  autoComplete = "new-password",
  ...inputProps
}: PasswordFieldProps) {
  const generatedInputId = useId();
  const inputId = id ?? generatedInputId;
  const [passwordVisible, setPasswordVisible] = useState(false);
  const visibilityLabel = passwordVisible ? hidePasswordLabel : showPasswordLabel;
  const visibilityText = passwordVisible ? hidePasswordText : showPasswordText;

  return (
    <TextField
      {...inputProps}
      id={inputId}
      type={passwordVisible ? "text" : "password"}
      disabled={disabled}
      autoComplete={autoComplete}
      autoCapitalize="none"
      spellCheck={false}
      trailingControl={
        <Button
          type="button"
          variant="secondary"
          aria-controls={inputId}
          aria-label={visibilityLabel}
          disabled={disabled}
          onClick={() => setPasswordVisible((visible) => !visible)}
        >
          {visibilityText}
        </Button>
      }
    />
  );
}

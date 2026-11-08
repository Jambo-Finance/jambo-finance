"use client";

import { TextField, type TextFieldProps } from "./text-field";

export type VerificationCodeFieldProps = Omit<
  TextFieldProps,
  "type" | "inputMode" | "autoComplete" | "maxLength" | "pattern"
>;

export function VerificationCodeField({ className, ...inputProps }: VerificationCodeFieldProps) {
  return (
    <TextField
      {...inputProps}
      type="text"
      inputMode="numeric"
      autoComplete="one-time-code"
      maxLength={6}
      pattern="[0-9]{6}"
      spellCheck={false}
      className={["form-field-verification-code", className].filter(Boolean).join(" ")}
    />
  );
}

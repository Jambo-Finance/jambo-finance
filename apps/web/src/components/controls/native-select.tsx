"use client";

import type { ComponentProps } from "react";
import "./native-select.css";

export type NativeSelectProps = ComponentProps<"select"> & {
  containerClassName?: string;
};

/** Native selection, validation and keyboard behavior with one shared arrow. */
export function NativeSelect({ className, containerClassName, children, ...props }: NativeSelectProps) {
  const listbox = props.multiple || (props.size !== undefined && props.size > 1);
  return (
    <span
      className={["native-select", containerClassName].filter(Boolean).join(" ")}
      dir={props.dir}
      data-native-select-listbox={listbox || undefined}
    >
      <select {...props} className={["native-select-input", className].filter(Boolean).join(" ")}>
        {children}
      </select>
      {!listbox && <svg
        className="native-select-chevron"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <path d="m4 6 4 4 4-4" />
      </svg>}
    </span>
  );
}

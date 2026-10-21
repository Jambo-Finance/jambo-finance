import type { ComponentProps, ReactElement } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Button as PrimitiveButton } from "@/components/ui/button";
import { mergeTailwindClassNames } from "@/lib/tailwind-class-names";

export const buttonVariants = cva(
  [
    "h-auto min-h-11 min-w-11 gap-1.75 rounded-lg px-3.25 py-2.25",
    "text-sm leading-5 font-bold tracking-[0.02em] whitespace-normal",
    // Focus appears immediately; only interaction feedback is animated.
    "transition-[background-color,border-color,color,box-shadow,transform]",
    "focus-visible:outline-solid focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:ring-0",
    "disabled:border-jambo-finance-button-disabled-border disabled:bg-jambo-finance-button-disabled disabled:text-jambo-finance-button-disabled-foreground disabled:opacity-100",
    "motion-reduce:transition-none motion-reduce:active:not-aria-[haspopup]:translate-y-0",
  ],
  {
    variants: {
      variant: {
        primary: "border-primary",
        secondary:
          "border-jambo-finance-button-secondary-border bg-jambo-finance-button-secondary text-secondary-foreground hover:bg-muted hover:text-secondary-foreground dark:border-jambo-finance-button-secondary-border dark:bg-jambo-finance-button-secondary dark:hover:bg-muted",
      },
      size: {
        default: "",
        icon: "grid size-11 h-11 place-items-center gap-0 px-0 py-0",
      },
    },
    defaultVariants: { variant: "primary", size: "default" },
  },
);

type SharedButtonProps = {
  variant?: NonNullable<
    VariantProps<typeof buttonVariants>["variant"]
  >;
  size?: NonNullable<VariantProps<typeof buttonVariants>["size"]>;
  className?: string;
};

type NativeButtonProps = SharedButtonProps &
  Omit<
    ComponentProps<typeof PrimitiveButton>,
    "asChild" | "variant" | "size" | "className"
  > & { asChild?: false };

type SlottedButtonProps = SharedButtonProps & {
  asChild: true;
  children: ReactElement;
  disabled?: never;
  type?: never;
};

export type ButtonProps =
  | NativeButtonProps
  | SlottedButtonProps;

const primitiveVariants = {
  primary: "default",
  secondary: "outline",
} as const;

export function Button(props: ButtonProps) {
  const {
    variant = "primary",
    size = "default",
    className,
    ...componentProps
  } = props;
  const mergedClassName = mergeTailwindClassNames(
    buttonVariants({ variant, size }),
    className,
  );

  if (componentProps.asChild) {
    // Navigation/ARIA/event props belong on the child. Only styling is shared.
    return (
      <PrimitiveButton
        asChild
        data-jambo-finance-button-appearance={variant}
        variant={primitiveVariants[variant]}
        className={mergedClassName}
      >
        {componentProps.children}
      </PrimitiveButton>
    );
  }

  const { type = "button", ...nativeProps } =
    componentProps;

  return (
    <PrimitiveButton
      {...nativeProps}
      data-jambo-finance-button-appearance={variant}
      type={type}
      variant={primitiveVariants[variant]}
      className={mergedClassName}
    />
  );
}

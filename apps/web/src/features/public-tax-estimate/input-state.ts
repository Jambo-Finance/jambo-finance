export const profileFields = ["filingStatus", "residence", "income", "standardDeduction", "dependents"] as const;
export const amountFields = ["wages", "federalWithholding", "californiaWithholding"] as const;
export const supportedWageRange = { minimum: 60_000, maximum: 100_000 } as const;
export type ProfileField = typeof profileFields[number];
export type AmountField = typeof amountFields[number];
export type EstimateField = ProfileField | AmountField;
export type EstimateInputs = Record<EstimateField, string>;

export const profileOptions = {
  filingStatus: ["single", "joint", "other", "unsure"],
  residence: ["california", "other", "unsure"],
  income: ["oneW2", "other", "unsure"],
  standardDeduction: ["yes", "no", "unsure"],
  dependents: ["yes", "no", "unsure"],
} as const satisfies Record<ProfileField, readonly string[]>;

export type InputReview = {
  kind: "incomplete" | "invalid" | "unsupported" | "unavailable";
  issues: Partial<Record<EstimateField, "required" | "amount">>;
};

export function createEstimateInputs(): EstimateInputs {
  return {
    filingStatus: "", residence: "", income: "", standardDeduction: "", dependents: "",
    wages: "", federalWithholding: "", californiaWithholding: "",
  };
}

export type DollarInput =
  | { kind: "missing" | "invalid" | "fractional" }
  | { kind: "whole"; value: bigint };

/** Parse input exactly; this does not calculate tax or round cents. */
export function parseDollarInput(value: string): DollarInput {
  const trimmed = value.trim();
  if (!trimmed) return { kind: "missing" };
  if (trimmed.length > 24 || !/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(trimmed)) {
    return { kind: "invalid" };
  }
  const [dollars, cents = ""] = trimmed.replaceAll(",", "").split(".");
  if (!/^0*$/.test(cents)) return { kind: "fractional" };
  return { kind: "whole", value: BigInt(dollars) };
}

export function isDollarInput(value: string): boolean {
  return parseDollarInput(value).kind === "whole";
}

export function isOutsideEstimateProposal(inputs: EstimateInputs): boolean {
  return profileFields.some(field => inputs[field] === "unsure")
    || inputs.filingStatus === "joint" || inputs.filingStatus === "other"
    || inputs.residence === "other"
    || inputs.income === "other"
    || inputs.standardDeduction === "no"
    || inputs.dependents === "yes";
}

export function canCollectEstimateAmounts(inputs: EstimateInputs): boolean {
  return profileFields.every(field => (profileOptions[field] as readonly string[]).includes(inputs[field]))
    && !isOutsideEstimateProposal(inputs);
}

/** A changed profile clears amounts rather than silently reusing them. */
export function changeEstimateProfile(inputs: EstimateInputs, field: ProfileField, value: string): EstimateInputs {
  return {
    ...inputs, [field]: value,
    wages: "", federalWithholding: "", californiaWithholding: "",
  };
}

/** This preview deliberately has no calculated or approved-result state. */
export function reviewEstimateInputs(inputs: EstimateInputs): InputReview {
  if (isOutsideEstimateProposal(inputs)) return { kind: "unsupported", issues: {} };

  const issues: InputReview["issues"] = {};
  for (const field of profileFields) {
    if (!(profileOptions[field] as readonly string[]).includes(inputs[field])) issues[field] = "required";
  }
  if (Object.keys(issues).length) return { kind: "incomplete", issues };

  for (const field of amountFields) {
    if (!inputs[field].trim()) issues[field] = "required";
    else if (!isDollarInput(inputs[field])) issues[field] = "amount";
  }
  const errors = Object.values(issues);
  if (errors.includes("amount")) return { kind: "invalid", issues };
  if (errors.length) return { kind: "incomplete", issues };
  const wages = parseDollarInput(inputs.wages);
  if (wages.kind !== "whole" || wages.value < BigInt(supportedWageRange.minimum) || wages.value > BigInt(supportedWageRange.maximum)) {
    return { kind: "unsupported", issues: {} };
  }
  return { kind: "unavailable", issues: {} };
}

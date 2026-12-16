import { amountFields, parseDollarInput, supportedWageRange, type AmountField, type EstimateInputs } from "./input-state.ts";

export type CheckedTaxTables = {
  ruleYear: number;
  federalTableRows: readonly { lowInclusive: number; highExclusive: number; singleTax: number }[];
  californiaTableRows: readonly { lowInclusive: number; highInclusive: number; singleTaxBeforeCredit: number }[];
};

// Tax Practice's checked 2026 ordinary Single rules. See the canonical Guide's
// 2026-estimate-rule-examples-and-texas-rehearsal section before changing these.
const federalStandardDeduction = 16_100;
const californiaStandardDeduction = 5_900;
const californiaPersonalCredit = 158;

// These facts come from controlled fictional cases. The five visitor questions
// do not establish them, so the visitor panel must not call this calculation.
export const requiredScopeFacts = [
  "singleAtYearEnd", "under65", "notBlind", "notClaimableByAnotherTaxpayer",
  "noDependents", "noOtherQualifyingHouseholdPerson", "fullYearUsTaxResident",
  "fullYearCaliforniaResident", "noRegisteredDomesticPartnership", "noOtherStateObligation",
  "oneOrdinaryW2IsAllIncome", "matchingFederalAndCaliforniaWages", "noCaliforniaAdjustments",
  "qualifyingHealthCoverageEveryMonth", "noMarketplaceReconciliation",
  "noSpecialW2BenefitsOrCodes", "notStatutoryEmployee", "noDependentCareOrAdoptionBenefits",
  "noRetirementOrHsaActivity", "noEducationBenefits", "noTips", "noOvertime",
  "noVehicleLoanInterest", "noQualifyingCashCharity", "noCarryovers",
  "noOtherDeductions", "noOtherCredits", "noAdditionalTaxes", "noExtraPayments",
] as const;

type ScopeFact = typeof requiredScopeFacts[number];
export type PrivateEstimateInput = {
  taxYear: number;
  state: string;
  scopeFacts: Partial<Record<ScopeFact, "confirmed" | "outside" | "unknown">>;
  amounts: Pick<EstimateInputs, AmountField>;
};

type AgencyBalance = {
  kind: "refund" | "amount-due" | "zero";
  amount: string;
  tax: string;
  withholding: string;
};

export type PrivateEstimateResult =
  | { kind: "incomplete" | "invalid" | "unsupported" | "unavailable" }
  | {
    kind: "calculated";
    taxYear: 2026;
    basis: "income-tax-balance-before-additions-and-fees";
    federal: AgencyBalance;
    california: AgencyBalance;
  };

function agencyBalance(withholding: bigint, tax: bigint): AgencyBalance {
  const difference = withholding - tax;
  return {
    kind: difference > BigInt(0) ? "refund" : difference < BigInt(0) ? "amount-due" : "zero",
    amount: (difference < BigInt(0) ? -difference : difference).toString(),
    tax: tax.toString(),
    withholding: withholding.toString(),
  };
}

/** Private comparison against checked rows; never interpolates a missing row. */
export function calculatePrivateEstimate(input: PrivateEstimateInput, tables: CheckedTaxTables): PrivateEstimateResult {
  if (input.taxYear !== 2026 || input.state !== "CA") return { kind: "unsupported" };
  if (tables.ruleYear !== input.taxYear) return { kind: "unavailable" };
  if (requiredScopeFacts.some(fact => input.scopeFacts[fact] === "outside")) return { kind: "unsupported" };
  if (requiredScopeFacts.some(fact => input.scopeFacts[fact] !== "confirmed")) return { kind: "incomplete" };

  const amounts = amountFields.map(field => parseDollarInput(input.amounts[field]));
  if (amounts.some(value => value.kind === "missing")) return { kind: "incomplete" };
  if (amounts.some(value => value.kind === "invalid")) return { kind: "invalid" };
  if (amounts.some(value => value.kind === "fractional")) return { kind: "unsupported" };
  const [wages, federalWithholding, californiaWithholding] = amounts;
  if (wages.kind !== "whole" || federalWithholding.kind !== "whole" || californiaWithholding.kind !== "whole") {
    return { kind: "invalid" };
  }
  if (wages.value < BigInt(supportedWageRange.minimum) || wages.value > BigInt(supportedWageRange.maximum)) {
    return { kind: "unsupported" };
  }

  // Only bounded wages become Number. Withholding and subtraction remain exact
  // integers, including inputs larger than JavaScript's safe integer range.
  const federalTaxableIncome = Number(wages.value) - federalStandardDeduction;
  const californiaTaxableIncome = Number(wages.value) - californiaStandardDeduction;
  const federalRows = tables.federalTableRows.filter(row =>
    federalTaxableIncome >= row.lowInclusive && federalTaxableIncome < row.highExclusive);
  const californiaRows = tables.californiaTableRows.filter(row =>
    californiaTaxableIncome >= row.lowInclusive && californiaTaxableIncome <= row.highInclusive);
  if (federalRows.length !== 1 || californiaRows.length !== 1) return { kind: "unavailable" };

  const federalTax = BigInt(federalRows[0].singleTax);
  const californiaTableTax = BigInt(californiaRows[0].singleTaxBeforeCredit);
  const californiaCredit = BigInt(californiaPersonalCredit);
  const californiaTax = californiaTableTax > californiaCredit ? californiaTableTax - californiaCredit : BigInt(0);
  return {
    kind: "calculated", taxYear: 2026,
    basis: "income-tax-balance-before-additions-and-fees",
    federal: agencyBalance(federalWithholding.value, federalTax),
    california: agencyBalance(californiaWithholding.value, californiaTax),
  };
}

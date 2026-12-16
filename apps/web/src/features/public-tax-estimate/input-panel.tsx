"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/controls/button";
import { NativeSelect } from "@/components/controls/native-select";
import { TextField } from "@/components/controls/text-field";
import {
  amountFields, canCollectEstimateAmounts, changeEstimateProfile, createEstimateInputs,
  profileFields, profileOptions, reviewEstimateInputs,
  type EstimateField,
} from "./input-state";
import type { PublicTaxEstimateMessages } from "./messages";
import styles from "./estimate.module.css";

export function EstimateInputPanel({ messages }: { messages: PublicTaxEstimateMessages }) {
  const [inputs, setInputs] = useState(createEstimateInputs);
  const [reviewed, setReviewed] = useState(false);
  const [reviewCount, setReviewCount] = useState(0);
  const firstField = useRef<HTMLSelectElement>(null);
  const statusHeading = useRef<HTMLHeadingElement>(null);
  const review = reviewEstimateInputs(inputs);
  const showAmounts = canCollectEstimateAmounts(inputs);
  const fieldLabel = (field: EstimateField) => field in messages.profile
    ? messages.profile[field as keyof typeof messages.profile].label
    : messages.amounts[field as keyof typeof messages.amounts];

  useEffect(() => {
    if (reviewCount > 0) statusHeading.current?.focus();
  }, [reviewCount]);

  function clearInputs() {
    setInputs(createEstimateInputs());
    setReviewed(false);
    setReviewCount(0);
    firstField.current?.focus();
  }

  return (
    <section className={styles.inputPanel + " public-glass-surface"} aria-labelledby="estimate-inputs-heading">
      <h2 id="estimate-inputs-heading">{messages.inputsHeading}</h2>
      <p className={styles.secondary}>{messages.profileHint}</p>
      <fieldset className={styles.fields}>
        <legend className="sr-only">{messages.profileLegend}</legend>
        {profileFields.map((field, index) => {
          const id = "estimate-" + field;
          const error = reviewed && review.issues[field] ? messages.errors.required : undefined;
          const hint = !error && field === "income" ? messages.incomeHint : undefined;
          const options: Record<string, string> = messages.profile[field].options;
          return (
            <div className="form-field" key={field}>
              <label className="form-field-label" htmlFor={id}>{messages.profile[field].label}</label>
              <NativeSelect
                ref={index === 0 ? firstField : undefined}
                id={id}
                value={inputs[field]}
                autoComplete="off"
                required
                className={styles.select}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? id + "-error" : hint ? id + "-hint" : undefined}
                onChange={event => setInputs(current => changeEstimateProfile(current, field, event.target.value))}
              >
                <option value="">{messages.chooseAnswer}</option>
                {profileOptions[field].map(value => (
                  <option value={value} key={value}>
                    {options[value]}
                  </option>
                ))}
              </NativeSelect>
              {hint ? <p id={id + "-hint"} className="form-field-hint">{hint}</p> : null}
              {error ? <p id={id + "-error"} className="form-field-error">{error}</p> : null}
            </div>
          );
        })}
      </fieldset>

      {showAmounts ? (
        <fieldset className={styles.fields}>
          <legend className={styles.amountLegend}>{messages.amountsHeading}</legend>
          <p className={styles.amountHint}>{messages.currencyHint}</p>
          {amountFields.map(field => (
            <TextField
              key={field}
              id={"estimate-" + field}
              label={messages.amounts[field]}
              hint={[messages.amountHints[field], field === "wages" ? messages.wageRangeHint : undefined].filter(Boolean).join(" ")}
              type="text"
              inputMode="decimal"
              autoComplete="off"
              required
              spellCheck={false}
              maxLength={24}
              value={inputs[field]}
              error={reviewed && review.issues[field] ? messages.errors[review.issues[field]] : undefined}
              onChange={event => setInputs(current => ({ ...current, [field]: event.target.value }))}
            />
          ))}
        </fieldset>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" onClick={() => { setReviewed(true); setReviewCount(count => count + 1); }}>
          {messages.actions.review}
        </Button>
        <Button type="button" variant="secondary" onClick={clearInputs}>{messages.actions.clear}</Button>
      </div>
      <p className={styles.secondary}>{messages.privacy}</p>
      <noscript><p>{messages.noScript}</p></noscript>

      {reviewed ? (
        <section className={styles.status} aria-labelledby="estimate-status-heading">
          <h2 id="estimate-status-heading" ref={statusHeading} tabIndex={-1} aria-describedby="estimate-status-description">
            {messages.states[review.kind].heading}
          </h2>
          <p id="estimate-status-description">{messages.states[review.kind].description}</p>
          {Object.keys(review.issues).length ? (
            <ul>
              {Object.entries(review.issues).map(([field, reason]) => (
                <li key={field}>
                  <a href={"#estimate-" + field}>
                    {fieldLabel(field as EstimateField)}: {messages.errors[reason!]}
                  </a>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
    </section>
  );
}

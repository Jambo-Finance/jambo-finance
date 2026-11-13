"use client";

import { Search, X } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/controls/button";
import { TextField } from "@/components/controls/text-field";
import type { Locale } from "@/localization/routing";
import type { HelpMessages } from "./messages";
import styles from "./help.module.css";

type Question = {
  question: string;
  answer: string;
  terms: string;
};

type FaqSearchProps = {
  locale: Locale;
  labels: HelpMessages["Questions"]["search"];
  contactLabel: string;
  featured: readonly Question[];
  additional: readonly Question[];
};

function normalize(value: string, locale: Locale) {
  return value.normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLocaleLowerCase(locale)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function findQuestions(questions: readonly Question[], words: readonly string[], locale: Locale) {
  const titles: Question[] = [];
  const related: Question[] = [];
  for (const entry of questions) {
    const title = normalize(entry.question, locale);
    if (words.every(word => title.includes(word))) {
      titles.push(entry);
    } else {
      const content = normalize([entry.question, entry.answer, entry.terms].join(" "), locale);
      if (words.every(word => content.includes(word))) related.push(entry);
    }
  }
  return [...titles, ...related];
}

export function FaqSearch({ locale, labels, contactLabel, featured, additional }: FaqSearchProps) {
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const normalized = normalize(query, locale);
  const matches = normalized
    ? findQuestions([...featured, ...additional], normalized.split(" "), locale)
    : featured;
  const count = matches.length;
  const empty = count === 0;
  let status = "";
  if (normalized) {
    if (empty) status = labels.noResults;
    else if (count === 1) status = labels.oneResult;
    else status = labels.manyResults.replace("{count}", new Intl.NumberFormat(locale).format(count));
  }

  return (
    <>
      <div role="search" aria-label={labels.label} className={styles.faqSearch}>
        <Search size={18} aria-hidden="true" className={styles.searchIcon} />
        <TextField
          ref={input}
          label={labels.label}
          placeholder={labels.label}
          type="search"
          value={query}
          onChange={event => setQuery(event.currentTarget.value)}
          maxLength={96}
          autoComplete="off"
          spellCheck={false}
          containerClassName="[&_.form-field-label]:sr-only"
          className={styles.searchInput}
          trailingControl={query ? (
            <Button
              variant="secondary"
              size="icon"
              aria-label={labels.clear}
              onClick={() => {
                setQuery("");
                input.current?.focus();
              }}
            >
              <X size={18} aria-hidden="true" />
            </Button>
          ) : undefined}
        />
      </div>
      <p role="status" className={empty ? "sr-only" : styles.searchStatus}>{status}</p>
      {empty ? (
        <div className={styles.noQuestions}>
          <p>{labels.noResultsHelp}</p>
          <a className={styles.textLink} href="#help-contact">{contactLabel}</a>
        </div>
      ) : (
        <dl className={styles.questions}>
          {matches.map(({ question, answer }) => (
            <div key={question}>
              <dt>{question}</dt>
              <dd>{answer}</dd>
            </div>
          ))}
        </dl>
      )}
    </>
  );
}

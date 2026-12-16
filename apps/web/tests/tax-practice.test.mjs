/** Tax Practice's shared offline checks and fictional fixtures.
 * These selected 2026 rows are partial evidence, not a production calculator.
 * Importing exports performs no tests, file writes, provider or database work.
 * Dated source and comparison limits: docs/JAMBO_MVP_LIVING_GUIDE.md.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

// Preserve original property names and dated provenance for existing consumers.
// Historical source paths and contract text describe inspected inputs only.
export const estimateExamples2026 = freeze({
  "checkedOn": "2026-12-06",
  "corrections": [
    {
      "correctedOn": "2026-12-10",
      "jurisdiction": "federal",
      "lowInclusive": 51150,
      "highExclusive": 51200,
      "previousSingleTax": 0,
      "singleTax": 5971,
      "basis": "Public Website's retained officialTableComparison, not a ProWeb result",
      "sourceUrl": "https://www.irs.gov/pub/irs-prior/p1040--2026.pdf",
      "sourceSha256": "c2d2ddd8a3f7a6b4cf7d77b468ff69931e3ef134d855335580e61095b78fe0e9"
    }
  ],
  "status": "private-expected-results-not-public-approval",
  "currency": "USD",
  "ruleYear": 2026,
  "publicWageBandProposed": [
    60000,
    100000
  ],
  "inputs": "Whole-dollar full-year values only; not year-to-date paystub totals",
  "assumptions": "Single, under65, not blind/dependent, no dependents; ordinary one-W2 only; full-year US tax resident; no other income/deductions/credits/payments/additional taxes. CA full-year resident, no RDP/adjustments, Box16=Box1, all-year qualifying non-Marketplace health coverage. See docs/JAMBO_MVP_LIVING_GUIDE.md for exclusions.",
  "sourceRowsArePartial": true,
  "productionTableNotSupplied": true,
  "federalTableRows": [
    {
      "lowInclusive": 13800,
      "highExclusive": 13850,
      "singleTax": 1411
    },
    {
      "lowInclusive": 13850,
      "highExclusive": 13900,
      "singleTax": 1417
    },
    {
      "lowInclusive": 13900,
      "highExclusive": 13950,
      "singleTax": 1423
    },
    {
      "lowInclusive": 13950,
      "highExclusive": 14000,
      "singleTax": 1429
    },
    {
      "lowInclusive": 14000,
      "highExclusive": 14050,
      "singleTax": 1435
    },
    {
      "lowInclusive": 14050,
      "highExclusive": 14100,
      "singleTax": 1441
    },
    {
      "lowInclusive": 14100,
      "highExclusive": 14150,
      "singleTax": 1447
    },
    {
      "lowInclusive": 14150,
      "highExclusive": 14200,
      "singleTax": 1453
    },
    {
      "lowInclusive": 14200,
      "highExclusive": 14250,
      "singleTax": 1459
    },
    {
      "lowInclusive": 14250,
      "highExclusive": 14300,
      "singleTax": 1465
    },
    {
      "lowInclusive": 14300,
      "highExclusive": 14350,
      "singleTax": 1471
    },
    {
      "lowInclusive": 14350,
      "highExclusive": 14400,
      "singleTax": 1477
    },
    {
      "lowInclusive": 14400,
      "highExclusive": 14450,
      "singleTax": 1483
    },
    {
      "lowInclusive": 14450,
      "highExclusive": 14500,
      "singleTax": 1489
    },
    {
      "lowInclusive": 14500,
      "highExclusive": 14550,
      "singleTax": 1495
    },
    {
      "lowInclusive": 14550,
      "highExclusive": 14600,
      "singleTax": 1501
    },
    {
      "lowInclusive": 14600,
      "highExclusive": 14650,
      "singleTax": 1507
    },
    {
      "lowInclusive": 14650,
      "highExclusive": 14700,
      "singleTax": 1513
    },
    {
      "lowInclusive": 43050,
      "highExclusive": 43100,
      "singleTax": 4921
    },
    {
      "lowInclusive": 43100,
      "highExclusive": 43150,
      "singleTax": 4927
    },
    {
      "lowInclusive": 43150,
      "highExclusive": 43200,
      "singleTax": 4933
    },
    {
      "lowInclusive": 43200,
      "highExclusive": 43250,
      "singleTax": 4939
    },
    {
      "lowInclusive": 43250,
      "highExclusive": 43300,
      "singleTax": 4945
    },
    {
      "lowInclusive": 43300,
      "highExclusive": 43350,
      "singleTax": 4951
    },
    {
      "lowInclusive": 43350,
      "highExclusive": 43400,
      "singleTax": 4957
    },
    {
      "lowInclusive": 43400,
      "highExclusive": 43450,
      "singleTax": 4963
    },
    {
      "lowInclusive": 43450,
      "highExclusive": 43500,
      "singleTax": 4969
    },
    {
      "lowInclusive": 43500,
      "highExclusive": 43550,
      "singleTax": 4975
    },
    {
      "lowInclusive": 43550,
      "highExclusive": 43600,
      "singleTax": 4981
    },
    {
      "lowInclusive": 43600,
      "highExclusive": 43650,
      "singleTax": 4987
    },
    {
      "lowInclusive": 43650,
      "highExclusive": 43700,
      "singleTax": 4993
    },
    {
      "lowInclusive": 43700,
      "highExclusive": 43750,
      "singleTax": 4999
    },
    {
      "lowInclusive": 43750,
      "highExclusive": 43800,
      "singleTax": 5005
    },
    {
      "lowInclusive": 43800,
      "highExclusive": 43850,
      "singleTax": 5011
    },
    {
      "lowInclusive": 43850,
      "highExclusive": 43900,
      "singleTax": 5017
    },
    {
      "lowInclusive": 43900,
      "highExclusive": 43950,
      "singleTax": 5023
    },
    {
      "lowInclusive": 43950,
      "highExclusive": 44000,
      "singleTax": 5029
    },
    {
      "lowInclusive": 44000,
      "highExclusive": 44050,
      "singleTax": 5035
    },
    {
      "lowInclusive": 44050,
      "highExclusive": 44100,
      "singleTax": 5041
    },
    {
      "lowInclusive": 44100,
      "highExclusive": 44150,
      "singleTax": 5047
    },
    {
      "lowInclusive": 44150,
      "highExclusive": 44200,
      "singleTax": 5053
    },
    {
      "lowInclusive": 44200,
      "highExclusive": 44250,
      "singleTax": 5059
    },
    {
      "lowInclusive": 44250,
      "highExclusive": 44300,
      "singleTax": 5065
    },
    {
      "lowInclusive": 44300,
      "highExclusive": 44350,
      "singleTax": 5071
    },
    {
      "lowInclusive": 44350,
      "highExclusive": 44400,
      "singleTax": 5077
    },
    {
      "lowInclusive": 44400,
      "highExclusive": 44450,
      "singleTax": 5083
    },
    {
      "lowInclusive": 44450,
      "highExclusive": 44500,
      "singleTax": 5089
    },
    {
      "lowInclusive": 44500,
      "highExclusive": 44550,
      "singleTax": 5095
    },
    {
      "lowInclusive": 44550,
      "highExclusive": 44600,
      "singleTax": 5101
    },
    {
      "lowInclusive": 44600,
      "highExclusive": 44650,
      "singleTax": 5107
    },
    {
      "lowInclusive": 44650,
      "highExclusive": 44700,
      "singleTax": 5113
    },
    {
      "lowInclusive": 44700,
      "highExclusive": 44750,
      "singleTax": 5119
    },
    {
      "lowInclusive": 49800,
      "highExclusive": 49850,
      "singleTax": 5731
    },
    {
      "lowInclusive": 49850,
      "highExclusive": 49900,
      "singleTax": 5737
    },
    {
      "lowInclusive": 49900,
      "highExclusive": 49950,
      "singleTax": 5743
    },
    {
      "lowInclusive": 49950,
      "highExclusive": 50000,
      "singleTax": 5749
    },
    {
      "lowInclusive": 50000,
      "highExclusive": 50050,
      "singleTax": 5755
    },
    {
      "lowInclusive": 50050,
      "highExclusive": 50100,
      "singleTax": 5761
    },
    {
      "lowInclusive": 50100,
      "highExclusive": 50150,
      "singleTax": 5767
    },
    {
      "lowInclusive": 50150,
      "highExclusive": 50200,
      "singleTax": 5773
    },
    {
      "lowInclusive": 50200,
      "highExclusive": 50250,
      "singleTax": 5779
    },
    {
      "lowInclusive": 50250,
      "highExclusive": 50300,
      "singleTax": 5785
    },
    {
      "lowInclusive": 50300,
      "highExclusive": 50350,
      "singleTax": 5791
    },
    {
      "lowInclusive": 50350,
      "highExclusive": 50400,
      "singleTax": 5797
    },
    {
      "lowInclusive": 50400,
      "highExclusive": 50450,
      "singleTax": 5806
    },
    {
      "lowInclusive": 50450,
      "highExclusive": 50500,
      "singleTax": 5817
    },
    {
      "lowInclusive": 50500,
      "highExclusive": 50550,
      "singleTax": 5828
    },
    {
      "lowInclusive": 50550,
      "highExclusive": 50600,
      "singleTax": 5839
    },
    {
      "lowInclusive": 50600,
      "highExclusive": 50650,
      "singleTax": 5850
    },
    {
      "lowInclusive": 50650,
      "highExclusive": 50700,
      "singleTax": 5861
    },
    {
      "lowInclusive": 50700,
      "highExclusive": 50750,
      "singleTax": 5872
    },
    {
      "lowInclusive": 50750,
      "highExclusive": 50800,
      "singleTax": 5883
    },
    {
      "lowInclusive": 50800,
      "highExclusive": 50850,
      "singleTax": 5894
    },
    {
      "lowInclusive": 50850,
      "highExclusive": 50900,
      "singleTax": 5905
    },
    {
      "lowInclusive": 50900,
      "highExclusive": 50950,
      "singleTax": 5916
    },
    {
      "lowInclusive": 50950,
      "highExclusive": 51000,
      "singleTax": 5927
    },
    {
      "lowInclusive": 51000,
      "highExclusive": 51050,
      "singleTax": 5938
    },
    {
      "lowInclusive": 51050,
      "highExclusive": 51100,
      "singleTax": 5949
    },
    {
      "lowInclusive": 51100,
      "highExclusive": 51150,
      "singleTax": 5960
    },
    {
      "lowInclusive": 51150,
      "highExclusive": 51200,
      "singleTax": 5971
    },
    {
      "lowInclusive": 83100,
      "highExclusive": 83150,
      "singleTax": 13000
    },
    {
      "lowInclusive": 83150,
      "highExclusive": 83200,
      "singleTax": 13011
    },
    {
      "lowInclusive": 83200,
      "highExclusive": 83250,
      "singleTax": 13022
    },
    {
      "lowInclusive": 83250,
      "highExclusive": 83300,
      "singleTax": 13033
    },
    {
      "lowInclusive": 83300,
      "highExclusive": 83350,
      "singleTax": 13044
    },
    {
      "lowInclusive": 83350,
      "highExclusive": 83400,
      "singleTax": 13055
    },
    {
      "lowInclusive": 83400,
      "highExclusive": 83450,
      "singleTax": 13066
    },
    {
      "lowInclusive": 83450,
      "highExclusive": 83500,
      "singleTax": 13077
    },
    {
      "lowInclusive": 83500,
      "highExclusive": 83550,
      "singleTax": 13088
    },
    {
      "lowInclusive": 83550,
      "highExclusive": 83600,
      "singleTax": 13099
    },
    {
      "lowInclusive": 83600,
      "highExclusive": 83650,
      "singleTax": 13110
    },
    {
      "lowInclusive": 83650,
      "highExclusive": 83700,
      "singleTax": 13121
    },
    {
      "lowInclusive": 83700,
      "highExclusive": 83750,
      "singleTax": 13132
    },
    {
      "lowInclusive": 83750,
      "highExclusive": 83800,
      "singleTax": 13143
    },
    {
      "lowInclusive": 83800,
      "highExclusive": 83850,
      "singleTax": 13154
    },
    {
      "lowInclusive": 83850,
      "highExclusive": 83900,
      "singleTax": 13165
    },
    {
      "lowInclusive": 83900,
      "highExclusive": 83950,
      "singleTax": 13176
    },
    {
      "lowInclusive": 83950,
      "highExclusive": 84000,
      "singleTax": 13187
    },
    {
      "lowInclusive": 84000,
      "highExclusive": 84050,
      "singleTax": 13198
    },
    {
      "lowInclusive": 84050,
      "highExclusive": 84100,
      "singleTax": 13209
    },
    {
      "lowInclusive": 84100,
      "highExclusive": 84150,
      "singleTax": 13220
    },
    {
      "lowInclusive": 84150,
      "highExclusive": 84200,
      "singleTax": 13231
    },
    {
      "lowInclusive": 84200,
      "highExclusive": 84250,
      "singleTax": 13242
    },
    {
      "lowInclusive": 84250,
      "highExclusive": 84300,
      "singleTax": 13253
    },
    {
      "lowInclusive": 84300,
      "highExclusive": 84350,
      "singleTax": 13264
    },
    {
      "lowInclusive": 84350,
      "highExclusive": 84400,
      "singleTax": 13275
    },
    {
      "lowInclusive": 84400,
      "highExclusive": 84450,
      "singleTax": 13286
    },
    {
      "lowInclusive": 84450,
      "highExclusive": 84500,
      "singleTax": 13297
    },
    {
      "lowInclusive": 84500,
      "highExclusive": 84550,
      "singleTax": 13308
    },
    {
      "lowInclusive": 84550,
      "highExclusive": 84600,
      "singleTax": 13319
    },
    {
      "lowInclusive": 84600,
      "highExclusive": 84650,
      "singleTax": 13330
    },
    {
      "lowInclusive": 84650,
      "highExclusive": 84700,
      "singleTax": 13341
    },
    {
      "lowInclusive": 84700,
      "highExclusive": 84750,
      "singleTax": 13352
    },
    {
      "lowInclusive": 84750,
      "highExclusive": 84800,
      "singleTax": 13363
    },
    {
      "lowInclusive": 84800,
      "highExclusive": 84850,
      "singleTax": 13374
    },
    {
      "lowInclusive": 84850,
      "highExclusive": 84900,
      "singleTax": 13385
    }
  ],
  "californiaTableRows": [
    {
      "lowInclusive": 54051,
      "highInclusive": 54150,
      "singleTaxBeforeCredit": 1731
    },
    {
      "lowInclusive": 54151,
      "highInclusive": 54250,
      "singleTaxBeforeCredit": 1737
    },
    {
      "lowInclusive": 54251,
      "highInclusive": 54350,
      "singleTaxBeforeCredit": 1743
    },
    {
      "lowInclusive": 54351,
      "highInclusive": 54450,
      "singleTaxBeforeCredit": 1749
    },
    {
      "lowInclusive": 54451,
      "highInclusive": 54550,
      "singleTaxBeforeCredit": 1755
    },
    {
      "lowInclusive": 54551,
      "highInclusive": 54650,
      "singleTaxBeforeCredit": 1761
    },
    {
      "lowInclusive": 54651,
      "highInclusive": 54750,
      "singleTaxBeforeCredit": 1767
    },
    {
      "lowInclusive": 54751,
      "highInclusive": 54850,
      "singleTaxBeforeCredit": 1773
    },
    {
      "lowInclusive": 54851,
      "highInclusive": 54950,
      "singleTaxBeforeCredit": 1779
    },
    {
      "lowInclusive": 54951,
      "highInclusive": 55050,
      "singleTaxBeforeCredit": 1785
    },
    {
      "lowInclusive": 55051,
      "highInclusive": 55150,
      "singleTaxBeforeCredit": 1791
    },
    {
      "lowInclusive": 55151,
      "highInclusive": 55250,
      "singleTaxBeforeCredit": 1797
    },
    {
      "lowInclusive": 55251,
      "highInclusive": 55350,
      "singleTaxBeforeCredit": 1803
    },
    {
      "lowInclusive": 55351,
      "highInclusive": 55450,
      "singleTaxBeforeCredit": 1809
    },
    {
      "lowInclusive": 55451,
      "highInclusive": 55550,
      "singleTaxBeforeCredit": 1815
    },
    {
      "lowInclusive": 55551,
      "highInclusive": 55650,
      "singleTaxBeforeCredit": 1821
    },
    {
      "lowInclusive": 55651,
      "highInclusive": 55750,
      "singleTaxBeforeCredit": 1827
    },
    {
      "lowInclusive": 55751,
      "highInclusive": 55850,
      "singleTaxBeforeCredit": 1833
    },
    {
      "lowInclusive": 55851,
      "highInclusive": 55950,
      "singleTaxBeforeCredit": 1839
    },
    {
      "lowInclusive": 55951,
      "highInclusive": 56050,
      "singleTaxBeforeCredit": 1845
    },
    {
      "lowInclusive": 56051,
      "highInclusive": 56150,
      "singleTaxBeforeCredit": 1851
    },
    {
      "lowInclusive": 56151,
      "highInclusive": 56250,
      "singleTaxBeforeCredit": 1857
    },
    {
      "lowInclusive": 56251,
      "highInclusive": 56350,
      "singleTaxBeforeCredit": 1863
    },
    {
      "lowInclusive": 56351,
      "highInclusive": 56450,
      "singleTaxBeforeCredit": 1869
    },
    {
      "lowInclusive": 56451,
      "highInclusive": 56550,
      "singleTaxBeforeCredit": 1875
    },
    {
      "lowInclusive": 56551,
      "highInclusive": 56650,
      "singleTaxBeforeCredit": 1881
    },
    {
      "lowInclusive": 56651,
      "highInclusive": 56750,
      "singleTaxBeforeCredit": 1887
    },
    {
      "lowInclusive": 56751,
      "highInclusive": 56850,
      "singleTaxBeforeCredit": 1893
    },
    {
      "lowInclusive": 56851,
      "highInclusive": 56950,
      "singleTaxBeforeCredit": 1899
    },
    {
      "lowInclusive": 56951,
      "highInclusive": 57050,
      "singleTaxBeforeCredit": 1905
    },
    {
      "lowInclusive": 57051,
      "highInclusive": 57150,
      "singleTaxBeforeCredit": 1911
    },
    {
      "lowInclusive": 57151,
      "highInclusive": 57250,
      "singleTaxBeforeCredit": 1917
    },
    {
      "lowInclusive": 57251,
      "highInclusive": 57350,
      "singleTaxBeforeCredit": 1923
    },
    {
      "lowInclusive": 57351,
      "highInclusive": 57450,
      "singleTaxBeforeCredit": 1929
    },
    {
      "lowInclusive": 57451,
      "highInclusive": 57550,
      "singleTaxBeforeCredit": 1935
    },
    {
      "lowInclusive": 57551,
      "highInclusive": 57650,
      "singleTaxBeforeCredit": 1941
    },
    {
      "lowInclusive": 57651,
      "highInclusive": 57750,
      "singleTaxBeforeCredit": 1947
    },
    {
      "lowInclusive": 57751,
      "highInclusive": 57850,
      "singleTaxBeforeCredit": 1953
    },
    {
      "lowInclusive": 57851,
      "highInclusive": 57950,
      "singleTaxBeforeCredit": 1959
    },
    {
      "lowInclusive": 57951,
      "highInclusive": 58050,
      "singleTaxBeforeCredit": 1965
    },
    {
      "lowInclusive": 58051,
      "highInclusive": 58150,
      "singleTaxBeforeCredit": 1971
    },
    {
      "lowInclusive": 58151,
      "highInclusive": 58250,
      "singleTaxBeforeCredit": 1977
    },
    {
      "lowInclusive": 58251,
      "highInclusive": 58350,
      "singleTaxBeforeCredit": 1983
    },
    {
      "lowInclusive": 58351,
      "highInclusive": 58450,
      "singleTaxBeforeCredit": 1989
    },
    {
      "lowInclusive": 58451,
      "highInclusive": 58550,
      "singleTaxBeforeCredit": 1995
    },
    {
      "lowInclusive": 58551,
      "highInclusive": 58650,
      "singleTaxBeforeCredit": 2001
    },
    {
      "lowInclusive": 58651,
      "highInclusive": 58750,
      "singleTaxBeforeCredit": 2007
    },
    {
      "lowInclusive": 58751,
      "highInclusive": 58850,
      "singleTaxBeforeCredit": 2013
    },
    {
      "lowInclusive": 58851,
      "highInclusive": 58950,
      "singleTaxBeforeCredit": 2019
    },
    {
      "lowInclusive": 58951,
      "highInclusive": 59050,
      "singleTaxBeforeCredit": 2025
    },
    {
      "lowInclusive": 59051,
      "highInclusive": 59150,
      "singleTaxBeforeCredit": 2031
    },
    {
      "lowInclusive": 59151,
      "highInclusive": 59250,
      "singleTaxBeforeCredit": 2037
    },
    {
      "lowInclusive": 59251,
      "highInclusive": 59350,
      "singleTaxBeforeCredit": 2043
    },
    {
      "lowInclusive": 59351,
      "highInclusive": 59450,
      "singleTaxBeforeCredit": 2049
    },
    {
      "lowInclusive": 59451,
      "highInclusive": 59550,
      "singleTaxBeforeCredit": 2055
    },
    {
      "lowInclusive": 59551,
      "highInclusive": 59650,
      "singleTaxBeforeCredit": 2063
    },
    {
      "lowInclusive": 59651,
      "highInclusive": 59750,
      "singleTaxBeforeCredit": 2071
    },
    {
      "lowInclusive": 59751,
      "highInclusive": 59850,
      "singleTaxBeforeCredit": 2079
    },
    {
      "lowInclusive": 59851,
      "highInclusive": 59950,
      "singleTaxBeforeCredit": 2087
    },
    {
      "lowInclusive": 59951,
      "highInclusive": 60050,
      "singleTaxBeforeCredit": 2095
    },
    {
      "lowInclusive": 60051,
      "highInclusive": 60150,
      "singleTaxBeforeCredit": 2103
    },
    {
      "lowInclusive": 60151,
      "highInclusive": 60250,
      "singleTaxBeforeCredit": 2111
    },
    {
      "lowInclusive": 60251,
      "highInclusive": 60350,
      "singleTaxBeforeCredit": 2119
    },
    {
      "lowInclusive": 60351,
      "highInclusive": 60450,
      "singleTaxBeforeCredit": 2127
    },
    {
      "lowInclusive": 60451,
      "highInclusive": 60550,
      "singleTaxBeforeCredit": 2135
    },
    {
      "lowInclusive": 60551,
      "highInclusive": 60650,
      "singleTaxBeforeCredit": 2143
    },
    {
      "lowInclusive": 60651,
      "highInclusive": 60750,
      "singleTaxBeforeCredit": 2151
    },
    {
      "lowInclusive": 60751,
      "highInclusive": 60850,
      "singleTaxBeforeCredit": 2159
    },
    {
      "lowInclusive": 60851,
      "highInclusive": 60950,
      "singleTaxBeforeCredit": 2167
    },
    {
      "lowInclusive": 60951,
      "highInclusive": 61050,
      "singleTaxBeforeCredit": 2175
    },
    {
      "lowInclusive": 61051,
      "highInclusive": 61150,
      "singleTaxBeforeCredit": 2183
    },
    {
      "lowInclusive": 61151,
      "highInclusive": 61250,
      "singleTaxBeforeCredit": 2191
    },
    {
      "lowInclusive": 61251,
      "highInclusive": 61350,
      "singleTaxBeforeCredit": 2199
    },
    {
      "lowInclusive": 61351,
      "highInclusive": 61450,
      "singleTaxBeforeCredit": 2207
    },
    {
      "lowInclusive": 61451,
      "highInclusive": 61550,
      "singleTaxBeforeCredit": 2215
    },
    {
      "lowInclusive": 61551,
      "highInclusive": 61650,
      "singleTaxBeforeCredit": 2223
    },
    {
      "lowInclusive": 61651,
      "highInclusive": 61750,
      "singleTaxBeforeCredit": 2231
    },
    {
      "lowInclusive": 61751,
      "highInclusive": 61850,
      "singleTaxBeforeCredit": 2239
    },
    {
      "lowInclusive": 61851,
      "highInclusive": 61950,
      "singleTaxBeforeCredit": 2247
    },
    {
      "lowInclusive": 61951,
      "highInclusive": 62050,
      "singleTaxBeforeCredit": 2255
    },
    {
      "lowInclusive": 62051,
      "highInclusive": 62150,
      "singleTaxBeforeCredit": 2263
    },
    {
      "lowInclusive": 62151,
      "highInclusive": 62250,
      "singleTaxBeforeCredit": 2271
    },
    {
      "lowInclusive": 62251,
      "highInclusive": 62350,
      "singleTaxBeforeCredit": 2279
    },
    {
      "lowInclusive": 62351,
      "highInclusive": 62450,
      "singleTaxBeforeCredit": 2287
    },
    {
      "lowInclusive": 62451,
      "highInclusive": 62550,
      "singleTaxBeforeCredit": 2295
    },
    {
      "lowInclusive": 62551,
      "highInclusive": 62650,
      "singleTaxBeforeCredit": 2303
    },
    {
      "lowInclusive": 62651,
      "highInclusive": 62750,
      "singleTaxBeforeCredit": 2311
    },
    {
      "lowInclusive": 62751,
      "highInclusive": 62850,
      "singleTaxBeforeCredit": 2319
    },
    {
      "lowInclusive": 62851,
      "highInclusive": 62950,
      "singleTaxBeforeCredit": 2327
    },
    {
      "lowInclusive": 62951,
      "highInclusive": 63050,
      "singleTaxBeforeCredit": 2335
    },
    {
      "lowInclusive": 63051,
      "highInclusive": 63150,
      "singleTaxBeforeCredit": 2343
    },
    {
      "lowInclusive": 63151,
      "highInclusive": 63250,
      "singleTaxBeforeCredit": 2351
    },
    {
      "lowInclusive": 92851,
      "highInclusive": 92950,
      "singleTaxBeforeCredit": 4957
    },
    {
      "lowInclusive": 92951,
      "highInclusive": 93050,
      "singleTaxBeforeCredit": 4967
    },
    {
      "lowInclusive": 93051,
      "highInclusive": 93150,
      "singleTaxBeforeCredit": 4976
    },
    {
      "lowInclusive": 93151,
      "highInclusive": 93250,
      "singleTaxBeforeCredit": 4985
    },
    {
      "lowInclusive": 93251,
      "highInclusive": 93350,
      "singleTaxBeforeCredit": 4994
    },
    {
      "lowInclusive": 93351,
      "highInclusive": 93450,
      "singleTaxBeforeCredit": 5004
    },
    {
      "lowInclusive": 93451,
      "highInclusive": 93550,
      "singleTaxBeforeCredit": 5013
    },
    {
      "lowInclusive": 93551,
      "highInclusive": 93650,
      "singleTaxBeforeCredit": 5022
    },
    {
      "lowInclusive": 93651,
      "highInclusive": 93750,
      "singleTaxBeforeCredit": 5032
    },
    {
      "lowInclusive": 93751,
      "highInclusive": 93850,
      "singleTaxBeforeCredit": 5041
    },
    {
      "lowInclusive": 93851,
      "highInclusive": 93950,
      "singleTaxBeforeCredit": 5050
    },
    {
      "lowInclusive": 93951,
      "highInclusive": 94050,
      "singleTaxBeforeCredit": 5060
    },
    {
      "lowInclusive": 94051,
      "highInclusive": 94150,
      "singleTaxBeforeCredit": 5069
    },
    {
      "lowInclusive": 94151,
      "highInclusive": 94250,
      "singleTaxBeforeCredit": 5078
    },
    {
      "lowInclusive": 94251,
      "highInclusive": 94350,
      "singleTaxBeforeCredit": 5087
    },
    {
      "lowInclusive": 94351,
      "highInclusive": 94450,
      "singleTaxBeforeCredit": 5097
    },
    {
      "lowInclusive": 94451,
      "highInclusive": 94550,
      "singleTaxBeforeCredit": 5106
    },
    {
      "lowInclusive": 94551,
      "highInclusive": 94650,
      "singleTaxBeforeCredit": 5115
    },
    {
      "lowInclusive": 94651,
      "highInclusive": 94750,
      "singleTaxBeforeCredit": 5125
    },
    {
      "lowInclusive": 94751,
      "highInclusive": 94850,
      "singleTaxBeforeCredit": 5134
    },
    {
      "lowInclusive": 94851,
      "highInclusive": 94950,
      "singleTaxBeforeCredit": 5143
    },
    {
      "lowInclusive": 94951,
      "highInclusive": 95050,
      "singleTaxBeforeCredit": 5153
    },
    {
      "lowInclusive": 95051,
      "highInclusive": 95150,
      "singleTaxBeforeCredit": 5162
    },
    {
      "lowInclusive": 95151,
      "highInclusive": 95250,
      "singleTaxBeforeCredit": 5171
    },
    {
      "lowInclusive": 95251,
      "highInclusive": 95350,
      "singleTaxBeforeCredit": 5180
    },
    {
      "lowInclusive": 95351,
      "highInclusive": 95450,
      "singleTaxBeforeCredit": 5190
    }
  ],
  "federalTaxBoundaries": [
    {
      "wages": 30000,
      "taxableIncome": 13900,
      "tax": 1423
    },
    {
      "wages": 60000,
      "taxableIncome": 43900,
      "tax": 5023
    },
    {
      "wages": 60049,
      "taxableIncome": 43949,
      "tax": 5023
    },
    {
      "wages": 60050,
      "taxableIncome": 43950,
      "tax": 5029
    },
    {
      "wages": 66499,
      "taxableIncome": 50399,
      "tax": 5797
    },
    {
      "wages": 66500,
      "taxableIncome": 50400,
      "tax": 5806
    },
    {
      "wages": 66549,
      "taxableIncome": 50449,
      "tax": 5806
    },
    {
      "wages": 66550,
      "taxableIncome": 50450,
      "tax": 5817
    },
    {
      "wages": 100000,
      "taxableIncome": 83900,
      "tax": 13176
    }
  ],
  "californiaTaxBoundaries": [
    {
      "wages": 60000,
      "taxableIncome": 54100,
      "tableTax": 1731,
      "personalCredit": 158,
      "tax": 1573
    },
    {
      "wages": 60050,
      "taxableIncome": 54150,
      "tableTax": 1731,
      "personalCredit": 158,
      "tax": 1573
    },
    {
      "wages": 60051,
      "taxableIncome": 54151,
      "tableTax": 1737,
      "personalCredit": 158,
      "tax": 1579
    },
    {
      "wages": 100000,
      "taxableIncome": 94100,
      "tableTax": 5069,
      "personalCredit": 158,
      "tax": 4911
    }
  ],
  "fixtures": [
    {
      "id": "ca-refund",
      "taxYear": 2026,
      "wages": 60000,
      "state": "CA",
      "federal": {
        "kind": "refund",
        "amount": 1000,
        "tax": 5023,
        "withholding": 6023,
        "basis": "income-tax balance before penalties, interest, offsets and preparation fees"
      },
      "stateResult": {
        "kind": "refund",
        "amount": 1000,
        "tax": 1573,
        "withholding": 2573,
        "basis": "income-tax balance before penalties, interest, offsets and preparation fees"
      }
    },
    {
      "id": "ca-due",
      "taxYear": 2026,
      "wages": 60000,
      "state": "CA",
      "federal": {
        "kind": "amount-due",
        "amount": 1000,
        "tax": 5023,
        "withholding": 4023,
        "basis": "income-tax balance before penalties, interest, offsets and preparation fees"
      },
      "stateResult": {
        "kind": "amount-due",
        "amount": 1000,
        "tax": 1573,
        "withholding": 573,
        "basis": "income-tax balance before penalties, interest, offsets and preparation fees"
      }
    },
    {
      "id": "ca-zero",
      "taxYear": 2026,
      "wages": 60000,
      "state": "CA",
      "federal": {
        "kind": "zero",
        "amount": 0,
        "tax": 5023,
        "withholding": 5023,
        "basis": "income-tax balance before penalties, interest, offsets and preparation fees"
      },
      "stateResult": {
        "kind": "zero",
        "amount": 0,
        "tax": 1573,
        "withholding": 1573,
        "basis": "income-tax balance before penalties, interest, offsets and preparation fees"
      }
    },
    {
      "id": "ca-mixed-federal-refund",
      "taxYear": 2026,
      "wages": 60000,
      "state": "CA",
      "federal": {
        "kind": "refund",
        "amount": 1000,
        "tax": 5023,
        "withholding": 6023,
        "basis": "income-tax balance before penalties, interest, offsets and preparation fees"
      },
      "stateResult": {
        "kind": "amount-due",
        "amount": 1000,
        "tax": 1573,
        "withholding": 573,
        "basis": "income-tax balance before penalties, interest, offsets and preparation fees"
      }
    },
    {
      "id": "ca-mixed-state-refund",
      "taxYear": 2026,
      "wages": 60000,
      "state": "CA",
      "federal": {
        "kind": "amount-due",
        "amount": 1000,
        "tax": 5023,
        "withholding": 4023,
        "basis": "income-tax balance before penalties, interest, offsets and preparation fees"
      },
      "stateResult": {
        "kind": "refund",
        "amount": 1000,
        "tax": 1573,
        "withholding": 2573,
        "basis": "income-tax balance before penalties, interest, offsets and preparation fees"
      }
    },
    {
      "id": "ca-explicit-zero-withholding",
      "taxYear": 2026,
      "wages": 60000,
      "state": "CA",
      "federal": {
        "kind": "amount-due",
        "amount": 5023,
        "tax": 5023,
        "withholding": 0,
        "basis": "income-tax balance before penalties, interest, offsets and preparation fees"
      },
      "stateResult": {
        "kind": "amount-due",
        "amount": 1573,
        "tax": 1573,
        "withholding": 0,
        "basis": "income-tax balance before penalties, interest, offsets and preparation fees"
      }
    },
    {
      "id": "tx-refund",
      "taxYear": 2026,
      "wages": 60000,
      "state": "TX",
      "federal": {
        "kind": "refund",
        "amount": 1000,
        "tax": 5023,
        "withholding": 6023,
        "basis": "income-tax balance before penalties, interest, offsets and preparation fees"
      },
      "stateResult": null,
      "stateDisposition": "no-Texas-individual-income-tax-return-for-this-profile"
    },
    {
      "id": "tx-due",
      "taxYear": 2026,
      "wages": 60000,
      "state": "TX",
      "federal": {
        "kind": "amount-due",
        "amount": 1000,
        "tax": 5023,
        "withholding": 4023,
        "basis": "income-tax balance before penalties, interest, offsets and preparation fees"
      },
      "stateResult": null,
      "stateDisposition": "no-Texas-individual-income-tax-return-for-this-profile"
    },
    {
      "id": "tx-zero",
      "taxYear": 2026,
      "wages": 60000,
      "state": "TX",
      "federal": {
        "kind": "zero",
        "amount": 0,
        "tax": 5023,
        "withholding": 5023,
        "basis": "income-tax balance before penalties, interest, offsets and preparation fees"
      },
      "stateResult": null,
      "stateDisposition": "no-Texas-individual-income-tax-return-for-this-profile"
    },
    {
      "id": "tx-private-rehearsal",
      "taxYear": 2026,
      "wages": 30000,
      "state": "TX",
      "publicBandEligible": false,
      "federal": {
        "kind": "refund",
        "amount": 227,
        "tax": 1423,
        "withholding": 1650,
        "basis": "income-tax balance before penalties, interest, offsets and preparation fees"
      },
      "stateResult": null,
      "box10": {
        "kind": "blank"
      },
      "sourceFactsAreFictional": true
    }
  ],
  "requiredNoResultTests": [
    "missing or unreadable amount",
    "unconfirmed eligibility",
    "unsupported state/year/profile",
    "wages outside band",
    "fractional dollar input until rounding approved",
    "CA Box16 differs from Box1",
    "extra income/benefits/deductions/credits/payments",
    "CA coverage gap or Marketplace",
    "conflicting source versions"
  ],
  "softwareComparison": "NOT RUN; no TaxSlayer test-office access or authoritative exports",
  "preparedReturnAuthority": "Professional software and separately authorized preparer/ERO",
  "preparationFee": null
});

export const reviewedReturnInputs2026 = freeze({
  "preparedOn": "2026-12-07",
  "status": "Concrete proposed fixture values aligned to the supplied private reviewed-return contract; not canonical/live provider output.",
  "consumer": "Journey return service, Case filing history, Staff and Signing",
  "currency": "USD",
  "amountUnit": "integer cents; nonnegative magnitude with explicit kind",
  "noLiveEligibilityChange": true,
  "doNotExecuteAsProviderCalls": true,
  "actualAccountsOrCaseIds": "Resolve logical actor/case references through the owning isolated fixture. Never take actor identity/permission from these labels.",
  "figuresProvenance": "Existing December6 official-table expected examples. Not ProWeb-calculated, transmitted or accepted.",
  "externalIdentifiersRule": "Keep provider ReturnID and each submissionID/SID separate and null until actual evidence. Internal practice references are not external IDs.",
  "artifacts": [
    {
      "logicalReference": "practice:tx:1040:v1",
      "version": 1,
      "jurisdiction": "federal",
      "expectedContent": "Complete fictional prepared return for this jurisdiction, with applicable schedules and a visible practice-only label; a W-2 or numeric summary is insufficient.",
      "actualArtifactId": null,
      "actualVersionId": null,
      "sha256": null,
      "bytesStatus": "required-not-created-by-this-packet",
      "safetyStatus": "must-be-established-by-owning-fixture",
      "approvalStatus": "not-approved",
      "providerGenerated": false
    },
    {
      "logicalReference": "practice:ca:1040:v1",
      "version": 1,
      "jurisdiction": "federal",
      "expectedContent": "Complete fictional prepared return for this jurisdiction, with applicable schedules and a visible practice-only label; a W-2 or numeric summary is insufficient.",
      "actualArtifactId": null,
      "actualVersionId": null,
      "sha256": null,
      "bytesStatus": "required-not-created-by-this-packet",
      "safetyStatus": "must-be-established-by-owning-fixture",
      "approvalStatus": "not-approved",
      "providerGenerated": false
    },
    {
      "logicalReference": "practice:ca:540:v1",
      "version": 1,
      "jurisdiction": "CA",
      "expectedContent": "Complete fictional prepared return for this jurisdiction, with applicable schedules and a visible practice-only label; a W-2 or numeric summary is insufficient.",
      "actualArtifactId": null,
      "actualVersionId": null,
      "sha256": null,
      "bytesStatus": "required-not-created-by-this-packet",
      "safetyStatus": "must-be-established-by-owning-fixture",
      "approvalStatus": "not-approved",
      "providerGenerated": false
    },
    {
      "logicalReference": "practice:ca:540:v2",
      "version": 2,
      "jurisdiction": "CA",
      "expectedContent": "Complete fictional prepared return for this jurisdiction, with applicable schedules and a visible practice-only label; a W-2 or numeric summary is insufficient.",
      "actualArtifactId": null,
      "actualVersionId": null,
      "sha256": null,
      "bytesStatus": "required-not-created-by-this-packet",
      "safetyStatus": "must-be-established-by-owning-fixture",
      "approvalStatus": "not-approved",
      "providerGenerated": false
    }
  ],
  "actorResponsibilities": {
    "assigned-preparer": "Current assigned practice preparer may record figures; no release authority implied.",
    "assigned-authorized-reviewer": "Current explicit return-review authority approves the exact revision; self-review allowed only within the existing owner-selected practice policy.",
    "primary-taxpayer": "The case primary taxpayer performs their own practice review/signing; account access is not identity/signing proof.",
    "owner-release-user": "Explicitly authorized owner release actor records the first simulated filing-monitoring/release step; a role label is not a grant.",
    "authorized-reconciler": "Current jurisdiction-reconciliation authority records later simulated outcomes and safe evidence."
  },
  "orderedSimulatedEvents": [
    {
      "eventReference": "practice:tx:release:1",
      "mode": "practice",
      "source": "SIMULATED",
      "caseReference": "practice:texas-clean-2026",
      "jurisdiction": "federal",
      "returnRevisionReference": "practice:tx:return:v1",
      "filedArtifactReference": "practice:tx:1040:v1",
      "attemptReference": "practice:tx:federal:attempt:1",
      "attemptNumber": 1,
      "previousAttemptReference": null,
      "operationRequestReference": "practice:tx:release:1:request",
      "normalizedStatus": "SUBMITTED",
      "actorReference": "owner-release-user",
      "actualProviderReturnId": null,
      "actualProviderSubmissionId": null,
      "actualProviderRawStatus": null,
      "actualProviderRejectionCode": null,
      "simulatedEvidenceReference": "practice:tx:release:1:evidence",
      "occurredAt": "Use the simulated operation time; no event has actually occurred.",
      "recordedAt": "Server records when the authorized operation is actually saved."
    },
    {
      "eventReference": "practice:tx:accept:1",
      "mode": "practice",
      "source": "SIMULATED",
      "caseReference": "practice:texas-clean-2026",
      "jurisdiction": "federal",
      "returnRevisionReference": "practice:tx:return:v1",
      "filedArtifactReference": "practice:tx:1040:v1",
      "attemptReference": "practice:tx:federal:attempt:1",
      "attemptNumber": 1,
      "previousAttemptReference": null,
      "operationRequestReference": "practice:tx:accept:1:request",
      "normalizedStatus": "ACCEPTED",
      "actorReference": "authorized-reconciler",
      "actualProviderReturnId": null,
      "actualProviderSubmissionId": null,
      "actualProviderRawStatus": null,
      "actualProviderRejectionCode": null,
      "simulatedEvidenceReference": "practice:tx:accept:1:evidence",
      "occurredAt": "Use the simulated operation time; no event has actually occurred.",
      "recordedAt": "Server records when the authorized operation is actually saved."
    },
    {
      "eventReference": "practice:ca:fed-release:1",
      "mode": "practice",
      "source": "SIMULATED",
      "caseReference": "practice:federal-ca-correction-2026",
      "jurisdiction": "federal",
      "returnRevisionReference": "practice:ca:return:v1",
      "filedArtifactReference": "practice:ca:1040:v1",
      "attemptReference": "practice:ca:federal:attempt:1",
      "attemptNumber": 1,
      "previousAttemptReference": null,
      "operationRequestReference": "practice:ca:fed-release:1:request",
      "normalizedStatus": "SUBMITTED",
      "actorReference": "owner-release-user",
      "actualProviderReturnId": null,
      "actualProviderSubmissionId": null,
      "actualProviderRawStatus": null,
      "actualProviderRejectionCode": null,
      "simulatedEvidenceReference": "practice:ca:fed-release:1:evidence",
      "occurredAt": "Use the simulated operation time; no event has actually occurred.",
      "recordedAt": "Server records when the authorized operation is actually saved."
    },
    {
      "eventReference": "practice:ca:state-release:1",
      "mode": "practice",
      "source": "SIMULATED",
      "caseReference": "practice:federal-ca-correction-2026",
      "jurisdiction": "CA",
      "returnRevisionReference": "practice:ca:return:v1",
      "filedArtifactReference": "practice:ca:540:v1",
      "attemptReference": "practice:ca:state:attempt:1",
      "attemptNumber": 1,
      "previousAttemptReference": null,
      "operationRequestReference": "practice:ca:state-release:1:request",
      "normalizedStatus": "SUBMITTED",
      "actorReference": "owner-release-user",
      "actualProviderReturnId": null,
      "actualProviderSubmissionId": null,
      "actualProviderRawStatus": null,
      "actualProviderRejectionCode": null,
      "simulatedEvidenceReference": "practice:ca:state-release:1:evidence",
      "occurredAt": "Use the simulated operation time; no event has actually occurred.",
      "recordedAt": "Server records when the authorized operation is actually saved."
    },
    {
      "eventReference": "practice:ca:fed-accept:1",
      "mode": "practice",
      "source": "SIMULATED",
      "caseReference": "practice:federal-ca-correction-2026",
      "jurisdiction": "federal",
      "returnRevisionReference": "practice:ca:return:v1",
      "filedArtifactReference": "practice:ca:1040:v1",
      "attemptReference": "practice:ca:federal:attempt:1",
      "attemptNumber": 1,
      "previousAttemptReference": null,
      "operationRequestReference": "practice:ca:fed-accept:1:request",
      "normalizedStatus": "ACCEPTED",
      "actorReference": "authorized-reconciler",
      "actualProviderReturnId": null,
      "actualProviderSubmissionId": null,
      "actualProviderRawStatus": null,
      "actualProviderRejectionCode": null,
      "simulatedEvidenceReference": "practice:ca:fed-accept:1:evidence",
      "occurredAt": "Use the simulated operation time; no event has actually occurred.",
      "recordedAt": "Server records when the authorized operation is actually saved."
    },
    {
      "eventReference": "practice:ca:state-reject:1",
      "mode": "practice",
      "source": "SIMULATED",
      "caseReference": "practice:federal-ca-correction-2026",
      "jurisdiction": "CA",
      "returnRevisionReference": "practice:ca:return:v1",
      "filedArtifactReference": "practice:ca:540:v1",
      "attemptReference": "practice:ca:state:attempt:1",
      "attemptNumber": 1,
      "previousAttemptReference": null,
      "operationRequestReference": "practice:ca:state-reject:1:request",
      "normalizedStatus": "REJECTED_RETRYABLE",
      "actorReference": "authorized-reconciler",
      "actualProviderReturnId": null,
      "actualProviderSubmissionId": null,
      "actualProviderRawStatus": null,
      "actualProviderRejectionCode": null,
      "simulatedEvidenceReference": "practice:ca:state-reject:1:evidence",
      "occurredAt": "Use the simulated operation time; no event has actually occurred.",
      "recordedAt": "Server records when the authorized operation is actually saved.",
      "demoRejectCode": "PRACTICE_STATE_SOURCE_REVIEW",
      "demoRejectMessage": "Practice only: compare the state withholding with the replacement source; do not file this demonstration."
    },
    {
      "eventReference": "practice:ca:state-release:2",
      "mode": "practice",
      "source": "SIMULATED",
      "caseReference": "practice:federal-ca-correction-2026",
      "jurisdiction": "CA",
      "returnRevisionReference": "practice:ca:return:v3",
      "filedArtifactReference": "practice:ca:540:v2",
      "attemptReference": "practice:ca:state:attempt:2",
      "attemptNumber": 2,
      "previousAttemptReference": "practice:ca:state:attempt:1",
      "operationRequestReference": "practice:ca:state-release:2:request",
      "normalizedStatus": "SUBMITTED",
      "actorReference": "owner-release-user",
      "actualProviderReturnId": null,
      "actualProviderSubmissionId": null,
      "actualProviderRawStatus": null,
      "actualProviderRejectionCode": null,
      "simulatedEvidenceReference": "practice:ca:state-release:2:evidence",
      "occurredAt": "Use the simulated operation time; no event has actually occurred.",
      "recordedAt": "Server records when the authorized operation is actually saved."
    },
    {
      "eventReference": "practice:ca:state-accept:2",
      "mode": "practice",
      "source": "SIMULATED",
      "caseReference": "practice:federal-ca-correction-2026",
      "jurisdiction": "CA",
      "returnRevisionReference": "practice:ca:return:v3",
      "filedArtifactReference": "practice:ca:540:v2",
      "attemptReference": "practice:ca:state:attempt:2",
      "attemptNumber": 2,
      "previousAttemptReference": "practice:ca:state:attempt:1",
      "operationRequestReference": "practice:ca:state-accept:2:request",
      "normalizedStatus": "ACCEPTED",
      "actorReference": "authorized-reconciler",
      "actualProviderReturnId": null,
      "actualProviderSubmissionId": null,
      "actualProviderRawStatus": null,
      "actualProviderRejectionCode": null,
      "simulatedEvidenceReference": "practice:ca:state-accept:2:evidence",
      "occurredAt": "Use the simulated operation time; no event has actually occurred.",
      "recordedAt": "Server records when the authorized operation is actually saved."
    }
  ],
  "preconditions": [
    "Bind the intended separate synthetic cases; do not use reset/deleted historical demo IDs.",
    "Materialize complete fictional return artifacts through the owning fixture; populate actual file/version/hash only from exact checked bytes. This packet does not supply a completed return PDF.",
    "Staff records the exact source-bound numbers; reviewer approves the exact current revision; repeated approval with the same request returns the existing published summary.",
    "Client reviews the complete approved package; each required signer completes separately scoped demo identity/authorization against exact form/return/artifact versions.",
    "Unknown required tax result or missing/mismatched artifact/form blocks current signing/release. Unknown figures may remain visible as unknown in an approved exact-copy review.",
    "A changed artifact/source or corrected return revision requires new review and demo authorization; do not use live correction thresholds to retain a practice approval.",
    "The authorized owner release user records the first practice release; no ordinary preparer gains authority by entering figures."
  ],
  "retryRules": [
    "Lost-response replay of the same save/approval/authorization/outcome request returns the same operation; it is not a second attempt.",
    "A genuine state resubmission creates state attempt2 linked to state attempt1 and the corrected state artifact.",
    "Federal acceptance stays on its original federal attempt/artifact; do not resubmit or relabel it as the corrected state package.",
    "Late evidence targets its original attempt; contradictory/stale evidence creates an owned reconciliation exception instead of overwriting newer status.",
    "Validation failure remains unsent. Submitted with no acknowledgment remains pending/unknown, never accepted by timeout."
  ],
  "feeRules": [
    "Default fee is not agreed and null, not zero/free or an approved price.",
    "Keep any later approved fee and its agreement revision separate; no refund netting, bank-product inference, collection or payment-complete claim."
  ],
  "rejectionTask": {
    "assigneeReference": "authorized-reconciler",
    "resolutionOwnerReference": "assigned-preparer",
    "deadline": "Explicit practice-only due time set by the fixture; not an invented IRS/FTB statutory deadline.",
    "state": "open after simulated state rejection; resolved only with reviewed correction and evidenced simulated retry result.",
    "customerNotice": "Practice-only case notice without tax figures; keep delivery separate from recording.",
    "practiceDueAfterMinutes": 60,
    "practiceDeadlineOnly": true
  },
  "providerComparisonStillNeeded": [
    "Authorized2026office and form/role support",
    "Same factual cases calculated in ProWeb; compare tax/withholding/results and any penalties rather than forcing a match",
    "Exact ReturnDetails/FeeSummary fields, full return copy, authorization evidence, ReturnID and separate jurisdiction SID/acknowledgment access",
    "No live eAPI, OCR, EFIN, signing method or filing entitlement inferred"
  ],
  "checksReused": "76 December6 arithmetic checks are unchanged and limited to the original expected-example packet. No return-service or signing acceptance is claimed.",
  "contractAlignedInputs": [
    {
      "scenarioId": "practice:tx:return:v1",
      "mode": "practice",
      "caseReference": "practice:texas-clean-2026",
      "taxYear": 2026,
      "expectedServerRequiredStateCodes": [],
      "recordValues": {
        "returnCopy": null,
        "form8879": null,
        "results": [
          {
            "jurisdiction": "federal",
            "outcome": "refund",
            "amountCents": 22700
          }
        ],
        "agreedPreparationFeeCents": null
      },
      "sourceSubmissionReference": "practice:tx:submission:v1",
      "reviewPackageReference": "practice:tx:package:v1",
      "returnRevisionExpected": 1,
      "previousReturnRevisionReference": null,
      "artifactReferences": [
        "practice:tx:1040:v1"
      ],
      "taxFactsAndExpectedBalances": [
        {
          "jurisdiction": "federal",
          "taxableIncomeCents": 1390000,
          "incomeTaxCents": 142300,
          "withholdingCents": 165000,
          "result": {
            "kind": "refund",
            "amountCents": 22700,
            "currency": "USD"
          },
          "basis": "income-tax balance before penalties, interest, offsets and preparation fees",
          "additionalTaxesOrPenaltiesStatus": "not-in-this-fictional-profile",
          "refundPaymentEvidence": null,
          "taxPaymentEvidence": null
        }
      ],
      "providerProvenance": {
        "kind": "synthetic-expected-figures",
        "sourceExamples": "expected-examples.json",
        "provider": "not-connected",
        "providerOfficeId": null,
        "providerReturnId": null,
        "providerSubmissionId": null,
        "softwareComparison": "not-run"
      },
      "feeMeaning": "null is not agreed/unknown; not0 or a free-service quote",
      "recordValuesAvailability": "Valid draft values only after the caller supplies the real admitted envelope/sourceSubmissionId. Null returnCopy prevents submit-review/approve until a complete admitted PDF is selected.",
      "signingExpectation": "Approved viewing may contain unknown tax results with an exact return copy; any required unknown figure or missing/mismatched Form8879 holds signing. This prerequisite is not identity/signing/ERO release authority.",
      "jurisdictionDetermination": {
        "state": "TX",
        "stateReturnRequired": false,
        "reason": "Selected fictional Texas-only wage profile; no other-state obligation.",
        "stateRows": []
      }
    },
    {
      "scenarioId": "practice:ca:return:v1",
      "mode": "practice",
      "caseReference": "practice:federal-ca-correction-2026",
      "taxYear": 2026,
      "expectedServerRequiredStateCodes": [
        "CA"
      ],
      "recordValues": {
        "returnCopy": null,
        "form8879": null,
        "results": [
          {
            "jurisdiction": "federal",
            "outcome": "refund",
            "amountCents": 100000
          },
          {
            "jurisdiction": "state",
            "outcome": "due",
            "amountCents": 100000,
            "stateCode": "CA"
          }
        ],
        "agreedPreparationFeeCents": null
      },
      "sourceSubmissionReference": "practice:ca:submission:v1",
      "reviewPackageReference": "practice:ca:package:v1",
      "returnRevisionExpected": 1,
      "previousReturnRevisionReference": null,
      "artifactReferences": [
        "practice:ca:1040:v1",
        "practice:ca:540:v1"
      ],
      "taxFactsAndExpectedBalances": [
        {
          "jurisdiction": "federal",
          "taxableIncomeCents": 4390000,
          "incomeTaxCents": 502300,
          "withholdingCents": 602300,
          "result": {
            "kind": "refund",
            "amountCents": 100000,
            "currency": "USD"
          },
          "basis": "income-tax balance before penalties, interest, offsets and preparation fees",
          "additionalTaxesOrPenaltiesStatus": "not-in-this-fictional-profile",
          "refundPaymentEvidence": null,
          "taxPaymentEvidence": null
        },
        {
          "jurisdiction": "CA",
          "taxableIncomeCents": 5410000,
          "incomeTaxCents": 157300,
          "withholdingCents": 57300,
          "result": {
            "kind": "amount-due",
            "amountCents": 100000,
            "currency": "USD"
          },
          "basis": "income-tax balance before penalties, interest, offsets and preparation fees",
          "additionalTaxesOrPenaltiesStatus": "not-in-this-fictional-profile",
          "refundPaymentEvidence": null,
          "taxPaymentEvidence": null,
          "personalCreditCents": 15800,
          "tableTaxBeforeCreditCents": 173100
        }
      ],
      "providerProvenance": {
        "kind": "synthetic-expected-figures",
        "sourceExamples": "expected-examples.json",
        "provider": "not-connected",
        "providerOfficeId": null,
        "providerReturnId": null,
        "providerSubmissionId": null,
        "softwareComparison": "not-run"
      },
      "feeMeaning": "null is not agreed/unknown; not0 or a free-service quote",
      "recordValuesAvailability": "Valid draft values only after the caller supplies the real admitted envelope/sourceSubmissionId. Null returnCopy prevents submit-review/approve until a complete admitted PDF is selected.",
      "signingExpectation": "Approved viewing may contain unknown tax results with an exact return copy; any required unknown figure or missing/mismatched Form8879 holds signing. This prerequisite is not identity/signing/ERO release authority.",
      "jurisdictionDetermination": {
        "state": "CA",
        "stateReturnRequired": true,
        "federalLink": "practice:ca:1040:v1"
      }
    },
    {
      "scenarioId": "practice:ca:return:v2",
      "mode": "practice",
      "caseReference": "practice:federal-ca-correction-2026",
      "taxYear": 2026,
      "expectedServerRequiredStateCodes": [
        "CA"
      ],
      "recordValues": {
        "returnCopy": null,
        "form8879": null,
        "results": [
          {
            "jurisdiction": "federal",
            "outcome": "refund",
            "amountCents": 100000
          },
          {
            "jurisdiction": "state",
            "outcome": "unknown",
            "amountCents": null,
            "stateCode": "CA"
          }
        ],
        "agreedPreparationFeeCents": null
      },
      "sourceSubmissionReference": "practice:ca:submission:v2",
      "reviewPackageReference": "practice:ca:package:v2",
      "returnRevisionExpected": 2,
      "previousReturnRevisionReference": "practice:ca:return:v1",
      "artifactReferences": [
        "practice:ca:1040:v1",
        "practice:ca:540:v2"
      ],
      "taxFactsAndExpectedBalances": [
        {
          "jurisdiction": "federal",
          "taxableIncomeCents": 4390000,
          "incomeTaxCents": 502300,
          "withholdingCents": 602300,
          "result": {
            "kind": "refund",
            "amountCents": 100000,
            "currency": "USD"
          },
          "basis": "income-tax balance before penalties, interest, offsets and preparation fees",
          "additionalTaxesOrPenaltiesStatus": "not-in-this-fictional-profile",
          "refundPaymentEvidence": null,
          "taxPaymentEvidence": null
        },
        {
          "jurisdiction": "CA",
          "taxableIncomeCents": null,
          "incomeTaxCents": null,
          "withholdingCents": null,
          "result": {
            "kind": "unknown",
            "amountCents": null,
            "currency": "USD",
            "reason": "revised state figures have not been recorded and reviewed"
          },
          "refundPaymentEvidence": null,
          "taxPaymentEvidence": null
        }
      ],
      "providerProvenance": {
        "kind": "synthetic-expected-figures",
        "sourceExamples": "expected-examples.json",
        "provider": "not-connected",
        "providerOfficeId": null,
        "providerReturnId": null,
        "providerSubmissionId": null,
        "softwareComparison": "not-run"
      },
      "feeMeaning": "null is not agreed/unknown; not0 or a free-service quote",
      "recordValuesAvailability": "Valid draft values only after the caller supplies the real admitted envelope/sourceSubmissionId. Null returnCopy prevents submit-review/approve until a complete admitted PDF is selected.",
      "signingExpectation": "Approved viewing may contain unknown tax results with an exact return copy; any required unknown figure or missing/mismatched Form8879 holds signing. This prerequisite is not identity/signing/ERO release authority.",
      "expectedReadyForSigning": false,
      "versionMeaning": "Second saved return record; state figures unknown. This is not the completed corrected PDF."
    },
    {
      "scenarioId": "practice:ca:return:v3",
      "mode": "practice",
      "caseReference": "practice:federal-ca-correction-2026",
      "taxYear": 2026,
      "expectedServerRequiredStateCodes": [
        "CA"
      ],
      "recordValues": {
        "returnCopy": null,
        "form8879": null,
        "results": [
          {
            "jurisdiction": "federal",
            "outcome": "refund",
            "amountCents": 100000
          },
          {
            "jurisdiction": "state",
            "outcome": "even",
            "amountCents": 0,
            "stateCode": "CA"
          }
        ],
        "agreedPreparationFeeCents": null
      },
      "sourceSubmissionReference": "practice:ca:submission:v2",
      "reviewPackageReference": "practice:ca:package:v3",
      "returnRevisionExpected": 3,
      "previousReturnRevisionReference": "practice:ca:return:v2",
      "artifactReferences": [
        "practice:ca:1040:v1",
        "practice:ca:540:v2"
      ],
      "taxFactsAndExpectedBalances": [
        {
          "jurisdiction": "federal",
          "taxableIncomeCents": 4390000,
          "incomeTaxCents": 502300,
          "withholdingCents": 602300,
          "result": {
            "kind": "refund",
            "amountCents": 100000,
            "currency": "USD"
          },
          "basis": "income-tax balance before penalties, interest, offsets and preparation fees",
          "additionalTaxesOrPenaltiesStatus": "not-in-this-fictional-profile",
          "refundPaymentEvidence": null,
          "taxPaymentEvidence": null
        },
        {
          "jurisdiction": "CA",
          "taxableIncomeCents": 5410000,
          "incomeTaxCents": 157300,
          "withholdingCents": 157300,
          "result": {
            "kind": "zero",
            "amountCents": 0,
            "currency": "USD"
          },
          "basis": "income-tax balance before penalties, interest, offsets and preparation fees",
          "additionalTaxesOrPenaltiesStatus": "not-in-this-fictional-profile",
          "refundPaymentEvidence": null,
          "taxPaymentEvidence": null,
          "personalCreditCents": 15800,
          "tableTaxBeforeCreditCents": 173100
        }
      ],
      "providerProvenance": {
        "kind": "synthetic-expected-figures",
        "sourceExamples": "expected-examples.json",
        "provider": "not-connected",
        "providerOfficeId": null,
        "providerReturnId": null,
        "providerSubmissionId": null,
        "softwareComparison": "not-run"
      },
      "feeMeaning": "null is not agreed/unknown; not0 or a free-service quote",
      "recordValuesAvailability": "Valid draft values only after the caller supplies the real admitted envelope/sourceSubmissionId. Null returnCopy prevents submit-review/approve until a complete admitted PDF is selected.",
      "signingExpectation": "Approved viewing may contain unknown tax results with an exact return copy; any required unknown figure or missing/mismatched Form8879 holds signing. This prerequisite is not identity/signing/ERO release authority.",
      "change": {
        "field": "W-2 California Box17 withholding",
        "beforeCents": 57300,
        "afterCents": 157300,
        "sourceRequirement": "New exact checked source version/submission and recorded impact assessment; preserve the earlier source.",
        "federalFacts": "unchanged only after comparison",
        "federalAcceptedArtifactReference": "practice:ca:1040:v1",
        "federalAcceptedAttemptReference": "practice:ca:federal:attempt:1",
        "newFederalTransmissionRequiredForThisFixture": false,
        "stateNeedsFreshQAClientReviewAndDemoAuthorization": true,
        "doNotCarryOldPackageApprovalToNewRevision": true
      },
      "versionMeaning": "Third saved return record with known zero state balance; it uses the second state PDF artifact version."
    }
  ],
  "displayVariants": [
    {
      "id": "both-zero-display-variant",
      "sourceExample": "ca-zero",
      "results": [
        {
          "jurisdiction": "federal",
          "outcome": "even",
          "amountCents": 0
        },
        {
          "jurisdiction": "state",
          "stateCode": "CA",
          "outcome": "even",
          "amountCents": 0
        }
      ],
      "agreedPreparationFeeCents": null,
      "warning": "Use a separate display fixture, never overwrite accepted history."
    },
    {
      "id": "all-tax-results-unknown",
      "results": [
        {
          "jurisdiction": "federal",
          "outcome": "unknown",
          "amountCents": null
        },
        {
          "jurisdiction": "state",
          "stateCode": "CA",
          "outcome": "unknown",
          "amountCents": null
        }
      ],
      "agreedPreparationFeeCents": null,
      "expectedViewing": "Can remain explicitly unknown in an approved exact-copy review; must not be labeled0 or ready to sign."
    }
  ],
  "sharedContract": {
    "path": "docs/output/.tmp/reviewed-return-2026-12-07/source/apps/web/src/features/tax-filing-cases/reviewed-return-contract.ts",
    "sha256": "6834e8711ff114e4dafd26f8bbb0b569b44973c35f1ceded06333db8fc9ef5b4",
    "modelPath": "docs/output/.tmp/reviewed-return-2026-12-07/source/apps/web/src/server/tax-filing-cases/reviewed-return-model.ts",
    "modelSha256": "805af51cfaa2b66600c42edf3243e861423eec4aaeeefadd8773c2fed2a3a9ba",
    "fieldNamesConfirmed": [
      "ReturnResult.jurisdiction",
      "ReturnResult.stateCode",
      "ReturnResult.outcome",
      "ReturnResult.amountCents",
      "RecordPreparedReturn.returnCopy",
      "RecordPreparedReturn.form8879",
      "RecordPreparedReturn.agreedPreparationFeeCents"
    ],
    "resultRules": "Exactly one federal row, plus exactly server-required states; refund/due >0 integer cents, even0, unknownnull.",
    "schemaNotAcceptingPracticeMetadata": "Do not send outer fixture fields such as mode/source/caseReference into the exact command parser.",
    "initiallyInspectedSha256": "95c59120dba120176f8a5bd9822ced189ef84be41d2c7e3863036e90115614fe",
    "retainedContractText": "/** Shared display and command contract. Authority is resolved by the server;\n * these values never grant permission to approve, sign, or read stored bytes. */\nexport type ReturnOutcome = 'refund' | 'due' | 'even' | 'unknown';\nexport type ReturnResult = Readonly<(\n  { jurisdiction: 'federal' } | { jurisdiction: 'state'; stateCode: string }\n) & { outcome: ReturnOutcome; amountCents: number | null }>;\n\n/** Application artifact identifiers, not a storage bucket, key, or URL. */\nexport type ReturnArtifactSelection = Readonly<{ artifactId: string; artifactVersionId: string }>;\nexport type ReturnArtifact = ReturnArtifactSelection & Readonly<{\n  sha256: string;\n  sizeBytes: number;\n  contentType: 'application/pdf';\n}>;\n\nexport type ReturnSourceBinding = Readonly<{\n  sourceSubmissionId: string;\n  sourceReviewToken: string;\n  sourceDocumentVersionIds: readonly string[];\n}>;\n\nexport type PreparedReturnVersion = Readonly<{\n  taxFilingCaseId: string;\n  taxYear: number;\n  returnVersionId: string;\n  returnRevision: number;\n  source: ReturnSourceBinding;\n  returnCopy: ReturnArtifact | null;\n  form8879: ReturnArtifact | null;\n  results: readonly ReturnResult[];\n  agreedPreparationFeeCents: number | null;\n}>;\n\nexport type ReturnReviewPhase = 'draft' | 'in-review' | 'approved' | 'changes-requested' | 'declined';\nexport type ReturnReviewAction = 'record' | 'submit-review' | 'approve' | 'request-changes' | 'decline';\n\nexport type ReturnReviewEvent = Readonly<{\n  eventId: string;\n  requestId: string;\n  taxFilingCaseId: string;\n  returnVersionId: string;\n  reviewRevision: number;\n  action: ReturnReviewAction;\n  phase: ReturnReviewPhase;\n  actorKind: 'staff' | 'client';\n  actorUserId: string;\n  reason: string | null;\n  recordedAt: string;\n}>;\n\nexport type ReturnReviewSnapshot = Readonly<{\n  taxFilingCaseId: string;\n  taxYear: number;\n  reviewRevision: number;\n  phase: ReturnReviewPhase;\n  version: PreparedReturnVersion;\n  approval: ReturnReviewEvent | null;\n  lastEvent: ReturnReviewEvent;\n}>;\n\n/** Staff chooses a server-admitted artifact and provides results. The service\n * resolves artifact receipts, subject, source, case year and actual authority. */\nexport type ReturnReviewExpected = Readonly<{\n  taxFilingCaseId: string;\n  expectedViewerUserId: string;\n  expectedViewerSessionId: string;\n  expectedCaseRevision: number;\n  expectedReviewRevision: number;\n  expectedReturnVersionId: string | null;\n  requestId: string;\n}>;\nexport type RecordPreparedReturn = ReturnReviewExpected & Readonly<{\n  action: 'record';\n  sourceSubmissionId: string;\n  returnCopy: ReturnArtifactSelection | null;\n  form8879: ReturnArtifactSelection | null;\n  results: readonly ReturnResult[];\n  agreedPreparationFeeCents: number | null;\n}>;\nexport type ReturnReviewCommand = RecordPreparedReturn | (ReturnReviewExpected & (\n  Readonly<{ action: 'submit-review' | 'approve' }> |\n  Readonly<{ action: 'request-changes'; reason: string }> |\n  Readonly<{ action: 'decline'; reason?: string }>\n));\n\n/** Permission-filtered response. The owner service supplies the allowed actions;\n * the browser must not infer them from the phase or the actor's display label. */\nexport type StaffReturnReview = Readonly<{\n  taxFilingCaseId: string;\n  taxYear: number;\n  caseRevision: number;\n  sourceSubmissionId: string;\n  sourceMatchesCurrent: boolean;\n  requiredStateCodes: readonly string[];\n  record: ReturnReviewSnapshot | null;\n  allowedActions: readonly ReturnReviewAction[];\n  /** Only eligible exact version choices; no storage locator is serialized. */\n  artifacts: readonly Readonly<{ kind: 'return-copy' | 'form-8879'; artifact: ReturnArtifact }>[];\n}>;\n\nexport type ReturnReviewAcknowledgment = Readonly<{\n  receipt: ReturnReviewEvent;\n  matchesCurrent: boolean;\n}>;\n\nexport type ClientReviewedReturn = Readonly<{\n  taxFilingCaseId: string;\n  taxYear: number;\n  caseRevision: number;\n  reviewRevision: number;\n  returnVersionId: string | null;\n  phase: ReturnReviewPhase | 'unavailable' | 'not-prepared';\n  /** Published summary only, never an internal storage locator or Staff note. */\n  published: Readonly<{\n    approvedAt: string;\n    results: readonly ReturnResult[];\n    agreedPreparationFeeCents: number | null;\n    returnCopy: ReturnArtifact;\n  }> | null;\n  allowedActions: readonly ('request-changes' | 'decline')[];\n}>;\n",
    "fingerprintScope": "Exact private contract text read for this final handoff; later writer changes require their own compatibility check."
  },
  "commandAssembly": {
    "action": "record",
    "runtimeBoundFields": [
      "taxFilingCaseId",
      "expectedViewerUserId",
      "expectedViewerSessionId",
      "expectedCaseRevision",
      "expectedReviewRevision",
      "expectedReturnVersionId",
      "requestId",
      "sourceSubmissionId"
    ],
    "fromScenario": "Spread only recordValues after replacing null artifact selections with actual admitted artifactId/artifactVersionId when ready.",
    "trustedServerFields": [
      "taxYear",
      "requiredStateCodes",
      "currentSource.sourceSubmissionId",
      "currentSource.sourceReviewToken",
      "currentSource.sourceDocumentVersionIds",
      "actual PDF sha256/size/contentType",
      "current actor and allowedActions",
      "returnVersionId/returnRevision/reviewRevision/event/time"
    ],
    "sourceTokenRule": "The service obtains the current frozen source token and versions. Do not invent a hash/token or accept the fixture label as authorization.",
    "requestRule": "A new intended record/approval gets a new requestId; a lost-response replay uses the exact original requestId and expected input."
  },
  "artifactAndSigningScope": {
    "returnCopy": "One exact complete review package for the active return version. A CA corrected package may contain unchanged federal artifactv1 plus correctedCAv2, but filing history must retain each jurisdiction original filed-version link.",
    "form8879": "The contract identifies a PDF selection only. Signing separately owns correct form contents, each signer, demo identity, authorization evidence and any state-specific authorization.",
    "californiaAuthorization": "Form8879 alone is not a claim that CA authorization is complete. State authorization must be handled by Signing/ERO before the simulated state release, and actual requirements remain unactivated.",
    "changedRevision": "Use a new admitted artifact and record version, reset approval, re-review and obtain fresh demo authorization. The original federal accepted artifact/attempt remains immutable.",
    "unknownView": "An exact-copy review may be approved for viewing while results remainunknown. It does not satisfy returnContentsReadyForSigning.",
    "artifactsNotGenerated": "No completed return PDF, Form8879, native artifact ID/hash or signing evidence was created by this input packet."
  },
  "filingEventShape": "The ordered event objects are scenario instructions for the Case owner, not an implemented filing API contract.",
  "reviewActionSequence": {
    "scope": "Illustrative fresh review record only; real commands use the latest admitted revisions and IDs. Logical version labels below are not valid UUID command values.",
    "steps": [
      {
        "action": "record",
        "expectedReviewRevision": 0,
        "expectedReturnVersionId": null,
        "nextReturnVersionReference": "v1",
        "afterReviewRevision": 1,
        "afterReturnRevision": 1,
        "afterPhase": "draft"
      },
      {
        "action": "submit-review",
        "expectedReviewRevision": 1,
        "expectedReturnVersionReference": "v1",
        "afterReviewRevision": 2,
        "afterReturnRevision": 1,
        "afterPhase": "in-review",
        "requires": "Actual complete admitted returnCopy"
      },
      {
        "action": "approve",
        "expectedReviewRevision": 2,
        "expectedReturnVersionReference": "v1",
        "afterReviewRevision": 3,
        "afterReturnRevision": 1,
        "afterPhase": "approved",
        "effect": "Publish the exact approved summary once; unknown stays explicit and blocks signing"
      },
      {
        "action": "request-changes",
        "expectedReviewRevision": 3,
        "expectedReturnVersionReference": "v1",
        "afterReviewRevision": 4,
        "afterReturnRevision": 1,
        "afterPhase": "changes-requested",
        "reason": "Practice: compare state withholding with the corrected checked source.",
        "actor": "Current service-authorized change-request actor, not an arbitrary client-supplied role."
      },
      {
        "action": "record",
        "expectedReviewRevision": 4,
        "expectedReturnVersionReference": "v1",
        "nextReturnVersionReference": "v2",
        "afterReviewRevision": 5,
        "afterReturnRevision": 2,
        "afterPhase": "draft",
        "effect": "Save state unknown/null; no current approval or signing readiness."
      },
      {
        "action": "record",
        "expectedReviewRevision": 5,
        "expectedReturnVersionReference": "v2",
        "nextReturnVersionReference": "v3",
        "afterReviewRevision": 6,
        "afterReturnRevision": 3,
        "afterPhase": "draft",
        "effect": "Save known corrected state even0 against exact new source and second state PDF. Recording is not approval."
      },
      {
        "action": "submit-review",
        "expectedReviewRevision": 6,
        "expectedReturnVersionReference": "v3",
        "afterReviewRevision": 7,
        "afterReturnRevision": 3,
        "afterPhase": "in-review"
      },
      {
        "action": "approve",
        "expectedReviewRevision": 7,
        "expectedReturnVersionReference": "v3",
        "afterReviewRevision": 8,
        "afterReturnRevision": 3,
        "afterPhase": "approved",
        "effect": "Fresh exact-copy review; fresh required demo authorization before state attempt2."
      }
    ],
    "orderingLimit": "If the source changes before request-changes is saved, do not force a stale command; reload current admission and use the supported new-version path.",
    "versionCounters": "Return record revision, review-event revision and PDF artifact version are different counters. Saving unknown then known creates returnv2 thenv3, even when the corrected PDF is artifactv2."
  }
});

/** New authored joint profile. Never overwrite the older joint record's Unknown. */
export const jointTexasExample2026 = freeze({
  scenarioId: 'practice:tx:joint-2026:clean:v1',
  preparedOn: '2026-12-10',
  mode: 'practice',
  status: 'official-table-expected-not-ProWeb-output-or-live-approval',
  taxYear: 2026,
  household: {
    filingStatus: 'marriedFilingJointly',
    marriedAtYearEnd: true,
    bothChooseJointReturn: true,
    primary: { birthDate: '1990-06-15', blind: false, claimableByAnotherTaxpayer: false },
    spouse: { birthDate: '1992-09-20', blind: false, claimableByAnotherTaxpayer: false },
    dependents: [],
    eitcQualifyingChildren: 0,
    otherQualifyingHouseholdPeople: 0,
    bothFullYearUsResidentTaxpayers: true,
    bothFullYearResidenceAndWorkState: 'TX',
    otherStateIncomeOrFilingObligation: false,
  },
  incomeScope: {
    primaryOrdinaryW2IsAllHouseholdIncome: true,
    spouseIncomeCents: 0,
    otherIncomeCents: 0,
    noBusinessOr1099Income: true,
    noTipsOrQualifiedOvertime: true,
    noOtherDeductionsOrCredits: true,
    noRetirementHsaEducationOrAdoptionActivity: true,
    noVehicleLoanInterestOrQualifyingCharitableGifts: true,
    noMarketplaceReconciliation: true,
    noAdditionalTaxesCarryoversOrOtherPayments: true,
    ordinaryStandardDeductionEligible: true,
  },
  primaryW2: {
    taxYear: 2026,
    subject: 'primary',
    box1Cents: 6000000,
    box2Cents: 384300,
    box3Cents: 6000000,
    box4Cents: 372000,
    box5Cents: 6000000,
    box6Cents: 87000,
    box7: { kind: 'blank' },
    box8: { kind: 'blank' },
    box10: { kind: 'blank' },
    box11: { kind: 'blank' },
    box12Entries: [],
    box13: { statutoryEmployee: false, retirementPlan: false, thirdPartySickPay: false },
    box14Entries: [],
    stateRows: [],
    localRows: [],
    identityFields: 'Use only provider-approved fictional identifiers and separately authored fixture names; none are supplied here.',
  },
  expected: {
    wagesAndAdjustedGrossIncomeCents: 6000000,
    standardDeductionCents: 3220000,
    taxableIncomeCents: 2780000,
    federalIncomeAndTotalTaxCents: 284300,
    federalIncomeTaxWithholdingCents: 384300,
    eitcCents: 0,
    noChildMfjEitcCompletedPhaseoutDollars: 26820,
  },
  publishedTableRow: {
    filingStatus: 'marriedFilingJointly',
    lowInclusive: 27800,
    highExclusive: 27850,
    taxDollars: 2843,
  },
  recordValues: {
    returnCopy: null,
    form8879: null,
    results: [{ jurisdiction: 'federal', outcome: 'refund', amountCents: 100000 }],
    agreedPreparationFeeCents: null,
  },
  expectedServerRequiredStateCodes: [],
  providerProvenance: {
    kind: 'synthetic-official-table-expected-figures',
    provider: 'not-connected',
    providerOfficeId: null,
    providerReturnId: null,
    providerSubmissionId: null,
    softwareComparison: 'not-run',
  },
  sources: [
    { url: 'https://www.irs.gov/pub/irs-prior/p1040--2026.pdf', page: 5, checkedOn: '2026-12-10', purpose: 'MFJ row 27,800 up to 27,850: 2,843' },
    { url: 'https://www.irs.gov/pub/irs-drop/rp-25-32.pdf', sections: ['4.01', '4.06', '4.14'], checkedOn: '2026-12-10', purpose: 'Joint standard deduction, midpoint rate check and no-child EITC limit' },
    { url: 'https://www.irs.gov/instructions/iw2w3', checkedOn: '2026-12-10', purpose: 'Ordinary fictional W-2 Social Security and Medicare boxes' },
  ],
  materialization: 'Author a separate clearly fictional 2026 W-2 with these values and complete permitted return PDF, exact versions/hashes and native IDs. Existing-source review, identity approval and signing grants do not carry over. Do not reuse the older Unknown joint record or Single source.',
  noLiveEligibilityChange: true,
});

/** Pin-ready catalog attributes and draft answers for Case-owned fictional setup. */
export const initialTexasReviewSendProof2026 = freeze({
  "purpose": "fictional-contract-proof-only; not ordinary or live admission",
  "profileId": "practice:tx:joint-2026:review-send:v1",
  "taxExampleExport": "jointTexasExample2026",
  "liveUseApproved": false,
  "ruleAttributes": {
    "id": "2ce337d7-e563-4522-b82f-a686b7d70990",
    "key": "mock:tax-practice-tx-joint-review-send-2026",
    "version": 1,
    "taxYear": 2026,
    "questionnaireVersion": 3,
    "checklistVersion": "guided-local-v3",
    "states": [
      "TX"
    ],
    "filingStatuses": [
      "marriedFilingJointly"
    ],
    "reviewStatus": "local-rehearsal",
    "reviewReference": "mock:tax-practice:tx-joint-review-send-2026"
  },
  "definitionFactory": {
    "module": "apps/web/src/server/tax-filing-cases/intake-versions.ts",
    "export": "createLocalIntakeRuleDefinition",
    "argument": 3,
    "assembly": "Case supplies definition: createLocalIntakeRuleDefinition(3) beside ruleAttributes. Do not add this factory metadata to the database row."
  },
  "mappingRow": {
    "id": "ca3e1397-7495-4141-8ed2-f0fed83f49b4",
    "key": "mock:tax-practice-tx-joint-review-send-proweb-2026",
    "version": 1,
    "ruleSetVersionId": "2ce337d7-e563-4522-b82f-a686b7d70990",
    "providerProduct": "proweb",
    "providerVersion": null,
    "officeProfile": "mock:tax-practice:tx-joint-2026",
    "definition": {
      "schemaVersion": 1,
      "fields": [
        {
          "questionId": "filingStatus",
          "targetFieldId": "mock.status"
        }
      ]
    },
    "reviewStatus": "local-rehearsal",
    "reviewReference": "mock:tax-practice:tx-joint-mapping-2026"
  },
  "answers": {
    "filingStatus": "marriedFilingJointly",
    "residenceState": "TX",
    "dependentCount": 0,
    "guided": {
      "questionnaireVersion": 3,
      "hasDependents": "no",
      "wages": "yes",
      "employers": [
        {
          "id": "cabfe4fc-bb4b-405c-965a-3c255d8724f9",
          "name": null
        }
      ],
      "business": "no",
      "has1099Forms": "no",
      "joint": {
        "spouseId": "c6290e7d-eae8-4932-9be0-417822ce7ec3",
        "spouseName": "Fictional Texas Spouse",
        "agreement": "yes",
        "maritalChange": "no",
        "differentStates": "no",
        "uploadChoice": "primary",
        "spouseIncome": {
          "wages": "no",
          "business": "no",
          "has1099Forms": "no"
        }
      }
    }
  },
  "documentBinding": {
    "sourceId": "employer:cabfe4fc-bb4b-405c-965a-3c255d8724f9:w2",
    "source": {
      "type": "employer",
      "id": "cabfe4fc-bb4b-405c-965a-3c255d8724f9",
      "record": "w2"
    },
    "owner": "primary",
    "formNumber": 1,
    "part": "whole",
    "fixtureSource": "Author the separate W-2 from jointTexasExample2026.primaryW2. Obtain document/version IDs, actual bytes/hash and safety results from the owning fixture services."
  },
  "readinessEvidence": {
    "identity": "Current, purpose-scoped server decisions for each required taxpayer/co-filer, matched to this case and source; no client flag or W-2 possession substitutes.",
    "consent": "Versioned engagement and applicable separate disclosure/use/on-behalf acceptance, actor, hash, scope, time and retained evidence; joint agreement answer is only reported filing intent.",
    "files": "Exact selected current versions complete and safe, no failed/pending upload, plus current subject/on-behalf permission when needed.",
    "ruleAndMapping": "Immutable selected versions and current review token; mock catalog attributes cannot qualify ordinary/live publication."
  },
  "wireBoundary": "Case generates real case/user/session/request and document IDs through existing fixture setup. Outer metadata, readiness descriptions and tax expected results are not IntakeAnswers or command payload fields. Test imports must not become ordinary application configuration.",
  "mappingNullBoundary": "The native selection/snapshot supports null mapping. The ordinary consumer must admit its intended manual mode explicitly; never fabricate real targets from mock fields or let missing API entitlement stand in for consent/identity evidence."
});

/** Pending qualified review. This is neither an approved row nor runtime policy. */
export const texasJointIntakeRuleReview2026 = freeze({
  preparedOn: '2026-12-10',
  status: 'draft-for-qualified-review',
  liveUseApproved: false,
  approvalRecorded: false,
  candidateAttributes: {
    id: '2ea72e7b-8903-4e2e-b2c9-9298ef9b7dfb',
    key: 'tax-practice-tx-joint-intake-2026',
    version: 1,
    taxYear: 2026,
    questionnaireVersion: 3,
    checklistVersion: 'guided-office-v3',
    states: ['TX'],
    filingStatuses: ['marriedFilingJointly'],
    reviewStatus: 'draft',
    reviewReference: null,
  },
  draftFingerprint: {
    ruleSha256: '3938ee71a9e59f16c1ebdc3c0126a71bbc07994c362f55745047a3ab25490488',
    definitionSha256: 'dd1049ff1797a43dcfa519c053266bd03f521f109f7ac0519f4d990cd5b9d121',
    factorySourceSha256: '292b5f9bc764469db46c8d525e4810637d7299a9133ed490030085a0dccdc5c9',
    provenance: 'Case computed offline with its existing source factory and ordinaryIntakeRuleDigest on 2026-12-10; reversing candidate property order produced the same result. This fingerprint includes draft/null approval fields and cannot be a final release pin.',
  },
  definitionFactory: {
    ...initialTexasReviewSendProof2026.definitionFactory,
    assembly: 'Case supplies definition: createLocalIntakeRuleDefinition(3) beside candidateAttributes. Do not add this factory metadata to the database row.',
  },
  taxSlayerMappingVersionId: null,
  comparisonExampleExport: 'jointTexasExample2026',
  purpose: 'Collect the declared narrow joint interview and exact checked W-2, then permit explicit Send for Staff review only after the separate current release, consent and identity proofs hold. It does not establish tax eligibility or authorize preparation, signing, filing, payment or public estimates.',
  enforcedInterviewPattern: {
    taxYear: 2026,
    residenceState: 'TX',
    filingStatus: 'marriedFilingJointly',
    dependentCount: 0,
    hasDependents: 'no',
    primary: { wages: 'yes', employerCount: 1, employerNameMayBeNull: true, business: 'no', has1099Forms: 'no' },
    joint: { agreement: 'yes', maritalChange: 'no', differentStates: 'no', uploadChoice: 'primary' },
    spouse: { wages: 'no', business: 'no', has1099Forms: 'no' },
    selectedW2: { subject: 'primary', uploader: 'primary', employer: 'same stable employer as answers', formNumber: 1, pages: 'one whole file or the existing complete ordered page set', safety: 'each exact current selected version is safe' },
  },
  missingFactsMustNotDefault: [
    'Actual year-end marital/joint eligibility and each spouse choosing joint filing.',
    'Each spouse birth date, blindness and whether another taxpayer can claim that person.',
    'Full-year U.S. tax-resident eligibility, actual residence/work/source locations and dates, and other-jurisdiction obligations.',
    'Income without a form, other household income and any job/form mismatch.',
    'Special W-2 codes or benefits, tips/overtime, retirement/HSA, education/adoption, Marketplace insurance and other relevant deduction/credit/tax/payment/carryover facts.',
  ],
  followupBoundary: 'Staff must record the missing facts and evidence, resolve unknown/conflicting/out-of-profile conditions and use the approved reassessment or unsupported/referral route before service acceptance and preparation. The current intake guard does not enforce these broader tax facts. If live collection requires them before Send, Case must implement that separate requirement before activation.',
  unchangedValueRules: 'Client Box 1 remains optional. Supplied, extracted and reviewed values remain distinct. Blank, unreadable/unknown and printed zero are distinct; a clearer copy remains attached to the same form. No fixture amount or person is a live default.',
  releaseProfileStillNeeded: {
    approvalId: null,
    approvalRevision: null,
    finalApprovedRuleSha256: null,
    identityUsePolicyVersion: null,
    engagementPolicyVersion: null,
    engagementContentSha256: null,
    consentPolicyVersion: null,
    consentContentSha256: null,
    proposedRequiredAssenters: ['primary', 'spouse'],
    status: 'Not a valid OrdinaryIntakeReleaseProfile; the actual approved content, roles, permissions and protected evidence must be supplied by their owners.',
  },
  digestBoundary: 'Case assembles the exact definition with createLocalIntakeRuleDefinition(3) and computes ordinaryIntakeRuleDigest over the whole row, excluding only createdAt. A draft fingerprint identifies review material only. Approved status and the actual immutable approval reference change the fingerprint; compute and verify the final release pin after the qualified decision.',
  ownerDecisionDraft: 'Approve 2026 Texas married filing jointly, no dependents, one primary W-2 and no spouse wages/business/1099 as the first intake lane for collecting documents and sending them to Staff review, with manual ProWeb entry, the stated follow-up boundaries and separate qualified, consent, identity and activation approvals still required.',
});

function tableTax(taxable, jurisdiction) {
  const rows = jurisdiction === 'federal'
    ? estimateExamples2026.federalTableRows : estimateExamples2026.californiaTableRows;
  const matches = rows.filter((row) => row.lowInclusive <= taxable &&
    (jurisdiction === 'federal' ? taxable < row.highExclusive : taxable <= row.highInclusive));
  assert.equal(matches.length, 1, `Selected evidence must cover exactly one row: ${jurisdiction} ${taxable}`);
  return jurisdiction === 'federal' ? matches[0].singleTax : matches[0].singleTaxBeforeCredit;
}

function roundRatio(numerator, denominator) {
  assert.ok(Number.isSafeInteger(numerator) && numerator >= 0);
  return Math.floor((numerator + denominator / 2) / denominator);
}

// Integer midpoint cross-checks verify transcription; they do not replace tables.
function federalMidpointTax(taxable) {
  const midpoint = Math.floor(taxable / 50) * 50 + 25;
  if (midpoint <= 12400) return roundRatio(midpoint * 10, 100);
  if (midpoint <= 50400) return roundRatio(124000 + (midpoint - 12400) * 12, 100);
  return roundRatio(580000 + (midpoint - 50400) * 22, 100);
}

function californiaMidpointTax(taxable) {
  const midpoint = Math.floor((taxable - 51) / 100) * 100 + 100;
  if (midpoint <= 59498) return roundRatio(105674 + (midpoint - 42861) * 6, 100);
  if (midpoint <= 75197) return roundRatio(205496 + (midpoint - 59498) * 8, 100);
  return roundRatio(3310880 + (midpoint - 75197) * 93, 1000);
}

function numericState(value) {
  if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) return 'input-required';
  if (typeof value === 'boolean') return 'invalid';
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0 || !Number.isSafeInteger(amount)) return 'invalid-or-unsupported';
  return 'present';
}

function checkedEqual(actual, expected, name, counter) {
  assert.deepEqual(actual, expected, name);
  counter.count += 1;
}

// Register only when this file is the test entry point. Fixture consumers are inert.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  test('Tax Practice table examples', () => {
    const checks = { count: 0 };
    const check = (name, actual, expected) => checkedEqual(actual, expected, name, checks);
    for (const { wages, tax } of estimateExamples2026.federalTaxBoundaries) {
      check(`federal official table wages ${wages}`, tableTax(wages - 16100, 'federal'), tax);
      check(`federal independent midpoint cross-check ${wages}`, federalMidpointTax(wages - 16100), tax);
    }
    for (const { wages, tableTax: tax } of estimateExamples2026.californiaTaxBoundaries) {
      check(`California official table wages ${wages}`, tableTax(wages - 5900, 'california'), tax);
      check(`California independent midpoint cross-check ${wages}`, californiaMidpointTax(wages - 5900), tax);
    }
    const caExpectations = [
      ['ca-refund', 'refund', 'refund'], ['ca-due', 'amount-due', 'amount-due'],
      ['ca-zero', 'zero', 'zero'], ['ca-mixed-federal-refund', 'refund', 'amount-due'],
      ['ca-mixed-state-refund', 'amount-due', 'refund'],
      ['ca-explicit-zero-withholding', 'amount-due', 'amount-due'],
    ];
    for (const [id, federalKind, stateKind] of caExpectations) {
      const fixture = estimateExamples2026.fixtures.find((row) => row.id === id);
      check(`${id} federal direction`, fixture.federal.kind, federalKind);
      check(`${id} state direction`, fixture.stateResult.kind, stateKind);
      check(`${id} separate federal balance`, fixture.federal.amount, Math.abs(fixture.federal.withholding - 5023));
      check(`${id} separate state balance`, fixture.stateResult.amount, Math.abs(fixture.stateResult.withholding - 1573));
    }
    for (const [id, kind] of [['tx-refund', 'refund'], ['tx-due', 'amount-due'], ['tx-zero', 'zero']]) {
      const fixture = estimateExamples2026.fixtures.find((row) => row.id === id);
      check(`${id} federal`, fixture.federal.kind, kind);
      check(`${id} has no fabricated state value`, fixture.stateResult, null);
    }
    const texas = estimateExamples2026.fixtures.find((row) => row.id === 'tx-private-rehearsal');
    check('private Texas refund', texas.federal.amount, 227);
    check('private Texas does not broaden public band', texas.publicBandEligible, false);
    assert.equal(checks.count, 58, 'Preserve 58 original table and outcome assertions');
    // Public's retained officialTableComparison found a zero copied into this row.
    // The IRS table and an independent midpoint both give 5,971, not zero.
    assert.equal(tableTax(51150, 'federal'), 5971, 'Corrected official row includes its lower endpoint');
    assert.equal(tableTax(51199, 'federal'), 5971, 'Corrected official row covers its last whole dollar');
    assert.equal(federalMidpointTax(51150), 5971, 'Corrected row agrees with its rate-schedule midpoint');
  });

  test('Tax Practice input boundaries', () => {
    const checks = { count: 0 };
    const check = (name, actual, expected) => checkedEqual(actual, expected, name, checks);
    for (const value of [null, '', ' ']) check(`missing amount stays missing ${JSON.stringify(value)}`, numericState(value), 'input-required');
    for (const value of [0, '0', '0.00']) check(`explicit zero stays present ${JSON.stringify(value)}`, numericState(value), 'present');
    for (const value of [-1, 'NaN', 'Infinity', 60000.25]) check(`invalid or fractional value ${value}`, numericState(value), 'invalid-or-unsupported');
    for (const [wages, expected] of [[59999, false], [60000, true], [100000, true], [100001, false], [50000, false]]) {
      check(`proposed public wage-band edge ${wages}`, 60000 <= wages && wages <= 100000, expected);
    }
    check('federal upper table endpoint changes row', tableTax(43950, 'federal'), 5029);
    check('California upper table endpoint stays row', tableTax(54150, 'california'), 1731);
    check('California next dollar changes row', tableTax(54151, 'california'), 1737);
    assert.equal(checks.count, 18, 'Preserve 18 original input assertions');
    assert.equal(estimateExamples2026.sourceRowsArePartial, true);
    assert.equal(estimateExamples2026.productionTableNotSupplied, true);
    assert.equal(numericState(false), 'invalid');
    assert.throws(() => tableTax(-1, 'federal'), /exactly one row/);
  });

  test('Tax Practice reviewed return fixtures', () => {
    const packet = reviewedReturnInputs2026;
    const imported = execFileSync(process.execPath, ['--input-type=module', '--eval',
      `import { estimateExamples2026, reviewedReturnInputs2026, jointTexasExample2026, initialTexasReviewSendProof2026 } from ${JSON.stringify(import.meta.url)}; console.log(estimateExamples2026.fixtures.length + ':' + reviewedReturnInputs2026.contractAlignedInputs.length + ':' + jointTexasExample2026.recordValues.results[0].amountCents + ':' + initialTexasReviewSendProof2026.answers.residenceState);`,
    ], { encoding: 'utf8' });
    assert.equal(imported, '10:4:100000:TX\n', 'Fixture imports must not register or run the suite');
    assert.equal(packet.noLiveEligibilityChange, true);
    assert.equal(packet.doNotExecuteAsProviderCalls, true);
    assert.equal(packet.contractAlignedInputs.length, 4);
    assert.equal(createHash('sha256').update(packet.sharedContract.retainedContractText).digest('hex'), packet.sharedContract.sha256);
    for (const fixture of packet.contractAlignedInputs) {
      assert.equal(fixture.mode, 'practice');
      assert.equal(fixture.taxYear, 2026);
      assert.match(fixture.caseReference, /^practice:/);
      const { results, returnCopy, form8879, agreedPreparationFeeCents } = fixture.recordValues;
      assert.equal(agreedPreparationFeeCents, null, 'No fee was agreed; null is not a free quote');
      assert.equal(returnCopy, null, 'No actual admitted return PDF supplied');
      assert.equal(form8879, null, 'No signing form or signing authority supplied');
      assert.equal(results.filter((row) => row.jurisdiction === 'federal').length, 1);
      assert.deepEqual(results.filter((row) => row.jurisdiction === 'state').map((row) => row.stateCode).sort(), [...fixture.expectedServerRequiredStateCodes].sort());
      for (const row of results) {
        if (row.outcome === 'unknown') assert.equal(row.amountCents, null);
        else if (row.outcome === 'even') assert.equal(row.amountCents, 0);
        else {
          assert.ok(['refund', 'due'].includes(row.outcome));
          assert.ok(Number.isSafeInteger(row.amountCents) && row.amountCents > 0);
        }
      }
      for (const key of ['providerOfficeId', 'providerReturnId', 'providerSubmissionId']) assert.equal(fixture.providerProvenance[key], null);
      assert.equal(fixture.providerProvenance.softwareComparison, 'not-run');
    }
    const [texas, first, unknown, corrected] = packet.contractAlignedInputs;
    assert.equal(texas.recordValues.results[0].amountCents, 22700);
    assert.equal(first.recordValues.results[1].outcome, 'due');
    assert.equal(unknown.recordValues.results[1].outcome, 'unknown');
    assert.equal(corrected.recordValues.results[1].outcome, 'even');
    assert.equal(unknown.expectedReadyForSigning, false);
    assert.equal(corrected.returnRevisionExpected, 3);
    assert.ok(corrected.artifactReferences.includes('practice:ca:540:v2'));
    assert.equal(corrected.change.newFederalTransmissionRequiredForThisFixture, false);
    assert.equal(corrected.change.doNotCarryOldPackageApprovalToNewRevision, true);
    assert.deepEqual(packet.reviewActionSequence.steps.map((row) => row.afterReviewRevision), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(packet.reviewActionSequence.steps.at(-1).afterReturnRevision, 3);
    assert.ok(Object.isFrozen(estimateExamples2026.fixtures));
    assert.ok(Object.isFrozen(packet.contractAlignedInputs[0].recordValues.results));
    const joint = jointTexasExample2026;
    const taxableDollars = (joint.primaryW2.box1Cents - joint.expected.standardDeductionCents) / 100;
    assert.equal(taxableDollars, 27800);
    assert.ok(joint.publishedTableRow.lowInclusive <= taxableDollars && taxableDollars < joint.publishedTableRow.highExclusive);
    const midpoint = (joint.publishedTableRow.lowInclusive + joint.publishedTableRow.highExclusive) / 2;
    assert.equal(roundRatio(248000 + (midpoint - 24800) * 12, 100), joint.publishedTableRow.taxDollars);
    assert.equal(joint.expected.federalIncomeAndTotalTaxCents, joint.publishedTableRow.taxDollars * 100);
    assert.equal(joint.primaryW2.box2Cents - joint.expected.federalIncomeAndTotalTaxCents, joint.recordValues.results[0].amountCents);
    assert.equal(joint.recordValues.results[0].amountCents, 100000);
    assert.equal(joint.expected.standardDeductionCents, 3220000);
    assert.equal(joint.household.eitcQualifyingChildren, 0);
    assert.equal(joint.household.otherQualifyingHouseholdPeople, 0);
    assert.ok(joint.primaryW2.box1Cents / 100 > joint.expected.noChildMfjEitcCompletedPhaseoutDollars);
    assert.equal(joint.expected.eitcCents, 0);
    assert.equal(joint.primaryW2.box4Cents, roundRatio(joint.primaryW2.box3Cents * 62, 1000));
    assert.equal(joint.primaryW2.box6Cents, roundRatio(joint.primaryW2.box5Cents * 145, 10000));
    assert.deepEqual(joint.expectedServerRequiredStateCodes, []);
    assert.equal(joint.recordValues.agreedPreparationFeeCents, null);
    assert.equal(joint.recordValues.returnCopy, null);
    assert.equal(joint.recordValues.form8879, null);
    assert.equal(joint.providerProvenance.softwareComparison, 'not-run');
    assert.equal(joint.noLiveEligibilityChange, true);
    assert.ok(Object.isFrozen(joint.primaryW2));
    const proof = initialTexasReviewSendProof2026;
    assert.equal(proof.liveUseApproved, false);
    assert.equal(proof.taxExampleExport, 'jointTexasExample2026');
    assert.equal(proof.ruleAttributes.taxYear, joint.taxYear);
    assert.equal(proof.ruleAttributes.questionnaireVersion, proof.answers.guided.questionnaireVersion);
    assert.equal(proof.ruleAttributes.checklistVersion, 'guided-local-v3');
    assert.deepEqual(proof.ruleAttributes.states, [proof.answers.residenceState]);
    assert.deepEqual(proof.ruleAttributes.filingStatuses, [proof.answers.filingStatus]);
    assert.equal(proof.ruleAttributes.reviewStatus, 'local-rehearsal');
    assert.equal(proof.mappingRow.reviewStatus, 'local-rehearsal');
    assert.equal(proof.mappingRow.ruleSetVersionId, proof.ruleAttributes.id);
    assert.equal(proof.mappingRow.providerVersion, null);
    assert.match(proof.mappingRow.officeProfile, /^mock:/);
    assert.ok(proof.mappingRow.definition.fields.every((field) => field.targetFieldId.startsWith('mock.')));
    assert.equal(proof.answers.dependentCount, joint.household.dependents.length);
    assert.equal(proof.answers.guided.joint.spouseIncome.wages, 'no');
    assert.equal(proof.documentBinding.source.id, proof.answers.guided.employers[0].id);
    assert.equal(proof.documentBinding.sourceId, `employer:${proof.documentBinding.source.id}:w2`);
    const pinnedIds = [proof.ruleAttributes.id, proof.mappingRow.id, proof.documentBinding.source.id, proof.answers.guided.joint.spouseId];
    assert.equal(new Set(pinnedIds).size, 4);
    for (const id of pinnedIds) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.ok(Object.isFrozen(proof.answers.guided.joint));

  });
}

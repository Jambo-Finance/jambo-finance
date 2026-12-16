// Deliberately invalid SSNs and addresses. Only these two test profiles
// and their separately issued sample PDFs may enter the local exercise.
export type PracticeFilingDetails = Readonly<{
  ssn: string;
  birthDate: string;
  street: string;
  city: string;
  state: string;
  zip: string;
  idPdf: string;
}>;

export function fictionalFilingExample(sample: 'primary' | 'spouse'): Omit<PracticeFilingDetails, 'idPdf'> {
  return {
    ssn: sample === 'primary' ? '000000101' : '000000202',
    birthDate: sample === 'primary' ? '1986-02-14' : '1988-08-21',
    street: '123 Fictional Way', city: 'Austin', state: 'TX', zip: '78701',
  };
}

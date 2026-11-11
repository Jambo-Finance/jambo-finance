import 'server-only';

/** This port is deliberately not an S3 implementation or a collection switch.
 * A real adapter must establish the approved versioned private S3/KMS, safety,
 * retention/hold/disposal and recovery policy before returning ready=true.
 * No environment flag can turn the default adapter into a working vault. */
export type IdentityCollectionReadiness = Readonly<{
  ready: boolean;
  policyVersion: string | null;
}>;

export type IdentityArtifactBinding = Readonly<{
  taxFilingCaseId: string;
  taxpayerSubjectId: string;
  inputRevision: number;
  uploaderUserId: string;
  purpose: 'document_collection';
}>;

export type ReadyIdentityArtifact = IdentityArtifactBinding & Readonly<{
  artifactId: string;
  artifactVersion: string;
  policyVersion: string;
  sha256: string;
  contentType: string;
  sizeBytes: number;
}>;

export interface IdentityEvidenceCustody {
  readiness(): Promise<IdentityCollectionReadiness>;
  /** Inspect the exact immutable version and its current validated safety and
   * retention state. Unknown, stale, skipped or failed processing returns null.
   * Neither request fields nor an uploaded object's metadata establish safety. */
  inspect(binding: IdentityArtifactBinding, reference: Readonly<{
    artifactId: string; artifactVersion: string;
  }>): Promise<ReadyIdentityArtifact | null>;
}

export const unavailableIdentityCustody: IdentityEvidenceCustody = Object.freeze({
  async readiness() { return { ready: false, policyVersion: null }; },
  async inspect() { return null; },
});

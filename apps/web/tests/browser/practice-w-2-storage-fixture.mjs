// Compatibility surface for the existing practice upload and backup checks.
export const practiceW2UploadPath = '/api/account/practice-w2-upload';
export {
  validateDocumentSource as validatePracticeDocumentSource,
  validateDocumentSubmission as validatePracticeW2Submission,
  createDocumentRecordStorage as createPracticeW2Storage,
  restoreDocumentRecordBackup as restorePracticeW2Backup,
} from '../../src/server/tax-filing-cases/intake-file-records.mjs';

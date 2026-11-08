import en from '../../../message-catalogs/tax-filing-cases/workspace/en.json';
import sw from '../../../message-catalogs/tax-filing-cases/workspace/sw.json';
import type { WorkspaceLabels } from './contracts';

// Passed explicitly to this isolated feature; no global client message-provider
// change. Swahili remains a draft awaiting qualified/native language review.
export const workspaceLabels = { en, sw } satisfies Record<'en' | 'sw', WorkspaceLabels>;

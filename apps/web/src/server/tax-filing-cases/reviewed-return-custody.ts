import 'server-only';

import { createHash } from 'node:crypto';
import { addAbortSignal, Readable } from 'node:stream';
import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import type { ReviewedReturnStorage } from '../../configuration/reviewed-return-deployment';
import { isUuidV4 } from '../../lib/route-identifiers';
import type { ReviewedReturnCopyCustody } from './reviewed-return';

type StoredArtifact = Parameters<ReviewedReturnCopyCustody['readExact']>[0];

const prefix = 'reviewed-return/';
const maximumPdfBytes = 16 * 1024 * 1024;
const hexDigest = /^[0-9a-f]{64}$/;

export function reviewedReturnStoreId(storage: ReviewedReturnStorage): string {
  const scope = JSON.stringify([storage.region, storage.bucket, storage.expectedBucketOwner, storage.kmsKeyArn, prefix]);
  return 's3-reviewed-return-' + createHash('sha256').update(scope).digest('hex');
}

/** The scoped reader has no provider write, list, or current-object fallback. */
export function createReviewedReturnS3Custody(storage: ReviewedReturnStorage, reader: Pick<S3Client, 'send'>) {
  const storeId = reviewedReturnStoreId(storage);
  const { bucket, expectedBucketOwner, kmsKeyArn } = storage;

  function pinnedVersion(artifact: StoredArtifact) {
    const locator = artifact.storageLocator;
    if (!isUuidV4(artifact.artifactVersionId) || artifact.artifactVersionId !== artifact.artifactVersionId.toLowerCase()
      || !Number.isSafeInteger(artifact.sizeBytes) || artifact.sizeBytes < 5 || artifact.sizeBytes > maximumPdfBytes
      || artifact.contentType !== 'application/pdf' || !hexDigest.test(artifact.sha256)
      || Object.keys(locator).sort().join(',') !== 'key,provider,storeId,versionId'
      || locator.provider !== 's3-reviewed-return' || locator.storeId !== storeId
      || locator.key !== `${prefix}${artifact.artifactVersionId}.pdf`
      || typeof locator.versionId !== 'string' || locator.versionId === 'null' || !/^[!-~]{1,1024}$/.test(locator.versionId)) return;
    return { key: locator.key, versionId: locator.versionId };
  }

  return {
    admitsArtifact: (artifact: StoredArtifact) => pinnedVersion(artifact) !== undefined,
    async readExact(artifact: StoredArtifact, signal?: AbortSignal) {
      const pinned = pinnedVersion(artifact);
      if (!pinned) throw new Error('Private return copy unavailable');
      const deadline = AbortSignal.timeout(15_000);
      const cancellation = signal ? AbortSignal.any([signal, deadline]) : deadline;
      cancellation.throwIfAborted();
      const response = await reader.send(new GetObjectCommand({
        Bucket: bucket, ExpectedBucketOwner: expectedBucketOwner, Key: pinned.key, VersionId: pinned.versionId,
      }), { abortSignal: cancellation });
      const body = response.Body;
      if (!(body instanceof Readable)) {
        if (body && 'cancel' in body && typeof body.cancel === 'function') void body.cancel().catch(() => undefined);
        throw new Error('Private return copy unavailable');
      }
      let bytes: Buffer | undefined;
      let verified = false;
      try {
        if (response.VersionId !== pinned.versionId || response.DeleteMarker || response.ContentRange !== undefined
          || response.ContentEncoding !== undefined || response.ContentType !== artifact.contentType
          || response.ContentLength !== artifact.sizeBytes || response.ServerSideEncryption !== 'aws:kms'
          || response.SSEKMSKeyId !== kmsKeyArn) throw new Error('Private return copy unavailable');
        bytes = Buffer.alloc(artifact.sizeBytes);
        let offset = 0;
        for await (const chunk of addAbortSignal(cancellation, body) as AsyncIterable<unknown>) {
          if (!(chunk instanceof Uint8Array) || chunk.length > bytes.length - offset) throw new Error('Private return copy unavailable');
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
        cancellation.throwIfAborted();
        if (offset !== bytes.length || bytes.subarray(0, 5).toString('ascii') !== '%PDF-'
          || createHash('sha256').update(bytes).digest('hex') !== artifact.sha256) {
          throw new Error('Private return copy unavailable');
        }
        verified = true;
        return bytes;
      } finally {
        body.destroy();
        if (!verified) bytes?.fill(0);
      }
    },
  } satisfies ReviewedReturnCopyCustody & { admitsArtifact(artifact: StoredArtifact): boolean };
}
